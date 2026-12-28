import type {
  AgentManifest,
  AgentMessage,
  AuditEvent,
  AutonomyMode,
  CheckpointState,
  ExecutionReport,
  LifecycleEvent,
  ProductSpec,
  RiskLevel,
  TokenUsage,
  VerificationPayload,
  VerifyFeedback,
  WorkflowGraphIR,
} from '@hro-kit/schemas';
import type {
  SandboxCapabilities,
  SandboxDestroyOptions,
  SandboxDestroyResult,
  SandboxExecOptions,
  SandboxExecResult,
  SandboxHealth,
  SandboxProvider,
} from '../sandbox/types.js';

export type {
  SandboxCapabilities,
  SandboxDestroyOptions,
  SandboxDestroyResult,
  SandboxExecOptions,
  SandboxExecResult,
  SandboxHealth,
  SandboxProvider,
};

// ============================================================================
// 1. AgentDriver (Sandboxed Coding / Reasoning LLM Execution Adapter)
// ============================================================================

export interface AgentInvokeRequest {
  runId: string;
  workflowId: string;
  nodeId: string;
  sliceId?: string;
  attempt: number;
  agent: AgentManifest;
  workspaceRoot: string;
  workingSubdir?: string;
  systemPrompt: string;
  userPrompt: string;
  schemaRelativePath: string;
  jsonSchema: Record<string, unknown>;
}

export interface AgentInvokeResult {
  rawOutput: string;
  parsedJson: unknown;
  driverId: string;
  modelUsed: string;
  durationMs: number;
  stderr: string;
  tokenUsage?: TokenUsage;
  estimatedCostUsd?: number;
}

export interface AgentDriver {
  readonly id: string;
  /**
   * Whether the underlying driver/runtime natively discovers and loads target-workspace
   * instruction files (e.g. `AGENTS.md` in Antigravity `agy`).
   *
   * When `true`, `WorkflowEngine` skips auto-injecting workspace instruction files into
   * `userPrompt` to avoid double-injection while still honoring explicit `--context` files.
   * Defaults to `false` when omitted so custom drivers receive auto-discovered instructions.
   */
  readonly nativelyLoadsWorkspaceInstructions?: boolean;
  invoke(request: AgentInvokeRequest): Promise<AgentInvokeResult>;
  listAvailableModels?(workspaceRoot: string): Promise<string>;
}

// ============================================================================
// 2. Verifier (Deterministic Diff / AST / Test / Intent Verification Adapter)
// ============================================================================

