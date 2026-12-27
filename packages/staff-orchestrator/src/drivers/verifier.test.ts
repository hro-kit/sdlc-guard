import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExecutionReport, ProductSpec } from '@hro-kit/schemas';
import { extractEnvelopeTokenUsage } from '../runtime/types.js';
import {
  captureWorkspaceSnapshot,
  detectOverlappingWorkSlices,
  evaluateMutationGuard,
  SbxSandboxProvider,
  validateSafeWorkingSubdir,
  type SandboxExecOptions,
  type SandboxProvider,
} from '../sandbox/index.js';
import { VerifyCliVerifier } from './verifier.js';

function createGitFixture(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sdlc-ws5-test-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  mkdirSync(path.join(dir, 'docs'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const VERSION = 1;\n', 'utf8');
  writeFileSync(path.join(dir, 'docs', 'guide.md'), '# Guide\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

describe('SHA-256 Content-Hash Workspace Mutation Guard & workingSubdir Confinement', () => {
  it('catches read-only tampering on an ALREADY-dirty file and enforces path-scoped allowedWriteGlobs', async () => {
    const repo = createGitFixture();
    try {
      // Pre-dirty src/app.ts before read-only agent runs
      writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const VERSION = 2;\n', 'utf8');

      const beforeReadOnly = await captureWorkspaceSnapshot(repo);
      // Rogue read-only agent modifies already-dirty src/app.ts!
      writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const VERSION = 999;\n', 'utf8');
      const afterReadOnly = await captureWorkspaceSnapshot(repo);

      const roCheck = evaluateMutationGuard({
        before: beforeReadOnly,
        after: afterReadOnly,
        canMutateWorkspace: false,
      });
      assert.equal(roCheck.ok, false);
      assert.deepEqual(roCheck.violatedPaths, ['src/app.ts']);

      // Path-scoped mutating slice allowed only "docs/**"
      const beforeScoped = afterReadOnly;
      writeFileSync(path.join(repo, 'docs', 'guide.md'), '# Updated Guide\n', 'utf8');
      const afterValidScoped = await captureWorkspaceSnapshot(repo);

      const validCheck = evaluateMutationGuard({
        before: beforeScoped,
        after: afterValidScoped,
        canMutateWorkspace: true,
        sliceAllowedWriteGlobs: ['docs/**'],
      });
      assert.equal(validCheck.ok, true);
      assert.deepEqual(validCheck.changedPaths, ['docs/guide.md']);

      // Now touch src/extra.ts outside "docs/**"
      writeFileSync(path.join(repo, 'src', 'extra.ts'), 'export const BAD = true;\n', 'utf8');
      const afterInvalidScoped = await captureWorkspaceSnapshot(repo);
      const invalidCheck = evaluateMutationGuard({
        before: afterValidScoped,
        after: afterInvalidScoped,
        canMutateWorkspace: true,
        sliceAllowedWriteGlobs: ['docs/**'],
      });
      assert.equal(invalidCheck.ok, false);
      assert.deepEqual(invalidCheck.violatedPaths, ['src/extra.ts']);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('detects overlapping workSlices globs and confines workingSubdir strictly', () => {
    const disjoint = detectOverlappingWorkSlices([
      {
        id: 's1',
        title: 'Schemas',
        description: 'Schemas',
        allowedWriteGlobs: ['packages/schemas/src/**'],
        targetPaths: [],
        acceptanceCriteriaIds: [],
        dependsOn: [],
        verificationCommands: [],
        riskLevel: 'low',
      },
      {
        id: 's2',
        title: 'CLI',
        description: 'CLI',
        allowedWriteGlobs: ['packages/cli/src/**'],
        targetPaths: [],
        acceptanceCriteriaIds: [],
        dependsOn: [],
        verificationCommands: [],
        riskLevel: 'low',
      },
    ]);
    assert.equal(disjoint.length, 0);

    const overlapping = detectOverlappingWorkSlices([
      {
        id: 's1',
        title: 'All src',
        description: 'All',
        allowedWriteGlobs: ['src/**'],
        targetPaths: [],
        acceptanceCriteriaIds: [],
        dependsOn: [],
        verificationCommands: [],
        riskLevel: 'low',
      },
      {
        id: 's2',
        title: 'Auth src',
        description: 'Auth',
        allowedWriteGlobs: ['src/auth/**'],
        targetPaths: [],
        acceptanceCriteriaIds: [],
        dependsOn: [],
        verificationCommands: [],
        riskLevel: 'low',
      },
    ]);
    assert.equal(overlapping.length, 1);

    assert.equal(
      validateSafeWorkingSubdir('/workspace', '.sdlc/tmp/eval-workspaces/e1/s1'),
      '.sdlc/tmp/eval-workspaces/e1/s1'
    );
    assert.throws(
      () => validateSafeWorkingSubdir('/workspace', '../escape'),
      /Security error/
    );
    assert.throws(
      () => validateSafeWorkingSubdir('/workspace', '/etc/passwd'),
      /Security error/
    );
    assert.ok(SbxSandboxProvider);
  });

  it('extracts tokenUsage from agy and api-gateway JSON envelopes', () => {
    const usage = extractEnvelopeTokenUsage(
      JSON.stringify({
        status: 'SUCCESS',
        structured_output: { ok: true },
        usage: { input_tokens: 120, output_tokens: 80, total_tokens: 200 },
      })
    );
    assert.deepEqual(usage, {
      promptTokens: 120,
      completionTokens: 80,
      totalTokens: 200,
    });
  });
});

describe('VerifyCliVerifier & SpecIntentBridgeAnalyzer', () => {
  it('runs testCommands strictly via SandboxProvider.exec, inspects working-tree diffs, and bridges omitted ProductSpec ACs', async () => {
    const repo = createGitFixture();
    try {
      // Write an uncommitted destructive migration to working tree
      mkdirSync(path.join(repo, 'migrations'), { recursive: true });
      writeFileSync(
        path.join(repo, 'migrations', '001_drop.sql'),
        'DROP TABLE sessions;\n',
        'utf8'
      );

      const sandboxExecCalls: Array<{ cmd: string[]; opts: SandboxExecOptions }> = [];
      const mockSandbox: SandboxProvider = {
        name: 'mock-sbx',
        checkHealth: async () => ({ ok: true, provider: 'mock-sbx', message: 'ok' }),
        ensureSandbox: async () => undefined,
        runInteractiveAuth: async () => 0,
        destroy: async () => undefined,
        exec: async (command, options) => {
          sandboxExecCalls.push({ cmd: command, opts: options });
          return {
            exitCode: 0,
            stdout: 'Tests passed inside sandbox',
            stderr: '',
            durationMs: 15,
          };
        },
      };

      const productSpec: ProductSpec = {
        title: 'Session cleanup',
        problemStatement: 'Cleanup',
        targetUsers: ['Devs'],
        goals: ['Clean'],
        nonGoals: [],
        acceptanceCriteria: [
          { id: 'AC-1', requirement: 'Drop legacy sessions', verificationMethod: 'unit-test', priority: 'must' },
          { id: 'AC-2', requirement: 'Document rollback', verificationMethod: 'manual-review', priority: 'must' },
        ],
        constraints: [],
        handoffNotesForArchitect: 'Go',
        questions: [],
      };

      // ExecutionReport omits AC-2!
      const execReport: ExecutionReport = {
        summary: 'Added SQL',
        completedTaskIds: ['t1'],
        blockedTaskIds: [],
        changedFiles: ['migrations/001_drop.sql'],
        intentChecklist: [
          { criterionId: 'AC-1', requirement: 'Drop legacy sessions', status: 'met', evidence: '001_drop.sql' },
        ],
        verificationRuns: [],
        overallRisk: 'high',
        riskFlags: [],
        followUpNotes: '',
        questions: [],
      };

      const verifier = new VerifyCliVerifier();
      const res = await verifier.verify({
        runId: 'run-v-1',
        workflowId: 'pm-arch-exec',
        nodeId: 'verify',
        workspaceRoot: repo,
        sandbox: mockSandbox,
        failOn: 'high',
        testCommands: ['pnpm test'],
        testTimeoutSeconds: 60,
        requireAllIntentCriteriaMet: true,
        productSpec,
        executionReports: [execReport],
      });

      assert.equal(sandboxExecCalls.length, 1);
      assert.deepEqual(sandboxExecCalls[0]?.cmd, ['sh', '-lc', 'pnpm test']);
      assert.equal(res.payload.ciTestStatus, 'passed');
      assert.equal(res.payload.overallRisk, 'critical');
      assert.equal(res.unmetCriteriaCount, 1);
      assert.equal(res.gatePassed, false);
      assert.equal(res.feedback.status, 'fail');
      assert.ok(
        res.payload.intentChecklist.some(
          (i) => i.criterionId === 'AC-2' && i.status === 'missing'
        )
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
