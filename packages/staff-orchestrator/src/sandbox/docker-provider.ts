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

export const DOCKER_INSTALL_INSTRUCTIONS = [
  'Install Docker Desktop on Windows (if using provider="docker" instead of "sbx"):',
  '  winget install Docker.DockerDesktop',
  'Build the hardened local agent image:',
  '  docker build -t sdlc-staff-agent:local -f docker/Dockerfile.agent .',
];

export class DockerContainerProvider implements SandboxProvider {
  readonly name = 'docker' as const;
  private readonly image: string;
  private readonly sandboxName: string;

  constructor(config: StaffConfig['sandbox']) {
    this.image = config.dockerImage;
    this.sandboxName = config.sandboxName;
  }

  async checkHealth(_workspaceRoot: string): Promise<SandboxHealth> {
    try {
      const res = await spawnCapture('docker', ['--version'], { timeoutMs: 10_000 });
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
        message: `Docker ready; will run isolated containers from image "${this.image}".`,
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
    const inspect = await spawnCapture('docker', ['image', 'inspect', this.image], {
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
    return spawnInteractive(
      'docker',
      [
        'run',
        '--rm',
        '-it',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '-v',
        `${this.sandboxName}-home:/home/agent`,
        '-v',
        `${workspaceRoot}:/workspace:ro`,
        '-w',
        '/workspace',
        this.image,
        'sh',
      ],
      workspaceRoot
    );
  }

  async exec(command: string[], options: SandboxExecOptions): Promise<SandboxExecResult> {
    await this.ensureSandbox(options.workspaceRoot);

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
      '-v',
      `${this.sandboxName}-home:/home/agent`,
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

    return spawnCapture('docker', args, {
      cwd: options.workspaceRoot,
      stdin: options.stdin,
      timeoutMs: (options.timeoutSeconds ?? 600) * 1000,
    });
  }

  async destroy(): Promise<void> {
    await spawnCapture('docker', ['volume', 'rm', '-f', `${this.sandboxName}-home`], {
      timeoutMs: 15_000,
    });
  }
}
