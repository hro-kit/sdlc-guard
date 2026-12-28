import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isTestFilePath,
  matchAnyGlob,
  matchGlob,
  normalizeRepoPath,
} from '../engine/glob.js';
import {
  DEFAULT_POLICY_CONFIG,
  loadPolicyConfig,
} from '../config/policy.js';
import { ConfigError } from '../types.js';

describe('POSIX Glob Matcher', () => {
  it('normalizes Windows backslashes, leading ./ and redundant slashes', () => {
    assert.equal(
      normalizeRepoPath('.\\packages\\cli//src/index.ts'),
      'packages/cli/src/index.ts'
    );
    assert.equal(normalizeRepoPath('/src/cli.ts/'), 'src/cli.ts');
  });

  it('matches **/ pattern at root and nested paths', () => {
    assert.equal(matchGlob('package-lock.json', '**/package-lock.json'), true);
    assert.equal(
      matchGlob('packages/cli/package-lock.json', '**/package-lock.json'),
      true
    );
    assert.equal(
      matchGlob('packages/cli/other-lock.json', '**/package-lock.json'),
      false
    );
  });

  it('matches dir/** across direct and nested descendants', () => {
    assert.equal(
      matchGlob('.github/workflows/ci.yml', '.github/workflows/**'),
      true
    );
    assert.equal(
      matchGlob('.github/workflows/nested/release.yml', '.github/workflows/**'),
      true
    );
    assert.equal(matchGlob('.github/CODEOWNERS', '.github/workflows/**'), false);
  });

  it('matches *, ?, character classes, and {a,b,c} brace sets', () => {
    assert.equal(matchGlob('src/app.ts', 'src/*.{ts,tsx,js}'), true);
    assert.equal(matchGlob('src/view.tsx', 'src/*.{ts,tsx,js}'), true);
    assert.equal(matchGlob('src/deep/app.ts', 'src/*.{ts,tsx,js}'), false);
    assert.equal(matchGlob('src/a1.ts', 'src/a?.ts'), true);
    assert.equal(matchGlob('src/a12.ts', 'src/a?.ts'), false);
    assert.equal(
      matchGlob('services/api/v2/users.ts', '**/api/v[0-9]*/**'),
      true
    );
    assert.equal(
      matchGlob('packages\\cli\\src\\index.ts', 'packages/*/src/*.ts'),
      true
    );
  });

  it('matches against pattern arrays with matchAnyGlob', () => {
    const patterns = ['**/*.snap', '**/yarn.lock'];
    assert.equal(matchAnyGlob('src/__snapshots__/ui.snap', patterns), true);
    assert.equal(matchAnyGlob('yarn.lock', patterns), true);
    assert.equal(matchAnyGlob('src/index.ts', patterns), false);
  });

  it('classifies standard test and fixture paths with isTestFilePath', () => {
    assert.equal(
      isTestFilePath('packages/staff-orchestrator/src/sandbox/isolation.test.ts'),
      true
    );
    assert.equal(isTestFilePath('packages/schemas/src/schemas.test.ts'), true);
    assert.equal(isTestFilePath('src/auth/login.spec.tsx'), true);
    assert.equal(isTestFilePath('packages/cli/src/__tests__/helper.ts'), true);
    assert.equal(isTestFilePath('packages/cli/src/__fixtures__/diffs.ts'), true);
    assert.equal(isTestFilePath('packages/schemas/src/factory.ts'), false);
    assert.equal(isTestFilePath('.github/workflows/ci.yml'), false);
    assert.equal(isTestFilePath('docker/Dockerfile.agent'), false);
  });
});

