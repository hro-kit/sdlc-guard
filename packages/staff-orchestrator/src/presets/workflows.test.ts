import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentWorkflowNode,
  ArchitectureSpec,
  ExecutionReport,
  VerifyWorkflowNode,
} from '@hro-kit/schemas';
import { runStaffCli } from '../cli.js';
import {
  AutoPolicyGate,
  BUILTIN_WORKFLOW_PRESETS,
  compileWorkflowGraph,
  createSoftwareFactory,
  InMemoryTelemetrySink,
  LocalFixtureSandbox,
  ScriptedScenarioDriver,
  sliceWorkflowDefinition,
  sliceWorkflowGraphIR,
  WorkflowBuilder,
  WorkflowCompileError,
  type AgentDriver,
  type AgentInvokeRequest,
  type AgentInvokeResult,
} from '../index.js';

const SILENT_LOGGER = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function createGitFixtureRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sdlc-arch-workflows-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@sdlc.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'SDLC Test'], { cwd: dir });
  writeFileSync(path.join(dir, '.gitignore'), '.sdlc/runs/\n.sdlc/tmp/\n', 'utf8');
  writeFileSync(
    path.join(dir, 'DESIGN.md'),
    '# Design Context\nKeep module boundaries minimal and deterministic.\n',
    'utf8'
  );
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  mkdirSync(path.join(dir, 'docs'), { recursive: true });
  writeFileSync(
    path.join(dir, 'src', 'limiter.ts'),
    'export function allowRequest(): boolean {\n  return true;\n}\n',
    'utf8'
  );
  writeFileSync(path.join(dir, 'docs', 'notes.md'), '# Notes\nInitial.\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeArchitectureSpec(options?: {
  withWorkSlices?: boolean;
}): ArchitectureSpec {
  return {
    summary: 'Modular token-bucket rate limiter architecture.',
    modules: [
      {
        name: 'limiter',
        path: 'src/limiter.ts',
        responsibility: 'Enforce per-key request quota.',
        licenseBoundary: 'oss',
        dependsOn: [],
      },
    ],
    contractsAndSchemas: [
      {
        name: 'RateLimitResult',
        description: 'Decision returned by limiter check',
        definitionHint: '{ allowed: boolean; remaining: number }',
      },
    ],
    decisions: [
      {
        id: 'ADR-1',
        title: 'Pure in-memory limiter',
        decision: 'Keep limiter deterministic with injected clock.',
        rationale: 'Simplifies unit tests and eliminates external I/O.',
        tradeoffs: ['Single-process state only'],
      },
    ],
    securityAndIsolationInvariants: ['No external network calls or secret logging.'],
    riskSurfaces: [
      {
        area: 'Request throttling thresholds',
        level: 'low',
        mitigation: 'Covered by deterministic unit tests',
      },
    ],
    handoffNotesForPlanner: '',
    handoffNotes: 'Implement limiter and update docs in separate disjoint slices.',
    questions: [],
    ...(options?.withWorkSlices
      ? {
          workSlices: [
            {
              id: 'slice-core',
              title: 'Implement rate limiter core',
              description: 'Update src/limiter.ts with configurable quota check.',
              allowedWriteGlobs: ['src/**'],
              targetPaths: ['src/limiter.ts'],
              acceptanceCriteriaIds: ['AC-1'],
              dependsOn: [],
              verificationCommands: [],
              riskLevel: 'low',
            },
            {
              id: 'slice-docs',
              title: 'Document rate limiter behavior',
              description: 'Update docs/notes.md with usage notes.',
              allowedWriteGlobs: ['docs/**'],
              targetPaths: ['docs/notes.md'],
              acceptanceCriteriaIds: ['AC-2'],
              dependsOn: ['slice-core'],
              verificationCommands: [],
              riskLevel: 'low',
            },
          ],
        }
      : {}),
  };
}

