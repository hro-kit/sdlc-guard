import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalFixtureSandbox } from './scripted-driver.js';
import {
  executePosixShellOnWindows,
  extractPosixShellCommand,
  parsePosixCommandList,
  translatePosixForCmdFallback,
} from './windows-shell.js';

function createSandbox(): LocalFixtureSandbox {
  return new LocalFixtureSandbox({
    allowSimulatedTrustedFixturesOnly: true,
  });
}

describe('LocalFixtureSandbox.exec POSIX Shell Portability', () => {
  it('executes passing node --test and node -e commands via sh -lc and sh -c', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sdlc-lfs-pass-'));
    try {
      mkdirSync(path.join(tmpDir, 'test'), { recursive: true });
      writeFileSync(
        path.join(tmpDir, 'test', 'sample.test.mjs'),
        'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("adds", () => { assert.equal(1 + 2, 3); });\n',
        'utf8'
      );

      const sandbox = createSandbox();

      const testRes = await sandbox.exec(
        ['sh', '-lc', 'node --test test/sample.test.mjs'],
        {
          workspaceRoot: tmpDir,
          readOnlyWorkspace: false,
          timeoutSeconds: 30,
        }
      );
      assert.equal(testRes.exitCode, 0, testRes.stderr);

      const evalRes = await sandbox.exec(
        ['sh', '-c', "node -e 'console.log(\"hello-from-sh-c\")'"],
        {
          workspaceRoot: tmpDir,
          readOnlyWorkspace: false,
          timeoutSeconds: 30,
        }
      );
      assert.equal(evalRes.exitCode, 0, evalRes.stderr);
      assert.equal(evalRes.stdout.trim(), 'hello-from-sh-c');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves non-zero exit codes and captures stderr', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sdlc-lfs-fail-'));
    try {
      const sandbox = createSandbox();
      const res = await sandbox.exec(
        ['sh', '-lc', "node -e 'console.error(\"boom-stderr\"); process.exit(7)'"],
        {
          workspaceRoot: tmpDir,
          readOnlyWorkspace: false,
          timeoutSeconds: 30,
        }
      );
      assert.equal(res.exitCode, 7);
      assert.match(res.stderr, /boom-stderr/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles single-quoted and double-quoted node -e arguments with spaces and shell metacharacters', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sdlc-lfs-quotes-'));
    try {
      const sandbox = createSandbox();

      const singleQuoted = await sandbox.exec(
        [
          'sh',
          '-lc',
          `node -e 'const msg = "a; b && c | d $LITERAL"; console.log(msg);'`,
        ],
        {
          workspaceRoot: tmpDir,
          readOnlyWorkspace: false,
          timeoutSeconds: 30,
        }
      );
      assert.equal(singleQuoted.exitCode, 0, singleQuoted.stderr);
      assert.equal(singleQuoted.stdout.trim(), 'a; b && c | d $LITERAL');

      const doubleQuoted = await sandbox.exec(
        [
          'sh',
          '-lc',
          `node -e "console.log('single inside double', \\"escaped\\")"`,
        ],
        {
          workspaceRoot: tmpDir,
          readOnlyWorkspace: false,
          timeoutSeconds: 30,
        }
      );
      assert.equal(doubleQuoted.exitCode, 0, doubleQuoted.stderr);
      assert.equal(
        doubleQuoted.stdout.trim(),
        'single inside double escaped'
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports chained &&, ||, ; commands and pipelines (|)', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sdlc-lfs-chains-'));
    try {
      const sandbox = createSandbox();

      const andPass = await sandbox.exec(
        [
          'sh',
          '-lc',
          `node -e 'console.log("step1")' && node -e 'console.log("step2")'`,
        ],
        {
          workspaceRoot: tmpDir,
          readOnlyWorkspace: false,
          timeoutSeconds: 30,
        }
      );
      assert.equal(andPass.exitCode, 0, andPass.stderr);
      assert.deepEqual(
        andPass.stdout.trim().split(/\r?\n/),
        ['step1', 'step2']
      );

      const andShortCircuit = await sandbox.exec(
        [
          'sh',
          '-lc',
          `node -e 'console.log("first"); process.exit(3)' && node -e 'console.log("should-not-run")'`,
        ],
        {
          workspaceRoot: tmpDir,
          readOnlyWorkspace: false,
          timeoutSeconds: 30,
        }
      );
      assert.equal(andShortCircuit.exitCode, 3);
      assert.equal(andShortCircuit.stdout.trim(), 'first');
      assert.doesNotMatch(andShortCircuit.stdout, /should-not-run/);

      const semiAndOr = await sandbox.exec(
        [
          'sh',
          '-lc',
          `node -e 'process.exit(1)' || node -e 'console.log("recovered")'; node -e 'console.log("after-semi")'`,
        ],
        {
          workspaceRoot: tmpDir,
          readOnlyWorkspace: false,
          timeoutSeconds: 30,
        }
      );
      assert.equal(semiAndOr.exitCode, 0, semiAndOr.stderr);
      assert.deepEqual(
        semiAndOr.stdout.trim().split(/\r?\n/),
        ['recovered', 'after-semi']
      );

      const piped = await sandbox.exec(
        [
          'sh',
          '-lc',
          `node -e 'console.log("hello pipe")' | node -e 'const fs = require("node:fs"); console.log(fs.readFileSync(0, "utf8").trim().toUpperCase())'`,
        ],
        {
          workspaceRoot: tmpDir,
          readOnlyWorkspace: false,
          timeoutSeconds: 30,
        }
      );
      assert.equal(piped.exitCode, 0, piped.stderr);
      assert.equal(piped.stdout.trim(), 'HELLO PIPE');

      const redirected = await sandbox.exec(
        [
          'sh',
          '-lc',
          `node -e 'console.error("stderr-redirected")' 2>&1`,
        ],
        {
          workspaceRoot: tmpDir,
          readOnlyWorkspace: false,
          timeoutSeconds: 30,
        }
      );
      assert.equal(redirected.exitCode, 0, redirected.stderr);
      assert.match(redirected.stdout, /stderr-redirected/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces cwd confinement via workingSubdir and blocks path traversal', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sdlc-lfs-cwd-'));
    try {
      const nested = path.join(tmpDir, 'nested', 'pkg');
      mkdirSync(nested, { recursive: true });

      const sandbox = createSandbox();

      const res = await sandbox.exec(
        ['sh', '-lc', "node -e 'console.log(process.cwd())'"],
        {
          workspaceRoot: tmpDir,
          workingSubdir: 'nested/pkg',
          readOnlyWorkspace: false,
          timeoutSeconds: 30,
        }
      );
      assert.equal(res.exitCode, 0, res.stderr);
      assert.equal(realpathSync(res.stdout.trim()), realpathSync(nested));

      await assert.rejects(
        () =>
          sandbox.exec(['sh', '-lc', 'node -e "console.log(1)"'], {
            workspaceRoot: tmpDir,
            workingSubdir: '../escape',
            readOnlyWorkspace: false,
            timeoutSeconds: 30,
          }),
        /Security error/
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces command timeout and returns exit code 124 promptly', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sdlc-lfs-timeout-'));
    try {
      const sandbox = createSandbox();
      const startedAt = Date.now();
      const res = await sandbox.exec(
        ['sh', '-lc', "node -e 'setTimeout(() => {}, 15000)'"],
        {
          workspaceRoot: tmpDir,
          readOnlyWorkspace: false,
          timeoutSeconds: 0.4,
        }
      );
      const elapsedMs = Date.now() - startedAt;
      assert.equal(res.exitCode, 124);
      assert.match(res.stderr, /timed out/i);
      assert.ok(
        elapsedMs < 5000,
        `Expected timeout to settle promptly (<5000ms), took ${elapsedMs}ms`
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('continues refusing live LLM agent binaries both directly and inside sh -lc', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sdlc-lfs-sec-'));
    try {
      const sandbox = createSandbox();
      await assert.rejects(
        () =>
          sandbox.exec(['agy', '--version'], {
            workspaceRoot: tmpDir,
            readOnlyWorkspace: true,
          }),
        /Security violation/
      );
      await assert.rejects(
        () =>
          sandbox.exec(['sh', '-lc', 'agy --version'], {
            workspaceRoot: tmpDir,
            readOnlyWorkspace: true,
          }),
        /Security violation/
      );
      await assert.rejects(
        () =>
          sandbox.exec(['sh', '-lc', 'node sandbox-api-worker.js'], {
            workspaceRoot: tmpDir,
            readOnlyWorkspace: true,
          }),
        /Security violation/
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Windows POSIX Shell Parser & Confinement Helpers', () => {
  it('extracts script from sh/bash -c, -lc, and -l -c invocations only', () => {
    assert.equal(extractPosixShellCommand(['sh', '-lc', 'echo hi']), 'echo hi');
    assert.equal(extractPosixShellCommand(['sh', '-c', 'echo hi']), 'echo hi');
    assert.equal(
      extractPosixShellCommand(['/bin/sh', '-l', '-c', 'node --test']),
      'node --test'
    );
    assert.equal(extractPosixShellCommand(['node', '--test']), undefined);
    assert.equal(extractPosixShellCommand(['sh', 'script.sh']), undefined);
  });

  it('parses quoting, env assignments, lists, pipelines, syntax errors, and fallback triggers', () => {
    const parsed = parsePosixCommandList(
      `FOO=bar node -e 'console.log("a; b")' && echo "done"`
    );
    assert.equal(parsed.kind, 'parsed');
    assert.equal(parsed.entries.length, 2);
    assert.equal(parsed.entries[0]?.pipeline.commands[0]?.envAssignments[0]?.name, 'FOO');
    assert.equal(parsed.entries[1]?.precededBy, '&&');

    const syntaxErr = parsePosixCommandList(`node -e 'unterminated`);
    assert.equal(syntaxErr.kind, 'syntax-error');

    const redirectFallback = parsePosixCommandList(`node -e 'console.error("x")' 2>&1`);
    assert.equal(redirectFallback.kind, 'fallback');
    assert.equal(
      translatePosixForCmdFallback(`node -e 'console.error("x")' 2>&1; echo ok`),
      `node -e "console.error(\\"x\\")" 2>&1& echo ok`
    );
  });

  it('executes inline env vars and confines cd strictly inside confineRoot in executePosixShellOnWindows', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sdlc-winshell-'));
    try {
      const subDir = path.join(tmpDir, 'sub');
      mkdirSync(subDir, { recursive: true });

      const envRes = await executePosixShellOnWindows(
        `GREETING="hello world" node -e 'console.log(process.env.GREETING)'`,
        { cwd: tmpDir, confineRoot: tmpDir, env: { ...process.env } }
      );
      assert.equal(envRes.exitCode, 0, envRes.stderr);
      assert.equal(envRes.stdout.trim(), 'hello world');

      const insideCd = await executePosixShellOnWindows(
        `cd sub && node -e 'console.log(process.cwd())'`,
        { cwd: tmpDir, confineRoot: tmpDir, env: { ...process.env } }
      );
      assert.equal(insideCd.exitCode, 0, insideCd.stderr);
      assert.equal(realpathSync(insideCd.stdout.trim()), realpathSync(subDir));

      const escapeCd = await executePosixShellOnWindows(
        `cd .. && echo escaped`,
        { cwd: subDir, confineRoot: subDir, env: { ...process.env } }
      );
      assert.equal(escapeCd.exitCode, 1);
      assert.match(escapeCd.stderr, /Security error/);
      assert.doesNotMatch(escapeCd.stdout, /escaped/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
