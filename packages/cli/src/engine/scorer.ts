import type { RiskFlag, RiskLevel } from '../types.js';

export const RISK_SEVERITY_RANK: Readonly<Record<RiskLevel, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

/**
 * Locale-independent ASCII/UTF-16 code-unit comparator ensuring identical
 * ordering across Linux, macOS, and Windows environments.
 */
export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deduplicates triggered RiskFlags on `(ruleId, filePath, category)` retaining
 * the highest severity (and deterministic summary + hunkSnippet), then sorts
 * deterministically by:
 *   severity DESC -> filePath ASC -> ruleId ASC -> category ASC -> summary ASC
 */
export function deduplicateAndSortRiskFlags(
  flags: readonly RiskFlag[]
): RiskFlag[] {
  const deduped = new Map<string, RiskFlag>();

  for (const flag of flags) {
    const key = `${flag.ruleId}\0${flag.filePath}\0${flag.category}`;
    const existing = deduped.get(key);

    if (existing === undefined) {
      deduped.set(key, { ...flag });
      continue;
    }

    const candidateRank = RISK_SEVERITY_RANK[flag.severity];
    const existingRank = RISK_SEVERITY_RANK[existing.severity];

    if (
      candidateRank > existingRank ||
      (candidateRank === existingRank &&
        compareAscii(flag.summary, existing.summary) < 0)
    ) {
      const mergedSnippet = flag.hunkSnippet ?? existing.hunkSnippet;
      const { hunkSnippet: _drop, ...rest } = flag;
      deduped.set(
        key,
        mergedSnippet !== undefined
          ? { ...rest, hunkSnippet: mergedSnippet }
          : rest
      );
    } else if (existing.hunkSnippet === undefined && flag.hunkSnippet !== undefined) {
      deduped.set(key, { ...existing, hunkSnippet: flag.hunkSnippet });
    }
  }

  return Array.from(deduped.values()).sort((a, b) => {
    const sevDiff =
      RISK_SEVERITY_RANK[b.severity] - RISK_SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) {
      return sevDiff;
    }
    const fileDiff = compareAscii(a.filePath, b.filePath);
    if (fileDiff !== 0) {
      return fileDiff;
    }
    const ruleDiff = compareAscii(a.ruleId, b.ruleId);
    if (ruleDiff !== 0) {
      return ruleDiff;
    }
    const catDiff = compareAscii(a.category, b.category);
    if (catDiff !== 0) {
      return catDiff;
    }
    return compareAscii(a.summary, b.summary);
  });
}

/**
 * Deterministic overallRisk aggregation table (ADR-006):
 * - `'critical'`: any `'critical'` flag, OR >= 3 distinct `(filePath, category)` `'high'` findings spanning >= 2 distinct categories.
 * - `'high'`: any `'high'` flag, OR >= 3 distinct `(filePath, category)` `'medium'` findings spanning >= 2 distinct categories.
 * - `'medium'`: any `'medium'` flag.
 * - `'low'`: otherwise.
 */
export function computeOverallRisk(flags: readonly RiskFlag[]): RiskLevel {
  const highFindings = new Set<string>();
  const mediumFindings = new Set<string>();
  const highCategories = new Set<RiskFlag['category']>();
  const mediumCategories = new Set<RiskFlag['category']>();

  for (const flag of flags) {
    if (flag.severity === 'critical') {
      return 'critical';
    }
    if (flag.severity === 'high') {
      highFindings.add(`${flag.filePath}\0${flag.category}`);
      highCategories.add(flag.category);
    } else if (flag.severity === 'medium') {
      mediumFindings.add(`${flag.filePath}\0${flag.category}`);
      mediumCategories.add(flag.category);
    }
  }

  if (highFindings.size >= 3 && highCategories.size >= 2) {
    return 'critical';
  }
  if (highFindings.size >= 1) {
    return 'high';
  }
  if (mediumFindings.size >= 3 && mediumCategories.size >= 2) {
    return 'high';
  }
  if (mediumFindings.size >= 1) {
    return 'medium';
  }
  return 'low';
}

export interface EvaluatePolicyGateInput {
  overallRisk: RiskLevel;
  ciTestStatus: 'passed' | 'failed' | 'skipped';
  failOn?: RiskLevel;
}

export interface PolicyGateResult {
  gatePassed: boolean;
  gateReasons: string[];
}

/**
 * Evaluates deterministic CLI exit-code gating against `--fail-on` risk threshold
 * and `ciTestStatus`.
 */
export function evaluatePolicyGate(
  input: EvaluatePolicyGateInput
): PolicyGateResult {
  const gateReasons: string[] = [];

  if (input.ciTestStatus === 'failed') {
    gateReasons.push('CI or local test execution status is "failed".');
  }

  if (
    input.failOn !== undefined &&
    RISK_SEVERITY_RANK[input.overallRisk] >= RISK_SEVERITY_RANK[input.failOn]
  ) {
    gateReasons.push(
      `Overall risk "${input.overallRisk}" meets or exceeds policy fail-on threshold "${input.failOn}".`
    );
  }

  return {
    gatePassed: gateReasons.length === 0,
    gateReasons,
  };
}
