import type { AutonomyMode, FactoryConfig } from '@hro-kit/schemas';
import { createSandboxProvider } from '../sandbox/index.js';
import {
  AgentRuntimeAdapter,
  AntigravityOAuthDriver,
  ApiGatewayDriver,
  ClaudeCodeDriver,
} from './agent-driver.js';
import { FileSystemCheckpointStore } from './checkpoint-store.js';
import {
  AutoPolicyGate,
  InteractiveTerminalGateTransport,
  LegacyHumanGateAdapter,
} from './gate-transport.js';
import {
  CodexCliDriver,
  CopilotCliDriver,
  CursorCliDriver,
  GeminiCliDriver,
  OpenCodeDriver,
} from './harnesses.js';
import type {
  AgentDriver,
  CheckpointStore,
  DriverBundle,
  GateTransport,
  SandboxProvider,
  TelemetrySink,
  Verifier,
} from './interfaces.js';
import {
  AuditJsonlTelemetrySink,
  InMemoryTelemetrySink,
  LifecycleEventBus,
} from './telemetry-sink.js';
import { SpecIntentBridgeAnalyzer, VerifyCliVerifier } from './verifier.js';

export * from './interfaces.js';
export * from './agent-driver.js';
export * from './harnesses.js';
export * from './verifier.js';
export * from './gate-transport.js';
export * from './checkpoint-store.js';
export * from './telemetry-sink.js';
export {
  DockerContainerProvider,
  SbxSandboxProvider,
  createSandboxProvider,
} from '../sandbox/index.js';

export interface CreateDefaultDriverBundleOptions {
  workspaceRoot: string;
  config: FactoryConfig;
  autonomyMode?: AutonomyMode;
  interactive?: boolean;
  sandbox?: SandboxProvider;
  agentDrivers?: AgentDriver[];
  defaultAgentDriverId?: string;
  verifiers?: Verifier[];
  gateTransport?: GateTransport;
  checkpointStore?: CheckpointStore;
  telemetrySinks?: TelemetrySink[];
}

/**
 * Constructs a complete Layer 3 `DriverBundle` wired with first-party OSS defaults,
 * registering all built-in native CLI harnesses (`antigravity-oauth`, `claude-code`,
 * `codex-cli`, `gemini-cli`, `opencode`, `copilot-cli`, `cursor-cli`) and `api-gateway`,
 * while allowing callers to override any individual driver/provider via dependency injection.
 */
export function createDefaultDriverBundle(
  options: CreateDefaultDriverBundleOptions
): DriverBundle {
  const sandbox =
    options.sandbox ??
    createSandboxProvider(options.config.sandbox, {
      defaultWorkspaceRoot: options.workspaceRoot,
      authMode: options.config.auth.mode,
    });
  const checkpointStore =
    options.checkpointStore ??
    new FileSystemCheckpointStore(options.workspaceRoot);

  const agentDrivers = new Map<string, AgentDriver>();
  const builtinDrivers: AgentDriver[] = [
    new AntigravityOAuthDriver(sandbox),
    new ClaudeCodeDriver(sandbox, options.config.auth),
    new CodexCliDriver(sandbox, options.config.auth),
    new GeminiCliDriver(sandbox, options.config.auth),
    new OpenCodeDriver(sandbox, options.config.auth),
    new CopilotCliDriver(sandbox, options.config.auth),
    new CursorCliDriver(sandbox, options.config.auth),
    new ApiGatewayDriver(sandbox, options.config.auth),
  ];
  for (const driver of builtinDrivers) {
    agentDrivers.set(driver.id, driver);
  }

  if (options.agentDrivers) {
    for (const customDriver of options.agentDrivers) {
      agentDrivers.set(customDriver.id, customDriver);
    }
  }

  const defaultAgentDriverId =
    options.defaultAgentDriverId ?? options.config.auth.mode;

  const verifiers = new Map<string, Verifier>();
  const defaultVerifier = new VerifyCliVerifier();
  verifiers.set(defaultVerifier.id, defaultVerifier);
  if (options.verifiers) {
    for (const customVerifier of options.verifiers) {
      verifiers.set(customVerifier.id, customVerifier);
    }
  }

  const useInteractive =
    options.interactive ??
    (options.autonomyMode !== 'autonomous' && Boolean(process.stdin.isTTY));
  const gateTransport =
    options.gateTransport ??
    (useInteractive
      ? new InteractiveTerminalGateTransport()
      : new AutoPolicyGate());

  const auditSink = new AuditJsonlTelemetrySink(checkpointStore);
  const telemetrySinks: TelemetrySink[] = options.telemetrySinks
    ? [auditSink, ...options.telemetrySinks.filter((s) => s.id !== auditSink.id)]
    : [auditSink];

  return {
    agentDrivers,
    defaultAgentDriverId,
    sandbox,
    verifiers,
    gateTransport,
    checkpointStore,
    telemetrySinks,
  };
}

export {
  AgentRuntimeAdapter,
  AntigravityOAuthDriver,
  ApiGatewayDriver,
  AuditJsonlTelemetrySink,
  AutoPolicyGate,
  ClaudeCodeDriver,
  CodexCliDriver,
  CopilotCliDriver,
  CursorCliDriver,
  FileSystemCheckpointStore,
  GeminiCliDriver,
  InMemoryTelemetrySink,
  InteractiveTerminalGateTransport,
  LegacyHumanGateAdapter,
  LifecycleEventBus,
  OpenCodeDriver,
  SpecIntentBridgeAnalyzer,
  VerifyCliVerifier,
};
