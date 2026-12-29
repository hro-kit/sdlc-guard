import type { AuthMode, FactorySandboxConfig, StaffConfig } from '@hro-kit/schemas';
import { DockerContainerProvider } from './docker-provider.js';
import { SbxSandboxProvider } from './sbx-provider.js';
import type { SandboxProvider } from './types.js';

export * from './types.js';
export * from './naming.js';
export * from './sbx-provider.js';
export * from './docker-provider.js';
export * from './workspace-guard.js';
export * from './worktree-manager.js';

export interface CreateSandboxProviderOptions {
  defaultWorkspaceRoot?: string;
  authMode?: AuthMode;
}

export function createSandboxProvider(
  config: StaffConfig['sandbox'] | FactorySandboxConfig,
  defaultWorkspaceRootOrOptions?: string | CreateSandboxProviderOptions
): SandboxProvider {
  const options: CreateSandboxProviderOptions =
    typeof defaultWorkspaceRootOrOptions === 'string'
      ? { defaultWorkspaceRoot: defaultWorkspaceRootOrOptions }
      : (defaultWorkspaceRootOrOptions ?? {});

  if (config.provider === 'sbx') {
    return new SbxSandboxProvider(config, options);
  }
  return new DockerContainerProvider(config, options);
}
