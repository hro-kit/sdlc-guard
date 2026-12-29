import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgentManifestSchema,
  FactoryAuthConfigSchema,
  FactoryConfigSchema,
  StaffConfigSchema,
  type AgentManifest,
} from '@hro-kit/schemas';
import { runStaffCli } from '../cli.js';
import { parseYamlDocument } from '../config/yaml-parser.js';
import {
  extractEnvelopeCostUsd,
  extractEnvelopeTokenUsage,
  extractStructuredJson,
} from '../runtime/types.js';
import { createAgentRuntime, ClaudeCodeRuntime } from '../runtime/index.js';
import type {
  SandboxExecOptions,
  SandboxExecResult,
  SandboxProvider,
} from '../sandbox/types.js';
import {
  AgentRuntimeAdapter,
  ClaudeCodeDriver,
} from './agent-driver.js';
import type { AgentInvokeRequest } from './interfaces.js';
import { createDefaultDriverBundle } from './index.js';

interface CapturedExec {
  command: string[];
  options: SandboxExecOptions;
}

function createRecordingSandbox(
  handler: (command: string[], options: SandboxExecOptions) => SandboxExecResult
): { sandbox: SandboxProvider; calls: CapturedExec[] } {
  const calls: CapturedExec[] = [];
  const sandbox: SandboxProvider = {
    name: 'mock-sandbox',
    checkHealth: async () => ({ ok: true, provider: 'mock-sandbox', message: 'ok' }),
    ensureSandbox: async () => undefined,
    runInteractiveAuth: async () => 0,
    destroy: async () => undefined,
    exec: async (command, options) => {
      calls.push({ command, options });
      return handler(command, options);
    },
  };
  return { sandbox, calls };
}

function makeAgent(overrides: Partial<AgentManifest> = {}): AgentManifest {
  return AgentManifestSchema.parse({
    id: 'architect',
    displayName: 'Architect',
    driver: 'claude-code',
    model: 'opus',
    reasoningEffort: 'high',
    executionMode: 'plan',
    canMutateWorkspace: false,
    maxTurns: 12,
    timeoutSeconds: 600,
    ...overrides,
  });
}

function makeRequest(
  agentOverrides: Partial<AgentManifest> = {}
): AgentInvokeRequest {
  return {
    runId: 'run-claude-1',
    workflowId: 'pm-arch-exec',
    nodeId: 'architect',
    attempt: 1,
    agent: makeAgent(agentOverrides),
    workspaceRoot: '/workspace/demo',
    systemPrompt: 'You are an expert architect.',
    userPrompt: 'Design a rate limiter.',
    schemaRelativePath: '.sdlc/runs/run-claude-1/schemas/architect.schema.json',
    jsonSchema: {
      type: 'object',
      required: ['summary'],
      properties: { summary: { type: 'string' } },
    },
  };
}

describe('Claude Code CLI JSON Envelope Parsing', () => {
  it('extracts structured_output, usage, and total_cost_usd from Claude Code envelopes', () => {
    const raw = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'sess-1234',
      total_cost_usd: 0.0425,
      usage: {
        input_tokens: 1500,
        output_tokens: 350,
        cache_read_input_tokens: 200,
      },
      structured_output: { summary: 'Structured design complete' },
      result: '',
    });

    assert.deepEqual(extractStructuredJson(raw), {
      summary: 'Structured design complete',
    });
    assert.deepEqual(extractEnvelopeTokenUsage(raw), {
      promptTokens: 1500,
      completionTokens: 350,
      totalTokens: 1850,
    });
    assert.equal(extractEnvelopeCostUsd(raw), 0.0425);
  });

  it('falls back to JSON or fenced JSON inside result when structured_output is absent', () => {
    const fencedRaw = JSON.stringify({
      session_id: 'sess-fenced',
      subtype: 'success',
      is_error: false,
      total_cost_usd: 0,
      result: 'Here is the output:\n```json\n{"summary":"From fenced result"}\n```',
    });

    assert.deepEqual(extractStructuredJson(fencedRaw), {
      summary: 'From fenced result',
    });
    assert.equal(extractEnvelopeCostUsd(fencedRaw), 0);
  });

  it('throws an informative error when is_error is true instead of treating error text as output', () => {
    const errRaw = JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      session_id: 'sess-err',
      result: 'Not logged in · Please run /login',
    });

    assert.throws(
      () => extractStructuredJson(errRaw),
      /Claude Code CLI returned an error: Not logged in/
    );
  });

  it('throws a clear error naming denied tool actions when permission_denials is non-empty and no structured output was returned', () => {
    const deniedRaw = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'sess-denied',
      result: 'I could not write the file because Edit was denied.',
      permission_denials: [
        { tool_name: 'Edit', tool_use_id: 'tu_1' },
        { tool_name: 'Bash', tool_use_id: 'tu_2' },
      ],
    });

    assert.throws(
      () => extractStructuredJson(deniedRaw),
      /denied tool action\(s\).*Edit.*Bash/
    );

    // If structured_output WAS returned alongside permission_denials, succeed cleanly
    const recoveredRaw = JSON.stringify({
      session_id: 'sess-recovered',
      is_error: false,
      structured_output: { summary: 'Completed without writes' },
      permission_denials: [{ tool_name: 'Edit', tool_use_id: 'tu_1' }],
    });
    assert.deepEqual(extractStructuredJson(recoveredRaw), {
      summary: 'Completed without writes',
    });
  });

  it('returns undefined from extractEnvelopeCostUsd for invalid, negative, or missing cost fields', () => {
    assert.equal(extractEnvelopeCostUsd(''), undefined);
    assert.equal(extractEnvelopeCostUsd(JSON.stringify({ total_cost_usd: -1 })), undefined);
    assert.equal(extractEnvelopeCostUsd(JSON.stringify({ total_cost_usd: '0.05' })), undefined);
    assert.equal(extractEnvelopeCostUsd(JSON.stringify({ status: 'SUCCESS' })), undefined);
  });
});

