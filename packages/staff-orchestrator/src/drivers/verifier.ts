import path from 'node:path';
import {
  buildVerifyFeedback,
  runVerificationPipeline,
  type IntentAnalysisInput,
  type IntentAnalyzer,
} from '@hro-kit/cli';
import type {
  ExecutionReport,
  IntentCheckItem,
  ProductSpec,
} from '@hro-kit/schemas';
import { validateSafeWorkingSubdir } from '../sandbox/types.js';
import type {
  Verifier,
  VerifierCommandRun,
  VerifierRequest,
  VerifierResult,
} from './interfaces.js';

const STATUS_PRIORITY: Readonly<Record<IntentCheckItem['status'], number>> = {
  missing: 0,
  partial: 1,
  met: 2,
};

/**
 * Deterministic zero-LLM `IntentAnalyzer` bridging `ProductSpec.acceptanceCriteria`
 * against upstream `ExecutionReport.intentChecklist` entries (including across multiple
 * `workSlices`). Any `ProductSpec` criterion omitted by coding agents is deterministically
 * flagged as `missing`.
 */
export class SpecIntentBridgeAnalyzer implements IntentAnalyzer {
  readonly id = 'spec-intent-bridge-v2';

  constructor(
    private readonly productSpec?: ProductSpec,
    private readonly executionReports: readonly ExecutionReport[] = []
  ) {}

  async evaluate(_input: IntentAnalysisInput): Promise<IntentCheckItem[]> {
    const reportedMap = new Map<string, IntentCheckItem>();

    for (const report of this.executionReports) {
      for (const item of report.intentChecklist) {
        const prev = reportedMap.get(item.criterionId);
        // Across multiple workSlices, upgrade `missing`/`partial` -> `met` when a slice fulfills that criterion
        if (!prev || STATUS_PRIORITY[item.status] >= STATUS_PRIORITY[prev.status]) {
          reportedMap.set(item.criterionId, item);
        }
      }
    }

    if (!this.productSpec) {
      return Array.from(reportedMap.values());
    }

    const bridged: IntentCheckItem[] = [];
    for (const ac of this.productSpec.acceptanceCriteria) {
      const match = reportedMap.get(ac.id);
      if (match) {
        bridged.push({
          criterionId: ac.id,
          requirement: ac.requirement,
          status: match.status,
          evidence: match.evidence,
        });
      } else {
        bridged.push({
          criterionId: ac.id,
          requirement: ac.requirement,
          status: 'missing',
          evidence:
            'Acceptance criterion was omitted from ExecutionReport.intentChecklist.',
        });
      }
    }

    return bridged;
  }
}

/**
 * First-party deterministic `Verifier` backed by `@hro-kit/cli`'s working-tree diff
 * and static AST/risk engine.
 *
 * Security invariant (ADR-001):
 * - All `testCommands` execute STRICTLY inside `request.sandbox.exec(...)`.
 * - In-process `runVerificationPipeline` receives `ciTestStatus` + `testLogRaw`
 *   (NEVER `testCommand`) so untrusted agent edits never execute on the host.
 */
export class VerifyCliVerifier implements Verifier {
  readonly id = 'verify-cli';

  async verify(request: VerifierRequest): Promise<VerifierResult> {
    const commandRuns: VerifierCommandRun[] = [];
    const logChunks: string[] = [];
    let anyCommandFailed = false;

    for (const cmd of request.testCommands) {
      const execRes = await request.sandbox.exec(['sh', '-lc', cmd], {
        workspaceRoot: request.workspaceRoot,
        ...(request.workingSubdir !== undefined
          ? { workingSubdir: request.workingSubdir }
          : {}),
        readOnlyWorkspace: false,
        timeoutSeconds: request.testTimeoutSeconds,
      });

      commandRuns.push({
        command: cmd,
        exitCode: execRes.exitCode,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        durationMs: execRes.durationMs,
      });

      logChunks.push(
        `$ ${cmd} (exit ${execRes.exitCode})`,
        execRes.stdout,
        execRes.stderr
      );

      if (execRes.exitCode !== 0) {
        anyCommandFailed = true;
      }
    }

    const ciTestStatus: 'passed' | 'failed' | 'skipped' =
      request.testCommands.length === 0
        ? 'skipped'
        : anyCommandFailed
          ? 'failed'
          : 'passed';

    const effectiveCwd =
      request.workingSubdir !== undefined
        ? path.resolve(
            request.workspaceRoot,
            validateSafeWorkingSubdir(
              request.workspaceRoot,
              request.workingSubdir
            )
          )
        : request.workspaceRoot;

    const testLogRaw =
      logChunks.length > 0 ? logChunks.filter(Boolean).join('\n') : undefined;

    const pipelineResult = await runVerificationPipeline({
      cwd: effectiveCwd,
      diffSource: {
        kind: 'working-tree',
        cwd: effectiveCwd,
        ...(request.baseRef !== undefined ? { base: request.baseRef } : {}),
        excludePaths: ['.sdlc/**'],
      },
      ciTestStatus,
      ...(testLogRaw !== undefined ? { testLogRaw } : {}),
      ...(request.failOn !== undefined ? { failOn: request.failOn } : {}),
      ...(request.privacyMode !== undefined
        ? { privacyMode: request.privacyMode }
        : {}),
      ...(request.configPath !== undefined
        ? { configPath: request.configPath }
        : {}),
      metadataOverrides: {
        runId: request.runId,
        changeId: request.runId,
        agentAttribution: request.agentAttribution ?? 'sdlc-staff:v2',
      },
      intentAnalyzer: new SpecIntentBridgeAnalyzer(
        request.productSpec,
        request.executionReports
      ),
      generateFeedback: true,
    });

    const unmetCriteriaCount = pipelineResult.payload.intentChecklist.filter(
      (item) => item.status !== 'met'
    ).length;

    let gatePassed = pipelineResult.gatePassed;
    const gateReasons = [...pipelineResult.gateReasons];

    if (request.requireAllIntentCriteriaMet && unmetCriteriaCount > 0) {
      gatePassed = false;
      gateReasons.push(
        `${unmetCriteriaCount} acceptance criterion/criteria remain unmet in intentChecklist.`
      );
    }

    const feedback = buildVerifyFeedback({
      payload: pipelineResult.payload,
      gatePassed,
      gateReasons,
      ...(request.failOn !== undefined ? { failOn: request.failOn } : {}),
    });

    return {
      payload: pipelineResult.payload,
      feedback,
      gatePassed,
      gateReasons,
      commandRuns,
      unmetCriteriaCount,
    };
  }
}
