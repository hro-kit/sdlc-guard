import type { StaffConfig } from '@hro-kit/schemas';
import { ClaudeCodeDriver } from '../drivers/agent-driver.js';
import type { SandboxProvider } from '../sandbox/index.js';
import type {
  AgentRuntime,
  RoleInvocationRequest,
  RoleInvocationResult,
} from './types.js';

/**
 * Legacy v1 `AgentRuntime` adapter delegating to `ClaudeCodeDriver` so
 * v1 `.sdlc/staff.config.json` and historical v1 `resume` flows support
 * native `claude-code` execution inside the isolated sandbox.
 */
export class ClaudeCodeRuntime implements AgentRuntime {
  readonly mode = 'claude-code' as const;
  private readonly driver: ClaudeCodeDriver;

  constructor(
    sandbox: SandboxProvider,
    authConfig?: StaffConfig['auth']
  ) {
    this.driver = new ClaudeCodeDriver(sandbox, authConfig);
  }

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
        driver: 'claude-code',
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
    return this.driver.listAvailableModels(workspaceRoot);
  }
}
