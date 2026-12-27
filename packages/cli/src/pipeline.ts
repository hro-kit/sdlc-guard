import { createDefaultAnalyzerRegistry } from './ast/index.js';
import { loadPolicyConfig } from './config/policy.js';
import { computeBlastRadius, filterIgnoredDiff } from './engine/blast-radius.js';
import { NoopIntentAnalyzer } from './engine/intent-seam.js';
import { evaluateRiskRules } from './engine/rules.js';
import {
  computeOverallRisk,
  deduplicateAndSortRiskFlags,
  evaluatePolicyGate,
} from './engine/scorer.js';
import { parseUnifiedDiff } from './git/diff-parser.js';
import { resolveDiffSource } from './git/diff-source.js';
import { resolveChangeMetadata } from './metadata/resolver.js';
import { buildVerifyFeedback } from './output/feedback-builder.js';
import { buildVerificationPayload } from './output/payload-builder.js';
import { runOrResolveTests } from './runner/test-runner.js';
import { applyPrivacyPolicy } from './security/redactor.js';
import type {
  VerifyPipelineOptions,
  VerifyPipelineResult,
} from './types.js';

/**
 * End-to-end deterministic verification pipeline.
 * Pure library entrypoint reusable programmatically by `packages/github-action`,
 * tests, and the thin `verify-cli` binary wrapper.
 */
export async function runVerificationPipeline(
  options: VerifyPipelineOptions
): Promise<VerifyPipelineResult> {
  const effectiveCwd =
    options.cwd ??
    (options.diffSource.kind === 'git-range' ||
    options.diffSource.kind === 'working-tree'
      ? options.diffSource.cwd
      : process.cwd());

  const { config: policy } = await loadPolicyConfig({
    cwd: effectiveCwd,
    ...(options.configPath !== undefined
      ? { configPath: options.configPath }
      : {}),
    ...(options.policyConfig !== undefined
      ? { inlineOverride: options.policyConfig }
      : {}),
  });

  const privacyMode = options.privacyMode ?? policy.privacyMode;
  const failOn = options.failOn ?? policy.failOn;

  const rawDiff = await resolveDiffSource(
    options.diffSource,
    policy.limits.maxDiffBytes
  );
  const parsedDiff = parseUnifiedDiff(rawDiff);
  const activeDiff = filterIgnoredDiff(parsedDiff, policy.ignorePaths);
  const blastRadius = computeBlastRadius(activeDiff);

  const analyzerRegistry = createDefaultAnalyzerRegistry(options.analyzers);
  const rawFlags = evaluateRiskRules({
    diff: activeDiff,
    policy,
    analyzerRegistry,
    blastRadius,
  });
  const sortedFlags = deduplicateAndSortRiskFlags(rawFlags);
  const gatedFlags = applyPrivacyPolicy(sortedFlags, privacyMode, policy);
  const overallRisk = computeOverallRisk(gatedFlags);

  const skipGitInspection =
    options.diffSource.kind !== 'git-range' &&
    options.diffSource.kind !== 'working-tree' &&
    options.cwd === undefined;

  const metadata = await resolveChangeMetadata({
    cwd: effectiveCwd,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.metadataOverrides !== undefined
      ? { overrides: options.metadataOverrides }
      : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.runIdGenerator !== undefined
      ? { runIdGenerator: options.runIdGenerator }
      : {}),
    skipGitInspection,
  });

  const testResult = await runOrResolveTests({
    cwd: effectiveCwd,
    ...(options.testCommand !== undefined
      ? { testCommand: options.testCommand }
      : {}),
    ...(options.testTimeoutMs !== undefined
      ? { testTimeoutMs: options.testTimeoutMs }
      : {}),
    ...(options.ciTestStatus !== undefined
      ? { ciTestStatus: options.ciTestStatus }
      : {}),
    ...(options.testLogFile !== undefined
      ? { testLogFile: options.testLogFile }
      : {}),
    ...(options.testLogRaw !== undefined
      ? { testLogRaw: options.testLogRaw }
      : {}),
    maxTailChars: policy.limits.testTailMaxChars,
  });

  const intentAnalyzer = options.intentAnalyzer ?? new NoopIntentAnalyzer();
  const intentChecklist = await intentAnalyzer.evaluate({
    metadata,
    diff: activeDiff,
    riskFlags: gatedFlags,
    blastRadius,
  });

  const payload = buildVerificationPayload({
    metadata,
    overallRisk,
    ciTestStatus: testResult.ciTestStatus,
    intentChecklist,
    riskFlags: gatedFlags,
    blastRadius,
    ...(testResult.sanitizedTestTail !== undefined
      ? { sanitizedTestTail: testResult.sanitizedTestTail }
      : {}),
    privacyMode,
    policy,
  });

  const { gatePassed, gateReasons } = evaluatePolicyGate({
    overallRisk,
    ciTestStatus: testResult.ciTestStatus,
    ...(failOn !== undefined ? { failOn } : {}),
  });

  const feedback =
    options.generateFeedback === true
      ? buildVerifyFeedback({
          payload,
          gatePassed,
          gateReasons,
          ...(failOn !== undefined ? { failOn } : {}),
        })
      : undefined;

  return {
    payload,
    ...(feedback !== undefined ? { feedback } : {}),
    gatePassed,
    gateReasons,
    exitCode: gatePassed ? 0 : 1,
  };
}
