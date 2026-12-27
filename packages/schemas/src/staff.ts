import { z } from 'zod';

// ============================================================================
// Layer 1 Open Slug Identifiers
// ============================================================================

export const SlugIdSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-_]{0,63}$/,
    'Identifier must match ^[a-z0-9][a-z0-9-_]{0,63}$'
  );
export type SlugId = z.infer<typeof SlugIdSchema>;

export const AgentIdSchema = SlugIdSchema;
export type AgentId = z.infer<typeof AgentIdSchema>;

export const NodeIdSchema = SlugIdSchema;
export type NodeId = z.infer<typeof NodeIdSchema>;

export const WorkflowIdSchema = SlugIdSchema;
export type WorkflowId = z.infer<typeof WorkflowIdSchema>;

export const SliceIdSchema = SlugIdSchema;
export type SliceId = z.infer<typeof SliceIdSchema>;

// ============================================================================
// Core Staff Roles & Pipeline Definitions (v1 Backwards-Compatible)
// ============================================================================

export const StaffRoleSchema = z.enum([
  'product-manager',
  'architect',
  'planner',
  'executor',
]);
export type StaffRole = z.infer<typeof StaffRoleSchema>;

export const STAFF_PIPELINE_ORDER: readonly StaffRole[] = [
  'product-manager',
  'architect',
  'planner',
  'executor',
] as const;

export const ReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const ExecutionModeSchema = z.enum(['plan', 'accept-edits', 'auto']);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

export const RiskLevelSchema = z.enum(['low', 'medium', 'high', 'critical']);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

// ============================================================================
// Inter-Agent Communication Bus (Shared Context Graph)
// ============================================================================

export const AgentMessageActorSchema = z.union([
  StaffRoleSchema,
  z.enum(['human', 'orchestrator']),
  SlugIdSchema,
]);
export type AgentMessageActor = z.infer<typeof AgentMessageActorSchema>;

export const AgentMessageTypeSchema = z.enum([
  'handoff',
  'question',
  'clarification',
  'feedback',
  'revision_request',
  'approval',
  'rejection',
  'verification_alert',
  'remediation_feedback',
]);
export type AgentMessageType = z.infer<typeof AgentMessageTypeSchema>;

export const AgentMessageSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  timestamp: z.string().datetime(),
  from: AgentMessageActorSchema,
  to: z.union([AgentMessageActorSchema, z.literal('all')]),
  type: AgentMessageTypeSchema,
  subject: z.string().min(1),
  body: z.string().min(1),
  artifactRef: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
});
export type AgentMessage = z.infer<typeof AgentMessageSchema>;

export const OutgoingQuestionSchema = z.object({
  to: z.union([StaffRoleSchema, z.literal('human'), SlugIdSchema]),
  question: z.string().min(1),
  blocking: z.boolean().default(false),
});
export type OutgoingQuestion = z.infer<typeof OutgoingQuestionSchema>;

// ============================================================================
// Stage 1 Output: Product Manager -> ProductSpec
// ============================================================================

export const AcceptanceCriterionSchema = z.object({
  id: z.string().min(1),
  requirement: z.string().min(1),
  verificationMethod: z.enum([
    'unit-test',
    'integration-test',
    'schema-check',
    'manual-review',
    'ci-check',
  ]),
  priority: z.enum(['must', 'should', 'could']).default('must'),
});
export type AcceptanceCriterion = z.infer<typeof AcceptanceCriterionSchema>;

export const ProductSpecSchema = z.object({
  title: z.string().min(1),
  problemStatement: z.string().min(1),
  targetUsers: z.array(z.string().min(1)).min(1),
  goals: z.array(z.string().min(1)).min(1),
  nonGoals: z.array(z.string().min(1)),
  acceptanceCriteria: z.array(AcceptanceCriterionSchema).min(1),
  constraints: z.array(z.string().min(1)),
  handoffNotesForArchitect: z.string().min(1),
  questions: z.array(OutgoingQuestionSchema).default([]),
});
export type ProductSpec = z.infer<typeof ProductSpecSchema>;

// ============================================================================
// Stage 2 Output: Architect -> ArchitectureSpec (with optional workSlices)
// ============================================================================

export const ArchitecturalDecisionSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  decision: z.string().min(1),
  rationale: z.string().min(1),
  tradeoffs: z.array(z.string()).default([]),
});
export type ArchitecturalDecision = z.infer<typeof ArchitecturalDecisionSchema>;

export const ModuleBoundarySchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  responsibility: z.string().min(1),
  licenseBoundary: z.enum(['oss', 'ee']).default('oss'),
  dependsOn: z.array(z.string()).default([]),
});
export type ModuleBoundary = z.infer<typeof ModuleBoundarySchema>;

export const RiskSurfaceSchema = z.object({
  area: z.string().min(1),
  level: RiskLevelSchema,
  mitigation: z.string().min(1),
});
export type RiskSurface = z.infer<typeof RiskSurfaceSchema>;

