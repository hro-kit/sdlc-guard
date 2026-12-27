import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  VerificationPayloadSchema,
  VerifyFeedbackSchema,
} from '@hro-kit/schemas';
import {
  DB_MIGRATION_DESTRUCTIVE_DIFF,
  LOW_RISK_DOC_TEST_DIFF,
} from '../__fixtures__/diffs.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_JS_PATH = path.resolve(THIS_DIR, '..', 'cli.js');

interface SpawnCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function invokeVerifyCli(
  args: readonly string[],
  options: {
    cwd?: string;
    stdinText?: string;
    env?: Record<string, string | undefined>;
  } = {}
): Promise<SpawnCliResult> {
  return new Promise((resolve, reject) => {
    if (options.stdinText !== undefined) {
      const child = spawn(process.execPath, [CLI_JS_PATH, ...args], {
        cwd: options.cwd ?? process.cwd(),
        env: options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('close', (code) => {
        resolve({ exitCode: code ?? 3, stdout, stderr });
      });

      child.stdin.write(options.stdinText, 'utf8');
      child.stdin.end();
      return;
    }

    execFile(
      process.execPath,
      [CLI_JS_PATH, ...args],
      {
        cwd: options.cwd ?? process.cwd(),
        env: options.env ?? process.env,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err === null) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        const exitCode =
          typeof err.code === 'number' ? err.code : 3;
        resolve({ exitCode, stdout, stderr });
      }
    );
  });
}

describe('verify-cli Subprocess Integration Tests', () => {
  it('runs read-only against a temporary git repo, strips remote URL tokens, attributes Claude Code, and enforces --fail-on', async () => {
    const tmpRepo = mkdtempSync(path.join(os.tmpdir(), 'verify-cli-e2e-git-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo });
      execFileSync('git', ['config', 'user.email', 'engineer@acme.com'], {
        cwd: tmpRepo,
      });
      execFileSync('git', ['config', 'user.name', 'Acme Engineer'], {
        cwd: tmpRepo,
      });
      execFileSync(
        'git',
        [
          'remote',
          'add',
          'origin',
          'https://ghp_faketoken12345678901234567890@github.com/acme/demo.git',
        ],
        { cwd: tmpRepo }
      );

      mkdirSync(path.join(tmpRepo, 'packages', 'api', 'src'), {
        recursive: true,
      });
      writeFileSync(
        path.join(tmpRepo, 'packages', 'api', 'src', 'index.ts'),
        'export function fetchUser(id: string): string {\n  return id;\n}\n'
      );
      execFileSync('git', ['add', '.'], { cwd: tmpRepo });
      execFileSync('git', ['commit', '-m', 'chore: baseline'], {
        cwd: tmpRepo,
      });

      execFileSync('git', ['checkout', '-b', 'feat/migration'], {
        cwd: tmpRepo,
        stdio: 'ignore',
      });
      mkdirSync(path.join(tmpRepo, 'migrations'), { recursive: true });
      writeFileSync(
        path.join(tmpRepo, 'migrations', '001_add_users.sql'),
        'CREATE TABLE users (id TEXT PRIMARY KEY);\n'
      );
      writeFileSync(
        path.join(tmpRepo, 'packages', 'api', 'src', 'index.ts'),
        'export function fetchUser(id: string): string {\n  return id;\n}\nexport function listUsers(): string[] {\n  return [];\n}\n'
      );
      execFileSync('git', ['add', '.'], { cwd: tmpRepo });
      execFileSync(
        'git',
        [
          'commit',
          '-m',
          'feat: add users table\n\nCo-Authored-By: Claude <noreply@anthropic.com>',
        ],
        { cwd: tmpRepo }
      );

      const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: tmpRepo,
        encoding: 'utf8',
      }).trim();
      const statusBefore = execFileSync('git', ['status', '--porcelain'], {
        cwd: tmpRepo,
        encoding: 'utf8',
      });

      const cleanEnv: Record<string, string | undefined> = {
        PATH: process.env['PATH'],
        HOME: process.env['HOME'],
        TMPDIR: process.env['TMPDIR'],
      };

      // Default report-only mode (no --fail-on): exit code 0, pure JSON stdout
      const reportRes = await invokeVerifyCli([], {
        cwd: tmpRepo,
        env: cleanEnv,
      });
      assert.equal(reportRes.exitCode, 0);

      const payload = VerificationPayloadSchema.parse(
        JSON.parse(reportRes.stdout)
      );
      assert.equal(payload.repoId, 'acme/demo');
      assert.equal(reportRes.stdout.includes('ghp_faketoken'), false);
      assert.equal(payload.agentAttribution, 'claude-code');
      assert.equal(payload.headSha, headBefore);
      assert.equal(payload.overallRisk, 'high');
      assert.deepEqual(payload.blastRadius.touchedModules, [
        'migrations',
        'packages/api',
      ]);

      // Gate-enforced mode (--fail-on critical passes when overallRisk is high; --fail-on high fails with exit code 1)
      const criticalGateRes = await invokeVerifyCli(['--fail-on', 'critical'], {
        cwd: tmpRepo,
        env: cleanEnv,
      });
      assert.equal(criticalGateRes.exitCode, 0);

      const gatedRes = await invokeVerifyCli(['--fail-on', 'high'], {
        cwd: tmpRepo,
        env: cleanEnv,
      });
      assert.equal(gatedRes.exitCode, 1);
      const gatedPayload = VerificationPayloadSchema.parse(
        JSON.parse(gatedRes.stdout)
      );
      assert.equal(gatedPayload.overallRisk, 'high');
      assert.ok(gatedRes.stderr.includes('Policy gate failed'));

      // Verify strict read-only repository invariant
      const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: tmpRepo,
        encoding: 'utf8',
      }).trim();
      const statusAfter = execFileSync('git', ['status', '--porcelain'], {
        cwd: tmpRepo,
        encoding: 'utf8',
      });
      assert.equal(headAfter, headBefore);
      assert.equal(statusAfter, statusBefore);
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('supports --diff-file, --stdin, --out, --feedback-out, and GITHUB_EVENT_PATH metadata', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'verify-cli-io-'));
    try {
      const diffPath = path.join(tmpDir, 'change.diff');
      const outPath = path.join(tmpDir, 'out', 'verification-payload.json');
      const feedbackPath = path.join(tmpDir, 'out', '.verify-feedback.json');
      const ghEventPath = path.join(tmpDir, 'gh-event.json');

      writeFileSync(diffPath, DB_MIGRATION_DESTRUCTIVE_DIFF, 'utf8');
      writeFileSync(
        ghEventPath,
        JSON.stringify({
          repository: { full_name: 'acme/payments' },
          pull_request: {
            number: 88,
            title: 'Drop deprecated sessions table',
            body: 'Co-Authored-By: Cursor <cursoragent@cursor.com>',
            head: {
              sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              ref: 'cursor/drop-sessions',
            },
          },
        }),
        'utf8'
      );

      const fileRes = await invokeVerifyCli(
        [
          '--diff-file',
          diffPath,
          '--out',
          outPath,
          '--feedback-out',
          feedbackPath,
          '--privacy-mode',
          'strict',
          '--fail-on',
          'critical',
          '--pretty',
        ],
        {
          cwd: tmpDir,
          env: {
            PATH: process.env['PATH'],
            GITHUB_EVENT_PATH: ghEventPath,
            GITHUB_RUN_ID: 'run-gh-88',
          },
        }
      );

      assert.equal(fileRes.exitCode, 1);
      assert.equal(fileRes.stdout, '');

      const writtenPayload = VerificationPayloadSchema.parse(
        JSON.parse(readFileSync(outPath, 'utf8'))
      );
      assert.equal(writtenPayload.repoId, 'acme/payments');
      assert.equal(writtenPayload.changeId, 'pr-88');
      assert.equal(writtenPayload.agentAttribution, 'cursor');
      assert.equal(writtenPayload.overallRisk, 'critical');
      for (const flag of writtenPayload.riskFlags) {
        assert.equal(flag.hunkSnippet, undefined);
      }

      const writtenFeedback = VerifyFeedbackSchema.parse(
        JSON.parse(readFileSync(feedbackPath, 'utf8'))
      );
      assert.equal(writtenFeedback.status, 'fail');
      assert.ok(writtenFeedback.failures.length >= 1);
      assert.equal(
        writtenFeedback.failures[0]?.filePath,
        'migrations/20261208_drop_legacy_tokens.sql'
      );

      // Test --stdin piping to stdout JSON
      const stdinRes = await invokeVerifyCli(['--stdin'], {
        cwd: tmpDir,
        stdinText: LOW_RISK_DOC_TEST_DIFF,
        env: { PATH: process.env['PATH'] },
      });
      assert.equal(stdinRes.exitCode, 0);
      const stdinPayload = VerificationPayloadSchema.parse(
        JSON.parse(stdinRes.stdout)
      );
      assert.equal(stdinPayload.overallRisk, 'low');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('executes --test-cmd safely without polluting JSON stdout and redacts secrets in sanitizedTestTail', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'verify-cli-testcmd-'));
    try {
      const diffPath = path.join(tmpDir, 'low.diff');
      writeFileSync(diffPath, LOW_RISK_DOC_TEST_DIFF, 'utf8');

      const passCmd = `${JSON.stringify(process.execPath)} -e "console.log('suite ok')"`;
      const passRes = await invokeVerifyCli(
        ['--diff-file', diffPath, '--test-cmd', passCmd],
        { cwd: tmpDir, env: { PATH: process.env['PATH'] } }
      );
      assert.equal(passRes.exitCode, 0);
      const passPayload = VerificationPayloadSchema.parse(
        JSON.parse(passRes.stdout)
      );
      assert.equal(passPayload.ciTestStatus, 'passed');
      assert.ok(passPayload.sanitizedTestTail?.includes('suite ok'));

      const failScript = path.join(tmpDir, 'run-failing-test.mjs');
      writeFileSync(
        failScript,
        [
          'console.log("STDOUT_NOISE sk-ant-api03-leakedFromStdout1234567890");',
          'console.error("STDERR_SECRET=ghp_leakedFromStderr1234567890abcdef");',
          'process.exit(1);',
        ].join('\n'),
        'utf8'
      );

      const failCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(failScript)}`;
      const failRes = await invokeVerifyCli(
        ['--diff-file', diffPath, '--test-cmd', failCmd],
        { cwd: tmpDir, env: { PATH: process.env['PATH'] } }
      );
      assert.equal(failRes.exitCode, 1);

      // CLI stdout MUST remain strictly parseable VerificationPayload JSON
      const failPayload = VerificationPayloadSchema.parse(
        JSON.parse(failRes.stdout)
      );
      assert.equal(failPayload.ciTestStatus, 'failed');
      assert.ok(failPayload.sanitizedTestTail?.includes('[REDACTED]'));
      assert.equal(
        failRes.stdout.includes('leakedFromStdout1234567890'),
        false
      );
      assert.equal(
        failRes.stdout.includes('leakedFromStderr1234567890abcdef'),
        false
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns deterministic exit codes 2 (usage/config error) and 3 (missing diff / non-git repo)', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'verify-cli-codes-'));
    try {
      // Exit code 2: unknown flag
      const badFlagRes = await invokeVerifyCli(['--not-a-valid-flag'], {
        cwd: tmpDir,
      });
      assert.equal(badFlagRes.exitCode, 2);
      assert.equal(badFlagRes.stdout, '');

      // Exit code 2: invalid --config file
      const badCfgPath = path.join(tmpDir, 'broken.config.json');
      writeFileSync(badCfgPath, '{ broken', 'utf8');
      const badCfgRes = await invokeVerifyCli(['--config', badCfgPath], {
        cwd: tmpDir,
      });
      assert.equal(badCfgRes.exitCode, 2);
      assert.equal(badCfgRes.stdout, '');

      // Exit code 3: missing --diff-file
      const missingDiffRes = await invokeVerifyCli(
        ['--diff-file', path.join(tmpDir, 'does-not-exist.diff')],
        { cwd: tmpDir }
      );
      assert.equal(missingDiffRes.exitCode, 3);
      assert.equal(missingDiffRes.stdout, '');

      // Exit code 3: non-git directory in default git-range mode
      const nonGitRes = await invokeVerifyCli([], { cwd: tmpDir });
      assert.equal(nonGitRes.exitCode, 3);
      assert.equal(nonGitRes.stdout, '');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
