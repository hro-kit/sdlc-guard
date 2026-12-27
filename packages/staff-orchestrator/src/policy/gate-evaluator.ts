import type {
  AutonomyMode,
  GatePolicy,
  IntentCheckItem,
  OutgoingQuestion,
  ReviewFinding,
  RiskLevel,
  VerificationPayload,
} from '@hro-kit/schemas';

export const RISK_LEVEL_RANK: Readonly<Record<RiskLevel, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

export interface GateEvaluationInput {
  autonomyMode: AutonomyMode;
  nodeKind: 'agent' | 'verify' | 'command' | 'human';
  effectivePolicy: GatePolicy;
  artifact?: unknown;
  verificationPayload?: VerificationPayload;
  verificationGatePassed?: boolean;
  commandFailed?: boolean;
  retriesExhausted?: boolean;
  guardViolated?: boolean;
}

export interface GateEvaluationResult {
  shouldInterrupt: boolean;
  shouldFailInAutonomous: boolean;
  reason: string;
  firedPredicates: string[];
}

function asObject(val: unknown): Record<string, unknown> | undefined {
  if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return undefined;
}

function extractArtifactRisk(artifact: unknown): RiskLevel | undefined {
  const obj = asObject(artifact);
  if (!obj) return undefined;
  const r = obj.overallRisk;
  if (r === 'low' || r === 'medium' || r === 'high' || r === 'critical') {
    return r;
  }
  return undefined;
}

function extractArtifactQuestions(artifact: unknown): OutgoingQuestion[] {
  const obj = asObject(artifact);
  if (!obj || !Array.isArray(obj.questions)) return [];
  return obj.questions.filter(
    (q): q is OutgoingQuestion =>
      q !== null &&
      typeof q === 'object' &&
      typeof (q as Record<string, unknown>).to === 'string' &&
      typeof (q as Record<string, unknown>).question === 'string'
  );
}

function extractArtifactIntentChecklist(artifact: unknown): IntentCheckItem[] {
  const obj = asObject(artifact);
  if (!obj || !Array.isArray(obj.intentChecklist)) return [];
  return obj.intentChecklist.filter(
    (i): i is IntentCheckItem =>
      i !== null &&
      typeof i === 'object' &&
      typeof (i as Record<string, unknown>).criterionId === 'string' &&
      typeof (i as Record<string, unknown>).status === 'string'
  );
}

function hasReviewBlockingFindings(artifact: unknown): boolean {
  const obj = asObject(artifact);
  if (!obj) return false;
  if (obj.verdict === 'request_changes') {
    return true;
  }
  if (Array.isArray(obj.findings)) {
    return (obj.findings as ReviewFinding[]).some(
      (f) => f && typeof f === 'object' && f.blocking === true
    );
  }
  return false;
}

export function evaluateWhenPredicates(input: GateEvaluationInput): string[] {
  const pred = input.effectivePolicy.when;
  if (!pred) return [];

  const fired: string[] = [];

  if (pred.minRisk !== undefined) {
    const actualRisk =
      input.verificationPayload?.overallRisk ??
      extractArtifactRisk(input.artifact);
    if (
      actualRisk !== undefined &&
      RISK_LEVEL_RANK[actualRisk] >= RISK_LEVEL_RANK[pred.minRisk]
    ) {
      fired.push(`minRisk>=${pred.minRisk}(actual=${actualRisk})`);
    }
  }

  if (pred.riskCategories !== undefined && pred.riskCategories.length > 0) {
    const flags = input.verificationPayload?.riskFlags ?? [];
    const wanted = new Set(pred.riskCategories);
    const matchedCats = Array.from(
      new Set(flags.filter((f) => wanted.has(f.category)).map((f) => f.category))
    ).sort();
    for (const cat of matchedCats) {
      fired.push(`riskCategory:${cat}`);
    }
  }

  if (pred.blastRadius !== undefined && input.verificationPayload !== undefined) {
    const br = input.verificationPayload.blastRadius;
    if (
      pred.blastRadius.maxFilesChanged !== undefined &&
      br.filesChanged > pred.blastRadius.maxFilesChanged
    ) {
      fired.push(
        `blastRadius.maxFilesChanged>${pred.blastRadius.maxFilesChanged}(actual=${br.filesChanged})`
      );
    }
    const linesChanged = br.additions + br.deletions;
    if (
      pred.blastRadius.maxLinesChanged !== undefined &&
      linesChanged > pred.blastRadius.maxLinesChanged
    ) {
      fired.push(
        `blastRadius.maxLinesChanged>${pred.blastRadius.maxLinesChanged}(actual=${linesChanged})`
      );
    }
  }

  if (pred.unmetIntentCriteria === true) {
    const checklist =
      input.verificationPayload?.intentChecklist ??
      extractArtifactIntentChecklist(input.artifact);
    if (checklist.some((item) => item.status !== 'met')) {
      fired.push('unmetIntentCriteria');
    }
  }

  if (pred.blockingQuestionsToHuman === true) {
    const questions = extractArtifactQuestions(input.artifact);
    if (questions.some((q) => q.to === 'human' && q.blocking === true)) {
      fired.push('blockingQuestionsToHuman');
    }
  }

  if (pred.retriesExhausted === true && input.retriesExhausted === true) {
    fired.push('retriesExhausted');
  }

  if (pred.guardViolation === true && input.guardViolated === true) {
    fired.push('guardViolation');
  }

  if (
    pred.verificationFailed === true &&
    (input.verificationGatePassed === false || input.commandFailed === true)
  ) {
    fired.push('verificationFailed');
  }

  if (
    pred.reviewBlockingFindings === true &&
    hasReviewBlockingFindings(input.artifact)
  ) {
    fired.push('reviewBlockingFindings');
  }

  return fired;
}

