import { computeBlastRadius, filterIgnoredDiff } from './blast-radius.js';
import { isTestFilePath, matchAnyGlob, matchGlob } from './glob.js';
import { RISK_SEVERITY_RANK } from './scorer.js';
import {
  containsSecretPattern,
  extractBoundedHunkSnippet,
  isSensitiveFilePath,
} from '../security/redactor.js';
import type {
  AnalyzerRegistry,
  CustomRiskRule,
  ParsedDiff,
  ParsedFileDiff,
  RiskFlag,
  RiskLevel,
  VerificationPayload,
  VerifyPolicyConfig,
} from '../types.js';

interface BuiltInGlobRule {
  readonly ruleId: string;
  readonly category: RiskFlag['category'];
  readonly severity: RiskLevel;
  readonly globs: readonly string[];
  readonly summary: (filePath: string) => string;
}

/**
 * Globs matching genuine CI workflows, container definitions, IaC templates,
 * Kubernetes/Helm manifests, and sandbox configuration/script files
 * (excluding arbitrary application source files like `.ts`/`.js` under `src/sandbox/`).
 */
export const INFRA_SANDBOX_CONFIG_GLOBS: readonly string[] = [
  '.github/workflows/**',
  '**/.github/workflows/**',
  '**/Dockerfile*',
  '**/Containerfile*',
  '**/docker-compose*.{yml,yaml}',
  '**/*.tf',
  '**/*.tfvars',
  '**/k8s/**',
  '**/helm/**',
  '**/.gitlab-ci.yml',
  '**/sandbox/**/*.{yaml,yml,json,toml,sh,bash,zsh,hcl,conf,cfg,ini}',
] as const;

export const BUILT_IN_GLOB_RULES: readonly BuiltInGlobRule[] = [
  {
    ruleId: 'glob-db-migration',
    category: 'db-migration',
    severity: 'high',
    globs: [
      '**/migrations/**',
      '**/prisma/schema.prisma',
      '**/alembic/**',
      '**/db/migrate/**',
      '**/*.sql',
    ],
    summary: (fp) => `Database migration or schema path modified (${fp}).`,
  },
  {
    ruleId: 'glob-auth-security',
    category: 'auth-security',
    severity: 'high',
    globs: [
      '**/auth/**',
      '**/rbac/**',
      '**/security/**',
      '**/middleware/auth*',
      '**/iam/**',
      '**/acl/**',
    ],
    summary: (fp) =>
      `Authentication, RBAC, or security module path modified (${fp}).`,
  },
  {
    ruleId: 'glob-public-api',
    category: 'public-api',
    severity: 'medium',
    globs: [
      '**/openapi*',
      '**/swagger*',
      '**/*.proto',
      '**/*.graphql',
      '**/*.gql',
      '**/api/v[0-9]*/**',
      '**/routes/**',
    ],
    summary: (fp) => `Public API route or contract specification touched (${fp}).`,
  },
  {
    ruleId: 'glob-dependency',
    category: 'dependency',
    severity: 'medium',
    globs: [
      '**/package.json',
      '**/package-lock.json',
      '**/pnpm-lock.yaml',
      '**/yarn.lock',
      '**/requirements*.txt',
      '**/pyproject.toml',
      '**/poetry.lock',
      '**/go.mod',
      '**/go.sum',
      '**/Cargo.toml',
      '**/Cargo.lock',
      '**/Gemfile*',
    ],
    summary: (fp) => `Package dependency manifest or lockfile modified (${fp}).`,
  },
  {
    ruleId: 'glob-infra-sandbox',
    category: 'infra-sandbox',
    severity: 'high',
    globs: INFRA_SANDBOX_CONFIG_GLOBS,
    summary: (fp) =>
      `CI workflow, container, infrastructure, or sandbox configuration modified (${fp}).`,
  },
];

function findFirstSecretHunkIndex(file: ParsedFileDiff): number | undefined {
  for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex++) {
    const hunk = file.hunks[hunkIndex];
    if (hunk === undefined) {
      continue;
    }
    for (const line of hunk.lines) {
      if (line.type === 'add') {
        const slice =
          line.content.length > 4096
            ? line.content.slice(0, 4096)
            : line.content;
        if (containsSecretPattern(slice)) {
          return hunkIndex;
        }
      }
    }
  }
  return undefined;
}

