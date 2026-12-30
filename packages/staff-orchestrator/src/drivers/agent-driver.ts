import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FactoryAuthConfig, StaffRole } from '@hro-kit/schemas';
import {
  extractEnvelopeCostUsd,
  extractEnvelopeTokenUsage,
  extractStructuredJson,
  type AgentRuntime,
} from '../runtime/types.js';
import { validateSafeWorkingSubdir, type SandboxProvider } from '../sandbox/types.js';
import type {
  AgentDriver,
  AgentInvokeRequest,
  AgentInvokeResult,
} from './interfaces.js';

/**
 * First-party Antigravity (`agy`) single-OAuth `AgentDriver` executing inside
 * the isolated `SandboxProvider` (`sbx` microVM or hardened Docker).
 */
export class AntigravityOAuthDriver implements AgentDriver {
  readonly id = 'antigravity-oauth';
  readonly nativelyLoadsWorkspaceInstructions = true;

  constructor(private readonly sandbox: SandboxProvider) {}

  async invoke(request: AgentInvokeRequest): Promise<AgentInvokeResult> {
    const args: string[] = [
      'agy',
      '--output-format',
      'json',
      '--json-schema',
      request.schemaRelativePath.replace(/\\/g, '/'),
      '--mode',
      request.agent.executionMode,
      '--effort',
      request.agent.reasoningEffort,
      '--print-timeout',
      `${request.agent.timeoutSeconds}s`,
      '--disable-slash-commands',
    ];

    if (request.agent.model.trim().length > 0) {
      args.push('--model', request.agent.model.trim());
    }

    if (request.agent.canMutateWorkspace) {
      args.push('--dangerously-skip-permissions');
    }

    const readOnlyReminder = request.agent.canMutateWorkspace
      ? ''
      : '\nIMPORTANT: You are in headless read-only plan mode. Do NOT execute shell/bash commands or edit files; rely on the provided context and read-only file inspection.';

    const combinedPrompt = [
      '=== SYSTEM ROLE INSTRUCTIONS ===',
      request.systemPrompt,
      '',
      '=== TASK & UPSTREAM CONTEXT ===',
      request.userPrompt,
      '',
      'IMPORTANT: Return ONLY valid JSON conforming strictly to the provided JSON Schema.' +
        readOnlyReminder,
    ].join('\n');

    const result = await this.sandbox.exec(args, {
      workspaceRoot: request.workspaceRoot,
      ...(request.workingSubdir !== undefined
        ? { workingSubdir: request.workingSubdir }
        : {}),
      readOnlyWorkspace: !request.agent.canMutateWorkspace,
      stdin: combinedPrompt,
      timeoutSeconds: request.agent.timeoutSeconds,
    });

    if (result.exitCode !== 0) {
      const combinedErr = `${result.stderr}\n${result.stdout}`.toLowerCase();
      const authHint =
        combinedErr.includes('auth') ||
        combinedErr.includes('login') ||
        combinedErr.includes('oauth')
          ? 'Hint: If not authenticated yet, run "pnpm staff auth" once to sign in via OAuth.\n'
          : '';
      throw new Error(
        `Antigravity sandbox execution failed for node "${request.nodeId}" / agent "${request.agent.id}" (exit ${result.exitCode}).\n` +
          authHint +
          `stderr:\n${result.stderr}\nstdout:\n${result.stdout.slice(0, 800)}`
      );
    }

    const tokenUsage = extractEnvelopeTokenUsage(result.stdout);
    const parsedJson = extractStructuredJson(result.stdout);

    return {
      rawOutput: result.stdout,
      parsedJson,
      driverId: this.id,
      modelUsed: request.agent.model || 'antigravity-default',
      durationMs: result.durationMs,
      stderr: result.stderr,
      ...(tokenUsage !== undefined ? { tokenUsage } : {}),
    };
  }

