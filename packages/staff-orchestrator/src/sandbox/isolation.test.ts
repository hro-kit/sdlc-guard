import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  ArchitectureSpec,
  ExecutionReport,
  FactorySandboxConfig,
  WorkSlice,
} from '@hro-kit/schemas';
import { runStaffCli } from '../cli.js';
import {
  AutoPolicyGate,
  createSoftwareFactory,
  InMemoryTelemetrySink,
  partitionWorkSlicesIntoWaves,
  VerifyCliVerifier,
  WorkflowBuilder,
  type AgentDriver,
  type AgentInvokeRequest,
  type AgentInvokeResult,
  type SandboxProvider,
} from '../index.js';
import { DockerContainerProvider } from './docker-provider.js';
import { createSandboxProvider } from './index.js';
import {
  canonicalizeWorkspacePath,
  computeWorkspaceHash,
  doesMountMatchWorkspace,
  extractMountedWorkspacesFromSbxInspect,
  resolveDockerAuthVolumeName,
  resolveEffectiveSandboxName,
} from './naming.js';
import { SbxSandboxProvider } from './sbx-provider.js';
import {
  SandboxDestructiveTeardownError,
  SandboxMountMismatchError,
  type SandboxCommandRunner,
  type SandboxExecResult,
} from './types.js';
import { captureWorkspaceSnapshot } from './workspace-guard.js';
import {
  applyWorktreeChangesBatch,
  createEphemeralWorktree,
  WorktreeMergeConflictError,
} from './worktree-manager.js';

interface RecordedCall {
  kind: 'capture' | 'interactive';
  binary: string;
  args: string[];
  cwd?: string;
}

function createMockRunner(
  handler: (binary: string, args: string[]) => SandboxExecResult | Promise<SandboxExecResult>
): { runner: SandboxCommandRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runner: SandboxCommandRunner = {
    capture: async (binary, args, options) => {
      calls.push({ kind: 'capture', binary, args, cwd: options?.cwd });
      return handler(binary, args);
    },
    interactive: async (binary, args, cwd) => {
      calls.push({ kind: 'interactive', binary, args, cwd });
      return 0;
    },
  };
  return { runner, calls };
}

function makeSandboxConfig(
  overrides: Partial<FactorySandboxConfig> = {}
): FactorySandboxConfig {
  return {
    provider: 'sbx',
    sandboxName: 'sdlc-staff-workspace',
    sandboxNameStrategy: 'per-workspace',
    sbxKit: 'docker.io/sbx/antigravity-kit:latest',
    networkPolicy: 'balanced',
    dockerImage: 'sdlc-staff-agent:local',
    strictReadOnlyGuard: true,
    ...overrides,
  };
}

