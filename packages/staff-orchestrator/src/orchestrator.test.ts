import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StaffConfig, StaffRole } from '@hro-kit/schemas';
import {
  AntigravityOAuthRuntime,
  applyTimeoutOverrides,
  extractStructuredJson,
  StaffOrchestrator,
  type AgentRuntime,
  type GateDecision,
  type HumanGateHandler,
  type RoleInvocationRequest,
  type RoleInvocationResult,
  type SandboxExecOptions,
  type SandboxProvider,
} from './index.js';

function createTempGitWorkspace(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sdlc-staff-test-'));
  execSync('git init -b main', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.email "test@example.com"', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.name "Test User"', { cwd: dir, stdio: 'ignore' });
  writeFileSync(path.join(dir, 'README.md'), '# Test Workspace\n', 'utf8');
  execSync('git add README.md && git commit -m "init"', { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeTestConfig(): StaffConfig {
  return {
    version: '1',
    projectName: 'sdlc-guard',
    sandbox: {
      provider: 'sbx',
      sandboxName: 'sdlc-test-box',
      sbxKit: 'docker.io/sbx/antigravity-kit:latest',
      networkPolicy: 'balanced',
      dockerImage: 'sdlc-staff-agent:local',
      strictReadOnlyGuard: true,
    },
    auth: {
      mode: 'antigravity-oauth',
      apiProvider: 'gemini',
      apiBaseUrl: '',
      apiKeyEnvVar: 'GEMINI_API_KEY',
      sbxSecretName: 'google',
    },
    roles: {
      'product-manager': {
        enabled: true,
        model: 'gemini-2.5-pro',
        reasoningEffort: 'high',
        executionMode: 'plan',
        canMutateWorkspace: false,
        maxTurns: 10,
        timeoutSeconds: 300,
      },
      architect: {
        enabled: true,
        model: 'gemini-2.5-pro',
        reasoningEffort: 'xhigh',
        executionMode: 'plan',
        canMutateWorkspace: false,
        maxTurns: 10,
        timeoutSeconds: 300,
      },
      planner: {
        enabled: true,
        model: 'gemini-2.5-pro',
        reasoningEffort: 'high',
        executionMode: 'plan',
        canMutateWorkspace: false,
        maxTurns: 10,
        timeoutSeconds: 300,
      },
      executor: {
        enabled: true,
        model: 'gemini-2.5-flash',
        reasoningEffort: 'medium',
        executionMode: 'accept-edits',
        canMutateWorkspace: true,
        maxTurns: 20,
        timeoutSeconds: 300,
      },
    },
    governance: {
      requireHumanApprovalBeforeEachStage: true,
      requireHumanApprovalBeforeStart: true,
      requireHumanSignoffAfterExecution: true,
    },
  };
}

const SAMPLE_OUTPUTS: Record<StaffRole, Record<string, unknown>> = {
  'product-manager': {
    title: 'Verification Payload Schema',
    problemStatement: 'CLI needs a strict schema for Control Plane ingestion.',
    targetUsers: ['Platform Engineers'],
    goals: ['Define VerificationPayload v0.1'],
    nonGoals: ['UI rendering'],
    acceptanceCriteria: [
      {
        id: 'AC-1',
        requirement: 'Schema validates riskFlags and intentChecklist',
        verificationMethod: 'unit-test',
        priority: 'must',
      },
    ],
    constraints: ['No full source code transmitted'],
    handoffNotesForArchitect: 'Keep types provider-agnostic.',
    questions: [{ to: 'architect', question: 'Should hunk snippets be truncated?', blocking: false }],
  },
  architect: {
    summary: 'Add pure Zod schemas in packages/schemas.',
    modules: [
      {
        name: 'schemas',
        path: 'packages/schemas',
        responsibility: 'Shared contracts',
        licenseBoundary: 'oss',
        dependsOn: [],
      },
    ],
    contractsAndSchemas: [
      {
        name: 'VerificationPayload',
        description: 'CLI to Control Plane payload',
        definitionHint: 'z.object({ schemaVersion: z.literal("0.1") })',
      },
    ],
    decisions: [
      {
        id: 'ADR-1',
        title: 'Use Zod',
        decision: 'Validate at runtime and infer TS types',
        rationale: 'Single source of truth',
        tradeoffs: ['Small runtime dep'],
      },
    ],
    securityAndIsolationInvariants: ['No source code stored at rest'],
    riskSurfaces: [{ area: 'Schema evolution', level: 'low', mitigation: 'Version field' }],
    handoffNotesForPlanner: 'Break into schema file + unit tests.',
    questions: [],
  },
  planner: {
    summary: 'Implement schema and unit tests in two tasks.',
    prerequisites: ['pnpm install'],
    tasks: [
      {
        id: 'T-1',
        title: 'Write schema',
        description: 'Add VerificationPayloadSchema',
        filesToCreateOrModify: ['packages/schemas/src/verification.ts'],
        acceptanceCriteriaIds: ['AC-1'],
        verificationCommands: ['pnpm test'],
        riskLevel: 'low',
      },
    ],
    globalVerificationCommands: ['pnpm build', 'pnpm test'],
    rollbackStrategy: 'git checkout -- packages/schemas',
    handoffNotesForExecutor: 'Follow existing ESM .js import extensions.',
    questions: [],
  },
  executor: {
    summary: 'Implemented VerificationPayloadSchema and tests.',
    completedTaskIds: ['T-1'],
    blockedTaskIds: [],
    changedFiles: ['packages/schemas/src/verification.ts'],
    intentChecklist: [
      {
        criterionId: 'AC-1',
        requirement: 'Schema validates riskFlags and intentChecklist',
        status: 'met',
        evidence: 'packages/schemas/src/schemas.test.ts passed',
      },
    ],
    verificationRuns: [
      { command: 'pnpm test', exitCode: 0, passed: true, outputSummary: '3 passed, 0 failed' },
    ],
    overallRisk: 'low',
    riskFlags: [],
    followUpNotes: 'Ready for review.',
    questions: [],
  },
};

const NOOP_SANDBOX: SandboxProvider = {
  name: 'sbx',
  checkHealth: async () => ({ ok: true, provider: 'sbx', message: 'mock ready' }),
  ensureSandbox: async () => undefined,
  runInteractiveAuth: async () => 0,
  exec: async () => ({ exitCode: 0, stdout: '{}', stderr: '', durationMs: 5 }),
  destroy: async () => undefined,
};

const SILENT_LOGGER = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe('extractStructuredJson', () => {
  it('unwraps agy JSON envelope and fenced blocks', () => {
    const enveloped = JSON.stringify({
      result: '```json\n{"title":"Hello"}\n```',
      model: 'gemini-4-neon-high',
    });
    assert.deepEqual(extractStructuredJson(enveloped), { title: 'Hello' });
  });

  it('unwraps full 8-key agy --output-format json --json-schema envelope with leading sbx line', () => {
    const raw = [
      '  ✓ sandbox sdlc-staff-workspace — started',
      JSON.stringify({
        conversation_id: '72ea186d-dc57-47b4-9f55-0a8120b94aa2',
        status: 'SUCCESS',
        response: '```json\n{"title":"Hello"}\n```',
        duration_seconds: 13.28,
        num_turns: 2,
        structured_output: { title: 'Hello', goals: ['Ship'] },
        json_schema: { type: 'object' },
        usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
      }),
    ].join('\n');
    assert.deepEqual(extractStructuredJson(raw), { title: 'Hello', goals: ['Ship'] });
  });

  it('throws clear error when agy returns status ERROR or denied_actions without structured_output', () => {
    const errEnvelope = JSON.stringify({
      conversation_id: '',
      status: 'ERROR',
      response: '',
      error: 'invalid model selection',
      duration_seconds: 0,
      num_turns: 0,
      usage: {},
      finished_reason: 'error',
    });
    assert.throws(() => extractStructuredJson(errEnvelope), /invalid model selection/);

    const deniedEnvelope = JSON.stringify({
      conversation_id: 'abc',
      status: 'SUCCESS',
      response: '',
      duration_seconds: 4.1,
      num_turns: 1,
      usage: {},
      denied_actions: [{ action: 'command', display_name: 'Bash' }],
    });
    assert.throws(() => extractStructuredJson(deniedEnvelope), /denied tool action/);
  });
});

describe('AntigravityOAuthRuntime', () => {
  it('invokes agy over stdin without bare --print and unwraps structured_output', async () => {
    const calls: Array<{ command: string[]; options: SandboxExecOptions }> = [];
    const mockSandbox: SandboxProvider = {
      ...NOOP_SANDBOX,
      exec: async (command, options) => {
        calls.push({ command, options });
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: 'conv-1',
            status: 'SUCCESS',
            response: '{}',
            duration_seconds: 2.5,
            num_turns: 1,
            structured_output: SAMPLE_OUTPUTS['product-manager'],
            json_schema: { type: 'object' },
            usage: { total_tokens: 500 },
          }),
          stderr: '',
          durationMs: 25,
        };
      },
    };

    const runtime = new AntigravityOAuthRuntime(mockSandbox);
    const config = makeTestConfig();
    const res = await runtime.invokeRole({
      runId: 'run-1',
      role: 'product-manager',
      roleConfig: { ...config.roles['product-manager'], model: 'gemini-4-neon-high' },
      workspaceRoot: process.cwd(),
      systemPrompt: 'System instructions',
      userPrompt: 'User task',
      schemaRelativePath: '.sdlc\\runs\\run-1\\schemas\\product-manager.schema.json',
      jsonSchema: {},
    });

    assert.equal(calls.length, 1);
    const { command, options } = calls[0]!;
    assert.equal(command[0], 'agy');
    assert.ok(!command.includes('--print'), 'must not pass bare --print when piping prompt on stdin');
    assert.ok(!command.includes('--dangerously-skip-permissions'));
    assert.deepEqual(command, [
      'agy',
      '--output-format',
      'json',
      '--json-schema',
      '.sdlc/runs/run-1/schemas/product-manager.schema.json',
      '--mode',
      'plan',
      '--effort',
      'high',
      '--print-timeout',
      '300s',
      '--disable-slash-commands',
      '--model',
      'gemini-4-neon-high',
    ]);
    assert.equal(options.readOnlyWorkspace, true);
    assert.match(options.stdin ?? '', /System instructions/);
    assert.match(options.stdin ?? '', /User task/);
    assert.deepEqual(res.parsedJson, SAMPLE_OUTPUTS['product-manager']);
  });

  it('passes --print-timeout 0s and timeoutSeconds=0 when unlimited timeout is configured', async () => {
    const calls: Array<{ command: string[]; options: SandboxExecOptions }> = [];
    const mockSandbox: SandboxProvider = {
      ...NOOP_SANDBOX,
      exec: async (command, options) => {
        calls.push({ command, options });
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: 'conv-2',
            status: 'SUCCESS',
            structured_output: SAMPLE_OUTPUTS.executor,
          }),
          stderr: '',
          durationMs: 10,
        };
      },
    };

    const runtime = new AntigravityOAuthRuntime(mockSandbox);
    const config = makeTestConfig();
    await runtime.invokeRole({
      runId: 'run-2',
      role: 'executor',
      roleConfig: { ...config.roles.executor, timeoutSeconds: 0 },
      workspaceRoot: process.cwd(),
      systemPrompt: 'System',
      userPrompt: 'Task',
      schemaRelativePath: '.sdlc/runs/run-2/schemas/executor.schema.json',
      jsonSchema: {},
    });

    assert.equal(calls[0]!.options.timeoutSeconds, 0);
    assert.ok(calls[0]!.command.includes('--print-timeout'));
    assert.equal(
      calls[0]!.command[calls[0]!.command.indexOf('--print-timeout') + 1],
      '0s'
    );
    assert.ok(calls[0]!.command.includes('--dangerously-skip-permissions'));
  });
});

