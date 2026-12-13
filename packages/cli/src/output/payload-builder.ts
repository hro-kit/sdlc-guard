import { applyPrivacyPolicy } from '../security/redactor.js';
import {
  VerificationPayloadSchema,
  type IntentCheckItem,
  type NormalizedChangeMetadata,
  type PrivacyMode,
  type RiskFlag,
  type RiskLevel,
  type VerificationPayload,
  type VerifyPolicyConfig,
} from '../types.js';

export interface BuildVerificationPayloadInput {
  metadata: NormalizedChangeMetadata;
  overallRisk: RiskLevel;
  ciTestStatus: 'passed' | 'failed' | 'skipped';
  intentChecklist: readonly IntentCheckItem[];
  riskFlags: readonly RiskFlag[];
  blastRadius: VerificationPayload['blastRadius'];
  sanitizedTestTail?: string;
  privacyMode: PrivacyMode;
  policy: VerifyPolicyConfig;
}

/**
 * Enforces the centralized privacy & secret-redaction barrier and validates
 * the resulting VerificationPayload at runtime against `@hro-kit/schemas`.
 */
export function buildVerificationPayload(
  input: BuildVerificationPayloadInput
): VerificationPayload {
  const gatedRiskFlags = applyPrivacyPolicy(
    input.riskFlags,
    input.privacyMode,
    input.policy
  );

  const rawPayload = {
    schemaVersion: '0.1' as const,
    runId: input.metadata.runId,
    repoId: input.metadata.repoId,
    changeId: input.metadata.changeId,
    headSha: input.metadata.headSha,
    agentAttribution: input.metadata.agentAttribution,
    generatedAt: input.metadata.generatedAt,
    overallRisk: input.overallRisk,
    ciTestStatus: input.ciTestStatus,
    intentChecklist: [...input.intentChecklist],
    riskFlags: gatedRiskFlags,
    blastRadius: {
      filesChanged: input.blastRadius.filesChanged,
      additions: input.blastRadius.additions,
      deletions: input.blastRadius.deletions,
      touchedModules: [...input.blastRadius.touchedModules],
    },
    ...(input.sanitizedTestTail !== undefined
      ? { sanitizedTestTail: input.sanitizedTestTail }
      : {}),
  };

  return VerificationPayloadSchema.parse(rawPayload);
}
