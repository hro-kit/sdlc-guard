import type { AuthMode, StaffConfig } from '@hro-kit/schemas';
import {
  CodexCliDriver,
  CopilotCliDriver,
  CursorCliDriver,
  GeminiCliDriver,
  OpenCodeDriver,
} from '../drivers/harnesses.js';
import type { AgentDriver } from '../drivers/interfaces.js';
import type { SandboxProvider } from '../sandbox/index.js';
import { AntigravityOAuthRuntime } from './antigravity-runtime.js';
import { ApiGatewayRuntime } from './api-gateway-runtime.js';
import { ClaudeCodeRuntime } from './claude-code-runtime.js';
import type {
  AgentRuntime,
  RoleInvocationRequest,
  RoleInvocationResult,
} from './types.js';

export * from './types.js';
export * from './antigravity-runtime.js';
export * from './api-gateway-runtime.js';
export * from './claude-code-runtime.js';

class AgentDriverRuntimeAdapter implements AgentRuntime {
  constructor(
    readonly mode: AuthMode,
    private readonly driver: AgentDriver
  ) {}

  async invokeRole(request: RoleInvocationRequest): Promise<RoleInvocationResult> {
    const res = await this.driver.invoke({
      runId: request.runId,
      workflowId: 'legacy-4-stage',
      nodeId: request.role,
      attempt: 1,
      agent: {
        version: '2',
        id: request.role,
        displayName: request.role,
        description: '',
        driver: this.driver.id,
        model: request.roleConfig.model,
        reasoningEffort: request.roleConfig.reasoningEffort,
        executionMode: request.roleConfig.executionMode,
        canMutateWorkspace: request.roleConfig.canMutateWorkspace,
        maxTurns: request.roleConfig.maxTurns,
        timeoutSeconds: request.roleConfig.timeoutSeconds,
        inputs: [],
        output: { kind: 'markdown' },
      },
      workspaceRoot: request.workspaceRoot,
      systemPrompt: request.systemPrompt,
      userPrompt: request.userPrompt,
      schemaRelativePath: request.schemaRelativePath,
      jsonSchema: request.jsonSchema,
    });
    return {
      rawOutput: res.rawOutput,
      parsedJson: res.parsedJson,
      modelUsed: res.modelUsed,
      durationMs: res.durationMs,
      stderr: res.stderr,
    };
  }

  async listAvailableModels(workspaceRoot: string): Promise<string> {
    if (this.driver.listAvailableModels) {
      return this.driver.listAvailableModels(workspaceRoot);
    }
    return `Harness "${this.mode}" does not expose a dynamic model list.`;
  }
}

export function createAgentRuntime(
  config: StaffConfig,
  sandbox: SandboxProvider
): AgentRuntime {
  switch (config.auth.mode) {
    case 'antigravity-oauth':
      return new AntigravityOAuthRuntime(sandbox);
    case 'claude-code':
      return new ClaudeCodeRuntime(sandbox, config.auth);
    case 'codex-cli':
      return new AgentDriverRuntimeAdapter(
        'codex-cli',
        new CodexCliDriver(sandbox, config.auth)
      );
    case 'gemini-cli':
      return new AgentDriverRuntimeAdapter(
        'gemini-cli',
        new GeminiCliDriver(sandbox, config.auth)
      );
    case 'opencode':
      return new AgentDriverRuntimeAdapter(
        'opencode',
        new OpenCodeDriver(sandbox, config.auth)
      );
    case 'copilot-cli':
      return new AgentDriverRuntimeAdapter(
        'copilot-cli',
        new CopilotCliDriver(sandbox, config.auth)
      );
    case 'cursor-cli':
      return new AgentDriverRuntimeAdapter(
        'cursor-cli',
        new CursorCliDriver(sandbox, config.auth)
      );
    case 'api-gateway':
      return new ApiGatewayRuntime(sandbox, config.auth);
  }
}
