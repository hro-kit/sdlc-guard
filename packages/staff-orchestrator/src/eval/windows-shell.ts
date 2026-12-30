import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import type { SandboxExecResult } from '../sandbox/types.js';

export type ChainOperator = ';' | '&&' | '||';

export type WordPart =
  | { readonly kind: 'lit'; readonly text: string }
  | { readonly kind: 'var'; readonly name: string };

export interface ParsedWord {
  readonly parts: readonly WordPart[];
  readonly startsUnquoted: boolean;
}

export interface ParsedSimpleCommand {
  readonly envAssignments: ReadonlyArray<{
    readonly name: string;
    readonly valueParts: readonly WordPart[];
  }>;
  readonly argvWords: readonly ParsedWord[];
}

export interface ParsedPipeline {
  readonly commands: readonly ParsedSimpleCommand[];
}

export interface ParsedListEntry {
  readonly pipeline: ParsedPipeline;
  readonly precededBy?: ChainOperator;
}

export type ParsePosixResult =
  | { readonly kind: 'parsed'; readonly entries: readonly ParsedListEntry[] }
  | { readonly kind: 'empty' }
  | { readonly kind: 'syntax-error'; readonly message: string }
  | { readonly kind: 'fallback'; readonly reason: string };

interface LexWordItem {
  readonly kind: 'word';
  readonly word: ParsedWord;
}

interface LexOpItem {
  readonly kind: 'op';
  readonly op: ';' | '&&' | '||' | '|';
}

type LexItem = LexWordItem | LexOpItem;

type LexResult =
  | { readonly kind: 'ok'; readonly items: readonly LexItem[] }
  | { readonly kind: 'syntax-error'; readonly message: string }
  | { readonly kind: 'fallback'; readonly reason: string };

const MAX_NODE_TIMEOUT_MS = 2_147_483_647;
const FORBIDDEN_AGENT_ERROR =
  'Security violation: LocalFixtureSandbox refuses to execute live LLM agent binaries outside an isolated sbx/Docker sandbox.';

const FORBIDDEN_AGENT_BASENAMES = new Set([
  'agy',
  'claude',
  'codex',
  'gemini',
  'opencode',
  'copilot',
  'cursor-agent',
]);

export function isForbiddenAgentBinary(bin: string | undefined): boolean {
  if (!bin) {
    return false;
  }
  const base = path.win32.basename(bin).toLowerCase();
  const stem = base.replace(/\.(exe|cmd|bat)$/, '');
  return FORBIDDEN_AGENT_BASENAMES.has(stem);
}

/**
 * Extracts the script argument from POSIX shell invocations like
 * `['sh', '-lc', cmd]`, `['sh', '-c', cmd]`, `['/bin/sh', '-lc', cmd]`,
 * or `['sh', '-l', '-c', cmd]`.
 */
export function extractPosixShellCommand(
  command: readonly string[]
): string | undefined {
  if (command.length < 3 || command.length > 4) {
    return undefined;
  }
  const bin = command[0];
  if (
    bin !== 'sh' &&
    bin !== '/bin/sh' &&
    bin !== 'bash' &&
    bin !== '/bin/bash'
  ) {
    return undefined;
  }

  if (command.length === 3) {
    const flag = command[1];
    const script = command[2];
    if (
      (flag === '-c' || flag === '-lc' || flag === '-cl') &&
      script !== undefined
    ) {
      return script;
    }
    return undefined;
  }

  const flag1 = command[1];
  const flag2 = command[2];
  const script = command[3];
  if (flag1 === '-l' && flag2 === '-c' && script !== undefined) {
    return script;
  }
  return undefined;
}

