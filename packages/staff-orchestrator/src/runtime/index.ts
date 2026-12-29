import type { StaffConfig } from '@hro-kit/schemas';
import type { SandboxProvider } from '../sandbox/index.js';
import { AntigravityOAuthRuntime } from './antigravity-runtime.js';
import { ApiGatewayRuntime } from './api-gateway-runtime.js';
import { ClaudeCodeRuntime } from './claude-code-runtime.js';
import type { AgentRuntime } from './types.js';

export * from './types.js';
export * from './antigravity-runtime.js';
export * from './api-gateway-runtime.js';
export * from './claude-code-runtime.js';

export function createAgentRuntime(
  config: StaffConfig,
  sandbox: SandboxProvider
): AgentRuntime {
  if (config.auth.mode === 'antigravity-oauth') {
    return new AntigravityOAuthRuntime(sandbox);
  }
  if (config.auth.mode === 'claude-code') {
    return new ClaudeCodeRuntime(sandbox, config.auth);
  }
  return new ApiGatewayRuntime(sandbox, config.auth);
}