export const WorkSliceSchema = z.object({
  id: SliceIdSchema,
  title: z.string().min(1),
  description: z.string().min(1),
  allowedWriteGlobs: z.array(z.string().min(1)).min(1),
  targetPaths: z.array(z.string().min(1)).default([]),
  acceptanceCriteriaIds: z.array(z.string().min(1)).default([]),
  dependsOn: z.array(SliceIdSchema).default([]),
  verificationCommands: z.array(z.string().min(1)).default([]),
  riskLevel: RiskLevelSchema.default('low'),
});
export type WorkSlice = z.infer<typeof WorkSliceSchema>;

export const ArchitectureSpecSchema = z.object({
  summary: z.string().min(1),
  modules: z.array(ModuleBoundarySchema).min(1),
  contractsAndSchemas: z.array(
    z.object({
      name: z.string().min(1),
      description: z.string().min(1),
      definitionHint: z.string().min(1),
    })
  ),
  decisions: z.array(ArchitecturalDecisionSchema).min(1),
  securityAndIsolationInvariants: z.array(z.string().min(1)).min(1),
  riskSurfaces: z.array(RiskSurfaceSchema).default([]),
  workSlices: z.array(WorkSliceSchema).optional(),
  handoffNotes: z.string().min(1).optional(),
  handoffNotesForPlanner: z.string().default(''),
  questions: z.array(OutgoingQuestionSchema).default([]),
});
export type ArchitectureSpec = z.infer<typeof ArchitectureSpecSchema>;

// ============================================================================
// Stage 3 Output: Planner -> ExecutionPlan (Optional in v2 workflows)
// ============================================================================

export const PlannedTaskSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  filesToCreateOrModify: z.array(z.string().min(1)).min(1),
  acceptanceCriteriaIds: z.array(z.string()).default([]),
  verificationCommands: z.array(z.string()).default([]),
  riskLevel: RiskLevelSchema.default('low'),
});
export type PlannedTask = z.infer<typeof PlannedTaskSchema>;

export const ExecutionPlanSchema = z.object({
  summary: z.string().min(1),
  prerequisites: z.array(z.string()).default([]),
  tasks: z.array(PlannedTaskSchema).min(1),
  globalVerificationCommands: z.array(z.string().min(1)).min(1),
  rollbackStrategy: z.string().min(1),
  handoffNotesForExecutor: z.string().min(1),
  questions: z.array(OutgoingQuestionSchema).default([]),
});
export type ExecutionPlan = z.infer<typeof ExecutionPlanSchema>;

// ============================================================================
// Stage 4 Output: Executor -> ExecutionReport
// ============================================================================

export const IntentCheckItemSchema = z.object({
  criterionId: z.string().min(1),
  requirement: z.string().min(1),
  status: z.enum(['met', 'partial', 'missing']),
  evidence: z.string().min(1),
});
export type IntentCheckItem = z.infer<typeof IntentCheckItemSchema>;

export const VerificationCommandResultSchema = z.object({
  command: z.string().min(1),
  exitCode: z.number().int(),
  passed: z.boolean(),
  outputSummary: z.string(),
});
export type VerificationCommandResult = z.infer<typeof VerificationCommandResultSchema>;

export const ExecutionReportSchema = z.object({
  summary: z.string().min(1),
  completedTaskIds: z.array(z.string()),
  blockedTaskIds: z.array(z.string()).default([]),
  changedFiles: z.array(z.string()),
  intentChecklist: z.array(IntentCheckItemSchema).min(1),
  verificationRuns: z.array(VerificationCommandResultSchema).default([]),
  overallRisk: RiskLevelSchema,
  riskFlags: z.array(z.string()).default([]),
  followUpNotes: z.string().default(''),
  questions: z.array(OutgoingQuestionSchema).default([]),
});
export type ExecutionReport = z.infer<typeof ExecutionReportSchema>;

// ============================================================================
// Reviewer Output: Security / QA / Custom Reviewer -> ReviewReport
// ============================================================================

export const ReviewFindingSchema = z.object({
  id: z.string().min(1),
  severity: RiskLevelSchema,
  category: z.string().min(1),
  filePath: z.string().optional(),
  summary: z.string().min(1),
  recommendation: z.string().min(1),
  blocking: z.boolean().default(false),
});
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

export const ReviewReportSchema = z.object({
  reviewerId: AgentIdSchema.optional(),
  summary: z.string().min(1),
  verdict: z.enum(['approve', 'request_changes', 'comment']),
  overallRisk: RiskLevelSchema,
  findings: z.array(ReviewFindingSchema).default([]),
  checkedPaths: z.array(z.string()).default([]),
  questions: z.array(OutgoingQuestionSchema).default([]),
});
export type ReviewReport = z.infer<typeof ReviewReportSchema>;