describe('Policy Config Loader', () => {
  it('returns zero-config defaults when no config file exists', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'verify-policy-empty-'));
    try {
      const { config, loadedFrom } = await loadPolicyConfig({ cwd: tmpDir });
      assert.equal(loadedFrom, undefined);
      assert.deepEqual(config, DEFAULT_POLICY_CONFIG);
      assert.equal(config.privacyMode, 'default');
      assert.equal(config.thresholds.highChurnLinesMedium, 500);
      assert.ok(config.churnIgnorePaths.includes('**/package-lock.json'));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-discovers .verify.config.json and merges inline overrides', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'verify-policy-auto-'));
    try {
      const cfgPath = path.join(tmpDir, '.verify.config.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({
          privacyMode: 'strict',
          ignorePaths: ['dist/**', 'vendor/**'],
          thresholds: { highChurnLinesMedium: 250 },
          customRules: [
            {
              ruleId: 'custom-billing',
              glob: 'packages/billing/**',
              excludeGlobs: ['**/*.test.*'],
              severity: 'critical',
              summary: 'Billing module modified',
              contentRegex: 'stripe\\.(charges|paymentIntents)',
            },
          ],
        }),
        'utf8'
      );

      const { config, loadedFrom } = await loadPolicyConfig({
        cwd: tmpDir,
        inlineOverride: {
          thresholds: { multiModuleBlastRadius: 6 },
        },
      });

      assert.equal(loadedFrom, cfgPath);
      assert.equal(config.privacyMode, 'strict');
      assert.deepEqual(config.ignorePaths, ['dist/**', 'vendor/**']);
      assert.equal(config.thresholds.highChurnLinesMedium, 250);
      assert.equal(config.thresholds.highChurnLinesHigh, 1500);
      assert.equal(config.thresholds.multiModuleBlastRadius, 6);
      assert.equal(config.customRules.length, 1);
      assert.equal(config.customRules[0]?.category, 'other');
      assert.deepEqual(config.customRules[0]?.excludeGlobs, ['**/*.test.*']);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-discovers .sdlc/verify.config.json fallback and loads explicit --config path', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'verify-policy-sdlc-'));
    try {
      mkdirSync(path.join(tmpDir, '.sdlc'), { recursive: true });
      const sdlcCfg = path.join(tmpDir, '.sdlc', 'verify.config.json');
      writeFileSync(sdlcCfg, JSON.stringify({ failOn: 'high' }), 'utf8');

      const autoRes = await loadPolicyConfig({ cwd: tmpDir });
      assert.equal(autoRes.loadedFrom, sdlcCfg);
      assert.equal(autoRes.config.failOn, 'high');

      const explicitCfg = path.join(tmpDir, 'custom-policy.json');
      writeFileSync(explicitCfg, JSON.stringify({ failOn: 'critical' }), 'utf8');
      const explicitRes = await loadPolicyConfig({
        cwd: tmpDir,
        configPath: 'custom-policy.json',
      });
      assert.equal(explicitRes.loadedFrom, explicitCfg);
      assert.equal(explicitRes.config.failOn, 'critical');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('throws ConfigError (exitCode 2) on missing explicit config, malformed JSON, invalid schema, or invalid regex', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'verify-policy-err-'));
    try {
      await assert.rejects(
        () => loadPolicyConfig({ cwd: tmpDir, configPath: 'missing.json' }),
        (err: unknown) => err instanceof ConfigError && err.exitCode === 2
      );

      const badJson = path.join(tmpDir, 'bad.json');
      writeFileSync(badJson, '{ invalid json', 'utf8');
      await assert.rejects(
        () => loadPolicyConfig({ cwd: tmpDir, configPath: badJson }),
        (err: unknown) => err instanceof ConfigError && err.exitCode === 2
      );

      const badSchema = path.join(tmpDir, 'bad-schema.json');
      writeFileSync(
        badSchema,
        JSON.stringify({ thresholds: { highChurnLinesMedium: -10 } }),
        'utf8'
      );
      await assert.rejects(
        () => loadPolicyConfig({ cwd: tmpDir, configPath: badSchema }),
        (err: unknown) => err instanceof ConfigError && err.exitCode === 2
      );

      const badRegex = path.join(tmpDir, 'bad-regex.json');
      writeFileSync(
        badRegex,
        JSON.stringify({
          customRules: [
            {
              ruleId: 'bad-re',
              glob: 'src/**',
              severity: 'high',
              summary: 'Invalid regex rule',
              contentRegex: '([unclosed',
            },
          ],
        }),
        'utf8'
      );
      await assert.rejects(
        () => loadPolicyConfig({ cwd: tmpDir, configPath: badRegex }),
        (err: unknown) => err instanceof ConfigError && err.exitCode === 2
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
