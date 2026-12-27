import type { StaffConfig } from '@hro-kit/schemas';
import {
  spawnCapture,
  spawnInteractive,
  validateSafeWorkingSubdir,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxHealth,
  type SandboxProvider,
} from './types.js';

export const SBX_WINDOWS_INSTALL_INSTRUCTIONS = [
  'Install Docker Sandboxes (sbx) on Windows:',
  '  winget install Docker.sbx',
  'Verify installation in a new terminal:',
  '  sbx --version',
  'Authenticate Docker account (if required by your sbx version):',
  '  sbx login',
  'Authenticate Antigravity ONCE inside the staff sandbox (shared by all 4 agents & models):',
  '  pnpm staff auth',
];

export class SbxSandboxProvider implements SandboxProvider {
  readonly name = 'sbx' as const;
  private readonly sandboxName: string;
  private readonly sbxKit: string;
  private readonly networkPolicy: StaffConfig['sandbox']['networkPolicy'];

  constructor(config: StaffConfig['sandbox']) {
    this.sandboxName = config.sandboxName;
    this.sbxKit = config.sbxKit;
    this.networkPolicy = config.networkPolicy;
  }

  async checkHealth(_workspaceRoot: string): Promise<SandboxHealth> {
    try {
      const versionRes = await spawnCapture('sbx', ['--version'], { timeoutMs: 10_000 });
      if (versionRes.exitCode !== 0) {
        return {
          ok: false,
          provider: 'sbx',
          message: `sbx CLI returned exit code ${versionRes.exitCode}: ${versionRes.stderr.trim()}`,
          installInstructions: SBX_WINDOWS_INSTALL_INSTRUCTIONS,
        };
      }

      const inspectRes = await spawnCapture('sbx', ['inspect', this.sandboxName], {
        timeoutMs: 10_000,
      });

      return {
        ok: true,
        provider: 'sbx',
        version: versionRes.stdout.trim() || versionRes.stderr.trim(),
        sandboxExists: inspectRes.exitCode === 0,
        message:
          inspectRes.exitCode === 0
            ? `sbx ready; sandbox "${this.sandboxName}" exists.`
            : `sbx ready; sandbox "${this.sandboxName}" will be created on first run or via "pnpm staff auth".`,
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
    const inspectRes = await spawnCapture('sbx', ['inspect', this.sandboxName], {
      timeoutMs: 15_000,
    });
    if (inspectRes.exitCode === 0) {
      return;
    }

    const createArgs = [
      'create',
      '--name',
      this.sandboxName,
      '--kit',
      this.sbxKit,
      'antigravity',
      workspaceRoot,
    ];
    const createRes = await spawnCapture('sbx', createArgs, {
      cwd: workspaceRoot,
      timeoutMs: 180_000,
    });

    if (createRes.exitCode !== 0) {
      throw new Error(
        `Failed to create sbx sandbox "${this.sandboxName}" (exit ${createRes.exitCode}):\n${createRes.stderr || createRes.stdout}`
      );
    }

    // Best-effort network policy initialization
    await spawnCapture('sbx', ['policy', 'init', this.networkPolicy], {
      cwd: workspaceRoot,
      timeoutMs: 15_000,
    }).catch(() => undefined);
  }

  /**
   * Launches interactive Antigravity inside the persistent sbx microVM so the user
   * completes Google OAuth ONCE. All 4 staff roles then reuse that single OAuth session
   * via `sbx exec -i <sandboxName> agy --output-format json --model <role-model> ...`.
   */
  async runInteractiveAuth(workspaceRoot: string): Promise<number> {
    const inspectRes = await spawnCapture('sbx', ['inspect', this.sandboxName], {
      timeoutMs: 15_000,
    });

    if (inspectRes.exitCode === 0) {
      return spawnInteractive('sbx', ['exec', '-it', this.sandboxName, 'agy'], workspaceRoot);
    }

    return spawnInteractive(
      'sbx',
      [
        'run',
        '--name',
        this.sandboxName,
        '--kit',
        this.sbxKit,
        'antigravity',
        workspaceRoot,
      ],
      workspaceRoot
    );
  }

  async exec(command: string[], options: SandboxExecOptions): Promise<SandboxExecResult> {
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

    args.push(this.sandboxName, ...effectiveCommand);

    return spawnCapture('sbx', args, {
      cwd: options.workspaceRoot,
      stdin: options.stdin,
      timeoutMs: (options.timeoutSeconds ?? 600) * 1000,
    });
  }

  async destroy(): Promise<void> {
    const res = await spawnCapture('sbx', ['rm', this.sandboxName], { timeoutMs: 30_000 });
    if (res.exitCode !== 0) {
      throw new Error(`Failed to remove sbx sandbox "${this.sandboxName}": ${res.stderr}`);
    }
  }
}
