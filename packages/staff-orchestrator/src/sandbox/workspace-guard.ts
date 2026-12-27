import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { matchAnyGlob, matchGlob, normalizeRepoPath } from '@hro-kit/cli';
import type { WorkSlice } from '@hro-kit/schemas';
import { spawnCapture } from './types.js';

export interface WorkspaceSnapshot {
  headSha: string;
  porcelainStatus: string;
  trackedFiles: string[];
  fileContentHashes: Record<string, string>;
}

export interface MutationGuardEvaluation {
  ok: boolean;
  changedPaths: string[];
  violatedPaths: string[];
  headShaChanged: boolean;
  reason?: string;
}

export interface WorkSliceOverlap {
  sliceA: string;
  sliceB: string;
  globA: string;
  globB: string;
}

function hashFileEntry(workspaceRoot: string, relPath: string): string {
  const absPath = path.resolve(workspaceRoot, relPath);
  try {
    const st = lstatSync(absPath);
    if (st.isSymbolicLink()) {
      return `SYMLINK:${readlinkSync(absPath)}`;
    }
    if (!st.isFile()) {
      return `NONFILE:${st.mode}`;
    }
    const hash = createHash('sha256').update(readFileSync(absPath)).digest('hex');
    return `SHA256:${hash}`;
  } catch {
    return 'DELETED';
  }
}

function isExcludedSdlcPath(relPath: string): boolean {
  const norm = normalizeRepoPath(relPath);
  return norm === '.sdlc' || norm.startsWith('.sdlc/');
}

/**
 * Captures git working tree state outside `.sdlc/` with SHA-256 content hashes of every
 * dirty, staged, or untracked file plus `headSha` so tampering with an ALREADY-dirty file
 * in a subsequent read-only node or path-scoped slice is deterministically caught.
 */
export async function captureWorkspaceSnapshot(
  workspaceRoot: string
): Promise<WorkspaceSnapshot> {
  const shaRes = await spawnCapture('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: workspaceRoot,
    timeoutMs: 5_000,
  }).catch(() => ({ exitCode: 1, stdout: '', stderr: '', durationMs: 0 }));

  const statusZRes = await spawnCapture(
    'git',
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    {
      cwd: workspaceRoot,
      timeoutMs: 10_000,
    }
  ).catch(() => ({ exitCode: 1, stdout: '', stderr: '', durationMs: 0 }));

  const porcelainLines: string[] = [];
  const trackedFiles: string[] = [];
  const fileContentHashes: Record<string, string> = {};

  const tokens = statusZRes.stdout.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) {
      continue;
    }
    const xy = entry.slice(0, 2);
    const rawPath = entry.slice(3);
    const normPath = normalizeRepoPath(rawPath);

    // In `-z` format, renames (`R`) and copies (`C`) are followed by a second NUL-delimited origin path
    let origNormPath: string | undefined;
    if (xy[0] === 'R' || xy[1] === 'R' || xy[0] === 'C' || xy[1] === 'C') {
      const origRaw = tokens[i + 1];
      if (origRaw !== undefined) {
        origNormPath = normalizeRepoPath(origRaw);
        i++;
      }
    }

    if (!isExcludedSdlcPath(normPath)) {
      porcelainLines.push(`${xy} ${normPath}`);
      trackedFiles.push(normPath);
      fileContentHashes[normPath] = hashFileEntry(workspaceRoot, normPath);
    }

    if (origNormPath !== undefined && !isExcludedSdlcPath(origNormPath)) {
      fileContentHashes[origNormPath] = hashFileEntry(workspaceRoot, origNormPath);
    }
  }

  porcelainLines.sort();
  trackedFiles.sort();

  return {
    headSha: shaRes.exitCode === 0 ? shaRes.stdout.trim() : 'unborn',
    porcelainStatus: porcelainLines.join('\n'),
    trackedFiles,
    fileContentHashes,
  };
}

/**
 * Computes exact repo-relative file paths whose byte content, existence, or git status
 * changed between `before` and `after` snapshots (excluding `.sdlc/**`).
 */
export function detectChangedWorkspacePaths(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot
): { changedPaths: string[]; headShaChanged: boolean } {
  const headShaChanged = before.headSha !== after.headSha;
  const allPaths = new Set<string>([
    ...Object.keys(before.fileContentHashes),
    ...Object.keys(after.fileContentHashes),
  ]);

  const changed: string[] = [];
  for (const relPath of Array.from(allPaths).sort()) {
    const prevHash = before.fileContentHashes[relPath];
    const nextHash = after.fileContentHashes[relPath];
    if (prevHash !== nextHash) {
      changed.push(relPath);
    }
  }

  return { changedPaths: changed, headShaChanged };
}

/**
 * Backwards-compatible v1 read-only mutation detector upgraded to use SHA-256 content hashes.
 */
export function detectUnauthorizedMutations(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot
): string[] {
  const { changedPaths, headShaChanged } = detectChangedWorkspacePaths(
    before,
    after
  );
  const violations = [...changedPaths];
  if (headShaChanged) {
    violations.push(`HEAD(${before.headSha}->${after.headSha})`);
  }
  return violations;
}

/**
 * Enforces both read-only (`canMutateWorkspace: false`) and path-scoped (`allowedWriteGlobs`)
 * workspace mutation boundaries strictly outside the sandboxed agent process.
 */
