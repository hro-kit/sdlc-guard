import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  EvaluationReportSchema,
  type EvaluationScenario,
  type ScenarioEvalResult,
  type WorkflowDefinition,
} from '@hro-kit/schemas';
import { WorkflowBuilder } from '../builder/workflow-builder.js';
import { loadFactoryConfig } from '../config/factory-config.js';
import {
  AuditJsonlTelemetrySink,
  AutoPolicyGate,
  createDefaultDriverBundle,
  FileSystemCheckpointStore,
  InMemoryTelemetrySink,
  VerifyCliVerifier,
  type AgentDriver,
  type DriverBundle,
} from '../drivers/index.js';
import { WorkflowEngine } from '../engine/workflow-engine.js';
import { compileWorkflowGraph } from '../ir/compiler.js';
import { evaluateScenarioAssertions } from './assertions.js';
import { createEvalFixtureWorkspace } from './fixture-workspace.js';
import {
  formatEvaluationScorecard,
  writeEvaluationReportArtifacts,
} from './report.js';
import {
  BUILTIN_EVALUATION_SCENARIOS,
  loadCustomEvaluationScenarios,
} from './scenarios.js';
import {
  LOCAL_FIXTURE_SANDBOX_NAME,
  LocalFixtureSandbox,
  ScriptedGateTransport,
  ScriptedScenarioDriver,
} from './scripted-driver.js';
import type {
  RunEvaluationSuiteOptions,
  RunEvaluationSuiteResult,
} from './types.js';

const SILENT_EVAL_LOGGER = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function rebuildDefinitionViaBuilder(def: WorkflowDefinition): WorkflowBuilder {
  const b = WorkflowBuilder.create(def.id, def.name)
    .describe(def.description)
    .autonomy(def.defaultAutonomy)
    .defaultGate(def.defaultGate)
    .requireStartApproval(def.requireStartApproval)
    .maxConcurrency(def.maxConcurrency);

  for (const node of def.nodes) {
    if (node.kind === 'agent') {
      b.addAgentNode(node.id, {
        agentId: node.agentId,
        label: node.label,
        dependsOn: node.dependsOn,
        inputs: node.inputs,
        fanOut: node.fanOut,
        overrides: node.overrides,
        gate: node.gate,
      });
    } else if (node.kind === 'verify') {
      b.addVerifyNode(node.id, {
        label: node.label,
        dependsOn: node.dependsOn,
        verifier: node.verifier,
        baseRef: node.baseRef,
        failOn: node.failOn,
        privacyMode: node.privacyMode,
        configPath: node.configPath,
        testCommands: node.testCommands,
        testTimeoutSeconds: node.testTimeoutSeconds,
        requireAllIntentCriteriaMet: node.requireAllIntentCriteriaMet,
        remediation: node.remediation,
        gate: node.gate,
      });
    } else if (node.kind === 'command') {
      b.addCommandNode(node.id, {
        label: node.label,
        dependsOn: node.dependsOn,
        commands: node.commands,
        timeoutSeconds: node.timeoutSeconds,
        readOnlyWorkspace: node.readOnlyWorkspace,
        remediation: node.remediation,
        gate: node.gate,
      });
    } else {
      b.addHumanNode(node.id, {
        label: node.label,
        dependsOn: node.dependsOn,
        prompt: node.prompt,
        gate: node.gate,
      });
    }
  }
  return b;
}

export function discoverEvaluationScenarios(
  workspaceRoot: string,
  options: {
    scenariosDir?: string;
    customScenarios?: EvaluationScenario[];
  } = {}
): EvaluationScenario[] {
  const byId = new Map<string, EvaluationScenario>();
  for (const s of BUILTIN_EVALUATION_SCENARIOS) {
    byId.set(s.id, s);
  }
  for (const custom of loadCustomEvaluationScenarios(
    workspaceRoot,
    options.scenariosDir
  )) {
    byId.set(custom.id, custom);
  }
  if (options.customScenarios) {
    for (const inline of options.customScenarios) {
      byId.set(inline.id, inline);
    }
  }
  return Array.from(byId.values());
}

/**
 * Executes the dual-mode Workflow Evaluation Harness across selected scenarios:
 * - `mode === 'simulated'` (default): fast (<5s), zero-LLM-cost offline deterministic execution
 *   driving the REAL `WorkflowEngine`, YAML/JSON compiler, working-tree `VerifyCliVerifier`,
 *   SHA-256 mutation guards, policy engine, and SEI telemetry over ephemeral temp git repos.
 * - `mode === 'live'`: end-to-end execution using REAL configured `AgentDriver` + isolated
 *   `SandboxProvider` (`sbx` or hardened `docker`) over ephemeral `.sdlc/tmp/eval-workspaces/`
 *   git repos via path-confined `workingSubdir`.
 */
