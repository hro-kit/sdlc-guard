import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import {
  assertSafeGitRef,
  readStreamWithLimit,
  resolveDiffSource,
} from '../git/diff-source.js';
import {
  computeBlastRadius,
  deriveModuleName,
  filterIgnoredDiff,
} from '../engine/blast-radius.js';
import { CliUsageError, DiffSourceError } from '../types.js';

describe('Unified Diff Parser', () => {
  it('returns empty structure on empty or whitespace-only diffs', () => {
    assert.deepEqual(parseUnifiedDiff(''), {
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
    });
    assert.deepEqual(parseUnifiedDiff('   \r\n  '), {
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
    });
  });

  it('parses added, modified, deleted, renamed, C-quoted spaces, CRLF, and binary files', () => {
    const rawDiff = [
      'diff --git a/README.md b/README.md',
      'index 1111111..2222222 100644',
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -1,3 +1,4 @@',
      ' # Title',
      '-Old subtitle',
      '+New subtitle',
      '+Extra line',
      ' Footer',
      '\\ No newline at end of file',
      'diff --git "a/packages/cli/src/my file.ts" "b/packages/cli/src/my file.ts"',
      'new file mode 100644',
      'index 0000000..3333333',
      '--- /dev/null',
      '+++ "b/packages/cli/src/my file.ts"',
      '@@ -0,0 +1,2 @@',
      '+export const x = 1;',
      '+export const y = 2;',
      'diff --git a/apps/legacy/old.ts b/apps/legacy/old.ts',
      'deleted file mode 100644',
      'index 4444444..0000000',
      '--- a/apps/legacy/old.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-const dead = true;',
      '-export default dead;',
      'diff --git a/packages/old-pkg/src/a.ts b/packages/new-pkg/src/a.ts',
      'similarity index 88%',
      'rename from packages/old-pkg/src/a.ts',
      'rename to packages/new-pkg/src/a.ts',
      'index 5555555..6666666 100644',
      '--- a/packages/old-pkg/src/a.ts',
      '+++ b/packages/new-pkg/src/a.ts',
      '@@ -10,2 +10,2 @@ function demo()',
      ' const keep = 1;',
      '-const oldVal = 2;',
      '+const newVal = 3;',
      'diff --git a/assets/logo.png b/assets/logo.png',
      'new file mode 100644',
      'Binary files /dev/null and b/assets/logo.png differ',
    ].join('\r\n');

    const parsed = parseUnifiedDiff(rawDiff);
    assert.equal(parsed.files.length, 5);
    assert.equal(parsed.totalAdditions, 5);
    assert.equal(parsed.totalDeletions, 4);

    const modFile = parsed.files[0];
    assert.ok(modFile);
    assert.equal(modFile.filePath, 'README.md');
    assert.equal(modFile.status, 'modified');
    assert.equal(modFile.additions, 2);
    assert.equal(modFile.deletions, 1);
    const hunk0 = modFile.hunks[0];
    assert.ok(hunk0);
    assert.equal(hunk0.lines.length, 5);
    assert.equal(hunk0.lines[0]?.oldLineNumber, 1);
    assert.equal(hunk0.lines[1]?.type, 'del');
    assert.equal(hunk0.lines[1]?.oldLineNumber, 2);
    assert.equal(hunk0.lines[2]?.type, 'add');
    assert.equal(hunk0.lines[2]?.newLineNumber, 2);
    assert.equal(hunk0.lines[3]?.newLineNumber, 3);
    assert.equal(hunk0.lines[4]?.oldLineNumber, 3);
    assert.equal(hunk0.lines[4]?.newLineNumber, 4);

    const addedFile = parsed.files[1];
    assert.ok(addedFile);
    assert.equal(addedFile.filePath, 'packages/cli/src/my file.ts');
    assert.equal(addedFile.status, 'added');
    assert.equal(addedFile.additions, 2);

    const deletedFile = parsed.files[2];
    assert.ok(deletedFile);
    assert.equal(deletedFile.filePath, 'apps/legacy/old.ts');
    assert.equal(deletedFile.status, 'deleted');
    assert.equal(deletedFile.deletions, 2);

    const renamedFile = parsed.files[3];
    assert.ok(renamedFile);
    assert.equal(renamedFile.status, 'renamed');
    assert.equal(renamedFile.previousFilePath, 'packages/old-pkg/src/a.ts');
    assert.equal(renamedFile.filePath, 'packages/new-pkg/src/a.ts');

    const binaryFile = parsed.files[4];
    assert.ok(binaryFile);
    assert.equal(binaryFile.isBinary, true);
    assert.equal(binaryFile.additions, 0);
    assert.equal(binaryFile.deletions, 0);
    assert.equal(binaryFile.hunks.length, 0);

    const blast = computeBlastRadius(parsed);
    assert.equal(blast.filesChanged, 5);
    assert.equal(blast.additions, 5);
    assert.equal(blast.deletions, 4);
    assert.deepEqual(blast.touchedModules, [
      'apps/legacy',
      'assets',
      'packages/cli',
      'packages/new-pkg',
      'packages/old-pkg',
      'root',
    ]);

    const filtered = filterIgnoredDiff(parsed, ['assets/**', 'apps/**']);
    assert.equal(filtered.files.length, 3);
    assert.equal(filtered.totalDeletions, 2);
  });

  it('handles GIT binary patch blocks without skewing line counts', () => {
    const raw = [
      'diff --git a/bin/data.bin b/bin/data.bin',
      'index 1111111..2222222 100644',
      'GIT binary patch',
      'literal 4',
      'LcmZQzU<>g500031',
      '',
      'literal 0',
      'HcmV?d00001',
    ].join('\n');

    const parsed = parseUnifiedDiff(raw);
    assert.equal(parsed.files.length, 1);
    assert.equal(parsed.files[0]?.isBinary, true);
    assert.equal(parsed.totalAdditions, 0);
    assert.equal(parsed.totalDeletions, 0);
  });
});

