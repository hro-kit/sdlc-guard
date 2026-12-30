#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AutonomyModeSchema,
  EvalModeSchema,
  type AutonomyMode,
  type EvalMode,
  type OutputContract,
} from '@hro-kit/schemas';
import { RunStore } from './bus/run-store.js';
import {
  applyTimeoutOverrides,
  formatTimeoutLabel,
  loadStaffConfig,
} from './config.js';
import {
  FileSystemCheckpointStore,
  getHarnessDescriptor,
  InteractiveTerminalGateTransport,
  resolveSbxAgent,
  type GateTransportDecision,
} from './drivers/index.js';
import {
  discoverEvaluationScenarios,
  runEvaluationSuite,
} from './eval/index.js';
import { StaffOrchestrator } from './orchestrator/engine.js';
import { InteractiveTerminalGate } from './orchestrator/gate.js';
import { createAgentRuntime } from './runtime/index.js';
import {
  resolveDockerAuthVolumeName,
  SBX_WINDOWS_INSTALL_INSTRUCTIONS,
} from './sandbox/index.js';
import { createSoftwareFactory, type WorkflowSliceOptions } from './sdk.js';

export interface StaffCliIo {
  writeStdout: (text: string) => void;
  writeStderr: (text: string) => void;
  cwd: string;
  isTTY: boolean;
}

function defaultStaffCliIo(): StaffCliIo {
  return {
    writeStdout: (t) => {
      process.stdout.write(t);
    },
    writeStderr: (t) => {
      process.stderr.write(t);
    },
    cwd: process.cwd(),
    isTTY: Boolean(process.stdin.isTTY),
  };
}

export const STAFF_CLI_HELP = `
SDLC Guard — Software Factory & Staff Orchestrator (sdlc-staff v2)

Usage:
  sdlc-staff <command> [options]

Commands:
  doctor                          Verify sbx/Docker sandbox, drivers, agents, and workflow health
  agents                          List built-in and custom (.sdlc/agents/*.yaml|json) agent manifests
  workflows [workflow-id]         List compiled workflow graphs or inspect a workflow's DAG & gates
  eval [options]                  Run multi-scenario Workflow Evaluation Harness (simulated or live)
  auth                            Sign in ONCE via OAuth / CLI login (Antigravity or Claude Code) inside the isolated sandbox
  models                          List models available through your authenticated sandbox driver
  start --goal "<text>"           Start a composable workflow run (default: pm-arch-exec or config)
  resume <run-id>                 Resume a paused, awaiting_approval, or failed run from checkpoint
  status [run-id]                 List runs or inspect node/slice checkpoints, risk, messages & telemetry
  destroy-sandbox [options]       Safely remove the workspace-scoped sandbox (requires --force)

Sandbox Teardown Options (sdlc-staff destroy-sandbox):
  --force                         Required explicit confirmation before destructive teardown
  --include-auth                  Also remove shared Docker auth volume (requires --force)

Orchestration Options:
  --workflow <id>                 Select workflow graph (e.g. pm-arch-exec, arch-exec, arch-only, quick-fix, feature-factory, legacy-4-stage)
  --start-from <node-id>          Start from a specific node and run all downstream nodes (mutually exclusive with --only)
  --only <node-id>                Run only a single node standalone (mutually exclusive with --start-from)
  --autonomy <mode>               Autonomy level: supervised | risk-gated | autonomous
  --context <file>                Context file to inject (repeatable)
  --workspace <path>              Workspace directory (defaults to current working directory)
  --config <path>                 Config path relative to workspace (.sdlc/config.yaml or .sdlc/staff.config.json)
  --timeout <seconds|unlimited>   Override timeout for all agents (env: SDLC_STAFF_TIMEOUT_SECONDS)
  --executor-timeout <sec|unlim>  Override timeout for coding executor agents (env: SDLC_EXECUTOR_TIMEOUT_SECONDS)
  --approve [note]                Approve active gate interrupt non-interactively during resume
  --abort [note]                  Abort active gate interrupt non-interactively during resume

Evaluation Harness Options (sdlc-staff eval):
  --mode <simulated|live>         Evaluation mode: simulated (offline <5s, default) or live (real sbx/Docker + LLM)
  --scenario <id>                 Run specific scenario ID (repeatable)
  --scenarios-dir <path>          Custom scenario directory (default: .sdlc/evals)
  --list                          List available built-in and custom evaluation scenarios
  --out <path>                    Write EvaluationReport JSON/Markdown to custom path
  --keep-fixtures                 Retain ephemeral evaluation fixture directories for inspection
  --verbose                       Print per-assertion evaluation details
`;

