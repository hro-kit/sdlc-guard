import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  AgentMessageSchema,
  AnyRunStateSchema,
  AuditLogEntrySchema,
  CheckpointStateSchema,
  VerificationPayloadSchema,
  VerifyFeedbackSchema,
  WorkflowGraphIRSchema,
  type AgentMessage,
  type AnyRunState,
  type AuditEvent,
  type CheckpointState,
  type LifecycleEvent,
  type NodeCheckpoint,
  type VerificationPayload,
  type VerifyFeedback,
  type WorkflowGraphIR,
} from '@hro-kit/schemas';
import type {
  CheckpointStore,
  CheckpointSummary,
  CreateCheckpointParams,
  SavedArtifactRef,
} from './interfaces.js';

function writeFileAtomic(targetPath: string, content: string): void {
  mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID().slice(0, 6)}`;
  writeFileSync(tmpPath, content, 'utf8');
  try {
    renameSync(tmpPath, targetPath);
  } catch {
    // Fallback for Windows / VirtioFS transient rename lock
    copyFileSync(tmpPath, targetPath);
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
  }
}

/**
 * First-party durable local filesystem `CheckpointStore` persisting graph-aware
 * checkpoints, compiled `WorkflowGraphIR` snapshots, artifacts, message bus entries,
 * and SEI-ready audit logs under `.sdlc/runs/<run-id>/`.
 */
export class FileSystemCheckpointStore implements CheckpointStore {
  readonly id = 'filesystem';
  readonly runsRoot: string;

  constructor(readonly workspaceRoot: string) {
    this.runsRoot = path.join(workspaceRoot, '.sdlc', 'runs');
  }

  getRunDir(runId: string): string {
    return path.join(this.runsRoot, runId);
  }

  createRun(params: CreateCheckpointParams): CheckpointState {
    const now = new Date().toISOString();
    const shortStamp = now.slice(0, 19).replace(/[-:T]/g, '');
    const runId =
      params.runId ?? `run-${shortStamp}-${randomUUID().slice(0, 6)}`;
    const runDir = this.getRunDir(runId);

    mkdirSync(path.join(runDir, 'artifacts'), { recursive: true });
    mkdirSync(path.join(runDir, 'schemas'), { recursive: true });

    const graphSnapshotPath = this.saveGraphIR(runId, params.workflow);

    const nodes: Record<string, NodeCheckpoint> = {};
    for (const nodeId of params.workflow.nodeOrder) {
      const nodeDef = params.workflow.nodes[nodeId]!;
      nodes[nodeId] = {
        nodeId,
        kind: nodeDef.kind,
        ...(nodeDef.kind === 'agent' ? { agentId: nodeDef.agentId } : {}),
        status: 'pending',
        attempt: 0,
        remediationCount: 0,
        firedPredicates: [],
      };
    }

    const state: CheckpointState = CheckpointStateSchema.parse({
      schemaVersion: '2',
      runId,
      workflowId: params.workflow.id,
      workflowIrHash: params.workflow.irHash,
      graphSnapshotPath,
      goal: params.goal,
      contextFiles: params.contextFiles,
      autonomyMode: params.autonomyMode,
      ...(params.baseRef !== undefined ? { baseRef: params.baseRef } : {}),
      createdAt: now,
      updatedAt: now,
      status: 'created',
      authMode: params.authMode,
      sandboxProvider: params.sandboxProvider,
      nodes,
    });

    this.saveCheckpoint(state);
    return state;
  }

  loadCheckpoint(runId: string): CheckpointState {
    const filePath = path.join(this.getRunDir(runId), 'run.json');
    if (!existsSync(filePath)) {
      throw new Error(`Run "${runId}" not found at ${filePath}`);
    }
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return CheckpointStateSchema.parse(raw);
  }

  /**
   * Loads either a v2 `CheckpointState` or a historical v1 `RunState` for `sdlc-staff status`.
   */
  loadAnyRunState(runId: string): AnyRunState {
    const filePath = path.join(this.getRunDir(runId), 'run.json');
    if (!existsSync(filePath)) {
      throw new Error(`Run "${runId}" not found at ${filePath}`);
    }
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return AnyRunStateSchema.parse(raw);
  }

  saveCheckpoint(state: CheckpointState): void {
    const runDir = this.getRunDir(state.runId);
    const updated: CheckpointState = {
      ...state,
      updatedAt: new Date().toISOString(),
    };
    writeFileAtomic(
      path.join(runDir, 'run.json'),
      JSON.stringify(updated, null, 2)
    );
  }

  listRuns(): CheckpointSummary[] {
    if (!existsSync(this.runsRoot)) return [];
    const dirs = readdirSync(this.runsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();

    const summaries: CheckpointSummary[] = [];
    for (const dir of dirs) {
      const stateFile = path.join(this.runsRoot, dir, 'run.json');
      if (!existsSync(stateFile)) continue;
      try {
        const parsed = AnyRunStateSchema.parse(
          JSON.parse(readFileSync(stateFile, 'utf8'))
        );
        if ('schemaVersion' in parsed && parsed.schemaVersion === '2') {
          summaries.push({
            runId: parsed.runId,
            schemaVersion: '2',
            workflowId: parsed.workflowId,
            status: parsed.status,
            goal: parsed.goal,
            createdAt: parsed.createdAt,
            updatedAt: parsed.updatedAt,
          });
        } else {
          summaries.push({
            runId: parsed.runId,
            schemaVersion: '1',
            workflowId: 'legacy-4-stage',
            status: parsed.status,
            goal: parsed.goal,
            createdAt: parsed.createdAt,
            updatedAt: parsed.updatedAt,
          });
        }
      } catch {
        // ignore partial/non-run directories (such as eval-only dirs)
      }
    }
    return summaries;
  }

  saveGraphIR(runId: string, ir: WorkflowGraphIR): string {
    const relPath = path.join('.sdlc', 'runs', runId, 'graph-ir.json');
    const absPath = path.join(this.workspaceRoot, relPath);
    writeFileAtomic(absPath, JSON.stringify(ir, null, 2));
    return relPath.replace(/\\/g, '/');
  }

  loadGraphIR(runId: string): WorkflowGraphIR {
    const absPath = path.join(this.getRunDir(runId), 'graph-ir.json');
    if (!existsSync(absPath)) {
      throw new Error(`Graph IR snapshot not found for run "${runId}" at ${absPath}`);
    }
    const raw = JSON.parse(readFileSync(absPath, 'utf8')) as unknown;
    return WorkflowGraphIRSchema.parse(raw);
  }

  writeNodeSchemaFile(
    runId: string,
    nodeId: string,
    schema: Record<string, unknown>,
    sliceId?: string
  ): string {
    const fileStem = sliceId ? `${nodeId}--${sliceId}` : nodeId;
    const relPath = path.join(
      '.sdlc',
      'runs',
      runId,
      'schemas',
      `${fileStem}.schema.json`
    );
    const absPath = path.join(this.workspaceRoot, relPath);
    writeFileAtomic(absPath, JSON.stringify(schema, null, 2));
    return relPath.replace(/\\/g, '/');
  }

  saveNodeArtifact(
    runId: string,
    nodeId: string,
    jsonPayload: unknown,
    markdownContent: string,
    sliceId?: string
  ): SavedArtifactRef {
    const fileStem = sliceId ? `${nodeId}--${sliceId}` : nodeId;
    const jsonRel = path.join(
      '.sdlc',
      'runs',
      runId,
      'artifacts',
      `${fileStem}.json`
    );
    const mdRel = path.join(
      '.sdlc',
      'runs',
      runId,
      'artifacts',
      `${fileStem}.md`
    );
    const jsonAbs = path.join(this.workspaceRoot, jsonRel);
    const mdAbs = path.join(this.workspaceRoot, mdRel);

    const serialized = JSON.stringify(jsonPayload, null, 2);
    writeFileAtomic(jsonAbs, serialized);
    writeFileAtomic(mdAbs, markdownContent);

    const hash = createHash('sha256')
      .update(serialized)
      .digest('hex')
      .slice(0, 16);

    return {
      jsonPath: jsonRel.replace(/\\/g, '/'),
      markdownPath: mdRel.replace(/\\/g, '/'),
      hash,
    };
  }

  loadNodeArtifactJson<T>(
    runId: string,
    nodeId: string,
    sliceId?: string
  ): T | undefined {
    const fileStem = sliceId ? `${nodeId}--${sliceId}` : nodeId;
    const jsonAbs = path.join(
      this.getRunDir(runId),
      'artifacts',
      `${fileStem}.json`
    );
    if (!existsSync(jsonAbs)) return undefined;
    return JSON.parse(readFileSync(jsonAbs, 'utf8')) as T;
  }

  saveVerificationArtifacts(
    runId: string,
    nodeId: string,
    payload: VerificationPayload,
    feedback: VerifyFeedback
  ): { payloadPath: string; feedbackPath: string } {
    const artifactsDirRel = path.join('.sdlc', 'runs', runId, 'artifacts');

    // Canonical latest paths under .sdlc/runs/<run-id>/artifacts/ (AC-8)
    const canonicalPayloadRel = path.join(
      artifactsDirRel,
      'verification-payload.json'
    );
    const canonicalFeedbackRel = path.join(
      artifactsDirRel,
      '.verify-feedback.json'
    );

    // Node-scoped paths for multi-verify workflows
    const nodePayloadRel = path.join(
      artifactsDirRel,
      `${nodeId}-verification-payload.json`
    );
    const nodeFeedbackRel = path.join(
      artifactsDirRel,
      `${nodeId}.verify-feedback.json`
    );

    const payloadJson = JSON.stringify(payload, null, 2);
    const feedbackJson = JSON.stringify(feedback, null, 2);

    writeFileAtomic(path.join(this.workspaceRoot, canonicalPayloadRel), payloadJson);
    writeFileAtomic(path.join(this.workspaceRoot, canonicalFeedbackRel), feedbackJson);
    writeFileAtomic(path.join(this.workspaceRoot, nodePayloadRel), payloadJson);
    writeFileAtomic(path.join(this.workspaceRoot, nodeFeedbackRel), feedbackJson);

    return {
      payloadPath: canonicalPayloadRel.replace(/\\/g, '/'),
      feedbackPath: canonicalFeedbackRel.replace(/\\/g, '/'),
    };
  }

  loadVerificationArtifacts(
    runId: string,
    nodeId?: string
  ): { payload?: VerificationPayload; feedback?: VerifyFeedback } {
    const artDir = path.join(this.getRunDir(runId), 'artifacts');
    const payloadFile =
      nodeId && existsSync(path.join(artDir, `${nodeId}-verification-payload.json`))
        ? path.join(artDir, `${nodeId}-verification-payload.json`)
        : path.join(artDir, 'verification-payload.json');

    const feedbackFile =
      nodeId && existsSync(path.join(artDir, `${nodeId}.verify-feedback.json`))
        ? path.join(artDir, `${nodeId}.verify-feedback.json`)
        : path.join(artDir, '.verify-feedback.json');

    const payload = existsSync(payloadFile)
      ? VerificationPayloadSchema.parse(
          JSON.parse(readFileSync(payloadFile, 'utf8'))
        )
      : undefined;
    const feedback = existsSync(feedbackFile)
      ? VerifyFeedbackSchema.parse(
          JSON.parse(readFileSync(feedbackFile, 'utf8'))
        )
      : undefined;

    return {
      ...(payload !== undefined ? { payload } : {}),
      ...(feedback !== undefined ? { feedback } : {}),
    };
  }

  appendMessage(
    runId: string,
    msg: Omit<AgentMessage, 'id' | 'runId' | 'timestamp'>
  ): AgentMessage {
    const full = AgentMessageSchema.parse({
      ...msg,
      id: `msg-${randomUUID().slice(0, 8)}`,
      runId,
      timestamp: new Date().toISOString(),
    });
    const filePath = path.join(this.getRunDir(runId), 'messages.jsonl');
    mkdirSync(path.dirname(filePath), { recursive: true });
    appendFileSync(filePath, `${JSON.stringify(full)}\n`, 'utf8');
    return full;
  }

  listMessages(runId: string): AgentMessage[] {
    const filePath = path.join(this.getRunDir(runId), 'messages.jsonl');
    if (!existsSync(filePath)) return [];
    return readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => AgentMessageSchema.parse(JSON.parse(line)));
  }

  appendAuditRecord(
    runId: string,
    record: LifecycleEvent | AuditEvent
  ): void {
    const validated = AuditLogEntrySchema.parse(record);
    const filePath = path.join(this.getRunDir(runId), 'audit-log.jsonl');
    mkdirSync(path.dirname(filePath), { recursive: true });
    appendFileSync(filePath, `${JSON.stringify(validated)}\n`, 'utf8');
  }

  listAuditRecords(runId: string): Array<LifecycleEvent | AuditEvent> {
    const filePath = path.join(this.getRunDir(runId), 'audit-log.jsonl');
    if (!existsSync(filePath)) return [];
    return readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => AuditLogEntrySchema.parse(JSON.parse(line)));
  }
}
