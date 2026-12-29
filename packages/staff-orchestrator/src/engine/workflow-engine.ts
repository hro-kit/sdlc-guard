import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  DEFAULT_INSTRUCTION_MAX_CHARS,
  DEFAULT_WORKSPACE_INSTRUCTION_FILES,
  LifecycleEventSchema,
  type AgentManifest,
  type AgentWorkflowNode,
  type AutonomyMode,
  type BlastRadiusSummary,
  type CheckpointState,
  type CommandWorkflowNode,
  type ExecutionReport,
  type GatePolicy,
  type HumanWorkflowNode,
  type LifecycleEvent,
  type OutgoingQuestion,
  type ProductSpec,
  type RiskLevel,
  type VerificationPayload,
  type VerifyFeedback,
  type VerifyWorkflowNode,
  type WorkflowGraphIR,
  type WorkSlice,
} from '@hro-kit/schemas';
import { formatTimeoutLabel } from '../config.js';
import type {
  AgentDriver,
  DriverBundle,
  GateTransportDecision,
  NodeInterruptContext,
} from '../drivers/interfaces.js';
import { sliceWorkflowGraphIR } from '../ir/compiler.js';
import type { OrchestratorLogger } from '../orchestrator/engine.js';
import { evaluateGatePolicy, RISK_LEVEL_RANK } from '../policy/gate-evaluator.js';
import { validateSafeWorkingSubdir } from '../sandbox/types.js';
import {
  captureWorkspaceSnapshot,
  detectOverlappingWorkSlices,
  evaluateMutationGuard,
  type WorkspaceSnapshot,
} from '../sandbox/workspace-guard.js';
import {
  applyWorktreeChangesBatch,
  createEphemeralWorktree,
  isGitRepositoryWithHead,
  syncSchemaFileToWorktree,
  type EphemeralWorktree,
  type WorktreeMergeBatchInput,
} from '../sandbox/worktree-manager.js';
import {
  resolveOutputJsonSchema,
  validateOutputContractPayload,
} from '../validation/json-schema-validator.js';
import {
  buildAgentNodeUserPrompt,
  type UpstreamArtifactInput,
} from './prompt-builder.js';
import {
  renderAgentArtifactMarkdown,
  renderNodeInterruptDigest,
  renderVerificationMarkdown,
} from './renderer.js';

const DEFAULT_LOGGER: OrchestratorLogger = {
  info: (msg) => process.stdout.write(`${msg}\n`),
  warn: (msg) => process.stderr.write(`[WARN] ${msg}\n`),
  error: (msg) => process.stderr.write(`[ERROR] ${msg}\n`),
};

export interface WorkflowEngineOptions {
  workspaceRoot: string;
  workingSubdir?: string;
  worktreeBaseDir?: string;
  authMode?: 'antigravity-oauth' | 'api-gateway';
  strictReadOnlyGuard?: boolean;
  instructionFiles?: readonly string[];
  maxInstructionChars?: number;
  drivers: DriverBundle;
  logger?: OrchestratorLogger;
}

export interface StartWorkflowRunParams {
  runId?: string;
  goal: string;
  contextFiles?: string[];
  workflow: WorkflowGraphIR;
  startFrom?: string;
  only?: string;
  autonomyMode?: AutonomyMode;
  baseRef?: string;
}

export interface ResumeWorkflowRunOptions {
  decision?: GateTransportDecision;
  autonomyMode?: AutonomyMode;
}

interface PendingRemediationContext {
  fromNodeId: string;
  attempt: number;
  maxRetries: number;
  feedback?: VerifyFeedback;
  failureSummary: string;
}

function sortWorkSlicesTopologically(slices: readonly WorkSlice[]): WorkSlice[] {
  const byId = new Map<string, WorkSlice>();
  for (const s of slices) {
    if (byId.has(s.id)) {
      throw new Error(`Duplicate workSlice id "${s.id}" in upstream ArchitectureSpec.`);
    }
    byId.set(s.id, s);
  }

  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const id of byId.keys()) {
    inDegree.set(id, 0);
    children.set(id, []);
  }

  for (const s of slices) {
    for (const dep of s.dependsOn) {
      if (!byId.has(dep)) {
        throw new Error(
          `workSlice "${s.id}" depends on unknown workSlice "${dep}".`
        );
      }
      if (dep === s.id) {
        throw new Error(`workSlice "${s.id}" cannot depend on itself.`);
      }
      inDegree.set(s.id, (inDegree.get(s.id) ?? 0) + 1);
      children.get(dep)!.push(s.id);
    }
  }

  const ready: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) ready.push(id);
  }

  const ordered: WorkSlice[] = [];
  while (ready.length > 0) {
    const cur = ready.shift()!;
    ordered.push(byId.get(cur)!);
    for (const child of children.get(cur) ?? []) {
      const next = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, next);
      if (next === 0) {
        ready.push(child);
      }
    }
  }

  if (ordered.length !== slices.length) {
    throw new Error('Cyclic dependency detected among ArchitectureSpec.workSlices.');
  }
  return ordered;
}

/**
 * Partitions topologically-ordered `workSlices` into deterministic execution waves:
 * - Every slice's `dependsOn` prerequisites complete in an earlier wave.
 * - Slices within the same wave are guaranteed to have pairwise disjoint `allowedWriteGlobs`.
 * - Each wave contains at most `maxWaveWidth` slices.
 */
export function partitionWorkSlicesIntoWaves(
  orderedSlices: readonly WorkSlice[],
  maxWaveWidth: number
): WorkSlice[][] {
  const cap = Math.max(1, maxWaveWidth);
  const remaining = [...orderedSlices];
  const completed = new Set<string>();
  const waves: WorkSlice[][] = [];

  while (remaining.length > 0) {
    const ready = remaining.filter((s) =>
      s.dependsOn.every((dep) => completed.has(dep))
    );
    if (ready.length === 0) {
      throw new Error('Unable to schedule remaining workSlices due to unmet dependencies.');
    }

    const wave: WorkSlice[] = [];
    for (const candidate of ready) {
      if (wave.length >= cap) break;
      if (
        wave.length === 0 ||
        detectOverlappingWorkSlices([...wave, candidate]).length === 0
      ) {
        wave.push(candidate);
      }
    }

    const waveIds = new Set(wave.map((s) => s.id));
    for (let i = remaining.length - 1; i >= 0; i--) {
      if (waveIds.has(remaining[i]!.id)) {
        remaining.splice(i, 1);
      }
    }
    for (const id of waveIds) {
      completed.add(id);
    }
    waves.push(wave);
  }

  return waves;
}

function mergeSliceExecutionReports(reports: readonly ExecutionReport[]): ExecutionReport {
  let maxRisk: RiskLevel = 'low';
  const completedTaskIds: string[] = [];
  const blockedTaskIds: string[] = [];
  const changedFilesSet = new Set<string>();
  const intentByCriterion = new Map<string, ExecutionReport['intentChecklist'][number]>();
  const verificationRuns: ExecutionReport['verificationRuns'] = [];
  const riskFlags: string[] = [];
  const questions: OutgoingQuestion[] = [];
  const summaries: string[] = [];

  for (const rep of reports) {
    summaries.push(rep.summary);
    if (RISK_LEVEL_RANK[rep.overallRisk] > RISK_LEVEL_RANK[maxRisk]) {
      maxRisk = rep.overallRisk;
    }
    completedTaskIds.push(...rep.completedTaskIds);
    blockedTaskIds.push(...rep.blockedTaskIds);
    for (const f of rep.changedFiles) changedFilesSet.add(f);
    for (const item of rep.intentChecklist) {
      const existing = intentByCriterion.get(item.criterionId);
      if (!existing || item.status === 'met' || existing.status === 'missing') {
        intentByCriterion.set(item.criterionId, item);
      }
    }
    verificationRuns.push(...rep.verificationRuns);
    riskFlags.push(...rep.riskFlags);
    questions.push(...rep.questions);
  }

  return {
    summary: summaries.join(' | '),
    completedTaskIds: Array.from(new Set(completedTaskIds)),
    blockedTaskIds: Array.from(new Set(blockedTaskIds)),
    changedFiles: Array.from(changedFilesSet),
    intentChecklist: Array.from(intentByCriterion.values()),
    verificationRuns,
    overallRisk: maxRisk,
    riskFlags: Array.from(new Set(riskFlags)),
    followUpNotes: `Aggregated across ${reports.length} workSlices.`,
    questions,
  };
}

/**
 * Layer 2 Stateful SDLC Graph Runtime & Policy Engine.
 *
 * Strictly decoupled from concrete Layer 3 drivers via `DriverBundle` dependency injection.
 */
export class WorkflowEngine {
  readonly workspaceRoot: string;
  readonly workingSubdir?: string;
  readonly effectiveWorkspaceDir: string;
  readonly worktreeBaseDir?: string;
  readonly drivers: DriverBundle;
  readonly logger: OrchestratorLogger;
  private readonly authMode: 'antigravity-oauth' | 'api-gateway';
  private readonly strictReadOnlyGuard: boolean;
  private readonly instructionFiles: readonly string[];
  private readonly maxInstructionChars: number;

  constructor(options: WorkflowEngineOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    if (options.workingSubdir !== undefined) {
      const safeSub = validateSafeWorkingSubdir(
        this.workspaceRoot,
        options.workingSubdir
      );
      this.workingSubdir = safeSub;
      this.effectiveWorkspaceDir = path.resolve(this.workspaceRoot, safeSub);
    } else {
      this.effectiveWorkspaceDir = this.workspaceRoot;
    }
    this.worktreeBaseDir = options.worktreeBaseDir;
    this.drivers = options.drivers;
    this.logger = options.logger ?? DEFAULT_LOGGER;
    this.authMode = options.authMode ?? 'antigravity-oauth';
    this.strictReadOnlyGuard = options.strictReadOnlyGuard ?? true;
    this.instructionFiles =
      options.instructionFiles ?? DEFAULT_WORKSPACE_INSTRUCTION_FILES;
    this.maxInstructionChars =
      options.maxInstructionChars ?? DEFAULT_INSTRUCTION_MAX_CHARS;
  }

