import { z } from 'zod';
import {
  AgentIdSchema,
  ExecutionModeSchema,
  NodeIdSchema,
  ReasoningEffortSchema,
  RiskLevelSchema,
  SliceIdSchema,
  WorkflowIdSchema,
} from './staff.js';
import {
  AuthModeSchema,
  RiskFlagSchema,
  RunStateSchema,
  RunStatusSchema,
  SandboxNameStrategySchema,
  SbxAgentSchema,
  StageStatusSchema,
} from './verification.js';

// ============================================================================
// Declarative Agent Manifests & Output Contracts
// ============================================================================

export const BuiltinOutputSchemaNameSchema = z.enum([
  'ProductSpec',
  'ArchitectureSpec',
  'ExecutionPlan',
  'ExecutionReport',
  'ReviewReport',
]);

export const BuiltinOutputContractSchema = z.object({
  kind: z.literal('builtin'),
  schema: BuiltinOutputSchemaNameSchema,
});

export const JsonSchemaOutputContractSchema = z
  .object({
    kind: z.literal('json-schema'),
    title: z.string().min(1).optional(),
    schema: z.record(z.unknown()).optional(),
    schemaFile: z.string().min(1).optional(),
  })
  .refine(
    (v) => Boolean(v.schema) !== Boolean(v.schemaFile),
    'Provide exactly one of schema or schemaFile for kind="json-schema"'
  );

export const MarkdownOutputContractSchema = z.object({
  kind: z.literal('markdown'),
  sections: z.array(z.string().min(1)).optional(),
});

export const OutputContractSchema = z.union([
  BuiltinOutputContractSchema,
  JsonSchemaOutputContractSchema,
  MarkdownOutputContractSchema,
]);
export type OutputContract = z.infer<typeof OutputContractSchema>;

export const AgentManifestSchema = z.object({
  version: z.literal('2').default('2'),
  id: AgentIdSchema,
  displayName: z.string().min(1),
  description: z.string().default(''),
  extends: AgentIdSchema.optional(),
  systemPrompt: z.string().min(1).optional(),
  systemPromptFile: z.string().min(1).optional(),
  driver: z.string().min(1).default('default'),
  model: z.string().default(''),
  reasoningEffort: ReasoningEffortSchema.default('high'),
  executionMode: ExecutionModeSchema.default('plan'),
  canMutateWorkspace: z.boolean().default(false),
  allowedWriteGlobs: z.array(z.string().min(1)).optional(),
  maxTurns: z.number().int().positive().default(15),
  timeoutSeconds: z.number().int().nonnegative().default(1800),
  inputs: z.array(z.string().min(1)).default([]),
  output: OutputContractSchema.default({ kind: 'markdown' }),
});
export type AgentManifest = z.infer<typeof AgentManifestSchema>;

/**
 * Partial/override manifest used when loading `.sdlc/agents/*` or inline agent overrides
 * prior to merging `extends` preset inheritance so default values do not clobber inherited fields.
 */
export const AgentManifestInputSchema = z.object({
  version: z.literal('2').optional(),
  id: AgentIdSchema,
  displayName: z.string().min(1).optional(),
  description: z.string().optional(),
  extends: AgentIdSchema.optional(),
  systemPrompt: z.string().min(1).optional(),
  systemPromptFile: z.string().min(1).optional(),
  driver: z.string().min(1).optional(),
  model: z.string().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  executionMode: ExecutionModeSchema.optional(),
  canMutateWorkspace: z.boolean().optional(),
  allowedWriteGlobs: z.array(z.string().min(1)).optional(),
  maxTurns: z.number().int().positive().optional(),
  timeoutSeconds: z.number().int().nonnegative().optional(),
  inputs: z.array(z.string().min(1)).optional(),
  output: OutputContractSchema.optional(),
});
export type AgentManifestInput = z.infer<typeof AgentManifestInputSchema>;

// ============================================================================
// Programmable Human-in-the-Loop Gate Policies (gitStream-inspired)
// ============================================================================

export const AutonomyModeSchema = z.enum(['supervised', 'risk-gated', 'autonomous']);
export type AutonomyMode = z.infer<typeof AutonomyModeSchema>;

export const GateModeSchema = z.enum(['always', 'never', 'when']);
export type GateMode = z.infer<typeof GateModeSchema>;

export const BlastRadiusPredicateSchema = z.object({
  maxFilesChanged: z.number().int().nonnegative().optional(),
  maxLinesChanged: z.number().int().nonnegative().optional(),
});
export type BlastRadiusPredicate = z.infer<typeof BlastRadiusPredicateSchema>;

