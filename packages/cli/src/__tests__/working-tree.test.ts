import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../cli.js';
import { DiffSourceError } from '../types.js';
import { runVerificationPipeline } from '../pipeline.js';

function createTempRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'verify-working-tree-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(
    path.join(dir, 'src', 'math.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
    'utf8'
  );
  writeFileSync(
    path.join(dir, 'src', 'obsolete.ts'),
    'export const LEGACY = true;\n',
    'utf8'
  );
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'chore: initial'], { cwd: dir });
  return dir;
}

describe('working-tree diff source & --working-tree CLI mode', () => {
  it('captures unstaged edits, staged edits, deletions, and untracked files while excluding .sdlc/** and preserving .git/index', async () => {
    const repo = createTempRepo();
    try {
      // 1. Staged modification
      writeFileSync(
        path.join(repo, 'src', 'math.ts'),
        'export function add(a: number, b: number): number {\n  return a + b;\n}\nexport function mul(a: number, b: number): number {\n  return a * b;\n}\n',
        'utf8'
      );
      execFileSync('git', ['add', 'src/math.ts'], { cwd: dirOr(repo) });

      // 2. Unstaged deletion
      unlinkSync(path.join(repo, 'src', 'obsolete.ts'));

      // 3. Untracked destructive SQL migration (should trigger db-migration risk flag!)
      mkdirSync(path.join(repo, 'migrations'), { recursive: true });
      writeFileSync(
        path.join(repo, 'migrations', '002_drop_users.sql'),
        'DROP TABLE legacy_users;',
        'utf8'
      );

      // 4. Untracked binary file (with NUL byte)
      writeFileSync(
        path.join(repo, 'src', 'logo.bin'),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02])
      );

      // 5. Huge untracked .sdlc/runs artifact that MUST be excluded before reading
      mkdirSync(path.join(repo, '.sdlc', 'runs', 'run-1'), { recursive: true });
      writeFileSync(
        path.join(repo, '.sdlc', 'runs', 'run-1', 'big-artifact.json'),
        'x'.repeat(50_000),
        'utf8'
      );

      const statusBefore = execFileSync(
        'git',
        ['status', '--porcelain', '--untracked-files=all'],
        { cwd: repo, encoding: 'utf8' }
      );

      const res = await runVerificationPipeline({
        diffSource: {
          kind: 'working-tree',
          cwd: repo,
          excludePaths: ['.sdlc/**'],
        },
        generateFeedback: true,
      });

      assert.equal(res.payload.blastRadius.filesChanged, 4);
      assert.ok(
        res.payload.riskFlags.some((f) => f.category === 'db-migration'),
        'Untracked SQL migration must be analyzed by risk engine'
      );
      assert.ok(
        !res.payload.riskFlags.some((f) => f.filePath.startsWith('.sdlc/')),
        '.sdlc/** artifacts must be excluded'
      );
      assert.ok(
        res.payload.overallRisk === 'high' ||
          res.payload.overallRisk === 'critical'
      );

      // Verify git index/status was never mutated
      const statusAfter = execFileSync(
        'git',
        ['status', '--porcelain', '--untracked-files=all'],
        { cwd: repo, encoding: 'utf8' }
      );
      assert.equal(statusAfter, statusBefore);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('enforces maxDiffBytes across untracked files while ignoring excluded .sdlc/** files', async () => {
    const repo = createTempRepo();
    try {
      mkdirSync(path.join(repo, '.sdlc', 'runs'), { recursive: true });
      writeFileSync(
        path.join(repo, '.sdlc', 'runs', 'huge.json'),
        'a'.repeat(10_000),
        'utf8'
      );
      writeFileSync(path.join(repo, 'src', 'small.ts'), 'export const X = 1;\n');

      // With maxDiffBytes = 2048, excluded 10KB .sdlc file must NOT cause overflow
      const okRes = await runVerificationPipeline({
        diffSource: {
          kind: 'working-tree',
          cwd: repo,
          excludePaths: ['.sdlc/**'],
        },
        policyConfig: { limits: { maxDiffBytes: 2048 } },
      });
      assert.equal(okRes.payload.blastRadius.filesChanged, 1);

      // Adding a 4KB untracked source file must trigger DiffSourceError
      writeFileSync(
        path.join(repo, 'src', 'too-large.ts'),
        `export const BIG = "${'z'.repeat(4000)}";\n`,
        'utf8'
      );
      await assert.rejects(
        () =>
          runVerificationPipeline({
            diffSource: {
              kind: 'working-tree',
              cwd: repo,
              excludePaths: ['.sdlc/**'],
            },
            policyConfig: { limits: { maxDiffBytes: 2048 } },
          }),
        (err: unknown) => err instanceof DiffSourceError
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('exposes --working-tree via verify-cli and rejects invalid flag combinations', async () => {
    const repo = createTempRepo();
    try {
      writeFileSync(
        path.join(repo, 'src', 'new-helper.test.ts'),
        'const helper = (): number => 42;\n',
        'utf8'
      );

      let stdout = '';
      let stderr = '';
      const code = await runCli(['--working-tree', '--cwd', repo], {
        stdin: process.stdin,
        writeStdout: (t) => {
          stdout += t;
        },
        writeStderr: (t) => {
          stderr += t;
        },
        env: { PATH: process.env['PATH'] },
        cwd: repo,
      });

      assert.equal(code, 0, stderr);
      const parsed = JSON.parse(stdout) as {
        overallRisk: string;
        blastRadius: { filesChanged: number };
      };
      assert.equal(parsed.overallRisk, 'low');
      assert.equal(parsed.blastRadius.filesChanged, 1);

      // --working-tree + --head must return exit code 2
      let badErr = '';
      const badCode = await runCli(
        ['--working-tree', '--head', 'HEAD', '--cwd', repo],
        {
          stdin: process.stdin,
          writeStdout: () => undefined,
          writeStderr: (t) => {
            badErr += t;
          },
          env: { PATH: process.env['PATH'] },
          cwd: repo,
        }
      );
      assert.equal(badCode, 2);
      assert.match(badErr, /--working-tree and --head cannot be combined/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

function dirOr(d: string): string {
  return d;
}
