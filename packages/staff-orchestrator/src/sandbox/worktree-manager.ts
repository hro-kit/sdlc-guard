import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeRepoPath } from '@hro-kit/cli';
import { resolveConfinedFilePath } from '../validation/json-schema-validator.js';
import { spawnCapture } from './types.js';
import {
  captureWorkspaceSnapshot,
  detectChangedWorkspacePaths,
  type WorkspaceSnapshot,
} from './workspace-guard.js';

export interface EphemeralWorktree {
  readonly id: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly baseHeadSha: string;
  readonly createdAt: string;
  readonly initialSnapshot: WorkspaceSnapshot;
  cleanup(): Promise<void>;
}

export interface WorktreeFileChange {
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  beforeHash?: string;
  afterHash?: string;
}

export interface WorktreeMergeBatchInput {
  sliceId: string;
  worktree: EphemeralWorktree;
  afterSnapshot: WorkspaceSnapshot;
}

export interface WorktreeMergeResult {
  appliedPaths: string[];
  changes: WorktreeFileChange[];
}

export class WorktreeMergeConflictError extends Error {
  override readonly name = 'WorktreeMergeConflictError';

  constructor(
    readonly conflictingPaths: readonly string[],
    message: string
  ) {
    super(message);
  }
}

interface FileBackupEntry {
  relPath: string;
  absPath: string;
  existed: boolean;
  kind?: 'file' | 'symlink';
  content?: Buffer;
  mode?: number;
  symlinkTarget?: string;
}

function sanitizeWorktreeLabel(label: string): string {
  const cleaned = label.replace(/[^a-zA-Z0-9-_]+/g, '-').replace(/^-+|-+$/g, '');
  return (cleaned || 'slice').slice(0, 32);
}

function isExcludedSdlcPath(relPath: string): boolean {
  const norm = normalizeRepoPath(relPath);
  return norm === '.sdlc' || norm.startsWith('.sdlc/');
}

function copyEntryToTarget(srcAbs: string, targetAbs: string): void {
  const st = lstatSync(srcAbs);
  if (st.isSymbolicLink()) {
    rmSync(targetAbs, { force: true });
    mkdirSync(path.dirname(targetAbs), { recursive: true });
    symlinkSync(readlinkSync(srcAbs), targetAbs);
    return;
  }
  if (!st.isFile()) {
    throw new Error(
      `Unsupported non-regular filesystem entry during worktree sync: ${srcAbs}`
    );
  }
  mkdirSync(path.dirname(targetAbs), { recursive: true });
  copyFileSync(srcAbs, targetAbs);
}

function captureFileBackup(repoRoot: string, relPath: string): FileBackupEntry {
  const absPath = resolveConfinedFilePath(
    repoRoot,
    relPath,
    `worktree merge target "${relPath}"`
  );
  if (!existsSync(absPath)) {
    try {
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) {
        return {
          relPath,
          absPath,
          existed: true,
          kind: 'symlink',
          symlinkTarget: readlinkSync(absPath),
        };
      }
    } catch {
      return { relPath, absPath, existed: false };
    }
  }
  const st = lstatSync(absPath);
  if (st.isSymbolicLink()) {
    return {
      relPath,
      absPath,
      existed: true,
      kind: 'symlink',
      symlinkTarget: readlinkSync(absPath),
    };
  }
  return {
    relPath,
    absPath,
    existed: true,
    kind: 'file',
    content: readFileSync(absPath),
    mode: st.mode,
  };
}

function restoreFileBackups(backups: readonly FileBackupEntry[]): void {
  for (let i = backups.length - 1; i >= 0; i--) {
    const entry = backups[i]!;
    try {
      if (!entry.existed) {
        rmSync(entry.absPath, { force: true });
      } else if (entry.kind === 'symlink' && entry.symlinkTarget !== undefined) {
        rmSync(entry.absPath, { force: true });
        mkdirSync(path.dirname(entry.absPath), { recursive: true });
        symlinkSync(entry.symlinkTarget, entry.absPath);
      } else if (entry.content !== undefined) {
        mkdirSync(path.dirname(entry.absPath), { recursive: true });
        writeFileSync(entry.absPath, entry.content, { mode: entry.mode });
      }
    } catch {
      // Best-effort rollback for remaining entries
    }
  }
}

/**
 * Returns true if `dir` is inside a Git repository with at least one commit (`HEAD`).
 */
export async function isGitRepositoryWithHead(dir: string): Promise<boolean> {
  const res = await spawnCapture('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: dir,
    timeoutMs: 5_000,
  }).catch(() => ({ exitCode: 1, stdout: '', stderr: '', durationMs: 0 }));
  return res.exitCode === 0;
}

/**
 * Allocates an isolated ephemeral detached Git worktree outside the repository root,
 * seeds any existing uncommitted baseline changes (outside `.sdlc/**`) so dependent
 * slices see prior waves' edits, and returns an idempotent `cleanup()` handle.
 */
