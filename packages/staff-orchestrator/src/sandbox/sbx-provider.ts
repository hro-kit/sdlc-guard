import type {
  AuthMode,
  FactorySandboxConfig,
  SandboxNameStrategy,
  SbxAgent,
  StaffConfig,
} from '@hro-kit/schemas';
import {
  getInteractiveAuthCommandForSbxAgent,
  resolveSbxAgent,
} from '../drivers/harnesses.js';
import {
  doesMountMatchWorkspace,
  extractMountedWorkspacesFromSbxInspect,
  resolveEffectiveSandboxName,
} from './naming.js';
import {
  DEFAULT_SANDBOX_COMMAND_RUNNER,
  SandboxDestructiveTeardownError,
  SandboxMountMismatchError,
  validateSafeWorkingSubdir,
  type SandboxCapabilities,
  type SandboxCommandRunner,
  type SandboxDestroyOptions,
  type SandboxDestroyResult,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxHealth,
  type SandboxProvider,
} from './types.js';

export const DEFAULT_ANTIGRAVITY_SBX_KIT = 'docker.io/sbx/antigravity-kit:latest';

export const SBX_WINDOWS_INSTALL_INSTRUCTIONS = [
  'Install Docker Sandboxes (sbx) on Windows:',
  '  winget install Docker.sbx',
  'Verify installation in a new terminal:',
  '  sbx --version',
  'Authenticate Docker account (if required by your sbx version):',
  '  sbx login',
  'Authenticate your agent CLI ONCE inside the staff sandbox (shared by all agents & models):',
  '  pnpm staff auth',
];

export interface SbxSandboxProviderOptions {
  defaultWorkspaceRoot?: string;
  authMode?: AuthMode;
  runner?: SandboxCommandRunner;
  platform?: NodeJS.Platform;
}

export class SbxSandboxProvider implements SandboxProvider {
  readonly name = 'sbx' as const;
  readonly capabilities: SandboxCapabilities = {
    isolatedWorktrees: true,
  };
  private readonly baseSandboxName: string;
  private readonly sandboxNameStrategy: SandboxNameStrategy;
  private readonly sbxAgent: SbxAgent;
  private readonly sbxKit: string;
  private readonly networkPolicy: StaffConfig['sandbox']['networkPolicy'];
  private readonly defaultWorkspaceRoot?: string;
  private readonly runner: SandboxCommandRunner;
  private readonly platform: NodeJS.Platform;

  constructor(
    config: StaffConfig['sandbox'] | FactorySandboxConfig,
    options: SbxSandboxProviderOptions = {}
  ) {
    this.baseSandboxName = config.sandboxName;
    this.sandboxNameStrategy = config.sandboxNameStrategy ?? 'per-workspace';
    this.sbxAgent = resolveSbxAgent(config, options.authMode);
    this.sbxKit = config.sbxKit;
    this.networkPolicy = config.networkPolicy;
    this.defaultWorkspaceRoot = options.defaultWorkspaceRoot;
    this.runner = options.runner ?? DEFAULT_SANDBOX_COMMAND_RUNNER;
    this.platform = options.platform ?? process.platform;
  }

  private resolveCustomKitForBuiltInAgent(): string | undefined {
    const trimmed = this.sbxKit.trim();
    if (trimmed.length === 0 || trimmed === DEFAULT_ANTIGRAVITY_SBX_KIT) {
      return undefined;
    }
    return trimmed;
  }

  resolveSandboxName(workspaceRoot: string): string {
    return resolveEffectiveSandboxName(
      {
        sandboxName: this.baseSandboxName,
        sandboxNameStrategy: this.sandboxNameStrategy,
      },
      workspaceRoot,
      this.platform
    );
  }