export async function runEvaluationSuite(
  options: RunEvaluationSuiteOptions = {}
): Promise<RunEvaluationSuiteResult> {
  const hostWorkspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd());
  const mode = options.mode ?? 'simulated';
  const now = new Date();
  const stamp = now.toISOString().slice(0, 19).replace(/[-:T]/g, '');
  const evalRunId = `eval-${stamp}-${randomUUID().slice(0, 6)}`;

  const allScenarios = discoverEvaluationScenarios(hostWorkspaceRoot, {
    scenariosDir: options.scenariosDir,
    customScenarios: options.customScenarios,
  });

  let selectedScenarios = allScenarios;
  if (options.scenarioIds && options.scenarioIds.length > 0) {
    const wanted = new Set(options.scenarioIds);
    const unknown = options.scenarioIds.filter(
      (id) => !allScenarios.some((s) => s.id === id)
    );
    if (unknown.length > 0) {
      throw new Error(
        `Unknown evaluation scenario ID(s): ${unknown.join(', ')}. Available: ${allScenarios
          .map((s) => s.id)
          .join(', ')}`
      );
    }
    selectedScenarios = allScenarios.filter((s) => wanted.has(s.id));
  }

  // Hard security guard for live mode (ADR-009):
  // Require a healthy isolated SandboxProvider (`sbx` or `docker`) and forbid LocalFixtureSandbox!
  const hostEnv = loadFactoryConfig(hostWorkspaceRoot);
  let liveBundle: DriverBundle | undefined;

  if (mode === 'live') {
    liveBundle = createDefaultDriverBundle({
      workspaceRoot: hostWorkspaceRoot,
      config: hostEnv.config,
      autonomyMode: 'risk-gated',
      interactive: false,
      sandbox: options.sandbox,
      agentDrivers: options.agentDrivers,
      gateTransport: new AutoPolicyGate({ humanNodeAction: 'approve' }),
    });

    if (liveBundle.sandbox.name === LOCAL_FIXTURE_SANDBOX_NAME) {
      throw new Error(
        'Security violation: LocalFixtureSandbox is strictly forbidden in --mode live. Live LLM evaluations require an isolated sbx or Docker sandbox.'
      );
    }

    const health = await liveBundle.sandbox.checkHealth(hostWorkspaceRoot);
    if (!health.ok) {
      throw new Error(
        `Cannot run --mode live evaluation without a healthy isolated sandbox (${liveBundle.sandbox.name}): ${health.message}`
      );
    }
  }

  const sandboxLabel =
    mode === 'live'
      ? (liveBundle?.sandbox.name ?? hostEnv.config.sandbox.provider)
      : LOCAL_FIXTURE_SANDBOX_NAME;

  const suiteStartedMs = Date.now();
  const scenarioResults: ScenarioEvalResult[] = [];
  let suiteTotalTokens = 0;
  let suiteHasTokens = false;
  let suiteTotalCost = 0;
  let suiteHasCost = false;

  for (const scenario of selectedScenarios) {
    const workflowIdLabel =
      typeof scenario.workflow === 'string'
        ? scenario.workflow
        : scenario.workflow.id;

    if (!scenario.supportedModes.includes(mode)) {
      scenarioResults.push({
        scenarioId: scenario.id,
        name: scenario.name,
        workflowId: workflowIdLabel,
        mode,
        autonomyMode: scenario.autonomy,
        status: 'skipped',
        skipReason: `Scenario supports modes [${scenario.supportedModes.join(', ')}]; skipped in --mode ${mode}.`,
        durationMs: 0,
        executedNodes: [],
        remediationCounts: {},
        firedPredicates: [],
        guardViolationCount: 0,
        assertions: [],
      });
      continue;
    }

    const scenarioStartedMs = Date.now();
    const fixture = createEvalFixtureWorkspace({
      hostWorkspaceRoot,
      evalRunId,
      scenario,
      mode,
    });

    try {
      // Load declarative .sdlc/ agents & workflows inside the fixture repo (merged with built-in presets)
      const fixtureEnv = loadFactoryConfig(fixture.fixtureDir);

      // If fixture contains a v1 backup config (Scenario 7), also verify v1 adapter loads it cleanly!
      if (
        scenario.fixture.files['.sdlc/staff.v1.backup.json'] !== undefined
      ) {
        const adaptedV1 = loadFactoryConfig(fixture.fixtureDir, {
          configPath: '.sdlc/staff.v1.backup.json',
        });
        if (adaptedV1.sourceVersion !== '1') {
          throw new Error(
            'Expected .sdlc/staff.v1.backup.json to be recognized as v1 StaffConfig'
          );
        }
      }

      const targetWorkflowDef: WorkflowDefinition | undefined =
        typeof scenario.workflow === 'string'
          ? fixtureEnv.workflows[scenario.workflow]
          : scenario.workflow;

      if (!targetWorkflowDef) {
        throw new Error(
          `Scenario "${scenario.id}" references unknown workflow "${String(
            scenario.workflow
          )}"`
        );
      }

      const compiledIr = compileWorkflowGraph(
        targetWorkflowDef,
        fixtureEnv.agents
      );

      let irHashParityMatched: boolean | undefined;
      if (scenario.assertions.expectIrHashParityWithBuilder === true) {
        const rebuiltIr = rebuildDefinitionViaBuilder(targetWorkflowDef).compile(
          {
            agents: fixtureEnv.agents,
            workspaceRoot: fixture.fixtureDir,
          }
        );
        irHashParityMatched = compiledIr.irHash === rebuiltIr.irHash;
      }

      const checkpointStore = new FileSystemCheckpointStore(fixture.fixtureDir);
      const memTelemetry = new InMemoryTelemetrySink();
      const auditTelemetry = new AuditJsonlTelemetrySink(checkpointStore);

      let drivers: DriverBundle;
      let scriptedDriver: ScriptedScenarioDriver | undefined;
      let scriptedGate: ScriptedGateTransport | undefined;

      if (mode === 'simulated') {
        if (!scenario.simulatedScript) {
          throw new Error(
            `Scenario "${scenario.id}" supports simulated mode but defines no simulatedScript.`
          );
        }
        scriptedDriver = new ScriptedScenarioDriver(
          fixture.fixtureDir,
          scenario.simulatedScript.steps
        );
        scriptedGate = new ScriptedGateTransport(
          scenario.simulatedScript.gateSteps
        );
        const simulatedSandbox = new LocalFixtureSandbox({
          allowSimulatedTrustedFixturesOnly: true,
        });

        const agentMap = new Map<string, AgentDriver>([
          [scriptedDriver.id, scriptedDriver],
        ]);
        const verifier = new VerifyCliVerifier();

        drivers = {
          agentDrivers: agentMap,
          defaultAgentDriverId: scriptedDriver.id,
          sandbox: simulatedSandbox,
          verifiers: new Map([[verifier.id, verifier]]),
          gateTransport: scriptedGate,
          checkpointStore,
          telemetrySinks: [auditTelemetry, memTelemetry],
        };
      } else {
        // Live mode: real AgentDriver(s) + real isolated SandboxProvider executing inside workingSubdir!
        drivers = {
          agentDrivers: liveBundle!.agentDrivers,
          defaultAgentDriverId: liveBundle!.defaultAgentDriverId,
          sandbox: liveBundle!.sandbox,
          verifiers: liveBundle!.verifiers,
          gateTransport: new AutoPolicyGate({ humanNodeAction: 'approve' }),
          checkpointStore,
          telemetrySinks: [auditTelemetry, memTelemetry],
        };
      }

      const engine = new WorkflowEngine({
        workspaceRoot:
          mode === 'live' ? hostWorkspaceRoot : fixture.fixtureDir,
        ...(mode === 'live' && fixture.workingSubdir !== undefined
          ? { workingSubdir: fixture.workingSubdir }
          : {}),
        authMode: hostEnv.config.auth.mode,
        strictReadOnlyGuard: true,
        drivers,
        logger: options.logger ?? SILENT_EVAL_LOGGER,
      });

      let checkpoint = await engine.startRun({
        goal: scenario.goal,
        contextFiles: scenario.contextFiles,
        workflow: compiledIr,
        autonomyMode: scenario.autonomy,
      });

      // If scripted gate parked a durable interrupt (`{ action: 'pending', resumeAction }`), exercise `resumeRun`!
      while (
        checkpoint.status === 'awaiting_approval' &&
        scriptedGate &&
        scriptedGate.pendingResumes.length > 0
      ) {
        const nextResume = scriptedGate.pendingResumes.shift()!;
        checkpoint = await engine.resumeRun(checkpoint.runId, {
          decision:
            nextResume.resumeAction === 'approve'
              ? {
                  action: 'approve',
                  rationale:
                    nextResume.rationale ??
                    'Resumed durable interrupt in evaluation harness.',
                }
              : {
                  action: 'abort',
                  rationale: nextResume.rationale ?? 'Aborted on resume.',
                },
        });
      }

      const verLoaded = checkpointStore.loadVerificationArtifacts(
        checkpoint.runId
      );

      const assertionResults = evaluateScenarioAssertions({
        assertions: scenario.assertions,
        checkpoint,
        fixtureDir: fixture.fixtureDir,
        verificationPayload: verLoaded.payload,
        telemetryEvents: memTelemetry.events,
        invocationWindows: scriptedDriver?.windows ?? [],
        irHashParityMatched,
      });

      const allPassed = assertionResults.every((a) => a.passed);
      const executedNodes = Object.values(checkpoint.nodes)
        .filter((n) => n.attempt > 0)
        .map((n) => n.nodeId);

      const remediationCounts: Record<string, number> = {};
      for (const [nid, ncp] of Object.entries(checkpoint.nodes)) {
        if (ncp.remediationCount > 0) {
          remediationCounts[nid] = ncp.remediationCount;
        }
      }

      const firedPredicates = Array.from(
        new Set([
          ...Object.values(checkpoint.nodes).flatMap((n) => n.firedPredicates),
          ...memTelemetry.events.flatMap((e) => e.firedPredicates ?? []),
        ])
      );

      const guardViolationCount = memTelemetry.byType('guard.violated').length;

      let scenTokens = 0;
      let scenHasTokens = false;
      let scenCost = 0;
      let scenHasCost = false;
      for (const evt of memTelemetry.events) {
        if (evt.tokenUsage?.totalTokens !== undefined) {
          scenTokens += evt.tokenUsage.totalTokens;
          scenHasTokens = true;
        }
        if (evt.estimatedCostUsd !== undefined) {
          scenCost += evt.estimatedCostUsd;
          scenHasCost = true;
        }
      }
      if (scenHasTokens) {
        suiteTotalTokens += scenTokens;
        suiteHasTokens = true;
      }
      if (scenHasCost) {
        suiteTotalCost += scenCost;
        suiteHasCost = true;
      }

      scenarioResults.push({
        scenarioId: scenario.id,
        name: scenario.name,
        workflowId: compiledIr.id,
        mode,
        autonomyMode: scenario.autonomy,
        status: allPassed ? 'passed' : 'failed',
        runId: checkpoint.runId,
        durationMs: Date.now() - scenarioStartedMs,
        executedNodes,
        remediationCounts,
        ...(verLoaded.payload
          ? {
              overallRisk: verLoaded.payload.overallRisk,
              ciTestStatus: verLoaded.payload.ciTestStatus,
            }
          : {}),
        firedPredicates,
        guardViolationCount,
        ...(scenHasTokens ? { totalTokens: scenTokens } : {}),
        ...(scenHasCost ? { estimatedCostUsd: scenCost } : {}),
        assertions: assertionResults,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      scenarioResults.push({
        scenarioId: scenario.id,
        name: scenario.name,
        workflowId: workflowIdLabel,
        mode,
        autonomyMode: scenario.autonomy,
        status: 'failed',
        durationMs: Date.now() - scenarioStartedMs,
        executedNodes: [],
        remediationCounts: {},
        firedPredicates: [],
        guardViolationCount: 0,
        assertions: [],
        error: msg,
      });
    } finally {
      if (options.keepFixtures !== true) {
        fixture.cleanup();
      }
    }
  }

  const passedCount = scenarioResults.filter((s) => s.status === 'passed').length;
  const failedCount = scenarioResults.filter((s) => s.status === 'failed').length;
  const skippedCount = scenarioResults.filter((s) => s.status === 'skipped').length;
  const activeTotal = passedCount + failedCount;

  const report = EvaluationReportSchema.parse({
    schemaVersion: '2',
    evalRunId,
    generatedAt: new Date().toISOString(),
    mode,
    sandboxProvider: sandboxLabel,
    summary: {
      total: scenarioResults.length,
      passed: passedCount,
      failed: failedCount,
      skipped: skippedCount,
      passRate: activeTotal === 0 ? 1 : passedCount / activeTotal,
      totalDurationMs: Date.now() - suiteStartedMs,
      ...(suiteHasTokens ? { totalTokens: suiteTotalTokens } : {}),
      ...(suiteHasCost ? { totalEstimatedCostUsd: suiteTotalCost } : {}),
    },
    scenarios: scenarioResults,
  });

  const { reportJsonPath, reportMarkdownPath } = writeEvaluationReportArtifacts({
    workspaceRoot: hostWorkspaceRoot,
    report,
    outPath: options.outPath,
  });

  const scorecardText = formatEvaluationScorecard(report, {
    verbose: options.verbose,
    reportJsonPath,
    reportMarkdownPath,
  });

  return {
    report,
    reportJsonPath,
    reportMarkdownPath,
    scorecardText,
  };
}
