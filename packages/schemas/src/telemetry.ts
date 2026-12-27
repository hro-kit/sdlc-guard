import { z } from 'zod';
import {
  AgentIdSchema,
  NodeIdSchema,
  RiskLevelSchema,
  SliceIdSchema,
  WorkflowIdSchema,
} from './staff.js';
import { AuditEventSchema } from './verification.js';

// ============================================================================
// SEI-Ready Lifecycle Event Stream & Telemetry Contracts
// ============================================================================

export const LifecycleEventTypeSchema = z.enum([
  'run.started',
  'run.completed',
  'node.started',
  'node.completed',
  'verification.evaluated',
  'remediation.triggered',
  'gate.interrupted',
  'gate.resolved',
  'guard.violated',
]);
export type LifecycleEventType = z.infer<typeof LifecycleEventTypeSchema>;

export const TokenUsageSchema = z.object({
  promptTokens: z.number().int().nonnegative().optional(),
  completionTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const BlastRadiusSummarySchema = z.object({
  filesChanged: z.number().int().nonnegative(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  linesChanged: z.number().int().nonnegative(),
  touchedModules: z.array(z.string()).default([]),
});
export type BlastRadiusSummary = z.infer<typeof BlastRadiusSummarySchema>;

export const GateOutcomeSchema = z.enum([
  'approved',
  'auto_approved',
  'revised',
  'bounced',
  'paused',
  'aborted',
  'failed',
]);
export type GateOutcome = z.infer<typeof GateOutcomeSchema>;

export const LifecycleEventSchema = z.object({
  schemaVersion: z.literal('2'),
  id: z.string().min(1),
  type: LifecycleEventTypeSchema,
  timestamp: z.string().datetime(),
  runId: z.string().min(1),
  workflowId: WorkflowIdSchema,
  nodeId: NodeIdSchema.optional(),
  sliceId: SliceIdSchema.optional(),
  agentId: AgentIdSchema.optional(),
  driver: z.string().optional(),
  model: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  tokenUsage: TokenUsageSchema.optional(),
  estimatedCostUsd: z.number().nonnegative().optional(),
  overallRisk: RiskLevelSchema.optional(),
  blastRadius: BlastRadiusSummarySchema.optional(),
  attempt: z.number().int().nonnegative().optional(),
  remediationCount: z.number().int().nonnegative().optional(),
  gateOutcome: GateOutcomeSchema.optional(),
  firedPredicates: z.array(z.string()).optional(),
  violatedPaths: z.array(z.string()).optional(),
  status: z.string().optional(),
  artifactHash: z.string().optional(),
  headSha: z.string().optional(),
  rationale: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
});
export type LifecycleEvent = z.infer<typeof LifecycleEventSchema>;

export const AuditLogEntrySchema = z.union([LifecycleEventSchema, AuditEventSchema]);
export type AuditLogEntry = z.infer<typeof AuditLogEntrySchema>;
