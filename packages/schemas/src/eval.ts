import { z } from 'zod';
import {
  AutonomyModeSchema,
  WorkflowDefinitionSchema,
} from './factory.js';
import {
  NodeIdSchema,
  RiskLevelSchema,
  SliceIdSchema,
  SlugIdSchema,
  WorkflowIdSchema,
} from './staff.js';
import {
  LifecycleEventTypeSchema,
  TokenUsageSchema,
} from './telemetry.js';
import {
  RiskFlagSchema,
  RunStatusSchema,
} from './verification.js';

// ============================================================================
// Dual-Mode Workflow Evaluation Harness Contracts
// ============================================================================

export const EvalModeSchema = z.enum(['simulated', 'live']);
export type EvalMode = z.infer<typeof EvalModeSchema>;

export const EvalFileMutationSchema = z.object({
  path: z.string().min(1),
  action: z.enum(['write', 'delete']).default('write'),
  content: z.string().optional(),
});
export type EvalFileMutation = z.infer<typeof EvalFileMutationSchema>;

export const SimulatedNodeStepSchema = z.object({
  nodeId: NodeIdSchema,
  attempt: z.number().int().positive().optional(),
  sliceId: SliceIdSchema.optional(),
  output: z.unknown(),
  fileMutations: z.array(EvalFileMutationSchema).default([]),
  delayMs: z.number().int().nonnegative().default(0),
  tokenUsage: TokenUsageSchema.optional(),
  estimatedCostUsd: z.number().nonnegative().optional(),
});
export type SimulatedNodeStep = z.infer<typeof SimulatedNodeStepSchema>;

export const SimulatedGateStepSchema = z.object({
  nodeId: NodeIdSchema,
  action: z.enum(['approve', 'revise', 'bounce', 'pause', 'pending', 'abort']),
  rationale: z.string().optional(),
  feedback: z.string().optional(),
  targetNodeId: NodeIdSchema.optional(),
  resumeAction: z.enum(['approve', 'abort']).optional(),
});
export type SimulatedGateStep = z.infer<typeof SimulatedGateStepSchema>;

export const ScenarioAssertionsSchema = z.object({
  expectedStatus: RunStatusSchema,
  executedNodesIncludes: z.array(NodeIdSchema).default([]),
  executedNodesExcludes: z.array(NodeIdSchema).default([]),
  remediationBounds: z
    .array(
      z.object({
        nodeId: NodeIdSchema,
        min: z.number().int().nonnegative().optional(),
        max: z.number().int().nonnegative().optional(),
      })
    )
    .default([]),
  expectedOverallRisk: z
    .union([
      RiskLevelSchema,
      z.object({
        min: RiskLevelSchema.optional(),
        max: RiskLevelSchema.optional(),
      }),
    ])
    .optional(),
  expectedRiskCategories: z.array(RiskFlagSchema.shape.category).default([]),
  expectedCiTestStatus: z.enum(['passed', 'failed', 'skipped']).optional(),
  expectedFiredPredicates: z.array(z.string().min(1)).default([]),
  expectInterruptOnNodes: z.array(NodeIdSchema).default([]),
  expectNoInterruptOnNodes: z.array(NodeIdSchema).default([]),
  expectGuardViolationOnNodes: z.array(NodeIdSchema).default([]),
  expectViolatedPathsIncludes: z.array(z.string().min(1)).default([]),
  expectParallelWave: z.array(z.array(NodeIdSchema).min(2)).default([]),
  expectMinWorkSlicesExecuted: z.number().int().nonnegative().optional(),
  expectTelemetryEvents: z.array(LifecycleEventTypeSchema).default([]),
  expectVerifyFeedbackWritten: z.boolean().optional(),
  expectIrHashParityWithBuilder: z.boolean().optional(),
  assertFilesExist: z.array(z.string().min(1)).default([]),
});
export type ScenarioAssertions = z.infer<typeof ScenarioAssertionsSchema>;

export const EvaluationScenarioSchema = z.object({
  schemaVersion: z.literal('2').default('2'),
  id: SlugIdSchema,
  name: z.string().min(1),
  description: z.string().min(1),
  supportedModes: z.array(EvalModeSchema).min(1).default(['simulated', 'live']),
  workflow: z.union([WorkflowIdSchema, WorkflowDefinitionSchema]),
  autonomy: AutonomyModeSchema.default('risk-gated'),
  goal: z.string().min(1),
  contextFiles: z.array(z.string()).default([]),
  fixture: z.object({
    files: z.record(z.string(), z.string()),
    dirtyFiles: z.record(z.string(), z.string()).default({}),
    initialCommitMessage: z.string().default('chore: init eval fixture'),
  }),
  simulatedScript: z
    .object({
      steps: z.array(SimulatedNodeStepSchema).default([]),
      gateSteps: z.array(SimulatedGateStepSchema).default([]),
    })
    .optional(),
  liveTimeoutSeconds: z.number().int().positive().default(900),
  assertions: ScenarioAssertionsSchema,
});
export type EvaluationScenario = z.infer<typeof EvaluationScenarioSchema>;

export const ScenarioAssertionResultSchema = z.object({
  name: z.string().min(1),
  passed: z.boolean(),
  expected: z.string(),
  actual: z.string(),
  message: z.string(),
});
export type ScenarioAssertionResult = z.infer<typeof ScenarioAssertionResultSchema>;

export const ScenarioEvalResultSchema = z.object({
  scenarioId: SlugIdSchema,
  name: z.string().min(1),
  workflowId: WorkflowIdSchema,
  mode: EvalModeSchema,
  autonomyMode: AutonomyModeSchema,
  status: z.enum(['passed', 'failed', 'skipped']),
  skipReason: z.string().optional(),
  runId: z.string().optional(),
  durationMs: z.number().nonnegative(),
  executedNodes: z.array(NodeIdSchema).default([]),
  remediationCounts: z.record(NodeIdSchema, z.number().int().nonnegative()).default({}),
  overallRisk: RiskLevelSchema.optional(),
  ciTestStatus: z.enum(['passed', 'failed', 'skipped']).optional(),
  firedPredicates: z.array(z.string()).default([]),
  guardViolationCount: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative().optional(),
  estimatedCostUsd: z.number().nonnegative().optional(),
  assertions: z.array(ScenarioAssertionResultSchema).default([]),
  error: z.string().optional(),
});
export type ScenarioEvalResult = z.infer<typeof ScenarioEvalResultSchema>;

export const EvaluationReportSchema = z.object({
  schemaVersion: z.literal('2'),
  evalRunId: z.string().min(1),
  generatedAt: z.string().datetime(),
  mode: EvalModeSchema,
  sandboxProvider: z.string().min(1),
  summary: z.object({
    total: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    passRate: z.number().min(0).max(1),
    totalDurationMs: z.number().nonnegative(),
    totalTokens: z.number().int().nonnegative().optional(),
    totalEstimatedCostUsd: z.number().nonnegative().optional(),
  }),
  scenarios: z.array(ScenarioEvalResultSchema),
});
export type EvaluationReport = z.infer<typeof EvaluationReportSchema>;
