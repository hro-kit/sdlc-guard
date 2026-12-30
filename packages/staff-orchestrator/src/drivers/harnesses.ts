import type {
  AuthMode,
  FactoryAuthConfig,
  FactorySandboxConfig,
  SbxAgent,
} from '@hro-kit/schemas';
import {
  extractEnvelopeCostUsd,
  extractEnvelopeTokenUsage,
  extractStructuredJson,
} from '../runtime/types.js';
import type { SandboxProvider } from '../sandbox/types.js';
import type {
  AgentDriver,
  AgentInvokeRequest,
  AgentInvokeResult,
} from './interfaces.js';

export type NativeCliHarnessId = Exclude<AuthMode, 'api-gateway'>;

export interface HarnessDescriptor {
  readonly id: NativeCliHarnessId;
  readonly displayName: string;
  readonly binary: string;
  readonly sbxAgent: SbxAgent;
  readonly nativelyLoadsWorkspaceInstructions: boolean;
  readonly defaultSbxSecretName?: string;
  readonly envApiKeyVars: readonly string[];
  readonly interactiveAuthCommand: readonly string[];
  readonly authInstructions: readonly string[];
  readonly modelGuideLines: readonly string[];
}

export const CLI_HARNESS_DESCRIPTORS: Record<NativeCliHarnessId, HarnessDescriptor> = {
  'antigravity-oauth': {
    id: 'antigravity-oauth',
    displayName: 'Google Antigravity (agy)',
    binary: 'agy',
    sbxAgent: 'antigravity',
    nativelyLoadsWorkspaceInstructions: true,
    defaultSbxSecretName: 'google',
    envApiKeyVars: ['GEMINI_API_KEY'],
    interactiveAuthCommand: ['agy'],
    authInstructions: [
      '1. If sbx prompts for an optional "google" API key, choose SKIP to use your Gemini Pro OAuth subscription.',
      '2. Complete the Google sign-in URL in your browser and paste the callback URL back here.',
      '3. Once Antigravity is authenticated, exit (/exit). All built-in and custom agents will share this single session.',
    ],
    modelGuideLines: [
      'Run "pnpm staff models" inside an authenticated sandbox to list available Antigravity models.',
    ],
  },
  'claude-code': {
    id: 'claude-code',
    displayName: 'Anthropic Claude Code (claude)',
    binary: 'claude',
    sbxAgent: 'claude',
    nativelyLoadsWorkspaceInstructions: true,
    defaultSbxSecretName: 'anthropic',
    envApiKeyVars: ['ANTHROPIC_API_KEY'],
    interactiveAuthCommand: ['claude'],
    authInstructions: [
      '1. Complete the Claude Code sign-in flow in your browser (or skip any API key prompt to use your Claude subscription OAuth).',
      '2. Once Claude Code is authenticated, exit (/exit). All built-in and custom agents will share this single session.',
      '   (If you prefer API billing via the sbx host proxy, run: sbx secret set anthropic)',
    ],
    modelGuideLines: [
      'Auth mode: claude-code (native Claude Code CLI inside isolated sandbox)',
      'Configure per-agent models using Claude Code aliases (sonnet, opus, haiku), "" for default, or full Anthropic model IDs.',
    ],
  },
  'codex-cli': {
    id: 'codex-cli',
    displayName: 'OpenAI Codex CLI (codex)',
    binary: 'codex',
    sbxAgent: 'codex',
    nativelyLoadsWorkspaceInstructions: true,
    defaultSbxSecretName: 'openai',
    envApiKeyVars: ['OPENAI_API_KEY'],
    interactiveAuthCommand: ['codex'],
    authInstructions: [
      '1. Complete the ChatGPT / OpenAI sign-in prompt inside the sandbox (or configure an API key via "sbx secret set openai").',
      '2. Once Codex is authenticated, exit the interactive session.',
      '3. All staff agents will reuse this single Codex session inside the isolated sandbox.',
    ],
    modelGuideLines: [
      'Auth mode: codex-cli (native OpenAI Codex CLI `codex exec` inside isolated sandbox)',
      'Auth:      ChatGPT OAuth via "pnpm staff auth", "sbx secret set openai", or OPENAI_API_KEY',
      'Configure per-agent model IDs in .sdlc/config.yaml (leave "" to use Codex default model).',
      'See current OpenAI / Codex model IDs at https://platform.openai.com/docs/models',
    ],
  },
  'gemini-cli': {
    id: 'gemini-cli',
    displayName: 'Google Gemini CLI (gemini)',
    binary: 'gemini',
    sbxAgent: 'gemini',
    nativelyLoadsWorkspaceInstructions: false,
    defaultSbxSecretName: 'google',
    envApiKeyVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    interactiveAuthCommand: ['gemini'],
    authInstructions: [
      '1. Complete the Google OAuth login inside the sandbox (or configure an API key via "sbx secret set google").',
      '2. Once Gemini CLI is authenticated, exit (/quit).',
      '3. All staff agents will reuse this single Gemini CLI session inside the isolated sandbox.',
    ],
    modelGuideLines: [
      'Auth mode: gemini-cli (native Google Gemini CLI `gemini -p` inside isolated sandbox)',
      'Auth:      Google OAuth via "pnpm staff auth", "sbx secret set google", or GEMINI_API_KEY',
      'Configure per-agent model IDs in .sdlc/config.yaml (leave "" to use Gemini CLI default model).',
      'See current Gemini models at https://ai.google.dev/gemini-api/docs/models',
    ],
  },
  opencode: {
    id: 'opencode',
    displayName: 'OpenCode (opencode)',
    binary: 'opencode',
    sbxAgent: 'opencode',
    nativelyLoadsWorkspaceInstructions: true,
    envApiKeyVars: [
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'XAI_API_KEY',
      'OPENROUTER_API_KEY',
    ],
    interactiveAuthCommand: ['opencode'],
    authInstructions: [
      '1. Configure your preferred provider(s) inside OpenCode (or set host proxy secrets via "sbx secret set <provider>").',
      '2. Once authenticated, exit OpenCode.',
      '3. Set per-agent models in .sdlc/config.yaml using OpenCode "provider/model" syntax (or leave "" for your default).',
    ],
    modelGuideLines: [
      'Auth mode: opencode (native OpenCode `opencode run --format json` inside isolated sandbox)',
      'Auth:      Interactive provider auth via "pnpm staff auth" or provider API keys (Anthropic, OpenAI, Gemini, xAI, OpenRouter, etc.)',
      'Configure per-agent models in .sdlc/config.yaml using "provider/model" syntax (leave "" for default).',
    ],
  },
  'copilot-cli': {
    id: 'copilot-cli',
    displayName: 'GitHub Copilot CLI (copilot)',
    binary: 'copilot',
    sbxAgent: 'copilot',
    nativelyLoadsWorkspaceInstructions: false,
    defaultSbxSecretName: 'github',
    envApiKeyVars: ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
    interactiveAuthCommand: ['copilot'],
    authInstructions: [
      '1. Complete GitHub device/OAuth sign-in inside the sandbox (or provide a token via GH_TOKEN / GITHUB_TOKEN).',
      '2. Once Copilot CLI is authenticated, exit the interactive session.',
      '3. All staff agents will reuse this single GitHub Copilot session inside the isolated sandbox.',
    ],
    modelGuideLines: [
      'Auth mode: copilot-cli (native GitHub Copilot CLI `copilot -p` inside isolated sandbox)',
      'Auth:      GitHub OAuth via "pnpm staff auth" or GH_TOKEN / GITHUB_TOKEN',
      'Configure per-agent model IDs in .sdlc/config.yaml (leave "" to use Copilot default model).',
    ],
  },
  'cursor-cli': {
    id: 'cursor-cli',
    displayName: 'Cursor CLI (cursor-agent)',
    binary: 'cursor-agent',
    sbxAgent: 'cursor',
    nativelyLoadsWorkspaceInstructions: false,
    defaultSbxSecretName: 'cursor',
    envApiKeyVars: ['CURSOR_API_KEY'],
    interactiveAuthCommand: ['cursor-agent'],
    authInstructions: [
      '1. Complete Cursor authentication inside the sandbox (or provide CURSOR_API_KEY).',
      '2. Once Cursor CLI is authenticated, exit the interactive session.',
      '3. All staff agents will reuse this single Cursor session inside the isolated sandbox.',
    ],
    modelGuideLines: [
      'Auth mode: cursor-cli (native Cursor CLI `cursor-agent -p` inside isolated sandbox)',
      'Auth:      Cursor OAuth via "pnpm staff auth" or CURSOR_API_KEY',
      'Configure per-agent model IDs in .sdlc/config.yaml (leave "" to use Cursor default model).',
    ],
  },
};

