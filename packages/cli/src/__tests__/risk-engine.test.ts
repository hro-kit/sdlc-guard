import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultAnalyzerRegistry } from '../ast/index.js';
import { DEFAULT_POLICY_CONFIG, loadPolicyConfig } from '../config/policy.js';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import { evaluateRiskRules } from '../engine/rules.js';
import {
  computeOverallRisk,
  deduplicateAndSortRiskFlags,
  evaluatePolicyGate,
} from '../engine/scorer.js';
import type { RiskFlag } from '../types.js';

describe('Deterministic Risk Rules Engine', () => {
  const registry = createDefaultAnalyzerRegistry();

  it('excludes lockfiles in churnIgnorePaths from high-churn counts while still flagging dependency updates', () => {
    const lockLines = Array.from(
      { length: 700 },
      (_, i) => `+    "pkg-${i}": { "version": "1.0.0" },`
    ).join('\n');

    const diff = parseUnifiedDiff(
      [
        'diff --git a/package.json b/package.json',
        '--- a/package.json',
        '+++ b/package.json',
        '@@ -1,3 +1,4 @@',
        ' {',
        '+  "dependencies": { "zod": "^3.24.2" }',
        ' }',
        'diff --git a/package-lock.json b/package-lock.json',
        '--- a/package-lock.json',
        '+++ b/package-lock.json',
        '@@ -1,1 +1,701 @@',
        ' {',
        lockLines,
      ].join('\n')
    );

    const flags = deduplicateAndSortRiskFlags(
      evaluateRiskRules({
        diff,
        policy: DEFAULT_POLICY_CONFIG,
        analyzerRegistry: registry,
      })
    );

    assert.ok(flags.some((f) => f.category === 'dependency'));
    assert.equal(
      flags.some((f) => f.category === 'high-churn'),
      false,
      'package-lock.json should be excluded from high-churn line counts'
    );
    assert.equal(computeOverallRisk(flags), 'medium');
  });

  it('triggers high-churn deletion ratio, multi-module blast radius, and custom policy rules', async () => {
    const deletedLines = Array.from(
      { length: 140 },
      (_, i) => `-const removedLine${i} = ${i};`
    ).join('\n');

    const diff = parseUnifiedDiff(
      [
        'diff --git a/packages/a/src/mod.ts b/packages/a/src/mod.ts',
        '--- a/packages/a/src/mod.ts',
        '+++ b/packages/a/src/mod.ts',
        '@@ -1,140 +1,1 @@',
        deletedLines,
        '+const replacement = 1;',
        'diff --git a/packages/b/src/mod.ts b/packages/b/src/mod.ts',
        '--- a/packages/b/src/mod.ts',
        '+++ b/packages/b/src/mod.ts',
        '@@ -1,140 +1,1 @@',
        deletedLines,
        '+const replacement = 1;',
        'diff --git a/packages/c/src/mod.ts b/packages/c/src/mod.ts',
        '--- a/packages/c/src/mod.ts',
        '+++ b/packages/c/src/mod.ts',
        '@@ -1,140 +1,1 @@',
        deletedLines,
        '+const replacement = 1;',
        'diff --git a/packages/billing/src/charge.ts b/packages/billing/src/charge.ts',
        '--- a/packages/billing/src/charge.ts',
        '+++ b/packages/billing/src/charge.ts',
        '@@ -1,140 +1,2 @@',
        deletedLines,
        '+const ledger = "DIRECT_LEDGER_WRITE";',
        '+const ok = true;',
      ].join('\n')
    );

    const { config: customPolicy } = await loadPolicyConfig({
      inlineOverride: {
        customRules: [
          {
            ruleId: 'custom-ledger-write',
            glob: 'packages/billing/**',
            severity: 'high',
            summary: 'Direct billing ledger mutation detected',
            contentSubstring: 'DIRECT_LEDGER_WRITE',
          },
        ],
      },
    });

    const flags = deduplicateAndSortRiskFlags(
      evaluateRiskRules({
        diff,
        policy: customPolicy,
        analyzerRegistry: registry,
      })
    );

    assert.ok(flags.some((f) => f.ruleId === 'churn-large-deletion-critical'));
    assert.ok(flags.some((f) => f.ruleId === 'churn-high-lines-medium'));
    assert.ok(flags.some((f) => f.ruleId === 'churn-multi-module-blast-radius'));
    assert.ok(
      flags.some(
        (f) => f.ruleId === 'custom-ledger-write' && f.category === 'other'
      )
    );
    assert.equal(computeOverallRisk(flags), 'critical');
  });

  it('excludes standard test files from churn and built-in infra/auth globs while STILL scanning test files for secret leaks', () => {
    const bigTestBody = Array.from(
      { length: 1600 },
      (_, i) => `+  assert.equal(${i}, ${i});`
    ).join('\n');

    const safeTestDiff = parseUnifiedDiff(
      [
        'diff --git a/packages/staff-orchestrator/src/sandbox/isolation.test.ts b/packages/staff-orchestrator/src/sandbox/isolation.test.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/packages/staff-orchestrator/src/sandbox/isolation.test.ts',
        '@@ -0,0 +1,1602 @@',
        '+import assert from "node:assert/strict";',
        bigTestBody,
        '+// done',
        'diff --git a/packages/server/src/auth/login.spec.ts b/packages/server/src/auth/login.spec.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/packages/server/src/auth/login.spec.ts',
        '@@ -0,0 +1,2 @@',
        '+import assert from "node:assert/strict";',
        '+assert.ok(true);',
      ].join('\n')
    );

    const safeFlags = deduplicateAndSortRiskFlags(
      evaluateRiskRules({
        diff: safeTestDiff,
        policy: DEFAULT_POLICY_CONFIG,
        analyzerRegistry: registry,
      })
    );
    assert.equal(
      safeFlags.some((f) => f.category === 'high-churn'),
      false,
      '1,600 lines of unit tests must not trigger churn-high-lines-high'
    );
    assert.equal(
      safeFlags.some((f) => f.category === 'infra-sandbox'),
      false,
      'isolation.test.ts must not trigger glob-infra-sandbox or struct-infra-config-change'
    );
    assert.equal(
      safeFlags.some((f) => f.ruleId === 'glob-auth-security'),
      false,
      'login.spec.ts must not trigger glob-auth-security'
    );
    assert.equal(computeOverallRisk(safeFlags), 'low');

    // Negative security invariant: inline secrets in test files MUST still trigger critical!
    const secretInTestDiff = parseUnifiedDiff(
      [
        'diff --git a/packages/staff-orchestrator/src/sandbox/isolation.test.ts b/packages/staff-orchestrator/src/sandbox/isolation.test.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/packages/staff-orchestrator/src/sandbox/isolation.test.ts',
        '@@ -0,0 +1,2 @@',
        '+const token = "ghp_1234567890abcdefghijklmnopqrstuvwx";',
        '+export const len = token.length;',
      ].join('\n')
    );

    const secretFlags = deduplicateAndSortRiskFlags(
      evaluateRiskRules({
        diff: secretInTestDiff,
        policy: DEFAULT_POLICY_CONFIG,
        analyzerRegistry: registry,
      })
    );
    assert.ok(
      secretFlags.some(
        (f) => f.ruleId === 'sec-inline-secret' && f.severity === 'critical'
      ),
      'Hardcoded secret in a test file must still trigger critical sec-inline-secret'
    );
    assert.equal(computeOverallRisk(secretFlags), 'critical');
  });

  it('avoids duplicate glob + structural infra-sandbox flags on the same file and skips src/sandbox TS modules', () => {
    const diff = parseUnifiedDiff(
      [
        'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
        '--- a/.github/workflows/ci.yml',
        '+++ b/.github/workflows/ci.yml',
        '@@ -1,3 +1,4 @@',
        ' name: CI',
        '+  # minor comment update',
        ' jobs:',
        'diff --git a/docker/Dockerfile.agent b/docker/Dockerfile.agent',
        '--- a/docker/Dockerfile.agent',
        '+++ b/docker/Dockerfile.agent',
        '@@ -1,2 +1,3 @@',
        ' FROM node:20-alpine',
        '+USER root',
        'diff --git a/packages/staff-orchestrator/src/sandbox/worktree-manager.ts b/packages/staff-orchestrator/src/sandbox/worktree-manager.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/packages/staff-orchestrator/src/sandbox/worktree-manager.ts',
        '@@ -0,0 +1,2 @@',
        '+export const WORKTREE_MODE = "isolated";',
        '+export const MAX_WAVES = 4;',
      ].join('\n')
    );

    const flags = deduplicateAndSortRiskFlags(
      evaluateRiskRules({
        diff,
        policy: DEFAULT_POLICY_CONFIG,
        analyzerRegistry: registry,
      })
    );

    const ciInfraFlags = flags.filter(
      (f) =>
        f.filePath === '.github/workflows/ci.yml' &&
        f.category === 'infra-sandbox'
    );
    assert.equal(ciInfraFlags.length, 1);
    assert.equal(ciInfraFlags[0]?.ruleId, 'struct-infra-config-change');
    assert.equal(ciInfraFlags[0]?.severity, 'high');

    const dockerInfraFlags = flags.filter(
      (f) =>
        f.filePath === 'docker/Dockerfile.agent' &&
        f.category === 'infra-sandbox'
    );
    assert.equal(dockerInfraFlags.length, 1);
    assert.equal(
      dockerInfraFlags[0]?.ruleId,
      'struct-infra-privileged-config'
    );
    assert.equal(dockerInfraFlags[0]?.severity, 'critical');

    assert.equal(
      flags.some(
        (f) =>
          f.filePath ===
            'packages/staff-orchestrator/src/sandbox/worktree-manager.ts' &&
          f.category === 'infra-sandbox'
      ),
      false
    );
  });

  it('respects customRules excludeGlobs and validates repo .verify.config.json excludes schemas.test.ts', async () => {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(thisDir, '..', '..', '..', '..');
    const { config: repoPolicy } = await loadPolicyConfig({ cwd: repoRoot });

    const schemaDiff = parseUnifiedDiff(
      [
        'diff --git a/packages/schemas/src/schemas.test.ts b/packages/schemas/src/schemas.test.ts',
        '--- a/packages/schemas/src/schemas.test.ts',
        '+++ b/packages/schemas/src/schemas.test.ts',
        '@@ -1,2 +1,3 @@',
        ' import assert from "node:assert/strict";',
        '+assert.equal(1, 1);',
        'diff --git a/packages/schemas/src/factory.ts b/packages/schemas/src/factory.ts',
        '--- a/packages/schemas/src/factory.ts',
        '+++ b/packages/schemas/src/factory.ts',
        '@@ -1,2 +1,3 @@',
        ' import { z } from "zod";',
        '+export const DemoSchema = z.string();',
      ].join('\n')
    );

    const flags = deduplicateAndSortRiskFlags(
      evaluateRiskRules({
        diff: schemaDiff,
        policy: repoPolicy,
        analyzerRegistry: registry,
      })
    );

    assert.equal(
      flags.some(
        (f) =>
          f.ruleId === 'sdlc-guard-shared-schemas' &&
          f.filePath === 'packages/schemas/src/schemas.test.ts'
      ),
      false,
      'schemas.test.ts must be excluded from sdlc-guard-shared-schemas'
    );
    assert.ok(
      flags.some(
        (f) =>
          f.ruleId === 'sdlc-guard-shared-schemas' &&
          f.filePath === 'packages/schemas/src/factory.ts' &&
          f.severity === 'high'
      ),
      'Production schema file factory.ts must still trigger sdlc-guard-shared-schemas'
    );
  });
});

