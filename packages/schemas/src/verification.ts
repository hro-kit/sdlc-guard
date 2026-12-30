import { z } from 'zod';
import {
  ExecutionModeSchema,
  ReasoningEffortSchema,
  RiskLevelSchema,
  StaffRoleSchema,
  IntentCheckItemSchema,
} from './staff.js';

// ============================================================================
// Verification Core Schemas
// ============================================================================

export const RiskFlagSchema = z.object({
  ruleId: z.string().min(1),
  category: z.enum([
    'db-migration',
    'auth-security',
    'public-api',
    'dependency',
    'high-churn',
    'infra-sandbox',
    'other',
  ]),
  severity: RiskLevelSchema,
  filePath: z.string().min(1),
  summary: z.string().min(1),
  hunkSnippet: z.string().optional(),
});
export type RiskFlag = z.infer<typeof RiskFlagSchema>;

export const VerificationPayloadSchema = z.object({
  schemaVersion: z.literal('0.1'),
  runId: z.string().min(1),
  repoId: z.string().min(1),
  changeId: z.string().min(1),
  headSha: z.string().min(1),
  agentAttribution: z.string().min(1),
  generatedAt: z.string().datetime(),
  overallRisk: RiskLevelSchema,
  ciTestStatus: z.enum(['passed', 'failed', 'skipped']),
  intentChecklist: z.array(IntentCheckItemSchema),
  riskFlags: z.array(RiskFlagSchema),
  blastRadius: z.object({
    filesChanged: z.number().int().nonnegative(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    touchedModules: z.array(z.string()),
  }),
  sanitizedTestTail: z.string().optional(),
});
export type VerificationPayload = z.infer<typeof VerificationPayloadSchema>;

export const VerifyFeedbackSchema = z.object({
  schemaVersion: z.literal('0.1'),
  status: z.enum(['pass', 'fail', 'needs_revision']),
  runId: z.string().min(1),
  headSha: z.string().min(1),
  generatedAt: z.string().datetime(),
  failures: z.array(
    z.object({
      id: z.string().min(1),
      source: z.enum(['test', 'risk-rule', 'intent-check', 'human-gate', 'sandbox-guard']),
      severity: RiskLevelSchema,
      message: z.string().min(1),
      filePath: z.string().optional(),
      suggestedFix: z.string().optional(),
    })
  ),
  nextAction: z.string().min(1),
});
export type VerifyFeedback = z.infer<typeof VerifyFeedbackSchema>;

// ============================================================================
// Governance & Immutable Audit Log
// ============================================================================

export const AuditActionSchema = z.enum([
  'run_created',
  'stage_started',
  'stage_completed',
  'stage_failed',
  'gate_approved',
  'gate_revision_requested',
  'gate_aborted',
  'message_sent',
  'sandbox_guard_violation',
  'run_completed',
]);
export type AuditAction = z.infer<typeof AuditActionSchema>;

export const AuditEventSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  timestamp: z.string().datetime(),
  actorId: z.string().min(1),
  actorRole: z.union([StaffRoleSchema, z.enum(['human', 'orchestrator'])]),
  action: AuditActionSchema,
  stage: StaffRoleSchema.optional(),
  headSha: z.string().optional(),
  artifactHash: z.string().optional(),
  rationale: z.string().default(''),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

// ============================================================================
// Staff Orchestrator Configuration (Single Auth for All Roles!)
// ============================================================================

export const RoleConfigSchema = z.object({
  enabled: z.boolean().default(true),
  model: z.string().default(''),
  reasoningEffort: ReasoningEffortSchema.default('high'),
  executionMode: ExecutionModeSchema.default('plan'),
  canMutateWorkspace: z.boolean().default(false),
  maxTurns: z.number().int().positive().default(15),
  /** Timeout in seconds for this role. Set to 0 for no timeout (wait until completion). */
  timeoutSeconds: z.number().int().nonnegative().default(1800),
});
export type RoleConfig = z.infer<typeof RoleConfigSchema>;

export const SandboxNameStrategySchema = z.enum(['static', 'per-workspace']);
export type SandboxNameStrategy = z.infer<typeof SandboxNameStrategySchema>;

export const AuthModeSchema = z.enum([
  'antigravity-oauth',
  'claude-code',
  'codex-cli',
  'gemini-cli',
  'opencode',
  'copilot-cli',
  'cursor-cli',
  'api-gateway',
]);
export type AuthMode = z.infer<typeof AuthModeSchema>;

export const SbxAgentSchema = z.enum([
  'antigravity',
  'claude',
  'codex',
  'gemini',
  'opencode',
  'copilot',
  'cursor',
  'shell',
]);
export type SbxAgent = z.infer<typeof SbxAgentSchema>;

export const StaffConfigSchema = z.object({
  version: z.literal('1'),
  projectName: z.string().min(1),
  sandbox: z.object({
    provider: z.enum(['sbx', 'docker']),
    sandboxName: z.string().min(1),
    sandboxNameStrategy: SandboxNameStrategySchema.optional(),
    sbxAgent: SbxAgentSchema.optional(),
    sbxKit: z.string().default('docker.io/sbx/antigravity-kit:latest'),
    networkPolicy: z.enum(['strict', 'balanced', 'open']).default('balanced'),
    dockerImage: z.string().min(1).default('sdlc-staff-agent:local'),
    strictReadOnlyGuard: z.boolean().default(true),
    sharedAuthVolumeName: z.string().min(1).optional(),
  }),
  auth: z.object({
    /**
     * Single authentication strategy shared across ALL agents and ALL models:
     * - 'antigravity-oauth': Authenticate once via Google OAuth inside the sbx Antigravity sandbox;
     *   all roles share that single Gemini Pro / Antigravity session with different models/effort.
     * - 'claude-code': Authenticate once via native Claude Code CLI inside the isolated sbx Claude
     *   sandbox or hardened Docker container (OAuth subscription login or ANTHROPIC_API_KEY / sbx secret).
     * - 'api-gateway': Authenticate once via a single enterprise API key / OAuth bearer token
     *   (stored once in sbx secret store or env) for Gemini, Anthropic, OpenAI, or an OpenAI-compatible gateway.
     */
    mode: AuthModeSchema,
    apiProvider: z.enum(['gemini', 'anthropic', 'openai', 'openai-compatible']).default('gemini'),
    apiBaseUrl: z.string().default(''),
    apiKeyEnvVar: z.string().default('GEMINI_API_KEY'),
    sbxSecretName: z.string().default('google'),
  }),
  roles: z.object({
    'product-manager': RoleConfigSchema,
    architect: RoleConfigSchema,
    planner: RoleConfigSchema,
    executor: RoleConfigSchema,
  }),
  governance: z.object({
    requireHumanApprovalBeforeEachStage: z.boolean().default(true),
    requireHumanApprovalBeforeStart: z.boolean().default(true),
    requireHumanSignoffAfterExecution: z.boolean().default(true),
  }),
});
export type StaffConfig = z.infer<typeof StaffConfigSchema>;

// ============================================================================
// Run State Machine
// ============================================================================

export const StageStatusSchema = z.enum([
  'pending',
  'running',
  'awaiting_approval',
  'approved',
  'revision_requested',
  'failed',
  'skipped',
]);
export type StageStatus = z.infer<typeof StageStatusSchema>;

export const StageRecordSchema = z.object({
  role: StaffRoleSchema,
  status: StageStatusSchema,
  attempt: z.number().int().nonnegative().default(0),
  modelUsed: z.string().optional(),
  startedAt: z.string().datetime().optional(),
  completedAt: z.string().datetime().optional(),
  artifactJsonPath: z.string().optional(),
  artifactMarkdownPath: z.string().optional(),
  artifactHash: z.string().optional(),
  approvedAt: z.string().datetime().optional(),
  approvalRationale: z.string().optional(),
  lastError: z.string().optional(),
});
export type StageRecord = z.infer<typeof StageRecordSchema>;

export const RunStatusSchema = z.enum([
  'created',
  'running',
  'awaiting_approval',
  'paused',
  'completed',
  'aborted',
  'failed',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunStateSchema = z.object({
  runId: z.string().min(1),
  goal: z.string().min(1),
  contextFiles: z.array(z.string()).default([]),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  status: RunStatusSchema,
  currentStageIndex: z.number().int().nonnegative(),
  authMode: AuthModeSchema,
  sandboxProvider: z.enum(['sbx', 'docker']),
  stages: z.array(StageRecordSchema),
});
export type RunState = z.infer<typeof RunStateSchema>;