export function isNativeCliHarness(mode: AuthMode): mode is NativeCliHarnessId {
  return mode !== 'api-gateway';
}

export function getHarnessDescriptor(mode: AuthMode): HarnessDescriptor | undefined {
  if (!isNativeCliHarness(mode)) {
    return undefined;
  }
  return CLI_HARNESS_DESCRIPTORS[mode];
}

export function listSupportedHarnesses(): HarnessDescriptor[] {
  return Object.values(CLI_HARNESS_DESCRIPTORS);
}

/**
 * Resolves the Docker Sandboxes (`sbx`) agent template from sandbox & auth config.
 * Explicit `sandbox.sbxAgent` takes precedence; otherwise inferred from `auth.mode`.
 */
export function resolveSbxAgent(
  sandboxConfig: Pick<FactorySandboxConfig, 'sbxAgent'>,
  authMode?: AuthMode
): SbxAgent {
  if (sandboxConfig.sbxAgent) {
    return sandboxConfig.sbxAgent;
  }
  if (authMode && isNativeCliHarness(authMode)) {
    return CLI_HARNESS_DESCRIPTORS[authMode].sbxAgent;
  }
  return 'antigravity';
}

export function getInteractiveAuthCommandForSbxAgent(sbxAgent: SbxAgent): string {
  switch (sbxAgent) {
    case 'antigravity':
      return 'agy';
    case 'claude':
      return 'claude';
    case 'codex':
      return 'codex';
    case 'gemini':
      return 'gemini';
    case 'opencode':
      return 'opencode';
    case 'copilot':
      return 'copilot';
    case 'cursor':
      return 'cursor-agent';
    case 'shell':
      return 'sh';
  }
}