describe('applyTimeoutOverrides', () => {
  it('supports config, env, and CLI overrides including 0 / unlimited', () => {
    const base = makeTestConfig();

    const envUpdated = applyTimeoutOverrides(base, {
      env: { SDLC_STAFF_TIMEOUT_SECONDS: '3600', SDLC_EXECUTOR_TIMEOUT_SECONDS: 'unlimited' },
    });
    assert.equal(envUpdated.roles['product-manager'].timeoutSeconds, 3600);
    assert.equal(envUpdated.roles.architect.timeoutSeconds, 3600);
    assert.equal(envUpdated.roles.executor.timeoutSeconds, 0);

    const cliUpdated = applyTimeoutOverrides(base, {
      timeoutSeconds: '1800',
      executorTimeoutSeconds: '7200',
      env: { SDLC_STAFF_TIMEOUT_SECONDS: '999', SDLC_EXECUTOR_TIMEOUT_SECONDS: '999' },
    });
    assert.equal(cliUpdated.roles.planner.timeoutSeconds, 1800);
    assert.equal(cliUpdated.roles.executor.timeoutSeconds, 7200);

    assert.throws(
      () => applyTimeoutOverrides(base, { executorTimeoutSeconds: '-5' }),
      /Invalid timeout value/
    );
  });
});