function createTempGitRepo(prefix = 'sdlc-iso-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'iso@sdlc.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'SDLC Isolation'], { cwd: dir });
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, '.gitignore'), '.sdlc/runs/\n.sdlc/tmp/\n', 'utf8');
  writeFileSync(path.join(dir, 'README.md'), '# Isolation Test\n', 'utf8');
  writeFileSync(path.join(dir, 'src', 'base.ts'), 'export const BASE = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

const SILENT_LOGGER = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

describe('Per-Workspace Sandbox Naming & Mount Verification', () => {
  it('computes deterministic workspace-scoped sandbox names and respects static strategy', () => {
    const wt1 = resolveEffectiveSandboxName(
      { sandboxName: 'sdlc-staff-workspace', sandboxNameStrategy: 'per-workspace' },
      'C:\\Users\\dev\\repo-wt-1',
      'win32'
    );
    const wt1Normalized = resolveEffectiveSandboxName(
      { sandboxName: 'sdlc-staff-workspace', sandboxNameStrategy: 'per-workspace' },
      'c:/users/dev/repo-wt-1/',
      'win32'
    );
    const wt2 = resolveEffectiveSandboxName(
      { sandboxName: 'sdlc-staff-workspace', sandboxNameStrategy: 'per-workspace' },
      'C:\\Users\\dev\\repo-wt-2',
      'win32'
    );

    assert.equal(wt1, wt1Normalized);
    assert.notEqual(wt1, wt2);
    assert.match(wt1, /^sdlc-staff-workspace-[0-9a-f]{8}$/);
    assert.match(wt2, /^sdlc-staff-workspace-[0-9a-f]{8}$/);

    // Already-suffixed sandboxName is not double-suffixed
    assert.equal(
      resolveEffectiveSandboxName(
        { sandboxName: wt1, sandboxNameStrategy: 'per-workspace' },
        'C:\\Users\\dev\\repo-wt-1',
        'win32'
      ),
      wt1
    );

    // Static strategy keeps exact configured name
    assert.equal(
      resolveEffectiveSandboxName(
        { sandboxName: 'sdlc-staff-workspace', sandboxNameStrategy: 'static' },
        'C:\\Users\\dev\\repo-wt-1',
        'win32'
      ),
      'sdlc-staff-workspace'
    );

    // Docker shared auth volume defaults to `${baseName}-home` and honors override
    assert.equal(
      resolveDockerAuthVolumeName({ sandboxName: 'sdlc-staff-workspace' }),
      'sdlc-staff-workspace-home'
    );
    assert.equal(
      resolveDockerAuthVolumeName({
        sandboxName: 'sdlc-staff-workspace',
        sharedAuthVolumeName: 'team-shared-auth',
      }),
      'team-shared-auth'
    );
  });

  it('extracts mounted workspace paths from JSON and text sbx inspect output and handles WSL/Windows paths', () => {
    const jsonSingle = JSON.stringify({
      name: 'sdlc-staff-workspace',
      workspace: 'C:\\Users\\dev\\repo-wt-1',
    });
    assert.deepEqual(extractMountedWorkspacesFromSbxInspect(jsonSingle), [
      'C:\\Users\\dev\\repo-wt-1',
    ]);

    const jsonBinds = JSON.stringify({
      HostConfig: {
        Binds: [
          'sdlc-staff-workspace-home:/home/agent',
          'C:\\Users\\dev\\repo-wt-1:/workspace:rw',
        ],
      },
      Mounts: [
        { Type: 'volume', Name: 'sdlc-staff-workspace-home', Destination: '/home/agent' },
        { Type: 'bind', Source: '/mnt/c/Users/dev/repo-wt-1', Destination: '/workspace' },
      ],
    });
    const extracted = extractMountedWorkspacesFromSbxInspect(jsonBinds);
    assert.ok(extracted.includes('C:\\Users\\dev\\repo-wt-1'));
    assert.ok(extracted.includes('/mnt/c/Users/dev/repo-wt-1'));
    assert.equal(
      extracted.some((p) => p.includes('sdlc-staff-workspace-home')),
      false
    );

    const textOutput = [
      'Name: sdlc-staff-workspace',
      'Status: running',
      'Workspace: /home/dev/repo-wt-1 -> /workspace',
    ].join('\n');
    assert.deepEqual(extractMountedWorkspacesFromSbxInspect(textOutput), [
      '/home/dev/repo-wt-1',
    ]);

    assert.equal(
      doesMountMatchWorkspace(['/mnt/c/Users/dev/repo-wt-1'], 'C:\\Users\\dev\\repo-wt-1', 'win32'),
      true
    );
    assert.equal(
      doesMountMatchWorkspace(['/c/Users/dev/repo-wt-1'], 'C:\\Users\\dev\\repo-wt-1', 'win32'),
      true
    );
    assert.equal(
      doesMountMatchWorkspace(['C:\\Users\\dev\\repo-wt-2'], 'C:\\Users\\dev\\repo-wt-1', 'win32'),
      false
    );
    assert.equal(
      canonicalizeWorkspacePath('/home/dev/repo-a/', 'linux'),
      '/home/dev/repo-a'
    );
  });

  it('SbxSandboxProvider uses workspace-scoped names and fails fast on mount mismatch in ensureSandbox, checkHealth, and runInteractiveAuth', async () => {
    const wtA = '/home/dev/project-wt-a';
    const wtB = '/home/dev/project-wt-b';

    // 1. Per-workspace naming avoids cross-worktree collisions
    const { runner: createRunner, calls: createCalls } = createMockRunner((_bin, args) => {
      if (args[0] === 'inspect') {
        return { exitCode: 1, stdout: '', stderr: 'not found', durationMs: 2 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2 };
    });

    const perWsProvider = new SbxSandboxProvider(
      makeSandboxConfig({ sandboxNameStrategy: 'per-workspace' }),
      { runner: createRunner, platform: 'linux' }
    );
    const nameA = perWsProvider.resolveSandboxName(wtA);
    const nameB = perWsProvider.resolveSandboxName(wtB);
    assert.notEqual(nameA, nameB);

    await perWsProvider.ensureSandbox(wtA);
    await perWsProvider.ensureSandbox(wtB);

    const createCmds = createCalls.filter((c) => c.args[0] === 'create');
    assert.equal(createCmds.length, 2);
    assert.equal(createCmds[0]!.args[2], nameA);
    assert.equal(createCmds[1]!.args[2], nameB);

    // 2. Existing sandbox matching workspaceRoot passes cleanly without re-creating
    const { runner: matchRunner, calls: matchCalls } = createMockRunner((_bin, args) => {
      if (args[0] === '--version') {
        return { exitCode: 0, stdout: 'sbx 0.9.0', stderr: '', durationMs: 1 };
      }
      if (args[0] === 'inspect') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ name: 'sdlc-staff-workspace', workspace: wtA }),
          stderr: '',
          durationMs: 2,
        };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2 };
    });
    const staticProviderOk = new SbxSandboxProvider(
      makeSandboxConfig({ sandboxNameStrategy: 'static' }),
      { runner: matchRunner, platform: 'linux' }
    );
    await staticProviderOk.ensureSandbox(wtA);
    assert.equal(
      matchCalls.some((c) => c.args[0] === 'create'),
      false
    );
    const healthOk = await staticProviderOk.checkHealth(wtA);
    assert.equal(healthOk.ok, true);

    // 3. Existing sandbox mounted to DIFFERENT worktree fails fast with SandboxMountMismatchError!
    const { runner: mismatchRunner } = createMockRunner((_bin, args) => {
      if (args[0] === '--version') {
        return { exitCode: 0, stdout: 'sbx 0.9.0', stderr: '', durationMs: 1 };
      }
      if (args[0] === 'inspect') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ name: 'sdlc-staff-workspace', workspace: wtA }),
          stderr: '',
          durationMs: 2,
        };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2 };
    });

    const staticProviderMismatch = new SbxSandboxProvider(
      makeSandboxConfig({ sandboxNameStrategy: 'static' }),
      { runner: mismatchRunner, platform: 'linux' }
    );

    await assert.rejects(
      () => staticProviderMismatch.ensureSandbox(wtB),
      (err: unknown) =>
        err instanceof SandboxMountMismatchError &&
        err.expectedWorkspace === wtB &&
        err.mountedWorkspaces.includes(wtA) &&
        /per-workspace/.test(err.message)
    );

    await assert.rejects(
      () => staticProviderMismatch.runInteractiveAuth(wtB),
      (err: unknown) => err instanceof SandboxMountMismatchError
    );

    const mismatchHealth = await staticProviderMismatch.checkHealth(wtB);
    assert.equal(mismatchHealth.ok, false);
    assert.equal(mismatchHealth.sandboxExists, true);
    assert.match(mismatchHealth.message, /mounted to a different workspace/i);
  });
});