export function getInteractiveDockerAuthCommand(authMode?: AuthMode): string {
  if (!authMode || authMode === 'antigravity-oauth' || authMode === 'api-gateway') {
    return 'sh';
  }
  return CLI_HARNESS_DESCRIPTORS[authMode].binary;
}

function buildHarnessPrompt(
  request: AgentInvokeRequest,
  options: { includeInlineSchema: boolean }
): string {
  const readOnlyReminder = request.agent.canMutateWorkspace
    ? ''
    : '\nIMPORTANT: You are in headless read-only plan mode. Do NOT execute shell/bash commands or edit files; rely on the provided context and read-only file inspection.';

  const parts: string[] = [
    '=== SYSTEM ROLE INSTRUCTIONS ===',
    request.systemPrompt,
    '',
    '=== TASK & UPSTREAM CONTEXT ===',
    request.userPrompt,
  ];

  if (options.includeInlineSchema) {
    parts.push(
      '',
      '=== REQUIRED OUTPUT JSON SCHEMA ===',
      JSON.stringify(request.jsonSchema, null, 2)
    );
  }

  parts.push(
    '',
    'IMPORTANT: Return ONLY valid JSON conforming strictly to the provided JSON Schema.' +
      readOnlyReminder
  );

  return parts.join('\n');
}

