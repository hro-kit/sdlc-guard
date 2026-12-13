import { RISK_SEVERITY_RANK } from '../engine/scorer.js';
import {
  VerifyFeedbackSchema,
  type RiskFlag,
  type RiskLevel,
  type VerificationPayload,
  type VerifyFeedback,
} from '../types.js';

export interface BuildVerifyFeedbackInput {
  payload: VerificationPayload;
  gatePassed: boolean;
  gateReasons: readonly string[];
  failOn?: RiskLevel;
}

export function suggestedFixForCategory(
  category: RiskFlag['category'],
  ruleId: string
): string {
  if (ruleId === 'sec-sensitive-file' || ruleId === 'sec-inline-secret') {
    return 'Remove committed credentials or hardcoded secrets, load secrets from runtime environment/secret manager, and rotate any exposed keys.';
  }

  switch (category) {
    case 'db-migration':
      return 'Ensure database migrations follow backward-compatible expand/contract stages, verify rollback DDL safety, and test against production-like fixtures.';
    case 'auth-security':
      return 'Audit authentication, RBAC authorization checks, and TLS/token validation; add negative security unit/integration tests covering unauthorized access.';
    case 'public-api':
      return 'Verify backward compatibility for external callers or version the public API/contract explicitly and update schema consumers.';
    case 'dependency':
      return ruleId === 'struct-dep-lifecycle-script'
        ? 'Inspect added npm install lifecycle hooks for supply-chain execution risks and remove unnecessary postinstall/preinstall scripts.'
        : 'Verify dependency version changes, lockfile consistency, and license/vulnerability compatibility.';
    case 'infra-sandbox':
      return 'Enforce least-privilege CI/container/sandbox permissions (avoid root user, privileged containers, write-all workflow tokens, and unverified shell pipes).';
    case 'high-churn':
      return 'Consider splitting large cross-module diffs or destructive deletions into smaller reviewable PRs and run full regression tests across touched modules.';
    case 'other':
      return 'Review the triggered repository policy rule and add targeted test evidence for the modified paths.';
  }
}

/**
 * Translates test failures, high/critical/threshold-tripping RiskFlags, and unmet
 * intent checklist items into a schema-validated `.verify-feedback.json` artifact
 * suitable for autonomous coding-agent self-correction.
 */
export function buildVerifyFeedback(
  input: BuildVerifyFeedbackInput
): VerifyFeedback {
  const { payload, gatePassed, gateReasons, failOn } = input;
  const failures: VerifyFeedback['failures'] = [];

  if (payload.ciTestStatus === 'failed') {
    failures.push({
      id: 'test-suite-failed',
      source: 'test',
      severity: 'high',
      message: 'Test command or CI test gate failed.',
      suggestedFix:
        'Review sanitizedTestTail in VerificationPayload, resolve failing tests, and re-run verification.',
    });
  }

  for (let index = 0; index < payload.riskFlags.length; index++) {
    const flag = payload.riskFlags[index];
    if (flag === undefined) {
      continue;
    }

    const isHighOrCritical =
      flag.severity === 'high' || flag.severity === 'critical';
    const meetsFailOn =
      failOn !== undefined &&
      RISK_SEVERITY_RANK[flag.severity] >= RISK_SEVERITY_RANK[failOn];

    if (!isHighOrCritical && !meetsFailOn) {
      continue;
    }

    failures.push({
      id: `risk-${index + 1}-${flag.ruleId}`,
      source: 'risk-rule',
      severity: flag.severity,
      message: `[${flag.category}] ${flag.summary}`,
      ...(flag.filePath !== '<aggregate>' ? { filePath: flag.filePath } : {}),
      suggestedFix: suggestedFixForCategory(flag.category, flag.ruleId),
    });
  }

  for (const item of payload.intentChecklist) {
    if (item.status !== 'met') {
      failures.push({
        id: `intent-${item.criterionId}`,
        source: 'intent-check',
        severity: item.status === 'missing' ? 'high' : 'medium',
        message: `${item.requirement}: ${item.evidence}`,
        suggestedFix:
          'Satisfy the acceptance criterion and include verifiable evidence.',
      });
    }
  }

  let status: VerifyFeedback['status'];
  let nextAction: string;

  if (!gatePassed) {
    status = 'fail';
    const reasonText =
      gateReasons.length > 0
        ? gateReasons.join(' ')
        : 'Verification policy gate failed.';
    nextAction = `Blocking verification gate failed (${reasonText}) Address listed failures and re-run verify-cli.`;
  } else if (failures.length > 0) {
    status = 'needs_revision';
    nextAction = `Review ${failures.length} high-risk finding(s) in failures[], verify safety and test coverage, or self-correct before requesting human review.`;
  } else {
    status = 'pass';
    nextAction =
      'Verification passed with no blocking findings. Proceed to PR review or merge gate.';
  }

  return VerifyFeedbackSchema.parse({
    schemaVersion: '0.1',
    status,
    runId: payload.runId,
    headSha: payload.headSha,
    generatedAt: payload.generatedAt,
    failures,
    nextAction,
  });
}
