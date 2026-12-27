import type {
  EvalMode,
  EvaluationReport,
  EvaluationScenario,
  ScenarioAssertionResult,
  ScenarioAssertions,
  ScenarioEvalResult,
  SimulatedGateStep,
  SimulatedNodeStep,
} from '@hro-kit/schemas';
import type { AgentDriver, SandboxProvider } from '../drivers/interfaces.js';
import type { OrchestratorLogger } from '../orchestrator/engine.js';

export type {
  EvalMode,
  EvaluationReport,
  EvaluationScenario,
  ScenarioAssertionResult,
  ScenarioAssertions,
  ScenarioEvalResult,
  SimulatedGateStep,
  SimulatedNodeStep,
};

export interface RecordedInvocationWindow {
  nodeId: string;
  sliceId?: string;
  attempt: number;
  startedAtMs: number;
  endedAtMs: number;
}

export interface RunEvaluationSuiteOptions {
  workspaceRoot?: string;
  mode?: EvalMode;
  scenarioIds?: string[];
  scenariosDir?: string;
  customScenarios?: EvaluationScenario[];
  keepFixtures?: boolean;
  verbose?: boolean;
  outPath?: string;
  sandbox?: SandboxProvider;
  agentDrivers?: AgentDriver[];
  logger?: OrchestratorLogger;
}

export interface RunEvaluationSuiteResult {
  report: EvaluationReport;
  reportJsonPath: string;
  reportMarkdownPath: string;
  scorecardText: string;
}
