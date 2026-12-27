import { matchAnyGlob, normalizeRepoPath } from './glob.js';
import type { ParsedDiff, VerificationPayload } from '../types.js';

const MONOREPO_CONTAINER_DIRS: ReadonlySet<string> = new Set([
  'packages',
  'apps',
  'services',
  'libs',
  'ee',
  'src',
]);

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Derives a deterministic module boundary identifier from a repository-relative path:
 * - Root-level files (`README.md`) -> `'root'`
 * - Monorepo/container directories with >= 3 segments (`packages/cli/src/index.ts`) -> `'packages/cli'`
 * - Otherwise top-level directory (`migrations/001.sql` -> `'migrations'`, `.github/workflows/ci.yml` -> `'.github'`)
 */
export function deriveModuleName(filePath: string): string {
  const normalized = normalizeRepoPath(filePath);
  if (normalized.length === 0) {
    return 'root';
  }
  const segments = normalized.split('/');
  if (segments.length <= 1) {
    return 'root';
  }
  const seg0 = segments[0] ?? 'root';
  const seg1 = segments[1];
  if (
    MONOREPO_CONTAINER_DIRS.has(seg0) &&
    segments.length >= 3 &&
    seg1 !== undefined &&
    seg1.length > 0
  ) {
    return `${seg0}/${seg1}`;
  }
  return seg0;
}

/**
 * Computes deterministic blast-radius metrics from a parsed unified diff.
 * Includes both old and new module boundaries for renamed files and sorts
 * `touchedModules` using locale-independent ASCII code-unit ordering.
 */
export function computeBlastRadius(
  diff: ParsedDiff
): VerificationPayload['blastRadius'] {
  const modules = new Set<string>();

  for (const file of diff.files) {
    modules.add(deriveModuleName(file.filePath));
    if (file.previousFilePath !== undefined && file.previousFilePath.length > 0) {
      modules.add(deriveModuleName(file.previousFilePath));
    }
  }

  const touchedModules = Array.from(modules).sort(compareAscii);

  return {
    filesChanged: diff.files.length,
    additions: diff.totalAdditions,
    deletions: diff.totalDeletions,
    touchedModules,
  };
}

/**
 * Filters out parsed file diffs matching policy `ignorePaths` globs and
 * recomputes aggregate `totalAdditions` and `totalDeletions`.
 */
export function filterIgnoredDiff(
  diff: ParsedDiff,
  ignorePaths: readonly string[]
): ParsedDiff {
  if (ignorePaths.length === 0) {
    return diff;
  }

  const retained = diff.files.filter(
    (file) => !matchAnyGlob(file.filePath, ignorePaths)
  );

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const file of retained) {
    totalAdditions += file.additions;
    totalDeletions += file.deletions;
  }

  return {
    files: retained,
    totalAdditions,
    totalDeletions,
  };
}
