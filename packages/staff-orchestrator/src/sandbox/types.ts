import { spawn } from 'node:child_process';

export interface SandboxHealth {
  ok: boolean;
  provider: 'sbx' | 'docker';
  version?: string;
  sandboxExists?: boolean;
  message: string;
  installInstructions?: string[];
}

export interface SandboxExecOptions {
  workspaceRoot: string;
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

export interface SandboxProvider {
  readonly name: 'sbx' | 'docker';
  checkHealth(workspaceRoot: string): Promise<SandboxHealth>;
  ensureSandbox(workspaceRoot: string): Promise<void>;
  runInteractiveAuth(workspaceRoot: string): Promise<number>;
  exec(command: string[], options: SandboxExecOptions): Promise<SandboxExecResult>;
  destroy(): Promise<void>;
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
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const MAX_NODE_TIMEOUT_MS = 2_147_483_647;
    const effectiveTimeoutMs =
      options.timeoutMs && options.timeoutMs > 0
        ? Math.min(options.timeoutMs, MAX_NODE_TIMEOUT_MS)
        : 0;

    const timer =
      effectiveTimeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill('SIGTERM');
          }, effectiveTimeoutMs)
        : undefined;

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        const timeoutSecs = Math.round(effectiveTimeoutMs / 1000);
        resolve({
          exitCode: 124,
          stdout,
          stderr: `${stderr}\n[sandbox] Command timed out after ${timeoutSecs}s (${effectiveTimeoutMs}ms). Increase roles.<role>.timeoutSeconds in .sdlc/staff.config.json (set 0 for unlimited) or pass --executor-timeout 0.`.trim(),
          durationMs: Date.now() - startedAt,
        });
        return;
      }
      resolve({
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
