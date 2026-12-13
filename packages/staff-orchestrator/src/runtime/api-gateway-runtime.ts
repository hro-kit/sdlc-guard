import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { StaffConfig } from '@hro-kit/schemas';
import type { SandboxProvider } from '../sandbox/index.js';
import {
  extractStructuredJson,
  type AgentRuntime,
  type RoleInvocationRequest,
  type RoleInvocationResult,
} from './types.js';

/**
 * Enterprise BYO single-credential / unified LLM Gateway runtime.
 *
 * Uses ONE shared API key or OAuth/OIDC gateway token (configured once via
 * `sbx secret set <name>` or a single env var) across ALL 4 agents and ALL models,
 * executing a role-scoped worker strictly inside the sandbox container/microVM.
 */
export class ApiGatewayRuntime implements AgentRuntime {
  readonly mode = 'api-gateway' as const;

  constructor(
    private readonly sandbox: SandboxProvider,
    private readonly authConfig: StaffConfig['auth']
  ) {}

  async invokeRole(request: RoleInvocationRequest): Promise<RoleInvocationResult> {
    const payloadDir = path.join(request.workspaceRoot, '.sdlc', 'tmp');
    mkdirSync(payloadDir, { recursive: true });
    const jobRelPath = `.sdlc/tmp/api-job-${request.runId}-${request.role}.json`;
    const jobAbsPath = path.join(request.workspaceRoot, jobRelPath);

    const jobPayload = {
      provider: this.authConfig.apiProvider,
      apiBaseUrl: this.authConfig.apiBaseUrl,
      apiKeyEnvVar: this.authConfig.apiKeyEnvVar,
      model: request.roleConfig.model,
      reasoningEffort: request.roleConfig.reasoningEffort,
      canMutateWorkspace: request.roleConfig.canMutateWorkspace,
      maxTurns: request.roleConfig.maxTurns,
      systemPrompt: request.systemPrompt,
      userPrompt: request.userPrompt,
      jsonSchema: request.jsonSchema,
    };
    writeFileSync(jobAbsPath, JSON.stringify(jobPayload, null, 2), 'utf8');

    // Pass through the single configured API key env var only if present on host
    // (when using `sbx secret set`, sbx injects a sentinel proxy credential automatically).
    const forwardedEnv: Record<string, string> = {};
    const hostKey = process.env[this.authConfig.apiKeyEnvVar];
    if (hostKey) {
      forwardedEnv[this.authConfig.apiKeyEnvVar] = hostKey;
    }

    const res = await this.sandbox.exec(
      ['node', 'packages/staff-orchestrator/dist/runtime/sandbox-api-worker.js', jobRelPath],
      {
        workspaceRoot: request.workspaceRoot,
        readOnlyWorkspace: !request.roleConfig.canMutateWorkspace,
        env: forwardedEnv,
        timeoutSeconds: request.roleConfig.timeoutSeconds,
      }
    );

    if (res.exitCode !== 0) {
      throw new Error(
        `API Gateway sandbox worker failed for role "${request.role}" (exit ${res.exitCode}):\n` +
          `stderr:\n${res.stderr}\nstdout:\n${res.stdout.slice(0, 800)}`
      );
    }

    const parsedJson = extractStructuredJson(res.stdout);
    return {
      rawOutput: res.stdout,
      parsedJson,
      modelUsed: `${this.authConfig.apiProvider}:${request.roleConfig.model}`,
      durationMs: res.durationMs,
      stderr: res.stderr,
    };
  }

  async listAvailableModels(_workspaceRoot: string): Promise<string> {
    return [
      `Auth mode: api-gateway (provider: ${this.authConfig.apiProvider})`,
      'Configure per-role models in .sdlc/staff.config.json using a single shared credential:',
      `  - Set once via sbx proxy:  sbx secret set ${this.authConfig.sbxSecretName}`,
      `  - Or single env var:       ${this.authConfig.apiKeyEnvVar}`,
      'Recommended split:',
      '  - product-manager / architect / planner: high-reasoning model (e.g. gemini-2.5-pro, claude-opus-4-20250514, o3)',
      '  - executor: fast coding model (e.g. gemini-2.5-flash, claude-sonnet-4-20250514, gpt-4.1-mini)',
    ].join('\n');
  }
}
