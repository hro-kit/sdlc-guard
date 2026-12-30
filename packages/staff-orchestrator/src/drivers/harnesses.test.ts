import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FactoryConfigSchema, type AgentManifest } from '@hro-kit/schemas';
import { LocalFixtureSandbox } from '../eval/scripted-driver.js';
import {
  extractEnvelopeCostUsd,
  extractEnvelopeTokenUsage,
  extractStructuredJson,
} from '../runtime/types.js';
import { DockerContainerProvider } from '../sandbox/docker-provider.js';
import {
  DEFAULT_ANTIGRAVITY_SBX_KIT,
  SbxSandboxProvider,
} from '../sandbox/sbx-provider.js';
import type {
  SandboxCommandRunner,
  SandboxExecOptions,
  SandboxExecResult,
  SandboxProvider,
} from '../sandbox/types.js';
import {
  CodexCliDriver,
  CopilotCliDriver,
  createDefaultDriverBundle,
  CursorCliDriver,
  GeminiCliDriver,
  getInteractiveAuthCommandForSbxAgent,
  getInteractiveDockerAuthCommand,
  OpenCodeDriver,
  resolveSbxAgent,
  type AgentInvokeRequest,
} from './index.js';

interface RecordedExec {
  command: string[];
  options: SandboxExecOptions;
}

function createMockSandbox(
  stdout: string,
  exitCode = 0,
  stderr = ''
): { sandbox: SandboxProvider; calls: RecordedExec[] } {
  const calls: RecordedExec[] = [];
  const sandbox: SandboxProvider = {
    name: 'mock-sbx',
    checkHealth: async () => ({ ok: true, provider: 'mock-sbx', message: 'ok' }),
    ensureSandbox: async () => undefined,
    runInteractiveAuth: async () => 0,
    destroy: async () => ({ removedSandboxName: 'mock-sbx', message: 'ok' }),
    exec: async (command, options): Promise<SandboxExecResult> => {
      calls.push({ command, options });
      return { exitCode, stdout, stderr, durationMs: 42 };
    },
  };
  return { sandbox, calls };
}

function makeRequest(overrides: Partial<AgentManifest> = {}): AgentInvokeRequest {
  const agent: AgentManifest = {
    version: '2',
    id: 'architect',
    displayName: 'Architect',
    description: 'Architecture agent',
    driver: 'default',
    model: 'test-model',
    reasoningEffort: 'xhigh',
    executionMode: 'plan',
    canMutateWorkspace: false,
    maxTurns: 20,
    timeoutSeconds: 1800,
    inputs: [],
    output: { kind: 'markdown' },
    ...overrides,
  };
  return {
    runId: 'run-harness-1',
    workflowId: 'pm-arch-exec',
    nodeId: 'arch',
    attempt: 1,
    agent,
    workspaceRoot: '/workspace',
    systemPrompt: 'System instructions',
    userPrompt: 'User task',
    schemaRelativePath: '.sdlc/runs/run-harness-1/schemas/arch.schema.json',
    jsonSchema: {
      type: 'object',
      required: ['summary'],
      properties: { summary: { type: 'string' } },
    },
  };
}