export const GatePredicateSchema = z.object({
  minRisk: RiskLevelSchema.optional(),
  riskCategories: z.array(RiskFlagSchema.shape.category).optional(),
  blastRadius: BlastRadiusPredicateSchema.optional(),
  unmetIntentCriteria: z.boolean().optional(),
  blockingQuestionsToHuman: z.boolean().optional(),
  retriesExhausted: z.boolean().optional(),
  guardViolation: z.boolean().optional(),
  verificationFailed: z.boolean().optional(),
  reviewBlockingFindings: z.boolean().optional(),
});
export type GatePredicate = z.infer<typeof GatePredicateSchema>;

function hasAnyPredicateDefined(pred: GatePredicate | undefined): boolean {
  if (!pred) return false;
  return Object.values(pred).some((v) => {
    if (v === undefined) return false;
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      return Object.values(v).some((inner) => inner !== undefined);
    }
    return true;
  });
}

export const GatePolicySchema = z
  .object({
    mode: GateModeSchema,
    when: GatePredicateSchema.optional(),
    label: z.string().optional(),
  })
  .refine(
    (g) => g.mode !== 'when' || hasAnyPredicateDefined(g.when),
    'GatePolicy with mode="when" requires at least one predicate in "when"'
  );
export type GatePolicy = z.infer<typeof GatePolicySchema>;

// ============================================================================
// Composable Workflow Definitions & Canonical WorkflowGraphIR
// ============================================================================

export const RemediationSpecSchema = z.object({
  targetNodeId: NodeIdSchema,
  maxRetries: z.number().int().min(0).max(10).default(2),
  onExhausted: z.enum(['interrupt', 'fail']).default('interrupt'),
});
export type RemediationSpec = z.infer<typeof RemediationSpecSchema>;

export const FanOutIsolationModeSchema = z.enum(['shared', 'worktree']);
export type FanOutIsolationMode = z.infer<typeof FanOutIsolationModeSchema>;

export const FanOutSpecSchema = z.object({
  sourceNodeId: NodeIdSchema,
  field: z.literal('workSlices').default('workSlices'),
  overlapPolicy: z.enum(['serialize', 'reject']).default('serialize'),
  maxConcurrency: z.number().int().positive().max(16).optional(),
  isolation: FanOutIsolationModeSchema.optional(),
});
export type FanOutSpec = z.infer<typeof FanOutSpecSchema>;

export const AgentNodeOverridesSchema = z.object({
  driver: z.string().min(1).optional(),
  model: z.string().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  executionMode: ExecutionModeSchema.optional(),
  timeoutSeconds: z.number().int().nonnegative().optional(),
  maxTurns: z.number().int().positive().optional(),
  allowedWriteGlobs: z.array(z.string().min(1)).optional(),
});
export type AgentNodeOverrides = z.infer<typeof AgentNodeOverridesSchema>;

export const AgentWorkflowNodeSchema = z.object({
  id: NodeIdSchema,
  kind: z.literal('agent'),
  label: z.string().optional(),
  agentId: AgentIdSchema,
  dependsOn: z.array(NodeIdSchema).default([]),
  inputs: z.array(NodeIdSchema).optional(),
  fanOut: FanOutSpecSchema.optional(),
  overrides: AgentNodeOverridesSchema.optional(),
  gate: GatePolicySchema.optional(),
});
export type AgentWorkflowNode = z.infer<typeof AgentWorkflowNodeSchema>;

export const VerifyWorkflowNodeSchema = z.object({
  id: NodeIdSchema,
  kind: z.literal('verify'),
  label: z.string().optional(),
  dependsOn: z.array(NodeIdSchema).default([]),
  verifier: z.string().min(1).default('verify-cli'),
  baseRef: z.string().min(1).optional(),
  failOn: RiskLevelSchema.optional(),
  privacyMode: z.enum(['default', 'strict']).optional(),
  configPath: z.string().min(1).optional(),
  testCommands: z.array(z.string().min(1)).default([]),
  testTimeoutSeconds: z.number().int().positive().default(300),
  requireAllIntentCriteriaMet: z.boolean().default(false),
  remediation: RemediationSpecSchema.optional(),
  gate: GatePolicySchema.optional(),
});
export type VerifyWorkflowNode = z.infer<typeof VerifyWorkflowNodeSchema>;

export const CommandWorkflowNodeSchema = z.object({
  id: NodeIdSchema,
  kind: z.literal('command'),
  label: z.string().optional(),
  dependsOn: z.array(NodeIdSchema).default([]),
  commands: z.array(z.string().min(1)).min(1),
  timeoutSeconds: z.number().int().positive().default(300),
  readOnlyWorkspace: z.boolean().default(false),
  remediation: RemediationSpecSchema.optional(),
  gate: GatePolicySchema.optional(),
});
export type CommandWorkflowNode = z.infer<typeof CommandWorkflowNodeSchema>;

