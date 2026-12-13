import { normalizeRepoPath } from '../engine/glob.js';
import type {
  DiffHunk,
  DiffLine,
  FileChangeStatus,
  ParsedDiff,
  ParsedFileDiff,
} from '../types.js';

/**
 * Unquotes a Git C-style quoted path (e.g., `"path/with spaces/file.ts"` or octal UTF-8 escapes).
 */
export function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    const bytes: number[] = [];
    let i = 0;

    while (i < inner.length) {
      const ch = inner[i];
      if (ch === undefined) {
        break;
      }
      if (ch !== '\\') {
        const encoded = Buffer.from(ch, 'utf8');
        for (const b of encoded) {
          bytes.push(b);
        }
        i++;
        continue;
      }

      const next = inner[i + 1];
      if (next === undefined) {
        bytes.push(0x5c);
        i++;
        continue;
      }

      if (next >= '0' && next <= '7') {
        let oct = next;
        let consumed = 2;
        const d2 = inner[i + 2];
        if (d2 !== undefined && d2 >= '0' && d2 <= '7') {
          oct += d2;
          consumed++;
          const d3 = inner[i + 3];
          if (d3 !== undefined && d3 >= '0' && d3 <= '7') {
            oct += d3;
            consumed++;
          }
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff);
        i += consumed;
        continue;
      }

      switch (next) {
        case 'n':
          bytes.push(0x0a);
          break;
        case 'r':
          bytes.push(0x0d);
          break;
        case 't':
          bytes.push(0x09);
          break;
        case 'b':
          bytes.push(0x08);
          break;
        case 'f':
          bytes.push(0x0c);
          break;
        case 'a':
          bytes.push(0x07);
          break;
        case 'v':
          bytes.push(0x0b);
          break;
        case '\\':
          bytes.push(0x5c);
          break;
        case '"':
          bytes.push(0x22);
          break;
        default: {
          const encoded = Buffer.from(next, 'utf8');
          for (const b of encoded) {
            bytes.push(b);
          }
          break;
        }
      }
      i += 2;
    }

    return Buffer.from(bytes).toString('utf8');
  }
  return trimmed;
}

function stripDiffSidePrefix(rawPath: string, side: 'a' | 'b'): string {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted === '/dev/null') {
    return '/dev/null';
  }
  const prefix = `${side}/`;
  if (unquoted.startsWith(prefix)) {
    return normalizeRepoPath(unquoted.slice(prefix.length));
  }
  return normalizeRepoPath(unquoted);
}

/**
 * Extracts `<aPath>` and `<bPath>` from `diff --git <aPath> <bPath>`,
 * supporting both C-quoted paths and unquoted paths containing spaces.
 */
function parseDiffGitHeaderPaths(headerRest: string): {
  aPath: string;
  bPath: string;
} {
  const rest = headerRest.trim();

  // Case 1: first path is C-quoted
  if (rest.startsWith('"')) {
    let i = 1;
    while (i < rest.length) {
      const ch = rest[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        const firstToken = rest.slice(0, i + 1);
        const secondToken = rest.slice(i + 1).trim();
        return {
          aPath: stripDiffSidePrefix(firstToken, 'a'),
          bPath: stripDiffSidePrefix(secondToken, 'b'),
        };
      }
      i++;
    }
  }

  // Case 2: second path is C-quoted while first is unquoted
  if (rest.endsWith('"')) {
    const splitIdx = rest.indexOf(' "');
    if (splitIdx !== -1) {
      return {
        aPath: stripDiffSidePrefix(rest.slice(0, splitIdx), 'a'),
        bPath: stripDiffSidePrefix(rest.slice(splitIdx + 1), 'b'),
      };
    }
  }

  // Case 3: unquoted `a/<X> b/<X>` where <X> is identical (possibly with spaces)
  if (rest.startsWith('a/') && rest.length >= 5 && rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    if (rest[mid] === ' ') {
      const left = rest.slice(0, mid);
      const right = rest.slice(mid + 1);
      if (
        left.startsWith('a/') &&
        right.startsWith('b/') &&
        left.slice(2) === right.slice(2)
      ) {
        return {
          aPath: normalizeRepoPath(left.slice(2)),
          bPath: normalizeRepoPath(right.slice(2)),
        };
      }
    }
  }

  // Case 4: fallback split on ` b/`
  const bMarkerIdx = rest.indexOf(' b/');
  if (bMarkerIdx !== -1) {
    return {
      aPath: stripDiffSidePrefix(rest.slice(0, bMarkerIdx), 'a'),
      bPath: stripDiffSidePrefix(rest.slice(bMarkerIdx + 1), 'b'),
    };
  }

  const spaceIdx = rest.indexOf(' ');
  if (spaceIdx !== -1) {
    return {
      aPath: stripDiffSidePrefix(rest.slice(0, spaceIdx), 'a'),
      bPath: stripDiffSidePrefix(rest.slice(spaceIdx + 1), 'b'),
    };
  }

  const single = normalizeRepoPath(unquoteGitPath(rest));
  return { aPath: single, bPath: single };
}

