/**
 * Layer 2 Open SDLC Software Factory SDK Surface (`@hro-kit/staff-orchestrator/sdk`).
 *
 * Dual authoring (YAML/JSON + fluent TypeScript `WorkflowBuilder`), `WorkflowGraphIR`
 * compiler, deterministic policy-as-code HITL evaluator, stateful `WorkflowEngine`,
 * and `createSoftwareFactory` dependency-injection entrypoint.
 */
import type {
  AgentManifest,
  AutonomyMode,
  CheckpointState,
  WorkflowDefinition,
  WorkflowGraphIR,
} from '@hro-kit/schemas';
import { WorkflowBuilder } from './builder/workflow-builder.js';
import {
  loadFactoryConfig,
  type LoadedFactoryEnvironment,
} from './config/factory-config.js';
import {
  createDefaultDriverBundle,
  type AgentDriver,
  type DriverBundle,
  type GateTransportDecision,
  type TelemetrySink,
  type Verifier,
} from './drivers/index.js';
import {
  WorkflowEngine,
  type ResumeWorkflowRunOptions,
  type StartWorkflowRunParams,
} from './engine/workflow-engine.js';
import {
  compileWorkflowGraph,
  sliceWorkflowGraphIR,
  type WorkflowSliceOptions,
} from './ir/compiler.js';
import type { OrchestratorLogger } from './orchestrator/engine.js';

export * from './config/yaml-parser.js';
export * from './config/v1-adapter.js';
export * from './config/factory-config.js';
export * from './validation/json-schema-validator.js';
export * from './presets/agents.js';
export * from './presets/workflows.js';
export * from './ir/compiler.js';
export * from './builder/workflow-builder.js';
export * from './policy/gate-evaluator.js';
export * from './engine/prompt-builder.js';
export * from './engine/renderer.js';
export * from './engine/workflow-engine.js';

export interface CreateSoftwareFactoryOptions {
  workspaceRoot?: string;
  workingSubdir?: string;
  worktreeBaseDir?: string;
  configPath?: string;
  timeoutSeconds?: string;
  executorTimeoutSeconds?: string;
  autonomyMode?: AutonomyMode;
  interactive?: boolean;
  drivers?: Omit<
    Partial<DriverBundle>,
    'agentDrivers' | 'verifiers' | 'telemetrySinks'
  > & {
    agentDrivers?: AgentDriver[] | Map<string, AgentDriver>;
    verifiers?: Verifier[] | Map<string, Verifier>;
    telemetrySinks?: TelemetrySink[];
  };
  logger?: OrchestratorLogger;
}

export interface SoftwareFactory {
  readonly environment: LoadedFactoryEnvironment;
  readonly drivers: DriverBundle;
  readonly engine: WorkflowEngine;
  listAgents(): AgentManifest[];
  listWorkflows(): WorkflowDefinition[];
  compileWorkflow(
    workflowOrId?: string | WorkflowDefinition | WorkflowBuilder,
    sliceOptions?: WorkflowSliceOptions
  ): WorkflowGraphIR;
  runWorkflow(params: {
    goal: string;
    workflow?: string | WorkflowDefinition | WorkflowBuilder | WorkflowGraphIR;
    startFrom?: string;
    only?: string;
    contextFiles?: string[];
    autonomyMode?: AutonomyMode;
    runId?: string;
    baseRef?: string;
  }): Promise<CheckpointState>;
  resumeRun(
    runId: string,
    options?: ResumeWorkflowRunOptions
  ): Promise<CheckpointState>;
}