describe('Blast Radius Module Boundaries', () => {
  it('derives monorepo, top-level, and root module names deterministically', () => {
    assert.equal(deriveModuleName('package.json'), 'root');
    assert.equal(deriveModuleName('packages/cli/src/index.ts'), 'packages/cli');
    assert.equal(deriveModuleName('packages/README.md'), 'packages');
    assert.equal(deriveModuleName('services/auth/handler.go'), 'services/auth');
    assert.equal(deriveModuleName('.github/workflows/ci.yml'), '.github');
    assert.equal(deriveModuleName('migrations/001_init.sql'), 'migrations');
  });
});

describe('Read-Only Diff Source & Injection Guards', () => {
  it('rejects leading-dash option injection and invalid refs with CliUsageError', () => {
    assert.throws(
      () => assertSafeGitRef('--output=/tmp/pwn', '--base'),
      (err: unknown) => err instanceof CliUsageError && err.exitCode === 2
    );
    assert.throws(
      () => assertSafeGitRef('-n', '--head'),
      (err: unknown) => err instanceof CliUsageError && err.exitCode === 2
    );
    assert.throws(
      () => assertSafeGitRef('main; rm -rf /', '--base'),
      (err: unknown) => err instanceof CliUsageError && err.exitCode === 2
    );
    assert.doesNotThrow(() => assertSafeGitRef('origin/main', '--base'));
    assert.doesNotThrow(() => assertSafeGitRef('HEAD~1', '--base'));
  });

  it('enforces maxDiffBytes across raw, diff-file, and stream sources', async () => {
    await assert.rejects(
      () => resolveDiffSource({ kind: 'raw', content: 'x'.repeat(200) }, 100),
      (err: unknown) => err instanceof DiffSourceError && err.exitCode === 3
    );

    const stream = Readable.from([Buffer.from('a'.repeat(60)), Buffer.from('b'.repeat(60))]);
    await assert.rejects(
      () => readStreamWithLimit(stream, 100),
      (err: unknown) => err instanceof DiffSourceError && err.exitCode === 3
    );
  });

  it('extracts unified diffs from a temporary git repo without mutating git state', async () => {
    const tmpRepo = mkdtempSync(path.join(os.tmpdir(), 'verify-git-diff-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo });
      execFileSync('git', ['config', 'user.email', 'dev@example.com'], {
        cwd: tmpRepo,
      });
      execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: tmpRepo });

      writeFileSync(path.join(tmpRepo, 'hello.ts'), 'export const a = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: tmpRepo });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo });

      execFileSync('git', ['checkout', '-b', 'feat/test'], {
        cwd: tmpRepo,
        stdio: 'ignore',
      });
      writeFileSync(
        path.join(tmpRepo, 'hello.ts'),
        'export const a = 2;\nexport const b = 3;\n'
      );
      execFileSync('git', ['add', '.'], { cwd: tmpRepo });
      execFileSync('git', ['commit', '-m', 'feat update'], { cwd: tmpRepo });

      const statusBefore = execFileSync('git', ['status', '--porcelain'], {
        cwd: tmpRepo,
        encoding: 'utf8',
      });

      const rawDiff = await resolveDiffSource(
        { kind: 'git-range', cwd: tmpRepo },
        1_000_000
      );
      const parsed = parseUnifiedDiff(rawDiff);
      assert.equal(parsed.files.length, 1);
      assert.equal(parsed.files[0]?.filePath, 'hello.ts');
      assert.equal(parsed.totalAdditions, 2);
      assert.equal(parsed.totalDeletions, 1);

      const statusAfter = execFileSync('git', ['status', '--porcelain'], {
        cwd: tmpRepo,
        encoding: 'utf8',
      });
      assert.equal(statusAfter, statusBefore);
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