function parseCliArgs(argv: readonly string[]): {
  command: string;
  rest: string[];
  flags: Record<string, string[]>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '-h' || token === '--help') {
      flags.help = ['true'];
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        flags[key] = [...(flags[key] ?? []), val];
        continue;
      }
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = [...(flags[key] ?? []), next];
        i += 1;
      } else {
        flags[key] = [...(flags[key] ?? []), 'true'];
      }
    } else {
      positionals.push(token);
    }
  }
  return {
    command: positionals[0] ?? 'help',
    rest: positionals.slice(1),
    flags,
  };
}

function parseSingleNodeIdFlag(
  values: string[] | undefined,
  flagName: string
): string | undefined {
  if (values === undefined) {
    return undefined;
  }
  if (values.length > 1) {
    throw new Error(`Flag ${flagName} may only be specified once.`);
  }
  const value = values[0]?.trim();
  if (!value || value === 'true') {
    throw new Error(
      `Missing node ID for ${flagName}. Example: ${flagName} architect`
    );
  }
  return value;
}

function parseSliceOptionsFromFlags(
  flags: Record<string, string[]>
): WorkflowSliceOptions | undefined {
  const startFrom = parseSingleNodeIdFlag(flags['start-from'], '--start-from');
  const only = parseSingleNodeIdFlag(flags.only, '--only');
  if (startFrom === undefined && only === undefined) {
    return undefined;
  }
  return {
    ...(startFrom !== undefined ? { startFrom } : {}),
    ...(only !== undefined ? { only } : {}),
  };
}

function formatOutputContractShort(contract: OutputContract): string {
  if (contract.kind === 'builtin') {
    return `builtin:${contract.schema}`;
  }
  if (contract.kind === 'json-schema') {
    return contract.schemaFile
      ? `json-schema:${contract.schemaFile}`
      : `json-schema:${contract.title ?? 'inline'}`;
  }
  return contract.sections && contract.sections.length > 0
    ? `markdown[${contract.sections.join(',')}]`
    : 'markdown';
}