  private async emitTelemetry(
    event: Omit<LifecycleEvent, 'schemaVersion' | 'id' | 'timestamp'>
  ): Promise<void> {
    const validated = LifecycleEventSchema.parse({
      ...event,
      schemaVersion: '2',
      id: `evt-${randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
    });
    for (const sink of this.drivers.telemetrySinks) {
      await sink.emit(validated);
    }
  }

  private async flushTelemetry(): Promise<void> {
    for (const sink of this.drivers.telemetrySinks) {
      if (sink.flush) {
        await sink.flush();
      }
    }
  }

  async startRun(params: StartWorkflowRunParams): Promise<CheckpointState> {
    const workflow =
      params.startFrom !== undefined || params.only !== undefined
        ? sliceWorkflowGraphIR(params.workflow, {
            ...(params.startFrom !== undefined
              ? { startFrom: params.startFrom }
              : {}),
            ...(params.only !== undefined ? { only: params.only } : {}),
          })
        : params.workflow;

    const autonomyMode = params.autonomyMode ?? workflow.defaultAutonomy;
    const initialSnap = await captureWorkspaceSnapshot(this.effectiveWorkspaceDir);
    const baseRef =
      params.baseRef ??
      (initialSnap.headSha !== 'unborn' ? initialSnap.headSha : undefined);

    const checkpoint = await this.drivers.checkpointStore.createRun({
      ...(params.runId !== undefined ? { runId: params.runId } : {}),
      goal: params.goal,
      contextFiles: params.contextFiles ?? [],
      workflow,
      autonomyMode,
      ...(baseRef !== undefined ? { baseRef } : {}),
      authMode: this.authMode,
      sandboxProvider: this.drivers.sandbox.name,
    });

    await this.emitTelemetry({
      type: 'run.started',
      runId: checkpoint.runId,
      workflowId: workflow.id,
      status: 'running',
      ...(baseRef !== undefined ? { headSha: baseRef } : {}),
      rationale: `Started workflow "${workflow.id}" (autonomy=${autonomyMode})`,
    });

    this.logger.info(
      `Created run ${checkpoint.runId} (workflow=${workflow.id}, autonomy=${autonomyMode})`
    );

    return this.executeLoop(checkpoint, workflow, new Map(), new Map());
  }

  async resumeRun(
    runId: string,
    options: ResumeWorkflowRunOptions = {}
  ): Promise<CheckpointState> {
    const checkpoint = await this.drivers.checkpointStore.loadCheckpoint(runId);
    const workflow = await this.drivers.checkpointStore.loadGraphIR(runId);

    if (checkpoint.status === 'completed' || checkpoint.status === 'aborted') {
      this.logger.info(
        `Run ${runId} is already in terminal state "${checkpoint.status}".`
      );
      return checkpoint;
    }

    if (options.autonomyMode !== undefined) {
      checkpoint.autonomyMode = options.autonomyMode;
    }

    const pendingRevisions = new Map<string, string>();
    const pendingRemediations = new Map<string, PendingRemediationContext>();

    // Reset failed nodes back to pending while keeping already-approved upstream nodes intact
    if (checkpoint.status === 'failed') {
      for (const nodeId of workflow.nodeOrder) {
        const ncp = checkpoint.nodes[nodeId];
        if (ncp && ncp.status === 'failed') {
          ncp.status = 'pending';
          ncp.lastError = undefined;
          if (ncp.slices) {
            for (const scp of Object.values(ncp.slices)) {
              if (scp.status === 'failed') {
                scp.status = 'pending';
                scp.lastError = undefined;
              }
            }
          }
        }
      }
      checkpoint.status = 'running';
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
    }

    if (checkpoint.status === 'paused' && !checkpoint.activeInterrupt) {
      checkpoint.status = 'running';
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
    }

    // Resolve active durable interrupt if present
    if (checkpoint.activeInterrupt) {
      const interrupt = checkpoint.activeInterrupt;
      const interruptedNode = workflow.nodes[interrupt.nodeId];
      if (!interruptedNode) {
        throw new Error(
          `Interrupted node "${interrupt.nodeId}" not found in WorkflowGraphIR.`
        );
      }

      let decision = options.decision;
      if (!decision) {
        const ctx = await this.buildInterruptContext(
          checkpoint,
          workflow,
          interrupt.nodeId,
          interrupt.interruptId,
          interrupt.reason,
          interrupt.firedPredicates,
          interrupt.availableBounceTargets
        );
        decision = await this.drivers.gateTransport.requestDecision(ctx);
      }

      const shouldContinue = await this.applyInterruptDecision(
        checkpoint,
        workflow,
        interrupt.nodeId,
        interrupt.firedPredicates,
        interrupt.availableBounceTargets,
        decision,
        pendingRevisions
      );
      if (!shouldContinue) {
        await this.flushTelemetry();
        return checkpoint;
      }
    }

    return this.executeLoop(
      checkpoint,
      workflow,
      pendingRevisions,
      pendingRemediations
    );
  }

  private resolveEffectiveAgent(
    workflow: WorkflowGraphIR,
    node: AgentWorkflowNode
  ): AgentManifest {
    const base = workflow.resolvedAgents[node.agentId];
    if (!base) {
      throw new Error(`Resolved agent "${node.agentId}" missing from WorkflowGraphIR.`);
    }
    if (!node.overrides) {
      return base;
    }
    return {
      ...base,
      ...(node.overrides.driver !== undefined
        ? { driver: node.overrides.driver }
        : {}),
      ...(node.overrides.model !== undefined ? { model: node.overrides.model } : {}),
      ...(node.overrides.reasoningEffort !== undefined
        ? { reasoningEffort: node.overrides.reasoningEffort }
        : {}),
      ...(node.overrides.executionMode !== undefined
        ? { executionMode: node.overrides.executionMode }
        : {}),
      ...(node.overrides.timeoutSeconds !== undefined
        ? { timeoutSeconds: node.overrides.timeoutSeconds }
        : {}),
      ...(node.overrides.maxTurns !== undefined
        ? { maxTurns: node.overrides.maxTurns }
        : {}),
      ...(node.overrides.allowedWriteGlobs !== undefined
        ? { allowedWriteGlobs: node.overrides.allowedWriteGlobs }
        : {}),
    };
  }

  private resolveAgentDriver(agent: AgentManifest): AgentDriver {
    const driverKey =
      agent.driver === 'default' || agent.driver.trim().length === 0
        ? this.drivers.defaultAgentDriverId
        : agent.driver;
    const driver = this.drivers.agentDrivers.get(driverKey);
    if (!driver) {
      throw new Error(
        `AgentDriver "${driverKey}" not registered in DriverBundle (available: ${Array.from(
          this.drivers.agentDrivers.keys()
        ).join(', ')}).`
      );
    }
    return driver;
  }

  private computeAncestors(
    workflow: WorkflowGraphIR,
    targetNodeId: string
  ): Set<string> {
    const visited = new Set<string>();
    const visit = (id: string): void => {
      const node = workflow.nodes[id];
      if (!node) return;
      for (const dep of node.dependsOn) {
        if (!visited.has(dep)) {
          visited.add(dep);
          visit(dep);
        }
      }
    };
    visit(targetNodeId);
    return visited;
  }

  private computeDescendants(
    workflow: WorkflowGraphIR,
    sourceNodeId: string
  ): Set<string> {
    const descendants = new Set<string>();
    for (const candidateId of workflow.nodeOrder) {
      if (candidateId === sourceNodeId) continue;
      const anc = this.computeAncestors(workflow, candidateId);
      if (anc.has(sourceNodeId)) {
        descendants.add(candidateId);
      }
    }
    return descendants;
  }

  private computeNodesBetweenInclusive(
    workflow: WorkflowGraphIR,
    fromAncestorId: string,
    toDescendantId: string
  ): string[] {
    const descendantsOfFrom = this.computeDescendants(workflow, fromAncestorId);
    const ancestorsOfTo = this.computeAncestors(workflow, toDescendantId);
    const result: string[] = [fromAncestorId];
    for (const id of workflow.nodeOrder) {
      if (descendantsOfFrom.has(id) && ancestorsOfTo.has(id)) {
        result.push(id);
      }
    }
    if (!result.includes(toDescendantId)) {
      result.push(toDescendantId);
    }
    return result;
  }

  private computeDirectDependents(
    workflow: WorkflowGraphIR,
    nodeId: string
  ): string[] {
    return workflow.nodeOrder.filter((id) =>
      workflow.nodes[id]?.dependsOn.includes(nodeId)
    );
  }

  private async executeLoop(
    checkpoint: CheckpointState,
    workflow: WorkflowGraphIR,
    pendingRevisions: Map<string, string>,
    pendingRemediations: Map<string, PendingRemediationContext>
  ): Promise<CheckpointState> {
    // Optional start permission gate
    if (checkpoint.status === 'created') {
      const entryNodes = workflow.nodeOrder.filter(
        (id) => (workflow.nodes[id]?.dependsOn.length ?? 0) === 0
      );
      const needsStartConfirm =
        checkpoint.autonomyMode !== 'autonomous' &&
        (workflow.requireStartApproval ||
          (checkpoint.autonomyMode === 'supervised' && workflow.requireStartApproval));

      if (needsStartConfirm) {
        const granted = await this.drivers.gateTransport.confirmStart({
          runId: checkpoint.runId,
          workflowId: workflow.id,
          goal: checkpoint.goal,
          firstNodeIds: entryNodes,
          autonomyMode: checkpoint.autonomyMode,
          authMode: checkpoint.authMode,
          sandboxProvider: checkpoint.sandboxProvider,
        });

        if (!granted) {
          checkpoint.status = 'aborted';
          await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
          await this.emitTelemetry({
            type: 'gate.resolved',
            runId: checkpoint.runId,
            workflowId: workflow.id,
            gateOutcome: 'aborted',
            rationale: 'Human declined initial permission to start workflow run.',
          });
          await this.emitTelemetry({
            type: 'run.completed',
            runId: checkpoint.runId,
            workflowId: workflow.id,
            status: 'aborted',
            rationale: 'Workflow run aborted before start.',
          });
          await this.flushTelemetry();
          return checkpoint;
        }
      }

      checkpoint.status = 'running';
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
    }

    while (true) {
      // Check completion across all nodes
      const allDone = workflow.nodeOrder.every((id) => {
        const st = checkpoint.nodes[id]?.status;
        return st === 'approved' || st === 'skipped';
      });

      if (allDone) {
        checkpoint.status = 'completed';
        checkpoint.activeInterrupt = undefined;
        await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

        const latestVerify = await this.drivers.checkpointStore.loadVerificationArtifacts(
          checkpoint.runId
        );
        const blastSummary = latestVerify.payload
          ? this.toBlastRadiusSummary(latestVerify.payload)
          : undefined;

        await this.emitTelemetry({
          type: 'run.completed',
          runId: checkpoint.runId,
          workflowId: workflow.id,
          status: 'completed',
          ...(latestVerify.payload
            ? { overallRisk: latestVerify.payload.overallRisk }
            : {}),
          ...(blastSummary ? { blastRadius: blastSummary } : {}),
          rationale: `Workflow "${workflow.id}" completed cleanly.`,
        });
        await this.flushTelemetry();
        this.logger.info(`\nRun ${checkpoint.runId} (${workflow.id}) COMPLETED!`);
        return checkpoint;
      }

      // Collect ready nodes whose dependencies are all approved/skipped
      const readyIds = workflow.nodeOrder.filter((id) => {
        const ncp = checkpoint.nodes[id];
        if (!ncp || (ncp.status !== 'pending' && ncp.status !== 'revision_requested')) {
          return false;
        }
        const nodeDef = workflow.nodes[id]!;
        return nodeDef.dependsOn.every((depId) => {
          const depStatus = checkpoint.nodes[depId]?.status;
          return depStatus === 'approved' || depStatus === 'skipped';
        });
      });

      if (readyIds.length === 0) {
        checkpoint.status = 'failed';
        await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
        await this.emitTelemetry({
          type: 'run.completed',
          runId: checkpoint.runId,
          workflowId: workflow.id,
          status: 'failed',
          rationale: 'No runnable nodes remain while workflow is incomplete.',
        });
        await this.flushTelemetry();
        return checkpoint;
      }

      // Check for concurrent read-only agent wave (>= 2 independent read-only agent nodes ready)
      const readOnlyWaveCandidates = readyIds.filter((id) => {
        const n = workflow.nodes[id]!;
        if (n.kind !== 'agent' || n.fanOut !== undefined) return false;
        const eff = this.resolveEffectiveAgent(workflow, n);
        return !eff.canMutateWorkspace;
      });

      if (readOnlyWaveCandidates.length >= 2 && workflow.maxConcurrency > 1) {
        const wave = readOnlyWaveCandidates.slice(0, workflow.maxConcurrency);
        const waveContinue = await this.executeConcurrentReadOnlyWave(
          checkpoint,
          workflow,
          wave,
          pendingRevisions,
          pendingRemediations
        );
        if (!waveContinue) {
          await this.flushTelemetry();
          return checkpoint;
        }
        continue;
      }

      // Single-node step execution
      const nextNodeId = readyIds[0]!;
      const nextNode = workflow.nodes[nextNodeId]!;

      let shouldContinue = true;
      if (nextNode.kind === 'agent') {
        shouldContinue = await this.executeAgentNode(
          checkpoint,
          workflow,
          nextNode,
          pendingRevisions,
          pendingRemediations
        );
      } else if (nextNode.kind === 'verify') {
        shouldContinue = await this.executeVerifyNode(
          checkpoint,
          workflow,
          nextNode,
          pendingRevisions,
          pendingRemediations
        );
      } else if (nextNode.kind === 'command') {
        shouldContinue = await this.executeCommandNode(
          checkpoint,
          workflow,
          nextNode,
          pendingRevisions,
          pendingRemediations
        );
      } else {
        shouldContinue = await this.executeHumanNode(
          checkpoint,
          workflow,
          nextNode,
          pendingRevisions
        );
      }

      if (!shouldContinue) {
        await this.flushTelemetry();
        return checkpoint;
      }
    }
  }

  private async collectUpstreamArtifacts(
    checkpoint: CheckpointState,
    workflow: WorkflowGraphIR,
    node: AgentWorkflowNode
  ): Promise<UpstreamArtifactInput[]> {
    const ancestorSet = this.computeAncestors(workflow, node.id);
    const sourceIds =
      node.inputs && node.inputs.length > 0
        ? node.inputs
        : workflow.nodeOrder.filter((id) => ancestorSet.has(id));

    const results: UpstreamArtifactInput[] = [];
    for (const srcId of sourceIds) {
      const payload = await this.drivers.checkpointStore.loadNodeArtifactJson<unknown>(
        checkpoint.runId,
        srcId
      );
      if (payload !== undefined) {
        const srcNode = workflow.nodes[srcId];
        const label =
          srcNode?.label ??
          (srcNode?.kind === 'agent'
            ? (workflow.resolvedAgents[srcNode.agentId]?.displayName ?? srcId)
            : srcId);
        results.push({ nodeId: srcId, label, payload });
      }
    }
    return results;
  }

  private async executeConcurrentReadOnlyWave(
    checkpoint: CheckpointState,
    workflow: WorkflowGraphIR,
    waveNodeIds: string[],
    pendingRevisions: Map<string, string>,
    pendingRemediations: Map<string, PendingRemediationContext>
  ): Promise<boolean> {
    this.logger.info(
      `\n[Parallel Read-Only Wave] Running ${waveNodeIds.join(', ')} concurrently...`
    );

    const beforeWaveSnap = this.strictReadOnlyGuard
      ? await captureWorkspaceSnapshot(this.effectiveWorkspaceDir)
      : undefined;

    for (const nodeId of waveNodeIds) {
      const ncp = checkpoint.nodes[nodeId]!;
      ncp.status = 'running';
      ncp.attempt += 1;
      ncp.startedAt = new Date().toISOString();
      ncp.lastError = undefined;
    }
    await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

    const messagesSnapshot = await this.drivers.checkpointStore.listMessages(
      checkpoint.runId
    );

    const waveTasks = waveNodeIds.map(async (nodeId) => {
      const node = workflow.nodes[nodeId] as AgentWorkflowNode;
      const agent = this.resolveEffectiveAgent(workflow, node);
      const driver = this.resolveAgentDriver(agent);
      const ncp = checkpoint.nodes[nodeId]!;

      await this.emitTelemetry({
        type: 'node.started',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId,
        agentId: agent.id,
        driver: driver.id,
        model: agent.model || 'default',
        attempt: ncp.attempt,
        remediationCount: ncp.remediationCount,
      });

      const upstreamArtifacts = await this.collectUpstreamArtifacts(
        checkpoint,
        workflow,
        node
      );
      const jsonSchema = resolveOutputJsonSchema(
        agent.output,
        this.effectiveWorkspaceDir
      );
      const schemaRelPath = await this.drivers.checkpointStore.writeNodeSchemaFile(
        checkpoint.runId,
        nodeId,
        jsonSchema
      );

      const revisionFeedback = pendingRevisions.get(nodeId);
      pendingRevisions.delete(nodeId);
      const remediationFeedback = pendingRemediations.get(nodeId);
      pendingRemediations.delete(nodeId);

      const userPrompt = buildAgentNodeUserPrompt({
        nodeId,
        agent,
        goal: checkpoint.goal,
        effectiveWorkspaceDir: this.effectiveWorkspaceDir,
        contextFiles: checkpoint.contextFiles,
        instructionFiles: this.instructionFiles,
        maxInstructionChars: this.maxInstructionChars,
        driverNativelyLoadsWorkspaceInstructions:
          driver.nativelyLoadsWorkspaceInstructions === true,
        upstreamArtifacts,
        messages: messagesSnapshot,
        ...(remediationFeedback !== undefined ? { remediationFeedback } : {}),
        ...(revisionFeedback !== undefined ? { revisionFeedback } : {}),
      });

      const invokeRes = await driver.invoke({
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId,
        attempt: ncp.attempt,
        agent,
        workspaceRoot: this.workspaceRoot,
        ...(this.workingSubdir !== undefined
          ? { workingSubdir: this.workingSubdir }
          : {}),
        systemPrompt: agent.systemPrompt ?? '',
        userPrompt,
        schemaRelativePath: schemaRelPath,
        jsonSchema,
      });

      const validated = validateOutputContractPayload(
        agent.output,
        invokeRes.parsedJson,
        invokeRes.rawOutput,
        this.effectiveWorkspaceDir
      );
      const md = renderAgentArtifactMarkdown(
        agent.output,
        agent.displayName,
        validated
      );

      return { nodeId, node, agent, invokeRes, validated, md };
    });

    let completedWave: Array<Awaited<(typeof waveTasks)[number]>>;
    try {
      completedWave = await Promise.all(waveTasks);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      for (const nodeId of waveNodeIds) {
        const ncp = checkpoint.nodes[nodeId]!;
        if (ncp.status === 'running') {
          ncp.status = 'failed';
          ncp.lastError = errMsg;
        }
      }
      checkpoint.status = 'failed';
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
      await this.emitTelemetry({
        type: 'run.completed',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        status: 'failed',
        rationale: errMsg,
      });
      return false;
    }

    if (beforeWaveSnap) {
      const afterWaveSnap = await captureWorkspaceSnapshot(
        this.effectiveWorkspaceDir
      );
      const guard = evaluateMutationGuard({
        before: beforeWaveSnap,
        after: afterWaveSnap,
        canMutateWorkspace: false,
        strictReadOnlyGuard: this.strictReadOnlyGuard,
      });
      if (!guard.ok) {
        const culpritNodeId = waveNodeIds[0]!;
        return this.failWithGuardViolation(
          checkpoint,
          workflow,
          culpritNodeId,
          undefined,
          guard.violatedPaths,
          guard.reason ?? 'Read-only wave mutated workspace',
          afterWaveSnap
        );
      }
    }

    // Persist artifacts, publish messages, emit node.completed, and evaluate gates in wave order
    for (const item of completedWave) {
      const saved = await this.drivers.checkpointStore.saveNodeArtifact(
        checkpoint.runId,
        item.nodeId,
        item.validated,
        item.md
      );
      const ncp = checkpoint.nodes[item.nodeId]!;
      ncp.driverUsed = item.invokeRes.driverId;
      ncp.modelUsed = item.invokeRes.modelUsed;
      ncp.completedAt = new Date().toISOString();
      ncp.durationMs = item.invokeRes.durationMs;
      ncp.artifactJsonPath = saved.jsonPath;
      ncp.artifactMarkdownPath = saved.markdownPath;
      ncp.artifactHash = saved.hash;
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

      await this.publishAgentBusMessages(
        checkpoint.runId,
        workflow,
        item.nodeId,
        item.validated,
        saved.jsonPath
      );

      await this.emitTelemetry({
        type: 'node.completed',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId: item.nodeId,
        agentId: item.agent.id,
        driver: item.invokeRes.driverId,
        model: item.invokeRes.modelUsed,
        durationMs: item.invokeRes.durationMs,
        ...(item.invokeRes.tokenUsage !== undefined
          ? { tokenUsage: item.invokeRes.tokenUsage }
          : {}),
        ...(item.invokeRes.estimatedCostUsd !== undefined
          ? { estimatedCostUsd: item.invokeRes.estimatedCostUsd }
          : {}),
        attempt: ncp.attempt,
        remediationCount: ncp.remediationCount,
        artifactHash: saved.hash,
      });
    }

    for (const item of completedWave) {
      const gateOk = await this.evaluateAndHandleGate({
        checkpoint,
        workflow,
        nodeId: item.nodeId,
        nodeKind: 'agent',
        agentDisplayName: item.agent.displayName,
        effectivePolicy: item.node.gate ?? workflow.defaultGate,
        outputContract: item.agent.output,
        artifact: item.validated,
        pendingRevisions,
      });
      if (!gateOk) {
        return false;
      }
    }

    return true;
  }

  private async executeAgentNode(
    checkpoint: CheckpointState,
    workflow: WorkflowGraphIR,
    node: AgentWorkflowNode,
    pendingRevisions: Map<string, string>,
    pendingRemediations: Map<string, PendingRemediationContext>
  ): Promise<boolean> {
    const agent = this.resolveEffectiveAgent(workflow, node);
    const driver = this.resolveAgentDriver(agent);
    const ncp = checkpoint.nodes[node.id]!;

    // Check dynamic fanOut over upstream workSlices
    if (node.fanOut) {
      const upstreamSource = await this.drivers.checkpointStore.loadNodeArtifactJson<
        Record<string, unknown>
      >(checkpoint.runId, node.fanOut.sourceNodeId);
      const rawSlices = upstreamSource?.[node.fanOut.field];
      if (Array.isArray(rawSlices) && rawSlices.length > 0) {
        return this.executeAgentFanOutSlices(
          checkpoint,
          workflow,
          node,
          agent,
          driver,
          rawSlices as WorkSlice[],
          pendingRevisions,
          pendingRemediations
        );
      }
    }

    ncp.status = 'running';
    ncp.attempt += 1;
    ncp.startedAt = new Date().toISOString();
    ncp.lastError = undefined;
    await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

    await this.emitTelemetry({
      type: 'node.started',
      runId: checkpoint.runId,
      workflowId: workflow.id,
      nodeId: node.id,
      agentId: agent.id,
      driver: driver.id,
      model: agent.model || 'default',
      attempt: ncp.attempt,
      remediationCount: ncp.remediationCount,
    });

    this.logger.info(
      `\n[${agent.displayName} (${node.id})] Running via ${driver.id}/${this.drivers.sandbox.name} ` +
        `(model=${agent.model || 'default'}, effort=${agent.reasoningEffort}, timeout=${formatTimeoutLabel(
          agent.timeoutSeconds
        )}, attempt=${ncp.attempt})...`
    );

    const shouldGuard =
      (!agent.canMutateWorkspace && this.strictReadOnlyGuard) ||
      (agent.canMutateWorkspace &&
        agent.allowedWriteGlobs !== undefined &&
        agent.allowedWriteGlobs.length > 0);

    const beforeSnap = shouldGuard
      ? await captureWorkspaceSnapshot(this.effectiveWorkspaceDir)
      : undefined;

    const jsonSchema = resolveOutputJsonSchema(
      agent.output,
      this.effectiveWorkspaceDir
    );
    const schemaRelPath = await this.drivers.checkpointStore.writeNodeSchemaFile(
      checkpoint.runId,
      node.id,
      jsonSchema
    );

    const upstreamArtifacts = await this.collectUpstreamArtifacts(
      checkpoint,
      workflow,
      node
    );
    const messages = await this.drivers.checkpointStore.listMessages(
      checkpoint.runId
    );
    const revisionFeedback = pendingRevisions.get(node.id);
    pendingRevisions.delete(node.id);
    const remediationFeedback = pendingRemediations.get(node.id);
    pendingRemediations.delete(node.id);

    const userPrompt = buildAgentNodeUserPrompt({
      nodeId: node.id,
      agent,
      goal: checkpoint.goal,
      effectiveWorkspaceDir: this.effectiveWorkspaceDir,
      contextFiles: checkpoint.contextFiles,
      instructionFiles: this.instructionFiles,
      maxInstructionChars: this.maxInstructionChars,
      driverNativelyLoadsWorkspaceInstructions:
        driver.nativelyLoadsWorkspaceInstructions === true,
      upstreamArtifacts,
      messages,
      ...(remediationFeedback !== undefined ? { remediationFeedback } : {}),
      ...(revisionFeedback !== undefined ? { revisionFeedback } : {}),
    });

    try {
      const invokeRes = await driver.invoke({
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId: node.id,
        attempt: ncp.attempt,
        agent,
        workspaceRoot: this.workspaceRoot,
        ...(this.workingSubdir !== undefined
          ? { workingSubdir: this.workingSubdir }
          : {}),
        systemPrompt: agent.systemPrompt ?? '',
        userPrompt,
        schemaRelativePath: schemaRelPath,
        jsonSchema,
      });

      if (beforeSnap) {
        const afterSnap = await captureWorkspaceSnapshot(
          this.effectiveWorkspaceDir
        );
        const guard = evaluateMutationGuard({
          before: beforeSnap,
          after: afterSnap,
          canMutateWorkspace: agent.canMutateWorkspace,
          agentAllowedWriteGlobs: agent.allowedWriteGlobs,
          strictReadOnlyGuard: this.strictReadOnlyGuard,
        });
        if (!guard.ok) {
          return this.failWithGuardViolation(
            checkpoint,
            workflow,
            node.id,
            undefined,
            guard.violatedPaths,
            guard.reason ?? 'Workspace mutation guard violated',
            afterSnap
          );
        }
      }

      const validated = validateOutputContractPayload(
        agent.output,
        invokeRes.parsedJson,
        invokeRes.rawOutput,
        this.effectiveWorkspaceDir
      );
      const md = renderAgentArtifactMarkdown(
        agent.output,
        agent.displayName,
        validated
      );
      const saved = await this.drivers.checkpointStore.saveNodeArtifact(
        checkpoint.runId,
        node.id,
        validated,
        md
      );

      ncp.driverUsed = invokeRes.driverId;
      ncp.modelUsed = invokeRes.modelUsed;
      ncp.completedAt = new Date().toISOString();
      ncp.durationMs = invokeRes.durationMs;
      ncp.artifactJsonPath = saved.jsonPath;
      ncp.artifactMarkdownPath = saved.markdownPath;
      ncp.artifactHash = saved.hash;
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

      await this.publishAgentBusMessages(
        checkpoint.runId,
        workflow,
        node.id,
        validated,
        saved.jsonPath
      );

      await this.emitTelemetry({
        type: 'node.completed',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId: node.id,
        agentId: agent.id,
        driver: invokeRes.driverId,
        model: invokeRes.modelUsed,
        durationMs: invokeRes.durationMs,
        ...(invokeRes.tokenUsage !== undefined
          ? { tokenUsage: invokeRes.tokenUsage }
          : {}),
        ...(invokeRes.estimatedCostUsd !== undefined
          ? { estimatedCostUsd: invokeRes.estimatedCostUsd }
          : {}),
        attempt: ncp.attempt,
        remediationCount: ncp.remediationCount,
        artifactHash: saved.hash,
      });

      return this.evaluateAndHandleGate({
        checkpoint,
        workflow,
        nodeId: node.id,
        nodeKind: 'agent',
        agentDisplayName: agent.displayName,
        effectivePolicy: node.gate ?? workflow.defaultGate,
        outputContract: agent.output,
        artifact: validated,
        pendingRevisions,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ncp.status = 'failed';
      ncp.lastError = msg;
      checkpoint.status = 'failed';
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
      await this.emitTelemetry({
        type: 'run.completed',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId: node.id,
        agentId: agent.id,
        status: 'failed',
        rationale: msg,
      });
      return false;
    }
  }

  private async executeAgentFanOutSlices(
    checkpoint: CheckpointState,
    workflow: WorkflowGraphIR,
    node: AgentWorkflowNode,
    agent: AgentManifest,
    driver: AgentDriver,
    rawSlices: WorkSlice[],
    pendingRevisions: Map<string, string>,
    pendingRemediations: Map<string, PendingRemediationContext>
  ): Promise<boolean> {
    const ncp = checkpoint.nodes[node.id]!;
    let orderedSlices: WorkSlice[];
    try {
      orderedSlices = sortWorkSlicesTopologically(rawSlices);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ncp.status = 'failed';
      ncp.lastError = msg;
      checkpoint.status = 'failed';
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
      await this.emitTelemetry({
        type: 'run.completed',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId: node.id,
        status: 'failed',
        rationale: msg,
      });
      return false;
    }

    const overlaps = detectOverlappingWorkSlices(orderedSlices);
    if (overlaps.length > 0 && node.fanOut?.overlapPolicy === 'reject') {
      const overlapDesc = overlaps
        .map(
          (o) =>
            `${o.sliceA}(${o.globA}) <-> ${o.sliceB}(${o.globB})`
        )
        .join('; ');
      const msg = `WorkSlice write-scope overlap rejected by overlapPolicy="reject": ${overlapDesc}`;
      ncp.status = 'failed';
      ncp.lastError = msg;
      checkpoint.status = 'failed';
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
      await this.emitTelemetry({
        type: 'run.completed',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId: node.id,
        status: 'failed',
        rationale: msg,
      });
      return false;
    }

    ncp.status = 'running';
    ncp.attempt += 1;
    ncp.startedAt = new Date().toISOString();
    ncp.lastError = undefined;
    if (!ncp.slices) {
      ncp.slices = {};
    }
    for (const s of orderedSlices) {
      if (!ncp.slices[s.id]) {
        ncp.slices[s.id] = {
          sliceId: s.id,
          status: 'pending',
          attempt: 0,
          allowedWriteGlobs: [...s.allowedWriteGlobs],
        };
      }
    }
    await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

    const revisionFeedback = pendingRevisions.get(node.id);
    pendingRevisions.delete(node.id);
    const remediationFeedback = pendingRemediations.get(node.id);
    pendingRemediations.delete(node.id);

    const upstreamArtifacts = await this.collectUpstreamArtifacts(
      checkpoint,
      workflow,
      node
    );
    const jsonSchema = resolveOutputJsonSchema(
      agent.output,
      this.effectiveWorkspaceDir
    );

    const slicePayloadsById = new Map<string, unknown>();
    let totalDurationMs = 0;

    const effectiveMaxConcurrency = Math.max(
      1,
      Math.min(
        node.fanOut?.maxConcurrency ?? workflow.maxConcurrency,
        workflow.maxConcurrency
      )
    );
    const waves = partitionWorkSlicesIntoWaves(
      orderedSlices,
      effectiveMaxConcurrency
    );
    const isolationMode = node.fanOut?.isolation;

    for (const wave of waves) {
      const pendingWaveSlices: WorkSlice[] = [];
      for (const slice of wave) {
        const scp = ncp.slices[slice.id]!;
        if (
          scp.status === 'approved' &&
          !revisionFeedback &&
          !remediationFeedback
        ) {
          const cached =
            await this.drivers.checkpointStore.loadNodeArtifactJson<unknown>(
              checkpoint.runId,
              node.id,
              slice.id
            );
          if (cached !== undefined) {
            slicePayloadsById.set(slice.id, cached);
            continue;
          }
        }
        pendingWaveSlices.push(slice);
      }

      if (pendingWaveSlices.length === 0) {
        continue;
      }

      const useWorktrees =
        isolationMode === 'worktree'
          ? true
          : isolationMode === 'shared'
            ? false
            : pendingWaveSlices.length >= 2 &&
              (await isGitRepositoryWithHead(this.effectiveWorkspaceDir));

      if (useWorktrees) {
        const waveOk = await this.executeWorktreeSliceWave({
          checkpoint,
          workflow,
          node,
          agent,
          driver,
          waveSlices: pendingWaveSlices,
          upstreamArtifacts,
          jsonSchema,
          revisionFeedback,
          remediationFeedback,
          slicePayloadsById,
          onDuration: (ms) => {
            totalDurationMs += ms;
          },
        });
        if (!waveOk) {
          return false;
        }
        continue;
      }

      // Sequential shared-tree execution
      for (const slice of pendingWaveSlices) {
        const scp = ncp.slices[slice.id]!;
        scp.status = 'running';
        scp.attempt += 1;
        scp.startedAt = new Date().toISOString();
        scp.lastError = undefined;
        await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

        await this.emitTelemetry({
          type: 'node.started',
          runId: checkpoint.runId,
          workflowId: workflow.id,
          nodeId: node.id,
          sliceId: slice.id,
          agentId: agent.id,
          driver: driver.id,
          model: agent.model || 'default',
          attempt: scp.attempt,
          remediationCount: ncp.remediationCount,
        });

        this.logger.info(
          `\n[${agent.displayName} (${node.id} :: slice ${slice.id})] Implementing "${slice.title}" (writeScope=${slice.allowedWriteGlobs.join(', ')})...`
        );

        const beforeSnap = await captureWorkspaceSnapshot(
          this.effectiveWorkspaceDir
        );
        const schemaRelPath =
          await this.drivers.checkpointStore.writeNodeSchemaFile(
            checkpoint.runId,
            node.id,
            jsonSchema,
            slice.id
          );
        const messages = await this.drivers.checkpointStore.listMessages(
          checkpoint.runId
        );

        const userPrompt = buildAgentNodeUserPrompt({
          nodeId: node.id,
          agent,
          goal: checkpoint.goal,
          effectiveWorkspaceDir: this.effectiveWorkspaceDir,
          contextFiles: checkpoint.contextFiles,
          instructionFiles: this.instructionFiles,
          maxInstructionChars: this.maxInstructionChars,
          driverNativelyLoadsWorkspaceInstructions:
            driver.nativelyLoadsWorkspaceInstructions === true,
          upstreamArtifacts,
          messages,
          activeSlice: slice,
          ...(remediationFeedback !== undefined ? { remediationFeedback } : {}),
          ...(revisionFeedback !== undefined ? { revisionFeedback } : {}),
        });

        try {
          const invokeRes = await driver.invoke({
            runId: checkpoint.runId,
            workflowId: workflow.id,
            nodeId: node.id,
            sliceId: slice.id,
            attempt: scp.attempt,
            agent,
            workspaceRoot: this.workspaceRoot,
            ...(this.workingSubdir !== undefined
              ? { workingSubdir: this.workingSubdir }
              : {}),
            systemPrompt: agent.systemPrompt ?? '',
            userPrompt,
            schemaRelativePath: schemaRelPath,
            jsonSchema,
          });

          const afterSnap = await captureWorkspaceSnapshot(
            this.effectiveWorkspaceDir
          );
          const guard = evaluateMutationGuard({
            before: beforeSnap,
            after: afterSnap,
            canMutateWorkspace: agent.canMutateWorkspace,
            agentAllowedWriteGlobs: agent.allowedWriteGlobs,
            sliceAllowedWriteGlobs: slice.allowedWriteGlobs,
            strictReadOnlyGuard: this.strictReadOnlyGuard,
          });

          if (!guard.ok) {
            scp.status = 'failed';
            scp.lastError = guard.reason;
            return this.failWithGuardViolation(
              checkpoint,
              workflow,
              node.id,
              slice.id,
              guard.violatedPaths,
              guard.reason ?? 'WorkSlice write-scope violation',
              afterSnap
            );
          }

          const validated = validateOutputContractPayload(
            agent.output,
            invokeRes.parsedJson,
            invokeRes.rawOutput,
            this.effectiveWorkspaceDir
          );
          const md = renderAgentArtifactMarkdown(
            agent.output,
            `${agent.displayName} [${slice.id}]`,
            validated
          );
          const saved = await this.drivers.checkpointStore.saveNodeArtifact(
            checkpoint.runId,
            node.id,
            validated,
            md,
            slice.id
          );

          scp.status = 'approved';
          scp.completedAt = new Date().toISOString();
          scp.durationMs = invokeRes.durationMs;
          scp.artifactJsonPath = saved.jsonPath;
          scp.artifactMarkdownPath = saved.markdownPath;
          scp.artifactHash = saved.hash;
          ncp.driverUsed = invokeRes.driverId;
          ncp.modelUsed = invokeRes.modelUsed;
          totalDurationMs += invokeRes.durationMs;
          await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

          slicePayloadsById.set(slice.id, validated);

          await this.emitTelemetry({
            type: 'node.completed',
            runId: checkpoint.runId,
            workflowId: workflow.id,
            nodeId: node.id,
            sliceId: slice.id,
            agentId: agent.id,
            driver: invokeRes.driverId,
            model: invokeRes.modelUsed,
            durationMs: invokeRes.durationMs,
            ...(invokeRes.tokenUsage !== undefined
              ? { tokenUsage: invokeRes.tokenUsage }
              : {}),
            ...(invokeRes.estimatedCostUsd !== undefined
              ? { estimatedCostUsd: invokeRes.estimatedCostUsd }
              : {}),
            attempt: scp.attempt,
            remediationCount: ncp.remediationCount,
            artifactHash: saved.hash,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          scp.status = 'failed';
          scp.lastError = msg;
          ncp.status = 'failed';
          ncp.lastError = msg;
          checkpoint.status = 'failed';
          await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
          await this.emitTelemetry({
            type: 'run.completed',
            runId: checkpoint.runId,
            workflowId: workflow.id,
            nodeId: node.id,
            sliceId: slice.id,
            status: 'failed',
            rationale: msg,
          });
          return false;
        }
      }
    }

    const slicePayloads = orderedSlices
      .map((s) => slicePayloadsById.get(s.id))
      .filter((p) => p !== undefined);

    // Aggregate fan-in artifact across all slices
    const aggregated =
      agent.output.kind === 'builtin' &&
      agent.output.schema === 'ExecutionReport' &&
      slicePayloads.length > 0
        ? mergeSliceExecutionReports(slicePayloads as ExecutionReport[])
        : { slices: slicePayloads };

    const aggMd = renderAgentArtifactMarkdown(
      agent.output,
      agent.displayName,
      aggregated
    );
    const savedAgg = await this.drivers.checkpointStore.saveNodeArtifact(
      checkpoint.runId,
      node.id,
      aggregated,
      aggMd
    );

    ncp.completedAt = new Date().toISOString();
    ncp.durationMs = totalDurationMs;
    ncp.artifactJsonPath = savedAgg.jsonPath;
    ncp.artifactMarkdownPath = savedAgg.markdownPath;
    ncp.artifactHash = savedAgg.hash;
    await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

    await this.publishAgentBusMessages(
      checkpoint.runId,
      workflow,
      node.id,
      aggregated,
      savedAgg.jsonPath
    );

    return this.evaluateAndHandleGate({
      checkpoint,
      workflow,
      nodeId: node.id,
      nodeKind: 'agent',
      agentDisplayName: agent.displayName,
      effectivePolicy: node.gate ?? workflow.defaultGate,
      outputContract: agent.output,
      artifact: aggregated,
      pendingRevisions,
    });
  }

  private async executeWorktreeSliceWave(params: {
    checkpoint: CheckpointState;
    workflow: WorkflowGraphIR;
    node: AgentWorkflowNode;
    agent: AgentManifest;
    driver: AgentDriver;
    waveSlices: readonly WorkSlice[];
    upstreamArtifacts: UpstreamArtifactInput[];
    jsonSchema: Record<string, unknown>;
    revisionFeedback?: string;
    remediationFeedback?: PendingRemediationContext;
    slicePayloadsById: Map<string, unknown>;
    onDuration: (durationMs: number) => void;
  }): Promise<boolean> {
    const {
      checkpoint,
      workflow,
      node,
      agent,
      driver,
      waveSlices,
      upstreamArtifacts,
      jsonSchema,
      revisionFeedback,
      remediationFeedback,
      slicePayloadsById,
      onDuration,
    } = params;

    const ncp = checkpoint.nodes[node.id]!;
    const sliceIdsLabel = waveSlices.map((s) => s.id).join(', ');
    this.logger.info(
      `\n[${agent.displayName} (${node.id} :: isolated worktree wave)] Running [${sliceIdsLabel}] in ephemeral Git worktrees...`
    );

    for (const slice of waveSlices) {
      const scp = ncp.slices![slice.id]!;
      scp.status = 'running';
      scp.attempt += 1;
      scp.startedAt = new Date().toISOString();
      scp.lastError = undefined;
    }
    await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

    const messagesSnapshot = await this.drivers.checkpointStore.listMessages(
      checkpoint.runId
    );
    const createdWorktrees: EphemeralWorktree[] = [];

    try {
      const prepared: Array<{
        slice: WorkSlice;
        worktree: EphemeralWorktree;
        schemaRelPath: string;
        userPrompt: string;
      }> = [];

      for (const slice of waveSlices) {
        const scp = ncp.slices![slice.id]!;
        await this.emitTelemetry({
          type: 'node.started',
          runId: checkpoint.runId,
          workflowId: workflow.id,
          nodeId: node.id,
          sliceId: slice.id,
          agentId: agent.id,
          driver: driver.id,
          model: agent.model || 'default',
          attempt: scp.attempt,
          remediationCount: ncp.remediationCount,
        });

        const schemaRelPath =
          await this.drivers.checkpointStore.writeNodeSchemaFile(
            checkpoint.runId,
            node.id,
            jsonSchema,
            slice.id
          );

        const worktree = await createEphemeralWorktree({
          repoRoot: this.effectiveWorkspaceDir,
          label: `${node.id}-${slice.id}`,
          ...(this.worktreeBaseDir !== undefined
            ? { baseDir: this.worktreeBaseDir }
            : {}),
        });
        createdWorktrees.push(worktree);

        syncSchemaFileToWorktree(
          this.effectiveWorkspaceDir,
          worktree.worktreePath,
          schemaRelPath,
          jsonSchema
        );

        const userPrompt = buildAgentNodeUserPrompt({
          nodeId: node.id,
          agent,
          goal: checkpoint.goal,
          effectiveWorkspaceDir: worktree.worktreePath,
          contextFiles: checkpoint.contextFiles,
          instructionFiles: this.instructionFiles,
          maxInstructionChars: this.maxInstructionChars,
          driverNativelyLoadsWorkspaceInstructions:
            driver.nativelyLoadsWorkspaceInstructions === true,
          upstreamArtifacts,
          messages: messagesSnapshot,
          activeSlice: slice,
          ...(remediationFeedback !== undefined ? { remediationFeedback } : {}),
          ...(revisionFeedback !== undefined ? { revisionFeedback } : {}),
        });

        prepared.push({ slice, worktree, schemaRelPath, userPrompt });
      }

      type SliceExecOutcome =
        | {
            kind: 'ok';
            slice: WorkSlice;
            worktree: EphemeralWorktree;
            afterSnap: WorkspaceSnapshot;
            invokeRes: Awaited<ReturnType<AgentDriver['invoke']>>;
            validated: unknown;
            md: string;
          }
        | {
            kind: 'guard_violation';
            slice: WorkSlice;
            afterSnap: WorkspaceSnapshot;
            violatedPaths: string[];
            reason: string;
          }
        | {
            kind: 'error';
            slice: WorkSlice;
            errorMessage: string;
          };

      const runOneSlice = async (
        entry: (typeof prepared)[number]
      ): Promise<SliceExecOutcome> => {
        const { slice, worktree, schemaRelPath, userPrompt } = entry;
        const scp = ncp.slices![slice.id]!;
        try {
          const invokeRes = await driver.invoke({
            runId: checkpoint.runId,
            workflowId: workflow.id,
            nodeId: node.id,
            sliceId: slice.id,
            attempt: scp.attempt,
            agent,
            workspaceRoot: worktree.worktreePath,
            systemPrompt: agent.systemPrompt ?? '',
            userPrompt,
            schemaRelativePath: schemaRelPath,
            jsonSchema,
          });

          const afterSnap = await captureWorkspaceSnapshot(worktree.worktreePath);
          const guard = evaluateMutationGuard({
            before: worktree.initialSnapshot,
            after: afterSnap,
            canMutateWorkspace: agent.canMutateWorkspace,
            agentAllowedWriteGlobs: agent.allowedWriteGlobs,
            sliceAllowedWriteGlobs: slice.allowedWriteGlobs,
            strictReadOnlyGuard: this.strictReadOnlyGuard,
          });

          if (!guard.ok) {
            return {
              kind: 'guard_violation',
              slice,
              afterSnap,
              violatedPaths: guard.violatedPaths,
              reason: guard.reason ?? 'WorkSlice write-scope violation',
            };
          }

          const validated = validateOutputContractPayload(
            agent.output,
            invokeRes.parsedJson,
            invokeRes.rawOutput,
            worktree.worktreePath
          );
          const md = renderAgentArtifactMarkdown(
            agent.output,
            `${agent.displayName} [${slice.id}]`,
            validated
          );

          return {
            kind: 'ok',
            slice,
            worktree,
            afterSnap,
            invokeRes,
            validated,
            md,
          };
        } catch (err) {
          return {
            kind: 'error',
            slice,
            errorMessage: err instanceof Error ? err.message : String(err),
          };
        }
      };

      const outcomes: SliceExecOutcome[] = await Promise.all(
        prepared.map((entry) => runOneSlice(entry))
      );

      // Fail fast on guard violations BEFORE merging anything back into the primary workspace
      const firstGuardViolation = outcomes.find(
        (o): o is Extract<SliceExecOutcome, { kind: 'guard_violation' }> =>
          o.kind === 'guard_violation'
      );
      if (firstGuardViolation) {
        const scp = ncp.slices![firstGuardViolation.slice.id]!;
        scp.status = 'failed';
        scp.lastError = firstGuardViolation.reason;
        return this.failWithGuardViolation(
          checkpoint,
          workflow,
          node.id,
          firstGuardViolation.slice.id,
          firstGuardViolation.violatedPaths,
          firstGuardViolation.reason,
          firstGuardViolation.afterSnap
        );
      }

      // Fail fast on execution/validation errors BEFORE merging anything back
      const firstError = outcomes.find(
        (o): o is Extract<SliceExecOutcome, { kind: 'error' }> =>
          o.kind === 'error'
      );
      if (firstError) {
        for (const o of outcomes) {
          if (o.kind === 'error') {
            const scp = ncp.slices![o.slice.id]!;
            scp.status = 'failed';
            scp.lastError = o.errorMessage;
          }
        }
        ncp.status = 'failed';
        ncp.lastError = firstError.errorMessage;
        checkpoint.status = 'failed';
        await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
        await this.emitTelemetry({
          type: 'run.completed',
          runId: checkpoint.runId,
          workflowId: workflow.id,
          nodeId: node.id,
          sliceId: firstError.slice.id,
          status: 'failed',
          rationale: firstError.errorMessage,
        });
        return false;
      }

      const succeeded = outcomes as Array<
        Extract<SliceExecOutcome, { kind: 'ok' }>
      >;

      // Deterministically validate & merge all worktree changesets back into primary workspace
      const mergeBatches: WorktreeMergeBatchInput[] = succeeded.map((item) => ({
        sliceId: item.slice.id,
        worktree: item.worktree,
        afterSnapshot: item.afterSnap,
      }));
      await applyWorktreeChangesBatch({
        repoRoot: this.effectiveWorkspaceDir,
        batches: mergeBatches,
      });

      // Persist slice artifacts & telemetry in deterministic wave order
      for (const item of succeeded) {
        const scp = ncp.slices![item.slice.id]!;
        const saved = await this.drivers.checkpointStore.saveNodeArtifact(
          checkpoint.runId,
          node.id,
          item.validated,
          item.md,
          item.slice.id
        );

        scp.status = 'approved';
        scp.completedAt = new Date().toISOString();
        scp.durationMs = item.invokeRes.durationMs;
        scp.artifactJsonPath = saved.jsonPath;
        scp.artifactMarkdownPath = saved.markdownPath;
        scp.artifactHash = saved.hash;
        ncp.driverUsed = item.invokeRes.driverId;
        ncp.modelUsed = item.invokeRes.modelUsed;
        onDuration(item.invokeRes.durationMs);

        slicePayloadsById.set(item.slice.id, item.validated);

        await this.emitTelemetry({
          type: 'node.completed',
          runId: checkpoint.runId,
          workflowId: workflow.id,
          nodeId: node.id,
          sliceId: item.slice.id,
          agentId: agent.id,
          driver: item.invokeRes.driverId,
          model: item.invokeRes.modelUsed,
          durationMs: item.invokeRes.durationMs,
          ...(item.invokeRes.tokenUsage !== undefined
            ? { tokenUsage: item.invokeRes.tokenUsage }
            : {}),
          ...(item.invokeRes.estimatedCostUsd !== undefined
            ? { estimatedCostUsd: item.invokeRes.estimatedCostUsd }
            : {}),
          attempt: scp.attempt,
          remediationCount: ncp.remediationCount,
          artifactHash: saved.hash,
        });
      }

      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      for (const slice of waveSlices) {
        const scp = ncp.slices![slice.id]!;
        if (scp.status === 'running') {
          scp.status = 'failed';
          scp.lastError = msg;
        }
      }
      ncp.status = 'failed';
      ncp.lastError = msg;
      checkpoint.status = 'failed';
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
      await this.emitTelemetry({
        type: 'run.completed',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId: node.id,
        status: 'failed',
        rationale: msg,
      });
      return false;
    } finally {
      await Promise.allSettled(createdWorktrees.map((wt) => wt.cleanup()));
    }
  }

  private async executeVerifyNode(
    checkpoint: CheckpointState,
    workflow: WorkflowGraphIR,
    node: VerifyWorkflowNode,
    pendingRevisions: Map<string, string>,
    pendingRemediations: Map<string, PendingRemediationContext>
  ): Promise<boolean> {
    const verifier = this.drivers.verifiers.get(node.verifier);
    if (!verifier) {
      throw new Error(
        `Verifier "${node.verifier}" not registered in DriverBundle.`
      );
    }

    const ncp = checkpoint.nodes[node.id]!;
    ncp.status = 'running';
    ncp.attempt += 1;
    ncp.startedAt = new Date().toISOString();
    ncp.lastError = undefined;
    await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

    const startedMs = Date.now();
    await this.emitTelemetry({
      type: 'node.started',
      runId: checkpoint.runId,
      workflowId: workflow.id,
      nodeId: node.id,
      driver: verifier.id,
      attempt: ncp.attempt,
      remediationCount: ncp.remediationCount,
    });

    this.logger.info(
      `\n[Verify (${node.id})] Running deterministic ${verifier.id} over working-tree changes...`
    );

    // Gather upstream ProductSpec and ExecutionReport(s) for SpecIntentBridgeAnalyzer
    const ancestors = this.computeAncestors(workflow, node.id);
    let productSpec: ProductSpec | undefined;
    const executionReports: ExecutionReport[] = [];

    for (const ancId of workflow.nodeOrder) {
      if (!ancestors.has(ancId)) continue;
      const ancNode = workflow.nodes[ancId];
      if (!ancNode || ancNode.kind !== 'agent') continue;
      const ancAgent = workflow.resolvedAgents[ancNode.agentId];
      if (!ancAgent || ancAgent.output.kind !== 'builtin') continue;

      if (ancAgent.output.schema === 'ProductSpec' && !productSpec) {
        productSpec = await this.drivers.checkpointStore.loadNodeArtifactJson<ProductSpec>(
          checkpoint.runId,
          ancId
        );
      } else if (ancAgent.output.schema === 'ExecutionReport') {
        const rep = await this.drivers.checkpointStore.loadNodeArtifactJson<ExecutionReport>(
          checkpoint.runId,
          ancId
        );
        if (rep) executionReports.push(rep);
      }
    }

    try {
      const verifyRes = await verifier.verify({
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId: node.id,
        workspaceRoot: this.workspaceRoot,
        ...(this.workingSubdir !== undefined
          ? { workingSubdir: this.workingSubdir }
          : {}),
        sandbox: this.drivers.sandbox,
        ...(node.baseRef ?? checkpoint.baseRef
          ? { baseRef: node.baseRef ?? checkpoint.baseRef }
          : {}),
        ...(node.failOn !== undefined ? { failOn: node.failOn } : {}),
        ...(node.privacyMode !== undefined
          ? { privacyMode: node.privacyMode }
          : {}),
        ...(node.configPath !== undefined
          ? { configPath: node.configPath }
          : {}),
        testCommands: node.testCommands,
        testTimeoutSeconds: node.testTimeoutSeconds,
        requireAllIntentCriteriaMet: node.requireAllIntentCriteriaMet,
        agentAttribution: `sdlc-staff:${workflow.id}`,
        ...(productSpec !== undefined ? { productSpec } : {}),
        executionReports,
      });

      const durationMs = Date.now() - startedMs;
      const savedVer =
        await this.drivers.checkpointStore.saveVerificationArtifacts(
          checkpoint.runId,
          node.id,
          verifyRes.payload,
          verifyRes.feedback
        );

      const verifyMd = renderVerificationMarkdown(
        node.id,
        verifyRes.payload,
        verifyRes.feedback,
        verifyRes.gatePassed,
        verifyRes.gateReasons
      );
      const savedNodeArt = await this.drivers.checkpointStore.saveNodeArtifact(
        checkpoint.runId,
        node.id,
        verifyRes.payload,
        verifyMd
      );

      ncp.driverUsed = verifier.id;
      ncp.completedAt = new Date().toISOString();
      ncp.durationMs = durationMs;
      ncp.artifactJsonPath = savedNodeArt.jsonPath;
      ncp.artifactMarkdownPath = savedNodeArt.markdownPath;
      ncp.artifactHash = savedNodeArt.hash;
      ncp.verificationPayloadPath = savedVer.payloadPath;
      ncp.verifyFeedbackPath = savedVer.feedbackPath;
      ncp.overallRisk = verifyRes.payload.overallRisk;
      ncp.ciTestStatus = verifyRes.payload.ciTestStatus;
      ncp.gatePassed = verifyRes.gatePassed;
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

      const blastSummary = this.toBlastRadiusSummary(verifyRes.payload);

      await this.emitTelemetry({
        type: 'verification.evaluated',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId: node.id,
        driver: verifier.id,
        durationMs,
        overallRisk: verifyRes.payload.overallRisk,
        blastRadius: blastSummary,
        attempt: ncp.attempt,
        remediationCount: ncp.remediationCount,
        headSha: verifyRes.payload.headSha,
        status: verifyRes.gatePassed ? 'passed' : 'failed',
        rationale: verifyRes.feedback.nextAction,
      });

      await this.emitTelemetry({
        type: 'node.completed',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId: node.id,
        driver: verifier.id,
        durationMs,
        overallRisk: verifyRes.payload.overallRisk,
        blastRadius: blastSummary,
        attempt: ncp.attempt,
        remediationCount: ncp.remediationCount,
        artifactHash: savedNodeArt.hash,
      });

      // Bounded Self-Healing Remediation Loop (AC-9)
      let retriesExhausted = false;
      if (!verifyRes.gatePassed && node.remediation !== undefined) {
        if (ncp.remediationCount < node.remediation.maxRetries) {
          ncp.remediationCount += 1;
          const failureSummary = [
            `Verification failed on "${node.id}": ${verifyRes.gateReasons.join(' ')}`,
            ...verifyRes.feedback.failures.map(
              (f) => `- [${f.severity}/${f.source}] ${f.message}`
            ),
            ...(verifyRes.payload.sanitizedTestTail
              ? [`Test Log Tail:\n${verifyRes.payload.sanitizedTestTail}`]
              : []),
          ].join('\n');

          await this.drivers.checkpointStore.appendMessage(checkpoint.runId, {
            from: node.id,
            to: node.remediation.targetNodeId,
            type: 'remediation_feedback',
            subject: `Auto-remediation retry ${ncp.remediationCount}/${node.remediation.maxRetries} from ${node.id}`,
            body: failureSummary,
            artifactRef: savedVer.feedbackPath,
          });

          pendingRemediations.set(node.remediation.targetNodeId, {
            fromNodeId: node.id,
            attempt: ncp.remediationCount,
            maxRetries: node.remediation.maxRetries,
            feedback: verifyRes.feedback,
            failureSummary,
          });

          this.resetPathForRemediation(
            checkpoint,
            workflow,
            node.remediation.targetNodeId,
            node.id
          );
          await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

          await this.emitTelemetry({
            type: 'remediation.triggered',
            runId: checkpoint.runId,
            workflowId: workflow.id,
            nodeId: node.id,
            overallRisk: verifyRes.payload.overallRisk,
            blastRadius: blastSummary,
            attempt: ncp.attempt,
            remediationCount: ncp.remediationCount,
            rationale: `Re-invoking "${node.remediation.targetNodeId}" with .verify-feedback.json (${ncp.remediationCount}/${node.remediation.maxRetries}).`,
          });

          this.logger.info(
            `[Auto-Remediation ${ncp.remediationCount}/${node.remediation.maxRetries}] Looping "${node.id}" -> "${node.remediation.targetNodeId}" with .verify-feedback.json...`
          );
          return true;
        }

        retriesExhausted = true;
        if (node.remediation.onExhausted === 'fail') {
          const reason = `Remediation retries (${node.remediation.maxRetries}) exhausted on "${node.id}" with onExhausted="fail".`;
          ncp.status = 'failed';
          ncp.lastError = reason;
          ncp.firedPredicates = ['retriesExhausted'];
          checkpoint.status = 'failed';
          await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
          await this.emitTelemetry({
            type: 'run.completed',
            runId: checkpoint.runId,
            workflowId: workflow.id,
            nodeId: node.id,
            status: 'failed',
            remediationCount: ncp.remediationCount,
            firedPredicates: ['retriesExhausted'],
            rationale: reason,
          });
          return false;
        }
      }

      return this.evaluateAndHandleGate({
        checkpoint,
        workflow,
        nodeId: node.id,
        nodeKind: 'verify',
        effectivePolicy: node.gate ?? workflow.defaultGate,
        verificationPayload: verifyRes.payload,
        verifyFeedback: verifyRes.feedback,
        verificationGatePassed: verifyRes.gatePassed,
        retriesExhausted,
        pendingRevisions,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ncp.status = 'failed';
      ncp.lastError = msg;
      checkpoint.status = 'failed';
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
      await this.emitTelemetry({
        type: 'run.completed',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId: node.id,
        status: 'failed',
        rationale: msg,
      });
      return false;
    }
  }

  private async executeCommandNode(
    checkpoint: CheckpointState,
    workflow: WorkflowGraphIR,
    node: CommandWorkflowNode,
    pendingRevisions: Map<string, string>,
    pendingRemediations: Map<string, PendingRemediationContext>
  ): Promise<boolean> {
    const ncp = checkpoint.nodes[node.id]!;
    ncp.status = 'running';
    ncp.attempt += 1;
    ncp.startedAt = new Date().toISOString();
    ncp.lastError = undefined;
    await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

    const startedMs = Date.now();
    await this.emitTelemetry({
      type: 'node.started',
      runId: checkpoint.runId,
      workflowId: workflow.id,
      nodeId: node.id,
      driver: this.drivers.sandbox.name,
      attempt: ncp.attempt,
      remediationCount: ncp.remediationCount,
    });

    const beforeSnap =
      node.readOnlyWorkspace && this.strictReadOnlyGuard
        ? await captureWorkspaceSnapshot(this.effectiveWorkspaceDir)
        : undefined;

    const runs: Array<{
      command: string;
      exitCode: number;
      stdout: string;
      stderr: string;
      durationMs: number;
    }> = [];
    let commandFailed = false;

    for (const cmd of node.commands) {
      const res = await this.drivers.sandbox.exec(['sh', '-lc', cmd], {
        workspaceRoot: this.workspaceRoot,
        ...(this.workingSubdir !== undefined
          ? { workingSubdir: this.workingSubdir }
          : {}),
        readOnlyWorkspace: node.readOnlyWorkspace,
        timeoutSeconds: node.timeoutSeconds,
      });
      runs.push({
        command: cmd,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        durationMs: res.durationMs,
      });
      if (res.exitCode !== 0) {
        commandFailed = true;
        break;
      }
    }

    if (beforeSnap) {
      const afterSnap = await captureWorkspaceSnapshot(
        this.effectiveWorkspaceDir
      );
      const guard = evaluateMutationGuard({
        before: beforeSnap,
        after: afterSnap,
        canMutateWorkspace: false,
        strictReadOnlyGuard: this.strictReadOnlyGuard,
      });
      if (!guard.ok) {
        return this.failWithGuardViolation(
          checkpoint,
          workflow,
          node.id,
          undefined,
          guard.violatedPaths,
          guard.reason ?? 'Read-only command node mutated workspace',
          afterSnap
        );
      }
    }

    const durationMs = Date.now() - startedMs;
    const artifactPayload = { passed: !commandFailed, runs };
    const md = [
      `# Command Node (${node.id}) — ${commandFailed ? 'FAILED' : 'PASSED'}`,
      '',
      ...runs.map(
        (r) =>
          `## \`${r.command}\` (exit ${r.exitCode})\n\`\`\`text\n${(
            r.stdout +
            '\n' +
            r.stderr
          )
            .trim()
            .slice(-4000)}\n\`\`\``
      ),
    ].join('\n\n');

    const saved = await this.drivers.checkpointStore.saveNodeArtifact(
      checkpoint.runId,
      node.id,
      artifactPayload,
      md
    );

    ncp.completedAt = new Date().toISOString();
    ncp.durationMs = durationMs;
    ncp.artifactJsonPath = saved.jsonPath;
    ncp.artifactMarkdownPath = saved.markdownPath;
    ncp.artifactHash = saved.hash;
    ncp.gatePassed = !commandFailed;
    await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

    await this.emitTelemetry({
      type: 'node.completed',
      runId: checkpoint.runId,
      workflowId: workflow.id,
      nodeId: node.id,
      driver: this.drivers.sandbox.name,
      durationMs,
      attempt: ncp.attempt,
      remediationCount: ncp.remediationCount,
      artifactHash: saved.hash,
      status: commandFailed ? 'failed' : 'passed',
    });

    let retriesExhausted = false;
    if (commandFailed && node.remediation !== undefined) {
      if (ncp.remediationCount < node.remediation.maxRetries) {
        ncp.remediationCount += 1;
        const failedRun = runs[runs.length - 1];
        const summary = `Command "${failedRun?.command}" failed with exit ${failedRun?.exitCode}:\n${(
          (failedRun?.stdout ?? '') +
          '\n' +
          (failedRun?.stderr ?? '')
        )
          .trim()
          .slice(-3000)}`;

        await this.drivers.checkpointStore.appendMessage(checkpoint.runId, {
          from: node.id,
          to: node.remediation.targetNodeId,
          type: 'remediation_feedback',
          subject: `Command failure retry ${ncp.remediationCount}/${node.remediation.maxRetries} from ${node.id}`,
          body: summary,
          artifactRef: saved.jsonPath,
        });

        pendingRemediations.set(node.remediation.targetNodeId, {
          fromNodeId: node.id,
          attempt: ncp.remediationCount,
          maxRetries: node.remediation.maxRetries,
          failureSummary: summary,
        });

        this.resetPathForRemediation(
          checkpoint,
          workflow,
          node.remediation.targetNodeId,
          node.id
        );
        await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

        await this.emitTelemetry({
          type: 'remediation.triggered',
          runId: checkpoint.runId,
          workflowId: workflow.id,
          nodeId: node.id,
          attempt: ncp.attempt,
          remediationCount: ncp.remediationCount,
          rationale: `Command failure looping "${node.id}" -> "${node.remediation.targetNodeId}".`,
        });
        return true;
      }

      retriesExhausted = true;
      if (node.remediation.onExhausted === 'fail') {
        const reason = `Remediation retries (${node.remediation.maxRetries}) exhausted on command node "${node.id}".`;
        ncp.status = 'failed';
        ncp.lastError = reason;
        ncp.firedPredicates = ['retriesExhausted'];
        checkpoint.status = 'failed';
        await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
        await this.emitTelemetry({
          type: 'run.completed',
          runId: checkpoint.runId,
          workflowId: workflow.id,
          nodeId: node.id,
          status: 'failed',
          remediationCount: ncp.remediationCount,
          firedPredicates: ['retriesExhausted'],
          rationale: reason,
        });
        return false;
      }
    }

    return this.evaluateAndHandleGate({
      checkpoint,
      workflow,
      nodeId: node.id,
      nodeKind: 'command',
      effectivePolicy: node.gate ?? workflow.defaultGate,
      artifact: artifactPayload,
      commandFailed,
      retriesExhausted,
      pendingRevisions,
    });
  }

  private async executeHumanNode(
    checkpoint: CheckpointState,
    workflow: WorkflowGraphIR,
    node: HumanWorkflowNode,
    pendingRevisions: Map<string, string>
  ): Promise<boolean> {
    const ncp = checkpoint.nodes[node.id]!;
    ncp.status = 'running';
    ncp.attempt += 1;
    ncp.startedAt = new Date().toISOString();
    await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

    await this.emitTelemetry({
      type: 'node.started',
      runId: checkpoint.runId,
      workflowId: workflow.id,
      nodeId: node.id,
      attempt: ncp.attempt,
    });

    const payload = { nodeId: node.id, prompt: node.prompt };
    const md = `# Human Checkpoint (${node.id})\n\n${node.prompt}\n`;
    const saved = await this.drivers.checkpointStore.saveNodeArtifact(
      checkpoint.runId,
      node.id,
      payload,
      md
    );

    ncp.completedAt = new Date().toISOString();
    ncp.durationMs = 0;
    ncp.artifactJsonPath = saved.jsonPath;
    ncp.artifactMarkdownPath = saved.markdownPath;
    ncp.artifactHash = saved.hash;
    await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

    await this.emitTelemetry({
      type: 'node.completed',
      runId: checkpoint.runId,
      workflowId: workflow.id,
      nodeId: node.id,
      durationMs: 0,
      attempt: ncp.attempt,
      artifactHash: saved.hash,
    });

    return this.evaluateAndHandleGate({
      checkpoint,
      workflow,
      nodeId: node.id,
      nodeKind: 'human',
      effectivePolicy: node.gate ?? { mode: 'always' },
      artifact: payload,
      humanPrompt: node.prompt,
      pendingRevisions,
    });
  }

  private async failWithGuardViolation(
    checkpoint: CheckpointState,
    workflow: WorkflowGraphIR,
    nodeId: string,
    sliceId: string | undefined,
    violatedPaths: string[],
    reason: string,
    afterSnap: WorkspaceSnapshot
  ): Promise<false> {
    const ncp = checkpoint.nodes[nodeId]!;
    ncp.status = 'failed';
    ncp.lastError = reason;
    ncp.firedPredicates = ['guardViolation'];
    checkpoint.status = 'failed';
    await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

    await this.emitTelemetry({
      type: 'guard.violated',
      runId: checkpoint.runId,
      workflowId: workflow.id,
      nodeId,
      ...(sliceId !== undefined ? { sliceId } : {}),
      ...(ncp.agentId !== undefined ? { agentId: ncp.agentId } : {}),
      violatedPaths,
      firedPredicates: ['guardViolation'],
      headSha: afterSnap.headSha,
      rationale: reason,
    });

    await this.emitTelemetry({
      type: 'run.completed',
      runId: checkpoint.runId,
      workflowId: workflow.id,
      nodeId,
      status: 'failed',
      violatedPaths,
      firedPredicates: ['guardViolation'],
      rationale: reason,
    });

    this.logger.error(`[Guard Violation] ${reason}`);
    return false;
  }

  private resetPathForRemediation(
    checkpoint: CheckpointState,
    workflow: WorkflowGraphIR,
    targetAgentNodeId: string,
    verifyNodeId: string
  ): void {
    const pathNodes = this.computeNodesBetweenInclusive(
      workflow,
      targetAgentNodeId,
      verifyNodeId
    );
    for (const id of pathNodes) {
      const cp = checkpoint.nodes[id];
      if (!cp) continue;
      cp.status = 'pending';
      cp.approvedAt = undefined;
      cp.approvalRationale = undefined;
      if (cp.slices) {
        for (const scp of Object.values(cp.slices)) {
          scp.status = 'pending';
        }
      }
    }
  }

  private async evaluateAndHandleGate(params: {
    checkpoint: CheckpointState;
    workflow: WorkflowGraphIR;
    nodeId: string;
    nodeKind: 'agent' | 'verify' | 'command' | 'human';
    agentDisplayName?: string;
    effectivePolicy: GatePolicy;
    outputContract?: AgentManifest['output'];
    artifact?: unknown;
    verificationPayload?: VerificationPayload;
    verifyFeedback?: VerifyFeedback;
    verificationGatePassed?: boolean;
    commandFailed?: boolean;
    retriesExhausted?: boolean;
    humanPrompt?: string;
    pendingRevisions: Map<string, string>;
  }): Promise<boolean> {
    const { checkpoint, workflow, nodeId, nodeKind } = params;
    const ncp = checkpoint.nodes[nodeId]!;

    const evalRes = evaluateGatePolicy({
      autonomyMode: checkpoint.autonomyMode,
      nodeKind,
      effectivePolicy: params.effectivePolicy,
      artifact: params.artifact,
      verificationPayload: params.verificationPayload,
      verificationGatePassed: params.verificationGatePassed,
      commandFailed: params.commandFailed,
      retriesExhausted: params.retriesExhausted,
    });

    ncp.firedPredicates = evalRes.firedPredicates;

    // Unrecoverable failure in autonomous mode or un-gated failing command/verify
    const failedWithoutInterrupt =
      evalRes.shouldFailInAutonomous ||
      (!evalRes.shouldInterrupt &&
        (params.commandFailed === true ||
          params.verificationGatePassed === false));

    if (failedWithoutInterrupt) {
      const failReason = evalRes.shouldFailInAutonomous
        ? evalRes.reason
        : `Node "${nodeId}" failed verification/command checks with gate interrupt disabled.`;
      ncp.status = 'failed';
      ncp.lastError = failReason;
      checkpoint.status = 'failed';
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

      await this.emitTelemetry({
        type: 'gate.resolved',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId,
        ...(ncp.agentId !== undefined ? { agentId: ncp.agentId } : {}),
        gateOutcome: 'failed',
        firedPredicates: evalRes.firedPredicates,
        rationale: failReason,
      });

      await this.emitTelemetry({
        type: 'run.completed',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId,
        status: 'failed',
        remediationCount: ncp.remediationCount,
        firedPredicates: evalRes.firedPredicates,
        rationale: failReason,
      });
      return false;
    }

    if (!evalRes.shouldInterrupt) {
      ncp.status = 'approved';
      ncp.approvedAt = new Date().toISOString();
      ncp.approvalRationale = evalRes.reason;
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

      await this.emitTelemetry({
        type: 'gate.resolved',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId,
        ...(ncp.agentId !== undefined ? { agentId: ncp.agentId } : {}),
        gateOutcome: 'auto_approved',
        firedPredicates: [],
        rationale: evalRes.reason,
      });
      return true;
    }

    // First-class durable interrupt(): persist awaiting_approval + activeInterrupt BEFORE transport dispatch!
    const ancestors = this.computeAncestors(workflow, nodeId);
    const availableBounceTargets = workflow.nodeOrder.filter(
      (id) => ancestors.has(id) && workflow.nodes[id]?.kind === 'agent'
    );
    const interruptId = `int-${randomUUID().slice(0, 8)}`;

    ncp.status = 'awaiting_approval';
    checkpoint.status = 'awaiting_approval';
    checkpoint.activeInterrupt = {
      interruptId,
      nodeId,
      reason: evalRes.reason,
      firedPredicates: evalRes.firedPredicates,
      createdAt: new Date().toISOString(),
      ...(ncp.artifactJsonPath !== undefined
        ? { artifactJsonPath: ncp.artifactJsonPath }
        : {}),
      ...(ncp.artifactMarkdownPath !== undefined
        ? { artifactMarkdownPath: ncp.artifactMarkdownPath }
        : {}),
      ...(ncp.verificationPayloadPath !== undefined
        ? { verificationPayloadPath: ncp.verificationPayloadPath }
        : {}),
      availableBounceTargets,
    };
    await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

    await this.emitTelemetry({
      type: 'gate.interrupted',
      runId: checkpoint.runId,
      workflowId: workflow.id,
      nodeId,
      ...(ncp.agentId !== undefined ? { agentId: ncp.agentId } : {}),
      ...(params.verificationPayload !== undefined
        ? { overallRisk: params.verificationPayload.overallRisk }
        : {}),
      attempt: ncp.attempt,
      remediationCount: ncp.remediationCount,
      firedPredicates: evalRes.firedPredicates,
      rationale: evalRes.reason,
    });

    const interruptCtx = await this.buildInterruptContext(
      checkpoint,
      workflow,
      nodeId,
      interruptId,
      evalRes.reason,
      evalRes.firedPredicates,
      availableBounceTargets,
      params.outputContract,
      params.artifact,
      params.verificationPayload,
      params.verifyFeedback,
      params.humanPrompt
    );

    const decision = await this.drivers.gateTransport.requestDecision(
      interruptCtx
    );

    return this.applyInterruptDecision(
      checkpoint,
      workflow,
      nodeId,
      evalRes.firedPredicates,
      availableBounceTargets,
      decision,
      params.pendingRevisions
    );
  }

  private async buildInterruptContext(
    checkpoint: CheckpointState,
    workflow: WorkflowGraphIR,
    nodeId: string,
    interruptId: string,
    reason: string,
    firedPredicates: string[],
    availableBounceTargets: string[],
    outputContract?: AgentManifest['output'],
    preloadedArtifact?: unknown,
    preloadedVerifyPayload?: VerificationPayload,
    preloadedVerifyFeedback?: VerifyFeedback,
    humanPrompt?: string
  ): Promise<NodeInterruptContext> {
    const node = workflow.nodes[nodeId]!;
    const ncp = checkpoint.nodes[nodeId]!;
    const agent =
      node.kind === 'agent'
        ? this.resolveEffectiveAgent(workflow, node)
        : undefined;

    const artifact =
      preloadedArtifact ??
      (await this.drivers.checkpointStore.loadNodeArtifactJson<unknown>(
        checkpoint.runId,
        nodeId
      ));

    const verLoaded =
      preloadedVerifyPayload !== undefined
        ? { payload: preloadedVerifyPayload, feedback: preloadedVerifyFeedback }
        : node.kind === 'verify'
          ? await this.drivers.checkpointStore.loadVerificationArtifacts(
              checkpoint.runId,
              nodeId
            )
          : {};

    const digest = renderNodeInterruptDigest({
      nodeId,
      nodeKind: node.kind,
      contract: outputContract ?? agent?.output,
      artifact,
      verificationPayload: verLoaded.payload,
      verifyFeedback: verLoaded.feedback,
      humanPrompt:
        humanPrompt ?? (node.kind === 'human' ? node.prompt : undefined),
    });

    return {
      interruptId,
      runId: checkpoint.runId,
      workflowId: workflow.id,
      nodeId,
      nodeKind: node.kind,
      ...(agent !== undefined ? { agentDisplayName: agent.displayName } : {}),
      autonomyMode: checkpoint.autonomyMode,
      reason,
      firedPredicates,
      digest,
      workspaceRoot: this.effectiveWorkspaceDir,
      ...(ncp.artifactJsonPath !== undefined
        ? { artifactJsonPath: ncp.artifactJsonPath }
        : {}),
      ...(ncp.artifactMarkdownPath !== undefined
        ? { artifactMarkdownPath: ncp.artifactMarkdownPath }
        : {}),
      ...(ncp.verificationPayloadPath !== undefined
        ? { verificationPayloadPath: ncp.verificationPayloadPath }
        : {}),
      ...(ncp.verifyFeedbackPath !== undefined
        ? { verifyFeedbackPath: ncp.verifyFeedbackPath }
        : {}),
      availableBounceTargets,
      nextNodeIds: this.computeDirectDependents(workflow, nodeId),
    };
  }

  private async applyInterruptDecision(
    checkpoint: CheckpointState,
    workflow: WorkflowGraphIR,
    nodeId: string,
    firedPredicates: string[],
    availableBounceTargets: string[],
    decision: GateTransportDecision,
    pendingRevisions: Map<string, string>
  ): Promise<boolean> {
    const ncp = checkpoint.nodes[nodeId]!;
    const nextDependents = this.computeDirectDependents(workflow, nodeId);

    if (decision.action === 'pending') {
      // Leave checkpoint parked durably in `awaiting_approval` with `activeInterrupt` intact
      checkpoint.status = 'awaiting_approval';
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
      this.logger.info(
        `\nRun ${checkpoint.runId} parked at interrupt "${nodeId}" (awaiting_approval).`
      );
      return false;
    }

    if (decision.action === 'pause') {
      checkpoint.status = 'paused';
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
      await this.emitTelemetry({
        type: 'gate.resolved',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId,
        gateOutcome: 'paused',
        firedPredicates,
        rationale: decision.rationale,
      });
      this.logger.info(
        `\nRun paused at "${nodeId}". Resume anytime with: pnpm staff resume ${checkpoint.runId}`
      );
      return false;
    }

    if (decision.action === 'abort') {
      checkpoint.status = 'aborted';
      checkpoint.activeInterrupt = undefined;
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);
      await this.emitTelemetry({
        type: 'gate.resolved',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId,
        gateOutcome: 'aborted',
        firedPredicates,
        rationale: decision.rationale,
      });
      await this.emitTelemetry({
        type: 'run.completed',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId,
        status: 'aborted',
        rationale: decision.rationale,
      });
      return false;
    }

    if (decision.action === 'approve') {
      ncp.status = 'approved';
      ncp.approvedAt = new Date().toISOString();
      ncp.approvalRationale = decision.rationale;
      checkpoint.activeInterrupt = undefined;
      checkpoint.status = 'running';
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

      await this.drivers.checkpointStore.appendMessage(checkpoint.runId, {
        from: 'human',
        to: nextDependents[0] ?? 'all',
        type: 'approval',
        subject: `Approved ${nodeId}${
          nextDependents.length > 0
            ? ` -> proceed to ${nextDependents.join(', ')}`
            : ' (final sign-off)'
        }`,
        body: decision.rationale,
        ...(ncp.artifactJsonPath !== undefined
          ? { artifactRef: ncp.artifactJsonPath }
          : {}),
      });

      await this.emitTelemetry({
        type: 'gate.resolved',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId,
        gateOutcome: 'approved',
        firedPredicates,
        rationale: decision.rationale,
      });
      return true;
    }

    if (decision.action === 'revise') {
      const node = workflow.nodes[nodeId]!;
      if (node.kind !== 'agent') {
        const fallbackTarget =
          availableBounceTargets[availableBounceTargets.length - 1];
        if (!fallbackTarget) {
          throw new Error(
            `Cannot revise non-agent node "${nodeId}" with no upstream agent ancestors.`
          );
        }
        return this.applyInterruptDecision(
          checkpoint,
          workflow,
          nodeId,
          firedPredicates,
          availableBounceTargets,
          {
            action: 'bounce',
            targetNodeId: fallbackTarget,
            message: decision.feedback,
          },
          pendingRevisions
        );
      }

      ncp.status = 'revision_requested';
      if (ncp.slices) {
        for (const scp of Object.values(ncp.slices)) {
          scp.status = 'pending';
        }
      }
      checkpoint.activeInterrupt = undefined;
      checkpoint.status = 'running';
      pendingRevisions.set(nodeId, decision.feedback);
      await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

      await this.drivers.checkpointStore.appendMessage(checkpoint.runId, {
        from: 'human',
        to: nodeId,
        type: 'revision_request',
        subject: `Revision requested for ${nodeId}`,
        body: decision.feedback,
      });

      await this.emitTelemetry({
        type: 'gate.resolved',
        runId: checkpoint.runId,
        workflowId: workflow.id,
        nodeId,
        gateOutcome: 'revised',
        firedPredicates,
        rationale: decision.feedback,
      });
      return true;
    }

    // decision.action === 'bounce'
    if (!availableBounceTargets.includes(decision.targetNodeId)) {
      throw new Error(
        `Invalid bounce target "${decision.targetNodeId}" from "${nodeId}". Valid upstream agent ancestors: ${availableBounceTargets.join(', ')}`
      );
    }

    const descendants = this.computeDescendants(
      workflow,
      decision.targetNodeId
    );
    const targetCp = checkpoint.nodes[decision.targetNodeId]!;
    targetCp.status = 'revision_requested';
    if (targetCp.slices) {
      for (const scp of Object.values(targetCp.slices)) {
        scp.status = 'pending';
      }
    }

    for (const descId of descendants) {
      const dcp = checkpoint.nodes[descId];
      if (!dcp || dcp.status === 'skipped') continue;
      dcp.status = 'pending';
      dcp.remediationCount = 0;
      dcp.approvedAt = undefined;
      dcp.approvalRationale = undefined;
      if (dcp.slices) {
        for (const scp of Object.values(dcp.slices)) {
          scp.status = 'pending';
        }
      }
    }

    checkpoint.activeInterrupt = undefined;
    checkpoint.status = 'running';
    pendingRevisions.set(
      decision.targetNodeId,
      `Message bounced back from gate after "${nodeId}": ${decision.message}`
    );
    await this.drivers.checkpointStore.saveCheckpoint(checkpoint);

    await this.drivers.checkpointStore.appendMessage(checkpoint.runId, {
      from: 'human',
      to: decision.targetNodeId,
      type: 'revision_request',
      subject: `Bounced back to ${decision.targetNodeId} after ${nodeId}`,
      body: decision.message,
    });

    await this.emitTelemetry({
      type: 'gate.resolved',
      runId: checkpoint.runId,
      workflowId: workflow.id,
      nodeId,
      gateOutcome: 'bounced',
      firedPredicates,
      rationale: `Bounced to ${decision.targetNodeId}: ${decision.message}`,
    });
    return true;
  }