  async listAvailableModels(workspaceRoot: string): Promise<string> {
    const res = await this.sandbox.exec(['agy', 'models'], {
      workspaceRoot,
      readOnlyWorkspace: true,
      timeoutSeconds: 30,
    });
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to query Antigravity models inside sandbox (exit ${res.exitCode}): ${res.stderr || res.stdout}`
      );
    }
    return res.stdout.trim();
  }
}

/**
 * First-party native Claude Code CLI (`claude`) `AgentDriver` executing strictly
 * inside the isolated `SandboxProvider` (`sbx` Claude microVM or hardened Docker).
 */
export class ClaudeCodeDriver implements AgentDriver {
  readonly id = 'claude-code';
  readonly nativelyLoadsWorkspaceInstructions = true;

  constructor(
    private readonly sandbox: SandboxProvider,
    private readonly authConfig?: FactoryAuthConfig
  ) {}

  async invoke(request: AgentInvokeRequest): Promise<AgentInvokeResult> {
    const args: string[] = [
      'claude',
      '-p',
      '--output-format',
      'json',
      '--json-schema',
      JSON.stringify(request.jsonSchema),
      '--no-session-persistence',
      '--max-turns',
      String(request.agent.maxTurns),
      '--effort',
      request.agent.reasoningEffort,
    ];

    const trimmedModel = request.agent.model.trim();
    if (trimmedModel.length > 0) {
      args.push('--model', trimmedModel);
    }

    if (!request.agent.canMutateWorkspace) {
      args.push(
        '--permission-mode',
        'plan',
        '--disallowedTools',
        'Edit,Write,NotebookEdit,Bash'
      );
    } else if (request.agent.executionMode === 'auto') {
      args.push('--dangerously-skip-permissions');
    } else if (request.agent.executionMode === 'accept-edits') {
      args.push('--permission-mode', 'acceptEdits');
    } else if (request.agent.executionMode === 'plan') {
      args.push('--permission-mode', 'plan');
    }

    const readOnlyReminder = request.agent.canMutateWorkspace
      ? ''
      : '\nIMPORTANT: You are in headless read-only plan mode. Do NOT execute shell/bash commands or edit files; rely on the provided context and read-only file inspection.';

    const combinedPrompt = [
      '=== SYSTEM ROLE INSTRUCTIONS ===',
      request.systemPrompt,
      '',
      '=== TASK & UPSTREAM CONTEXT ===',
      request.userPrompt,
      '',
      'IMPORTANT: Return ONLY valid JSON conforming strictly to the provided JSON Schema.' +
        readOnlyReminder,
    ].join('\n');

    const forwardedEnv: Record<string, string> = {};
    if (process.env.ANTHROPIC_API_KEY) {
      forwardedEnv.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
    }
    const configuredKeyVar = this.authConfig?.apiKeyEnvVar?.trim();
    if (
      configuredKeyVar &&
      configuredKeyVar !== 'GEMINI_API_KEY' &&
      process.env[configuredKeyVar]
    ) {
      forwardedEnv[configuredKeyVar] = process.env[configuredKeyVar]!;
    }

    const result = await this.sandbox.exec(args, {
      workspaceRoot: request.workspaceRoot,
      ...(request.workingSubdir !== undefined
        ? { workingSubdir: request.workingSubdir }
        : {}),
      readOnlyWorkspace: !request.agent.canMutateWorkspace,
      ...(Object.keys(forwardedEnv).length > 0 ? { env: forwardedEnv } : {}),
      stdin: combinedPrompt,
      timeoutSeconds: request.agent.timeoutSeconds,
    });

    if (result.exitCode !== 0) {
      const combinedErr = `${result.stderr}\n${result.stdout}`.toLowerCase();
      const authHint =
        combinedErr.includes('auth') ||
        combinedErr.includes('login') ||
        combinedErr.includes('oauth') ||
        combinedErr.includes('api key') ||
        combinedErr.includes('unauthorized')
          ? 'Hint: If not authenticated yet, run "pnpm staff auth" once to sign in to Claude Code inside the sandbox (or configure "sbx secret set anthropic").\n'
          : '';
      throw new Error(
        `Claude Code sandbox execution failed for node "${request.nodeId}" / agent "${request.agent.id}" (exit ${result.exitCode}).\n` +
          authHint +
          `stderr:\n${result.stderr}\nstdout:\n${result.stdout.slice(0, 800)}`
      );
    }

    const tokenUsage = extractEnvelopeTokenUsage(result.stdout);
    const estimatedCostUsd = extractEnvelopeCostUsd(result.stdout);
    const parsedJson = extractStructuredJson(result.stdout);

    return {
      rawOutput: result.stdout,
      parsedJson,
      driverId: this.id,
      modelUsed: trimmedModel || 'claude-code-default',
      durationMs: result.durationMs,
      stderr: result.stderr,
      ...(tokenUsage !== undefined ? { tokenUsage } : {}),
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    };
  }

  async listAvailableModels(_workspaceRoot: string): Promise<string> {
    return [
      'Auth mode: claude-code (native Claude Code CLI inside isolated sandbox)',
      'Configure per-agent models in .sdlc/config.yaml or .sdlc/agents/*.yaml using Claude Code aliases or full Anthropic model IDs:',
      '  - Aliases:  sonnet, opus, haiku (or leave "" for Claude Code default)',
      '  - Full IDs: e.g. claude-sonnet-4-6, claude-opus-4-6, claude-haiku-4-5',
      'Authentication setup (one-time inside sandbox):',
      '  - Interactive OAuth / subscription login: pnpm staff auth',
      '  - Or sbx API credential proxy:            sbx secret set anthropic',
    ].join('\n');
  }
}

/**
 * First-party enterprise single-credential / unified LLM Gateway `AgentDriver`.
 *
 * Namespaces temp job files by `${runId}-${nodeId}-${sliceId ?? 'main'}-${attempt}.json`
 * so concurrent read-only nodes never collide.
 */
export class ApiGatewayDriver implements AgentDriver {
  readonly id = 'api-gateway';
  readonly nativelyLoadsWorkspaceInstructions = false;

  constructor(
    private readonly sandbox: SandboxProvider,
    private readonly authConfig: FactoryAuthConfig
  ) {}

  async invoke(request: AgentInvokeRequest): Promise<AgentInvokeResult> {
    const effectiveBaseDir =
      request.workingSubdir !== undefined
        ? path.join(
            request.workspaceRoot,
            validateSafeWorkingSubdir(
              request.workspaceRoot,
              request.workingSubdir
            )
          )
        : request.workspaceRoot;

    const payloadDir = path.join(effectiveBaseDir, '.sdlc', 'tmp');
    mkdirSync(payloadDir, { recursive: true });
    const sliceSegment = request.sliceId ?? 'main';
    const jobRelPath = `.sdlc/tmp/api-job-${request.runId}-${request.nodeId}-${sliceSegment}-${request.attempt}.json`;
    const jobAbsPath = path.join(effectiveBaseDir, jobRelPath);

    const jobPayload = {
      provider: this.authConfig.apiProvider,
      apiBaseUrl: this.authConfig.apiBaseUrl,
      apiKeyEnvVar: this.authConfig.apiKeyEnvVar,
      model: request.agent.model,
      reasoningEffort: request.agent.reasoningEffort,
      canMutateWorkspace: request.agent.canMutateWorkspace,
      maxTurns: request.agent.maxTurns,
      systemPrompt: request.systemPrompt,
      userPrompt: request.userPrompt,
      jsonSchema: request.jsonSchema,
    };
    writeFileSync(jobAbsPath, JSON.stringify(jobPayload, null, 2), 'utf8');

    const forwardedEnv: Record<string, string> = {};
    const hostKey = process.env[this.authConfig.apiKeyEnvVar];
    if (hostKey) {
      forwardedEnv[this.authConfig.apiKeyEnvVar] = hostKey;
    }

    // Resolve worker script path relative to execution directory inside sandbox
    const workerScriptFromRoot =
      'packages/staff-orchestrator/dist/runtime/sandbox-api-worker.js';
    const workerArg =
      request.workingSubdir !== undefined
        ? path.posix.relative(
            validateSafeWorkingSubdir(
              request.workspaceRoot,
              request.workingSubdir
            ),
            workerScriptFromRoot
          )
        : workerScriptFromRoot;

    const res = await this.sandbox.exec(['node', workerArg, jobRelPath], {
      workspaceRoot: request.workspaceRoot,
      ...(request.workingSubdir !== undefined
        ? { workingSubdir: request.workingSubdir }
        : {}),
      readOnlyWorkspace: !request.agent.canMutateWorkspace,
      env: forwardedEnv,
      timeoutSeconds: request.agent.timeoutSeconds,
    });

    if (res.exitCode !== 0) {
      throw new Error(
        `API Gateway sandbox worker failed for node "${request.nodeId}" / agent "${request.agent.id}" (exit ${res.exitCode}):\n` +
          `stderr:\n${res.stderr}\nstdout:\n${res.stdout.slice(0, 800)}`
      );
    }

    const tokenUsage = extractEnvelopeTokenUsage(res.stdout);
    const parsedJson = extractStructuredJson(res.stdout);
    return {
      rawOutput: res.stdout,
      parsedJson,
      driverId: this.id,
      modelUsed: `${this.authConfig.apiProvider}:${request.agent.model}`,
      durationMs: res.durationMs,
      stderr: res.stderr,
      ...(tokenUsage !== undefined ? { tokenUsage } : {}),
    };
  }

  async listAvailableModels(_workspaceRoot: string): Promise<string> {
    return [
      `Auth mode: api-gateway (provider: ${this.authConfig.apiProvider})`,
      'Configure per-agent models in .sdlc/config.yaml or .sdlc/agents/*.yaml using a single shared credential:',
      `  - Set once via sbx proxy:  sbx secret set ${this.authConfig.sbxSecretName}`,
      `  - Or single env var:       ${this.authConfig.apiKeyEnvVar}`,
    ].join('\n');
  }
}

/**
 * Backwards-compatibility adapter wrapping a v1 `AgentRuntime` as a Layer 3 `AgentDriver`.
 */
export class AgentRuntimeAdapter implements AgentDriver {
  readonly id: string;
  readonly nativelyLoadsWorkspaceInstructions: boolean;

  constructor(
    private readonly runtime: AgentRuntime,
    id?: string
  ) {
    this.id = id ?? runtime.mode;
    this.nativelyLoadsWorkspaceInstructions =
      runtime.mode === 'antigravity-oauth' ||
      runtime.mode === 'claude-code' ||
      runtime.mode === 'codex-cli' ||
      runtime.mode === 'opencode';
  }

  async invoke(request: AgentInvokeRequest): Promise<AgentInvokeResult> {
    const roleFallback = (
      ['product-manager', 'architect', 'planner', 'executor'].includes(
        request.agent.id
      )
        ? request.agent.id
        : 'executor'
    ) as StaffRole;

    const res = await this.runtime.invokeRole({
      runId: request.runId,
      role: roleFallback,
      roleConfig: {
        enabled: true,
        model: request.agent.model,
        reasoningEffort: request.agent.reasoningEffort,
        executionMode: request.agent.executionMode,
        canMutateWorkspace: request.agent.canMutateWorkspace,
        maxTurns: request.agent.maxTurns,
        timeoutSeconds: request.agent.timeoutSeconds,
      },
      workspaceRoot: request.workspaceRoot,
      systemPrompt: request.systemPrompt,
      userPrompt: request.userPrompt,
      schemaRelativePath: request.schemaRelativePath,
      jsonSchema: request.jsonSchema,
    });

    const tokenUsage = extractEnvelopeTokenUsage(res.rawOutput);
    const estimatedCostUsd = extractEnvelopeCostUsd(res.rawOutput);
    return {
      rawOutput: res.rawOutput,
      parsedJson: res.parsedJson,
      driverId: this.id,
      modelUsed: res.modelUsed,
      durationMs: res.durationMs,
      stderr: res.stderr,
      ...(tokenUsage !== undefined ? { tokenUsage } : {}),
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    };
  }

  async listAvailableModels(workspaceRoot: string): Promise<string> {
    return this.runtime.listAvailableModels(workspaceRoot);
  }
}
