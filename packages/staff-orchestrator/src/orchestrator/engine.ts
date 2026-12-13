import {
  ROLE_JSON_SCHEMAS,
  STAFF_PIPELINE_ORDER,
  VerificationPayloadSchema,
  VerifyFeedbackSchema,
  type ArchitectureSpec,
  type ExecutionPlan,
  type ExecutionReport,
  type ProductSpec,
  type RunState,
  type StaffConfig,
  type StaffRole,
} from '@hro-kit/schemas';
import { RunStore } from '../bus/run-store.js';
import { formatTimeoutLabel } from '../config.js';
import { buildRoleUserPrompt, ROLE_DISPLAY_NAMES, ROLE_SYSTEM_PROMPTS } from '../roles/prompts.js';
import {
  renderArtifactMarkdown,
  renderGateDigest,
  validateStageOutput,
  type StageArtifactData,
} from '../roles/render.js';
import type { AgentRuntime } from '../runtime/index.js';
import {
  captureWorkspaceSnapshot,
  detectUnauthorizedMutations,
  type SandboxProvider,
} from '../sandbox/index.js';
import type { HumanGateHandler } from './gate.js';

export interface OrchestratorLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

const DEFAULT_LOGGER: OrchestratorLogger = {
  info: (msg) => process.stdout.write(`${msg}\n`),
  warn: (msg) => process.stderr.write(`[WARN] ${msg}\n`),
  error: (msg) => process.stderr.write(`[ERROR] ${msg}\n`),
};

export class StaffOrchestrator {
  readonly store: RunStore;

  constructor(
    readonly workspaceRoot: string,
    readonly config: StaffConfig,
    readonly sandbox: SandboxProvider,
    readonly runtime: AgentRuntime,
    readonly gate: HumanGateHandler,
    readonly logger: OrchestratorLogger = DEFAULT_LOGGER
  ) {
    this.store = new RunStore(workspaceRoot);
  }

  async startNewRun(params: { goal: string; contextFiles: string[] }): Promise<RunState> {
    const state = this.store.createRun({
      goal: params.goal,
      contextFiles: params.contextFiles,
      config: this.config,
    });

    this.logger.info(`Created run ${state.runId}`);
    return this.executeFromCurrentStage(state);
  }

  async resumeRun(runId: string): Promise<RunState> {
    const state = this.store.loadState(runId);
    if (state.status === 'completed' || state.status === 'aborted') {
      this.logger.info(`Run ${runId} is already in terminal state "${state.status}".`);
      return state;
    }
    this.logger.info(`Resuming run ${runId} from stage index ${state.currentStageIndex}`);
    return this.executeFromCurrentStage(state);
  }