describe('ClaudeCodeDriver', () => {
  it('generates strict read-only Claude CLI flags and parses usage + estimatedCostUsd', async () => {
    const { sandbox, calls } = createRecordingSandbox(() => ({
      exitCode: 0,
      stdout: JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'sess-ro-1',
        total_cost_usd: 0.0182,
        usage: { input_tokens: 900, output_tokens: 210 },
        structured_output: { summary: 'Read-only arch spec' },
      }),
      stderr: '',
      durationMs: 420,
    }));

    const driver = new ClaudeCodeDriver(sandbox);
    assert.equal(driver.id, 'claude-code');
    assert.equal(driver.nativelyLoadsWorkspaceInstructions, true);

    const req = makeRequest({
      canMutateWorkspace: false,
      executionMode: 'auto', // even if executionMode is auto, !canMutateWorkspace enforces plan + disallowedTools
      model: 'opus',
      reasoningEffort: 'xhigh',
      maxTurns: 18,
    });
    const res = await driver.invoke(req);

    assert.equal(calls.length, 1);
    const cmd = calls[0]!.command;
    const opts = calls[0]!.options;

    assert.deepEqual(cmd, [
      'claude',
      '-p',
      '--output-format',
      'json',
      '--json-schema',
      JSON.stringify(req.jsonSchema),
      '--no-session-persistence',
      '--max-turns',
      '18',
      '--effort',
      'xhigh',
      '--model',
      'opus',
      '--permission-mode',
      'plan',
      '--disallowedTools',
      'Edit,Write,NotebookEdit,Bash',
    ]);
    assert.equal(opts.readOnlyWorkspace, true);
    assert.equal(opts.timeoutSeconds, 600);
    assert.match(opts.stdin ?? '', /=== SYSTEM ROLE INSTRUCTIONS ===/);
    assert.match(opts.stdin ?? '', /=== TASK & UPSTREAM CONTEXT ===/);
    assert.match(opts.stdin ?? '', /headless read-only plan mode/i);

    assert.equal(res.driverId, 'claude-code');
    assert.equal(res.modelUsed, 'opus');
    assert.deepEqual(res.parsedJson, { summary: 'Read-only arch spec' });
    assert.deepEqual(res.tokenUsage, {
      promptTokens: 900,
      completionTokens: 210,
      totalTokens: 1110,
    });
    assert.equal(res.estimatedCostUsd, 0.0182);
  });

  it('generates writable flags for auto, accept-edits, and plan execution modes and omits --model when empty', async () => {
    const { sandbox, calls } = createRecordingSandbox(() => ({
      exitCode: 0,
      stdout: JSON.stringify({
        session_id: 'sess-w',
        is_error: false,
        structured_output: { summary: 'ok' },
      }),
      stderr: '',
      durationMs: 100,
    }));

    const driver = new ClaudeCodeDriver(sandbox);

    const autoRes = await driver.invoke(
      makeRequest({
        id: 'executor',
        canMutateWorkspace: true,
        executionMode: 'auto',
        model: '',
      })
    );
    assert.equal(autoRes.modelUsed, 'claude-code-default');
    assert.equal(calls[0]!.command.includes('--model'), false);
    assert.equal(calls[0]!.command.includes('--disallowedTools'), false);
    assert.ok(calls[0]!.command.includes('--dangerously-skip-permissions'));
    assert.equal(calls[0]!.options.readOnlyWorkspace, false);
    assert.equal(
      (calls[0]!.options.stdin ?? '').includes('headless read-only plan mode'),
      false
    );

    await driver.invoke(
      makeRequest({
        id: 'executor',
        canMutateWorkspace: true,
        executionMode: 'accept-edits',
        model: 'sonnet',
      })
    );
    const acceptCmd = calls[1]!.command;
    const permIdx = acceptCmd.indexOf('--permission-mode');
    assert.notEqual(permIdx, -1);
    assert.equal(acceptCmd[permIdx + 1], 'acceptEdits');
    assert.equal(acceptCmd.includes('--dangerously-skip-permissions'), false);

    await driver.invoke(
      makeRequest({
        id: 'executor',
        canMutateWorkspace: true,
        executionMode: 'plan',
        model: 'haiku',
      })
    );
    const planCmd = calls[2]!.command;
    const planIdx = planCmd.indexOf('--permission-mode');
    assert.notEqual(planIdx, -1);
    assert.equal(planCmd[planIdx + 1], 'plan');
    assert.equal(planCmd.includes('--disallowedTools'), false);
  });

  it('forwards ANTHROPIC_API_KEY or custom configured apiKeyEnvVar only when set on host without leaking default GEMINI_API_KEY', async () => {
    const anthropicVar = 'ANTHROPIC_API_KEY';
    const geminiVar = 'GEMINI_API_KEY';
    const customVar = 'SDLC_CUSTOM_CLAUDE_CRED';
    const prevAnthropic = process.env[anthropicVar];
    const prevGemini = process.env[geminiVar];
    const prevCustom = process.env[customVar];
    try {
      delete process.env[anthropicVar];
      process.env[geminiVar] = 'ignored-default-env';
      delete process.env[customVar];

      const { sandbox, calls } = createRecordingSandbox(() => ({
        exitCode: 0,
        stdout: JSON.stringify({ structured_output: { summary: 'ok' } }),
        stderr: '',
        durationMs: 10,
      }));

      // Default authConfig has apiKeyEnvVar='GEMINI_API_KEY'; OAuth users should get no env forwarded
      const oauthDriver = new ClaudeCodeDriver(
        sandbox,
        FactoryAuthConfigSchema.parse({ mode: 'claude-code' })
      );
      await oauthDriver.invoke(makeRequest());
      assert.equal(calls[0]!.options.env, undefined);

      // When ANTHROPIC_API_KEY and custom apiKeyEnvVar are set, forward them
      const fakeAnthropicVal = 'dummy-a';
      const fakeCustomVal = 'dummy-c';
      process.env[anthropicVar] = fakeAnthropicVal;
      process.env[customVar] = fakeCustomVal;
      const customDriver = new ClaudeCodeDriver(
        sandbox,
        FactoryAuthConfigSchema.parse({
          mode: 'claude-code',
          apiKeyEnvVar: customVar,
        })
      );
      await customDriver.invoke(makeRequest());
      assert.deepEqual(calls[1]!.options.env, {
        [anthropicVar]: fakeAnthropicVal,
        [customVar]: fakeCustomVal,
      });
    } finally {
      if (prevAnthropic === undefined) delete process.env[anthropicVar];
      else process.env[anthropicVar] = prevAnthropic;
      if (prevGemini === undefined) delete process.env[geminiVar];
      else process.env[geminiVar] = prevGemini;
      if (prevCustom === undefined) delete process.env[customVar];
      else process.env[customVar] = prevCustom;
    }
  });

  it('includes an actionable Claude auth hint on non-zero exit when stderr/stdout indicates auth failure', async () => {
    const { sandbox } = createRecordingSandbox(() => ({
      exitCode: 1,
      stdout: '',
      stderr: 'Error: Unauthorized - invalid API key or OAuth session expired',
      durationMs: 25,
    }));

    const driver = new ClaudeCodeDriver(sandbox);
    await assert.rejects(
      () => driver.invoke(makeRequest()),
      (err: unknown) =>
        err instanceof Error &&
        /pnpm staff auth/.test(err.message) &&
        /sbx secret set anthropic/.test(err.message)
    );

    const modelHelp = await driver.listAvailableModels('/workspace/demo');
    assert.match(modelHelp, /claude-code/);
    assert.match(modelHelp, /sonnet.*opus.*haiku/);
    assert.match(modelHelp, /pnpm staff auth/);
    assert.match(modelHelp, /sbx secret set anthropic/);
  });

  it('wires ClaudeCodeDriver into createDefaultDriverBundle and legacy createAgentRuntime', async () => {
    const cfg = FactoryConfigSchema.parse({
      version: '2',
      projectName: 'claude-bundle-test',
      sandbox: { provider: 'sbx', sandboxName: 'claude-box', sbxAgent: 'claude', sbxKit: '' },
      auth: { mode: 'claude-code', apiProvider: 'anthropic', apiKeyEnvVar: 'ANTHROPIC_API_KEY' },
    });

    const bundle = createDefaultDriverBundle({
      workspaceRoot: '/workspace/demo',
      config: cfg,
      interactive: false,
    });

    assert.equal(bundle.defaultAgentDriverId, 'claude-code');
    const registered = bundle.agentDrivers.get('claude-code');
    assert.ok(registered instanceof ClaudeCodeDriver);
    assert.equal(registered.nativelyLoadsWorkspaceInstructions, true);

    // Legacy v1 StaffConfig + createAgentRuntime + AgentRuntimeAdapter
    const { sandbox } = createRecordingSandbox(() => ({
      exitCode: 0,
      stdout: JSON.stringify({
        session_id: 'v1-sess',
        total_cost_usd: 0.009,
        usage: { input_tokens: 100, output_tokens: 50 },
        structured_output: { summary: 'v1 ok' },
      }),
      stderr: '',
      durationMs: 15,
    }));

    const v1Cfg = StaffConfigSchema.parse({
      version: '1',
      projectName: 'v1-claude',
      sandbox: { provider: 'sbx', sandboxName: 'v1-box', sbxAgent: 'claude', sbxKit: '' },
      auth: { mode: 'claude-code' },
      roles: {
        'product-manager': { model: 'opus' },
        architect: { model: 'opus' },
        planner: { model: 'sonnet' },
        executor: { model: 'sonnet', executionMode: 'auto', canMutateWorkspace: true },
      },
      governance: {},
    });

    const runtime = createAgentRuntime(v1Cfg, sandbox);
    assert.ok(runtime instanceof ClaudeCodeRuntime);
    assert.equal(runtime.mode, 'claude-code');

    const adapter = new AgentRuntimeAdapter(runtime);
    assert.equal(adapter.nativelyLoadsWorkspaceInstructions, true);
    const adaptedRes = await adapter.invoke(makeRequest());
    assert.deepEqual(adaptedRes.parsedJson, { summary: 'v1 ok' });
    assert.equal(adaptedRes.estimatedCostUsd, 0.009);
  });

  it('validates the tracked .sdlc/examples/claude-code.config.yaml template cleanly against FactoryConfigSchema', () => {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(thisDir, '..', '..', '..', '..');
    const examplePath = path.join(repoRoot, '.sdlc', 'examples', 'claude-code.config.yaml');
    const parsedYaml = parseYamlDocument(readFileSync(examplePath, 'utf8'));
    const cfg = FactoryConfigSchema.parse(parsedYaml);

    assert.equal(cfg.auth.mode, 'claude-code');
    assert.equal(cfg.sandbox.provider, 'sbx');
    assert.equal(cfg.sandbox.sbxAgent, 'claude');
    assert.equal(cfg.sandbox.sbxKit, '');
  });

  it('surfaces claude-code model guidance and updated auth help through sdlc-staff CLI', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sdlc-claude-cli-'));
    try {
      mkdirSync(path.join(tmpDir, '.sdlc'), { recursive: true });
      writeFileSync(
        path.join(tmpDir, '.sdlc', 'config.yaml'),
        [
          'version: "2"',
          'projectName: claude-cli-test',
          'sandbox:',
          '  provider: sbx',
          '  sandboxName: claude-cli-box',
          '  sbxAgent: claude',
          '  sbxKit: ""',
          'auth:',
          '  mode: claude-code',
          '  apiProvider: anthropic',
          '  apiKeyEnvVar: ANTHROPIC_API_KEY',
          '  sbxSecretName: anthropic',
        ].join('\n'),
        'utf8'
      );

      let modelsOut = '';
      const modelsCode = await runStaffCli(['models'], {
        cwd: tmpDir,
        isTTY: false,
        writeStdout: (t) => {
          modelsOut += t;
        },
        writeStderr: () => undefined,
      });
      assert.equal(modelsCode, 0);
      assert.match(modelsOut, /Auth mode: claude-code/);
      assert.match(modelsOut, /sonnet.*opus.*haiku/);

      let helpOut = '';
      const helpCode = await runStaffCli(['--help'], {
        cwd: tmpDir,
        isTTY: false,
        writeStdout: (t) => {
          helpOut += t;
        },
        writeStderr: () => undefined,
      });
      assert.equal(helpCode, 0);
      assert.match(helpOut, /Antigravity or Claude Code/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
