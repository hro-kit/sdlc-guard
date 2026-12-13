import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { sanitizeTestOutput } from '../security/redactor.js';
import { DiffSourceError, type TestRunResult } from '../types.js';

const MAX_CAPTURE_BYTES = 256 * 1024;
const DEFAULT_TEST_TIMEOUT_MS = 300_000;

/**
 * Bounded 256KB in-memory byte ring buffer so noisy test suites never cause OOM.
 */
class BoundedByteRingBuffer {
  private readonly chunks: Buffer[] = [];
  private totalBytes = 0;

  constructor(private readonly capacityBytes: number = MAX_CAPTURE_BYTES) {}

  append(chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buf.byteLength === 0) {
      return;
    }

    if (buf.byteLength >= this.capacityBytes) {
      this.chunks.length = 0;
      const tailSlice = buf.subarray(buf.byteLength - this.capacityBytes);
      this.chunks.push(tailSlice);
      this.totalBytes = tailSlice.byteLength;
      return;
    }

    this.chunks.push(buf);
    this.totalBytes += buf.byteLength;

    while (this.totalBytes > this.capacityBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.capacityBytes;
      const first = this.chunks[0];
      if (first === undefined) {
        break;
      }
      if (first.byteLength <= overflow) {
        this.chunks.shift();
        this.totalBytes -= first.byteLength;
      } else {
        this.chunks[0] = first.subarray(overflow);
        this.totalBytes -= overflow;
      }
    }
  }

  toUtf8String(): string {
    if (this.chunks.length === 0) {
      return '';
    }
    const merged = Buffer.concat(this.chunks);
    // Skip any leading orphaned UTF-8 continuation bytes (`10xxxxxx`) at slice boundary
    let startOffset = 0;
    while (
      startOffset < merged.byteLength &&
      startOffset < 4 &&
      ((merged[startOffset] ?? 0) & 0xc0) === 0x80
    ) {
      startOffset++;
    }
    return merged.subarray(startOffset).toString('utf8');
  }
}

export interface RunOrResolveTestsOptions {
  cwd?: string;
  testCommand?: string;
  testTimeoutMs?: number;
  ciTestStatus?: 'passed' | 'failed' | 'skipped';
  testLogFile?: string;
  testLogRaw?: string;
  maxTailChars: number;
}

/**
 * Runs an optional local test command with piped stdio (never writing to `process.stdout`),
 * timeout enforcement, and secret redaction, OR resolves injected `--ci-test-status` / log files.
 */
export async function runOrResolveTests(
  options: RunOrResolveTestsOptions
): Promise<TestRunResult> {
  const trimmedCmd = options.testCommand?.trim();

  if (trimmedCmd !== undefined && trimmedCmd.length > 0) {
    const cwd = options.cwd ?? process.cwd();
    const timeoutMs = options.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
    const ring = new BoundedByteRingBuffer(MAX_CAPTURE_BYTES);

    return new Promise<TestRunResult>((resolve) => {
      let timedOut = false;
      let settled = false;
      let sigkillTimer: NodeJS.Timeout | undefined;

      const isPosix = process.platform !== 'win32';
      const child = spawn(trimmedCmd, {
        cwd,
        shell: true,
        detached: isPosix,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const killProcessTree = (signal: NodeJS.Signals): void => {
        if (isPosix && child.pid !== undefined) {
          try {
            process.kill(-child.pid, signal);
            return;
          } catch {
            // Fallback to direct child kill below
          }
        }
        try {
          child.kill(signal);
        } catch {
          // Process may have already exited
        }
      };

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        killProcessTree('SIGTERM');
        sigkillTimer = setTimeout(() => {
          killProcessTree('SIGKILL');
        }, 500);
        sigkillTimer.unref();
      }, timeoutMs);

      child.stdout?.on('data', (chunk: Buffer | string) => {
        ring.append(chunk);
      });

      child.stderr?.on('data', (chunk: Buffer | string) => {
        ring.append(chunk);
      });

      const finish = (exitCode: number | null, spawnErr?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeoutTimer);
        if (sigkillTimer !== undefined) {
          clearTimeout(sigkillTimer);
        }

        if (spawnErr !== undefined) {
          ring.append(`\n[verify-cli] Test runner error: ${spawnErr.message}`);
        }
        if (timedOut) {
          ring.append(
            `\n[verify-cli] Test command timed out after ${timeoutMs}ms.`
          );
        }

        const ciTestStatus: 'passed' | 'failed' =
          !timedOut && spawnErr === undefined && exitCode === 0
            ? 'passed'
            : 'failed';

        const sanitizedTestTail = sanitizeTestOutput(
          ring.toUtf8String(),
          options.maxTailChars
        );

        const res: TestRunResult = {
          ciTestStatus,
          timedOut,
        };
        if (sanitizedTestTail !== undefined) {
          res.sanitizedTestTail = sanitizedTestTail;
        }
        if (exitCode !== null) {
          res.exitCode = exitCode;
        }
        resolve(res);
      };

      child.on('error', (err: Error) => {
        finish(null, err);
      });

      child.on('close', (code: number | null) => {
        finish(code);
      });
    });
  }

  // Injected CI test status path (defaulting cleanly to 'skipped')
  const ciTestStatus = options.ciTestStatus ?? 'skipped';
  let rawLog = options.testLogRaw;

  if (rawLog === undefined && options.testLogFile !== undefined) {
    try {
      const buf = await readFile(options.testLogFile);
      const slice =
        buf.byteLength > MAX_CAPTURE_BYTES
          ? buf.subarray(buf.byteLength - MAX_CAPTURE_BYTES)
          : buf;
      rawLog = slice.toString('utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new DiffSourceError(
        `Failed reading test log file "${options.testLogFile}": ${msg}`
      );
    }
  }

  const sanitizedTestTail =
    rawLog !== undefined
      ? sanitizeTestOutput(rawLog, options.maxTailChars)
      : undefined;

  return sanitizedTestTail !== undefined
    ? { ciTestStatus, sanitizedTestTail }
    : { ciTestStatus };
}
