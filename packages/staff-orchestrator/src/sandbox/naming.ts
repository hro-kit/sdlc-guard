import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { SandboxNameStrategy } from '@hro-kit/schemas';

export interface SandboxNamingConfig {
  sandboxName: string;
  sandboxNameStrategy?: SandboxNameStrategy;
  sharedAuthVolumeName?: string;
}

const MOUNT_KEY_NAMES = new Set([
  'workspace',
  'workspaces',
  'workspacepath',
  'workspace_path',
  'workspaceroot',
  'workspace_root',
  'hostpath',
  'host_path',
  'source',
  'src',
  'binds',
  'mounts',
  'mount',
]);

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function tryRealpath(targetPath: string): string {
  try {
    return realpathSync.native ? realpathSync.native(targetPath) : realpathSync(targetPath);
  } catch {
    return targetPath;
  }
}

/**
 * Canonicalizes a workspace root path for deterministic hashing and cross-platform
 * mount verification (resolves symlinks when the path exists, converts separators to
 * POSIX `/`, strips trailing slashes, and normalizes Windows path casing).
 */
export function canonicalizeWorkspacePath(
  workspaceRoot: string,
  platform: NodeJS.Platform = process.platform
): string {
  const trimmed = stripOuterQuotes(workspaceRoot);
  const isWindowsDriveInput = /^[A-Za-z]:[\\/]/.test(trimmed);

  let normalized: string;
  if (isWindowsDriveInput) {
    const maybeReal =
      platform === 'win32' && process.platform === 'win32'
        ? tryRealpath(path.resolve(trimmed))
        : trimmed;
    normalized = maybeReal.replace(/\\/g, '/').replace(/\/+/g, '/');
  } else if (trimmed.startsWith('/')) {
    const maybeReal =
      platform === 'win32' || process.platform === 'win32'
        ? path.posix.normalize(trimmed)
        : tryRealpath(path.resolve(trimmed));
    normalized = maybeReal.replace(/\\/g, '/').replace(/\/+/g, '/');
  } else {
    const resolved = tryRealpath(path.resolve(trimmed));
    normalized = resolved.replace(/\\/g, '/').replace(/\/+/g, '/');
  }

  // Strip trailing slash unless it's root `/` or drive root `C:/`
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }

  if (platform === 'win32' || isWindowsDriveInput) {
    normalized = normalized.toLowerCase();
  }

  return normalized;
}

/**
 * Computes a deterministic short SHA-256 hex digest of the canonical workspace path.
 */
export function computeWorkspaceHash(
  workspaceRoot: string,
  length = 8,
  platform: NodeJS.Platform = process.platform
): string {
  const canonical = canonicalizeWorkspacePath(workspaceRoot, platform);
  return createHash('sha256').update(canonical).digest('hex').slice(0, length);
}

/**
 * Resolves the effective sandbox name for a given workspace root according to
 * `sandboxNameStrategy` (defaults to `"per-workspace"` to avoid cross-worktree collisions).
 */
export function resolveEffectiveSandboxName(
  config: SandboxNamingConfig,
  workspaceRoot: string,
  platform: NodeJS.Platform = process.platform
): string {
  const strategy: SandboxNameStrategy = config.sandboxNameStrategy ?? 'per-workspace';
  const baseName = config.sandboxName.trim();
  if (strategy === 'static') {
    return baseName;
  }

  const hash = computeWorkspaceHash(workspaceRoot, 8, platform);
  const suffix = `-${hash}`;
  if (baseName.endsWith(suffix)) {
    return baseName;
  }
  return `${baseName}${suffix}`;
}

/**
 * Resolves the Docker home/auth volume name, keeping authentication decoupled from
 * per-workspace container names so OAuth/credentials persist across sibling worktrees.
 */
export function resolveDockerAuthVolumeName(config: SandboxNamingConfig): string {
  const explicit = config.sharedAuthVolumeName?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  return `${config.sandboxName.trim()}-home`;
}

function extractHostPathFromBindSpec(rawSpec: string): string {
  const cleaned = stripOuterQuotes(rawSpec);
  if (cleaned.length === 0) return '';

  // Handle `host -> container` arrows from human-readable CLI output
  const arrowIdx = cleaned.indexOf('->');
  const candidate = arrowIdx !== -1 ? cleaned.slice(0, arrowIdx).trim() : cleaned;

  // Windows drive path (e.g. `C:\repo:/workspace:rw` or `C:\repo`)
  if (/^[A-Za-z]:[\\/]/.test(candidate)) {
    const colonIdx = candidate.indexOf(':', 2);
    return colonIdx !== -1 ? candidate.slice(0, colonIdx).trim() : candidate;
  }

  // POSIX path bind spec (e.g. `/home/user/repo:/workspace:rw` or `/home/user/repo`)
  if (candidate.startsWith('/')) {
    const colonIdx = candidate.indexOf(':');
    return colonIdx !== -1 ? candidate.slice(0, colonIdx).trim() : candidate;
  }

  return candidate;
}

function isHostFilesystemPath(candidate: string): boolean {
  return candidate.startsWith('/') || /^[A-Za-z]:[\\/]/.test(candidate);
}