  private async executeFromCurrentStage(state: RunState): Promise<RunState> {
    const firstEnabledIdx = state.stages.findIndex((s) => s.status !== 'skipped');
    if (firstEnabledIdx === -1) {
      throw new Error('No staff roles are enabled in staff.config.json.');
    }

    // Mandatory human permission gate before launching the very first agent
    if (
      state.status === 'created' &&
      this.config.governance.requireHumanApprovalBeforeStart
    ) {
      const firstRole = state.stages[firstEnabledIdx]!.role;
      const roleCfg = this.config.roles[firstRole];
      const granted = await this.gate.confirmStart({
        runId: state.runId,
        goal: state.goal,
        firstRole,
        model: roleCfg.model,
        effort: roleCfg.reasoningEffort,
        authMode: this.config.auth.mode,
        sandboxProvider: this.config.sandbox.provider,
      });

      if (!granted) {
        state.status = 'aborted';
        this.store.saveState(state);
        this.store.appendAudit(state.runId, {
          actorId: 'human',
          actorRole: 'human',
          action: 'gate_aborted',
          stage: firstRole,
          rationale: 'Human declined initial permission to start staff run.',
        });
        return state;
      }

      this.store.appendAudit(state.runId, {
        actorId: 'human',
        actorRole: 'human',
        action: 'gate_approved',
        stage: firstRole,
        rationale: 'Human granted permission to start staff run.',
      });
    }

    let pendingRevisionFeedback: string | undefined;

    while (state.currentStageIndex < state.stages.length) {
      const stage = state.stages[state.currentStageIndex]!;
      if (stage.status === 'skipped' || stage.status === 'approved') {
        state.currentStageIndex += 1;
        this.store.saveState(state);
        continue;
      }

      const role = stage.role;
      const roleConfig = this.config.roles[role];
      let validatedArtifact: StageArtifactData;

      // If resuming a stage already awaiting approval, load its existing artifact instead of re-running
      if (stage.status === 'awaiting_approval' && stage.artifactJsonPath && !pendingRevisionFeedback) {
        const existing = this.store.loadStageArtifactJson<unknown>(state.runId, role);
        if (!existing) {
          throw new Error(`Expected artifact for ${role} at ${stage.artifactJsonPath} but none found.`);
        }
        validatedArtifact = validateStageOutput(role, existing);
      } else {
        // Execute the role strictly inside the isolated sandbox
        state.status = 'running';
        stage.status = 'running';
        stage.attempt += 1;
        stage.startedAt = new Date().toISOString();
        stage.lastError = undefined;
        this.store.saveState(state);

        this.store.appendAudit(state.runId, {
          actorId: 'orchestrator',
          actorRole: 'orchestrator',
          action: 'stage_started',
          stage: role,
          rationale: `Starting ${ROLE_DISPLAY_NAMES[role]} (attempt ${stage.attempt}) inside ${this.config.sandbox.provider} sandbox`,
        });

        this.logger.info(
          `\n[${ROLE_DISPLAY_NAMES[role]}] Running inside isolated ${this.config.sandbox.provider} sandbox ` +
            `(model=${roleConfig.model || 'default'}, effort=${roleConfig.reasoningEffort}, timeout=${formatTimeoutLabel(roleConfig.timeoutSeconds)}, attempt=${stage.attempt})...`
        );

        const beforeSnap =
          !roleConfig.canMutateWorkspace && this.config.sandbox.strictReadOnlyGuard
            ? await captureWorkspaceSnapshot(this.workspaceRoot)
            : undefined;

        const schemaRelPath = this.store.writeRoleSchemaFile(state.runId, role);
        const userPrompt = buildRoleUserPrompt({
          role,
          goal: state.goal,
          workspaceRoot: this.workspaceRoot,
          contextFiles: state.contextFiles,
          messages: this.store.listMessages(state.runId),
          productSpec: this.store.loadStageArtifactJson<ProductSpec>(state.runId, 'product-manager'),
          architectureSpec: this.store.loadStageArtifactJson<ArchitectureSpec>(state.runId, 'architect'),
          executionPlan: this.store.loadStageArtifactJson<ExecutionPlan>(state.runId, 'planner'),
          revisionFeedback: pendingRevisionFeedback,
        });
        pendingRevisionFeedback = undefined;

        try {
          const invocation = await this.runtime.invokeRole({
            runId: state.runId,
            role,
            roleConfig,
            workspaceRoot: this.workspaceRoot,
            systemPrompt: ROLE_SYSTEM_PROMPTS[role],
            userPrompt,
            schemaRelativePath: schemaRelPath,
            jsonSchema: ROLE_JSON_SCHEMAS[role],
          });

          // Enforce read-only guard for PM, Architect, Planner
          if (beforeSnap) {
            const afterSnap = await captureWorkspaceSnapshot(this.workspaceRoot);
            const violations = detectUnauthorizedMutations(beforeSnap, afterSnap);
            if (violations.length > 0) {
              this.store.appendAudit(state.runId, {
                actorId: role,
                actorRole: role,
                action: 'sandbox_guard_violation',
                stage: role,
                headSha: afterSnap.headSha,
                rationale: `Read-only role "${role}" mutated workspace files: ${violations.join(', ')}`,
              });
              throw new Error(
                `Sandbox read-only guard violation: "${role}" modified files outside .sdlc/: ${violations.join(', ')}`
              );
            }
          }

          validatedArtifact = validateStageOutput(role, invocation.parsedJson);
          const markdown = renderArtifactMarkdown(role, validatedArtifact);
          const saved = this.store.saveStageArtifact(state.runId, role, validatedArtifact, markdown);

          stage.modelUsed = invocation.modelUsed;
          stage.completedAt = new Date().toISOString();
          stage.artifactJsonPath = saved.jsonPath;
          stage.artifactMarkdownPath = saved.markdownPath;
          stage.artifactHash = saved.hash;
          stage.status = 'awaiting_approval';
          state.status = 'awaiting_approval';
          this.store.saveState(state);

          // Publish structured inter-agent handoff + outgoing questions to the message bus
          this.publishStageMessages(state.runId, role, validatedArtifact, saved.jsonPath);

          // If Executor finished, also emit MVP v0.1 VerificationPayload + .verify-feedback.json
          if (role === 'executor') {
            await this.emitVerificationArtifacts(state.runId, validatedArtifact as ExecutionReport);
          }

          this.store.appendAudit(state.runId, {
            actorId: role,
            actorRole: role,
            action: 'stage_completed',
            stage: role,
            artifactHash: saved.hash,
            rationale: `${ROLE_DISPLAY_NAMES[role]} produced validated artifact (${invocation.durationMs}ms).`,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          stage.status = 'failed';
          stage.lastError = message;
          state.status = 'failed';
          this.store.saveState(state);

          this.store.appendAudit(state.runId, {
            actorId: role,
            actorRole: role,
            action: 'stage_failed',
            stage: role,
            rationale: message,
          });
          throw err;
        }
      }

      // Mandatory human approval gate before advancing to next agent (or finalizing)
      const nextStageIdx = this.findNextEnabledStageIndex(state, state.currentStageIndex + 1);
      const nextRole = nextStageIdx !== null ? state.stages[nextStageIdx]!.role : null;
      const requiresGate =
        nextRole !== null
          ? this.config.governance.requireHumanApprovalBeforeEachStage
          : this.config.governance.requireHumanSignoffAfterExecution;

      if (!requiresGate) {
        stage.status = 'approved';
        stage.approvedAt = new Date().toISOString();
        stage.approvalRationale = 'Auto-approved by governance configuration.';
        state.currentStageIndex += 1;
        this.store.saveState(state);
        continue;
      }

      const earlierRoles = STAFF_PIPELINE_ORDER.slice(0, state.currentStageIndex);
      const decision = await this.gate.reviewStage({
        runId: state.runId,
        completedRole: role,
        nextRole,
        nextRoleModel: nextRole ? this.config.roles[nextRole].model : undefined,
        nextRoleEffort: nextRole ? this.config.roles[nextRole].reasoningEffort : undefined,
        digest: renderGateDigest(role, validatedArtifact),
        artifactJsonPath: stage.artifactJsonPath!,
        artifactMarkdownPath: stage.artifactMarkdownPath!,
        workspaceRoot: this.workspaceRoot,
        availableEarlierRoles: earlierRoles,
      });

      if (decision.action === 'approve') {
        stage.status = 'approved';
        stage.approvedAt = new Date().toISOString();
        stage.approvalRationale = decision.rationale;
        this.store.appendMessage(state.runId, {
          from: 'human',
          to: nextRole ?? 'all',
          type: 'approval',
          subject: `Approved ${role}${nextRole ? ` -> proceed to ${nextRole}` : ' (final sign-off)'}`,
          body: decision.rationale,
          artifactRef: stage.artifactJsonPath,
        });
        this.store.appendAudit(state.runId, {
          actorId: 'human',
          actorRole: 'human',
          action: 'gate_approved',
          stage: role,
          artifactHash: stage.artifactHash,
          rationale: decision.rationale,
        });
        state.currentStageIndex += 1;
        this.store.saveState(state);
        continue;
      }

      if (decision.action === 'revise') {
        stage.status = 'revision_requested';
        pendingRevisionFeedback = decision.feedback;
        this.store.appendMessage(state.runId, {
          from: 'human',
          to: role,
          type: 'revision_request',
          subject: `Revision requested for ${role}`,
          body: decision.feedback,
        });
        this.store.appendAudit(state.runId, {
          actorId: 'human',
          actorRole: 'human',
          action: 'gate_revision_requested',
          stage: role,
          rationale: decision.feedback,
        });
        this.store.saveState(state);
        continue;
      }

      if (decision.action === 'bounce') {
        const targetIdx = state.stages.findIndex((s) => s.role === decision.targetRole);
        if (targetIdx === -1) {
          throw new Error(`Unknown bounce target role: ${decision.targetRole}`);
        }
        // Reset target stage and downstream stages so handoff stays consistent
        for (let i = targetIdx; i <= state.currentStageIndex; i++) {
          const s = state.stages[i]!;
          if (s.status !== 'skipped') {
            s.status = i === targetIdx ? 'revision_requested' : 'pending';
          }
        }
        state.currentStageIndex = targetIdx;
        pendingRevisionFeedback = `Message bounced back from gate after ${role}: ${decision.message}`;
        this.store.appendMessage(state.runId, {
          from: 'human',
          to: decision.targetRole,
          type: 'revision_request',
          subject: `Bounced back to ${decision.targetRole} after ${role}`,
          body: decision.message,
        });
        this.store.appendAudit(state.runId, {
          actorId: 'human',
          actorRole: 'human',
          action: 'gate_revision_requested',
          stage: decision.targetRole,
          rationale: `Bounced back from ${role}: ${decision.message}`,
        });
        this.store.saveState(state);
        continue;
      }

      if (decision.action === 'pause') {
        state.status = 'paused';
        this.store.saveState(state);
        this.logger.info(
          `\nRun paused. Resume anytime with: pnpm staff resume ${state.runId}`
        );
        return state;
      }

      if (decision.action === 'abort') {
        state.status = 'aborted';
        this.store.saveState(state);
        this.store.appendAudit(state.runId, {
          actorId: 'human',
          actorRole: 'human',
          action: 'gate_aborted',
          stage: role,
          rationale: decision.rationale,
        });
        return state;
      }
    }

    state.status = 'completed';
    this.store.saveState(state);
    this.store.appendAudit(state.runId, {
      actorId: 'orchestrator',
      actorRole: 'orchestrator',
      action: 'run_completed',
      rationale: 'All staff stages completed and approved by human gates.',
    });
    this.logger.info(`\nRun ${state.runId} COMPLETED and approved!`);
    return state;
  }

  private findNextEnabledStageIndex(state: RunState, fromIndex: number): number | null {
    for (let i = fromIndex; i < state.stages.length; i++) {
      if (state.stages[i]!.status !== 'skipped') {
        return i;
      }
    }
    return null;
  }

  private publishStageMessages(
    runId: string,
    role: StaffRole,
    artifact: StageArtifactData,
    artifactRef: string
  ): void {
    const nextByRole: Record<StaffRole, StaffRole | 'human'> = {
      'product-manager': 'architect',
      architect: 'planner',
      planner: 'executor',
      executor: 'human',
    };

    const handoffBody =
      role === 'product-manager'
        ? (artifact as ProductSpec).handoffNotesForArchitect
        : role === 'architect'
          ? (artifact as ArchitectureSpec).handoffNotesForPlanner
          : role === 'planner'
            ? (artifact as ExecutionPlan).handoffNotesForExecutor
            : (artifact as ExecutionReport).summary;

    this.store.appendMessage(runId, {
      from: role,
      to: nextByRole[role],
      type: 'handoff',
      subject: `Stage handoff from ${role} -> ${nextByRole[role]}`,
      body: handoffBody,
      artifactRef,
    });

    for (const q of artifact.questions) {
      this.store.appendMessage(runId, {
        from: role,
        to: q.to,
        type: 'question',
        subject: `${q.blocking ? '[BLOCKING] ' : ''}Question from ${role}`,
        body: q.question,
        artifactRef,
      });
    }
  }

  private async emitVerificationArtifacts(
    runId: string,
    report: ExecutionReport
  ): Promise<void> {
    const snap = await captureWorkspaceSnapshot(this.workspaceRoot);
    const allCmdsPassed =
      report.verificationRuns.length > 0 && report.verificationRuns.every((r) => r.passed);
    const anyCmdFailed = report.verificationRuns.some((r) => !r.passed);
    const missingItems = report.intentChecklist.filter((i) => i.status !== 'met');

    const payload = VerificationPayloadSchema.parse({
      schemaVersion: '0.1',
      runId,
      repoId: this.config.projectName,
      changeId: runId,
      headSha: snap.headSha,
      agentAttribution: `sdlc-staff:executor(${this.config.roles.executor.model || 'default'})`,
      generatedAt: new Date().toISOString(),
      overallRisk: report.overallRisk,
      ciTestStatus: anyCmdFailed ? 'failed' : allCmdsPassed ? 'passed' : 'skipped',
      intentChecklist: report.intentChecklist,
      riskFlags: report.riskFlags.map((flag, idx) => ({
        ruleId: `executor-flag-${idx + 1}`,
        category: 'other',
        severity: report.overallRisk,
        filePath: report.changedFiles[0] ?? 'workspace',
        summary: flag,
      })),
      blastRadius: {
        filesChanged: report.changedFiles.length,
        additions: 0,
        deletions: 0,
        touchedModules: Array.from(
          new Set(
            report.changedFiles.map((f) => {
              const parts = f.replace(/\\/g, '/').split('/');
              return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]!;
            })
          )
        ),
      },
    });

    const failures: Array<{
      id: string;
      source: 'test' | 'intent-check';
      severity: 'low' | 'medium' | 'high' | 'critical';
      message: string;
      suggestedFix?: string;
    }> = [];

    for (const run of report.verificationRuns) {
      if (!run.passed) {
        failures.push({
          id: `cmd-${failures.length + 1}`,
          source: 'test',
          severity: 'high',
          message: `Command "${run.command}" failed (exit ${run.exitCode}): ${run.outputSummary}`,
          suggestedFix: 'Inspect command output and fix failing tests/build inside sandbox.',
        });
      }
    }
    for (const item of missingItems) {
      failures.push({
        id: `intent-${item.criterionId}`,
        source: 'intent-check',
        severity: 'medium',
        message: `Criterion ${item.criterionId} is "${item.status}": ${item.requirement}`,
        suggestedFix: item.evidence,
      });
    }

    const feedback = VerifyFeedbackSchema.parse({
      schemaVersion: '0.1',
      status: failures.length === 0 ? 'pass' : 'fail',
      runId,
      headSha: snap.headSha,
      generatedAt: new Date().toISOString(),
      failures,
      nextAction:
        failures.length === 0
          ? 'Ready for human sign-off at final gate.'
          : 'Request Executor revision with these structured failures.',
    });

    this.store.saveVerificationArtifacts(runId, payload, feedback);
  }
}