/**
 * Pure deterministic gitStream-inspired policy-as-code gate evaluator.
 * Runs strictly outside sandboxed agent processes.
 */
export function evaluateGatePolicy(
  input: GateEvaluationInput
): GateEvaluationResult {
  // Explicit `human` checkpoint nodes ALWAYS interrupt (even in autonomous mode) unless explicitly set to `never`
  if (input.nodeKind === 'human') {
    if (input.effectivePolicy.mode === 'never') {
      return {
        shouldInterrupt: false,
        shouldFailInAutonomous: false,
        reason: 'Human node explicitly configured with gate mode="never".',
        firedPredicates: [],
      };
    }
    return {
      shouldInterrupt: true,
      shouldFailInAutonomous: false,
      reason:
        input.effectivePolicy.label ??
        'Explicit human checkpoint node requires approval.',
      firedPredicates: ['humanCheckpoint'],
    };
  }

  const matchingWhenPredicates = evaluateWhenPredicates(input);

  if (input.autonomyMode === 'supervised') {
    const fired = ['autonomy=supervised', ...matchingWhenPredicates];
    return {
      shouldInterrupt: true,
      shouldFailInAutonomous: false,
      reason: `Supervised autonomy requires human approval (${fired.join(', ')}).`,
      firedPredicates: fired,
    };
  }

  if (input.autonomyMode === 'autonomous') {
    const unrecoverableReasons: string[] = [];
    if (input.guardViolated === true) {
      unrecoverableReasons.push('guardViolation');
    }
    if (input.retriesExhausted === true) {
      unrecoverableReasons.push('retriesExhausted');
    }
    if (input.verificationGatePassed === false || input.commandFailed === true) {
      unrecoverableReasons.push('verificationFailed');
    }

    if (unrecoverableReasons.length > 0) {
      const allFired = Array.from(
        new Set([...unrecoverableReasons, ...matchingWhenPredicates])
      );
      return {
        shouldInterrupt: false,
        shouldFailInAutonomous: true,
        reason: `Autonomous run failed due to unrecoverable policy/verification state: ${allFired.join(', ')}`,
        firedPredicates: allFired,
      };
    }

    return {
      shouldInterrupt: false,
      shouldFailInAutonomous: false,
      reason: 'Auto-approved in autonomous mode.',
      firedPredicates: [],
    };
  }

  // autonomyMode === 'risk-gated'
  if (input.effectivePolicy.mode === 'always') {
    const fired = ['mode=always', ...matchingWhenPredicates];
    return {
      shouldInterrupt: true,
      shouldFailInAutonomous: false,
      reason:
        input.effectivePolicy.label ??
        'Node gate policy mode="always" requires human approval.',
      firedPredicates: fired,
    };
  }

  if (input.effectivePolicy.mode === 'never') {
    return {
      shouldInterrupt: false,
      shouldFailInAutonomous: false,
      reason: 'Auto-approved by gate policy mode="never".',
      firedPredicates: [],
    };
  }

  // mode === 'when'
  if (matchingWhenPredicates.length > 0) {
    return {
      shouldInterrupt: true,
      shouldFailInAutonomous: false,
      reason: `Conditional HITL gate triggered: ${matchingWhenPredicates.join(', ')}`,
      firedPredicates: matchingWhenPredicates,
    };
  }

  return {
    shouldInterrupt: false,
    shouldFailInAutonomous: false,
    reason: 'Conditional gate predicates clear; auto-advancing.',
    firedPredicates: [],
  };
}