export function evaluateMutationGuard(params: {
  before: WorkspaceSnapshot;
  after: WorkspaceSnapshot;
  canMutateWorkspace: boolean;
  agentAllowedWriteGlobs?: readonly string[];
  sliceAllowedWriteGlobs?: readonly string[];
  strictReadOnlyGuard?: boolean;
}): MutationGuardEvaluation {
  const { changedPaths, headShaChanged } = detectChangedWorkspacePaths(
    params.before,
    params.after
  );

  if (!params.canMutateWorkspace) {
    if (params.strictReadOnlyGuard === false) {
      return {
        ok: true,
        changedPaths,
        violatedPaths: [],
        headShaChanged,
      };
    }
    const violatedPaths = [...changedPaths];
    if (headShaChanged && violatedPaths.length === 0) {
      violatedPaths.push(`<git-head:${params.before.headSha}->${params.after.headSha}>`);
    }
    if (violatedPaths.length > 0) {
      return {
        ok: false,
        changedPaths,
        violatedPaths,
        headShaChanged,
        reason: `Read-only agent modified workspace outside .sdlc/: ${violatedPaths.join(', ')}`,
      };
    }
    return {
      ok: true,
      changedPaths: [],
      violatedPaths: [],
      headShaChanged: false,
    };
  }

  // Mutating agent: check path-scoped allowedWriteGlobs (intersecting agent-level and slice-level globs)
  const hasAgentScope =
    params.agentAllowedWriteGlobs !== undefined &&
    params.agentAllowedWriteGlobs.length > 0;
  const hasSliceScope =
    params.sliceAllowedWriteGlobs !== undefined &&
    params.sliceAllowedWriteGlobs.length > 0;

  if (!hasAgentScope && !hasSliceScope) {
    return {
      ok: true,
      changedPaths,
      violatedPaths: [],
      headShaChanged,
    };
  }

  const violatedPaths: string[] = [];
  for (const filePath of changedPaths) {
    const allowedByAgent =
      !hasAgentScope || matchAnyGlob(filePath, params.agentAllowedWriteGlobs!);
    const allowedBySlice =
      !hasSliceScope || matchAnyGlob(filePath, params.sliceAllowedWriteGlobs!);
    if (!allowedByAgent || !allowedBySlice) {
      violatedPaths.push(filePath);
    }
  }

  if (headShaChanged && (hasAgentScope || hasSliceScope) && changedPaths.length === 0) {
    // Agent created a commit while scoped — disallow hiding mutations inside a commit during scoped slices
    violatedPaths.push(`<git-commit:${params.before.headSha}->${params.after.headSha}>`);
  }

  if (violatedPaths.length > 0) {
    const activeScopes = [
      ...(hasAgentScope ? [`agent=[${params.agentAllowedWriteGlobs!.join(', ')}]`] : []),
      ...(hasSliceScope ? [`slice=[${params.sliceAllowedWriteGlobs!.join(', ')}]`] : []),
    ].join(' & ');
    return {
      ok: false,
      changedPaths,
      violatedPaths,
      headShaChanged,
      reason: `Out-of-scope workspace mutation outside allowedWriteGlobs (${activeScopes}): ${violatedPaths.join(', ')}`,
    };
  }

  return {
    ok: true,
    changedPaths,
    violatedPaths: [],
    headShaChanged,
  };
}

function literalPrefixBeforeWildcard(globPattern: string): string {
  const norm = normalizeRepoPath(globPattern);
  const match = /^([^*?[{]*)/.exec(norm);
  return (match?.[1] ?? '').replace(/\/$/, '');
}

function globsPotentiallyOverlap(globA: string, globB: string): boolean {
  const normA = normalizeRepoPath(globA);
  const normB = normalizeRepoPath(globB);
  if (normA === normB) return true;
  if (matchGlob(normA, normB) || matchGlob(normB, normA)) return true;

  const prefixA = literalPrefixBeforeWildcard(normA);
  const prefixB = literalPrefixBeforeWildcard(normB);

  // If either pattern begins with a wildcard (e.g. `**/*.ts`), treat as potentially overlapping
  if (prefixA.length === 0 || prefixB.length === 0) {
    return true;
  }

  if (
    prefixA === prefixB ||
    prefixA.startsWith(`${prefixB}/`) ||
    prefixB.startsWith(`${prefixA}/`)
  ) {
    return true;
  }

  return false;
}

/**
 * Conservatively detects potential write-glob overlaps across pairs of `workSlices`.
 */
export function detectOverlappingWorkSlices(
  slices: readonly WorkSlice[]
): WorkSliceOverlap[] {
  const overlaps: WorkSliceOverlap[] = [];
  for (let i = 0; i < slices.length; i++) {
    const a = slices[i]!;
    for (let j = i + 1; j < slices.length; j++) {
      const b = slices[j]!;
      let pairFound = false;
      for (const globA of a.allowedWriteGlobs) {
        if (pairFound) break;
        for (const globB of b.allowedWriteGlobs) {
          if (globsPotentiallyOverlap(globA, globB)) {
            overlaps.push({
              sliceA: a.id,
              sliceB: b.id,
              globA,
              globB,
            });
            pairFound = true;
            break;
          }
        }
      }
    }
  }
  return overlaps;
}
