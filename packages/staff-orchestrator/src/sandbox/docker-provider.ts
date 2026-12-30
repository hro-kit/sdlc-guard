import type {
  AuthMode,
  FactorySandboxConfig,
  SandboxNameStrategy,
  StaffConfig,
} from '@hro-kit/schemas';
import { getInteractiveDockerAuthCommand } from '../drivers/harnesses.js';
import {
  computeWorkspaceHash,
  resolveDockerAuthVolumeName,
  resolveEffectiveSandboxName,
} from './naming.js';
import {
  DEFAULT_SANDBOX_COMMAND_RUNNER,
  SandboxDestructiveTeardownError,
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

export const DOCKER_INSTALL_INSTRUCTIONS = [
  'Install Docker Desktop on Windows (if using provider="docker" instead of "sbx"):',
  '  winget install Docker.DockerDesktop',
  'Build the hardened local agent image:',
  '  docker build -t sdlc-staff-agent:local -f docker/Dockerfile.agent .',
];

export interface DockerContainerProviderOptions {
  defaultWorkspaceRoot?: string;
  authMode?: AuthMode;
  runner?: SandboxCommandRunner;
  platform?: NodeJS.Platform;
}

export class DockerContainerProvider implements SandboxProvider {
  readonly name = 'docker' as const;
  readonly capabilities: SandboxCapabilities = {
    isolatedWorktrees: true,
  };
  private readonly image: string;
  private readonly baseSandboxName: string;
  private readonly sandboxNameStrategy: SandboxNameStrategy;
  private readonly authVolumeName: string;
  private readonly authMode?: AuthMode;
  private readonly defaultWorkspaceRoot?: string;
  private readonly runner: SandboxCommandRunner;
  private readonly platform: NodeJS.Platform;

  constructor(
    config: StaffConfig['sandbox'] | FactorySandboxConfig,
    options: DockerContainerProviderOptions = {}
  ) {
    this.image = config.dockerImage;
    this.baseSandboxName = config.sandboxName;
    this.sandboxNameStrategy = config.sandboxNameStrategy ?? 'per-workspace';
    this.authVolumeName = resolveDockerAuthVolumeName(config);
    this.authMode = options.authMode;
    this.defaultWorkspaceRoot = options.defaultWorkspaceRoot;
    this.runner = options.runner ?? DEFAULT_SANDBOX_COMMAND_RUNNER;
    this.platform = options.platform ?? process.platform;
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

  resolveAuthVolumeName(): string {
    return this.authVolumeName;
  }

  async checkHealth(workspaceRoot: string): Promise<SandboxHealth> {
    const effectiveName = this.resolveSandboxName(workspaceRoot);
    try {
      const res = await this.runner.capture('docker', ['--version'], {
        timeoutMs: 10_000,
      });
      if (res.exitCode !== 0) {
        return {
          ok: false,
          provider: 'docker',
          message: `docker CLI exited with ${res.exitCode}: ${res.stderr.trim()}`,
          installInstructions: DOCKER_INSTALL_INSTRUCTIONS,
        };
      }
      return {
        ok: true,
        provider: 'docker',
        version: res.stdout.trim(),
        message: `Docker ready; sandbox "${effectiveName}" (strategy=${this.sandboxNameStrategy}, authVolume="${this.authVolumeName}") from image "${this.image}".`,
      };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        provider: 'docker',
        message: `docker CLI not found (${errMsg}).`,
        installInstructions: DOCKER_INSTALL_INSTRUCTIONS,
      };
    }
  }

  async ensureSandbox(_workspaceRoot: string): Promise<void> {
    const inspect = await this.runner.capture('docker', ['image', 'inspect', this.image], {
      timeoutMs: 10_000,
    });
    if (inspect.exitCode !== 0) {
      throw new Error(
        `Docker image "${this.image}" not found. Build it first with:\n  docker build -t ${this.image} -f docker/Dockerfile.agent .`
      );
    }
  }

  async runInteractiveAuth(workspaceRoot: string): Promise<number> {
    await this.ensureSandbox(workspaceRoot);
    const effectiveName = this.resolveSandboxName(workspaceRoot);
    const workspaceHash = computeWorkspaceHash(workspaceRoot, 8, this.platform);
    const interactiveCmd = getInteractiveDockerAuthCommand(this.authMode);
    return this.runner.interactive(
      'docker',
      [
        'run',
        '--rm',
        '-it',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--label',
        `sdlc.sandbox.name=${effectiveName}`,
        '--label',
        `sdlc.workspace.hash=${workspaceHash}`,
        '-v',
        `${this.authVolumeName}:/home/agent`,
        '-v',
        `${workspaceRoot}:/workspace:ro`,
        '-w',
        '/workspace',
        this.image,
        interactiveCmd,
      ],
      workspaceRoot
    );
  }

  async exec(command: string[], options: SandboxExecOptions): Promise<SandboxExecResult> {
    await this.ensureSandbox(options.workspaceRoot);

    const effectiveName = this.resolveSandboxName(options.workspaceRoot);
    const workspaceHash = computeWorkspaceHash(options.workspaceRoot, 8, this.platform);
    const containerWorkdir =
      options.workingSubdir !== undefined
        ? `/workspace/${validateSafeWorkingSubdir(options.workspaceRoot, options.workingSubdir)}`
        : '/workspace';

    const mountMode = options.readOnlyWorkspace ? 'ro' : 'rw';
    const args: string[] = [
      'run',
      '--rm',
      ...(options.stdin !== undefined ? ['-i'] : []),
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit=256',
      '--memory=2g',
      '--label',
      `sdlc.sandbox.name=${effectiveName}`,
      '--label',
      `sdlc.workspace.hash=${workspaceHash}`,
      '-v',
      `${this.authVolumeName}:/home/agent`,
      '-v',
      `${options.workspaceRoot}:/workspace:${mountMode}`,
      '-w',
      containerWorkdir,
    ];

    if (options.env) {
      for (const [key, value] of Object.entries(options.env)) {
        args.push('-e', `${key}=${value}`);
      }
    }

    args.push(this.image, ...command);

    return this.runner.capture('docker', args, {
      cwd: options.workspaceRoot,
      stdin: options.stdin,
      timeoutMs: (options.timeoutSeconds ?? 600) * 1000,
    });
  }

  async destroy(options: SandboxDestroyOptions = {}): Promise<SandboxDestroyResult> {
    if (options.includeAuth === true && options.force !== true) {
      throw new SandboxDestructiveTeardownError(
        `Refusing to remove shared Docker auth volume "${this.authVolumeName}" without explicit force: true (--include-auth --force). Other active worktrees or sessions may rely on this volume.`
      );
    }

    const targetWorkspace = options.workspaceRoot ?? this.defaultWorkspaceRoot;

    if (this.sandboxNameStrategy === 'static' && options.force !== true) {
      throw new SandboxDestructiveTeardownError(
        `Refusing to tear down static/shared Docker sandbox "${this.baseSandboxName}" without explicit force: true (--force).`
      );
    }

    if (this.sandboxNameStrategy === 'per-workspace' && !targetWorkspace) {
      throw new SandboxDestructiveTeardownError(
        `Cannot destroy per-workspace Docker sandbox for base "${this.baseSandboxName}" without a workspaceRoot.`
      );
    }

    const effectiveName =
      this.sandboxNameStrategy === 'per-workspace' && targetWorkspace
        ? this.resolveSandboxName(targetWorkspace)
        : this.baseSandboxName;

    // Remove only containers labeled with this workspace's sandbox name
    const listRes = await this.runner.capture(
      'docker',
      ['ps', '-aq', '--filter', `label=sdlc.sandbox.name=${effectiveName}`],
      { timeoutMs: 15_000 }
    );
    const containerIds =
      listRes.exitCode === 0
        ? listRes.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
        : [];

    if (containerIds.length > 0) {
      const rmRes = await this.runner.capture('docker', ['rm', '-f', ...containerIds], {
        timeoutMs: 30_000,
      });
      if (rmRes.exitCode !== 0) {
        throw new Error(
          `Failed to remove Docker container(s) for sandbox "${effectiveName}": ${rmRes.stderr || rmRes.stdout}`
        );
      }
    }

    if (options.includeAuth === true && options.force === true) {
      const volRes = await this.runner.capture(
        'docker',
        ['volume', 'rm', '-f', this.authVolumeName],
        { timeoutMs: 15_000 }
      );
      if (volRes.exitCode !== 0) {
        throw new Error(
          `Failed to remove Docker auth volume "${this.authVolumeName}": ${volRes.stderr || volRes.stdout}`
        );
      }
      return {
        removedSandboxName: effectiveName,
        removedAuthVolume: this.authVolumeName,
        message: `Cleaned workspace sandbox "${effectiveName}" (${containerIds.length} container(s)) and removed shared auth volume "${this.authVolumeName}".`,
      };
    }

    return {
      removedSandboxName: effectiveName,
      skippedAuthVolume: this.authVolumeName,
      message: `Cleaned workspace sandbox "${effectiveName}" (${containerIds.length} container(s)); preserved shared auth volume "${this.authVolumeName}" (pass --include-auth --force to remove it).`,
    };
  }
}