function matchCustomRuleOnFile(
  file: ParsedFileDiff,
  rule: CustomRiskRule
): { matched: boolean; hunkIndex?: number } {
  if (!matchGlob(file.filePath, rule.glob)) {
    return { matched: false };
  }

  if (
    rule.excludeGlobs !== undefined &&
    rule.excludeGlobs.length > 0 &&
    matchAnyGlob(file.filePath, rule.excludeGlobs)
  ) {
    return { matched: false };
  }

  if (
    rule.contentSubstring === undefined &&
    rule.contentRegex === undefined
  ) {
    return { matched: true, hunkIndex: 0 };
  }

  const compiledRe =
    rule.contentRegex !== undefined ? new RegExp(rule.contentRegex) : undefined;

  for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex++) {
    const hunk = file.hunks[hunkIndex];
    if (hunk === undefined) {
      continue;
    }
    for (const line of hunk.lines) {
      if (line.type !== 'add' && line.type !== 'del') {
        continue;
      }
      const slice =
        line.content.length > 4096 ? line.content.slice(0, 4096) : line.content;

      const substrOk =
        rule.contentSubstring === undefined ||
        slice.includes(rule.contentSubstring);
      const regexOk = compiledRe === undefined || compiledRe.test(slice);

      if (substrOk && regexOk) {
        return { matched: true, hunkIndex };
      }
    }
  }

  return { matched: false };
}

export interface EvaluateRiskRulesInput {
  diff: ParsedDiff;
  policy: VerifyPolicyConfig;
  analyzerRegistry: AnalyzerRegistry;
  blastRadius?: VerificationPayload['blastRadius'];
}

/**
 * Evaluates built-in path globs, sensitive-file & inline-secret checks, AST/structural
 * analyzers, custom policy rules, and aggregate high-churn / deletion-ratio thresholds.
 */
