import { spawn } from 'node:child_process';
import path from 'node:path';

export interface SandboxHealth {
  ok: boolean;
  provider: string;
  version?: string;
  sandboxExists?: boolean;
  message: string;
  installInstructions?: string[];
}

export interface SandboxExecOptions {
  workspaceRoot: string;
  /**
   * Optional workspace-relative subdirectory (strictly confined inside workspaceRoot).
   * Used to run isolated live evaluations inside `.sdlc/tmp/eval-workspaces/...` while
   * reusing the single shared `sbx` or `docker` sandbox mount and auth session.
   */
  workingSubdir?: string;
  readOnlyWorkspace: boolean;
  stdin?: string;
  env?: Record<string, string>;
  timeoutSeconds?: number;
}

export interface SandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface SandboxCapabilities {
  isolatedWorktrees?: boolean;
}

export interface SandboxDestroyOptions {
  /**
   * Workspace root used to resolve workspace-scoped sandbox names.
   */
  workspaceRoot?: string;
  /**
   * When true, also removes shared authentication volumes/state (e.g. Docker `${sandboxName}-home`).
   * Defaults to false so workspace teardown preserves shared OAuth/auth state for other sessions.
   */
  includeAuth?: boolean;
  /**
   * Explicit confirmation required before destructive teardown of shared or static sandboxes.
   */
  force?: boolean;
}

export interface SandboxDestroyResult {
  removedSandboxName?: string;
  removedAuthVolume?: string;
  skippedAuthVolume?: string;
  message: string;
}

export interface SandboxCommandRunner {
  capture: typeof spawnCapture;
  interactive: typeof spawnInteractive;
}

export class SandboxMountMismatchError extends Error {
  override readonly name = 'SandboxMountMismatchError';

  constructor(
    readonly sandboxName: string,
    readonly expectedWorkspace: string,
    readonly mountedWorkspaces: readonly string[],
    message: string
  ) {
    super(message);
  }
}

export class SandboxDestructiveTeardownError extends Error {
  override readonly name = 'SandboxDestructiveTeardownError';

  constructor(message: string) {
    super(message);
  }
}

export interface SandboxProvider {
  readonly name: string;
  readonly capabilities?: SandboxCapabilities;
  resolveSandboxName?(workspaceRoot: string): string;
  checkHealth(workspaceRoot: string): Promise<SandboxHealth>;
  ensureSandbox(workspaceRoot: string): Promise<void>;
  runInteractiveAuth(workspaceRoot: string): Promise<number>;
  exec(command: string[], options: SandboxExecOptions): Promise<SandboxExecResult>;
  destroy(options?: SandboxDestroyOptions): Promise<SandboxDestroyResult | void>;
}

/**
 * Validates that `workingSubdir` is a safe relative POSIX path strictly confined
 * inside `workspaceRoot` with zero `..` traversal or NUL bytes.
 */
export function validateSafeWorkingSubdir(
  workspaceRoot: string,
  workingSubdir: string
): string {
  if (workingSubdir.includes('\0')) {
    throw new Error('Invalid NUL byte in SandboxExecOptions.workingSubdir');
  }
  const trimmed = workingSubdir.trim();
  if (trimmed.length === 0) {
    throw new Error('SandboxExecOptions.workingSubdir must not be empty when specified');
  }
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    throw new Error(
      `Security error: workingSubdir "${workingSubdir}" must be relative to workspaceRoot`
    );
  }

  const posix = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  const segments = posix.split('/');
  if (
    posix.length === 0 ||
    segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')
  ) {
    throw new Error(
      `Security error: workingSubdir "${workingSubdir}" contains invalid traversal segment`
    );
  }

  const rootResolved = path.resolve(workspaceRoot);
  const targetResolved = path.resolve(rootResolved, posix);
  if (
    targetResolved === rootResolved ||
    !targetResolved.startsWith(`${rootResolved}${path.sep}`)
  ) {
    throw new Error(
      `Security error: workingSubdir "${workingSubdir}" escapes workspaceRoot`
    );
  }

  return posix;
}

export async function spawnCapture(
  binary: string,
  args: string[],
  options: {
    cwd?: string;
    stdin?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {}
): Promise<SandboxExecResult> {
  const startedAt = Date.now();
  const MAX_NODE_TIMEOUT_MS = 2_147_483_647;
  const effectiveTimeoutMs =
    options.timeoutMs && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, MAX_NODE_TIMEOUT_MS)
      : 0;
  // On POSIX, spawn timed commands in their own process group so a timeout kills
  // grandchildren (e.g. `node` spawned by `sh -lc`) that would otherwise keep
  // inherited stdout/stderr pipes open and stall the `close` event.
  const useProcessGroup =
    process.platform !== 'win32' && effectiveTimeoutMs > 0;

  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: useProcessGroup,
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let forceSettleTimer: NodeJS.Timeout | undefined;

    const buildTimeoutResult = (): SandboxExecResult => {
      const timeoutSecs = Math.round(effectiveTimeoutMs / 1000);
      return {
        exitCode: 124,
        stdout,
        stderr: `${stderr}\n[sandbox] Command timed out after ${timeoutSecs}s (${effectiveTimeoutMs}ms). Increase roles.<role>.timeoutSeconds in .sdlc/staff.config.json (set 0 for unlimited) or pass --executor-timeout 0.`.trim(),
        durationMs: Date.now() - startedAt,
      };
    };

    const cleanupTimers = (): void => {
      if (timer) clearTimeout(timer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
    };

    const finishResolve = (result: SandboxExecResult): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve(result);
    };

    const finishReject = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(err);
    };

    const killTree = (signal: NodeJS.Signals): void => {
      if (process.platform === 'win32') {
        if (child.pid !== undefined) {
          const tk = spawn(
            'taskkill',
            ['/pid', String(child.pid), '/T', '/F'],
            {
              stdio: 'ignore',
              windowsHide: true,
            }
          );
          tk.on('error', () => undefined);
          tk.unref();
        }
        try {
          child.kill(signal);
        } catch {
          // Process may have already exited
        }
        return;
      }

      if (useProcessGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Fall back to signaling the direct child if group signaling fails
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Process may have already exited
      }
    };

    const timer =
      effectiveTimeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree('SIGTERM');
            forceSettleTimer = setTimeout(() => {
              killTree('SIGKILL');
              child.stdout.destroy();
              child.stderr.destroy();
              child.stdin.destroy();
              child.unref();
              finishResolve(buildTimeoutResult());
            }, 250);
            forceSettleTimer.unref();
          }, effectiveTimeoutMs)
        : undefined;

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.stdin.on('error', () => undefined);

    child.on('error', (err) => {
      finishReject(err);
    });

    child.on('close', (code) => {
      if (timedOut) {
        finishResolve(buildTimeoutResult());
        return;
      }
      finishResolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
      });
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin, 'utf8');
    }
    child.stdin.end();
  });
}

export async function spawnInteractive(
  binary: string,
  args: string[],
  cwd?: string
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd,
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

export const DEFAULT_SANDBOX_COMMAND_RUNNER: SandboxCommandRunner = {
  capture: spawnCapture,
  interactive: spawnInteractive,
};