export const HumanWorkflowNodeSchema = z.object({
  id: NodeIdSchema,
  kind: z.literal('human'),
  label: z.string().optional(),
  dependsOn: z.array(NodeIdSchema).default([]),
  prompt: z.string().min(1).default('Review upstream outputs and approve continuation.'),
  gate: GatePolicySchema.optional(),
});
export type HumanWorkflowNode = z.infer<typeof HumanWorkflowNodeSchema>;

export const WorkflowNodeSchema = z.discriminatedUnion('kind', [
  AgentWorkflowNodeSchema,
  VerifyWorkflowNodeSchema,
  CommandWorkflowNodeSchema,
  HumanWorkflowNodeSchema,
]);
export type WorkflowNode = z.infer<typeof WorkflowNodeSchema>;

export const WorkflowDefinitionSchema = z.object({
  version: z.literal('2').default('2'),
  id: WorkflowIdSchema,
  name: z.string().min(1),
  description: z.string().default(''),
  defaultAutonomy: AutonomyModeSchema.default('risk-gated'),
  defaultGate: GatePolicySchema.default({ mode: 'never' }),
  requireStartApproval: z.boolean().default(false),
  maxConcurrency: z.number().int().positive().max(16).default(4),
  nodes: z.array(WorkflowNodeSchema).min(1),
});
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

export const WorkflowEdgeSchema = z.object({
  from: NodeIdSchema,
  to: NodeIdSchema,
  kind: z.enum(['dependency', 'remediation']),
  maxRetries: z.number().int().min(0).max(10).optional(),
  onExhausted: z.enum(['interrupt', 'fail']).optional(),
});
export type WorkflowEdge = z.infer<typeof WorkflowEdgeSchema>;

export const WorkflowGraphIRSchema = z.object({
  schemaVersion: z.literal('2'),
  id: WorkflowIdSchema,
  name: z.string().min(1),
  description: z.string().default(''),
  defaultAutonomy: AutonomyModeSchema,
  defaultGate: GatePolicySchema,
  requireStartApproval: z.boolean(),
  maxConcurrency: z.number().int().positive().max(16),
  nodeOrder: z.array(NodeIdSchema).min(1),
  nodes: z.record(NodeIdSchema, WorkflowNodeSchema),
  edges: z.array(WorkflowEdgeSchema),
  resolvedAgents: z.record(AgentIdSchema, AgentManifestSchema),
  irHash: z.string().min(1),
});
export type WorkflowGraphIR = z.infer<typeof WorkflowGraphIRSchema>;

// ============================================================================
// Factory v2 Configuration Schema
// ============================================================================

export const FactorySandboxConfigSchema = z.object({
  provider: z.enum(['sbx', 'docker']).default('sbx'),
  sandboxName: z.string().min(1).default('sdlc-staff-workspace'),
  sandboxNameStrategy: SandboxNameStrategySchema.default('per-workspace'),
  sbxAgent: SbxAgentSchema.optional(),
  sbxKit: z.string().default('docker.io/sbx/antigravity-kit:latest'),
  networkPolicy: z.enum(['strict', 'balanced', 'open']).default('balanced'),
  dockerImage: z.string().min(1).default('sdlc-staff-agent:local'),
  strictReadOnlyGuard: z.boolean().default(true),
  sharedAuthVolumeName: z.string().min(1).optional(),
});
export type FactorySandboxConfig = z.infer<typeof FactorySandboxConfigSchema>;

export const FactoryAuthConfigSchema = z.object({
  mode: AuthModeSchema.default('antigravity-oauth'),
  apiProvider: z
    .enum(['gemini', 'anthropic', 'openai', 'openai-compatible'])
    .default('gemini'),
  apiBaseUrl: z.string().default(''),
  apiKeyEnvVar: z.string().default('GEMINI_API_KEY'),
  sbxSecretName: z.string().default('google'),
});
export type FactoryAuthConfig = z.infer<typeof FactoryAuthConfigSchema>;

export const DEFAULT_WORKSPACE_INSTRUCTION_FILES = ['AGENTS.md'] as const;
export const DEFAULT_INSTRUCTION_MAX_CHARS = 24_000;