export function evaluateRiskRules(input: EvaluateRiskRulesInput): RiskFlag[] {
  const activeDiff = filterIgnoredDiff(input.diff, input.policy.ignorePaths);
  const blastRadius = input.blastRadius ?? computeBlastRadius(activeDiff);
  const maxSnippetChars = input.policy.limits.hunkSnippetMaxChars;
  const flags: RiskFlag[] = [];

  for (const file of activeDiff.files) {
    // 1. Sensitive file vs inline secret detection
    if (isSensitiveFilePath(file.filePath)) {
      flags.push({
        ruleId: 'sec-sensitive-file',
        category: 'auth-security',
        severity: 'critical',
        filePath: file.filePath,
        summary: `Sensitive credential, environment, or private key file touched (${file.filePath}).`,
      });
    } else {
      const secretHunkIdx = findFirstSecretHunkIndex(file);
      if (secretHunkIdx !== undefined) {
        const snippet = extractBoundedHunkSnippet(
          file,
          secretHunkIdx,
          maxSnippetChars
        );
        flags.push({
          ruleId: 'sec-inline-secret',
          category: 'auth-security',
          severity: 'critical',
          filePath: file.filePath,
          summary: `Potential hardcoded secret or credential token introduced in ${file.filePath}.`,
          ...(snippet !== undefined ? { hunkSnippet: snippet } : {}),
        });
      }
    }

    // 2. Pluggable AST & structural analyzers
    const analyzedCategoryMaxRank = new Map<RiskFlag['category'], number>();
    const signals = input.analyzerRegistry.analyzeFile(file);
    for (const sig of signals) {
      const sigRank = RISK_SEVERITY_RANK[sig.severity];
      const prevRank = analyzedCategoryMaxRank.get(sig.category) ?? -1;
      if (sigRank > prevRank) {
        analyzedCategoryMaxRank.set(sig.category, sigRank);
      }
      const snippet = extractBoundedHunkSnippet(
        file,
        sig.hunkIndex,
        maxSnippetChars
      );
      flags.push({
        ruleId: sig.ruleId,
        category: sig.category,
        severity: sig.severity,
        filePath: sig.filePath,
        summary: sig.summary,
        ...(snippet !== undefined ? { hunkSnippet: snippet } : {}),
      });
    }

    // 3. Built-in path glob rules (skip standard test files; avoid duplicate flags when a structural analyzer already classified this file+category at >= severity)
    if (!isTestFilePath(file.filePath)) {
      for (const globRule of BUILT_IN_GLOB_RULES) {
        const existingAnalyzerRank =
          analyzedCategoryMaxRank.get(globRule.category) ?? -1;
        if (existingAnalyzerRank >= RISK_SEVERITY_RANK[globRule.severity]) {
          continue;
        }
        if (matchAnyGlob(file.filePath, globRule.globs)) {
          const snippet = extractBoundedHunkSnippet(file, 0, maxSnippetChars);
          flags.push({
            ruleId: globRule.ruleId,
            category: globRule.category,
            severity: globRule.severity,
            filePath: file.filePath,
            summary: globRule.summary(file.filePath),
            ...(snippet !== undefined ? { hunkSnippet: snippet } : {}),
          });
        }
      }
    }

    // 4. Local policy customRules
    for (const customRule of input.policy.customRules) {
      const matchRes = matchCustomRuleOnFile(file, customRule);
      if (matchRes.matched) {
        const snippet = extractBoundedHunkSnippet(
          file,
          matchRes.hunkIndex,
          maxSnippetChars
        );
        flags.push({
          ruleId: customRule.ruleId,
          category: customRule.category,
          severity: customRule.severity,
          filePath: file.filePath,
          summary: customRule.summary,
          ...(snippet !== undefined ? { hunkSnippet: snippet } : {}),
        });
      }
    }
  }

  // 5. Aggregate high-churn & deletion-ratio rules (excluding churnIgnorePaths such as lockfiles)
  const churnEligibleFiles = activeDiff.files.filter(
    (f) => !matchAnyGlob(f.filePath, input.policy.churnIgnorePaths)
  );

  let churnAdditions = 0;
  let churnDeletions = 0;
  for (const file of churnEligibleFiles) {
    churnAdditions += file.additions;
    churnDeletions += file.deletions;
  }

  const churnFiles = churnEligibleFiles.length;
  const churnLines = churnAdditions + churnDeletions;
  const deletionRatio = churnLines > 0 ? churnDeletions / churnLines : 0;
  const t = input.policy.thresholds;

  if (
    churnDeletions >= t.largeDeletionLinesCritical &&
    deletionRatio >= t.largeDeletionRatioCritical
  ) {
    flags.push({
      ruleId: 'churn-large-deletion-critical',
      category: 'high-churn',
      severity: 'critical',
      filePath: '<aggregate>',
      summary: `Critical deletion churn: ${churnDeletions} lines deleted (${Math.round(deletionRatio * 100)}% of churn-eligible diff lines).`,
    });
  } else if (
    churnDeletions >= t.largeDeletionLinesHigh &&
    deletionRatio >= t.largeDeletionRatioHigh
  ) {
    flags.push({
      ruleId: 'churn-large-deletion-high',
      category: 'high-churn',
      severity: 'high',
      filePath: '<aggregate>',
      summary: `High deletion churn: ${churnDeletions} lines deleted (${Math.round(deletionRatio * 100)}% of churn-eligible diff lines).`,
    });
  }

  if (churnLines >= t.highChurnLinesHigh) {
    flags.push({
      ruleId: 'churn-high-lines-high',
      category: 'high-churn',
      severity: 'high',
      filePath: '<aggregate>',
      summary: `Very high code churn: ${churnLines} modified lines (+${churnAdditions} / -${churnDeletions}) excluding lockfiles and test files.`,
    });
  } else if (churnLines >= t.highChurnLinesMedium) {
    flags.push({
      ruleId: 'churn-high-lines-medium',
      category: 'high-churn',
      severity: 'medium',
      filePath: '<aggregate>',
      summary: `Elevated code churn: ${churnLines} modified lines (+${churnAdditions} / -${churnDeletions}) excluding lockfiles and test files.`,
    });
  }

  if (churnFiles >= t.highChurnFilesHigh) {
    flags.push({
      ruleId: 'churn-high-files-high',
      category: 'high-churn',
      severity: 'high',
      filePath: '<aggregate>',
      summary: `Large file sprawl: ${churnFiles} churn-eligible files modified in a single change.`,
    });
  } else if (churnFiles >= t.highChurnFilesMedium) {
    flags.push({
      ruleId: 'churn-high-files-medium',
      category: 'high-churn',
      severity: 'medium',
      filePath: '<aggregate>',
      summary: `Broad file churn: ${churnFiles} churn-eligible files modified.`,
    });
  }

  if (blastRadius.touchedModules.length >= t.multiModuleBlastRadius) {
    flags.push({
      ruleId: 'churn-multi-module-blast-radius',
      category: 'high-churn',
      severity: 'medium',
      filePath: '<aggregate>',
      summary: `Cross-cutting blast radius spanning ${blastRadius.touchedModules.length} modules (${blastRadius.touchedModules.join(', ')}).`,
    });
  }

  return flags;
}
