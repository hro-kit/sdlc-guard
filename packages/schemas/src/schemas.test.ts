import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AgentManifestSchema,
  AnyRunStateSchema,
  ArchitectureSpecSchema,
  AuditLogEntrySchema,
  AuthModeSchema,
  BUILTIN_OUTPUT_JSON_SCHEMAS,
  CheckpointStateSchema,
  DEFAULT_INSTRUCTION_MAX_CHARS,
  DEFAULT_WORKSPACE_INSTRUCTION_FILES,
  EvaluationReportSchema,
  EvaluationScenarioSchema,
  FactoryAuthConfigSchema,
  FactoryConfigSchema,
  FactoryContextConfigSchema,
  FactorySandboxConfigSchema,
  FanOutSpecSchema,
  GatePolicySchema,
  LifecycleEventSchema,
  ProductSpecSchema,
  ReviewReportSchema,
  ROLE_JSON_SCHEMAS,
  RunStateSchema,
  SandboxNameStrategySchema,
  SbxAgentSchema,
  SlugIdSchema,
  STAFF_PIPELINE_ORDER,
  StaffConfigSchema,
  StaffRoleSchema,
  VerificationPayloadSchema,
  VerifyFeedbackSchema,
  WorkflowDefinitionSchema,
  WorkflowGraphIRSchema,
} from './index.js';