export async function runStaffCli(
  argv: readonly string[],
  io: StaffCliIo = defaultStaffCliIo()
): Promise<number> {
  const { command, rest, flags } = parseCliArgs(argv);

  if (command === 'help' || flags.help !== undefined) {
    io.writeStdout(`${STAFF_CLI_HELP}\n`);
    return 0;
  }

  const workspaceRoot = path.resolve(io.cwd, flags.workspace?.[0] ?? '.');

  let autonomyOverride: AutonomyMode | undefined;
  if (flags.autonomy?.[0] !== undefined) {
    const parsedAutonomy = AutonomyModeSchema.safeParse(flags.autonomy[0]);
    if (!parsedAutonomy.success) {
      throw new Error(
        `Invalid --autonomy "${flags.autonomy[0]}". Expected "supervised", "risk-gated", or "autonomous".`
      );
    }
    autonomyOverride = parsedAutonomy.data;
  }

  // Thin delegation to Evaluation Harness (`sdlc-staff eval`)
  if (command === 'eval') {
    const scenariosDir = flags['scenarios-dir']?.[0];
    if (flags.list !== undefined) {
      const discovered = discoverEvaluationScenarios(workspaceRoot, {
        scenariosDir,
      });
      io.writeStdout(
        `\nAvailable Evaluation Scenarios (${discovered.length}):\n`
      );
      for (const s of discovered) {
        const wfId =
          typeof s.workflow === 'string' ? s.workflow : s.workflow.id;
        io.writeStdout(
          `  - ${s.id.padEnd(34)} modes=[${s.supportedModes.join(',')}] workflow=${wfId} autonomy=${s.autonomy}\n` +
            `      ${s.description}\n`
        );
      }
      return 0;
    }

    let mode: EvalMode = 'simulated';
    if (flags.mode?.[0] !== undefined) {
      const parsedMode = EvalModeSchema.safeParse(flags.mode[0]);
      if (!parsedMode.success) {
        throw new Error(
          `Invalid --mode "${flags.mode[0]}". Expected "simulated" or "live".`
        );
      }
      mode = parsedMode.data;
    }

    const evalRes = await runEvaluationSuite({
      workspaceRoot,
      mode,
      scenarioIds: flags.scenario,
      scenariosDir,
      outPath: flags.out?.[0],
      keepFixtures: flags['keep-fixtures'] !== undefined,
      verbose: flags.verbose !== undefined,
    });

    io.writeStdout(evalRes.scorecardText);
    return evalRes.report.summary.failed === 0 ? 0 : 1;
  }

  const cliLogger = {
    info: (msg: string) => io.writeStdout(`${msg}\n`),
    warn: (msg: string) => io.writeStderr(`[WARN] ${msg}\n`),
    error: (msg: string) => io.writeStderr(`[ERROR] ${msg}\n`),
  };

  const factory = createSoftwareFactory({
    workspaceRoot,
    configPath: flags.config?.[0],
    timeoutSeconds: flags.timeout?.[0],
    executorTimeoutSeconds: flags['executor-timeout']?.[0],
    autonomyMode: autonomyOverride,
    interactive: io.isTTY && autonomyOverride !== 'autonomous',
    ...(io.isTTY && autonomyOverride === 'autonomous'
      ? {
          // In interactive CLI with --autonomy autonomous, non-human nodes auto-advance via policy
          // while explicit human checkpoint nodes prompt on the terminal!
          drivers: { gateTransport: new InteractiveTerminalGateTransport() },
        }
      : {}),
    logger: cliLogger,
  });

  if (command === 'agents') {
    const agents = factory
      .listAgents()
      .sort((a, b) => a.id.localeCompare(b.id));
    io.writeStdout(`\nConfigured Agents (${agents.length}):\n`);
    for (const a of agents) {
      const writeDesc = a.canMutateWorkspace
        ? a.allowedWriteGlobs && a.allowedWriteGlobs.length > 0
          ? `write:[${a.allowedWriteGlobs.join(',')}]`
          : 'write:workspace'
        : 'read-only';
      io.writeStdout(
        `  - ${a.id.padEnd(20)} (${a.displayName}) driver=${a.driver} model=${(
          a.model || 'default'
        ).padEnd(22)} effort=${a.reasoningEffort.padEnd(6)} mode=${a.executionMode.padEnd(
          12
        )} ${writeDesc.padEnd(22)} output=${formatOutputContractShort(
          a.output
        )} timeout=${formatTimeoutLabel(a.timeoutSeconds)}\n`
      );
    }
    return 0;
  }

  if (command === 'workflows') {
    const targetWfId = rest[0];
    const sliceOptions = parseSliceOptionsFromFlags(flags);
    if (targetWfId) {
      const ir = factory.compileWorkflow(targetWfId, sliceOptions);
      io.writeStdout(`\nWorkflow:    ${ir.id} (${ir.name})\n`);
      io.writeStdout(`Description: ${ir.description || '-'}\n`);
      io.writeStdout(`IR Hash:     ${ir.irHash}\n`);
      io.writeStdout(
        `Defaults:    autonomy=${ir.defaultAutonomy}, defaultGate=${ir.defaultGate.mode}, maxConcurrency=${ir.maxConcurrency}, requireStartApproval=${ir.requireStartApproval}\n`
      );
      io.writeStdout(`\nTopological Node Order (${ir.nodeOrder.length}):\n`);
      for (const nid of ir.nodeOrder) {
        const n = ir.nodes[nid]!;
        const deps =
          n.dependsOn.length > 0 ? `dependsOn=[${n.dependsOn.join(', ')}]` : 'entry';
        const gateMode = (n.gate ?? ir.defaultGate).mode;
        let detail = '';
        if (n.kind === 'agent') {
          detail = `agent=${n.agentId}${
            n.fanOut
              ? ` fanOut=${n.fanOut.sourceNodeId}.${n.fanOut.field}${
                  n.fanOut.isolation ? `(${n.fanOut.isolation})` : ''
                }`
              : ''
          }`;
        } else if (n.kind === 'verify') {
          detail = `verifier=${n.verifier}${
            n.remediation
              ? ` remediation->${n.remediation.targetNodeId}(maxRetries=${n.remediation.maxRetries})`
              : ''
          }`;
        } else if (n.kind === 'command') {
          detail = `commands=[${n.commands.join(' ; ')}]`;
        } else {
          detail = `prompt="${n.prompt}"`;
        }
        io.writeStdout(
          `  - ${nid.padEnd(18)} [${n.kind.padEnd(7)}] ${deps.padEnd(28)} gate=${gateMode.padEnd(6)} ${detail}\n`
        );
      }
      return 0;
    }

    if (sliceOptions !== undefined) {
      throw new Error(
        'Provide a workflow ID when using --start-from or --only with "workflows". Example: sdlc-staff workflows pm-arch-exec --start-from architect'
      );
    }

    const workflows = factory
      .listWorkflows()
      .sort((a, b) => a.id.localeCompare(b.id));
    io.writeStdout(
      `\nConfigured Workflows (${workflows.length}, default="${factory.environment.config.defaultWorkflow}"):\n`
    );
    for (const wf of workflows) {
      const ir = factory.compileWorkflow(wf.id);
      io.writeStdout(
        `  - ${ir.id.padEnd(18)} autonomy=${ir.defaultAutonomy.padEnd(11)} nodes=[${ir.nodeOrder.join(
          ' -> '
        )}] (hash=${ir.irHash.slice(0, 10)})\n`
      );
    }
    return 0;
  }

  if (command === 'doctor') {
    const health = await factory.drivers.sandbox.checkHealth(workspaceRoot);
    const cfg = factory.environment.config;
    const effectiveSandboxName =
      factory.drivers.sandbox.resolveSandboxName?.(workspaceRoot) ??
      cfg.sandbox.sandboxName;
    io.writeStdout(`\nSandbox Provider: ${health.provider}\n`);
    io.writeStdout(
      `Sandbox Name:     ${effectiveSandboxName} (strategy=${cfg.sandbox.sandboxNameStrategy})\n`
    );
    if (cfg.sandbox.provider === 'sbx') {
      io.writeStdout(
        `sbx Agent:        ${resolveSbxAgent(cfg.sandbox, cfg.auth.mode)}\n`
      );
    }
    if (cfg.sandbox.provider === 'docker') {
      io.writeStdout(
        `Docker Auth Vol:  ${resolveDockerAuthVolumeName(cfg.sandbox)}\n`
      );
    }
    const activeHarness = getHarnessDescriptor(cfg.auth.mode);
    io.writeStdout(
      `Auth Mode:        ${cfg.auth.mode}${activeHarness ? ` (${activeHarness.displayName})` : ''}\n`
    );
    io.writeStdout(
      `Drivers Loaded:   ${Array.from(factory.drivers.agentDrivers.keys()).join(', ')}\n`
    );
    io.writeStdout(
      `Config Source:    ${
        factory.environment.sourceVersion === '1'
          ? 'v1 staff.config.json (auto-adapted to v2)'
          : factory.environment.sourceVersion === '2'
            ? 'v2 FactoryConfig'
            : 'built-in defaults'
      }\n`
    );
    io.writeStdout(`Default Workflow: ${cfg.defaultWorkflow}\n`);
    io.writeStdout(`Default Autonomy: ${cfg.defaultAutonomy}\n`);
    io.writeStdout(`Status:           ${health.ok ? 'READY' : 'NOT READY'}\n`);
    if (health.version) io.writeStdout(`Version:          ${health.version}\n`);
    io.writeStdout(`Details:          ${health.message}\n`);

    io.writeStdout('\nConfigured Agents:\n');
    for (const a of factory.listAgents().sort((x, y) => x.id.localeCompare(y.id))) {
      io.writeStdout(
        `  - ${a.id.padEnd(18)} driver=${(
          a.driver === 'default' ? factory.drivers.defaultAgentDriverId : a.driver
        ).padEnd(18)} model=${(a.model || 'default').padEnd(22)} effort=${a.reasoningEffort.padEnd(
          6
        )} mode=${a.executionMode.padEnd(12)} write=${String(
          a.canMutateWorkspace
        ).padEnd(5)} timeout=${formatTimeoutLabel(a.timeoutSeconds)}\n`
      );
    }

    io.writeStdout('\nCompiled Workflows:\n');
    for (const wf of factory.listWorkflows().sort((x, y) => x.id.localeCompare(y.id))) {
      const ir = factory.compileWorkflow(wf.id);
      io.writeStdout(
        `  - ${ir.id.padEnd(18)} [${ir.defaultAutonomy}] ${ir.nodeOrder.join(' -> ')}\n`
      );
    }

    if (!health.ok && health.installInstructions) {
      io.writeStdout('\nSetup Instructions:\n');
      for (const line of health.installInstructions) {
        io.writeStdout(`  ${line}\n`);
      }
      return 1;
    }
    return 0;
  }

  if (command === 'auth') {
    const authCfg = factory.environment.config.auth;
    if (authCfg.mode === 'api-gateway') {
      io.writeStdout(
        [
          '\nAuth mode is "api-gateway" (single shared enterprise credential across all agents).',
          'Set your credential ONCE in the sbx host proxy:',
          `  sbx secret set ${authCfg.sbxSecretName}`,
          `Or export ${authCfg.apiKeyEnvVar} in your shell before running the staff.`,
        ].join('\n') + '\n'
      );
      return 0;
    }

    const health = await factory.drivers.sandbox.checkHealth(workspaceRoot);
    if (!health.ok) {
      io.writeStderr(`${health.message}\n\n`);
      for (const line of health.installInstructions ??
        SBX_WINDOWS_INSTALL_INSTRUCTIONS) {
        io.writeStderr(`${line}\n`);
      }
      return 1;
    }

    const effectiveSandboxName =
      factory.drivers.sandbox.resolveSandboxName?.(workspaceRoot) ??
      factory.environment.config.sandbox.sandboxName;
    if (authCfg.mode !== 'antigravity-oauth') {
      const sandboxCfg = factory.environment.config.sandbox;
      const harness = getHarnessDescriptor(authCfg.mode);
      const label = harness?.displayName ?? authCfg.mode;
      const sbxAgent = resolveSbxAgent(sandboxCfg, authCfg.mode);
      if (sandboxCfg.provider === 'docker') {
        const authVolumeName = resolveDockerAuthVolumeName(sandboxCfg);
        io.writeStdout(
          [
            `\nLaunching hardened Docker container (${sandboxCfg.dockerImage}) for ONE-TIME ${label} login.`,
            `Persisted auth volume: "${authVolumeName}" -> /home/agent (shared across ephemeral runs).`,
            ...(harness?.authInstructions ?? [
              'Complete interactive authentication inside the container and exit when done.',
            ]),
            '',
          ].join('\n')
        );
      } else {
        io.writeStdout(
          [
            `\nLaunching isolated sbx ${sbxAgent} sandbox "${effectiveSandboxName}" for ONE-TIME ${label} login.`,
            ...(harness?.authInstructions ?? [
              'Complete interactive authentication inside the sandbox and exit when done.',
            ]),
            '',
          ].join('\n')
        );
      }
      return factory.drivers.sandbox.runInteractiveAuth(workspaceRoot);
    }

    io.writeStdout(
      [
        `\nLaunching isolated sbx sandbox "${effectiveSandboxName}" for ONE-TIME Google OAuth login.`,
        '1. If sbx prompts for an optional "google" API key, choose SKIP to use your Gemini Pro OAuth subscription.',
        '2. Complete the Google sign-in URL in your browser and paste the callback URL back here.',
        '3. Once Antigravity is authenticated, exit (/exit). All built-in and custom agents will share this single session!\n',
      ].join('\n')
    );
    return factory.drivers.sandbox.runInteractiveAuth(workspaceRoot);
  }

  if (command === 'models') {
    const defaultDriver = factory.drivers.agentDrivers.get(
      factory.drivers.defaultAgentDriverId
    );
    if (!defaultDriver?.listAvailableModels) {
      throw new Error(
        `Default AgentDriver "${factory.drivers.defaultAgentDriverId}" does not support model listing.`
      );
    }
    const out = await defaultDriver.listAvailableModels(workspaceRoot);
    io.writeStdout(`${out}\n`);
    return 0;
  }

  if (command === 'destroy-sandbox') {
    const force = flags.force !== undefined;
    const includeAuth = flags['include-auth'] !== undefined;
    const sandboxCfg = factory.environment.config.sandbox;
    const effectiveSandboxName =
      factory.drivers.sandbox.resolveSandboxName?.(workspaceRoot) ??
      sandboxCfg.sandboxName;
    const authVolumeName = resolveDockerAuthVolumeName(sandboxCfg);

    if (!force) {
      const authNote =
        sandboxCfg.provider === 'docker'
          ? includeAuth
            ? `Shared Docker auth volume "${authVolumeName}" WILL ALSO be removed (affects all worktrees sharing this volume).`
            : `Shared Docker auth volume "${authVolumeName}" will be PRESERVED (pass --include-auth --force to also remove it).`
          : sandboxCfg.sandboxNameStrategy === 'per-workspace'
            ? `Only workspace-scoped sbx microVM "${effectiveSandboxName}" will be removed (other worktrees' sandboxes and global sbx secrets are preserved).`
            : `Static sbx sandbox "${effectiveSandboxName}" may be shared across multiple worktrees/sessions!`;

      io.writeStderr(
        [
          `Refusing destructive sandbox teardown without explicit --force confirmation.`,
          `  Provider:       ${sandboxCfg.provider}`,
          `  Strategy:       ${sandboxCfg.sandboxNameStrategy}`,
          `  Workspace:      ${workspaceRoot}`,
          `  Target Sandbox: ${effectiveSandboxName}`,
          `  Auth Impact:    ${authNote}`,
          `To proceed:`,
          includeAuth
            ? `  sdlc-staff destroy-sandbox --include-auth --force`
            : `  sdlc-staff destroy-sandbox --force`,
        ].join('\n') + '\n'
      );
      return 1;
    }

    const res = await factory.drivers.sandbox.destroy({
      workspaceRoot,
      includeAuth,
      force: true,
    });
    io.writeStdout(
      `${res?.message ?? `Removed sandbox "${effectiveSandboxName}".`}\n`
    );
    return 0;
  }

  if (command === 'status') {
    const cpStore = new FileSystemCheckpointStore(workspaceRoot);
    const runId = rest[0];
    if (!runId) {
      const runs = cpStore.listRuns();
      if (runs.length === 0) {
        io.writeStdout(
          'No staff runs yet. Start one with: pnpm staff start --goal "..."\n'
        );
        return 0;
      }
      for (const r of runs) {
        io.writeStdout(
          `${r.runId}  [${r.status.toUpperCase()}]  (${r.workflowId})  ${r.goal}\n`
        );
      }
      return 0;
    }

    const anyState = cpStore.loadAnyRunState(runId);
    const messages = cpStore.listMessages(runId);
    const auditRecords = cpStore.listAuditRecords(runId);

    if ('nodes' in anyState) {
      io.writeStdout(
        `\nRun:      ${anyState.runId}\nWorkflow: ${anyState.workflowId} (irHash=${anyState.workflowIrHash.slice(
          0,
          12
        )})\nAutonomy: ${anyState.autonomyMode}\nStatus:   ${anyState.status}\nGoal:     ${anyState.goal}\n`
      );
      if (anyState.activeInterrupt) {
        const intr = anyState.activeInterrupt;
        io.writeStdout(
          `\nActive HITL Interrupt (${intr.interruptId} on "${intr.nodeId}"):\n` +
            `  Reason:     ${intr.reason}\n` +
            `  Predicates: ${intr.firedPredicates.join(', ') || 'none'}\n` +
            `  Bounce To:  ${intr.availableBounceTargets.join(', ') || 'none'}\n`
        );
      }
      io.writeStdout('\nGraph Nodes:\n');
      for (const n of Object.values(anyState.nodes)) {
        const extra = [
          n.overallRisk ? `risk=${n.overallRisk}` : '',
          n.ciTestStatus ? `tests=${n.ciTestStatus}` : '',
          n.remediationCount > 0 ? `retries=${n.remediationCount}` : '',
          n.firedPredicates.length > 0
            ? `predicates=[${n.firedPredicates.join(',')}]`
            : '',
        ]
          .filter(Boolean)
          .join(' ');
        io.writeStdout(
          `  - ${n.nodeId.padEnd(18)} [${n.kind.padEnd(7)}] status=${n.status.padEnd(
            18
          )} attempts=${n.attempt} model=${n.modelUsed ?? '-'} ${extra}\n`
        );
        if (n.slices) {
          for (const s of Object.values(n.slices)) {
            io.writeStdout(
              `      * slice:${s.sliceId.padEnd(16)} status=${s.status.padEnd(
                14
              )} attempts=${s.attempt} globs=[${s.allowedWriteGlobs.join(',')}]\n`
            );
          }
        }
      }

      const ver = cpStore.loadVerificationArtifacts(runId);
      if (ver.payload) {
        const vp = ver.payload;
        io.writeStdout(
          `\nDeterministic Verification Summary:\n` +
            `  Overall Risk: ${vp.overallRisk.toUpperCase()} | Tests: ${vp.ciTestStatus.toUpperCase()} | Blast Radius: ${vp.blastRadius.filesChanged} files (+${vp.blastRadius.additions}/-${vp.blastRadius.deletions})\n`
        );
        for (const rf of vp.riskFlags) {
          io.writeStdout(
            `  - [${rf.severity}] ${rf.category} (${rf.filePath}): ${rf.summary}\n`
          );
        }
      }
    } else {
      // Historical v1 RunState display
      io.writeStdout(
        `\nRun:    ${anyState.runId} (v1)\nStatus: ${anyState.status}\nGoal:   ${anyState.goal}\n`
      );
      io.writeStdout('\nStages:\n');
      for (const s of anyState.stages) {
        io.writeStdout(
          `  - ${s.role.padEnd(16)} status=${s.status.padEnd(18)} attempts=${s.attempt} model=${
            s.modelUsed ?? '-'
          }\n`
        );
      }
    }

    io.writeStdout(`\nInter-Agent Messages (${messages.length}):\n`);
    for (const m of messages) {
      io.writeStdout(`  - [${m.type}] ${m.from} -> ${m.to}: ${m.subject}\n`);
    }

    io.writeStdout(`\nLifecycle & Audit Events (${auditRecords.length}):\n`);
    for (const rec of auditRecords) {
      if ('type' in rec) {
        const details = [
          rec.nodeId ? `node=${rec.nodeId}` : '',
          rec.sliceId ? `slice=${rec.sliceId}` : '',
          rec.overallRisk ? `risk=${rec.overallRisk}` : '',
          rec.gateOutcome ? `gate=${rec.gateOutcome}` : '',
          rec.tokenUsage?.totalTokens !== undefined
            ? `tokens=${rec.tokenUsage.totalTokens}`
            : '',
        ]
          .filter(Boolean)
          .join(' ');
        io.writeStdout(
          `  - [${rec.timestamp}] ${rec.type.padEnd(22)} ${details}\n`
        );
      } else {
        io.writeStdout(
          `  - [${rec.timestamp}] ${rec.actorRole} ${rec.action} (${
            rec.stage ?? '-'
          })\n`
        );
      }
    }
    return 0;
  }

  if (command === 'start') {
    const goal = flags.goal?.[0];
    if (!goal || goal === 'true') {
      throw new Error(
        'Missing --goal "<description>". Example: sdlc-staff start --workflow pm-arch-exec --goal "Add rate limiting to API gateway"'
      );
    }

    const sliceOptions = parseSliceOptionsFromFlags(flags);

    // Fail-fast compile check BEFORE checking/launching sandbox
    const compiled = factory.compileWorkflow(flags.workflow?.[0], sliceOptions);

    const health = await factory.drivers.sandbox.checkHealth(workspaceRoot);
    if (!health.ok) {
      io.writeStderr(
        `Cannot run staff outside isolated sandbox: ${health.message}\n`
      );
      for (const line of health.installInstructions ?? []) {
        io.writeStderr(`  ${line}\n`);
      }
      return 1;
    }

    const finalState = await factory.runWorkflow({
      goal,
      workflow: compiled,
      contextFiles: flags.context ?? [],
      autonomyMode: autonomyOverride,
    });

    if (finalState.status === 'failed' || finalState.status === 'aborted') {
      io.writeStderr(
        `Workflow run ${finalState.runId} ended with status "${finalState.status}".\n`
      );
      return 1;
    }
    return 0;
  }

  if (command === 'resume') {
    const runId = rest[0];
    if (!runId) {
      throw new Error('Usage: sdlc-staff resume <run-id>');
    }

    const cpStore = new FileSystemCheckpointStore(workspaceRoot);
    const existing = cpStore.loadAnyRunState(runId);

    // Seamless resume support for historical v1 RunState directories
    if (!('schemaVersion' in existing && existing.schemaVersion === '2')) {
      const v1Cfg = applyTimeoutOverrides(
        loadStaffConfig(workspaceRoot, flags.config?.[0]),
        {
          timeoutSeconds: flags.timeout?.[0],
          executorTimeoutSeconds: flags['executor-timeout']?.[0],
        }
      );
      const health = await factory.drivers.sandbox.checkHealth(workspaceRoot);
      if (!health.ok) {
        io.writeStderr(
          `Cannot resume run outside isolated sandbox: ${health.message}\n`
        );
        return 1;
      }
      const v1Runtime = createAgentRuntime(v1Cfg, factory.drivers.sandbox);
      const legacyOrch = new StaffOrchestrator(
        workspaceRoot,
        v1Cfg,
        factory.drivers.sandbox,
        v1Runtime,
        new InteractiveTerminalGate()
      );
      const v1Final = await legacyOrch.resumeRun(runId);
      return v1Final.status === 'failed' || v1Final.status === 'aborted'
        ? 1
        : 0;
    }

    let externalDecision: GateTransportDecision | undefined;
    if (flags.approve !== undefined) {
      const note =
        flags.approve[0] && flags.approve[0] !== 'true'
          ? flags.approve[0]
          : 'Approved via CLI resume --approve.';
      externalDecision = { action: 'approve', rationale: note };
    } else if (flags.abort !== undefined) {
      const note =
        flags.abort[0] && flags.abort[0] !== 'true'
          ? flags.abort[0]
          : 'Aborted via CLI resume --abort.';
      externalDecision = { action: 'abort', rationale: note };
    }

    if (externalDecision?.action !== 'abort') {
      const health = await factory.drivers.sandbox.checkHealth(workspaceRoot);
      if (!health.ok) {
        io.writeStderr(
          `Cannot resume run outside isolated sandbox: ${health.message}\n`
        );
        return 1;
      }
    }

    const resumed = await factory.resumeRun(runId, {
      ...(externalDecision !== undefined ? { decision: externalDecision } : {}),
      ...(autonomyOverride !== undefined
        ? { autonomyMode: autonomyOverride }
        : {}),
    });

    if (resumed.status === 'failed' || resumed.status === 'aborted') {
      io.writeStderr(
        `Workflow run ${resumed.runId} ended with status "${resumed.status}".\n`
      );
      return 1;
    }
    return 0;
  }

  // Keep RunStore referenced so v1 side-effects/imports remain available
  void RunStore;
  throw new Error(`Unknown command "${command}". Run "sdlc-staff --help".`);
}

function isExecutedDirectly(): boolean {
  const entryArg = process.argv[1];
  if (entryArg === undefined) return false;
  const thisFile = fileURLToPath(import.meta.url);
  try {
    return realpathSync(thisFile) === realpathSync(entryArg);
  } catch {
    return path.resolve(thisFile) === path.resolve(entryArg);
  }
}

if (isExecutedDirectly()) {
  runStaffCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `Error: ${err instanceof Error ? err.message : String(err)}\n`
      );
      process.exit(1);
    });
}
