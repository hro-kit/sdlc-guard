import type { StaffConfig } from '@hro-kit/schemas';
import type { SandboxProvider } from '../sandbox/index.js';
import { AntigravityOAuthRuntime } from './antigravity-runtime.js';
import { ApiGatewayRuntime } from './api-gateway-runtime.js';
import type { AgentRuntime } from './types.js';

export * from './types.js';
export * from './antigravity-runtime.js';
export * from './api-gateway-runtime.js';

export function createAgentRuntime(
  config: StaffConfig,
  sandbox: SandboxProvider
): AgentRuntime {
  if (config.auth.mode === 'antigravity-oauth') {
    return new AntigravityOAuthRuntime(sandbox);
  }
  return new ApiGatewayRuntime(sandbox, config.auth);
}