export function createSoftwareFactory(
  options: CreateSoftwareFactoryOptions = {}
): SoftwareFactory {
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const environment = loadFactoryConfig(workspaceRoot, {
    configPath: options.configPath,
    timeoutSeconds: options.timeoutSeconds,
    executorTimeoutSeconds: options.executorTimeoutSeconds,
  });

  const customAgentDriverList = Array.isArray(options.drivers?.agentDrivers)
    ? options.drivers.agentDrivers
    : options.drivers?.agentDrivers instanceof Map
      ? Array.from(options.drivers.agentDrivers.values())
      : undefined;

  const customVerifierList = Array.isArray(options.drivers?.verifiers)
    ? options.drivers.verifiers
    : options.drivers?.verifiers instanceof Map
      ? Array.from(options.drivers.verifiers.values())
      : undefined;

  const defaultBundle = createDefaultDriverBundle({
    workspaceRoot: environment.workspaceRoot,
    config: environment.config,
    autonomyMode: options.autonomyMode ?? environment.config.defaultAutonomy,
    interactive: options.interactive,
    sandbox: options.drivers?.sandbox,
    agentDrivers: customAgentDriverList,
    defaultAgentDriverId: options.drivers?.defaultAgentDriverId,
    verifiers: customVerifierList,
    gateTransport: options.drivers?.gateTransport,
    checkpointStore: options.drivers?.checkpointStore,
    telemetrySinks: options.drivers?.telemetrySinks,
  });

  const drivers: DriverBundle = defaultBundle;

  const engine = new WorkflowEngine({
    workspaceRoot: environment.workspaceRoot,
    ...(options.workingSubdir !== undefined
      ? { workingSubdir: options.workingSubdir }
      : {}),
    ...(options.worktreeBaseDir !== undefined
      ? { worktreeBaseDir: options.worktreeBaseDir }
      : {}),
    authMode: environment.config.auth.mode,
    strictReadOnlyGuard: environment.config.sandbox.strictReadOnlyGuard,
    instructionFiles: environment.config.context.instructionFiles,
    maxInstructionChars: environment.config.context.maxInstructionChars,
    drivers,
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });

  const compileTarget = (
    workflowOrId?: string | WorkflowDefinition | WorkflowBuilder,
    sliceOptions?: WorkflowSliceOptions
  ): WorkflowGraphIR => {
    if (workflowOrId instanceof WorkflowBuilder) {
      return workflowOrId.compile({
        agents: environment.agents,
        workspaceRoot: environment.workspaceRoot,
        ...(sliceOptions?.startFrom !== undefined
          ? { startFrom: sliceOptions.startFrom }
          : {}),
        ...(sliceOptions?.only !== undefined ? { only: sliceOptions.only } : {}),
      });
    }
    if (typeof workflowOrId === 'object' && workflowOrId !== null) {
      return compileWorkflowGraph(workflowOrId, environment.agents, sliceOptions);
    }
    const targetId = workflowOrId ?? environment.config.defaultWorkflow;
    const found = environment.workflows[targetId];
    if (!found) {
      throw new Error(
        `Unknown workflow "${targetId}". Available workflows: ${Object.keys(
          environment.workflows
        )
          .sort()
          .join(', ')}`
      );
    }
    return compileWorkflowGraph(found, environment.agents, sliceOptions);
  };

  return {
    environment,
    drivers,
    engine,
    listAgents: () => Object.values(environment.agents),
    listWorkflows: () => Object.values(environment.workflows),
    compileWorkflow: compileTarget,
    async runWorkflow(params): Promise<CheckpointState> {
      const sliceOptions: WorkflowSliceOptions | undefined =
        params.startFrom !== undefined || params.only !== undefined
          ? {
              ...(params.startFrom !== undefined
                ? { startFrom: params.startFrom }
                : {}),
              ...(params.only !== undefined ? { only: params.only } : {}),
            }
          : undefined;

      const ir =
        params.workflow &&
        typeof params.workflow === 'object' &&
        'schemaVersion' in params.workflow &&
        params.workflow.schemaVersion === '2'
          ? sliceWorkflowGraphIR(params.workflow as WorkflowGraphIR, sliceOptions)
          : compileTarget(
              params.workflow as
                | string
                | WorkflowDefinition
                | WorkflowBuilder
                | undefined,
              sliceOptions
            );

      const startParams: StartWorkflowRunParams = {
        goal: params.goal,
        workflow: ir,
        ...(params.contextFiles !== undefined
          ? { contextFiles: params.contextFiles }
          : {}),
        ...(params.autonomyMode !== undefined
          ? { autonomyMode: params.autonomyMode }
          : {}),
        ...(params.runId !== undefined ? { runId: params.runId } : {}),
        ...(params.baseRef !== undefined ? { baseRef: params.baseRef } : {}),
      };
      return engine.startRun(startParams);
    },
    async resumeRun(
      runId: string,
      resumeOpts?: { decision?: GateTransportDecision; autonomyMode?: AutonomyMode }
    ): Promise<CheckpointState> {
      return engine.resumeRun(runId, resumeOpts);
    },
  };
}
