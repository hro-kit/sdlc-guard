import type { FactorySandboxConfig, StaffConfig } from '@hro-kit/schemas';
import { DockerContainerProvider } from './docker-provider.js';
import { SbxSandboxProvider } from './sbx-provider.js';
import type { SandboxProvider } from './types.js';

export * from './types.js';
export * from './naming.js';
export * from './sbx-provider.js';
export * from './docker-provider.js';
export * from './workspace-guard.js';
export * from './worktree-manager.js';

export function createSandboxProvider(
  config: StaffConfig['sandbox'] | FactorySandboxConfig,
  workspaceRoot?: string
): SandboxProvider {
  if (config.provider === 'sbx') {
    return new SbxSandboxProvider(
      config,
      workspaceRoot !== undefined ? { defaultWorkspaceRoot: workspaceRoot } : {}
    );
  }
  return new DockerContainerProvider(
    config,
    workspaceRoot !== undefined ? { defaultWorkspaceRoot: workspaceRoot } : {}
  );
}