function makeExecutionReport(params: {
  summary: string;
  changedFiles: string[];
  criterionId: string;
  status: 'met' | 'partial' | 'missing';
}): ExecutionReport {
  return {
    summary: params.summary,
    completedTaskIds: [params.criterionId],
    blockedTaskIds: [],
    changedFiles: params.changedFiles,
    intentChecklist: [
      {
        criterionId: params.criterionId,
        requirement: `Satisfy ${params.criterionId}`,
        status: params.status,
        evidence: params.changedFiles.join(', '),
      },
    ],
    verificationRuns: [],
    overallRisk: 'low',
    riskFlags: [],
    followUpNotes: '',
    questions: [],
  };
}

describe('Built-in Workflow Presets — Architect-Entry & Baseline IR Stability', () => {
  it('preserves exact WorkflowGraphIR irHash for all 4 pre-existing built-in presets', () => {
    const expectedHashes: Readonly<Record<string, string>> = {
      'pm-arch-exec': 'ed721ca8fe88c0e5faa26ad39f836ba3',
      'legacy-4-stage': '723ce7f31654ed85f4e41b43bf121539',
      'quick-fix': '2e0b79506c8784f6d30f4bd88c83b6d9',
      'feature-factory': '7b801e546287baad6b46cd6b32a93b01',
    };

    for (const [id, expectedHash] of Object.entries(expectedHashes)) {
      const def = BUILTIN_WORKFLOW_PRESETS[id];
      assert.ok(def, `Expected built-in preset "${id}" to exist`);
      const ir = compileWorkflowGraph(def);
      assert.equal(
        ir.irHash,
        expectedHash,
        `Preset "${id}" irHash drifted! Expected ${expectedHash}, got ${ir.irHash}`
      );
    }
  });

  it('compiles arch-only and arch-exec presets with clean architect-entry topology', () => {
    const archOnlyDef = BUILTIN_WORKFLOW_PRESETS['arch-only'];
    assert.ok(archOnlyDef, 'arch-only preset must be registered');
    const archOnlyIr = compileWorkflowGraph(archOnlyDef);
    assert.deepEqual(archOnlyIr.nodeOrder, ['architect']);
    assert.equal(archOnlyIr.defaultAutonomy, 'risk-gated');
    assert.equal(archOnlyIr.resolvedAgents.architect?.canMutateWorkspace, false);
    const archOnlyNode = archOnlyIr.nodes.architect as AgentWorkflowNode;
    assert.deepEqual(archOnlyNode.dependsOn, []);
    assert.equal(archOnlyNode.inputs, undefined);
    assert.equal(archOnlyNode.gate?.mode, 'when');
    assert.equal(archOnlyNode.gate?.when?.blockingQuestionsToHuman, true);

    const archExecDef = BUILTIN_WORKFLOW_PRESETS['arch-exec'];
    assert.ok(archExecDef, 'arch-exec preset must be registered');
    const archExecIr = compileWorkflowGraph(archExecDef);
    assert.deepEqual(archExecIr.nodeOrder, ['architect', 'executor', 'verify']);
    assert.equal(archExecIr.defaultAutonomy, 'risk-gated');
    const archNode = archExecIr.nodes.architect as AgentWorkflowNode;
    assert.deepEqual(archNode.dependsOn, []);
    assert.equal(archNode.inputs, undefined);
    const execNode = archExecIr.nodes.executor as AgentWorkflowNode;
    assert.deepEqual(execNode.dependsOn, ['architect']);
    assert.deepEqual(execNode.inputs, ['architect']);
    assert.equal(execNode.fanOut?.sourceNodeId, 'architect');
    assert.equal(execNode.fanOut?.field, 'workSlices');
    assert.equal(execNode.fanOut?.overlapPolicy, 'serialize');
    const verifyNode = archExecIr.nodes.verify as VerifyWorkflowNode;
    assert.deepEqual(verifyNode.dependsOn, ['executor']);
    assert.equal(verifyNode.verifier, 'verify-cli');
    assert.equal(verifyNode.failOn, 'high');
    assert.equal(verifyNode.requireAllIntentCriteriaMet, true);
    assert.equal(verifyNode.remediation?.targetNodeId, 'executor');
    assert.equal(verifyNode.remediation?.maxRetries, 2);
  });

  it('executes arch-only read-only via WorkflowEngine + ScriptedScenarioDriver + LocalFixtureSandbox with zero mutations', async () => {
    const repo = createGitFixtureRepo();
    try {
      const archSpec = makeArchitectureSpec({ withWorkSlices: false });
      const scripted = new ScriptedScenarioDriver(repo, [
        {
          nodeId: 'architect',
          delayMs: 0,
          fileMutations: [],
          output: archSpec,
        },
      ]);

      let capturedPrompt = '';
      const capturingDriver: AgentDriver = {
        id: scripted.id,
        invoke: async (req: AgentInvokeRequest): Promise<AgentInvokeResult> => {
          capturedPrompt = req.userPrompt;
          return scripted.invoke(req);
        },
      };

      const sandbox = new LocalFixtureSandbox({
        allowSimulatedTrustedFixturesOnly: true,
      });
      const factory = createSoftwareFactory({
        workspaceRoot: repo,
        interactive: false,
        logger: SILENT_LOGGER,
        drivers: {
          sandbox,
          agentDrivers: [capturingDriver],
          defaultAgentDriverId: capturingDriver.id,
          gateTransport: new AutoPolicyGate({ humanNodeAction: 'approve' }),
        },
      });

      const cp = await factory.runWorkflow({
        goal: 'Design a minimal deterministic rate limiter',
        workflow: 'arch-only',
        contextFiles: ['DESIGN.md'],
      });

      assert.equal(cp.status, 'completed');
      assert.deepEqual(Object.keys(cp.nodes), ['architect']);
      assert.equal(cp.nodes.architect?.status, 'approved');
      assert.equal(scripted.windows.length, 1);
      assert.equal(scripted.windows[0]?.nodeId, 'architect');

      // Prompt includes goal + context file and no dangling product-manager upstream artifact
      assert.match(capturedPrompt, /Design a minimal deterministic rate limiter/);
      assert.match(capturedPrompt, /Keep module boundaries minimal and deterministic/);
      assert.equal(capturedPrompt.includes('Approved Upstream Artifact'), false);

      // Persisted ArchitectureSpec matches
      const savedArch = await factory.drivers.checkpointStore.loadNodeArtifactJson<ArchitectureSpec>(
        cp.runId,
        'architect'
      );
      assert.deepEqual(savedArch, archSpec);

      // Zero workspace mutations outside .sdlc/
      const gitStatus = execFileSync('git', ['status', '--porcelain'], {
        cwd: repo,
        encoding: 'utf8',
      }).trim();
      assert.equal(gitStatus, '');

      // Verify strict read-only guard rejects mutations during arch-only
      const mutatingScripted = new ScriptedScenarioDriver(repo, [
        {
          nodeId: 'architect',
          delayMs: 0,
          fileMutations: [
            {
              path: 'src/limiter.ts',
              action: 'write',
              content: '// illegal mutation by read-only architect\n',
            },
          ],
          output: archSpec,
        },
      ]);
      const strictFactory = createSoftwareFactory({
        workspaceRoot: repo,
        interactive: false,
        logger: SILENT_LOGGER,
        drivers: {
          sandbox,
          agentDrivers: [mutatingScripted],
          defaultAgentDriverId: mutatingScripted.id,
          gateTransport: new AutoPolicyGate({ humanNodeAction: 'approve' }),
        },
      });
      const failedCp = await strictFactory.runWorkflow({
        goal: 'Verify read-only guard blocks mutations in arch-only',
        workflow: 'arch-only',
      });
      assert.equal(failedCp.status, 'failed');
      assert.match(
        failedCp.nodes.architect?.lastError ?? '',
        /read-only|mutation|guard/i
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('executes arch-exec end-to-end (architect -> executor workSlices fan-out <-> verify remediation) without product-manager', async () => {
    const repo = createGitFixtureRepo();
    try {
      const archSpec = makeArchitectureSpec({ withWorkSlices: true });
      const scripted = new ScriptedScenarioDriver(repo, [
        {
          nodeId: 'architect',
          delayMs: 0,
          fileMutations: [],
          output: archSpec,
        },
        {
          nodeId: 'executor',
          sliceId: 'slice-core',
          attempt: 1,
          delayMs: 0,
          fileMutations: [
            {
              path: 'src/limiter.ts',
              action: 'write',
              content:
                'export function allowRequest(): boolean {\n  return true;\n}\n\nexport function checkQuota(remaining: number): boolean {\n  return remaining > 0;\n}\n',
            },
          ],
          output: makeExecutionReport({
            summary: 'Implemented core limiter',
            changedFiles: ['src/limiter.ts'],
            criterionId: 'AC-1',
            status: 'met',
          }),
        },
        {
          nodeId: 'executor',
          sliceId: 'slice-docs',
          attempt: 1,
          delayMs: 0,
          fileMutations: [
            {
              path: 'docs/notes.md',
              action: 'write',
              content: '# Notes\nRate limiter draft.\n',
            },
          ],
          output: makeExecutionReport({
            summary: 'Drafted docs (partial on attempt 1 to trigger verify remediation)',
            changedFiles: ['docs/notes.md'],
            criterionId: 'AC-2',
            status: 'partial',
          }),
        },
        {
          nodeId: 'executor',
          sliceId: 'slice-core',
          attempt: 2,
          delayMs: 0,
          fileMutations: [],
          output: makeExecutionReport({
            summary: 'Verified core limiter unchanged',
            changedFiles: ['src/limiter.ts'],
            criterionId: 'AC-1',
            status: 'met',
          }),
        },
        {
          nodeId: 'executor',
          sliceId: 'slice-docs',
          attempt: 2,
          delayMs: 0,
          fileMutations: [
            {
              path: 'docs/notes.md',
              action: 'write',
              content: '# Notes\nComplete rate limiter documentation.\n',
            },
          ],
          output: makeExecutionReport({
            summary: 'Completed docs on remediation attempt',
            changedFiles: ['docs/notes.md'],
            criterionId: 'AC-2',
            status: 'met',
          }),
        },
      ]);

      const seenPromptsByNode = new Map<string, string[]>();
      const observingDriver: AgentDriver = {
        id: scripted.id,
        invoke: async (req) => {
          const list = seenPromptsByNode.get(req.nodeId) ?? [];
          list.push(req.userPrompt);
          seenPromptsByNode.set(req.nodeId, list);
          return scripted.invoke(req);
        },
      };

      const telemetry = new InMemoryTelemetrySink();
      const sandbox = new LocalFixtureSandbox({
        allowSimulatedTrustedFixturesOnly: true,
      });
      const factory = createSoftwareFactory({
        workspaceRoot: repo,
        interactive: false,
        logger: SILENT_LOGGER,
        drivers: {
          sandbox,
          agentDrivers: [observingDriver],
          defaultAgentDriverId: observingDriver.id,
          gateTransport: new AutoPolicyGate({ humanNodeAction: 'approve' }),
          telemetrySinks: [telemetry],
        },
      });

      const cp = await factory.runWorkflow({
        goal: 'Implement rate limiter and docs directly from architect',
        workflow: 'arch-exec',
        contextFiles: ['DESIGN.md'],
      });

      assert.equal(cp.status, 'completed');
      assert.deepEqual(Object.keys(cp.nodes), ['architect', 'executor', 'verify']);
      assert.equal(cp.nodes.architect?.status, 'approved');
      assert.equal(cp.nodes.executor?.status, 'approved');
      assert.equal(cp.nodes.verify?.status, 'approved');
      assert.equal(cp.nodes.verify?.remediationCount, 1);
      assert.equal(cp.nodes.verify?.gatePassed, true);

      // Both workSlices executed in order across initial attempt and remediation
      assert.ok(cp.nodes.executor?.slices?.['slice-core']);
      assert.ok(cp.nodes.executor?.slices?.['slice-docs']);
      assert.equal(telemetry.byType('remediation.triggered').length, 1);

      // Executor received Architect upstream artifact and NO product-manager artifact
      const execPrompts = seenPromptsByNode.get('executor') ?? [];
      assert.ok(execPrompts.length >= 2);
      assert.match(execPrompts[0]!, /from node "architect"/);
      assert.equal(execPrompts[0]!.includes('from node "product-manager"'), false);

      // Workspace mutations landed cleanly
      assert.match(
        readFileSync(path.join(repo, 'src', 'limiter.ts'), 'utf8'),
        /checkQuota/
      );
      assert.match(
        readFileSync(path.join(repo, 'docs', 'notes.md'), 'utf8'),
        /Complete rate limiter documentation/
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('Workflow Slicing (sliceWorkflowDefinition / sliceWorkflowGraphIR)', () => {
  it('slices pm-arch-exec with startFrom="architect", startFrom="executor", and startFrom="verify"', () => {
    const original = BUILTIN_WORKFLOW_PRESETS['pm-arch-exec']!;
    const snapshotBefore = JSON.stringify(original);

    // --start-from architect
    const fromArch = sliceWorkflowDefinition(original, { startFrom: 'architect' });
    const fromArchIr = compileWorkflowGraph(fromArch);
    assert.deepEqual(fromArchIr.nodeOrder, ['architect', 'executor', 'verify']);
    const archNode = fromArchIr.nodes.architect as AgentWorkflowNode;
    assert.deepEqual(archNode.dependsOn, []);
    assert.equal(archNode.inputs, undefined);
    const execNode = fromArchIr.nodes.executor as AgentWorkflowNode;
    assert.deepEqual(execNode.dependsOn, ['architect']);
    assert.deepEqual(execNode.inputs, ['architect']);
    assert.equal(execNode.fanOut?.sourceNodeId, 'architect');
    const verifyNode = fromArchIr.nodes.verify as VerifyWorkflowNode;
    assert.equal(verifyNode.remediation?.targetNodeId, 'executor');

    // --start-from executor (safely prunes fanOut whose sourceNodeId "architect" was skipped)
    const fromExec = sliceWorkflowDefinition(original, { startFrom: 'executor' });
    const fromExecIr = compileWorkflowGraph(fromExec);
    assert.deepEqual(fromExecIr.nodeOrder, ['executor', 'verify']);
    const slicedExec = fromExecIr.nodes.executor as AgentWorkflowNode;
    assert.deepEqual(slicedExec.dependsOn, []);
    assert.equal(slicedExec.inputs, undefined);
    assert.equal(slicedExec.fanOut, undefined);
    const slicedVerify = fromExecIr.nodes.verify as VerifyWorkflowNode;
    assert.equal(slicedVerify.remediation?.targetNodeId, 'executor');

    // --start-from verify (prunes remediation targeting skipped executor)
    const fromVerify = sliceWorkflowDefinition(original, { startFrom: 'verify' });
    const fromVerifyIr = compileWorkflowGraph(fromVerify);
    assert.deepEqual(fromVerifyIr.nodeOrder, ['verify']);
    const soloVerify = fromVerifyIr.nodes.verify as VerifyWorkflowNode;
    assert.deepEqual(soloVerify.dependsOn, []);
    assert.equal(soloVerify.remediation, undefined);

    // Pure function invariant: original definition was not mutated
    assert.equal(JSON.stringify(original), snapshotBefore);
  });

  it('slices diamond DAG (feature-factory) cleanly for mid-graph startFrom and single-node only', () => {
    const ff = BUILTIN_WORKFLOW_PRESETS['feature-factory']!;

    const fromArchIr = compileWorkflowGraph(ff, undefined, {
      startFrom: 'architect',
    });
    assert.deepEqual(fromArchIr.nodeOrder, [
      'architect',
      'executor',
      'verify',
      'qa-review',
      'security-review',
      'release-signoff',
    ]);
    assert.deepEqual(
      (fromArchIr.nodes['security-review'] as AgentWorkflowNode).inputs,
      ['architect', 'executor']
    );
    assert.deepEqual(
      (fromArchIr.nodes['qa-review'] as AgentWorkflowNode).inputs,
      ['architect', 'executor']
    );

    // Starting from one branch of the diamond prunes the sibling dependency on join node
    const fromSecIr = compileWorkflowGraph(ff, undefined, {
      startFrom: 'security-review',
    });
    assert.deepEqual(fromSecIr.nodeOrder, ['security-review', 'release-signoff']);
    assert.deepEqual(fromSecIr.nodes['security-review']?.dependsOn, []);
    assert.equal(
      (fromSecIr.nodes['security-review'] as AgentWorkflowNode).inputs,
      undefined
    );
    assert.deepEqual(fromSecIr.nodes['release-signoff']?.dependsOn, [
      'security-review',
    ]);

    // --only architect / executor / verify clear all upstream references
    const onlyArch = compileWorkflowGraph(ff, undefined, { only: 'architect' });
    assert.deepEqual(onlyArch.nodeOrder, ['architect']);
    assert.deepEqual(onlyArch.nodes.architect?.dependsOn, []);
    assert.equal((onlyArch.nodes.architect as AgentWorkflowNode).inputs, undefined);

    const onlyExec = compileWorkflowGraph(ff, undefined, { only: 'executor' });
    assert.deepEqual(onlyExec.nodeOrder, ['executor']);
    assert.equal((onlyExec.nodes.executor as AgentWorkflowNode).fanOut, undefined);
    assert.equal((onlyExec.nodes.executor as AgentWorkflowNode).inputs, undefined);

    const onlyVerify = compileWorkflowGraph(ff, undefined, { only: 'verify' });
    assert.deepEqual(onlyVerify.nodeOrder, ['verify']);
    assert.equal(
      (onlyVerify.nodes.verify as VerifyWorkflowNode).remediation,
      undefined
    );
  });

  it('rejects mutually exclusive startFrom+only and unknown/empty node IDs with actionable errors', () => {
    const pmArchExec = BUILTIN_WORKFLOW_PRESETS['pm-arch-exec']!;

    assert.throws(
      () =>
        sliceWorkflowDefinition(pmArchExec, {
          startFrom: 'architect',
          only: 'architect',
        }),
      (err: unknown) =>
        err instanceof WorkflowCompileError &&
        /Cannot specify both startFrom/.test(err.message)
    );

    assert.throws(
      () => sliceWorkflowDefinition(pmArchExec, { startFrom: 'does-not-exist' }),
      (err: unknown) =>
        err instanceof WorkflowCompileError &&
        /Unknown node "does-not-exist"/.test(err.message) &&
        err.message.includes('product-manager') &&
        err.message.includes('architect') &&
        err.message.includes('executor') &&
        err.message.includes('verify')
    );

    assert.throws(
      () => sliceWorkflowDefinition(pmArchExec, { only: 'bogus' }),
      (err: unknown) =>
        err instanceof WorkflowCompileError &&
        /Unknown node "bogus"/.test(err.message) &&
        /Valid node IDs:/.test(err.message)
    );

    assert.throws(
      () => sliceWorkflowDefinition(pmArchExec, { startFrom: '   ' }),
      (err: unknown) =>
        err instanceof WorkflowCompileError && /Unknown node ""/.test(err.message)
    );
  });

  it('supports slicing via sliceWorkflowGraphIR, WorkflowBuilder.compile, SoftwareFactory.runWorkflow, and WorkflowEngine.startRun', async () => {
    const repo = createGitFixtureRepo();
    try {
      const archSpec = makeArchitectureSpec({ withWorkSlices: false });
      const execReport = makeExecutionReport({
        summary: 'Implemented via sliced workflow',
        changedFiles: ['src/limiter.ts'],
        criterionId: 'AC-1',
        status: 'met',
      });

      const sandbox = new LocalFixtureSandbox({
        allowSimulatedTrustedFixturesOnly: true,
      });

      // 1. SoftwareFactory.runWorkflow with startFrom="architect" on pm-arch-exec
      //    (Driver intentionally omits product-manager — any attempt to run it would throw!)
      const startFromDriver = new ScriptedScenarioDriver(repo, [
        { nodeId: 'architect', delayMs: 0, fileMutations: [], output: archSpec },
        {
          nodeId: 'executor',
          delayMs: 0,
          fileMutations: [
            {
              path: 'src/limiter.ts',
              action: 'write',
              content:
                'export function allowRequest(): boolean {\n  return true;\n}\n\nexport function checkQuota(n: number): boolean {\n  return n > 0;\n}\n',
            },
          ],
          output: execReport,
        },
      ]);

      const factory = createSoftwareFactory({
        workspaceRoot: repo,
        interactive: false,
        logger: SILENT_LOGGER,
        drivers: {
          sandbox,
          agentDrivers: [startFromDriver],
          defaultAgentDriverId: startFromDriver.id,
          gateTransport: new AutoPolicyGate({ humanNodeAction: 'approve' }),
        },
      });

      const slicedRun = await factory.runWorkflow({
        goal: 'Skip PM and run architect -> executor -> verify',
        workflow: 'pm-arch-exec',
        startFrom: 'architect',
      });
      assert.equal(slicedRun.status, 'completed');
      assert.deepEqual(Object.keys(slicedRun.nodes), [
        'architect',
        'executor',
        'verify',
      ]);
      assert.deepEqual(
        startFromDriver.windows.map((w) => w.nodeId),
        ['architect', 'executor']
      );

      // 2. SoftwareFactory.runWorkflow with only="architect" on pm-arch-exec
      const onlyDriver = new ScriptedScenarioDriver(repo, [
        { nodeId: 'architect', delayMs: 0, fileMutations: [], output: archSpec },
      ]);
      const onlyFactory = createSoftwareFactory({
        workspaceRoot: repo,
        interactive: false,
        logger: SILENT_LOGGER,
        drivers: {
          sandbox,
          agentDrivers: [onlyDriver],
          defaultAgentDriverId: onlyDriver.id,
          gateTransport: new AutoPolicyGate({ humanNodeAction: 'approve' }),
        },
      });

      const onlyRun = await onlyFactory.runWorkflow({
        goal: 'Run only architect from pm-arch-exec',
        workflow: 'pm-arch-exec',
        only: 'architect',
      });
      assert.equal(onlyRun.status, 'completed');
      assert.deepEqual(Object.keys(onlyRun.nodes), ['architect']);
      assert.deepEqual(
        onlyDriver.windows.map((w) => w.nodeId),
        ['architect']
      );

      // 3. Direct WorkflowEngine.startRun with pre-compiled IR + only="architect"
      const fullIr = factory.compileWorkflow('pm-arch-exec');
      const irSliced = sliceWorkflowGraphIR(fullIr, { startFrom: 'architect' });
      assert.deepEqual(irSliced.nodeOrder, ['architect', 'executor', 'verify']);

      const directDriver = new ScriptedScenarioDriver(repo, [
        { nodeId: 'architect', delayMs: 0, fileMutations: [], output: archSpec },
      ]);
      const directFactory = createSoftwareFactory({
        workspaceRoot: repo,
        interactive: false,
        logger: SILENT_LOGGER,
        drivers: {
          sandbox,
          agentDrivers: [directDriver],
          defaultAgentDriverId: directDriver.id,
          gateTransport: new AutoPolicyGate({ humanNodeAction: 'approve' }),
        },
      });
      const directRun = await directFactory.engine.startRun({
        goal: 'Slice compiled IR inside WorkflowEngine.startRun',
        workflow: fullIr,
        only: 'architect',
      });
      assert.equal(directRun.status, 'completed');
      assert.deepEqual(Object.keys(directRun.nodes), ['architect']);

      // 4. WorkflowBuilder.compile({ startFrom / only })
      const builder = WorkflowBuilder.create('custom-flow')
        .agent('pm', { agentId: 'product-manager' })
        .agent('arch', { agentId: 'architect', dependsOn: ['pm'], inputs: ['pm'] })
        .agent('exec', {
          agentId: 'executor',
          dependsOn: ['arch'],
          inputs: ['pm', 'arch'],
        });
      const builderSliced = builder.compile({ startFrom: 'arch' });
      assert.deepEqual(builderSliced.nodeOrder, ['arch', 'exec']);
      assert.deepEqual((builderSliced.nodes.exec as AgentWorkflowNode).inputs, [
        'arch',
      ]);
      const builderOnly = builder.compile({ only: 'arch' });
      assert.deepEqual(builderOnly.nodeOrder, ['arch']);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('CLI Integration — arch-only, arch-exec, --start-from, and --only', () => {
  it('exposes new presets and slicing flags in --help, workflows, and fail-fast start validation', async () => {
    const repo = createGitFixtureRepo();
    try {
      const captureCli = async (args: string[]) => {
        let out = '';
        let err = '';
        const code = await runStaffCli(args, {
          cwd: repo,
          isTTY: false,
          writeStdout: (t) => {
            out += t;
          },
          writeStderr: (t) => {
            err += t;
          },
        });
        return { code, out, err };
      };

      const helpRes = await captureCli(['--help']);
      assert.equal(helpRes.code, 0);
      assert.match(helpRes.out, /arch-exec/);
      assert.match(helpRes.out, /arch-only/);
      assert.match(helpRes.out, /--start-from <node-id>/);
      assert.match(helpRes.out, /--only <node-id>/);

      const listRes = await captureCli(['workflows']);
      assert.equal(listRes.code, 0);
      assert.match(listRes.out, /arch-only/);
      assert.match(listRes.out, /arch-exec/);

      const archOnlyRes = await captureCli(['workflows', 'arch-only']);
      assert.equal(archOnlyRes.code, 0);
      assert.match(archOnlyRes.out, /Workflow:\s+arch-only/);
      assert.match(archOnlyRes.out, /Topological Node Order \(1\)/);

      const archExecRes = await captureCli(['workflows', 'arch-exec']);
      assert.equal(archExecRes.code, 0);
      assert.match(archExecRes.out, /Workflow:\s+arch-exec/);
      assert.match(archExecRes.out, /fanOut=architect\.workSlices/);
      assert.match(archExecRes.out, /remediation->executor/);

      const slicedStartFromRes = await captureCli([
        'workflows',
        'pm-arch-exec',
        '--start-from',
        'architect',
      ]);
      assert.equal(slicedStartFromRes.code, 0);
      assert.match(slicedStartFromRes.out, /Topological Node Order \(3\)/);
      assert.equal(slicedStartFromRes.out.includes('product-manager'), false);

      const slicedOnlyRes = await captureCli([
        'workflows',
        'pm-arch-exec',
        '--only',
        'architect',
      ]);
      assert.equal(slicedOnlyRes.code, 0);
      assert.match(slicedOnlyRes.out, /Topological Node Order \(1\)/);
      assert.match(slicedOnlyRes.out, /architect/);

      // Error cases reject cleanly before any sandbox invocation
      await assert.rejects(
        () =>
          captureCli([
            'start',
            '--workflow',
            'pm-arch-exec',
            '--start-from',
            'architect',
            '--only',
            'architect',
            '--goal',
            'Mutually exclusive check',
          ]),
        /Cannot specify both startFrom/
      );

      await assert.rejects(
        () =>
          captureCli([
            'start',
            '--workflow',
            'pm-arch-exec',
            '--start-from',
            'nonexistent',
            '--goal',
            'Unknown node check',
          ]),
        /Unknown node "nonexistent".*Valid node IDs:.*product-manager.*architect.*executor.*verify/
      );

      await assert.rejects(
        () =>
          captureCli([
            'start',
            '--workflow',
            'pm-arch-exec',
            '--start-from',
            '--goal',
            'Missing value check',
          ]),
        /Missing node ID for --start-from/
      );

      await assert.rejects(
        () => captureCli(['workflows', '--only', 'architect']),
        /Provide a workflow ID/
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