function collectMountPathsFromJson(node: unknown, out: Set<string>): void {
  if (node === null || node === undefined) {
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectMountPathsFromJson(item, out);
    }
    return;
  }
  if (typeof node !== 'object') {
    return;
  }

  const record = node as Record<string, unknown>;
  const mountType =
    typeof record.type === 'string'
      ? record.type.toLowerCase()
      : typeof record.Type === 'string'
        ? record.Type.toLowerCase()
        : undefined;
  if (mountType === 'volume' || mountType === 'tmpfs') {
    return;
  }

  for (const [key, value] of Object.entries(record)) {
    const lowerKey = key.toLowerCase();
    if (MOUNT_KEY_NAMES.has(lowerKey)) {
      if (typeof value === 'string') {
        const hostPath = extractHostPathFromBindSpec(value);
        if (isHostFilesystemPath(hostPath)) {
          out.add(hostPath);
        }
      } else if (Array.isArray(value)) {
        for (const entry of value) {
          if (typeof entry === 'string') {
            const hostPath = extractHostPathFromBindSpec(entry);
            if (isHostFilesystemPath(hostPath)) {
              out.add(hostPath);
            }
          } else if (entry && typeof entry === 'object') {
            const entryRec = entry as Record<string, unknown>;
            const entryType =
              typeof entryRec.type === 'string'
                ? entryRec.type.toLowerCase()
                : typeof entryRec.Type === 'string'
                  ? entryRec.Type.toLowerCase()
                  : undefined;
            if (entryType === 'volume' || entryType === 'tmpfs') {
              continue;
            }
            for (const pathKey of [
              'hostPath',
              'host_path',
              'host',
              'source',
              'Source',
              'src',
              'workspace',
              'path',
            ]) {
              const rawVal = entryRec[pathKey];
              if (typeof rawVal === 'string') {
                const hostPath = extractHostPathFromBindSpec(rawVal);
                if (isHostFilesystemPath(hostPath)) {
                  out.add(hostPath);
                }
              }
            }
          }
        }
      } else if (value && typeof value === 'object') {
        collectMountPathsFromJson(value, out);
      }
    } else if (value && typeof value === 'object') {
      collectMountPathsFromJson(value, out);
    }
  }
}

/**
 * Extracts mounted host workspace path(s) from `sbx inspect <name>` output,
 * supporting both JSON and key-value text formats across `sbx` versions.
 */
export function extractMountedWorkspacesFromSbxInspect(stdout: string): string[] {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const found = new Set<string>();

  // 1. Try JSON parsing (including array/object output or JSON embedded after status lines)
  const jsonStartObj = trimmed.indexOf('{');
  const jsonStartArr = trimmed.indexOf('[');
  let jsonSlice: string | undefined;
  if (jsonStartObj !== -1 && (jsonStartArr === -1 || jsonStartObj < jsonStartArr)) {
    jsonSlice = trimmed.slice(jsonStartObj);
  } else if (jsonStartArr !== -1) {
    jsonSlice = trimmed.slice(jsonStartArr);
  }

  if (jsonSlice !== undefined) {
    try {
      const parsed: unknown = JSON.parse(jsonSlice);
      collectMountPathsFromJson(parsed, found);
      if (found.size > 0) {
        return Array.from(found);
      }
    } catch {
      // Fall through to text parser
    }
  }

  // 2. Fallback: key-value / table text parser
  const linePattern =
    /^\s*(?:workspace(?:s|\s+path|\s+root)?|mount(?:ed)?(?:\s+workspace)?|host\s*path|source)\s*[:=]\s*(.+)$/i;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const match = linePattern.exec(rawLine);
    if (!match?.[1]) continue;
    let valuePart = match[1].trim();
    if (valuePart.startsWith('[') && valuePart.endsWith(']')) {
      valuePart = valuePart.slice(1, -1);
    }
    for (const part of valuePart.split(',')) {
      const hostPath = extractHostPathFromBindSpec(part);
      if (isHostFilesystemPath(hostPath)) {
        found.add(hostPath);
      }
    }
  }

  return Array.from(found);
}

/**
 * Normalizes a reported sandbox mount path so WSL (`/mnt/c/...`), Git Bash (`/c/...`),
 * and Windows (`C:\...` / `C:/...`) representations compare cleanly against `expectedCanonical`.
 */
export function normalizeMountPathForComparison(
  rawMountPath: string,
  expectedCanonical: string,
  platform: NodeJS.Platform = process.platform
): string {
  const cleaned = stripOuterQuotes(rawMountPath).replace(/\\/g, '/').replace(/\/+/g, '/');
  const expectedIsWindowsDrive = /^[a-z]:\//.test(expectedCanonical);

  if (expectedIsWindowsDrive) {
    const wslMatch = /^\/mnt\/([A-Za-z])(\/.*)?$/.exec(cleaned);
    if (wslMatch?.[1]) {
      const rest = wslMatch[2] ?? '/';
      return canonicalizeWorkspacePath(`${wslMatch[1]}:${rest}`, 'win32');
    }
    const msysMatch = /^\/([A-Za-z])(\/.*)$/.exec(cleaned);
    if (msysMatch?.[1] && msysMatch[2]) {
      return canonicalizeWorkspacePath(`${msysMatch[1]}:${msysMatch[2]}`, 'win32');
    }
    return canonicalizeWorkspacePath(cleaned, 'win32');
  }

  return canonicalizeWorkspacePath(cleaned, platform);
}

/**
 * Checks whether at least one mounted host path reported by `sbx inspect` matches
 * `workspaceRoot` after canonicalization.
 */
export function doesMountMatchWorkspace(
  mountedPaths: readonly string[],
  workspaceRoot: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (mountedPaths.length === 0) {
    return false;
  }
  const expectedCanonical = canonicalizeWorkspacePath(workspaceRoot, platform);
  return mountedPaths.some(
    (mounted) =>
      normalizeMountPathForComparison(mounted, expectedCanonical, platform) ===
      expectedCanonical
  );
}