describe('Native CLI Harness Drivers (Codex, Gemini, OpenCode, Copilot, Cursor)', () => {
  it('invokes CodexCliDriver with codex exec, --output-schema, --sandbox, reasoning effort, and parses NDJSON + usage', async () => {
    const ndjson = [
      JSON.stringify({ type: 'thread.started', thread_id: 'th_1' }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_1',
          type: 'agent_message',
          text: JSON.stringify({ summary: 'Codex architectural plan' }),
        },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 450, cached_input_tokens: 100, output_tokens: 150 },
      }),
    ].join('\n');

    const { sandbox, calls } = createMockSandbox(ndjson);
    const driver = new CodexCliDriver(sandbox);
    assert.equal(driver.nativelyLoadsWorkspaceInstructions, true);

    const roRes = await driver.invoke(
      makeRequest({ canMutateWorkspace: false, reasoningEffort: 'max' })
    );
    assert.deepEqual(roRes.parsedJson, { summary: 'Codex architectural plan' });
    assert.equal(roRes.driverId, 'codex-cli');
    assert.equal(roRes.modelUsed, 'test-model');
    assert.deepEqual(roRes.tokenUsage, {
      promptTokens: 450,
      completionTokens: 150,
      totalTokens: 600,
    });

    assert.deepEqual(calls[0]?.command, [
      'codex',
      'exec',
      '--json',
      '--output-schema',
      '.sdlc/runs/run-harness-1/schemas/arch.schema.json',
      '--sandbox',
      'read-only',
      '-c',
      'model_reasoning_effort=xhigh',
      '-m',
      'test-model',
      '-',
    ]);
    assert.equal(calls[0]?.options.readOnlyWorkspace, true);
    assert.ok(calls[0]?.options.stdin?.includes('=== SYSTEM ROLE INSTRUCTIONS ==='));

    await driver.invoke(
      makeRequest({
        id: 'executor',
        canMutateWorkspace: true,
        executionMode: 'accept-edits',
        reasoningEffort: 'medium',
        model: '',
      })
    );
    assert.deepEqual(calls[1]?.command, [
      'codex',
      'exec',
      '--json',
      '--output-schema',
      '.sdlc/runs/run-harness-1/schemas/arch.schema.json',
      '--sandbox',
      'workspace-write',
      '-c',
      'model_reasoning_effort=medium',
      '-',
    ]);
    assert.equal(calls[1]?.options.readOnlyWorkspace, false);
  });

  it('invokes GeminiCliDriver and extracts Gemini CLI stats.models token metrics', async () => {
    const geminiOut = JSON.stringify({
      response: '```json\n{"summary": "Gemini CLI output"}\n```',
      stats: {
        models: {
          'gemini-2.5-pro': {
            tokens: { prompt: 320, candidates: 180, total: 500 },
          },
        },
      },
    });
    const { sandbox, calls } = createMockSandbox(geminiOut);
    const driver = new GeminiCliDriver(sandbox);

    const res = await driver.invoke(makeRequest({ canMutateWorkspace: true }));
    assert.deepEqual(res.parsedJson, { summary: 'Gemini CLI output' });
    assert.equal(res.driverId, 'gemini-cli');
    assert.deepEqual(res.tokenUsage, {
      promptTokens: 320,
      completionTokens: 180,
      totalTokens: 500,
    });
    assert.equal(calls[0]?.command[0], 'gemini');
    assert.equal(
      calls[0]?.command[calls[0]!.command.indexOf('--approval-mode') + 1],
      'yolo'
    );
    assert.ok(calls[0]?.options.stdin?.includes('=== REQUIRED OUTPUT JSON SCHEMA ==='));
  });

  it('invokes OpenCodeDriver with plan/build agents and parses chunked NDJSON text + step_finish tokens/cost', async () => {
    const opencodeNdjson = [
      JSON.stringify({ type: 'text', part: { type: 'text', text: '{"summary": ' } }),
      JSON.stringify({ type: 'text', part: { type: 'text', text: '"OpenCode chunked output"}' } }),
      JSON.stringify({
        type: 'step_finish',
        part: { tokens: { input: 210, output: 90 }, cost: 0.012 },
      }),
    ].join('\n');

    const { sandbox, calls } = createMockSandbox(opencodeNdjson);
    const driver = new OpenCodeDriver(sandbox);
    assert.equal(driver.nativelyLoadsWorkspaceInstructions, true);

    const res = await driver.invoke(
      makeRequest({ canMutateWorkspace: false, model: 'anthropic/claude-sonnet' })
    );
    assert.deepEqual(res.parsedJson, { summary: 'OpenCode chunked output' });
    assert.equal(res.driverId, 'opencode');
    assert.equal(res.estimatedCostUsd, 0.012);
    assert.deepEqual(res.tokenUsage, {
      promptTokens: 210,
      completionTokens: 90,
      totalTokens: 300,
    });
    assert.deepEqual(calls[0]?.command, [
      'opencode',
      'run',
      '--format',
      'json',
      '--agent',
      'plan',
      '--model',
      'anthropic/claude-sonnet',
    ]);
  });

  it('invokes CopilotCliDriver and CursorCliDriver with proper mutation guards', async () => {
    const payload = JSON.stringify({ result: '{"summary": "CLI ok"}' });

    const copilotMock = createMockSandbox(payload);
    const copilotDriver = new CopilotCliDriver(copilotMock.sandbox);
    const copilotRes = await copilotDriver.invoke(makeRequest({ canMutateWorkspace: false }));
    assert.deepEqual(copilotRes.parsedJson, { summary: 'CLI ok' });
    assert.equal(copilotMock.calls[0]?.command[0], 'copilot');
    assert.ok(!copilotMock.calls[0]?.command.includes('--allow-all-tools'));

    await copilotDriver.invoke(makeRequest({ canMutateWorkspace: true }));
    assert.ok(copilotMock.calls[1]?.command.includes('--allow-all-tools'));

    const cursorMock = createMockSandbox(payload);
    const cursorDriver = new CursorCliDriver(cursorMock.sandbox);
    const cursorRes = await cursorDriver.invoke(makeRequest({ canMutateWorkspace: false }));
    assert.deepEqual(cursorRes.parsedJson, { summary: 'CLI ok' });
    assert.equal(cursorMock.calls[0]?.command[0], 'cursor-agent');
    assert.ok(!cursorMock.calls[0]?.command.includes('--force'));

    await cursorDriver.invoke(makeRequest({ canMutateWorkspace: true }));
    assert.ok(cursorMock.calls[1]?.command.includes('--force'));
  });

  it('does not leak default GEMINI_API_KEY env var into non-Gemini harnesses', async () => {
    const geminiVar = 'GEMINI_API_KEY';
    const openaiVar = 'OPENAI_API_KEY';
    const prevGemini = process.env[geminiVar];
    const prevOpenAI = process.env[openaiVar];
    process.env[geminiVar] = 'fixture-value-1';
    delete process.env[openaiVar];
    try {
      const { sandbox, calls } = createMockSandbox(JSON.stringify({ summary: 'ok' }));
      const driver = new CodexCliDriver(sandbox, {
        mode: 'codex-cli',
        apiKeyEnvVar: geminiVar,
      });
      await driver.invoke(makeRequest());
      assert.equal(calls[0]?.options.env?.[geminiVar], undefined);
    } finally {
      if (prevGemini === undefined) delete process.env[geminiVar];
      else process.env[geminiVar] = prevGemini;
      if (prevOpenAI === undefined) delete process.env[openaiVar];
      else process.env[openaiVar] = prevOpenAI;
    }
  });

  it('surfaces harness NDJSON error events and aggregates multi-turn token/cost metrics', () => {
    assert.throws(
      () =>
        extractStructuredJson(
          JSON.stringify({ type: 'turn.failed', error: { message: 'rate limit exceeded' } })
        ),
      /rate limit exceeded/
    );
    assert.equal(
      extractEnvelopeCostUsd(
        [
          JSON.stringify({ type: 'step_finish', part: { cost: 0.01 } }),
          JSON.stringify({ type: 'step_finish', part: { cost: 0.025 } }),
        ].join('\n')
      ),
      0.035
    );
    assert.deepEqual(
      extractEnvelopeTokenUsage(
        [
          JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
          JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 15 } }),
        ].join('\n')
      ),
      { promptTokens: 30, completionTokens: 20, totalTokens: 50 }
    );
  });
});