function stripHeaderTimestamp(rawHeaderPath: string): string {
  // Unified diff `--- a/file\t2026-...` headers outside git may carry a tab-separated timestamp
  if (!rawHeaderPath.trim().startsWith('"')) {
    const tabIdx = rawHeaderPath.indexOf('\t');
    if (tabIdx !== -1) {
      return rawHeaderPath.slice(0, tabIdx);
    }
  }
  return rawHeaderPath;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

interface MutableFileState {
  aPath: string;
  bPath: string;
  renameFrom?: string;
  renameTo?: string;
  explicitStatus?: FileChangeStatus;
  isBinary: boolean;
  inBinaryPatch: boolean;
  oldMode?: string;
  newMode?: string;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

function finalizeFileState(state: MutableFileState): ParsedFileDiff {
  let status: FileChangeStatus = state.explicitStatus ?? 'modified';
  if (
    state.explicitStatus === undefined &&
    state.renameFrom !== undefined &&
    state.renameTo !== undefined
  ) {
    status = 'renamed';
  }

  let filePath = state.bPath;
  let previousFilePath: string | undefined;

  if (status === 'deleted') {
    filePath = state.aPath !== '/dev/null' ? state.aPath : state.bPath;
  } else if (status === 'added') {
    filePath = state.bPath !== '/dev/null' ? state.bPath : state.aPath;
  } else if (status === 'renamed') {
    filePath = state.renameTo ?? state.bPath;
    const prev = state.renameFrom ?? state.aPath;
    if (prev.length > 0 && prev !== '/dev/null' && prev !== filePath) {
      previousFilePath = prev;
    }
  } else {
    filePath = state.bPath !== '/dev/null' ? state.bPath : state.aPath;
  }

  const result: ParsedFileDiff = {
    filePath: normalizeRepoPath(filePath),
    status,
    isBinary: state.isBinary,
    additions: state.isBinary ? 0 : state.additions,
    deletions: state.isBinary ? 0 : state.deletions,
    hunks: state.isBinary ? [] : state.hunks,
  };

  if (previousFilePath !== undefined) {
    result.previousFilePath = normalizeRepoPath(previousFilePath);
  }

  if (state.oldMode !== undefined || state.newMode !== undefined) {
    result.modeChange = {
      ...(state.oldMode !== undefined ? { oldMode: state.oldMode } : {}),
      ...(state.newMode !== undefined ? { newMode: state.newMode } : {}),
    };
  }

  return result;
}

/**
 * Pure unified git diff parser operating strictly in memory without disk or git access.
 */
export function parseUnifiedDiff(rawDiff: string): ParsedDiff {
  if (!rawDiff || rawDiff.trim().length === 0) {
    return { files: [], totalAdditions: 0, totalDeletions: 0 };
  }

  const normalized = rawDiff.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  // Drop trailing empty line caused by final `\n` so it isn't misread as blank context
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }

  const files: ParsedFileDiff[] = [];
  let currentFile: MutableFileState | undefined;
  let currentHunk: DiffHunk | undefined;
  let oldCursor = 0;
  let newCursor = 0;
  let oldConsumed = 0;
  let newConsumed = 0;

  const flushCurrentFile = (): void => {
    currentHunk = undefined;
    if (currentFile !== undefined) {
      const finalized = finalizeFileState(currentFile);
      if (finalized.filePath.length > 0) {
        files.push(finalized);
      }
      currentFile = undefined;
    }
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line === undefined) {
      continue;
    }

    if (line.startsWith('diff --git ')) {
      flushCurrentFile();
      const { aPath, bPath } = parseDiffGitHeaderPaths(
        line.slice('diff --git '.length)
      );
      currentFile = {
        aPath,
        bPath,
        isBinary: false,
        inBinaryPatch: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      continue;
    }

    // Support standalone unified diffs without `diff --git` header
    if (
      currentFile === undefined &&
      line.startsWith('--- ') &&
      lines[idx + 1]?.startsWith('+++ ')
    ) {
      const rawOld = stripHeaderTimestamp(line.slice(4));
      const rawNew = stripHeaderTimestamp((lines[idx + 1] ?? '').slice(4));
      const aPath = stripDiffSidePrefix(rawOld, 'a');
      const bPath = stripDiffSidePrefix(rawNew, 'b');
      currentFile = {
        aPath,
        bPath,
        explicitStatus:
          aPath === '/dev/null'
            ? 'added'
            : bPath === '/dev/null'
              ? 'deleted'
              : undefined,
        isBinary: false,
        inBinaryPatch: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      idx++; // skip `+++ ` line
      continue;
    }

    if (currentFile === undefined) {
      continue;
    }

    if (currentFile.inBinaryPatch) {
      // Skip GIT binary patch payload until the next `diff --git ` header
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch !== null) {
      const oldStart = Number.parseInt(hunkMatch[1] ?? '0', 10);
      const oldLines =
        hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3] ?? '0', 10);
      const newLines =
        hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      const sectionContext = (hunkMatch[5] ?? '').trim();

      currentHunk = {
        oldStart,
        oldLines,
        newStart,
        newLines,
        header:
          sectionContext.length > 0
            ? `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@ ${sectionContext}`
            : `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`,
        lines: [],
      };
      currentFile.hunks.push(currentHunk);
      oldCursor = oldStart;
      newCursor = newStart;
      oldConsumed = 0;
      newConsumed = 0;
      continue;
    }

    // Inside a hunk, check hunk body lines before file-level headers so `+---` isn't misparsed
    if (currentHunk !== undefined) {
      if (line.startsWith('\\ ')) {
        // Ignore `\ No newline at end of file`
        continue;
      }
      if (line.startsWith('+')) {
        const diffLine: DiffLine = {
          type: 'add',
          content: line.slice(1),
          newLineNumber: newCursor,
        };
        newCursor++;
        newConsumed++;
        currentFile.additions++;
        currentHunk.lines.push(diffLine);
        continue;
      }
      if (line.startsWith('-')) {
        const diffLine: DiffLine = {
          type: 'del',
          content: line.slice(1),
          oldLineNumber: oldCursor,
        };
        oldCursor++;
        oldConsumed++;
        currentFile.deletions++;
        currentHunk.lines.push(diffLine);
        continue;
      }
      if (
        line.startsWith(' ') ||
        (line === '' &&
          oldConsumed < currentHunk.oldLines &&
          newConsumed < currentHunk.newLines)
      ) {
        const diffLine: DiffLine = {
          type: 'context',
          content: line.startsWith(' ') ? line.slice(1) : '',
          oldLineNumber: oldCursor,
          newLineNumber: newCursor,
        };
        oldCursor++;
        newCursor++;
        oldConsumed++;
        newConsumed++;
        currentHunk.lines.push(diffLine);
        continue;
      }
      // Reached end of hunk body
      currentHunk = undefined;
    }

    // File-level metadata headers
    if (line.startsWith('new file mode ')) {
      currentFile.explicitStatus = 'added';
      currentFile.newMode = line.slice('new file mode '.length).trim();
      continue;
    }
    if (line.startsWith('deleted file mode ')) {
      currentFile.explicitStatus = 'deleted';
      currentFile.oldMode = line.slice('deleted file mode '.length).trim();
      continue;
    }
    if (line.startsWith('old mode ')) {
      currentFile.oldMode = line.slice('old mode '.length).trim();
      continue;
    }
    if (line.startsWith('new mode ')) {
      currentFile.newMode = line.slice('new mode '.length).trim();
      continue;
    }
    if (line.startsWith('rename from ')) {
      currentFile.explicitStatus = 'renamed';
      currentFile.renameFrom = normalizeRepoPath(
        unquoteGitPath(line.slice('rename from '.length))
      );
      continue;
    }
    if (line.startsWith('rename to ')) {
      currentFile.explicitStatus = 'renamed';
      currentFile.renameTo = normalizeRepoPath(
        unquoteGitPath(line.slice('rename to '.length))
      );
      continue;
    }
    if (line.startsWith('copy from ')) {
      currentFile.explicitStatus = 'added';
      continue;
    }
    if (line.startsWith('copy to ')) {
      currentFile.bPath = normalizeRepoPath(
        unquoteGitPath(line.slice('copy to '.length))
      );
      continue;
    }
    if (line === 'GIT binary patch') {
      currentFile.isBinary = true;
      currentFile.inBinaryPatch = true;
      continue;
    }
    if (line.startsWith('Binary files ') && line.endsWith(' differ')) {
      currentFile.isBinary = true;
      continue;
    }
    if (line.startsWith('--- ')) {
      const parsedOld = stripDiffSidePrefix(
        stripHeaderTimestamp(line.slice(4)),
        'a'
      );
      currentFile.aPath = parsedOld;
      if (parsedOld === '/dev/null') {
        currentFile.explicitStatus = 'added';
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const parsedNew = stripDiffSidePrefix(
        stripHeaderTimestamp(line.slice(4)),
        'b'
      );
      currentFile.bPath = parsedNew;
      if (parsedNew === '/dev/null') {
        currentFile.explicitStatus = 'deleted';
      }
      continue;
    }
  }

  flushCurrentFile();

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const file of files) {
    totalAdditions += file.additions;
    totalDeletions += file.deletions;
  }

  return {
    files,
    totalAdditions,
    totalDeletions,
  };
}
