import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  VerificationPayloadSchema,
  VerifyFeedbackSchema,
} from '@hro-kit/schemas';
import {
  AUTH_RBAC_MIDDLEWARE_DIFF,
  COMMITTED_ENV_SECRET_DIFF,
  DB_MIGRATION_ADDITIVE_DIFF,
  DB_MIGRATION_DESTRUCTIVE_DIFF,
  DEPENDENCY_BUMP_DIFF,
  DEPENDENCY_POSTINSTALL_DIFF,
  EMPTY_DIFF,
  HIGH_CHURN_MULTI_MODULE_DELETION_DIFF,
  INFRA_CI_PRIVILEGED_DIFF,
  INLINE_SECRET_IN_CODE_DIFF,
  LOW_RISK_DOC_TEST_DIFF,
  PUBLIC_API_BREAK_DIFF,
  RAW_TEST_SECRETS,
} from '../__fixtures__/diffs.js';
import {
  runVerificationPipeline,
  type IntentAnalyzer,
  type RiskLevel,
} from '../index.js';

const FIXED_DATE = new Date('2026-12-07T16:30:00.000Z');
const FIXED_METADATA = {
  runId: 'run-fixture-001',
  repoId: 'acme/brownfield-monorepo',
  changeId: 'pr-501',
  headSha: '1234567890abcdef1234567890abcdef12345678',
  agentAttribution: 'claude-code',
};

const FIXTURE_MATRIX: ReadonlyArray<{
  name: string;
  diff: string;
  expectedRisk: RiskLevel;
  expectedCategories: readonly string[];
}> = [
  {
    name: 'EMPTY_DIFF',
    diff: EMPTY_DIFF,
    expectedRisk: 'low',
    expectedCategories: [],
  },
  {
    name: 'LOW_RISK_DOC_TEST_DIFF',
    diff: LOW_RISK_DOC_TEST_DIFF,
    expectedRisk: 'low',
    expectedCategories: [],
  },
  {
    name: 'DEPENDENCY_BUMP_DIFF',
    diff: DEPENDENCY_BUMP_DIFF,
    expectedRisk: 'medium',
    expectedCategories: ['dependency'],
  },
  {
    name: 'DEPENDENCY_POSTINSTALL_DIFF',
    diff: DEPENDENCY_POSTINSTALL_DIFF,
    expectedRisk: 'high',
    expectedCategories: ['dependency'],
  },
  {
    name: 'DB_MIGRATION_ADDITIVE_DIFF',
    diff: DB_MIGRATION_ADDITIVE_DIFF,
    expectedRisk: 'high',
    expectedCategories: ['db-migration'],
  },
  {
    name: 'DB_MIGRATION_DESTRUCTIVE_DIFF',
    diff: DB_MIGRATION_DESTRUCTIVE_DIFF,
    expectedRisk: 'critical',
    expectedCategories: ['db-migration'],
  },
  {
    name: 'AUTH_RBAC_MIDDLEWARE_DIFF',
    diff: AUTH_RBAC_MIDDLEWARE_DIFF,
    expectedRisk: 'critical',
    expectedCategories: ['auth-security'],
  },
  {
    name: 'COMMITTED_ENV_SECRET_DIFF',
    diff: COMMITTED_ENV_SECRET_DIFF,
    expectedRisk: 'critical',
    expectedCategories: ['auth-security'],
  },
  {
    name: 'PUBLIC_API_BREAK_DIFF',
    diff: PUBLIC_API_BREAK_DIFF,
    expectedRisk: 'high',
    expectedCategories: ['public-api'],
  },
  {
    name: 'INFRA_CI_PRIVILEGED_DIFF',
    diff: INFRA_CI_PRIVILEGED_DIFF,
    expectedRisk: 'critical',
    expectedCategories: ['infra-sandbox'],
  },
  {
    name: 'HIGH_CHURN_MULTI_MODULE_DELETION_DIFF',
    diff: HIGH_CHURN_MULTI_MODULE_DELETION_DIFF,
    expectedRisk: 'critical',
    expectedCategories: ['high-churn'],
  },
  {
    name: 'INLINE_SECRET_IN_CODE_DIFF',
    diff: INLINE_SECRET_IN_CODE_DIFF,
    expectedRisk: 'critical',
    expectedCategories: ['auth-security'],
  },
];

