import type { StaffConfig } from '@hro-kit/schemas';
import { DockerContainerProvider } from './docker-provider.js';
import { SbxSandboxProvider } from './sbx-provider.js';
import type { SandboxProvider } from './types.js';

export * from './types.js';
export * from './sbx-provider.js';
export * from './docker-provider.js';
export * from './workspace-guard.js';

export function createSandboxProvider(
  config: StaffConfig['sandbox']
): SandboxProvider {
  if (config.provider === 'sbx') {
    return new SbxSandboxProvider(config);
  }
  return new DockerContainerProvider(config);
}