  private async publishAgentBusMessages(
    runId: string,
    workflow: WorkflowGraphIR,
    nodeId: string,
    artifact: unknown,
    artifactRef: string
  ): Promise<void> {
    const dependents = this.computeDirectDependents(workflow, nodeId);
    const recipient = dependents[0] ?? 'human';

    let handoffBody = `Completed node "${nodeId}".`;
    let questions: OutgoingQuestion[] = [];

    if (artifact && typeof artifact === 'object' && !Array.isArray(artifact)) {
      const obj = artifact as Record<string, unknown>;
      if (typeof obj.handoffNotes === 'string' && obj.handoffNotes.length > 0) {
        handoffBody = obj.handoffNotes;
      } else if (
        typeof obj.handoffNotesForArchitect === 'string' &&
        obj.handoffNotesForArchitect.length > 0
      ) {
        handoffBody = obj.handoffNotesForArchitect;
      } else if (
        typeof obj.handoffNotesForPlanner === 'string' &&
        obj.handoffNotesForPlanner.length > 0
      ) {
        handoffBody = obj.handoffNotesForPlanner;
      } else if (
        typeof obj.handoffNotesForExecutor === 'string' &&
        obj.handoffNotesForExecutor.length > 0
      ) {
        handoffBody = obj.handoffNotesForExecutor;
      } else if (typeof obj.summary === 'string' && obj.summary.length > 0) {
        handoffBody = obj.summary;
      }

      if (Array.isArray(obj.questions)) {
        questions = obj.questions.filter(
          (q): q is OutgoingQuestion =>
            q !== null &&
            typeof q === 'object' &&
            typeof (q as Record<string, unknown>).to === 'string' &&
            typeof (q as Record<string, unknown>).question === 'string'
        );
      }
    }

    await this.drivers.checkpointStore.appendMessage(runId, {
      from: nodeId,
      to: recipient,
      type: 'handoff',
      subject: `Handoff from ${nodeId} -> ${recipient}`,
      body: handoffBody,
      artifactRef,
    });

    for (const q of questions) {
      await this.drivers.checkpointStore.appendMessage(runId, {
        from: nodeId,
        to: q.to,
        type: 'question',
        subject: `${q.blocking ? '[BLOCKING] ' : ''}Question from ${nodeId}`,
        body: q.question,
        artifactRef,
      });
    }
  }

  private toBlastRadiusSummary(
    payload: VerificationPayload
  ): BlastRadiusSummary {
    return {
      filesChanged: payload.blastRadius.filesChanged,
      additions: payload.blastRadius.additions,
      deletions: payload.blastRadius.deletions,
      linesChanged:
        payload.blastRadius.additions + payload.blastRadius.deletions,
      touchedModules: payload.blastRadius.touchedModules,
    };
  }
}