describe('End-to-End Fixture Matrix: Determinism, Schema Compliance & Privacy Modes', () => {
  for (const fixture of FIXTURE_MATRIX) {
    it(`scores ${fixture.name} deterministically as "${fixture.expectedRisk}" and validates against @hro-kit/schemas`, async () => {
      const runOnce = () =>
        runVerificationPipeline({
          diffSource: { kind: 'raw', content: fixture.diff },
          metadataOverrides: FIXED_METADATA,
          clock: () => FIXED_DATE,
          generateFeedback: true,
          env: {},
        });

      const first = await runOnce();
      const second = await runOnce();

      // Byte-for-byte deterministic output across identical runs
      assert.deepEqual(first, second);
      assert.equal(JSON.stringify(first.payload), JSON.stringify(second.payload));

      // Strict @hro-kit/schemas validation
      const parsedPayload = VerificationPayloadSchema.parse(first.payload);
      assert.equal(parsedPayload.overallRisk, fixture.expectedRisk);
      assert.ok(first.feedback !== undefined);
      VerifyFeedbackSchema.parse(first.feedback);

      for (const expectedCat of fixture.expectedCategories) {
        assert.ok(
          parsedPayload.riskFlags.some((f) => f.category === expectedCat),
          `Expected category "${expectedCat}" in ${fixture.name}`
        );
      }

      // Default mode invariant: low & medium flags never include hunkSnippet
      for (const flag of parsedPayload.riskFlags) {
        if (flag.severity === 'low' || flag.severity === 'medium') {
          assert.equal(flag.hunkSnippet, undefined);
        }
      }

      // Strict mode invariant: zero hunkSnippets on ANY flag
      const strictRes = await runVerificationPipeline({
        diffSource: { kind: 'raw', content: fixture.diff },
        privacyMode: 'strict',
        metadataOverrides: FIXED_METADATA,
        clock: () => FIXED_DATE,
        env: {},
      });
      assert.equal(strictRes.payload.overallRisk, fixture.expectedRisk);
      for (const flag of strictRes.payload.riskFlags) {
        assert.equal(flag.hunkSnippet, undefined);
        assert.equal('hunkSnippet' in flag, false);
      }
    });
  }

  it('never leaks raw secrets in INLINE_SECRET_IN_CODE_DIFF or COMMITTED_ENV_SECRET_DIFF', async () => {
    const inlineRes = await runVerificationPipeline({
      diffSource: { kind: 'raw', content: INLINE_SECRET_IN_CODE_DIFF },
      privacyMode: 'default',
      metadataOverrides: FIXED_METADATA,
      clock: () => FIXED_DATE,
      env: {},
    });

    const serializedInline = JSON.stringify(inlineRes.payload);
    assert.ok(serializedInline.includes('[REDACTED]'));
    for (const secretVal of Object.values(RAW_TEST_SECRETS)) {
      assert.equal(
        serializedInline.includes(secretVal),
        false,
        `Leaked raw secret in payload: ${secretVal}`
      );
    }

    const envRes = await runVerificationPipeline({
      diffSource: { kind: 'raw', content: COMMITTED_ENV_SECRET_DIFF },
      privacyMode: 'default',
      metadataOverrides: FIXED_METADATA,
      clock: () => FIXED_DATE,
      env: {},
    });
    for (const flag of envRes.payload.riskFlags) {
      assert.equal(flag.hunkSnippet, undefined);
    }
    const serializedEnv = JSON.stringify(envRes.payload);
    assert.equal(serializedEnv.includes('UltraSecretDbPass42'), false);
    assert.equal(serializedEnv.includes('AKIAIOSFODNN7EXAMPLE'), false);
  });

  it('supports custom IntentAnalyzer plugin seam and custom policy ignorePaths/rules', async () => {
    const customIntentAnalyzer: IntentAnalyzer = {
      id: 'stub-intent',
      async evaluate() {
        return [
          {
            criterionId: 'JIRA-101',
            requirement: 'Add rollback migration script',
            status: 'missing',
            evidence: 'No down migration found in diff.',
          },
        ];
      },
    };

    const res = await runVerificationPipeline({
      diffSource: { kind: 'raw', content: DB_MIGRATION_ADDITIVE_DIFF },
      policyConfig: {
        ignorePaths: ['prisma/**'],
        customRules: [
          {
            ruleId: 'org-sql-review',
            glob: 'migrations/*.sql',
            category: 'db-migration',
            severity: 'high',
            summary: 'DBA review required for SQL migration',
          },
        ],
      },
      intentAnalyzer: customIntentAnalyzer,
      failOn: 'high',
      generateFeedback: true,
      metadataOverrides: FIXED_METADATA,
      clock: () => FIXED_DATE,
      env: {},
    });

    assert.equal(res.payload.blastRadius.filesChanged, 1);
    assert.ok(res.payload.riskFlags.some((f) => f.ruleId === 'org-sql-review'));
    assert.equal(res.payload.intentChecklist.length, 1);
    assert.equal(res.exitCode, 1);
    assert.equal(res.feedback?.status, 'fail');
    assert.ok(
      res.feedback?.failures.some((f) => f.id === 'intent-JIRA-101')
    );
  });
});

function listTsFilesRecursively(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsFilesRecursively(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('Apache-2.0 Open-Core OSS Boundary & Zero ee/ Coupling', () => {
  it('verifies packages/cli/package.json is Apache-2.0 with zero ee/ or @octokit imports in src/**', () => {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const pkgRoot = path.resolve(thisDir, '..', '..');
    const pkgJsonPath = path.join(pkgRoot, 'package.json');
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
      name: string;
      license: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    assert.equal(pkgJson.name, '@hro-kit/cli');
    assert.equal(pkgJson.license, 'Apache-2.0');

    const allDeps = {
      ...(pkgJson.dependencies ?? {}),
      ...(pkgJson.devDependencies ?? {}),
    };
    for (const depName of Object.keys(allDeps)) {
      assert.equal(depName.includes('ee'), false);
      assert.equal(depName.includes('octokit'), false);
    }

    const srcDir = path.join(pkgRoot, 'src');
    const tsFiles = listTsFilesRecursively(srcDir);
    assert.ok(tsFiles.length >= 15);

    const importLineRe = /^\s*(?:import|export)\s+.*from\s+['"]([^'"]+)['"]/gm;
    for (const tsFile of tsFiles) {
      const source = readFileSync(tsFile, 'utf8');
      let match: RegExpExecArray | null;
      importLineRe.lastIndex = 0;
      while ((match = importLineRe.exec(source)) !== null) {
        const spec = match[1] ?? '';
        assert.equal(
          /(?:^|\/)ee(?:\/|$)/.test(spec),
          false,
          `Forbidden ee/ import "${spec}" in ${tsFile}`
        );
        assert.equal(
          spec.includes('octokit'),
          false,
          `Forbidden GitHub SDK import "${spec}" in ${tsFile}`
        );
      }
    }
  });
});