function isIdentStart(ch: string): boolean {
  return (
    (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_'
  );
}

function isIdentChar(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function pushLit(parts: WordPart[], text: string): void {
  if (text.length === 0) return;
  const last = parts[parts.length - 1];
  if (last && last.kind === 'lit') {
    parts[parts.length - 1] = { kind: 'lit', text: last.text + text };
  } else {
    parts.push({ kind: 'lit', text });
  }
}

function lexPosixScript(script: string): LexResult {
  const items: LexItem[] = [];
  let i = 0;
  const n = script.length;

  const pushSep = (op: ';' | '&&' | '||' | '|'): void => {
    items.push({ kind: 'op', op });
  };

  while (i < n) {
    const ch = script[i]!;

    // Horizontal whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }

    // Newline acts as command separator
    if (ch === '\n') {
      pushSep(';');
      i += 1;
      continue;
    }

    // Comment at start of word
    if (ch === '#') {
      while (i < n && script[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // Operators
    if (ch === ';') {
      pushSep(';');
      i += 1;
      continue;
    }
    if (ch === '&') {
      if (script[i + 1] === '&') {
        pushSep('&&');
        i += 2;
        continue;
      }
      return { kind: 'fallback', reason: 'background operator &' };
    }
    if (ch === '|') {
      if (script[i + 1] === '|') {
        pushSep('||');
        i += 2;
        continue;
      }
      pushSep('|');
      i += 1;
      continue;
    }
    if (ch === '>' || ch === '<') {
      return { kind: 'fallback', reason: 'I/O redirection' };
    }
    if (ch === '(' || ch === ')') {
      return { kind: 'fallback', reason: 'subshell grouping' };
    }

    // Parse a word (potentially concatenating adjacent quoted/unquoted segments)
    const parts: WordPart[] = [];
    const startsUnquoted = ch !== "'" && ch !== '"';

    while (i < n) {
      const c = script[i]!;

      if (
        c === ' ' ||
        c === '\t' ||
        c === '\r' ||
        c === '\n' ||
        c === ';' ||
        c === '&' ||
        c === '|'
      ) {
        break;
      }

      if (c === '>' || c === '<') {
        return { kind: 'fallback', reason: 'I/O redirection' };
      }
      if (c === '(' || c === ')') {
        return { kind: 'fallback', reason: 'subshell grouping' };
      }
      if (c === '`') {
        return { kind: 'fallback', reason: 'backtick command substitution' };
      }

      if (c === "'") {
        // Single-quoted literal segment
        i += 1;
        const start = i;
        while (i < n && script[i] !== "'") {
          i += 1;
        }
        if (i >= n) {
          return {
            kind: 'syntax-error',
            message: 'Unterminated single quote in shell command.',
          };
        }
        pushLit(parts, script.slice(start, i));
        i += 1; // skip closing '
        continue;
      }

      if (c === '"') {
        // Double-quoted segment
        i += 1;
        let closed = false;
        while (i < n) {
          const dc = script[i]!;
          if (dc === '"') {
            i += 1;
            closed = true;
            break;
          }
          if (dc === '`') {
            return {
              kind: 'fallback',
              reason: 'backtick command substitution',
            };
          }
          if (dc === '\\') {
            const next = script[i + 1];
            if (next === undefined) {
              pushLit(parts, '\\');
              i += 1;
            } else if (next === '\n') {
              i += 2; // line continuation
            } else if (
              next === '"' ||
              next === '\\' ||
              next === '$' ||
              next === '`'
            ) {
              pushLit(parts, next);
              i += 2;
            } else {
              pushLit(parts, '\\' + next);
              i += 2;
            }
            continue;
          }
          if (dc === '$') {
            const next = script[i + 1];
            if (next === '(') {
              return {
                kind: 'fallback',
                reason: 'command substitution $(...)',
              };
            }
            if (next === '{') {
              const closeIdx = script.indexOf('}', i + 2);
              if (closeIdx === -1) {
                return {
                  kind: 'syntax-error',
                  message: 'Unterminated ${...} expansion in shell command.',
                };
              }
              const varName = script.slice(i + 2, closeIdx);
              if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) {
                return {
                  kind: 'fallback',
                  reason: `complex parameter expansion \${${varName}}`,
                };
              }
              parts.push({ kind: 'var', name: varName });
              i = closeIdx + 1;
              continue;
            }
            if (next !== undefined && isIdentStart(next)) {
              let end = i + 2;
              while (end < n && isIdentChar(script[end]!)) {
                end += 1;
              }
              parts.push({ kind: 'var', name: script.slice(i + 1, end) });
              i = end;
              continue;
            }
            if (
              next !== undefined &&
              (next === '?' || next === '$' || next === '#' || next === '@' || next === '*' || (next >= '0' && next <= '9'))
            ) {
              return {
                kind: 'fallback',
                reason: `special parameter $${next}`,
              };
            }
            pushLit(parts, '$');
            i += 1;
            continue;
          }
          pushLit(parts, dc);
          i += 1;
        }
        if (!closed) {
          return {
            kind: 'syntax-error',
            message: 'Unterminated double quote in shell command.',
          };
        }
        continue;
      }

      if (c === '\\') {
        const next = script[i + 1];
        if (next === undefined) {
          pushLit(parts, '\\');
          i += 1;
        } else if (next === '\n') {
          i += 2;
        } else {
          pushLit(parts, next);
          i += 2;
        }
        continue;
      }

      if (c === '$') {
        const next = script[i + 1];
        if (next === '(') {
          return { kind: 'fallback', reason: 'command substitution $(...)' };
        }
        if (next === '{') {
          const closeIdx = script.indexOf('}', i + 2);
          if (closeIdx === -1) {
            return {
              kind: 'syntax-error',
              message: 'Unterminated ${...} expansion in shell command.',
            };
          }
          const varName = script.slice(i + 2, closeIdx);
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) {
            return {
              kind: 'fallback',
              reason: `complex parameter expansion \${${varName}}`,
            };
          }
          parts.push({ kind: 'var', name: varName });
          i = closeIdx + 1;
          continue;
        }
        if (next !== undefined && isIdentStart(next)) {
          let end = i + 2;
          while (end < n && isIdentChar(script[end]!)) {
            end += 1;
          }
          parts.push({ kind: 'var', name: script.slice(i + 1, end) });
          i = end;
          continue;
        }
        if (
          next !== undefined &&
          (next === '?' || next === '$' || next === '#' || next === '@' || next === '*' || (next >= '0' && next <= '9'))
        ) {
          return {
            kind: 'fallback',
            reason: `special parameter $${next}`,
          };
        }
        pushLit(parts, '$');
        i += 1;
        continue;
      }

      pushLit(parts, c);
      i += 1;
    }

    items.push({
      kind: 'word',
      word: { parts, startsUnquoted },
    });
  }

  return { kind: 'ok', items };
}

function tryParseEnvAssignmentWord(
  word: ParsedWord
): { name: string; valueParts: WordPart[] } | undefined {
  if (!word.startsUnquoted || word.parts.length === 0) {
    return undefined;
  }
  const first = word.parts[0]!;
  if (first.kind !== 'lit') {
    return undefined;
  }
  const eqIdx = first.text.indexOf('=');
  if (eqIdx <= 0) {
    return undefined;
  }
  const name = first.text.slice(0, eqIdx);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    return undefined;
  }
  const restFirst = first.text.slice(eqIdx + 1);
  const valueParts: WordPart[] = [];
  if (restFirst.length > 0) {
    valueParts.push({ kind: 'lit', text: restFirst });
  }
  for (let idx = 1; idx < word.parts.length; idx += 1) {
    valueParts.push(word.parts[idx]!);
  }
  return { name, valueParts };
}

function buildSimpleCommand(words: readonly ParsedWord[]): ParsedSimpleCommand {
  const envAssignments: Array<{ name: string; valueParts: WordPart[] }> = [];
  let idx = 0;
  while (idx < words.length) {
    const parsedAssign = tryParseEnvAssignmentWord(words[idx]!);
    if (!parsedAssign) {
      break;
    }
    envAssignments.push(parsedAssign);
    idx += 1;
  }
  return {
    envAssignments,
    argvWords: words.slice(idx),
  };
}

/**
 * Parses a POSIX shell command string into a list of pipelines joined by `;`, `&&`, `||`.
 * Returns `fallback` when complex shell features (redirections, subshells, command substitution)
 * are encountered so the Windows runner can delegate to `cmd.exe`.
 */
export function parsePosixCommandList(script: string): ParsePosixResult {
  const lexed = lexPosixScript(script);
  if (lexed.kind !== 'ok') {
    return lexed;
  }

  const items = lexed.items;
  if (items.length === 0) {
    return { kind: 'empty' };
  }

  const entries: ParsedListEntry[] = [];
  let currentPipelineCommands: ParsedSimpleCommand[] = [];
  let currentWords: ParsedWord[] = [];
  let pendingChainOp: ChainOperator | undefined;
  let expectingPipeCommand = false;

  const flushSimpleCommand = (): boolean => {
    if (currentWords.length === 0) {
      return false;
    }
    currentPipelineCommands.push(buildSimpleCommand(currentWords));
    currentWords = [];
    expectingPipeCommand = false;
    return true;
  };

  for (const item of items) {
    if (item.kind === 'word') {
      currentWords.push(item.word);
      continue;
    }

    if (item.op === '|') {
      if (!flushSimpleCommand()) {
        return {
          kind: 'syntax-error',
          message: 'Unexpected "|" operator with no preceding command.',
        };
      }
      expectingPipeCommand = true;
      continue;
    }

    // Chain operators: ';', '&&', '||'
    const hadCommand = flushSimpleCommand();
    if (expectingPipeCommand) {
      return {
        kind: 'syntax-error',
        message: `Unexpected "${item.op}" after pipe "|".`,
      };
    }

    if (!hadCommand && currentPipelineCommands.length === 0) {
      if (item.op === ';') {
        // Skip redundant/leading newlines or semicolons only if no pending &&/||
        if (pendingChainOp === '&&' || pendingChainOp === '||') {
          return {
            kind: 'syntax-error',
            message: `Unexpected ";" after "${pendingChainOp}".`,
          };
        }
        continue;
      }
      return {
        kind: 'syntax-error',
        message: `Unexpected "${item.op}" operator.`,
      };
    }

    entries.push({
      pipeline: { commands: currentPipelineCommands },
      ...(pendingChainOp !== undefined ? { precededBy: pendingChainOp } : {}),
    });
    currentPipelineCommands = [];
    pendingChainOp = item.op;
  }

  const hadFinal = flushSimpleCommand();
  if (expectingPipeCommand) {
    return {
      kind: 'syntax-error',
      message: 'Unexpected end of command after pipe "|".',
    };
  }
  if (hadFinal || currentPipelineCommands.length > 0) {
    entries.push({
      pipeline: { commands: currentPipelineCommands },
      ...(pendingChainOp !== undefined ? { precededBy: pendingChainOp } : {}),
    });
  } else if (pendingChainOp === '&&' || pendingChainOp === '||') {
    return {
      kind: 'syntax-error',
      message: `Unexpected end of command after "${pendingChainOp}".`,
    };
  }

  if (entries.length === 0) {
    return { kind: 'empty' };
  }

  return { kind: 'parsed', entries };
}

function expandParts(
  parts: readonly WordPart[],
  env: NodeJS.ProcessEnv
): string {
  let out = '';
  for (const p of parts) {
    if (p.kind === 'lit') {
      out += p.text;
    } else {
      out += env[p.name] ?? '';
    }
  }
  return out;
}

/**
 * Quotes a single argv element for Windows `cmd.exe /d /s /c` fallback execution.
 */
export function quoteArgForCmd(arg: string, isCommandName = false): string {
  const normalized =
    isCommandName && arg.includes('/') ? arg.replace(/\//g, '\\') : arg;
  if (normalized.length === 0) {
    return '""';
  }
  if (/^[A-Za-z0-9_./\\:@=+-]+$/.test(normalized)) {
    return normalized;
  }
  const escaped = normalized
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * Translates simple POSIX single-quoted strings and unquoted `;` separators into
 * `cmd.exe`-compatible double-quoted strings and `&` separators for fallback commands
 * (such as commands containing redirections like `2>&1` or `> out.txt`).
 */
export function translatePosixForCmdFallback(script: string): string {
  let out = '';
  let i = 0;
  const n = script.length;

  while (i < n) {
    const ch = script[i]!;
    if (ch === '"') {
      out += '"';
      i += 1;
      while (i < n) {
        const dc = script[i]!;
        out += dc;
        i += 1;
        if (dc === '\\' && i < n) {
          out += script[i]!;
          i += 1;
        } else if (dc === '"') {
          break;
        }
      }
      continue;
    }

    if (ch === "'") {
      i += 1;
      const start = i;
      while (i < n && script[i] !== "'") {
        i += 1;
      }
      const content = script.slice(start, i);
      if (i < n) {
        i += 1; // skip closing '
      }
      const escaped = content
        .replace(/(\\*)"/g, '$1$1\\"')
        .replace(/(\\+)$/, '$1$1');
      out += `"${escaped}"`;
      continue;
    }

    if (ch === ';') {
      out += '&';
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function buildTimeoutResult(
  stdout: string,
  stderr: string,
  effectiveTimeoutMs: number,
  startedAt: number
): SandboxExecResult {
  const timeoutSecs = Math.round(effectiveTimeoutMs / 1000);
  return {
    exitCode: 124,
    stdout,
    stderr: `${stderr}\n[sandbox] Command timed out after ${timeoutSecs}s (${effectiveTimeoutMs}ms). Increase roles.<role>.timeoutSeconds in .sdlc/staff.config.json (set 0 for unlimited) or pass --executor-timeout 0.`.trim(),
    durationMs: Date.now() - startedAt,
  };
}

interface SpawnLowLevelResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnErrorCode?: string;
  readonly spawnErrorMessage?: string;
}

function spawnWindowsProcess(
  commandOrBinary: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdin?: string;
    timeoutMs: number;
    useShell: boolean;
  }
): Promise<SpawnLowLevelResult> {
  return new Promise((resolve) => {
    const child = options.useShell
      ? spawn(commandOrBinary, {
          cwd: options.cwd,
          env: options.env,
          shell: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      : spawn(commandOrBinary, [...args], {
          cwd: options.cwd,
          env: options.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let forceSettleTimer: NodeJS.Timeout | undefined;

    const effectiveTimeoutMs =
      options.timeoutMs > 0
        ? Math.min(options.timeoutMs, MAX_NODE_TIMEOUT_MS)
        : 0;

    const finish = (res: SpawnLowLevelResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      resolve(res);
    };

    const timer =
      effectiveTimeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            if (options.useShell && child.pid !== undefined) {
              const tk = spawn(
                'taskkill',
                ['/pid', String(child.pid), '/T', '/F'],
                { stdio: 'ignore', windowsHide: true }
              );
              tk.on('error', () => undefined);
              tk.unref();
            }
            try {
              child.kill('SIGTERM');
            } catch {
              // Child may have already exited
            }
            // In restricted Windows sandboxes, an orphaned grandchild of cmd.exe can
            // hold inherited stdio pipes open after cmd.exe terminates; settle promptly.
            forceSettleTimer = setTimeout(() => {
              child.stdout?.destroy();
              child.stderr?.destroy();
              child.unref();
              finish({
                exitCode: 124,
                stdout,
                stderr,
                timedOut: true,
              });
            }, 250);
            forceSettleTimer.unref();
          }, effectiveTimeoutMs)
        : undefined;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({
        exitCode: 127,
        stdout,
        stderr,
        timedOut,
        spawnErrorCode: err.code,
        spawnErrorMessage: err.message,
      });
    });

    child.on('close', (code) => {
      finish({
        exitCode: timedOut ? 124 : (code ?? 1),
        stdout,
        stderr,
        timedOut,
      });
    });

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.write(options.stdin, 'utf8');
    }
    child.stdin?.end();
  });
}

function isConfinedPath(confineRoot: string, candidatePath: string): boolean {
  const rootResolved = path.resolve(confineRoot);
  const targetResolved = path.resolve(candidatePath);
  const rel = path.relative(rootResolved, targetResolved);
  if (rel === '') {
    return true;
  }
  return (
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

export interface ExecuteWindowsShellOptions {
  readonly cwd: string;
  readonly confineRoot?: string;
  readonly stdin?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

/**
 * Portably executes POSIX `sh -lc` / `sh -c` command strings on Windows without
 * requiring `sh.exe` or Git Bash. Directly spawns Node and native binaries with
 * accurate POSIX quoting, supports `&&`, `||`, `;`, `|`, inline env vars, and
 * common builtins (`echo`, `true`, `false`, `exit`, `pwd`, confined `cd`), and
 * falls back to `cmd.exe` for `.cmd` shims or complex shell redirections.
 */
export async function executePosixShellOnWindows(
  script: string,
  options: ExecuteWindowsShellOptions
): Promise<SandboxExecResult> {
  const startedAt = Date.now();
  const totalTimeoutMs =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, MAX_NODE_TIMEOUT_MS)
      : 0;
  const deadlineMs = totalTimeoutMs > 0 ? startedAt + totalTimeoutMs : undefined;
  const confineRoot = path.resolve(options.confineRoot ?? options.cwd);

  const remainingTimeoutMs = (): number => {
    if (deadlineMs === undefined) return 0;
    return Math.max(0, deadlineMs - Date.now());
  };

  if (script.includes('sandbox-api-worker.js')) {
    throw new Error(FORBIDDEN_AGENT_ERROR);
  }

  const parsed = parsePosixCommandList(script);
  if (parsed.kind === 'empty') {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      durationMs: Date.now() - startedAt,
    };
  }

  if (parsed.kind === 'syntax-error') {
    return {
      exitCode: 2,
      stdout: '',
      stderr: `[local-fixture-sandbox] Shell syntax error: ${parsed.message}`,
      durationMs: Date.now() - startedAt,
    };
  }

  if (parsed.kind === 'fallback') {
    const cmdLine = translatePosixForCmdFallback(script);
    const res = await spawnWindowsProcess(cmdLine, [], {
      cwd: options.cwd,
      env: options.env,
      stdin: options.stdin,
      timeoutMs: totalTimeoutMs,
      useShell: true,
    });
    if (res.timedOut) {
      return buildTimeoutResult(
        res.stdout,
        res.stderr,
        totalTimeoutMs,
        startedAt
      );
    }
    if (res.spawnErrorMessage !== undefined) {
      return {
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr
          ? `${res.stderr}\n${res.spawnErrorMessage}`
          : res.spawnErrorMessage,
        durationMs: Date.now() - startedAt,
      };
    }
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: Date.now() - startedAt,
    };
  }

  const shellEnv: NodeJS.ProcessEnv = { ...options.env };
  let currentCwd = path.resolve(options.cwd);
  let totalStdout = '';
  let totalStderr = '';
  let lastExitCode = 0;
  let stdinAvailable = options.stdin;

  const runSingleStage = async (
    cmd: ParsedSimpleCommand,
    stageStdin: string | undefined,
    allowStateMutation: boolean
  ): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    shouldExit?: boolean;
  }> => {
    const stageEnv: NodeJS.ProcessEnv = { ...shellEnv };
    for (const assign of cmd.envAssignments) {
      stageEnv[assign.name] = expandParts(assign.valueParts, shellEnv);
    }

    const argv = cmd.argvWords.map((w) => expandParts(w.parts, shellEnv));
    if (argv.length === 0) {
      if (allowStateMutation) {
        for (const assign of cmd.envAssignments) {
          shellEnv[assign.name] = stageEnv[assign.name];
        }
      }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    }

    const bin = argv[0]!;
    const args = argv.slice(1);

    if (
      isForbiddenAgentBinary(bin) ||
      argv.some((a) => a.includes('sandbox-api-worker.js'))
    ) {
      throw new Error(FORBIDDEN_AGENT_ERROR);
    }

    // POSIX builtins
    if (bin === 'true' || bin === ':') {
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    }
    if (bin === 'false') {
      return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
    }
    if (bin === 'exit') {
      const code =
        args[0] !== undefined && /^-?\d+$/.test(args[0])
          ? Number.parseInt(args[0], 10) & 0xff
          : lastExitCode;
      return {
        exitCode: code,
        stdout: '',
        stderr: '',
        timedOut: false,
        shouldExit: true,
      };
    }
    if (bin === 'echo') {
      let noNewline = false;
      let startIdx = 0;
      if (args[0] === '-n') {
        noNewline = true;
        startIdx = 1;
      }
      const text = args.slice(startIdx).join(' ') + (noNewline ? '' : '\n');
      return { exitCode: 0, stdout: text, stderr: '', timedOut: false };
    }
    if (bin === 'pwd') {
      return {
        exitCode: 0,
        stdout: `${currentCwd}\n`,
        stderr: '',
        timedOut: false,
      };
    }
    if (bin === 'cd') {
      const targetArg = args[0] ?? confineRoot;
      const targetDir = path.resolve(currentCwd, targetArg);
      if (!isConfinedPath(confineRoot, targetDir)) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `Security error: cd "${targetArg}" escapes confined workspace root.\n`,
          timedOut: false,
        };
      }
      try {
        if (!statSync(targetDir).isDirectory()) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `cd: not a directory: ${targetArg}\n`,
            timedOut: false,
          };
        }
      } catch {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `cd: no such file or directory: ${targetArg}\n`,
          timedOut: false,
        };
      }
      if (allowStateMutation) {
        currentCwd = targetDir;
      }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    }

    const remMs = remainingTimeoutMs();
    if (deadlineMs !== undefined && remMs <= 0) {
      return { exitCode: 124, stdout: '', stderr: '', timedOut: true };
    }

    const resolvedBin =
      bin === 'node' || bin === 'node.exe' ? process.execPath : bin;

    const directRes = await spawnWindowsProcess(resolvedBin, args, {
      cwd: currentCwd,
      env: stageEnv,
      stdin: stageStdin,
      timeoutMs: remMs,
      useShell: false,
    });

    if (directRes.timedOut) {
      return {
        exitCode: 124,
        stdout: directRes.stdout,
        stderr: directRes.stderr,
        timedOut: true,
      };
    }

    // On Windows, .cmd/.bat shims (e.g., pnpm) and cmd.exe builtins (e.g., dir, findstr)
    // fail direct spawn with ENOENT or EINVAL; retry those via cmd.exe shell.
    if (
      directRes.spawnErrorCode === 'ENOENT' ||
      directRes.spawnErrorCode === 'EINVAL'
    ) {
      const fallbackRemMs = remainingTimeoutMs();
      if (deadlineMs !== undefined && fallbackRemMs <= 0) {
        return { exitCode: 124, stdout: '', stderr: '', timedOut: true };
      }
      const cmdLine = [
        quoteArgForCmd(bin, true),
        ...args.map((a) => quoteArgForCmd(a, false)),
      ].join(' ');
      const shellRes = await spawnWindowsProcess(cmdLine, [], {
        cwd: currentCwd,
        env: stageEnv,
        stdin: stageStdin,
        timeoutMs: fallbackRemMs,
        useShell: true,
      });
      return {
        exitCode: shellRes.exitCode,
        stdout: shellRes.stdout,
        stderr: shellRes.stderr,
        timedOut: shellRes.timedOut,
      };
    }

    if (directRes.spawnErrorMessage !== undefined) {
      return {
        exitCode: directRes.exitCode,
        stdout: directRes.stdout,
        stderr: directRes.stderr
          ? `${directRes.stderr}\n${directRes.spawnErrorMessage}`
          : directRes.spawnErrorMessage,
        timedOut: false,
      };
    }

    return {
      exitCode: directRes.exitCode,
      stdout: directRes.stdout,
      stderr: directRes.stderr,
      timedOut: false,
    };
  };

  for (const entry of parsed.entries) {
    if (entry.precededBy === '&&' && lastExitCode !== 0) {
      continue;
    }
    if (entry.precededBy === '||' && lastExitCode === 0) {
      continue;
    }

    if (deadlineMs !== undefined && remainingTimeoutMs() <= 0) {
      return buildTimeoutResult(
        totalStdout,
        totalStderr,
        totalTimeoutMs,
        startedAt
      );
    }

    const stages = entry.pipeline.commands;
    if (stages.length === 1) {
      const res = await runSingleStage(stages[0]!, stdinAvailable, true);
      stdinAvailable = undefined;
      totalStdout += res.stdout;
      totalStderr += res.stderr;
      if (res.timedOut) {
        return buildTimeoutResult(
          totalStdout,
          totalStderr,
          totalTimeoutMs,
          startedAt
        );
      }
      lastExitCode = res.exitCode;
      if (res.shouldExit) {
        break;
      }
    } else {
      let pipeInput = stdinAvailable;
      stdinAvailable = undefined;
      let stageStdout = '';
      for (const stage of stages) {
        const res = await runSingleStage(stage, pipeInput, false);
        totalStderr += res.stderr;
        if (res.timedOut) {
          totalStdout += res.stdout;
          return buildTimeoutResult(
            totalStdout,
            totalStderr,
            totalTimeoutMs,
            startedAt
          );
        }
        stageStdout = res.stdout;
        pipeInput = stageStdout;
        lastExitCode = res.exitCode;
      }
      totalStdout += stageStdout;
    }
  }

  return {
    exitCode: lastExitCode,
    stdout: totalStdout,
    stderr: totalStderr,
    durationMs: Date.now() - startedAt,
  };
}