export async function createEphemeralWorktree(params: {
  repoRoot: string;
  label: string;
  baseDir?: string;
}): Promise<EphemeralWorktree> {
  const repoRoot = path.resolve(params.repoRoot);
  const headRes = await spawnCapture('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: repoRoot,
    timeoutMs: 10_000,
  });
  if (headRes.exitCode !== 0) {
    throw new Error(
      `Cannot create ephemeral Git worktree for "${repoRoot}": repository has no valid HEAD commit (${headRes.stderr.trim() || 'not a git repository'}).`
    );
  }
  const baseHeadSha = headRes.stdout.trim();

  const safeLabel = sanitizeWorktreeLabel(params.label);
  const baseParent = params.baseDir ? path.resolve(params.baseDir) : os.tmpdir();
  mkdirSync(baseParent, { recursive: true });
  const containerDir = mkdtempSync(path.join(baseParent, `sdlc-wt-${safeLabel}-`));
  const worktreePath = path.join(containerDir, 'worktree');

  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await spawnCapture('git', ['worktree', 'remove', '--force', worktreePath], {
      cwd: repoRoot,
      timeoutMs: 30_000,
    }).catch(() => undefined);

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        rmSync(containerDir, { recursive: true, force: true });
        break;
      } catch {
        // Brief retry for Windows file handle release
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }

    await spawnCapture('git', ['worktree', 'prune'], {
      cwd: repoRoot,
      timeoutMs: 15_000,
    }).catch(() => undefined);
  };

  try {
    const addRes = await spawnCapture(
      'git',
      ['worktree', 'add', '--detach', worktreePath, baseHeadSha],
      {
        cwd: repoRoot,
        timeoutMs: 60_000,
      }
    );
    if (addRes.exitCode !== 0) {
      throw new Error(
        `Failed to create ephemeral Git worktree at "${worktreePath}" (exit ${addRes.exitCode}): ${addRes.stderr.trim() || addRes.stdout.trim()}`
      );
    }

    // Seed any pre-existing dirty/untracked/deleted files from primary workspace (outside `.sdlc/**`)
    const primarySnap = await captureWorkspaceSnapshot(repoRoot);
    for (const [relPath, entryHash] of Object.entries(primarySnap.fileContentHashes)) {
      if (isExcludedSdlcPath(relPath)) continue;
      const srcAbs = resolveConfinedFilePath(
        repoRoot,
        relPath,
        `worktree baseline source "${relPath}"`
      );
      const targetAbs = resolveConfinedFilePath(
        worktreePath,
        relPath,
        `worktree baseline target "${relPath}"`
      );
      if (entryHash === 'DELETED') {
        rmSync(targetAbs, { force: true });
      } else {
        copyEntryToTarget(srcAbs, targetAbs);
      }
    }

    const initialSnapshot = await captureWorkspaceSnapshot(worktreePath);
    return {
      id: path.basename(containerDir),
      repoRoot,
      worktreePath,
      baseHeadSha,
      createdAt: new Date().toISOString(),
      initialSnapshot,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Ensures the JSON schema file referenced by `--json-schema <schemaRelPath>` exists
 * inside an ephemeral worktree (under `.sdlc/`, excluded by `workspace-guard`).
 */
export function syncSchemaFileToWorktree(
  primaryWorkspaceRoot: string,
  worktreePath: string,
  schemaRelPath: string,
  jsonSchema: Record<string, unknown>
): void {
  const normalizedRel = normalizeRepoPath(schemaRelPath);
  const dstAbs = resolveConfinedFilePath(
    worktreePath,
    normalizedRel,
    `worktree schema "${normalizedRel}"`
  );
  mkdirSync(path.dirname(dstAbs), { recursive: true });

  const srcAbs = resolveConfinedFilePath(
    primaryWorkspaceRoot,
    normalizedRel,
    `primary schema "${normalizedRel}"`
  );
  if (existsSync(srcAbs)) {
    copyFileSync(srcAbs, dstAbs);
  } else {
    writeFileSync(dstAbs, JSON.stringify(jsonSchema, null, 2), 'utf8');
  }
}

/**
 * Computes the exact list of added, modified, and deleted paths produced inside an
 * ephemeral worktree relative to its `initialSnapshot`.
 */
export function extractWorktreeChanges(
  worktree: EphemeralWorktree,
  afterSnapshot: WorkspaceSnapshot
): WorktreeFileChange[] {
  const { changedPaths } = detectChangedWorkspacePaths(
    worktree.initialSnapshot,
    afterSnapshot
  );

  const porcelainByPath = new Map<string, string>();
  for (const line of afterSnapshot.porcelainStatus.split('\n')) {
    if (line.length < 4) continue;
    porcelainByPath.set(line.slice(3), line.slice(0, 2));
  }

  const changes: WorktreeFileChange[] = [];
  for (const relPath of changedPaths) {
    if (isExcludedSdlcPath(relPath)) continue;
    const beforeHash = worktree.initialSnapshot.fileContentHashes[relPath];
    const afterHash = afterSnapshot.fileContentHashes[relPath];
    const targetInWorktree = resolveConfinedFilePath(
      worktree.worktreePath,
      relPath,
      `worktree changed path "${relPath}"`
    );

    let existsInWorktree = false;
    try {
      lstatSync(targetInWorktree);
      existsInWorktree = true;
    } catch {
      existsInWorktree = false;
    }

    let kind: WorktreeFileChange['kind'];
    if (afterHash === 'DELETED' || !existsInWorktree) {
      kind = 'deleted';
    } else {
      const xy = porcelainByPath.get(relPath);
      const isNewStatus = xy === '??' || xy?.[0] === 'A';
      kind = isNewStatus || beforeHash === 'DELETED' ? 'added' : 'modified';
    }

    changes.push({
      path: relPath,
      kind,
      ...(beforeHash !== undefined ? { beforeHash } : {}),
      ...(afterHash !== undefined ? { afterHash } : {}),
    });
  }

  return changes;
}

/**
 * Deterministically validates and applies one or more ephemeral worktree changesets
 * back into `repoRoot`.
 *
 * Guarantees:
 * - Rejects cross-slice path collisions within a parallel wave before mutating `repoRoot`.
 * - Rejects unexpected base drift in `repoRoot` on any path targeted for merge-back.
 * - Applies changes in deterministic batch order with full in-memory rollback on error.
 */
export async function applyWorktreeChangesBatch(params: {
  repoRoot: string;
  batches: readonly WorktreeMergeBatchInput[];
}): Promise<WorktreeMergeResult> {
  const repoRoot = path.resolve(params.repoRoot);
  const extracted = params.batches.map((batch) => ({
    ...batch,
    changes: extractWorktreeChanges(batch.worktree, batch.afterSnapshot),
  }));

  // 1. Cross-slice collision detection
  const ownerByPath = new Map<string, string>();
  const collidingPaths: string[] = [];
  const collisionDetails: string[] = [];

  for (const item of extracted) {
    for (const change of item.changes) {
      const prevOwner = ownerByPath.get(change.path);
      if (prevOwner !== undefined && prevOwner !== item.sliceId) {
        collidingPaths.push(change.path);
        collisionDetails.push(
          `"${change.path}" modified by both "${prevOwner}" and "${item.sliceId}"`
        );
      } else {
        ownerByPath.set(change.path, item.sliceId);
      }
    }
  }

  if (collidingPaths.length > 0) {
    throw new WorktreeMergeConflictError(
      Array.from(new Set(collidingPaths)).sort(),
      `WorkSlice merge conflict across parallel worktrees: ${collisionDetails.join('; ')}`
    );
  }

  const totalChanges = extracted.reduce((sum, item) => sum + item.changes.length, 0);
  if (totalChanges === 0) {
    return { appliedPaths: [], changes: [] };
  }

  // 2. Primary workspace drift check
  const currentPrimarySnap = await captureWorkspaceSnapshot(repoRoot);
  const driftedPaths: string[] = [];
  for (const item of extracted) {
    for (const change of item.changes) {
      const expectedHash = item.worktree.initialSnapshot.fileContentHashes[change.path];
      const actualHash = currentPrimarySnap.fileContentHashes[change.path];
      if (expectedHash !== actualHash) {
        driftedPaths.push(change.path);
      }
    }
  }

  if (driftedPaths.length > 0) {
    const uniqueDrifted = Array.from(new Set(driftedPaths)).sort();
    throw new WorktreeMergeConflictError(
      uniqueDrifted,
      `Primary workspace drifted while ephemeral worktree slice(s) were running on: ${uniqueDrifted.join(', ')}`
    );
  }

  // 3. Backup & apply deterministically with rollback on failure
  const backups: FileBackupEntry[] = [];
  const appliedPaths: string[] = [];
  const allChanges: WorktreeFileChange[] = [];

  try {
    for (const item of extracted) {
      for (const change of item.changes) {
        backups.push(captureFileBackup(repoRoot, change.path));
        const targetAbs = resolveConfinedFilePath(
          repoRoot,
          change.path,
          `worktree merge target "${change.path}"`
        );

        if (change.kind === 'deleted') {
          rmSync(targetAbs, { force: true });
        } else {
          const srcAbs = resolveConfinedFilePath(
            item.worktree.worktreePath,
            change.path,
            `worktree merge source "${change.path}"`
          );
          copyEntryToTarget(srcAbs, targetAbs);
        }

        appliedPaths.push(change.path);
        allChanges.push(change);
      }
    }
  } catch (err) {
    restoreFileBackups(backups);
    throw err;
  }

  return { appliedPaths, changes: allChanges };
}