describe('destroy-sandbox Safety Behavior (Sbx, Docker, and CLI)', () => {
  it('guards static sbx teardown without force and scopes per-workspace sbx removal strictly to target workspace', async () => {
    const wtA = '/home/dev/project-wt-a';
    const { runner, calls } = createMockRunner(() => ({
      exitCode: 0,
      stdout: '',
      stderr: '',
      durationMs: 1,
    }));

    // Static strategy requires explicit force: true
    const staticSbx = new SbxSandboxProvider(
      makeSandboxConfig({ sandboxNameStrategy: 'static' }),
      { runner, platform: 'linux' }
    );
    await assert.rejects(
      () => staticSbx.destroy({ workspaceRoot: wtA }),
      (err: unknown) => err instanceof SandboxDestructiveTeardownError
    );
    assert.equal(calls.length, 0);

    const forcedRes = await staticSbx.destroy({ workspaceRoot: wtA, force: true });
    assert.equal(forcedRes.removedSandboxName, 'sdlc-staff-workspace');
    assert.deepEqual(calls[0]!.args, ['rm', 'sdlc-staff-workspace']);

    // Per-workspace strategy refuses without workspaceRoot, and targets only `<name>-<hash>` when provided
    const perWsSbx = new SbxSandboxProvider(
      makeSandboxConfig({ sandboxNameStrategy: 'per-workspace' }),
      { runner, platform: 'linux' }
    );
    await assert.rejects(
      () => perWsSbx.destroy(),
      (err: unknown) => err instanceof SandboxDestructiveTeardownError
    );

    const expectedNameA = perWsSbx.resolveSandboxName(wtA);
    const perWsRes = await perWsSbx.destroy({ workspaceRoot: wtA, force: true });
    assert.equal(perWsRes.removedSandboxName, expectedNameA);
    assert.deepEqual(calls[1]!.args, ['rm', expectedNameA]);
  });

  it('DockerContainerProvider labels containers per workspace, preserves shared auth volume by default, and requires --include-auth --force to remove auth volume', async () => {
    const wtA = '/home/dev/project-wt-a';
    const { runner, calls } = createMockRunner((_bin, args) => {
      if (args[0] === 'ps') {
        return { exitCode: 0, stdout: 'ctr-111\nctr-222\n', stderr: '', durationMs: 2 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2 };
    });

    const docker = new DockerContainerProvider(
      makeSandboxConfig({
        provider: 'docker',
        sandboxName: 'sdlc-box',
        sandboxNameStrategy: 'per-workspace',
      }),
      { defaultWorkspaceRoot: wtA, runner, platform: 'linux' }
    );

    const effectiveA = docker.resolveSandboxName(wtA);
    const hashA = computeWorkspaceHash(wtA, 8, 'linux');

    // Exec attaches workspace-scoped labels + shared auth volume
    await docker.exec(['echo', 'hi'], {
      workspaceRoot: wtA,
      readOnlyWorkspace: true,
    });
    const runCall = calls.find((c) => c.args[0] === 'run');
    assert.ok(runCall);
    assert.ok(runCall.args.includes(`sdlc.sandbox.name=${effectiveA}`));
    assert.ok(runCall.args.includes(`sdlc.workspace.hash=${hashA}`));
    assert.ok(runCall.args.includes('sdlc-box-home:/home/agent'));

    calls.length = 0;

    // 1. Default destroy removes ONLY this workspace's containers and preserves shared auth volume
    const wsOnlyRes = await docker.destroy({ workspaceRoot: wtA, force: true });
    assert.equal(wsOnlyRes.removedSandboxName, effectiveA);
    assert.equal(wsOnlyRes.removedAuthVolume, undefined);
    assert.equal(wsOnlyRes.skippedAuthVolume, 'sdlc-box-home');
    assert.equal(
      calls.some((c) => c.args[0] === 'volume'),
      false,
      'must not remove shared Docker auth volume unless includeAuth is true'
    );
    assert.ok(
      calls.some((c) => c.args[0] === 'rm' && c.args.includes('ctr-111') && c.args.includes('ctr-222'))
    );

    calls.length = 0;

    // 2. includeAuth without force MUST fail fast without touching containers or volumes
    await assert.rejects(
      () => docker.destroy({ workspaceRoot: wtA, includeAuth: true }),
      (err: unknown) =>
        err instanceof SandboxDestructiveTeardownError &&
        /sdlc-box-home/.test(err.message)
    );
    assert.equal(calls.length, 0);

    // 3. includeAuth + force removes workspace containers AND shared auth volume
    const fullRes = await docker.destroy({
      workspaceRoot: wtA,
      includeAuth: true,
      force: true,
    });
    assert.equal(fullRes.removedSandboxName, effectiveA);
    assert.equal(fullRes.removedAuthVolume, 'sdlc-box-home');
    assert.ok(
      calls.some(
        (c) =>
          c.args[0] === 'volume' &&
          c.args[1] === 'rm' &&
          c.args.includes('sdlc-box-home')
      )
    );
  });

  it('CLI destroy-sandbox refuses destructive teardown without --force and displays workspace vs auth impact', async () => {
    const repo = createTempGitRepo('sdlc-cli-destroy-');
    try {
      mkdirSync(path.join(repo, '.sdlc'), { recursive: true });
      writeFileSync(
        path.join(repo, '.sdlc', 'config.yaml'),
        [
          'version: "2"',
          'projectName: destroy-cli-test',
          'sandbox:',
          '  provider: docker',
          '  sandboxName: demo-box',
          '  sandboxNameStrategy: per-workspace',
        ].join('\n'),
        'utf8'
      );

      const runCli = async (args: string[]) => {
        let out = '';
        let err = '';
        const code = await runStaffCli(args, {
          cwd: repo,
          isTTY: false,
          writeStdout: (t) => {
            out += t;
          },
          writeStderr: (t) => {
            err += t;
          },
        });
        return { code, out, err };
      };

      const noForce = await runCli(['destroy-sandbox']);
      assert.equal(noForce.code, 1);
      assert.match(noForce.err, /without explicit --force/i);
      assert.match(noForce.err, /demo-box-[0-9a-f]{8}/);
      assert.match(noForce.err, /demo-box-home.*PRESERVED/i);

      const includeAuthNoForce = await runCli(['destroy-sandbox', '--include-auth']);
      assert.equal(includeAuthNoForce.code, 1);
      assert.match(includeAuthNoForce.err, /demo-box-home.*WILL ALSO be removed/i);
      assert.match(includeAuthNoForce.err, /--include-auth --force/);

      const helpRes = await runCli(['--help']);
      assert.equal(helpRes.code, 0);
      assert.match(helpRes.out, /--include-auth/);
      assert.match(helpRes.out, /--force/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('Ephemeral Git Worktree Isolation & Parallel workSlices Lifecycle', () => {
  it('partitions workSlices into dependency-respecting, overlap-free parallel waves', () => {
    const slices: WorkSlice[] = [
      {
        id: 'slice-a',
        title: 'A',
        description: 'A',
        allowedWriteGlobs: ['src/a/**'],
        targetPaths: [],
        acceptanceCriteriaIds: [],
        dependsOn: [],
        verificationCommands: [],
        riskLevel: 'low',
      },
      {
        id: 'slice-b',
        title: 'B',
        description: 'B',
        allowedWriteGlobs: ['src/b/**'],
        targetPaths: [],
        acceptanceCriteriaIds: [],
        dependsOn: [],
        verificationCommands: [],
        riskLevel: 'low',
      },
      {
        id: 'slice-overlap-a',
        title: 'Overlap A',
        description: 'Overlaps src/a/**',
        allowedWriteGlobs: ['src/a/sub/**'],
        targetPaths: [],
        acceptanceCriteriaIds: [],
        dependsOn: [],
        verificationCommands: [],
        riskLevel: 'low',
      },
      {
        id: 'slice-after-ab',
        title: 'After A+B',
        description: 'Depends on A and B',
        allowedWriteGlobs: ['test/**'],
        targetPaths: [],
        acceptanceCriteriaIds: [],
        dependsOn: ['slice-a', 'slice-b'],
        verificationCommands: [],
        riskLevel: 'low',
      },
    ];

    const waves = partitionWorkSlicesIntoWaves(slices, 4);
    assert.deepEqual(
      waves.map((w) => w.map((s) => s.id)),
      [
        ['slice-a', 'slice-b'],
        ['slice-overlap-a', 'slice-after-ab'],
      ]
    );
  });

  it('creates ephemeral worktrees, applies added/modified/deleted changes deterministically, rejects conflicts/drift, and cleans up reliably', async () => {
    const repo = createTempGitRepo('sdlc-wt-unit-');
    const wtBase = mkdtempSync(path.join(os.tmpdir(), 'sdlc-wt-base-'));
    try {
      // Seed a pre-dirty file in primary workspace to prove baseline seeding into worktrees
      writeFileSync(path.join(repo, 'src', 'base.ts'), 'export const BASE = 42;\n', 'utf8');

      const wt1 = await createEphemeralWorktree({
        repoRoot: repo,
        label: 's1',
        baseDir: wtBase,
      });
      const wt2 = await createEphemeralWorktree({
        repoRoot: repo,
        label: 's2',
        baseDir: wtBase,
      });

      try {
        // Both worktrees inherited the pre-dirty baseline
        assert.equal(
          readFileSync(path.join(wt1.worktreePath, 'src', 'base.ts'), 'utf8'),
          'export const BASE = 42;\n'
        );

        // wt1 adds a new file and deletes README.md; wt2 adds another disjoint file
        writeFileSync(path.join(wt1.worktreePath, 'src', 'mod-a.ts'), 'export const A = 1;\n', 'utf8');
        rmSync(path.join(wt1.worktreePath, 'README.md'), { force: true });
        writeFileSync(path.join(wt2.worktreePath, 'src', 'mod-b.ts'), 'export const B = 2;\n', 'utf8');

        const after1 = await captureWorkspaceSnapshot(wt1.worktreePath);
        const after2 = await captureWorkspaceSnapshot(wt2.worktreePath);

        const merged = await applyWorktreeChangesBatch({
          repoRoot: repo,
          batches: [
            { sliceId: 's1', worktree: wt1, afterSnapshot: after1 },
            { sliceId: 's2', worktree: wt2, afterSnapshot: after2 },
          ],
        });

        assert.deepEqual(merged.appliedPaths.sort(), ['README.md', 'src/mod-a.ts', 'src/mod-b.ts']);
        assert.equal(existsSync(path.join(repo, 'README.md')), false);
        assert.equal(
          readFileSync(path.join(repo, 'src', 'mod-a.ts'), 'utf8'),
          'export const A = 1;\n'
        );
        assert.equal(
          readFileSync(path.join(repo, 'src', 'mod-b.ts'), 'utf8'),
          'export const B = 2;\n'
        );
      } finally {
        await wt1.cleanup();
        await wt2.cleanup();
      }

      // Verify cleanup removed all worktree directories & git worktree registrations
      assert.equal(readdirSync(wtBase).length, 0);
      const wtList = execFileSync('git', ['worktree', 'list', '--porcelain'], {
        cwd: repo,
        encoding: 'utf8',
      });
      assert.equal(wtList.includes('sdlc-wt-s1'), false);
      assert.equal(wtList.includes('sdlc-wt-s2'), false);

      // Verify cross-slice conflict detection refuses to mutate primary repo
      const c1 = await createEphemeralWorktree({ repoRoot: repo, label: 'c1', baseDir: wtBase });
      const c2 = await createEphemeralWorktree({ repoRoot: repo, label: 'c2', baseDir: wtBase });
      try {
        writeFileSync(path.join(c1.worktreePath, 'src', 'shared.ts'), 'export const X = 1;\n', 'utf8');
        writeFileSync(path.join(c2.worktreePath, 'src', 'shared.ts'), 'export const X = 2;\n', 'utf8');
        const snap1 = await captureWorkspaceSnapshot(c1.worktreePath);
        const snap2 = await captureWorkspaceSnapshot(c2.worktreePath);

        await assert.rejects(
          () =>
            applyWorktreeChangesBatch({
              repoRoot: repo,
              batches: [
                { sliceId: 'c1', worktree: c1, afterSnapshot: snap1 },
                { sliceId: 'c2', worktree: c2, afterSnapshot: snap2 },
              ],
            }),
          (err: unknown) =>
            err instanceof WorktreeMergeConflictError &&
            err.conflictingPaths.includes('src/shared.ts')
        );
        assert.equal(existsSync(path.join(repo, 'src', 'shared.ts')), false);
      } finally {
        await c1.cleanup();
        await c2.cleanup();
      }
      assert.equal(readdirSync(wtBase).length, 0);

      // Verify primary workspace drift detection refuses silent overwrite
      const driftWt = await createEphemeralWorktree({
        repoRoot: repo,
        label: 'drift',
        baseDir: wtBase,
      });
      try {
        writeFileSync(
          path.join(driftWt.worktreePath, 'src', 'base.ts'),
          'export const BASE = 100;\n',
          'utf8'
        );
        // Simulate external concurrent edit to primary repo while worktree ran
        writeFileSync(
          path.join(repo, 'src', 'base.ts'),
          'export const BASE = 999;\n',
          'utf8'
        );
        const driftSnap = await captureWorkspaceSnapshot(driftWt.worktreePath);
        await assert.rejects(
          () =>
            applyWorktreeChangesBatch({
              repoRoot: repo,
              batches: [{ sliceId: 'drift', worktree: driftWt, afterSnapshot: driftSnap }],
            }),
          (err: unknown) =>
            err instanceof WorktreeMergeConflictError &&
            err.conflictingPaths.includes('src/base.ts')
        );
        assert.equal(
          readFileSync(path.join(repo, 'src', 'base.ts'), 'utf8'),
          'export const BASE = 999;\n'
        );
      } finally {
        await driftWt.cleanup();
      }
      assert.equal(readdirSync(wtBase).length, 0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wtBase, { recursive: true, force: true });
    }
  });

  it('executes parallel disjoint workSlices concurrently inside isolated ephemeral worktrees with independent verify-cli/workspace-guard and deterministic merge-back', async () => {
    const repo = createTempGitRepo('sdlc-parallel-slices-');
    const wtBase = mkdtempSync(path.join(os.tmpdir(), 'sdlc-parallel-wt-base-'));
    try {
      const mockSandbox: SandboxProvider = {
        name: 'mock-wt-sandbox',
        capabilities: { isolatedWorktrees: true },
        checkHealth: async () => ({ ok: true, provider: 'mock-wt-sandbox', message: 'ok' }),
        ensureSandbox: async () => undefined,
        runInteractiveAuth: async () => 0,
        exec: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2 }),
        destroy: async () => undefined,
      };

      const sliceTimings: Record<string, { start: number; end: number; cwd: string }> = {};
      const perSliceVerifyFiles: Record<string, number> = {};
      const verifier = new VerifyCliVerifier();

      const parallelDriver: AgentDriver = {
        id: 'parallel-wt-driver',
        invoke: async (req: AgentInvokeRequest): Promise<AgentInvokeResult> => {
          if (req.nodeId === 'architect') {
            const arch: ArchitectureSpec = {
              summary: 'Split into two parallel modules and one dependent test slice',
              modules: [
                { name: 'alpha', path: 'src/alpha', responsibility: 'Alpha', licenseBoundary: 'oss', dependsOn: [] },
                { name: 'beta', path: 'src/beta', responsibility: 'Beta', licenseBoundary: 'oss', dependsOn: [] },
              ],
              contractsAndSchemas: [],
              decisions: [
                { id: 'ADR-1', title: 'Parallel slices', decision: 'Worktrees', rationale: 'No collision', tradeoffs: [] },
              ],
              securityAndIsolationInvariants: ['Ephemeral worktree per parallel slice'],
              riskSurfaces: [],
              handoffNotes: 'Run alpha & beta in parallel, then tests.',
              handoffNotesForPlanner: '',
              questions: [],
              workSlices: [
                {
                  id: 'slice-alpha',
                  title: 'Implement alpha',
                  description: 'Create src/alpha/index.ts',
                  allowedWriteGlobs: ['src/alpha/**'],
                  targetPaths: ['src/alpha/index.ts'],
                  acceptanceCriteriaIds: ['AC-1'],
                  dependsOn: [],
                  verificationCommands: [],
                  riskLevel: 'low',
                },
                {
                  id: 'slice-beta',
                  title: 'Implement beta',
                  description: 'Create src/beta/index.ts',
                  allowedWriteGlobs: ['src/beta/**'],
                  targetPaths: ['src/beta/index.ts'],
                  acceptanceCriteriaIds: ['AC-2'],
                  dependsOn: [],
                  verificationCommands: [],
                  riskLevel: 'low',
                },
                {
                  id: 'slice-tests',
                  title: 'Combined tests',
                  description: 'Create test/combined.test.ts seeing both alpha & beta',
                  allowedWriteGlobs: ['test/**'],
                  targetPaths: ['test/combined.test.ts'],
                  acceptanceCriteriaIds: ['AC-1', 'AC-2'],
                  dependsOn: ['slice-alpha', 'slice-beta'],
                  verificationCommands: [],
                  riskLevel: 'low',
                },
              ],
            };
            return {
              rawOutput: JSON.stringify(arch),
              parsedJson: arch,
              driverId: 'parallel-wt-driver',
              modelUsed: 'mock-arch',
              durationMs: 5,
              stderr: '',
            };
          }

          // Executor slices
          const sliceId = req.sliceId!;
          const start = Date.now();
          assert.notEqual(
            path.resolve(req.workspaceRoot),
            path.resolve(repo),
            `Slice "${sliceId}" must execute in an isolated worktree, not primary repo`
          );
          // Schema file was synced into the ephemeral worktree
          assert.ok(
            existsSync(path.join(req.workspaceRoot, req.schemaRelativePath)),
            `Expected schema file "${req.schemaRelativePath}" inside worktree`
          );

          if (sliceId === 'slice-alpha') {
            mkdirSync(path.join(req.workspaceRoot, 'src', 'alpha'), { recursive: true });
            writeFileSync(
              path.join(req.workspaceRoot, 'src', 'alpha', 'index.ts'),
              'export const ALPHA = "alpha";\n',
              'utf8'
            );
            await delay(60);
            // Must NOT see slice-beta's file in this isolated worktree!
            assert.equal(
              existsSync(path.join(req.workspaceRoot, 'src', 'beta', 'index.ts')),
              false
            );
            // VerifyCliVerifier inside this worktree sees ONLY slice-alpha's 1 changed file
            const vRes = await verifier.verify({
              runId: req.runId,
              workflowId: req.workflowId,
              nodeId: 'verify-alpha',
              workspaceRoot: req.workspaceRoot,
              sandbox: mockSandbox,
              testCommands: [],
              testTimeoutSeconds: 30,
              requireAllIntentCriteriaMet: false,
            });
            perSliceVerifyFiles[sliceId] = vRes.payload.blastRadius.filesChanged;
          } else if (sliceId === 'slice-beta') {
            mkdirSync(path.join(req.workspaceRoot, 'src', 'beta'), { recursive: true });
            writeFileSync(
              path.join(req.workspaceRoot, 'src', 'beta', 'index.ts'),
              'export const BETA = "beta";\n',
              'utf8'
            );
            await delay(60);
            // Must NOT see slice-alpha's file in this isolated worktree!
            assert.equal(
              existsSync(path.join(req.workspaceRoot, 'src', 'alpha', 'index.ts')),
              false
            );
            const vRes = await verifier.verify({
              runId: req.runId,
              workflowId: req.workflowId,
              nodeId: 'verify-beta',
              workspaceRoot: req.workspaceRoot,
              sandbox: mockSandbox,
              testCommands: [],
              testTimeoutSeconds: 30,
              requireAllIntentCriteriaMet: false,
            });
            perSliceVerifyFiles[sliceId] = vRes.payload.blastRadius.filesChanged;
          } else if (sliceId === 'slice-tests') {
            // Wave 2 dependent slice MUST see BOTH Wave 1 merged outputs!
            assert.equal(
              readFileSync(path.join(req.workspaceRoot, 'src', 'alpha', 'index.ts'), 'utf8'),
              'export const ALPHA = "alpha";\n'
            );
            assert.equal(
              readFileSync(path.join(req.workspaceRoot, 'src', 'beta', 'index.ts'), 'utf8'),
              'export const BETA = "beta";\n'
            );
            mkdirSync(path.join(req.workspaceRoot, 'test'), { recursive: true });
            writeFileSync(
              path.join(req.workspaceRoot, 'test', 'combined.test.ts'),
              'export const TESTED = true;\n',
              'utf8'
            );
          }

          const end = Date.now();
          sliceTimings[sliceId] = { start, end, cwd: req.workspaceRoot };

          const rep: ExecutionReport = {
            summary: `Completed ${sliceId}`,
            completedTaskIds: [sliceId],
            blockedTaskIds: [],
            changedFiles:
              sliceId === 'slice-alpha'
                ? ['src/alpha/index.ts']
                : sliceId === 'slice-beta'
                  ? ['src/beta/index.ts']
                  : ['test/combined.test.ts'],
            intentChecklist: [
              {
                criterionId: sliceId === 'slice-beta' ? 'AC-2' : 'AC-1',
                requirement: `Delivered ${sliceId}`,
                status: 'met',
                evidence: 'verified in isolated worktree',
              },
            ],
            verificationRuns: [],
            overallRisk: 'low',
            riskFlags: [],
            followUpNotes: '',
            questions: [],
          };
          return {
            rawOutput: JSON.stringify(rep),
            parsedJson: rep,
            driverId: 'parallel-wt-driver',
            modelUsed: 'mock-exec',
            durationMs: Math.max(1, end - start),
            stderr: '',
          };
        },
      };

      const factory = createSoftwareFactory({
        workspaceRoot: repo,
        worktreeBaseDir: wtBase,
        autonomyMode: 'risk-gated',
        interactive: false,
        logger: SILENT_LOGGER,
        drivers: {
          sandbox: mockSandbox,
          agentDrivers: [parallelDriver],
          defaultAgentDriverId: 'parallel-wt-driver',
          gateTransport: new AutoPolicyGate({ humanNodeAction: 'approve' }),
        },
      });

      const wf = WorkflowBuilder.create('parallel-worktree-slices')
        .autonomy('risk-gated')
        .maxConcurrency(4)
        .agent('architect', { agentId: 'architect' })
        .agent('executor', {
          agentId: 'executor',
          dependsOn: ['architect'],
          fanOut: {
            sourceNodeId: 'architect',
            overlapPolicy: 'serialize',
            maxConcurrency: 2,
            isolation: 'worktree',
          },
        })
        .verify('verify', { dependsOn: ['executor'], failOn: 'high' });

      const finalCp = await factory.runWorkflow({
        goal: 'Implement alpha and beta in parallel isolated worktrees',
        workflow: wf,
      });

      assert.equal(finalCp.status, 'completed');

      // 1. Alpha and Beta ran genuinely concurrently in DIFFERENT worktree directories
      const tAlpha = sliceTimings['slice-alpha']!;
      const tBeta = sliceTimings['slice-beta']!;
      assert.notEqual(tAlpha.cwd, tBeta.cwd);
      assert.ok(
        tAlpha.start < tBeta.end && tBeta.start < tAlpha.end,
        `Expected slice-alpha (${tAlpha.start}-${tAlpha.end}) and slice-beta (${tBeta.start}-${tBeta.end}) to overlap concurrently`
      );

      // 2. Each slice's in-worktree verify-cli saw ONLY its own 1 changed file (zero cross-slice noise!)
      assert.equal(perSliceVerifyFiles['slice-alpha'], 1);
      assert.equal(perSliceVerifyFiles['slice-beta'], 1);

      // 3. All 3 slices' outputs merged cleanly into the primary workspace
      assert.equal(
        readFileSync(path.join(repo, 'src', 'alpha', 'index.ts'), 'utf8'),
        'export const ALPHA = "alpha";\n'
      );
      assert.equal(
        readFileSync(path.join(repo, 'src', 'beta', 'index.ts'), 'utf8'),
        'export const BETA = "beta";\n'
      );
      assert.equal(
        readFileSync(path.join(repo, 'test', 'combined.test.ts'), 'utf8'),
        'export const TESTED = true;\n'
      );

      // 4. All ephemeral worktrees were reliably cleaned up
      assert.equal(readdirSync(wtBase).length, 0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wtBase, { recursive: true, force: true });
    }
  });

  it('prevents primary workspace pollution and cleans up all ephemeral worktrees when a parallel slice violates allowedWriteGlobs or throws', async () => {
    const repo = createTempGitRepo('sdlc-wt-fail-');
    const wtBase = mkdtempSync(path.join(os.tmpdir(), 'sdlc-wt-fail-base-'));
    try {
      const mockSandbox: SandboxProvider = {
        name: 'mock-wt-sandbox',
        capabilities: { isolatedWorktrees: true },
        checkHealth: async () => ({ ok: true, provider: 'mock-wt-sandbox', message: 'ok' }),
        ensureSandbox: async () => undefined,
        runInteractiveAuth: async () => 0,
        exec: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2 }),
        destroy: async () => undefined,
      };

      let failureMode: 'guard' | 'throw' = 'guard';

      const failingDriver: AgentDriver = {
        id: 'fail-wt-driver',
        invoke: async (req): Promise<AgentInvokeResult> => {
          if (req.nodeId === 'architect') {
            const arch: ArchitectureSpec = {
              summary: 'Two parallel slices',
              modules: [{ name: 'src', path: 'src', responsibility: 'core', licenseBoundary: 'oss', dependsOn: [] }],
              contractsAndSchemas: [],
              decisions: [{ id: 'ADR-1', title: 'Split', decision: 'Parallel', rationale: 'Fast', tradeoffs: [] }],
              securityAndIsolationInvariants: ['Scoped'],
              riskSurfaces: [],
              handoffNotes: 'Execute slices',
              handoffNotesForPlanner: '',
              questions: [],
              workSlices: [
                {
                  id: 'slice-good',
                  title: 'Good slice',
                  description: 'Write src/good/ok.ts',
                  allowedWriteGlobs: ['src/good/**'],
                  targetPaths: ['src/good/ok.ts'],
                  acceptanceCriteriaIds: ['AC-1'],
                  dependsOn: [],
                  verificationCommands: [],
                  riskLevel: 'low',
                },
                {
                  id: 'slice-bad',
                  title: 'Bad slice',
                  description: 'Write src/bad/ok.ts',
                  allowedWriteGlobs: ['src/bad/**'],
                  targetPaths: ['src/bad/ok.ts'],
                  acceptanceCriteriaIds: ['AC-2'],
                  dependsOn: [],
                  verificationCommands: [],
                  riskLevel: 'low',
                },
              ],
            };
            return {
              rawOutput: JSON.stringify(arch),
              parsedJson: arch,
              driverId: 'fail-wt-driver',
              modelUsed: 'm1',
              durationMs: 2,
              stderr: '',
            };
          }

          if (req.sliceId === 'slice-good') {
            mkdirSync(path.join(req.workspaceRoot, 'src', 'good'), { recursive: true });
            writeFileSync(
              path.join(req.workspaceRoot, 'src', 'good', 'ok.ts'),
              'export const GOOD = true;\n',
              'utf8'
            );
          } else if (req.sliceId === 'slice-bad') {
            if (failureMode === 'throw') {
              throw new Error('Simulated slice crash');
            }
            // Out-of-scope write outside `src/bad/**`!
            writeFileSync(
              path.join(req.workspaceRoot, 'README.md'),
              '# Rogue overwrite\n',
              'utf8'
            );
          }

          const rep: ExecutionReport = {
            summary: `Done ${req.sliceId}`,
            completedTaskIds: [req.sliceId!],
            blockedTaskIds: [],
            changedFiles: [],
            intentChecklist: [
              { criterionId: 'AC-1', requirement: 'ok', status: 'met', evidence: 'ok' },
            ],
            verificationRuns: [],
            overallRisk: 'low',
            riskFlags: [],
            followUpNotes: '',
            questions: [],
          };
          return {
            rawOutput: JSON.stringify(rep),
            parsedJson: rep,
            driverId: 'fail-wt-driver',
            modelUsed: 'm1',
            durationMs: 2,
            stderr: '',
          };
        },
      };

      const wf = WorkflowBuilder.create('fail-worktree-slices')
        .autonomy('risk-gated')
        .agent('architect', { agentId: 'architect' })
        .agent('executor', {
          agentId: 'executor',
          dependsOn: ['architect'],
          fanOut: {
            sourceNodeId: 'architect',
            overlapPolicy: 'serialize',
            maxConcurrency: 2,
            isolation: 'worktree',
          },
        });

      // Case 1: Guard violation in slice-bad -> fails, primary repo completely untouched, worktrees cleaned up
      const telemetry = new InMemoryTelemetrySink();
      const factory = createSoftwareFactory({
        workspaceRoot: repo,
        worktreeBaseDir: wtBase,
        interactive: false,
        logger: SILENT_LOGGER,
        drivers: {
          sandbox: mockSandbox,
          agentDrivers: [failingDriver],
          defaultAgentDriverId: 'fail-wt-driver',
          gateTransport: new AutoPolicyGate({ humanNodeAction: 'approve' }),
          telemetrySinks: [telemetry],
        },
      });

      const guardFailed = await factory.runWorkflow({
        goal: 'Guard violation rollback test',
        workflow: wf,
      });
      assert.equal(guardFailed.status, 'failed');
      assert.equal(telemetry.byType('guard.violated').length, 1);
      assert.equal(existsSync(path.join(repo, 'src', 'good', 'ok.ts')), false);
      assert.equal(readFileSync(path.join(repo, 'README.md'), 'utf8'), '# Isolation Test\n');
      assert.equal(readdirSync(wtBase).length, 0);

      // Case 2: Exception thrown in slice-bad -> fails, primary repo completely untouched, worktrees cleaned up
      failureMode = 'throw';
      const throwFailed = await factory.runWorkflow({
        goal: 'Exception cleanup test',
        workflow: wf,
      });
      assert.equal(throwFailed.status, 'failed');
      assert.match(throwFailed.nodes.executor?.lastError ?? '', /Simulated slice crash/);
      assert.equal(existsSync(path.join(repo, 'src', 'good', 'ok.ts')), false);
      assert.equal(readdirSync(wtBase).length, 0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wtBase, { recursive: true, force: true });
    }
  });
});

describe('Claude Code Sandbox Provider Support (sbx and Docker)', () => {
  it('SbxSandboxProvider creates claude microVM without antigravity kit, supports custom kit mixins, and runs claude in runInteractiveAuth', async () => {
    const wt = '/home/dev/claude-project';

    // 1. Built-in claude agent resolved from authMode: 'claude-code' omits default antigravity kit
    const { runner: createRunner, calls: createCalls } = createMockRunner((_bin, args) => {
      if (args[0] === 'inspect') {
        return { exitCode: 1, stdout: '', stderr: 'not found', durationMs: 2 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2 };
    });

    const sbxClaudeDefaultKit = new SbxSandboxProvider(
      makeSandboxConfig({
        sandboxName: 'claude-box',
        sandboxNameStrategy: 'static',
        sbxKit: 'docker.io/sbx/antigravity-kit:latest',
      }),
      { authMode: 'claude-code', runner: createRunner, platform: 'linux' }
    );

    await sbxClaudeDefaultKit.ensureSandbox(wt);
    const createCall = createCalls.find((c) => c.args[0] === 'create');
    assert.ok(createCall);
    assert.deepEqual(createCall.args, ['create', '--name', 'claude-box', 'claude', wt]);
    assert.equal(createCall.args.includes('--kit'), false);

    // Interactive auth when sandbox does NOT exist uses `sbx run --name ... claude <wt>` without antigravity kit
    createCalls.length = 0;
    await sbxClaudeDefaultKit.runInteractiveAuth(wt);
    const runInteractive = createCalls.find((c) => c.kind === 'interactive');
    assert.ok(runInteractive);
    assert.deepEqual(runInteractive.args, ['run', '--name', 'claude-box', 'claude', wt]);

    // 2. Explicit custom kit mixin IS passed for claude agent
    const { runner: customKitRunner, calls: customKitCalls } = createMockRunner((_bin, args) => {
      if (args[0] === 'inspect') {
        return { exitCode: 1, stdout: '', stderr: 'not found', durationMs: 2 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2 };
    });
    const sbxCustomKit = new SbxSandboxProvider(
      makeSandboxConfig({
        sandboxName: 'claude-custom',
        sandboxNameStrategy: 'static',
        sbxAgent: 'claude',
        sbxKit: 'ghcr.io/org/custom-claude-kit:v1',
      }),
      { runner: customKitRunner, platform: 'linux' }
    );
    await sbxCustomKit.ensureSandbox(wt);
    const customCreate = customKitCalls.find((c) => c.args[0] === 'create');
    assert.deepEqual(customCreate?.args, [
      'create',
      '--name',
      'claude-custom',
      '--kit',
      'ghcr.io/org/custom-claude-kit:v1',
      'claude',
      wt,
    ]);
    await sbxCustomKit.runInteractiveAuth(wt);
    const customRun = customKitCalls.find((c) => c.kind === 'interactive');
    assert.deepEqual(customRun?.args, [
      'run',
      '--name',
      'claude-custom',
      '--kit',
      'ghcr.io/org/custom-claude-kit:v1',
      'claude',
      wt,
    ]);

    // 3. Existing claude sandbox runs `sbx exec -it <name> claude` in runInteractiveAuth
    const { runner: existingRunner, calls: existingCalls } = createMockRunner((_bin, args) => {
      if (args[0] === 'inspect') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ name: 'claude-box', workspace: wt }),
          stderr: '',
          durationMs: 2,
        };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2 };
    });
    const sbxExisting = new SbxSandboxProvider(
      makeSandboxConfig({
        sandboxName: 'claude-box',
        sandboxNameStrategy: 'static',
        sbxAgent: 'claude',
        sbxKit: '',
      }),
      { runner: existingRunner, platform: 'linux' }
    );
    await sbxExisting.runInteractiveAuth(wt);
    const execInteractive = existingCalls.find((c) => c.kind === 'interactive');
    assert.deepEqual(execInteractive?.args, ['exec', '-it', 'claude-box', 'claude']);

    // 4. Antigravity default behavior remains preserved
    const { runner: agyRunner, calls: agyCalls } = createMockRunner((_bin, args) => {
      if (args[0] === 'inspect') {
        return { exitCode: 1, stdout: '', stderr: 'not found', durationMs: 2 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2 };
    });
    const sbxAgy = new SbxSandboxProvider(
      makeSandboxConfig({ sandboxName: 'agy-box', sandboxNameStrategy: 'static' }),
      { authMode: 'antigravity-oauth', runner: agyRunner, platform: 'linux' }
    );
    await sbxAgy.ensureSandbox(wt);
    const agyCreate = agyCalls.find((c) => c.args[0] === 'create');
    assert.deepEqual(agyCreate?.args, [
      'create',
      '--name',
      'agy-box',
      '--kit',
      'docker.io/sbx/antigravity-kit:latest',
      'antigravity',
      wt,
    ]);
  });

  it('DockerContainerProvider launches claude in runInteractiveAuth for authMode="claude-code" with shared auth volume and keeps sh otherwise', async () => {
    const wt = '/home/dev/claude-docker';
    const { runner, calls } = createMockRunner(() => ({
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      durationMs: 2,
    }));

    const claudeDocker = new DockerContainerProvider(
      makeSandboxConfig({
        provider: 'docker',
        sandboxName: 'sdlc-claude',
        sandboxNameStrategy: 'per-workspace',
      }),
      { authMode: 'claude-code', runner, platform: 'linux' }
    );

    await claudeDocker.runInteractiveAuth(wt);
    const interactiveClaude = calls.find((c) => c.kind === 'interactive');
    assert.ok(interactiveClaude);
    assert.ok(interactiveClaude.args.includes('sdlc-claude-home:/home/agent'));
    assert.equal(interactiveClaude.args[interactiveClaude.args.length - 1], 'claude');

    calls.length = 0;

    const defaultDocker = new DockerContainerProvider(
      makeSandboxConfig({
        provider: 'docker',
        sandboxName: 'sdlc-default',
        sandboxNameStrategy: 'per-workspace',
      }),
      { authMode: 'api-gateway', runner, platform: 'linux' }
    );
    await defaultDocker.runInteractiveAuth(wt);
    const interactiveSh = calls.find((c) => c.kind === 'interactive');
    assert.ok(interactiveSh);
    assert.equal(interactiveSh.args[interactiveSh.args.length - 1], 'sh');

    // createSandboxProvider supports both legacy string arg and options object
    const legacySbx = createSandboxProvider(makeSandboxConfig({ provider: 'sbx' }), wt);
    assert.equal(legacySbx.name, 'sbx');
    const optsDocker = createSandboxProvider(makeSandboxConfig({ provider: 'docker' }), {
      defaultWorkspaceRoot: wt,
      authMode: 'claude-code',
    });
    assert.equal(optsDocker.name, 'docker');
  });
});
