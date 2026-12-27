import { execFile } from 'node:child_process';
import { lstat, open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { matchAnyGlob, normalizeRepoPath } from '../engine/glob.js';
import { unquoteGitPath } from './diff-parser.js';
import {
  CliUsageError,
  DiffSourceError,
  type DiffSourceInput,
} from '../types.js';

const execFileAsync = promisify(execFile);

/** Well-known Git empty tree object hashes (SHA-1 and SHA-256) */
const GIT_EMPTY_TREE_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const GIT_EMPTY_TREE_SHA256 =
  '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';

async function getEmptyTreeHash(cwd: string): Promise<string> {
  try {
    const { stdout } = await runGitReadOnly(
      cwd,
      ['rev-parse', '--show-object-format'],
      64 * 1024
    );
    if (stdout.trim() === 'sha256') {
      return GIT_EMPTY_TREE_SHA256;
    }
  } catch {
    // Fall back to SHA-1 on older git versions without --show-object-format
  }
  return GIT_EMPTY_TREE_SHA1;
}

const AUTO_BASE_CANDIDATES: readonly string[] = [
  'origin/main',
  'main',
  'origin/master',
  'master',
  'HEAD~1',
] as const;

const CONTROL_OR_WHITESPACE_RE = /[\s\x00-\x1f\x7f]/;

/**
 * Guards git ref arguments against option injection (`--output=...`), empty refs,
 * whitespace, and control characters before invoking `execFile('git', ...)`.
 */
export function assertSafeGitRef(ref: string, flagName: string): void {
  if (ref.length === 0) {
    throw new CliUsageError(`Git ref for ${flagName} must not be empty.`);
  }
  if (ref.startsWith('-')) {
    throw new CliUsageError(
      `Invalid git ref "${ref}" for ${flagName}: refs must not start with "-".`
    );
  }
  if (CONTROL_OR_WHITESPACE_RE.test(ref)) {
    throw new CliUsageError(
      `Invalid git ref for ${flagName}: refs must not contain whitespace or control characters.`
    );
  }
}

async function runGitReadOnly(
  cwd: string,
  args: readonly string[],
  maxBufferBytes: number
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync('git', [...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: maxBufferBytes,
    windowsHide: true,
  });
  return { stdout, stderr };
}

async function gitRefExists(cwd: string, ref: string): Promise<boolean> {
  try {
    await runGitReadOnly(
      cwd,
      ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
      64 * 1024
    );
    return true;
  } catch {
    return false;
  }
}

async function getCurrentBranchName(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await runGitReadOnly(
      cwd,
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      64 * 1024
    );
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

async function detectBaseRef(cwd: string): Promise<{
  base: string;
  useTwoDotOnly: boolean;
}> {
  const currentBranch = await getCurrentBranchName(cwd);

  for (const candidate of AUTO_BASE_CANDIDATES) {
    // When running directly on local `main` or `master` without an explicit --base,
    // skip comparing the local branch against itself so fallback checks HEAD~1.
    if (
      (candidate === 'main' || candidate === 'master') &&
      currentBranch === candidate
    ) {
      continue;
    }
    if (await gitRefExists(cwd, candidate)) {
      return { base: candidate, useTwoDotOnly: false };
    }
  }

  return { base: await getEmptyTreeHash(cwd), useTwoDotOnly: true };
}

function isMaxBufferError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    return (err as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
  }
  return false;
}

function extractExecStderr(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const maybeStderr = (err as { stderr?: unknown }).stderr;
    if (typeof maybeStderr === 'string' && maybeStderr.trim().length > 0) {
      return maybeStderr.trim();
    }
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reads a readable stream (such as `process.stdin`) up to `maxBytes` UTF-8 bytes.
 */
export async function readStreamWithLimit(
  stream: NodeJS.ReadableStream,
  maxBytes: number
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      if ('destroy' in stream && typeof stream.destroy === 'function') {
        stream.destroy();
      }
      reject(err);
    };

    stream.on('data', (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        fail(
          new DiffSourceError(
            `Diff input from stream exceeded maxDiffBytes limit (${maxBytes} bytes).`
          )
        );
        return;
      }
      chunks.push(buf);
    });

    stream.on('error', (err: Error) => {
      fail(
        new DiffSourceError(`Failed reading diff stream: ${err.message}`)
      );
    });

    stream.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

function formatGitDiffHeaderPath(side: 'a' | 'b', relPath: string): string {
  const full = `${side}/${relPath}`;
  if (/["\\\n\r\t]/.test(relPath)) {
    const escaped = full
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t');
    return `"${escaped}"`;
  }
  return full;
}

function extractDiffBlockPath(blockHeaderLine: string): string | undefined {
  if (!blockHeaderLine.startsWith('diff --git ')) {
    return undefined;
  }
  const rest = blockHeaderLine.slice('diff --git '.length).trim();
  const bMarkerIdx = rest.lastIndexOf(' b/');
  if (bMarkerIdx !== -1) {
    return normalizeRepoPath(unquoteGitPath(rest.slice(bMarkerIdx + 3)));
  }
  if (rest.endsWith('"')) {
    const quoteSplit = rest.indexOf(' "');
    if (quoteSplit !== -1) {
      const unquoted = unquoteGitPath(rest.slice(quoteSplit + 1));
      return normalizeRepoPath(
        unquoted.startsWith('b/') ? unquoted.slice(2) : unquoted
      );
    }
  }
  return undefined;
}

function filterRawDiffSections(
  rawDiff: string,
  excludePaths: readonly string[]
): string {
  if (excludePaths.length === 0 || rawDiff.length === 0) {
    return rawDiff;
  }
  const chunks = rawDiff.split(/(?=^diff --git )/m);
  const kept: string[] = [];
  for (const chunk of chunks) {
    if (chunk.length === 0) continue;
    const firstNewline = chunk.indexOf('\n');
    const headerLine =
      firstNewline === -1 ? chunk : chunk.slice(0, firstNewline);
    const filePath = extractDiffBlockPath(headerLine);
    if (filePath !== undefined && matchAnyGlob(filePath, excludePaths)) {
      continue;
    }
    kept.push(chunk);
  }
  return kept.join('');
}

async function isFileBinarySample(
  absPath: string,
  fileSize: number
): Promise<boolean> {
  if (fileSize === 0) {
    return false;
  }
  const sampleLen = Math.min(fileSize, 8192);
  const fh = await open(absPath, 'r');
  try {
    const buf = Buffer.alloc(sampleLen);
    const { bytesRead } = await fh.read(buf, 0, sampleLen, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) {
        return true;
      }
    }
    return false;
  } finally {
    await fh.close();
  }
}

async function resolveWorkingTreeDiff(
  source: Extract<DiffSourceInput, { kind: 'working-tree' }>,
  maxDiffBytes: number
): Promise<string> {
  if (source.base !== undefined) {
    assertSafeGitRef(source.base, '--base');
  }

  let topLevel: string;
  try {
    const { stdout } = await runGitReadOnly(
      source.cwd,
      ['rev-parse', '--show-toplevel'],
      64 * 1024
    );
    topLevel = stdout.trim() || source.cwd;
  } catch (err) {
    throw new DiffSourceError(
      `Directory "${source.cwd}" is not a valid git repository: ${extractExecStderr(err)}`
    );
  }

  let baseRef: string;
  if (source.base !== undefined) {
    const isEmptyTree =
      source.base === GIT_EMPTY_TREE_SHA1 ||
      source.base === GIT_EMPTY_TREE_SHA256;
    if (!isEmptyTree && !(await gitRefExists(source.cwd, source.base))) {
      throw new DiffSourceError(
        `Git base ref "${source.base}" could not be resolved in "${source.cwd}".`
      );
    }
    baseRef = source.base;
  } else if (await gitRefExists(source.cwd, 'HEAD')) {
    baseRef = 'HEAD';
  } else {
    baseRef = await getEmptyTreeHash(source.cwd);
  }

  const excludePaths = source.excludePaths ?? ['.sdlc/**'];
  const execMaxBuffer = maxDiffBytes + 65536;

  let trackedDiff: string;
  try {
    const { stdout } = await runGitReadOnly(
      topLevel,
      [
        'diff',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--unified=3',
        '-M',
        baseRef,
        '--',
      ],
      execMaxBuffer
    );
    trackedDiff = filterRawDiffSections(stdout, excludePaths);
  } catch (err) {
    if (isMaxBufferError(err)) {
      throw new DiffSourceError(
        `Working-tree git diff output exceeded maxDiffBytes (${maxDiffBytes} bytes).`
      );
    }
    throw new DiffSourceError(
      `Failed running working-tree git diff against "${baseRef}": ${extractExecStderr(err)}`
    );
  }

  let totalBytes = Buffer.byteLength(trackedDiff, 'utf8');
  if (totalBytes > maxDiffBytes) {
    throw new DiffSourceError(
      `Working-tree git diff output (${totalBytes} bytes) exceeded maxDiffBytes (${maxDiffBytes} bytes).`
    );
  }

  if (source.includeUntracked === false) {
    return trackedDiff;
  }

  let rawUntrackedList: string;
  try {
    const { stdout } = await runGitReadOnly(
      topLevel,
      ['ls-files', '--full-name', '--others', '--exclude-standard', '-z'],
      4 * 1024 * 1024
    );
    rawUntrackedList = stdout;
  } catch (err) {
    throw new DiffSourceError(
      `Failed listing untracked working-tree files: ${extractExecStderr(err)}`
    );
  }

  const untrackedPaths = rawUntrackedList
    .split('\0')
    .map((entry) => normalizeRepoPath(entry))
    .filter((entry) => entry.length > 0 && !matchAnyGlob(entry, excludePaths))
    .sort();

  if (untrackedPaths.length === 0) {
    return trackedDiff;
  }

  const resolvedTop = path.resolve(topLevel);
  const patches: string[] = [];
  if (trackedDiff.length > 0) {
    patches.push(trackedDiff.endsWith('\n') ? trackedDiff : `${trackedDiff}\n`);
  }

  for (const relPath of untrackedPaths) {
    const absPath = path.resolve(resolvedTop, relPath);
    if (
      absPath !== resolvedTop &&
      !absPath.startsWith(`${resolvedTop}${path.sep}`)
    ) {
      continue;
    }

    let fileStats;
    try {
      fileStats = await lstat(absPath);
    } catch {
      continue;
    }
    if (!fileStats.isFile()) {
      continue;
    }

    const fmtA = formatGitDiffHeaderPath('a', relPath);
    const fmtB = formatGitDiffHeaderPath('b', relPath);
    const binary = await isFileBinarySample(absPath, fileStats.size);

    let patch: string;
    if (binary) {
      patch =
        `diff --git ${fmtA} ${fmtB}\n` +
        `new file mode 100644\n` +
        `Binary files /dev/null and ${fmtB} differ\n`;
    } else if (fileStats.size === 0) {
      patch =
        `diff --git ${fmtA} ${fmtB}\n` +
        `new file mode 100644\n` +
        `index 0000000..e69de29\n`;
    } else {
      if (totalBytes + fileStats.size > maxDiffBytes) {
        throw new DiffSourceError(
          `Working-tree diff exceeded maxDiffBytes (${maxDiffBytes} bytes) while reading untracked file "${relPath}".`
        );
      }
      const rawContent = await readFile(absPath, 'utf8');
      const normalizedText = rawContent
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n');
      const hasTrailingNewline = normalizedText.endsWith('\n');
      const body = hasTrailingNewline
        ? normalizedText.slice(0, -1)
        : normalizedText;
      const lines = body.split('\n');
      const addedLines = lines.map((line) => `+${line}`).join('\n');
      const noNewlineTrailer = hasTrailingNewline
        ? ''
        : '\n\\ No newline at end of file';
      patch =
        `diff --git ${fmtA} ${fmtB}\n` +
        `new file mode 100644\n` +
        `--- /dev/null\n` +
        `+++ ${fmtB}\n` +
        `@@ -0,0 +1,${lines.length} @@\n` +
        `${addedLines}${noNewlineTrailer}\n`;
    }

    const patchBytes = Buffer.byteLength(patch, 'utf8');
    totalBytes += patchBytes;
    if (totalBytes > maxDiffBytes) {
      throw new DiffSourceError(
        `Working-tree diff (${totalBytes} bytes) exceeded maxDiffBytes (${maxDiffBytes} bytes).`
      );
    }
    patches.push(patch);
  }

  return patches.join('');
}

/**
 * Resolves unified diff text from a git ref range, a live working tree, a diff file on disk,
 * or raw text while enforcing `maxDiffBytes` and read-only subprocess execution.
 */
export async function resolveDiffSource(
  source: DiffSourceInput,
  maxDiffBytes: number
): Promise<string> {
  if (source.kind === 'raw') {
    const byteLen = Buffer.byteLength(source.content, 'utf8');
    if (byteLen > maxDiffBytes) {
      throw new DiffSourceError(
        `Raw diff input (${byteLen} bytes) exceeds maxDiffBytes (${maxDiffBytes} bytes).`
      );
    }
    return source.content;
  }

  if (source.kind === 'diff-file') {
    let fileStats;
    try {
      fileStats = await stat(source.filePath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new DiffSourceError(
        `Unable to access diff file "${source.filePath}": ${msg}`
      );
    }
    if (!fileStats.isFile()) {
      throw new DiffSourceError(
        `Diff path "${source.filePath}" is not a regular file.`
      );
    }
    if (fileStats.size > maxDiffBytes) {
      throw new DiffSourceError(
        `Diff file "${source.filePath}" (${fileStats.size} bytes) exceeds maxDiffBytes (${maxDiffBytes} bytes).`
      );
    }
    try {
      const content = await readFile(source.filePath, 'utf8');
      if (Buffer.byteLength(content, 'utf8') > maxDiffBytes) {
        throw new DiffSourceError(
          `Diff file "${source.filePath}" exceeds maxDiffBytes (${maxDiffBytes} bytes).`
        );
      }
      return content;
    } catch (err) {
      if (err instanceof DiffSourceError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new DiffSourceError(
        `Failed reading diff file "${source.filePath}": ${msg}`
      );
    }
  }

  if (source.kind === 'working-tree') {
    return resolveWorkingTreeDiff(source, maxDiffBytes);
  }

  // git-range
  const head = source.head ?? 'HEAD';
  assertSafeGitRef(head, '--head');
  if (source.base !== undefined) {
    assertSafeGitRef(source.base, '--base');
  }

  // Verify git working tree
  try {
    await runGitReadOnly(
      source.cwd,
      ['rev-parse', '--is-inside-work-tree'],
      64 * 1024
    );
  } catch (err) {
    throw new DiffSourceError(
      `Directory "${source.cwd}" is not a valid git repository: ${extractExecStderr(err)}`
    );
  }

  if (!(await gitRefExists(source.cwd, head))) {
    throw new DiffSourceError(
      `Git head ref "${head}" could not be resolved in "${source.cwd}".`
    );
  }

  let base: string;
  let useTwoDotOnly = false;
  if (source.base !== undefined) {
    base = source.base;
    useTwoDotOnly =
      base === GIT_EMPTY_TREE_SHA1 || base === GIT_EMPTY_TREE_SHA256;
  } else {
    const detected = await detectBaseRef(source.cwd);
    base = detected.base;
    useTwoDotOnly = detected.useTwoDotOnly;
  }

  const baseDiffArgs = [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--unified=3',
    '-M',
  ];
  // Add small headroom above maxDiffBytes so we can distinguish maxDiffBytes overflow
  const execMaxBuffer = maxDiffBytes + 4096;

  const executeRangeDiff = async (rangeSpec: string): Promise<string> => {
    const { stdout } = await runGitReadOnly(
      source.cwd,
      [...baseDiffArgs, rangeSpec, '--'],
      execMaxBuffer
    );
    if (Buffer.byteLength(stdout, 'utf8') > maxDiffBytes) {
      throw new DiffSourceError(
        `Git diff output exceeded maxDiffBytes (${maxDiffBytes} bytes).`
      );
    }
    return stdout;
  };

  if (useTwoDotOnly) {
    try {
      return await executeRangeDiff(`${base}..${head}`);
    } catch (err) {
      if (err instanceof DiffSourceError) {
        throw err;
      }
      if (isMaxBufferError(err)) {
        throw new DiffSourceError(
          `Git diff output exceeded maxDiffBytes (${maxDiffBytes} bytes).`
        );
      }
      throw new DiffSourceError(
        `Failed running git diff (${base}..${head}): ${extractExecStderr(err)}`
      );
    }
  }

  try {
    return await executeRangeDiff(`${base}...${head}`);
  } catch (err) {
    if (err instanceof DiffSourceError) {
      throw err;
    }
    if (isMaxBufferError(err)) {
      throw new DiffSourceError(
        `Git diff output exceeded maxDiffBytes (${maxDiffBytes} bytes).`
      );
    }
    const stderrMsg = extractExecStderr(err);
    // Shallow clone fallback when merge-base is unavailable
    if (/no merge base|invalid symmetric difference/i.test(stderrMsg)) {
      try {
        return await executeRangeDiff(`${base}..${head}`);
      } catch (fallbackErr) {
        if (fallbackErr instanceof DiffSourceError) {
          throw fallbackErr;
        }
        if (isMaxBufferError(fallbackErr)) {
          throw new DiffSourceError(
            `Git diff output exceeded maxDiffBytes (${maxDiffBytes} bytes).`
          );
        }
        throw new DiffSourceError(
          `Failed running git diff fallback (${base}..${head}): ${extractExecStderr(fallbackErr)}`
        );
      }
    }
    throw new DiffSourceError(
      `Failed running git diff (${base}...${head}): ${stderrMsg}`
    );
  }
}