describe('StaffOrchestrator', () => {
  it('runs all 4 roles with inter-agent handoffs, model split, and mandatory human gates', async () => {
    const workspace = createTempGitWorkspace();
    try {
      const invokedRoles: Array<{ role: StaffRole; model: string; prompt: string }> = [];
      const runtime: AgentRuntime = {
        mode: 'antigravity-oauth',
        listAvailableModels: async () => 'gemini-2.5-pro\ngemini-2.5-flash',
        invokeRole: async (req: RoleInvocationRequest): Promise<RoleInvocationResult> => {
          invokedRoles.push({ role: req.role, model: req.roleConfig.model, prompt: req.userPrompt });
          return {
            rawOutput: JSON.stringify(SAMPLE_OUTPUTS[req.role]),
            parsedJson: SAMPLE_OUTPUTS[req.role],
            modelUsed: req.roleConfig.model,
            durationMs: 12,
            stderr: '',
          };
        },
      };

      const reviewedStages: StaffRole[] = [];
      const gate: HumanGateHandler = {
        confirmStart: async () => true,
        reviewStage: async (ctx) => {
          reviewedStages.push(ctx.completedRole);
          return { action: 'approve', rationale: `Approved ${ctx.completedRole}` };
        },
      };

      const orchestrator = new StaffOrchestrator(
        workspace,
        makeTestConfig(),
        NOOP_SANDBOX,
        runtime,
        gate,
        SILENT_LOGGER
      );

      const finalState = await orchestrator.startNewRun({
        goal: 'Define VerificationPayload schema',
        contextFiles: ['README.md'],
      });

      assert.equal(finalState.status, 'completed');
      assert.deepEqual(
        invokedRoles.map((r) => r.role),
        ['product-manager', 'architect', 'planner', 'executor']
      );
      assert.deepEqual(reviewedStages, ['product-manager', 'architect', 'planner', 'executor']);

      // Verify coding executor used lighter model than architect
      assert.equal(invokedRoles[1]!.model, 'gemini-2.5-pro');
      assert.equal(invokedRoles[3]!.model, 'gemini-2.5-flash');

      // Verify inter-agent communication: Architect saw PM's spec & question on the bus!
      assert.match(invokedRoles[1]!.prompt, /Verification Payload Schema/);
      assert.match(invokedRoles[1]!.prompt, /Should hunk snippets be truncated/);

      // Verify Executor saw Planner's ExecutionPlan
      assert.match(invokedRoles[3]!.prompt, /Follow existing ESM/);

      // Verify MVP v0.1 VerificationPayload & .verify-feedback.json were emitted
      const runDir = orchestrator.store.getRunDir(finalState.runId);
      assert.ok(existsSync(path.join(runDir, 'artifacts', 'verification-payload.json')));
      assert.ok(existsSync(path.join(runDir, 'artifacts', '.verify-feedback.json')));
      const feedback = JSON.parse(
        readFileSync(path.join(runDir, 'artifacts', '.verify-feedback.json'), 'utf8')
      ) as { status: string };
      assert.equal(feedback.status, 'pass');

      // Verify audit log contains approvals for start + all 4 gates
      const approvals = orchestrator.store
        .listAuditEvents(finalState.runId)
        .filter((e) => e.action === 'gate_approved');
      assert.equal(approvals.length, 5);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('blocks advancing to the next agent when human requests revision or aborts', async () => {
    const workspace = createTempGitWorkspace();
    try {
      const invoked: Array<{ role: StaffRole; prompt: string }> = [];
      const runtime: AgentRuntime = {
        mode: 'antigravity-oauth',
        listAvailableModels: async () => '',
        invokeRole: async (req) => {
          invoked.push({ role: req.role, prompt: req.userPrompt });
          return {
            rawOutput: JSON.stringify(SAMPLE_OUTPUTS[req.role]),
            parsedJson: SAMPLE_OUTPUTS[req.role],
            modelUsed: req.roleConfig.model,
            durationMs: 5,
            stderr: '',
          };
        },
      };

      let pmReviewCount = 0;
      const gate: HumanGateHandler = {
        confirmStart: async () => true,
        reviewStage: async (ctx): Promise<GateDecision> => {
          if (ctx.completedRole === 'product-manager') {
            pmReviewCount += 1;
            if (pmReviewCount === 1) {
              return { action: 'revise', feedback: 'Add AC-2 for OIDC token validation.' };
            }
            return { action: 'abort', rationale: 'Stopping after PM revision check.' };
          }
          throw new Error(`Should never reach ${ctx.completedRole} after abort!`);
        },
      };

      const orchestrator = new StaffOrchestrator(
        workspace,
        makeTestConfig(),
        NOOP_SANDBOX,
        runtime,
        gate,
        SILENT_LOGGER
      );
      const state = await orchestrator.startNewRun({ goal: 'Test gate', contextFiles: [] });

      assert.equal(state.status, 'aborted');
      assert.equal(invoked.length, 2);
      assert.equal(invoked[0]!.role, 'product-manager');
      assert.equal(invoked[1]!.role, 'product-manager');
      assert.match(invoked[1]!.prompt, /Add AC-2 for OIDC token validation/);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('enforces read-only guard if a planning role mutates workspace source files', async () => {
    const workspace = createTempGitWorkspace();
    try {
      const runtime: AgentRuntime = {
        mode: 'antigravity-oauth',
        listAvailableModels: async () => '',
        invokeRole: async (req) => {
          if (req.role === 'product-manager') {
            // Simulate a rogue mutation by a read-only agent
            writeFileSync(path.join(workspace, 'README.md'), '# Rogue edit!\n', 'utf8');
          }
          return {
            rawOutput: JSON.stringify(SAMPLE_OUTPUTS[req.role]),
            parsedJson: SAMPLE_OUTPUTS[req.role],
            modelUsed: req.roleConfig.model,
            durationMs: 5,
            stderr: '',
          };
        },
      };

      const gate: HumanGateHandler = {
        confirmStart: async () => true,
        reviewStage: async () => ({ action: 'approve', rationale: 'ok' }),
      };

      const orchestrator = new StaffOrchestrator(
        workspace,
        makeTestConfig(),
        NOOP_SANDBOX,
        runtime,
        gate,
        SILENT_LOGGER
      );

      await assert.rejects(
        () => orchestrator.startNewRun({ goal: 'Guard test', contextFiles: [] }),
        /Sandbox read-only guard violation/
      );

      const runs = orchestrator.store.listRuns();
      const violations = orchestrator.store
        .listAuditEvents(runs[0]!.runId)
        .filter((e) => e.action === 'sandbox_guard_violation');
      assert.equal(violations.length, 1);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
