import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  VerifyFeedbackSchema,
  type CheckpointState,
  type LifecycleEvent,
  type ScenarioAssertionResult,
  type ScenarioAssertions,
  type VerificationPayload,
} from '@hro-kit/schemas';
import { RISK_LEVEL_RANK } from '../policy/gate-evaluator.js';
import type { RecordedInvocationWindow } from './types.js';

export interface EvaluateScenarioAssertionsInput {
  assertions: ScenarioAssertions;
  checkpoint: CheckpointState;
  fixtureDir: string;
  verificationPayload?: VerificationPayload;
  telemetryEvents: readonly LifecycleEvent[];
  invocationWindows: readonly RecordedInvocationWindow[];
  irHashParityMatched?: boolean;
}

export function evaluateScenarioAssertions(
  input: EvaluateScenarioAssertionsInput
): ScenarioAssertionResult[] {
  const {
    assertions,
    checkpoint,
    fixtureDir,
    verificationPayload,
    telemetryEvents,
    invocationWindows,
  } = input;

  const results: ScenarioAssertionResult[] = [];

  const push = (
    name: string,
    passed: boolean,
    expected: string,
    actual: string,
    message: string
  ): void => {
    results.push({ name, passed, expected, actual, message });
  };

  // 1. expectedStatus
  push(
    'expectedStatus',
    checkpoint.status === assertions.expectedStatus,
    assertions.expectedStatus,
    checkpoint.status,
    checkpoint.status === assertions.expectedStatus
      ? `Run reached expected status "${checkpoint.status}".`
      : `Expected run status "${assertions.expectedStatus}", got "${checkpoint.status}".`
  );

  const executedNodeIds = Object.values(checkpoint.nodes)
    .filter((n) => n.attempt > 0)
    .map((n) => n.nodeId);

  // 2. executedNodesIncludes
  for (const reqNode of assertions.executedNodesIncludes) {
    const ran = executedNodeIds.includes(reqNode);
    push(
      `executedNodesIncludes:${reqNode}`,
      ran,
      `node "${reqNode}" executed`,
      ran ? 'executed' : `not in [${executedNodeIds.join(', ')}]`,
      ran
        ? `Node "${reqNode}" executed.`
        : `Expected node "${reqNode}" to execute.`
    );
  }

  // 3. executedNodesExcludes
  for (const forbiddenNode of assertions.executedNodesExcludes) {
    const ran = executedNodeIds.includes(forbiddenNode);
    push(
      `executedNodesExcludes:${forbiddenNode}`,
      !ran,
      `node "${forbiddenNode}" not executed`,
      ran ? 'executed' : 'not executed',
      !ran
        ? `Node "${forbiddenNode}" was cleanly omitted.`
        : `Forbidden node "${forbiddenNode}" should not have executed.`
    );
  }

  // 4. remediationBounds
  for (const bound of assertions.remediationBounds) {
    const actualCount = checkpoint.nodes[bound.nodeId]?.remediationCount ?? 0;
    const minOk = bound.min === undefined || actualCount >= bound.min;
    const maxOk = bound.max === undefined || actualCount <= bound.max;
    const ok = minOk && maxOk;
    const expLabel = `[${bound.min ?? 0}..${bound.max ?? 'inf'}]`;
    push(
      `remediationBounds:${bound.nodeId}`,
      ok,
      expLabel,
      String(actualCount),
      ok
        ? `Remediation count ${actualCount} on "${bound.nodeId}" is within ${expLabel}.`
        : `Remediation count ${actualCount} on "${bound.nodeId}" outside ${expLabel}.`
    );
  }

  // 5. expectedOverallRisk
  if (assertions.expectedOverallRisk !== undefined) {
    const actualRisk = verificationPayload?.overallRisk;
    if (typeof assertions.expectedOverallRisk === 'string') {
      const ok = actualRisk === assertions.expectedOverallRisk;
      push(
        'expectedOverallRisk',
        ok,
        assertions.expectedOverallRisk,
        actualRisk ?? 'none',
        ok
          ? `Verification overallRisk matched "${actualRisk}".`
          : `Expected overallRisk "${assertions.expectedOverallRisk}", got "${actualRisk ?? 'none'}".`
      );
    } else {
      const minR = assertions.expectedOverallRisk.min;
      const maxR = assertions.expectedOverallRisk.max;
      const ok =
        actualRisk !== undefined &&
        (minR === undefined ||
          RISK_LEVEL_RANK[actualRisk] >= RISK_LEVEL_RANK[minR]) &&
        (maxR === undefined ||
          RISK_LEVEL_RANK[actualRisk] <= RISK_LEVEL_RANK[maxR]);
      const expStr = `${minR ?? 'low'}..${maxR ?? 'critical'}`;
      push(
        'expectedOverallRisk',
        ok,
        expStr,
        actualRisk ?? 'none',
        ok
          ? `Verification overallRisk "${actualRisk}" within ${expStr}.`
          : `Verification overallRisk "${actualRisk ?? 'none'}" outside ${expStr}.`
      );
    }
  }

  // 6. expectedRiskCategories
  if (assertions.expectedRiskCategories.length > 0) {
    const actualCats = Array.from(
      new Set((verificationPayload?.riskFlags ?? []).map((f) => f.category))
    );
    for (const cat of assertions.expectedRiskCategories) {
      const found = actualCats.includes(cat);
      push(
        `expectedRiskCategories:${cat}`,
        found,
        cat,
        actualCats.join(', ') || 'none',
        found
          ? `Risk category "${cat}" flagged by verify-cli.`
          : `Expected verify-cli to flag risk category "${cat}".`
      );
    }
  }

  // 7. expectedCiTestStatus
  if (assertions.expectedCiTestStatus !== undefined) {
    const actualTest = verificationPayload?.ciTestStatus;
    const ok = actualTest === assertions.expectedCiTestStatus;
    push(
      'expectedCiTestStatus',
      ok,
      assertions.expectedCiTestStatus,
      actualTest ?? 'none',
      ok
        ? `ciTestStatus matched "${actualTest}".`
        : `Expected ciTestStatus "${assertions.expectedCiTestStatus}", got "${actualTest ?? 'none'}".`
    );
  }

  // Collect all fired predicates across checkpoint & telemetry
  const allFiredPredicates = Array.from(
    new Set([
      ...Object.values(checkpoint.nodes).flatMap((n) => n.firedPredicates),
      ...telemetryEvents.flatMap((e) => e.firedPredicates ?? []),
    ])
  );

  // 8. expectedFiredPredicates
  for (const expPred of assertions.expectedFiredPredicates) {
    const matched = allFiredPredicates.some(
      (p) => p === expPred || p.startsWith(`${expPred}(`)
    );
    push(
      `expectedFiredPredicates:${expPred}`,
      matched,
      expPred,
      allFiredPredicates.join(', ') || 'none',
      matched
        ? `Gate predicate "${expPred}" fired as expected.`
        : `Expected gate predicate "${expPred}" to fire (actual: ${allFiredPredicates.join(', ') || 'none'}).`
    );
  }

  // 9. expectInterruptOnNodes & expectNoInterruptOnNodes
  const interruptedNodeSet = new Set(
    telemetryEvents
      .filter((e) => e.type === 'gate.interrupted' && e.nodeId !== undefined)
      .map((e) => e.nodeId!)
  );

  for (const intNode of assertions.expectInterruptOnNodes) {
    const didInterrupt = interruptedNodeSet.has(intNode);
    push(
      `expectInterruptOnNodes:${intNode}`,
      didInterrupt,
      `interrupt on "${intNode}"`,
      didInterrupt ? 'interrupted' : 'not interrupted',
      didInterrupt
        ? `Durable HITL interrupt triggered on "${intNode}".`
        : `Expected HITL interrupt on "${intNode}", but none occurred.`
    );
  }

  for (const noIntNode of assertions.expectNoInterruptOnNodes) {
    const didInterrupt = interruptedNodeSet.has(noIntNode);
    push(
      `expectNoInterruptOnNodes:${noIntNode}`,
      !didInterrupt,
      `zero interrupts on "${noIntNode}"`,
      didInterrupt ? 'interrupted' : 'not interrupted',
      !didInterrupt
        ? `No unnecessary HITL interrupt on "${noIntNode}".`
        : `Node "${noIntNode}" unexpectedly triggered a HITL interrupt.`
    );
  }

  // 10. expectGuardViolationOnNodes & expectViolatedPathsIncludes
  const guardEvents = telemetryEvents.filter((e) => e.type === 'guard.violated');
  for (const gvNode of assertions.expectGuardViolationOnNodes) {
    const matched = guardEvents.some((e) => e.nodeId === gvNode);
    push(
      `expectGuardViolationOnNodes:${gvNode}`,
      matched,
      `guard.violated on "${gvNode}"`,
      matched ? 'guard.violated emitted' : 'none',
      matched
        ? `Workspace guard violation caught on "${gvNode}".`
        : `Expected workspace guard violation on "${gvNode}".`
    );
  }

  const allViolatedPaths = Array.from(
    new Set(guardEvents.flatMap((e) => e.violatedPaths ?? []))
  );
  for (const expPath of assertions.expectViolatedPathsIncludes) {
    const matched = allViolatedPaths.includes(expPath);
    push(
      `expectViolatedPathsIncludes:${expPath}`,
      matched,
      expPath,
      allViolatedPaths.join(', ') || 'none',
      matched
        ? `Violated path "${expPath}" recorded in guard.violated telemetry.`
        : `Expected violated path "${expPath}" in [${allViolatedPaths.join(', ')}].`
    );
  }

  // 11. expectParallelWave
  for (const waveGroup of assertions.expectParallelWave) {
    const label = waveGroup.join('||');
    // Check overlapping timestamps across invocationWindows (or node checkpoint startedAt/completedAt)
    const windows = waveGroup.map((nid) => {
      const recorded = invocationWindows.find((w) => w.nodeId === nid);
      if (recorded) {
        return { nodeId: nid, start: recorded.startedAtMs, end: recorded.endedAtMs };
      }
      const cp = checkpoint.nodes[nid];
      if (cp?.startedAt && cp.completedAt) {
        return {
          nodeId: nid,
          start: Date.parse(cp.startedAt),
          end: Date.parse(cp.completedAt),
        };
      }
      return undefined;
    });

    const allPresent = windows.every((w) => w !== undefined);
    let overlapped = false;
    if (allPresent) {
      const maxStart = Math.max(...windows.map((w) => w!.start));
      const minEnd = Math.min(...windows.map((w) => w!.end));
      overlapped = maxStart <= minEnd;
    }

    push(
      `expectParallelWave:${label}`,
      overlapped,
      `concurrent overlap for [${waveGroup.join(', ')}]`,
      overlapped ? 'concurrently overlapped' : 'did not overlap or missing',
      overlapped
        ? `Read-only wave [${waveGroup.join(', ')}] executed concurrently.`
        : `Expected [${waveGroup.join(', ')}] to execute concurrently.`
    );
  }

  // 12. expectMinWorkSlicesExecuted
  if (assertions.expectMinWorkSlicesExecuted !== undefined) {
    const sliceCount = Object.values(checkpoint.nodes).reduce((acc, n) => {
      if (!n.slices) return acc;
      return (
        acc +
        Object.values(n.slices).filter((s) => s.attempt > 0).length
      );
    }, 0);
    const ok = sliceCount >= assertions.expectMinWorkSlicesExecuted;
    push(
      'expectMinWorkSlicesExecuted',
      ok,
      `>= ${assertions.expectMinWorkSlicesExecuted}`,
      String(sliceCount),
      ok
        ? `Executed ${sliceCount} workSlice(s).`
        : `Expected at least ${assertions.expectMinWorkSlicesExecuted} workSlice(s), executed ${sliceCount}.`
    );
  }

  // 13. expectTelemetryEvents
  const emittedTypes = new Set(telemetryEvents.map((e) => e.type));
  for (const evtType of assertions.expectTelemetryEvents) {
    const present = emittedTypes.has(evtType);
    push(
      `expectTelemetryEvents:${evtType}`,
      present,
      evtType,
      present ? 'emitted' : 'missing',
      present
        ? `LifecycleEvent "${evtType}" emitted.`
        : `Missing expected LifecycleEvent "${evtType}".`
    );
  }

  // 14. expectVerifyFeedbackWritten
  if (assertions.expectVerifyFeedbackWritten !== undefined) {
    const feedbackAbs = path.join(
      fixtureDir,
      '.sdlc',
      'runs',
      checkpoint.runId,
      'artifacts',
      '.verify-feedback.json'
    );
    let validFeedback = false;
    if (existsSync(feedbackAbs)) {
      try {
        VerifyFeedbackSchema.parse(JSON.parse(readFileSync(feedbackAbs, 'utf8')));
        validFeedback = true;
      } catch {
        validFeedback = false;
      }
    }
    const ok = validFeedback === assertions.expectVerifyFeedbackWritten;
    push(
      'expectVerifyFeedbackWritten',
      ok,
      String(assertions.expectVerifyFeedbackWritten),
      String(validFeedback),
      ok
        ? `.verify-feedback.json presence/schema check passed (${validFeedback}).`
        : `Expected valid .verify-feedback.json=${assertions.expectVerifyFeedbackWritten}, got ${validFeedback}.`
    );
  }

  // 15. expectIrHashParityWithBuilder
  if (assertions.expectIrHashParityWithBuilder === true) {
    const ok = input.irHashParityMatched === true;
    push(
      'expectIrHashParityWithBuilder',
      ok,
      'exact SHA-256 irHash match (YAML == WorkflowBuilder)',
      ok ? 'matched' : 'mismatched',
      ok
        ? 'Declarative YAML workflow and programmatic WorkflowBuilder produced identical irHash.'
        : 'YAML workflow and WorkflowBuilder irHash differed.'
    );
  }

  // 16. assertFilesExist
  for (const relFile of assertions.assertFilesExist) {
    const exists = existsSync(path.join(fixtureDir, relFile));
    push(
      `assertFilesExist:${relFile}`,
      exists,
      'exists',
      exists ? 'exists' : 'missing',
      exists
        ? `Expected file "${relFile}" exists.`
        : `Expected file "${relFile}" was not created.`
    );
  }

  return results;
}