export const FactoryContextConfigSchema = z.object({
  instructionFiles: z
    .array(z.string().min(1))
    .default([...DEFAULT_WORKSPACE_INSTRUCTION_FILES]),
  maxInstructionChars: z
    .number()
    .int()
    .positive()
    .default(DEFAULT_INSTRUCTION_MAX_CHARS),
});
export type FactoryContextConfig = z.infer<typeof FactoryContextConfigSchema>;

export const FactoryConfigSchema = z.object({
  version: z.literal('2').default('2'),
  projectName: z.string().min(1).default('sdlc-project'),
  defaultWorkflow: WorkflowIdSchema.default('pm-arch-exec'),
  defaultAutonomy: AutonomyModeSchema.default('risk-gated'),
  sandbox: FactorySandboxConfigSchema.default({}),
  auth: FactoryAuthConfigSchema.default({}),
  context: FactoryContextConfigSchema.default({}),
  agents: z.record(AgentIdSchema, AgentManifestInputSchema).default({}),
  workflows: z.record(WorkflowIdSchema, WorkflowDefinitionSchema).default({}),
});
export type FactoryConfig = z.infer<typeof FactoryConfigSchema>;

// ============================================================================
// Graph-Aware Checkpoint State & Durable Interrupts
// ============================================================================

export const SliceCheckpointSchema = z.object({
  sliceId: SliceIdSchema,
  status: StageStatusSchema,
  attempt: z.number().int().nonnegative().default(0),
  allowedWriteGlobs: z.array(z.string()).default([]),
  startedAt: z.string().datetime().optional(),
  completedAt: z.string().datetime().optional(),
  durationMs: z.number().nonnegative().optional(),
  artifactJsonPath: z.string().optional(),
  artifactMarkdownPath: z.string().optional(),
  artifactHash: z.string().optional(),
  lastError: z.string().optional(),
});
export type SliceCheckpoint = z.infer<typeof SliceCheckpointSchema>;

export const NodeCheckpointSchema = z.object({
  nodeId: NodeIdSchema,
  kind: z.enum(['agent', 'verify', 'command', 'human']),
  agentId: AgentIdSchema.optional(),
  status: StageStatusSchema,
  attempt: z.number().int().nonnegative().default(0),
  remediationCount: z.number().int().nonnegative().default(0),
  driverUsed: z.string().optional(),
  modelUsed: z.string().optional(),
  startedAt: z.string().datetime().optional(),
  completedAt: z.string().datetime().optional(),
  durationMs: z.number().nonnegative().optional(),
  artifactJsonPath: z.string().optional(),
  artifactMarkdownPath: z.string().optional(),
  artifactHash: z.string().optional(),
  verificationPayloadPath: z.string().optional(),
  verifyFeedbackPath: z.string().optional(),
  overallRisk: RiskLevelSchema.optional(),
  ciTestStatus: z.enum(['passed', 'failed', 'skipped']).optional(),
  gatePassed: z.boolean().optional(),
  firedPredicates: z.array(z.string()).default([]),
  approvedAt: z.string().datetime().optional(),
  approvalRationale: z.string().optional(),
  lastError: z.string().optional(),
  slices: z.record(SliceIdSchema, SliceCheckpointSchema).optional(),
});
export type NodeCheckpoint = z.infer<typeof NodeCheckpointSchema>;

export const InterruptStateSchema = z.object({
  interruptId: z.string().min(1),
  nodeId: NodeIdSchema,
  reason: z.string().min(1),
  firedPredicates: z.array(z.string()).default([]),
  createdAt: z.string().datetime(),
  artifactJsonPath: z.string().optional(),
  artifactMarkdownPath: z.string().optional(),
  verificationPayloadPath: z.string().optional(),
  availableBounceTargets: z.array(NodeIdSchema).default([]),
});
export type InterruptState = z.infer<typeof InterruptStateSchema>;

export const CheckpointStateSchema = z.object({
  schemaVersion: z.literal('2'),
  runId: z.string().min(1),
  workflowId: WorkflowIdSchema,
  workflowIrHash: z.string().min(1),
  graphSnapshotPath: z.string().min(1),
  goal: z.string().min(1),
  contextFiles: z.array(z.string()).default([]),
  autonomyMode: AutonomyModeSchema,
  baseRef: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  status: RunStatusSchema,
  authMode: AuthModeSchema,
  sandboxProvider: z.string().min(1),
  nodes: z.record(NodeIdSchema, NodeCheckpointSchema),
  activeInterrupt: InterruptStateSchema.optional(),
});
export type CheckpointState = z.infer<typeof CheckpointStateSchema>;

export const AnyRunStateSchema = z.union([CheckpointStateSchema, RunStateSchema]);
export type AnyRunState = z.infer<typeof AnyRunStateSchema>;