export interface VerifierCommandRun {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface VerifierRequest {
  runId: string;
  workflowId: string;
  nodeId: string;
  workspaceRoot: string;
  workingSubdir?: string;
  sandbox: SandboxProvider;
  baseRef?: string;
  failOn?: RiskLevel;
  privacyMode?: 'default' | 'strict';
  configPath?: string;
  testCommands: string[];
  testTimeoutSeconds: number;
  requireAllIntentCriteriaMet: boolean;
  agentAttribution?: string;
  productSpec?: ProductSpec;
  executionReports?: ExecutionReport[];
}

export interface VerifierResult {
  payload: VerificationPayload;
  feedback: VerifyFeedback;
  gatePassed: boolean;
  gateReasons: string[];
  commandRuns: VerifierCommandRun[];
  unmetCriteriaCount: number;
}

export interface Verifier {
  readonly id: string;
  verify(request: VerifierRequest): Promise<VerifierResult>;
}

// ============================================================================
// 3. GateTransport (Sync Terminal, Policy Auto-Gate, or Async External HITL)
// ============================================================================

export type GateTransportDecision =
  | { action: 'approve'; rationale: string }
  | { action: 'revise'; feedback: string }
  | { action: 'bounce'; targetNodeId: string; message: string }
  | { action: 'pause'; rationale: string }
  | { action: 'pending'; rationale?: string }
  | { action: 'abort'; rationale: string };

export interface StartInterruptContext {
  runId: string;
  workflowId: string;
  goal: string;
  firstNodeIds: string[];
  autonomyMode: AutonomyMode;
  authMode: string;
  sandboxProvider: string;
}

export interface NodeInterruptContext {
  interruptId: string;
  runId: string;
  workflowId: string;
  nodeId: string;
  nodeKind: 'agent' | 'verify' | 'command' | 'human';
  agentDisplayName?: string;
  autonomyMode: AutonomyMode;
  reason: string;
  firedPredicates: string[];
  digest: string;
  workspaceRoot: string;
  artifactJsonPath?: string;
  artifactMarkdownPath?: string;
  verificationPayloadPath?: string;
  verifyFeedbackPath?: string;
  availableBounceTargets: string[];
  nextNodeIds: string[];
}

export interface GateTransport {
  readonly id: string;
  confirmStart(context: StartInterruptContext): Promise<boolean>;
  requestDecision(context: NodeInterruptContext): Promise<GateTransportDecision>;
}

// ============================================================================
// 4. CheckpointStore (Durable Run State, Artifacts, Message Bus & Audit Store)
// ============================================================================

export interface CreateCheckpointParams {
  runId?: string;
  goal: string;
  contextFiles: string[];
  workflow: WorkflowGraphIR;
  autonomyMode: AutonomyMode;
  baseRef?: string;
  authMode: 'antigravity-oauth' | 'api-gateway';
  sandboxProvider: string;
}

export interface CheckpointSummary {
  runId: string;
  schemaVersion: '1' | '2';
  workflowId: string;
  status: CheckpointState['status'];
  goal: string;
  createdAt: string;
  updatedAt: string;
}

export interface SavedArtifactRef {
  jsonPath: string;
  markdownPath: string;
  hash: string;
}

export interface CheckpointStore {
  readonly id: string;
  getRunDir(runId: string): string;
  createRun(params: CreateCheckpointParams): Promise<CheckpointState> | CheckpointState;
  loadCheckpoint(runId: string): Promise<CheckpointState> | CheckpointState;
  saveCheckpoint(state: CheckpointState): Promise<void> | void;
  listRuns(): Promise<CheckpointSummary[]> | CheckpointSummary[];
  saveGraphIR(runId: string, ir: WorkflowGraphIR): Promise<string> | string;
  loadGraphIR(runId: string): Promise<WorkflowGraphIR> | WorkflowGraphIR;
  writeNodeSchemaFile(
    runId: string,
    nodeId: string,
    schema: Record<string, unknown>,
    sliceId?: string
  ): Promise<string> | string;
  saveNodeArtifact(
    runId: string,
    nodeId: string,
    jsonPayload: unknown,
    markdownContent: string,
    sliceId?: string
  ): Promise<SavedArtifactRef> | SavedArtifactRef;
  loadNodeArtifactJson<T>(
    runId: string,
    nodeId: string,
    sliceId?: string
  ): Promise<T | undefined> | T | undefined;
  saveVerificationArtifacts(
    runId: string,
    nodeId: string,
    payload: VerificationPayload,
    feedback: VerifyFeedback
  ):
    | Promise<{ payloadPath: string; feedbackPath: string }>
    | { payloadPath: string; feedbackPath: string };
  loadVerificationArtifacts(
    runId: string,
    nodeId?: string
  ):
    | Promise<{ payload?: VerificationPayload; feedback?: VerifyFeedback }>
    | { payload?: VerificationPayload; feedback?: VerifyFeedback };
  appendMessage(
    runId: string,
    msg: Omit<AgentMessage, 'id' | 'runId' | 'timestamp'>
  ): Promise<AgentMessage> | AgentMessage;
  listMessages(runId: string): Promise<AgentMessage[]> | AgentMessage[];
  appendAuditRecord(
    runId: string,
    record: LifecycleEvent | AuditEvent
  ): Promise<void> | void;
  listAuditRecords(
    runId: string
  ): Promise<Array<LifecycleEvent | AuditEvent>> | Array<LifecycleEvent | AuditEvent>;
}

// ============================================================================
// 5. TelemetrySink (SEI-Ready Structured Lifecycle Event Stream)
// ============================================================================

export interface TelemetrySink {
  readonly id: string;
  emit(event: LifecycleEvent): Promise<void> | void;
  flush?(): Promise<void> | void;
}

// ============================================================================
// 6. Dependency-Injected DriverBundle
// ============================================================================

export interface DriverBundle {
  agentDrivers: Map<string, AgentDriver>;
  defaultAgentDriverId: string;
  sandbox: SandboxProvider;
  verifiers: Map<string, Verifier>;
  gateTransport: GateTransport;
  checkpointStore: CheckpointStore;
  telemetrySinks: TelemetrySink[];
}