  private assertMountedWorkspaceMatches(
    sandboxName: string,
    workspaceRoot: string,
    inspectStdout: string
  ): void {
    const mountedWorkspaces = extractMountedWorkspacesFromSbxInspect(inspectStdout);
    if (
      mountedWorkspaces.length > 0 &&
      !doesMountMatchWorkspace(mountedWorkspaces, workspaceRoot, this.platform)
    ) {
      throw new SandboxMountMismatchError(
        sandboxName,
        workspaceRoot,
        mountedWorkspaces,
        [
          `sbx sandbox "${sandboxName}" is mounted to a different workspace:`,
          `  Expected workspace: ${workspaceRoot}`,
          `  Mounted workspace:  ${mountedWorkspaces.join(', ')}`,
          'Refusing to execute inside the wrong worktree mount. To resolve:',
          '  1. Use sandbox.sandboxNameStrategy: "per-workspace" (default) in .sdlc/config.yaml to isolate sandboxes per worktree, OR',
          '  2. Configure a unique sandbox.sandboxName for this worktree, OR',
          '  3. Remove the mismatched sandbox explicitly with: sdlc-staff destroy-sandbox --force',
        ].join('\n')
      );
    }
  }

  async checkHealth(workspaceRoot: string): Promise<SandboxHealth> {
    const effectiveName = this.resolveSandboxName(workspaceRoot);
    try {
      const versionRes = await this.runner.capture('sbx', ['--version'], {
        timeoutMs: 10_000,
      });
      if (versionRes.exitCode !== 0) {
        return {
          ok: false,
          provider: 'sbx',
          message: `sbx CLI returned exit code ${versionRes.exitCode}: ${versionRes.stderr.trim()}`,
          installInstructions: SBX_WINDOWS_INSTALL_INSTRUCTIONS,
        };
      }

      const inspectRes = await this.runner.capture('sbx', ['inspect', effectiveName], {
        timeoutMs: 10_000,
      });

      const version = versionRes.stdout.trim() || versionRes.stderr.trim();
      if (inspectRes.exitCode === 0) {
        try {
          this.assertMountedWorkspaceMatches(
            effectiveName,
            workspaceRoot,
            inspectRes.stdout
          );
        } catch (err) {
          return {
            ok: false,
            provider: 'sbx',
            version,
            sandboxExists: true,
            message: err instanceof Error ? err.message : String(err),
          };
        }
      }

      return {
        ok: true,
        provider: 'sbx',
        version,
        sandboxExists: inspectRes.exitCode === 0,
        message:
          inspectRes.exitCode === 0
            ? `sbx ready; sandbox "${effectiveName}" exists (strategy=${this.sandboxNameStrategy}).`
            : `sbx ready; sandbox "${effectiveName}" (strategy=${this.sandboxNameStrategy}) will be created on first run or via "pnpm staff auth".`,
      };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        provider: 'sbx',
        message: `sbx CLI is not accessible (${errMsg}).`,
        installInstructions: SBX_WINDOWS_INSTALL_INSTRUCTIONS,
      };
    }
  }

  async ensureSandbox(workspaceRoot: string): Promise<void> {
    const effectiveName = this.resolveSandboxName(workspaceRoot);
    const inspectRes = await this.runner.capture('sbx', ['inspect', effectiveName], {
      timeoutMs: 15_000,
    });
    if (inspectRes.exitCode === 0) {
      this.assertMountedWorkspaceMatches(
        effectiveName,
        workspaceRoot,
        inspectRes.stdout
      );
      return;
    }

    const createArgs =
      this.sbxAgent === 'antigravity'
        ? [
            'create',
            '--name',
            effectiveName,
            '--kit',
            this.sbxKit.trim() || DEFAULT_ANTIGRAVITY_SBX_KIT,
            'antigravity',
            workspaceRoot,
          ]
        : (() => {
            const customKit = this.resolveCustomKitForBuiltInAgent();
            return [
              'create',
              '--name',
              effectiveName,
              ...(customKit ? ['--kit', customKit] : []),
              this.sbxAgent,
              workspaceRoot,
            ];
          })();
    const createRes = await this.runner.capture('sbx', createArgs, {
      cwd: workspaceRoot,
      timeoutMs: 180_000,
    });

    if (createRes.exitCode !== 0) {
      throw new Error(
        `Failed to create sbx sandbox "${effectiveName}" (exit ${createRes.exitCode}):\n${createRes.stderr || createRes.stdout}`
      );
    }

    // Best-effort network policy initialization
    await this.runner
      .capture('sbx', ['policy', 'init', this.networkPolicy], {
        cwd: workspaceRoot,
        timeoutMs: 15_000,
      })
      .catch(() => undefined);
  }

  /**
   * Launches the configured interactive agent CLI (`agy`, `claude`, `codex`, `gemini`,
   * `opencode`, `copilot`, `cursor-agent`, etc.) inside the persistent sbx microVM so the
   * user completes OAuth login ONCE. All staff roles then reuse that single persisted session.
   */
  async runInteractiveAuth(workspaceRoot: string): Promise<number> {
    const effectiveName = this.resolveSandboxName(workspaceRoot);
    const inspectRes = await this.runner.capture('sbx', ['inspect', effectiveName], {
      timeoutMs: 15_000,
    });

    if (inspectRes.exitCode === 0) {
      this.assertMountedWorkspaceMatches(
        effectiveName,
        workspaceRoot,
        inspectRes.stdout
      );
      const interactiveBin = getInteractiveAuthCommandForSbxAgent(this.sbxAgent);
      return this.runner.interactive(
        'sbx',
        ['exec', '-it', effectiveName, interactiveBin],
        workspaceRoot
      );
    }

    if (this.sbxAgent !== 'antigravity') {
      const customKit = this.resolveCustomKitForBuiltInAgent();
      return this.runner.interactive(
        'sbx',
        [
          'run',
          '--name',
          effectiveName,
          ...(customKit ? ['--kit', customKit] : []),
          this.sbxAgent,
          workspaceRoot,
        ],
        workspaceRoot
      );
    }

    return this.runner.interactive(
      'sbx',
      [
        'run',
        '--name',
        effectiveName,
        '--kit',
        this.sbxKit.trim() || DEFAULT_ANTIGRAVITY_SBX_KIT,
        'antigravity',
        workspaceRoot,
      ],
      workspaceRoot
    );
  }

  async exec(command: string[], options: SandboxExecOptions): Promise<SandboxExecResult> {
    const effectiveName = this.resolveSandboxName(options.workspaceRoot);
    await this.ensureSandbox(options.workspaceRoot);

    const args: string[] = ['exec'];
    if (options.stdin !== undefined) {
      args.push('-i');
    }
    if (options.env) {
      for (const [key, value] of Object.entries(options.env)) {
        args.push('-e', `${key}=${value}`);
      }
    }
    const effectiveCommand =
      options.workingSubdir !== undefined
        ? [
            'sh',
            '-lc',
            'cd "$1" && shift && exec "$@"',
            '_',
            validateSafeWorkingSubdir(options.workspaceRoot, options.workingSubdir),
            ...command,
          ]
        : command;

    args.push(effectiveName, ...effectiveCommand);

    return this.runner.capture('sbx', args, {
      cwd: options.workspaceRoot,
      stdin: options.stdin,
      timeoutMs: (options.timeoutSeconds ?? 600) * 1000,
    });
  }

  async destroy(options: SandboxDestroyOptions = {}): Promise<SandboxDestroyResult> {
    const targetWorkspace = options.workspaceRoot ?? this.defaultWorkspaceRoot;

    if (this.sandboxNameStrategy === 'static' && options.force !== true) {
      throw new SandboxDestructiveTeardownError(
        `Refusing to remove static/shared sbx sandbox "${this.baseSandboxName}" without explicit confirmation (force: true / --force). Other worktrees or sessions may share this microVM.`
      );
    }

    if (this.sandboxNameStrategy === 'per-workspace' && !targetWorkspace) {
      throw new SandboxDestructiveTeardownError(
        `Cannot destroy per-workspace sbx sandbox for base "${this.baseSandboxName}" without a workspaceRoot.`
      );
    }

    const effectiveName =
      this.sandboxNameStrategy === 'per-workspace' && targetWorkspace
        ? this.resolveSandboxName(targetWorkspace)
        : this.baseSandboxName;

    const res = await this.runner.capture('sbx', ['rm', effectiveName], {
      timeoutMs: 30_000,
    });
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to remove sbx sandbox "${effectiveName}": ${res.stderr || res.stdout}`
      );
    }

    return {
      removedSandboxName: effectiveName,
      message:
        this.sandboxNameStrategy === 'per-workspace'
          ? `Removed workspace-scoped sbx sandbox "${effectiveName}" (other worktrees' sandboxes and global sbx secrets were preserved).`
          : `Removed static sbx sandbox "${effectiveName}".`,
    };
  }
}