describe('@hro-kit/schemas', () => {
  it('validates a valid ProductSpec and matches JSON schema definitions', () => {
    const spec = ProductSpecSchema.parse({
      title: 'Deterministic Risk Rules',
      problemStatement: 'Detect high-risk PR changes without LLM latency.',
      targetUsers: ['Mid-market Staff Engineers'],
      goals: ['Flag DB migrations and auth changes deterministically'],
      nonGoals: ['Hosted preview environments'],
      acceptanceCriteria: [
        {
          id: 'AC-1',
          requirement: 'Flags files matching migrations/** as high risk',
          verificationMethod: 'unit-test',
          priority: 'must',
        },
      ],
      constraints: ['Zero persistent source code storage'],
      handoffNotesForArchitect: 'Keep rule engine decoupled from GitHub types.',
      questions: [],
    });
    assert.equal(spec.title, 'Deterministic Risk Rules');
    for (const role of STAFF_PIPELINE_ORDER) {
      assert.ok(ROLE_JSON_SCHEMAS[role]);
      assert.equal(StaffRoleSchema.parse(role), role);
    }
    assert.ok(BUILTIN_OUTPUT_JSON_SCHEMAS.ReviewReport);
  });

  it('validates StaffConfig with single auth shared across all 4 roles (v1 backwards compatibility)', () => {
    const cfg = StaffConfigSchema.parse({
      version: '1',
      projectName: 'sdlc-guard',
      sandbox: {
        provider: 'sbx',
        sandboxName: 'sdlc-test',
      },
      auth: {
        mode: 'antigravity-oauth',
      },
      roles: {
        'product-manager': { model: 'gemini-2.5-pro', reasoningEffort: 'high', canMutateWorkspace: false },
        architect: { model: 'gemini-2.5-pro', reasoningEffort: 'xhigh', canMutateWorkspace: false },
        planner: { model: 'gemini-2.5-pro', reasoningEffort: 'high', canMutateWorkspace: false },
        executor: { model: 'gemini-2.5-flash', reasoningEffort: 'medium', executionMode: 'accept-edits', canMutateWorkspace: true, timeoutSeconds: 0 },
      },
      governance: {
        requireHumanApprovalBeforeEachStage: true,
        requireHumanApprovalBeforeStart: true,
        requireHumanSignoffAfterExecution: true,
      },
    });
    assert.equal(cfg.auth.mode, 'antigravity-oauth');
    assert.equal(cfg.roles.architect.canMutateWorkspace, false);
    assert.equal(cfg.roles.executor.canMutateWorkspace, true);
    assert.equal(cfg.roles.executor.timeoutSeconds, 0);

    const runState = RunStateSchema.parse({
      runId: 'run-legacy-1',
      goal: 'Legacy check',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'created',
      currentStageIndex: 0,
      authMode: 'antigravity-oauth',
      sandboxProvider: 'sbx',
      stages: [
        { role: 'product-manager', status: 'pending', attempt: 0 },
        { role: 'architect', status: 'pending', attempt: 0 },
        { role: 'planner', status: 'pending', attempt: 0 },
        { role: 'executor', status: 'pending', attempt: 0 },
      ],
    });
    assert.equal(runState.stages.length, 4);
  });

  it('validates MVP v0.1 VerificationPayload and VerifyFeedback schemas', () => {
    const payload = VerificationPayloadSchema.parse({
      schemaVersion: '0.1',
      runId: 'run-1',
      repoId: 'org/repo',
      changeId: '42',
      headSha: 'abc1234',
      agentAttribution: 'sdlc-staff:executor',
      generatedAt: new Date().toISOString(),
      overallRisk: 'low',
      ciTestStatus: 'passed',
      intentChecklist: [
        { criterionId: 'AC-1', requirement: 'Works', status: 'met', evidence: 'unit test green' },
      ],
      riskFlags: [],
      blastRadius: { filesChanged: 2, additions: 30, deletions: 4, touchedModules: ['packages/cli'] },
    });
    assert.equal(payload.schemaVersion, '0.1');

    const feedback = VerifyFeedbackSchema.parse({
      schemaVersion: '0.1',
      status: 'pass',
      runId: 'run-1',
      headSha: 'abc1234',
      generatedAt: new Date().toISOString(),
      failures: [],
      nextAction: 'Ready for merge approval.',
    });
    assert.equal(feedback.status, 'pass');
  });

  it('validates SlugIdSchema, ArchitectureSpec workSlices, and ReviewReport', () => {
    assert.equal(SlugIdSchema.parse('security-reviewer_2'), 'security-reviewer_2');
    assert.throws(() => SlugIdSchema.parse('UpperCase'), /Identifier must match/);
    assert.throws(() => SlugIdSchema.parse('-leading-dash'), /Identifier must match/);

    const arch = ArchitectureSpecSchema.parse({
      summary: 'Direct PM -> Architect -> Executor decomposition',
      modules: [{ name: 'api', path: 'src/api', responsibility: 'HTTP handlers' }],
      contractsAndSchemas: [],
      decisions: [{ id: 'ADR-1', title: 'Direct slices', decision: 'Use workSlices', rationale: 'Fast' }],
      securityAndIsolationInvariants: ['Path-scoped write globs'],
      handoffNotes: 'Execute slice-1 then slice-2.',
      workSlices: [
        {
          id: 'slice-1',
          title: 'Core types',
          description: 'Add types',
          allowedWriteGlobs: ['src/types/**'],
          acceptanceCriteriaIds: ['AC-1'],
        },
      ],
    });
    assert.equal(arch.workSlices?.length, 1);
    assert.equal(arch.workSlices?.[0]?.id, 'slice-1');
    assert.equal(arch.handoffNotesForPlanner, '');

    const review = ReviewReportSchema.parse({
      reviewerId: 'security-reviewer',
      summary: 'No auth bypasses found.',
      verdict: 'approve',
      overallRisk: 'low',
      findings: [],
      checkedPaths: ['src/auth.ts'],
    });
    assert.equal(review.verdict, 'approve');
  });

  it('validates v2 AgentManifest, GatePolicy, WorkflowGraphIR, CheckpointState, LifecycleEvent, and EvaluationReport', () => {
    const manifest = AgentManifestSchema.parse({
      id: 'custom-auditor',
      displayName: 'Custom Compliance Auditor',
      systemPrompt: 'Audit compliance invariants.',
      output: {
        kind: 'json-schema',
        schema: { type: 'object', required: ['passed'], properties: { passed: { type: 'boolean' } } },
      },
    });
    assert.equal(manifest.canMutateWorkspace, false);
    assert.equal(manifest.output.kind, 'json-schema');

    assert.throws(
      () =>
        AgentManifestSchema.parse({
          id: 'bad-schema-agent',
          displayName: 'Bad',
          output: { kind: 'json-schema' },
        }),
      /Provide exactly one of schema or schemaFile/
    );

    assert.throws(
      () => GatePolicySchema.parse({ mode: 'when', when: {} }),
      /requires at least one predicate/
    );

    const gate = GatePolicySchema.parse({
      mode: 'when',
      when: {
        minRisk: 'high',
        riskCategories: ['db-migration', 'auth-security'],
        unmetIntentCriteria: true,
      },
    });
    assert.equal(gate.mode, 'when');

    const wfDef = WorkflowDefinitionSchema.parse({
      id: 'pm-arch-exec',
      name: 'PM -> Architect -> Executor',
      nodes: [
        { id: 'pm', kind: 'agent', agentId: 'product-manager' },
        { id: 'arch', kind: 'agent', agentId: 'architect', dependsOn: ['pm'] },
        { id: 'exec', kind: 'agent', agentId: 'executor', dependsOn: ['arch'] },
        {
          id: 'verify',
          kind: 'verify',
          dependsOn: ['exec'],
          remediation: { targetNodeId: 'exec', maxRetries: 2 },
        },
      ],
    });
    assert.equal(wfDef.nodes.length, 4);

    const ir = WorkflowGraphIRSchema.parse({
      schemaVersion: '2',
      id: 'pm-arch-exec',
      name: 'PM -> Architect -> Executor',
      defaultAutonomy: 'risk-gated',
      defaultGate: { mode: 'never' },
      requireStartApproval: false,
      maxConcurrency: 4,
      nodeOrder: ['pm'],
      nodes: {
        pm: { id: 'pm', kind: 'agent', agentId: 'custom-auditor', dependsOn: [] },
      },
      edges: [],
      resolvedAgents: { 'custom-auditor': manifest },
      irHash: 'sha256-test',
    });
    assert.equal(ir.schemaVersion, '2');

    const now = new Date().toISOString();
    const cp = CheckpointStateSchema.parse({
      schemaVersion: '2',
      runId: 'run-v2-1',
      workflowId: 'pm-arch-exec',
      workflowIrHash: 'sha256-test',
      graphSnapshotPath: '.sdlc/runs/run-v2-1/graph-ir.json',
      goal: 'Ship v2 factory',
      autonomyMode: 'risk-gated',
      createdAt: now,
      updatedAt: now,
      status: 'awaiting_approval',
      authMode: 'antigravity-oauth',
      sandboxProvider: 'sbx',
      nodes: {
        pm: { nodeId: 'pm', kind: 'agent', agentId: 'custom-auditor', status: 'awaiting_approval' },
      },
      activeInterrupt: {
        interruptId: 'int-1',
        nodeId: 'pm',
        reason: 'minRisk>=high',
        firedPredicates: ['minRisk>=high'],
        createdAt: now,
      },
    });
    assert.equal(cp.activeInterrupt?.nodeId, 'pm');

    const event = LifecycleEventSchema.parse({
      schemaVersion: '2',
      id: 'evt-1',
      type: 'node.completed',
      timestamp: now,
      runId: 'run-v2-1',
      workflowId: 'pm-arch-exec',
      nodeId: 'pm',
      agentId: 'custom-auditor',
      driver: 'antigravity-oauth',
      model: 'gemini-2.5-pro',
      durationMs: 1200,
      tokenUsage: { promptTokens: 500, completionTokens: 200, totalTokens: 700 },
      overallRisk: 'low',
      blastRadius: { filesChanged: 1, additions: 10, deletions: 2, linesChanged: 12 },
      attempt: 1,
    });
    assert.equal(AuditLogEntrySchema.parse(event).id, 'evt-1');

    const scenario = EvaluationScenarioSchema.parse({
      id: 'eval-test',
      name: 'Eval Test',
      description: 'Test scenario',
      workflow: 'pm-arch-exec',
      goal: 'Test goal',
      fixture: { files: { 'README.md': '# Hello' } },
      assertions: { expectedStatus: 'completed' },
    });
    assert.equal(scenario.supportedModes.length, 2);

    const report = EvaluationReportSchema.parse({
      schemaVersion: '2',
      evalRunId: 'eval-1',
      generatedAt: now,
      mode: 'simulated',
      sandboxProvider: 'local-fixture-sandbox',
      summary: {
        total: 1,
        passed: 1,
        failed: 0,
        skipped: 0,
        passRate: 1,
        totalDurationMs: 45,
      },
      scenarios: [
        {
          scenarioId: 'eval-test',
          name: 'Eval Test',
          workflowId: 'pm-arch-exec',
          mode: 'simulated',
          autonomyMode: 'risk-gated',
          status: 'passed',
          durationMs: 45,
        },
      ],
    });
    assert.equal(report.summary.passRate, 1);
  });

  it('validates sandboxNameStrategy, sharedAuthVolumeName, and fanOut isolation with v1 backwards compatibility', () => {
    assert.equal(SandboxNameStrategySchema.parse('per-workspace'), 'per-workspace');
    assert.equal(SandboxNameStrategySchema.parse('static'), 'static');

    const defaultSandbox = FactorySandboxConfigSchema.parse({});
    assert.equal(defaultSandbox.sandboxName, 'sdlc-staff-workspace');
    assert.equal(defaultSandbox.sandboxNameStrategy, 'per-workspace');
    assert.equal(defaultSandbox.sharedAuthVolumeName, undefined);

    const customSandbox = FactorySandboxConfigSchema.parse({
      provider: 'docker',
      sandboxName: 'my-box',
      sandboxNameStrategy: 'static',
      sharedAuthVolumeName: 'shared-auth-home',
    });
    assert.equal(customSandbox.sandboxNameStrategy, 'static');
    assert.equal(customSandbox.sharedAuthVolumeName, 'shared-auth-home');

    const fanOutDefault = FanOutSpecSchema.parse({ sourceNodeId: 'architect' });
    assert.equal(fanOutDefault.isolation, undefined);

    const fanOutWorktree = FanOutSpecSchema.parse({
      sourceNodeId: 'architect',
      overlapPolicy: 'serialize',
      maxConcurrency: 3,
      isolation: 'worktree',
    });
    assert.equal(fanOutWorktree.isolation, 'worktree');
    assert.equal(fanOutWorktree.maxConcurrency, 3);
  });

  it('validates FactoryContextConfigSchema defaults and custom instructionFiles overrides', () => {
    const defaultCtx = FactoryContextConfigSchema.parse({});
    assert.deepEqual(defaultCtx.instructionFiles, [...DEFAULT_WORKSPACE_INSTRUCTION_FILES]);
    assert.equal(defaultCtx.maxInstructionChars, DEFAULT_INSTRUCTION_MAX_CHARS);

    const defaultFactory = FactoryConfigSchema.parse({});
    assert.deepEqual(defaultFactory.context.instructionFiles, ['AGENTS.md']);
    assert.equal(defaultFactory.context.maxInstructionChars, 24_000);

    const customFactory = FactoryConfigSchema.parse({
      context: {
        instructionFiles: ['AGENTS.md', 'docs/CONVENTIONS.md'],
        maxInstructionChars: 16_384,
      },
    });
    assert.deepEqual(customFactory.context.instructionFiles, [
      'AGENTS.md',
      'docs/CONVENTIONS.md',
    ]);
    assert.equal(customFactory.context.maxInstructionChars, 16_384);

    const disabledCtx = FactoryContextConfigSchema.parse({
      instructionFiles: [],
    });
    assert.deepEqual(disabledCtx.instructionFiles, []);

    assert.throws(() =>
      FactoryContextConfigSchema.parse({ maxInstructionChars: 0 })
    );
    assert.throws(() =>
      FactoryContextConfigSchema.parse({ instructionFiles: [''] })
    );
  });

  it('validates multi-harness AuthModeSchema, SbxAgentSchema, and empty sbxKit while preserving v1/v2 defaults', () => {
    for (const mode of [
      'antigravity-oauth',
      'claude-code',
      'codex-cli',
      'gemini-cli',
      'opencode',
      'copilot-cli',
      'cursor-cli',
      'api-gateway',
    ] as const) {
      assert.equal(AuthModeSchema.parse(mode), mode);
    }
    assert.throws(() => AuthModeSchema.parse('unsupported-mode'));

    for (const agent of [
      'antigravity',
      'claude',
      'codex',
      'gemini',
      'opencode',
      'copilot',
      'cursor',
      'shell',
    ] as const) {
      assert.equal(SbxAgentSchema.parse(agent), agent);
    }
    assert.throws(() => SbxAgentSchema.parse('unsupported-agent'));

    // Default sandbox preserves Antigravity kit default and leaves sbxAgent undefined
    const defaultSandbox = FactorySandboxConfigSchema.parse({});
    assert.equal(defaultSandbox.sbxAgent, undefined);
    assert.equal(defaultSandbox.sbxKit, 'docker.io/sbx/antigravity-kit:latest');

    // Explicit claude sbxAgent with empty sbxKit is valid
    const claudeSandbox = FactorySandboxConfigSchema.parse({
      provider: 'sbx',
      sandboxName: 'sdlc-claude-box',
      sbxAgent: 'claude',
      sbxKit: '',
    });
    assert.equal(claudeSandbox.sbxAgent, 'claude');
    assert.equal(claudeSandbox.sbxKit, '');

    const claudeAuth = FactoryAuthConfigSchema.parse({ mode: 'claude-code' });
    assert.equal(claudeAuth.mode, 'claude-code');

    const factoryCfg = FactoryConfigSchema.parse({
      version: '2',
      projectName: 'claude-native',
      sandbox: { provider: 'sbx', sbxAgent: 'claude', sbxKit: '' },
      auth: { mode: 'claude-code' },
    });
    assert.equal(factoryCfg.auth.mode, 'claude-code');
    assert.equal(factoryCfg.sandbox.sbxAgent, 'claude');
    assert.equal(factoryCfg.sandbox.sbxKit, '');

    // v1 StaffConfig and RunState + v2 CheckpointState accept claude-code
    const v1Claude = StaffConfigSchema.parse({
      version: '1',
      projectName: 'legacy-claude',
      sandbox: {
        provider: 'sbx',
        sandboxName: 'sdlc-legacy-claude',
        sbxAgent: 'claude',
        sbxKit: '',
      },
      auth: { mode: 'claude-code' },
      roles: {
        'product-manager': { model: 'opus', canMutateWorkspace: false },
        architect: { model: 'opus', canMutateWorkspace: false },
        planner: { model: 'sonnet', canMutateWorkspace: false },
        executor: { model: 'sonnet', executionMode: 'auto', canMutateWorkspace: true },
      },
      governance: {},
    });
    assert.equal(v1Claude.auth.mode, 'claude-code');
    assert.equal(v1Claude.sandbox.sbxAgent, 'claude');
    assert.equal(v1Claude.sandbox.sbxKit, '');

    const now = new Date().toISOString();
    const v1State = RunStateSchema.parse({
      runId: 'run-v1-claude',
      goal: 'V1 claude run',
      createdAt: now,
      updatedAt: now,
      status: 'running',
      currentStageIndex: 0,
      authMode: 'claude-code',
      sandboxProvider: 'sbx',
      stages: [],
    });
    assert.equal(AnyRunStateSchema.parse(v1State).authMode, 'claude-code');

    const v2State = CheckpointStateSchema.parse({
      schemaVersion: '2',
      runId: 'run-v2-claude',
      workflowId: 'pm-arch-exec',
      workflowIrHash: 'sha256-claude',
      graphSnapshotPath: '.sdlc/runs/run-v2-claude/graph-ir.json',
      goal: 'V2 claude run',
      autonomyMode: 'risk-gated',
      createdAt: now,
      updatedAt: now,
      status: 'running',
      authMode: 'claude-code',
      sandboxProvider: 'docker',
      nodes: {},
    });
    assert.equal(AnyRunStateSchema.parse(v2State).authMode, 'claude-code');
  });
});