function collectForwardedEnv(
  descriptor: HarnessDescriptor,
  authConfig?: Pick<FactoryAuthConfig, 'mode' | 'apiKeyEnvVar'>
): Record<string, string> | undefined {
  const names = new Set<string>(descriptor.envApiKeyVars);
  const configuredVar = authConfig?.apiKeyEnvVar?.trim();
  if (
    configuredVar &&
    authConfig?.mode === descriptor.id &&
    (configuredVar !== 'GEMINI_API_KEY' ||
      descriptor.envApiKeyVars.includes('GEMINI_API_KEY'))
  ) {
    names.add(configuredVar);
  }
  const forwarded: Record<string, string> = {};
  for (const key of names) {
    const val = process.env[key];
    if (val !== undefined && val.length > 0) {
      forwarded[key] = val;
    }
  }
  return Object.keys(forwarded).length > 0 ? forwarded : undefined;
}

async function executeCliHarness(params: {
  descriptor: HarnessDescriptor;
  sandbox: SandboxProvider;
  args: string[];
  request: AgentInvokeRequest;
  stdin: string;
  authConfig?: Pick<FactoryAuthConfig, 'mode' | 'apiKeyEnvVar'>;
  defaultModelLabel: string;
}): Promise<AgentInvokeResult> {
  const { descriptor, sandbox, args, request, stdin, authConfig, defaultModelLabel } = params;
  const forwardedEnv = collectForwardedEnv(descriptor, authConfig);

  const result = await sandbox.exec(args, {
    workspaceRoot: request.workspaceRoot,
    ...(request.workingSubdir !== undefined
      ? { workingSubdir: request.workingSubdir }
      : {}),
    readOnlyWorkspace: !request.agent.canMutateWorkspace,
    stdin,
    ...(forwardedEnv !== undefined ? { env: forwardedEnv } : {}),
    timeoutSeconds: request.agent.timeoutSeconds,
  });

  if (result.exitCode !== 0) {
    const combinedErr = `${result.stderr}\n${result.stdout}`.toLowerCase();
    const looksLikeAuthError =
      combinedErr.includes('auth') ||
      combinedErr.includes('login') ||
      combinedErr.includes('oauth') ||
      combinedErr.includes('unauthorized') ||
      combinedErr.includes('api key') ||
      combinedErr.includes('401');
    const authHint = looksLikeAuthError
      ? `Hint: Authenticate ${descriptor.displayName} once via "pnpm staff auth"` +
        (descriptor.defaultSbxSecretName
          ? ` or configure a secret via "sbx secret set ${descriptor.defaultSbxSecretName}".\n`
          : '.\n')
      : '';
    throw new Error(
      `${descriptor.displayName} sandbox execution failed for node "${request.nodeId}" / agent "${request.agent.id}" (exit ${result.exitCode}).\n` +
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
    driverId: descriptor.id,
    modelUsed: request.agent.model.trim() || defaultModelLabel,
    durationMs: result.durationMs,
    stderr: result.stderr,
    ...(tokenUsage !== undefined ? { tokenUsage } : {}),
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
  };
}

/**
 * Native OpenAI Codex CLI (`codex exec`) AgentDriver executing inside the isolated sandbox.
 * Uses native `--output-schema`, `--sandbox read-only|workspace-write`, `--json` NDJSON output,
 * `-c model_reasoning_effort=...`, and stdin (`-`) to avoid argv length limits.
 */
export class CodexCliDriver implements AgentDriver {
  readonly id = 'codex-cli' as const;
  readonly nativelyLoadsWorkspaceInstructions = true;
  private readonly descriptor = CLI_HARNESS_DESCRIPTORS['codex-cli'];

  constructor(
    private readonly sandbox: SandboxProvider,
    private readonly authConfig?: Pick<FactoryAuthConfig, 'mode' | 'apiKeyEnvVar'>
  ) {}

  async invoke(request: AgentInvokeRequest): Promise<AgentInvokeResult> {
    const effort =
      request.agent.reasoningEffort === 'max'
        ? 'xhigh'
        : request.agent.reasoningEffort;

    const args: string[] = [
      'codex',
      'exec',
      '--json',
      '--output-schema',
      request.schemaRelativePath.replace(/\\/g, '/'),
      '--sandbox',
      request.agent.canMutateWorkspace ? 'workspace-write' : 'read-only',
      '-c',
      `model_reasoning_effort=${effort}`,
    ];

    if (request.agent.model.trim().length > 0) {
      args.push('-m', request.agent.model.trim());
    }

    // Read full prompt from stdin to avoid OS argv limits
    args.push('-');

    return executeCliHarness({
      descriptor: this.descriptor,
      sandbox: this.sandbox,
      args,
      request,
      stdin: buildHarnessPrompt(request, { includeInlineSchema: false }),
      authConfig: this.authConfig,
      defaultModelLabel: 'codex-default',
    });
  }

  async listAvailableModels(_workspaceRoot: string): Promise<string> {
    return this.descriptor.modelGuideLines.join('\n');
  }
}

/**
 * Native Google Gemini CLI (`gemini -p`) AgentDriver executing inside the isolated sandbox.
 */
export class GeminiCliDriver implements AgentDriver {
  readonly id = 'gemini-cli' as const;
  readonly nativelyLoadsWorkspaceInstructions = false;
  private readonly descriptor = CLI_HARNESS_DESCRIPTORS['gemini-cli'];

  constructor(
    private readonly sandbox: SandboxProvider,
    private readonly authConfig?: Pick<FactoryAuthConfig, 'mode' | 'apiKeyEnvVar'>
  ) {}

  async invoke(request: AgentInvokeRequest): Promise<AgentInvokeResult> {
    const args: string[] = [
      'gemini',
      '-p',
      'Follow the instructions provided on stdin and return ONLY valid JSON conforming strictly to the provided JSON Schema.',
      '--output-format',
      'json',
      '--approval-mode',
      request.agent.canMutateWorkspace ? 'yolo' : 'default',
    ];

    if (request.agent.model.trim().length > 0) {
      args.push('-m', request.agent.model.trim());
    }

    return executeCliHarness({
      descriptor: this.descriptor,
      sandbox: this.sandbox,
      args,
      request,
      stdin: buildHarnessPrompt(request, { includeInlineSchema: true }),
      authConfig: this.authConfig,
      defaultModelLabel: 'gemini-default',
    });
  }

  async listAvailableModels(_workspaceRoot: string): Promise<string> {
    return this.descriptor.modelGuideLines.join('\n');
  }
}

/**
 * Native OpenCode (`opencode run`) open-source model-agnostic AgentDriver.
 * Supports 75+ model providers (`provider/model`), NDJSON output, and `plan` vs `build` agents.
 */
export class OpenCodeDriver implements AgentDriver {
  readonly id = 'opencode' as const;
  readonly nativelyLoadsWorkspaceInstructions = true;
  private readonly descriptor = CLI_HARNESS_DESCRIPTORS.opencode;

  constructor(
    private readonly sandbox: SandboxProvider,
    private readonly authConfig?: Pick<FactoryAuthConfig, 'mode' | 'apiKeyEnvVar'>
  ) {}

  async invoke(request: AgentInvokeRequest): Promise<AgentInvokeResult> {
    const args: string[] = [
      'opencode',
      'run',
      '--format',
      'json',
      '--agent',
      request.agent.canMutateWorkspace ? 'build' : 'plan',
    ];

    if (request.agent.model.trim().length > 0) {
      args.push('--model', request.agent.model.trim());
    }

    return executeCliHarness({
      descriptor: this.descriptor,
      sandbox: this.sandbox,
      args,
      request,
      stdin: buildHarnessPrompt(request, { includeInlineSchema: true }),
      authConfig: this.authConfig,
      defaultModelLabel: 'opencode-default',
    });
  }

  async listAvailableModels(workspaceRoot: string): Promise<string> {
    try {
      const res = await this.sandbox.exec(['opencode', 'models'], {
        workspaceRoot,
        readOnlyWorkspace: true,
        timeoutSeconds: 30,
      });
      if (res.exitCode === 0 && res.stdout.trim().length > 0) {
        return res.stdout.trim();
      }
    } catch {
      // Fall back to static guidance when sandbox is not yet initialized
    }
    return this.descriptor.modelGuideLines.join('\n');
  }
}

/**
 * Native GitHub Copilot CLI (`copilot -p`) AgentDriver executing inside the isolated sandbox.
 */
export class CopilotCliDriver implements AgentDriver {
  readonly id = 'copilot-cli' as const;
  readonly nativelyLoadsWorkspaceInstructions = false;
  private readonly descriptor = CLI_HARNESS_DESCRIPTORS['copilot-cli'];

  constructor(
    private readonly sandbox: SandboxProvider,
    private readonly authConfig?: Pick<FactoryAuthConfig, 'mode' | 'apiKeyEnvVar'>
  ) {}

  async invoke(request: AgentInvokeRequest): Promise<AgentInvokeResult> {
    const args: string[] = [
      'copilot',
      '-p',
      'Follow the instructions provided on stdin and return ONLY valid JSON conforming strictly to the provided JSON Schema.',
      '--output-format',
      'json',
    ];

    if (request.agent.model.trim().length > 0) {
      args.push('--model', request.agent.model.trim());
    }

    if (request.agent.canMutateWorkspace) {
      args.push('--allow-all-tools');
    }

    return executeCliHarness({
      descriptor: this.descriptor,
      sandbox: this.sandbox,
      args,
      request,
      stdin: buildHarnessPrompt(request, { includeInlineSchema: true }),
      authConfig: this.authConfig,
      defaultModelLabel: 'copilot-default',
    });
  }

  async listAvailableModels(_workspaceRoot: string): Promise<string> {
    return this.descriptor.modelGuideLines.join('\n');
  }
}

/**
 * Native Cursor CLI (`cursor-agent -p`) AgentDriver executing inside the isolated sandbox.
 */
export class CursorCliDriver implements AgentDriver {
  readonly id = 'cursor-cli' as const;
  readonly nativelyLoadsWorkspaceInstructions = false;
  private readonly descriptor = CLI_HARNESS_DESCRIPTORS['cursor-cli'];

  constructor(
    private readonly sandbox: SandboxProvider,
    private readonly authConfig?: Pick<FactoryAuthConfig, 'mode' | 'apiKeyEnvVar'>
  ) {}

  async invoke(request: AgentInvokeRequest): Promise<AgentInvokeResult> {
    const args: string[] = [
      'cursor-agent',
      '-p',
      'Follow the instructions provided on stdin and return ONLY valid JSON conforming strictly to the provided JSON Schema.',
      '--output-format',
      'json',
    ];

    if (request.agent.model.trim().length > 0) {
      args.push('--model', request.agent.model.trim());
    }

    if (request.agent.canMutateWorkspace) {
      args.push('--force');
    }

    return executeCliHarness({
      descriptor: this.descriptor,
      sandbox: this.sandbox,
      args,
      request,
      stdin: buildHarnessPrompt(request, { includeInlineSchema: true }),
      authConfig: this.authConfig,
      defaultModelLabel: 'cursor-default',
    });
  }

  async listAvailableModels(_workspaceRoot: string): Promise<string> {
    return this.descriptor.modelGuideLines.join('\n');
  }
}