describe('Deterministic Scorer, Deduplication & Gate Evaluator', () => {
  it('sorts and deduplicates identically regardless of input flag ordering', () => {
    const sampleA: RiskFlag[] = [
      {
        ruleId: 'r-med',
        category: 'dependency',
        severity: 'medium',
        filePath: 'package.json',
        summary: 'Dep bump',
      },
      {
        ruleId: 'r-dup',
        category: 'auth-security',
        severity: 'medium',
        filePath: 'src/auth.ts',
        summary: 'Lower duplicate',
      },
      {
        ruleId: 'r-dup',
        category: 'auth-security',
        severity: 'high',
        filePath: 'src/auth.ts',
        summary: 'Higher duplicate',
        hunkSnippet: '@@ -1 +1 @@\n+code',
      },
      {
        ruleId: 'a-rule',
        category: 'db-migration',
        severity: 'high',
        filePath: 'migrations/01.sql',
        summary: 'Migration',
      },
      {
        ruleId: 'crit-rule',
        category: 'infra-sandbox',
        severity: 'critical',
        filePath: 'Dockerfile',
        summary: 'Root user',
      },
    ];

    const sampleB = [...sampleA].reverse();

    const sortedA = deduplicateAndSortRiskFlags(sampleA);
    const sortedB = deduplicateAndSortRiskFlags(sampleB);

    assert.deepEqual(sortedA, sortedB);
    assert.equal(sortedA.length, 4);
    assert.equal(sortedA[0]?.severity, 'critical');
    assert.equal(sortedA[1]?.filePath, 'migrations/01.sql');
    assert.equal(sortedA[2]?.filePath, 'src/auth.ts');
    assert.equal(sortedA[2]?.severity, 'high');
    assert.equal(sortedA[2]?.hunkSnippet, '@@ -1 +1 @@\n+code');
    assert.equal(sortedA[3]?.severity, 'medium');
  });

  it('escalates overallRisk across cross-category medium/high combinations per ADR-006', () => {
    assert.equal(computeOverallRisk([]), 'low');

    // 3 medium flags in ONLY 1 category stays medium
    assert.equal(
      computeOverallRisk([
        { ruleId: '1', category: 'dependency', severity: 'medium', filePath: 'a', summary: 's' },
        { ruleId: '2', category: 'dependency', severity: 'medium', filePath: 'b', summary: 's' },
        { ruleId: '3', category: 'dependency', severity: 'medium', filePath: 'c', summary: 's' },
      ]),
      'medium'
    );

    // 3 medium flags across >=2 categories escalates to high
    assert.equal(
      computeOverallRisk([
        { ruleId: '1', category: 'dependency', severity: 'medium', filePath: 'a', summary: 's' },
        { ruleId: '2', category: 'public-api', severity: 'medium', filePath: 'b', summary: 's' },
        { ruleId: '3', category: 'high-churn', severity: 'medium', filePath: 'c', summary: 's' },
      ]),
      'high'
    );

    // Overlapping glob + structural rules on the same (filePath, category) must not double-count
    assert.equal(
      computeOverallRisk([
        { ruleId: 'glob-infra-sandbox', category: 'infra-sandbox', severity: 'high', filePath: '.github/workflows/ci.yml', summary: 's1' },
        { ruleId: 'struct-infra-config-change', category: 'infra-sandbox', severity: 'high', filePath: '.github/workflows/ci.yml', summary: 's2' },
        { ruleId: 'glob-auth-security', category: 'auth-security', severity: 'high', filePath: 'src/security/redactor.ts', summary: 's3' },
      ]),
      'high'
    );

    // 3 distinct (filePath, category) high findings across >=2 categories escalates to critical
    assert.equal(
      computeOverallRisk([
        { ruleId: '1', category: 'db-migration', severity: 'high', filePath: 'a', summary: 's' },
        { ruleId: '2', category: 'auth-security', severity: 'high', filePath: 'b', summary: 's' },
        { ruleId: '3', category: 'infra-sandbox', severity: 'high', filePath: 'c', summary: 's' },
      ]),
      'critical'
    );
  });

  it('evaluates policy threshold gating and test failure orthogonally', () => {
    assert.equal(
      evaluatePolicyGate({ overallRisk: 'critical', ciTestStatus: 'skipped' })
        .gatePassed,
      true
    );
    assert.equal(
      evaluatePolicyGate({
        overallRisk: 'high',
        ciTestStatus: 'passed',
        failOn: 'high',
      }).gatePassed,
      false
    );
    assert.equal(
      evaluatePolicyGate({
        overallRisk: 'medium',
        ciTestStatus: 'passed',
        failOn: 'high',
      }).gatePassed,
      true
    );
    assert.equal(
      evaluatePolicyGate({ overallRisk: 'low', ciTestStatus: 'failed' })
        .gatePassed,
      false
    );
  });
});
