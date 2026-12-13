import type { StaffConfig } from '@hro-kit/schemas';
import { DockerContainerProvider } from './docker-provider.js';
import { SbxSandboxProvider } from './sbx-provider.js';
import { spawnCapture, type SandboxProvider } from './types.js';

export * from './types.js';
export * from './sbx-provider.js';
export * from './docker-provider.js';

export function createSandboxProvider(config: StaffConfig['sandbox']): SandboxProvider {
  if (config.provider === 'sbx') {
    return new SbxSandboxProvider(config);
  }
  return new DockerContainerProvider(config);
}

export interface WorkspaceSnapshot {
  headSha: string;
  porcelainStatus: string;
  trackedFiles: string[];
}

/**
 * Captures git working tree state outside `.sdlc/` so we can deterministically enforce
 * that read-only roles (PM, Architect, Planner) NEVER mutate repository source files.
 */
export async function captureWorkspaceSnapshot(workspaceRoot: string): Promise<WorkspaceSnapshot> {
  const shaRes = await spawnCapture('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: workspaceRoot,
    timeoutMs: 5_000,
  }).catch(() => ({ exitCode: 1, stdout: '', stderr: '', durationMs: 0 }));

  const statusRes = await spawnCapture(
    'git',
    ['status', '--porcelain', '--untracked-files=all'],
    {
      cwd: workspaceRoot,
      timeoutMs: 5_000,
    }
  ).catch(() => ({ exitCode: 1, stdout: '', stderr: '', durationMs: 0 }));

  const filteredLines = statusRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .filter((line) => {
      const pathPart = line.slice(3).replace(/\\/g, '/');
      return !pathPart.startsWith('.sdlc/');
    });

  return {
    headSha: shaRes.exitCode === 0 ? shaRes.stdout.trim() : 'unborn',
    porcelainStatus: filteredLines.join('\n'),
    trackedFiles: filteredLines.map((line) => line.slice(3).trim()),
  };
}

export function detectUnauthorizedMutations(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot
): string[] {
  if (before.porcelainStatus === after.porcelainStatus) {
    return [];
  }
  const beforeSet = new Set(before.porcelainStatus.split('\n').filter(Boolean));
  const afterLines = after.porcelainStatus.split('\n').filter(Boolean);
  return afterLines.filter((line) => !beforeSet.has(line));
}
