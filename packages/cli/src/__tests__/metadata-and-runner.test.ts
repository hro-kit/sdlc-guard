import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseGitHubEnv } from '../metadata/github-env-adapter.js';
import {
  detectAgentAttribution,
  resolveChangeMetadata,
  stripUrlCredentials,
} from '../metadata/resolver.js';
import { runOrResolveTests } from '../runner/test-runner.js';

describe('URL Credential Stripping & Agent Attribution', () => {
  it('strips tokens and user:pass credentials from HTTPS and SSH remote URLs', () => {
    assert.equal(
      stripUrlCredentials(
        'https://ghp_faketoken12345678901234567890@github.com/acme/demo.git'
      ),
      'acme/demo'
    );
    assert.equal(
      stripUrlCredentials('https://oauth2:glpat_secret@gitlab.com/group/sub/svc.git/'),
      'group/sub/svc'
    );
    assert.equal(
      stripUrlCredentials('git@github.com:acme/verify-plane.git'),
      'acme/verify-plane'
    );
    assert.equal(stripUrlCredentials('acme/already-clean'), 'acme/already-clean');
  });

  it('deterministically attributes claude-code, cursor, copilot, devin, and human', () => {
    assert.equal(
      detectAgentAttribution({
        commitMessages: [
          'feat: add parser\n\nCo-Authored-By: Claude <noreply@anthropic.com>',
        ],
      }),
      'claude-code'
    );
    assert.equal(
      detectAgentAttribution({
        commitMessages: [
          'fix: lint\n\nCo-Authored-By: Cursor <cursoragent@cursor.com>',
        ],
      }),
      'cursor'
    );
    assert.equal(
      detectAgentAttribution({
        authorLogin: 'copilot-swe-agent[bot]',
      }),
      'copilot'
    );
    assert.equal(
      detectAgentAttribution({
        authorEmail: 'bot@devin.ai',
      }),
      'devin'
    );
    assert.equal(
      detectAgentAttribution({
        authorName: 'Alice Engineer',
        authorEmail: 'alice@company.com',
        commitMessages: ['chore: update docs'],
      }),
      'human'
    );
  });
});

describe('GitHub Environment Adapter & Metadata Precedence', () => {
  it('parses GITHUB_EVENT_PATH pull_request JSON offline and respects CLI override precedence', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'verify-gh-meta-'));
    try {
      const eventFile = path.join(tmpDir, 'event.json');
      writeFileSync(
        eventFile,
        JSON.stringify({
          repository: { full_name: 'acme/platform' },
          pull_request: {
            number: 142,
            title: 'feat: migrate user session table',
            body: 'Generated with Claude Code',
            user: { login: 'alice' },
            head: {
              sha: 'abcdef1234567890abcdef1234567890abcdef12',
              ref: 'feat/session-migration',
            },
          },
        }),
        'utf8'
      );

      const env = {
        GITHUB_EVENT_PATH: eventFile,
        GITHUB_RUN_ID: '998877',
        GITHUB_SHA: 'mergecommit000000',
      };

      const ghParsed = await parseGitHubEnv(env);
      assert.equal(ghParsed.repoId, 'acme/platform');
      assert.equal(ghParsed.changeId, 'pr-142');
      assert.equal(
        ghParsed.headSha,
        'abcdef1234567890abcdef1234567890abcdef12'
      );

      const fixedDate = new Date('2026-12-07T16:00:00.000Z');
      const resolved = await resolveChangeMetadata({
        cwd: tmpDir,
        env,
        clock: () => fixedDate,
        skipGitInspection: true,
      });

      assert.equal(resolved.repoId, 'acme/platform');
      assert.equal(resolved.changeId, 'pr-142');
      assert.equal(resolved.runId, '998877');
      assert.equal(resolved.agentAttribution, 'claude-code');
      assert.equal(resolved.generatedAt, '2026-12-07T16:00:00.000Z');

      const overridden = await resolveChangeMetadata({
        cwd: tmpDir,
        env,
        overrides: {
          repoId: 'custom/repo',
          changeId: 'chg-9',
          agentAttribution: 'cursor',
        },
        clock: () => fixedDate,
        skipGitInspection: true,
      });
      assert.equal(overridden.repoId, 'custom/repo');
      assert.equal(overridden.changeId, 'chg-9');
      assert.equal(overridden.agentAttribution, 'cursor');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('extracts metadata from a local git repository and strips remote origin credentials', async () => {
    const tmpRepo = mkdtempSync(path.join(os.tmpdir(), 'verify-local-meta-'));
    try {
      execFileSync('git', ['init', '-b', 'feat/devin-task'], { cwd: tmpRepo });
      execFileSync('git', ['config', 'user.email', 'devin@cognition.ai'], {
        cwd: tmpRepo,
      });
      execFileSync('git', ['config', 'user.name', 'Devin'], { cwd: tmpRepo });
      execFileSync(
        'git',
        [
          'remote',
          'add',
          'origin',
          'https://ghp_secret12345678901234567890@github.com/org/secure-app.git',
        ],
        { cwd: tmpRepo }
      );

      writeFileSync(path.join(tmpRepo, 'index.ts'), 'export const v = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: tmpRepo });
      execFileSync('git', ['commit', '-m', 'feat: automated fix'], {
        cwd: tmpRepo,
      });

      const meta = await resolveChangeMetadata({
        cwd: tmpRepo,
        env: {},
      });

      assert.equal(meta.repoId, 'org/secure-app');
      assert.ok(!meta.repoId.includes('ghp_'));
      assert.equal(meta.changeId, 'feat/devin-task');
      assert.equal(meta.agentAttribution, 'devin');
      assert.match(meta.headSha, /^[0-9a-f]{40}$/);
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});

describe('Sanitized Local Test Runner', () => {
  it('captures passing, failing, and timed-out commands while redacting secrets in sanitizedTestTail', async () => {
    const passRes = await runOrResolveTests({
      testCommand: `${JSON.stringify(process.execPath)} -e "console.log('ALL TESTS PASSED')"`,
      maxTailChars: 1000,
    });
    assert.equal(passRes.ciTestStatus, 'passed');
    assert.ok(passRes.sanitizedTestTail?.includes('ALL TESTS PASSED'));

    const failRes = await runOrResolveTests({
      testCommand: `${JSON.stringify(process.execPath)} -e "console.error('TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwx'); process.exit(1)"`,
      maxTailChars: 1000,
    });
    assert.equal(failRes.ciTestStatus, 'failed');
    assert.ok(failRes.sanitizedTestTail?.includes('[REDACTED]'));
    assert.ok(!failRes.sanitizedTestTail?.includes('ghp_1234567890'));

    const timeoutRes = await runOrResolveTests({
      testCommand: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 5000)"`,
      testTimeoutMs: 150,
      maxTailChars: 1000,
    });
    assert.equal(timeoutRes.ciTestStatus, 'failed');
    assert.equal(timeoutRes.timedOut, true);
    assert.ok(timeoutRes.sanitizedTestTail?.includes('timed out'));
  });
});