describe('Harness-Aware Sbx/Docker Providers, Default Driver Bundle & ADR-009 Guard', () => {
  it('resolves sbxAgent and omits legacy antigravity --kit for built-in sbx agent templates', async () => {
    assert.equal(resolveSbxAgent({}, 'codex-cli'), 'codex');
    assert.equal(resolveSbxAgent({}, 'claude-code'), 'claude');
    assert.equal(resolveSbxAgent({}, 'gemini-cli'), 'gemini');
    assert.equal(resolveSbxAgent({}, 'opencode'), 'opencode');
    assert.equal(resolveSbxAgent({}, 'copilot-cli'), 'copilot');
    assert.equal(resolveSbxAgent({}, 'cursor-cli'), 'cursor');
    assert.equal(resolveSbxAgent({}, 'antigravity-oauth'), 'antigravity');
    assert.equal(resolveSbxAgent({ sbxAgent: 'shell' }, 'codex-cli'), 'shell');

    assert.equal(getInteractiveAuthCommandForSbxAgent('codex'), 'codex');
    assert.equal(getInteractiveAuthCommandForSbxAgent('cursor'), 'cursor-agent');
    assert.equal(getInteractiveDockerAuthCommand('codex-cli'), 'codex');
    assert.equal(getInteractiveDockerAuthCommand('cursor-cli'), 'cursor-agent');

    const captured: Array<{ binary: string; args: string[] }> = [];
    const interactiveCalls: Array<{ binary: string; args: string[] }> = [];
    const mockRunner: SandboxCommandRunner = {
      capture: async (binary, args) => {
        captured.push({ binary, args });
        if (args[0] === 'inspect') {
          return { exitCode: 1, stdout: '', stderr: 'not found', durationMs: 5 };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 5 };
      },
      interactive: async (binary, args) => {
        interactiveCalls.push({ binary, args });
        return 0;
      },
    };

    const codexSbx = new SbxSandboxProvider(
      {
        provider: 'sbx',
        sandboxName: 'sdlc-codex',
        sandboxNameStrategy: 'static',
        sbxKit: DEFAULT_ANTIGRAVITY_SBX_KIT,
        networkPolicy: 'balanced',
        dockerImage: 'sdlc-staff-agent:local',
        strictReadOnlyGuard: true,
      },
      { authMode: 'codex-cli', runner: mockRunner }
    );

    await codexSbx.ensureSandbox('/repo');
    assert.deepEqual(captured[1], {
      binary: 'sbx',
      args: ['create', '--name', 'sdlc-codex', 'codex', '/repo'],
    });

    await codexSbx.runInteractiveAuth('/repo');
    assert.deepEqual(interactiveCalls[0], {
      binary: 'sbx',
      args: ['run', '--name', 'sdlc-codex', 'codex', '/repo'],
    });

    // Docker fallback interactive auth launches the matching harness CLI
    const dockerInteractive: Array<{ binary: string; args: string[] }> = [];
    const dockerRunner: SandboxCommandRunner = {
      capture: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', durationMs: 5 }),
      interactive: async (binary, args) => {
        dockerInteractive.push({ binary, args });
        return 0;
      },
    };
    const dockerCodex = new DockerContainerProvider(
      {
        provider: 'docker',
        sandboxName: 'sdlc-codex',
        sandboxNameStrategy: 'static',
        sbxKit: '',
        networkPolicy: 'balanced',
        dockerImage: 'sdlc-staff-agent:local',
        strictReadOnlyGuard: true,
      },
      { authMode: 'codex-cli', runner: dockerRunner }
    );
    await dockerCodex.runInteractiveAuth('/repo');
    assert.equal(dockerInteractive[0]?.args.at(-1), 'codex');
  });

  it('registers all 8 built-in drivers in createDefaultDriverBundle and selects config.auth.mode as default', () => {
    const config = FactoryConfigSchema.parse({
      version: '2',
      auth: { mode: 'codex-cli' },
    });
    const bundle = createDefaultDriverBundle({
      workspaceRoot: '/workspace',
      config,
      interactive: false,
    });

    assert.equal(bundle.defaultAgentDriverId, 'codex-cli');
    for (const id of [
      'antigravity-oauth',
      'claude-code',
      'codex-cli',
      'gemini-cli',
      'opencode',
      'copilot-cli',
      'cursor-cli',
      'api-gateway',
    ]) {
      assert.ok(bundle.agentDrivers.has(id), `Missing built-in driver "${id}"`);
    }
  });

  it('refuses executing any native CLI harness binary inside LocalFixtureSandbox (ADR-009)', async () => {
    const localSbx = new LocalFixtureSandbox({
      allowSimulatedTrustedFixturesOnly: true,
    });
    for (const bin of [
      'agy',
      'claude',
      'codex',
      'gemini',
      'opencode',
      'copilot',
      'cursor-agent',
    ]) {
      await assert.rejects(
        () =>
          localSbx.exec([bin, '--version'], {
            workspaceRoot: process.cwd(),
            readOnlyWorkspace: true,
          }),
        /Security violation/
      );
      await assert.rejects(
        () =>
          localSbx.exec(['sh', '-lc', `${bin} --version`], {
            workspaceRoot: process.cwd(),
            readOnlyWorkspace: true,
          }),
        /Security violation/
      );
    }
  });
});
