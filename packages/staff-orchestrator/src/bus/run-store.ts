import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  AgentMessageSchema,
  AuditEventSchema,
  ROLE_JSON_SCHEMAS,
  RunStateSchema,
  STAFF_PIPELINE_ORDER,
  type AgentMessage,
  type AuditEvent,
  type RunState,
  type StaffConfig,
  type StaffRole,
  type VerificationPayload,
  type VerifyFeedback,
} from '@hro-kit/schemas';

const ROLE_ARTIFACT_PREFIX: Record<StaffRole, string> = {
  'product-manager': '01-product-spec',
  architect: '02-architecture-spec',
  planner: '03-execution-plan',
  executor: '04-execution-report',
};

export class RunStore {
  readonly runsRoot: string;

  constructor(readonly workspaceRoot: string) {
    this.runsRoot = path.join(workspaceRoot, '.sdlc', 'runs');
  }

  getRunDir(runId: string): string {
    return path.join(this.runsRoot, runId);
  }

  createRun(params: {
    goal: string;
    contextFiles: string[];
    config: StaffConfig;
  }): RunState {
    const now = new Date().toISOString();
    const shortStamp = now.slice(0, 19).replace(/[-:T]/g, '');
    const runId = `run-${shortStamp}-${randomUUID().slice(0, 6)}`;
    const runDir = this.getRunDir(runId);

    mkdirSync(path.join(runDir, 'artifacts'), { recursive: true });
    mkdirSync(path.join(runDir, 'schemas'), { recursive: true });

    const state: RunState = {
      runId,
      goal: params.goal,
      contextFiles: params.contextFiles,
      createdAt: now,
      updatedAt: now,
      status: 'created',
      currentStageIndex: 0,
      authMode: params.config.auth.mode,
      sandboxProvider: params.config.sandbox.provider,
      stages: STAFF_PIPELINE_ORDER.map((role) => ({
        role,
        status: params.config.roles[role].enabled ? 'pending' : 'skipped',
        attempt: 0,
      })),
    };

    this.saveState(state);
    this.appendAudit(runId, {
      actorId: 'orchestrator',
      actorRole: 'orchestrator',
      action: 'run_created',
      rationale: `Created run for goal: ${params.goal}`,
    });

    return state;
  }

  loadState(runId: string): RunState {
    const filePath = path.join(this.getRunDir(runId), 'run.json');
    if (!existsSync(filePath)) {
      throw new Error(`Run "${runId}" not found at ${filePath}`);
    }
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return RunStateSchema.parse(raw);
  }

  saveState(state: RunState): void {
    const runDir = this.getRunDir(state.runId);
    mkdirSync(runDir, { recursive: true });
    state.updatedAt = new Date().toISOString();
    writeFileSync(path.join(runDir, 'run.json'), JSON.stringify(state, null, 2), 'utf8');
  }

  listRuns(): RunState[] {
    if (!existsSync(this.runsRoot)) return [];
    const dirs = readdirSync(this.runsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();

    const runs: RunState[] = [];
    for (const dir of dirs) {
      const stateFile = path.join(this.runsRoot, dir, 'run.json');
      if (existsSync(stateFile)) {
        try {
          runs.push(this.loadState(dir));
        } catch {
          // ignore malformed partial dirs
        }
      }
    }
    return runs;
  }

  writeRoleSchemaFile(runId: string, role: StaffRole): string {
    const relPath = path.join('.sdlc', 'runs', runId, 'schemas', `${role}.schema.json`);
    const absPath = path.join(this.workspaceRoot, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, JSON.stringify(ROLE_JSON_SCHEMAS[role], null, 2), 'utf8');
    return relPath.replace(/\\/g, '/');
  }

  saveStageArtifact(
    runId: string,
    role: StaffRole,
    jsonPayload: unknown,
    markdownContent: string
  ): { jsonPath: string; markdownPath: string; hash: string } {
    const prefix = ROLE_ARTIFACT_PREFIX[role];
    const jsonRel = path.join('.sdlc', 'runs', runId, 'artifacts', `${prefix}.json`);
    const mdRel = path.join('.sdlc', 'runs', runId, 'artifacts', `${prefix}.md`);
    const jsonAbs = path.join(this.workspaceRoot, jsonRel);
    const mdAbs = path.join(this.workspaceRoot, mdRel);

    mkdirSync(path.dirname(jsonAbs), { recursive: true });
    const serialized = JSON.stringify(jsonPayload, null, 2);
    writeFileSync(jsonAbs, serialized, 'utf8');
    writeFileSync(mdAbs, markdownContent, 'utf8');

    const hash = createHash('sha256').update(serialized).digest('hex').slice(0, 16);
    return {
      jsonPath: jsonRel.replace(/\\/g, '/'),
      markdownPath: mdRel.replace(/\\/g, '/'),
      hash,
    };
  }

  loadStageArtifactJson<T>(runId: string, role: StaffRole): T | undefined {
    const prefix = ROLE_ARTIFACT_PREFIX[role];
    const jsonAbs = path.join(this.getRunDir(runId), 'artifacts', `${prefix}.json`);
    if (!existsSync(jsonAbs)) return undefined;
    return JSON.parse(readFileSync(jsonAbs, 'utf8')) as T;
  }

  saveVerificationArtifacts(
    runId: string,
    payload: VerificationPayload,
    feedback: VerifyFeedback
  ): { payloadPath: string; feedbackPath: string } {
    const payloadRel = path.join('.sdlc', 'runs', runId, 'artifacts', 'verification-payload.json');
    const feedbackRel = path.join('.sdlc', 'runs', runId, 'artifacts', '.verify-feedback.json');
    writeFileSync(
      path.join(this.workspaceRoot, payloadRel),
      JSON.stringify(payload, null, 2),
      'utf8'
    );
    writeFileSync(
      path.join(this.workspaceRoot, feedbackRel),
      JSON.stringify(feedback, null, 2),
      'utf8'
    );
    return {
      payloadPath: payloadRel.replace(/\\/g, '/'),
      feedbackPath: feedbackRel.replace(/\\/g, '/'),
    };
  }

  appendMessage(
    runId: string,
    msg: Omit<AgentMessage, 'id' | 'runId' | 'timestamp'>
  ): AgentMessage {
    const full: AgentMessage = AgentMessageSchema.parse({
      ...msg,
      id: `msg-${randomUUID().slice(0, 8)}`,
      runId,
      timestamp: new Date().toISOString(),
    });
    const filePath = path.join(this.getRunDir(runId), 'messages.jsonl');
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

  appendAudit(
    runId: string,
    event: Omit<AuditEvent, 'id' | 'runId' | 'timestamp'>
  ): AuditEvent {
    const full: AuditEvent = AuditEventSchema.parse({
      ...event,
      id: `aud-${randomUUID().slice(0, 8)}`,
      runId,
      timestamp: new Date().toISOString(),
    });
    const filePath = path.join(this.getRunDir(runId), 'audit-log.jsonl');
    appendFileSync(filePath, `${JSON.stringify(full)}\n`, 'utf8');
    return full;
  }

  listAuditEvents(runId: string): AuditEvent[] {
    const filePath = path.join(this.getRunDir(runId), 'audit-log.jsonl');
    if (!existsSync(filePath)) return [];
    return readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => AuditEventSchema.parse(JSON.parse(line)));
  }
}
