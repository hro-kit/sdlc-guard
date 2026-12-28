import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  SimulatedGateStep,
  SimulatedNodeStep,
} from '@hro-kit/schemas';
import type {
  AgentDriver,
  AgentInvokeRequest,
  AgentInvokeResult,
  GateTransport,
  GateTransportDecision,
  NodeInterruptContext,
  StartInterruptContext,
} from '../drivers/interfaces.js';
import {
  spawnCapture,
  validateSafeWorkingSubdir,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxHealth,
  type SandboxProvider,
} from '../sandbox/types.js';
import { resolveConfinedFilePath } from '../validation/json-schema-validator.js';
import type { RecordedInvocationWindow } from './types.js';
import {
  executePosixShellOnWindows,
  extractPosixShellCommand,
  isForbiddenAgentBinary,
  parsePosixCommandList,
} from './windows-shell.js';

export const LOCAL_FIXTURE_SANDBOX_NAME = 'local-fixture-sandbox';

/**
 * Simulated-only `SandboxProvider` for running deterministic offline fixture tests
 * (`node --test ...`) in `<5s` without Docker/sbx.
 *
 * SECURITY INVARIANT (ADR-009):
 * - Strictly forbidden in `--mode live` (enforced both by `runEvaluationSuite` and here).
 * - Refuses any attempt to invoke live LLM agent binaries (`agy` or `sandbox-api-worker.js`).
 */
export class LocalFixtureSandbox implements SandboxProvider {
  readonly name = LOCAL_FIXTURE_SANDBOX_NAME;
  readonly capabilities = { isolatedWorktrees: true };

  constructor(
    private readonly guard: { readonly allowSimulatedTrustedFixturesOnly: true }
  ) {
    if (this.guard.allowSimulatedTrustedFixturesOnly !== true) {
      throw new Error(
        'Security error: LocalFixtureSandbox may only be instantiated for simulated trusted fixtures.'
      );
    }
  }

  async checkHealth(_workspaceRoot: string): Promise<SandboxHealth> {
    return {
      ok: true,
      provider: this.name,
      message: 'Simulated local fixture sandbox ready (offline deterministic mode).',
    };
  }

  async ensureSandbox(_workspaceRoot: string): Promise<void> {
    return undefined;
  }

  async runInteractiveAuth(_workspaceRoot: string): Promise<number> {
    throw new Error('LocalFixtureSandbox does not support interactive LLM auth.');
  }

  async exec(
    command: string[],
    options: SandboxExecOptions
  ): Promise<SandboxExecResult> {
    const joinedCmd = command.join(' ');
    const posixShellScript = extractPosixShellCommand(command);
    if (
      isForbiddenAgentBinary(command[0]) ||
      joinedCmd.includes('sandbox-api-worker.js')
    ) {
      throw new Error(
        'Security violation: LocalFixtureSandbox refuses to execute live LLM agent binaries outside an isolated sbx/Docker sandbox.'
      );
    }

    if (posixShellScript !== undefined) {
      const parsedCheck = parsePosixCommandList(posixShellScript);
      if (parsedCheck.kind === 'parsed') {
        for (const entry of parsedCheck.entries) {
          for (const stage of entry.pipeline.commands) {
            const firstWord = stage.argvWords[0];
            if (
              firstWord &&
              firstWord.parts.every((p) => p.kind === 'lit') &&
              isForbiddenAgentBinary(
                firstWord.parts.map((p) => p.text).join('')
              )
            ) {
              throw new Error(
                'Security violation: LocalFixtureSandbox refuses to execute live LLM agent binaries outside an isolated sbx/Docker sandbox.'
              );
            }
          }
        }
      }
    }

    const cwd =
      options.workingSubdir !== undefined
        ? path.resolve(
            options.workspaceRoot,
            validateSafeWorkingSubdir(
              options.workspaceRoot,
              options.workingSubdir
            )
          )
        : options.workspaceRoot;

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(options.env ?? {}),
    };
    delete childEnv.NODE_TEST_CONTEXT;

    const timeoutMs = (options.timeoutSeconds ?? 60) * 1000;

    if (process.platform === 'win32' && posixShellScript !== undefined) {
      return executePosixShellOnWindows(posixShellScript, {
        cwd,
        confineRoot: cwd,
        stdin: options.stdin,
        env: childEnv,
        timeoutMs,
      });
    }

    const [bin, ...args] = command;
    if (!bin) {
      throw new Error('Empty command passed to LocalFixtureSandbox.exec');
    }

    const resolvedBin =
      process.platform === 'win32' && (bin === 'node' || bin === 'node.exe')
        ? process.execPath
        : bin;

    return spawnCapture(resolvedBin, args, {
      cwd,
      stdin: options.stdin,
      env: childEnv,
      timeoutMs,
    });
  }

  async destroy(): Promise<void> {
    return undefined;
  }
}

/**
 * Deterministic `AgentDriver` executing scripted outputs & file mutations inside an
 * ephemeral evaluation fixture repo so the real `WorkflowEngine`, `VerifyCliVerifier`,
 * workspace mutation guard, policy evaluator, and SEI telemetry run offline in seconds.
 */
export class ScriptedScenarioDriver implements AgentDriver {
  readonly id = 'scripted-eval';
  readonly windows: RecordedInvocationWindow[] = [];

  constructor(
    private readonly fixtureDir: string,
    private readonly steps: readonly SimulatedNodeStep[]
  ) {}

  private matchStep(req: AgentInvokeRequest): SimulatedNodeStep {
    const exact = this.steps.find(
      (s) =>
        s.nodeId === req.nodeId &&
        s.sliceId === req.sliceId &&
        s.attempt === req.attempt
    );
    if (exact) return exact;

    const sliceAnyAttempt = this.steps.find(
      (s) =>
        s.nodeId === req.nodeId &&
        s.sliceId === req.sliceId &&
        s.attempt === undefined
    );
    if (sliceAnyAttempt) return sliceAnyAttempt;

    const nodeExactAttempt = this.steps.find(
      (s) =>
        s.nodeId === req.nodeId &&
        s.sliceId === undefined &&
        s.attempt === req.attempt
    );
    if (nodeExactAttempt) return nodeExactAttempt;

    const nodeFallback = this.steps.find(
      (s) =>
        s.nodeId === req.nodeId &&
        s.sliceId === undefined &&
        s.attempt === undefined
    );
    if (nodeFallback) return nodeFallback;

    throw new Error(
      `ScriptedScenarioDriver: no matching simulated step found for nodeId="${req.nodeId}", sliceId="${
        req.sliceId ?? '-'
      }", attempt=${req.attempt}.`
    );
  }

  async invoke(request: AgentInvokeRequest): Promise<AgentInvokeResult> {
    const startedAtMs = Date.now();
    const step = this.matchStep(request);

    if (step.delayMs > 0) {
      await delay(step.delayMs);
    }

    const targetDir =
      request.workingSubdir !== undefined
        ? path.resolve(
            request.workspaceRoot,
            validateSafeWorkingSubdir(
              request.workspaceRoot,
              request.workingSubdir
            )
          )
        : request.workspaceRoot || this.fixtureDir;

    for (const mut of step.fileMutations) {
      const absTarget = resolveConfinedFilePath(
        targetDir,
        mut.path,
        `simulatedScript.fileMutations["${mut.path}"]`
      );
      if (mut.action === 'delete') {
        rmSync(absTarget, { force: true });
      } else {
        mkdirSync(path.dirname(absTarget), { recursive: true });
        writeFileSync(absTarget, mut.content ?? '', 'utf8');
      }
    }

    const endedAtMs = Date.now();
    const durationMs = Math.max(1, endedAtMs - startedAtMs);
    this.windows.push({
      nodeId: request.nodeId,
      ...(request.sliceId !== undefined ? { sliceId: request.sliceId } : {}),
      attempt: request.attempt,
      startedAtMs,
      endedAtMs,
    });

    const rawOutput =
      typeof step.output === 'string'
        ? step.output
        : JSON.stringify(step.output, null, 2);

    return {
      rawOutput,
      parsedJson: step.output,
      driverId: this.id,
      modelUsed: request.agent.model || 'simulated-script-v2',
      durationMs,
      stderr: '',
      ...(step.tokenUsage !== undefined ? { tokenUsage: step.tokenUsage } : {}),
      ...(step.estimatedCostUsd !== undefined
        ? { estimatedCostUsd: step.estimatedCostUsd }
        : {}),
    };
  }
}

/**
 * Deterministic `GateTransport` replaying `SimulatedGateStep` decisions and recording
 * any `{ action: 'pending', resumeAction }` interrupts so `runner.ts` can verify durable
 * `awaiting_approval` checkpoint persistence and `resumeRun(runId, decision)` end-to-end.
 */
export class ScriptedGateTransport implements GateTransport {
  readonly id = 'scripted-gate';
  private readonly remainingSteps: SimulatedGateStep[];
  readonly pendingResumes: Array<{
    nodeId: string;
    resumeAction: 'approve' | 'abort';
    rationale?: string;
  }> = [];
  readonly interruptedNodes: string[] = [];

  constructor(gateSteps: readonly SimulatedGateStep[] = []) {
    this.remainingSteps = [...gateSteps];
  }

  async confirmStart(_context: StartInterruptContext): Promise<boolean> {
    return true;
  }

  async requestDecision(
    context: NodeInterruptContext
  ): Promise<GateTransportDecision> {
    this.interruptedNodes.push(context.nodeId);

    const idx = this.remainingSteps.findIndex(
      (s) => s.nodeId === context.nodeId
    );
    if (idx === -1) {
      return {
        action: 'approve',
        rationale: `Default scripted approval for "${context.nodeId}".`,
      };
    }

    const step = this.remainingSteps.splice(idx, 1)[0]!;
    switch (step.action) {
      case 'approve':
        return {
          action: 'approve',
          rationale: step.rationale ?? `Scripted approval for "${context.nodeId}".`,
        };
      case 'revise':
        return {
          action: 'revise',
          feedback:
            step.feedback ?? `Scripted revision feedback for "${context.nodeId}".`,
        };
      case 'bounce':
        return {
          action: 'bounce',
          targetNodeId:
            step.targetNodeId ?? context.availableBounceTargets[0] ?? context.nodeId,
          message:
            step.feedback ?? `Scripted bounce instruction from "${context.nodeId}".`,
        };
      case 'pause':
        return {
          action: 'pause',
          rationale: step.rationale ?? 'Scripted pause.',
        };
      case 'pending':
        if (step.resumeAction) {
          this.pendingResumes.push({
            nodeId: context.nodeId,
            resumeAction: step.resumeAction,
            rationale: step.rationale,
          });
        }
        return {
          action: 'pending',
          rationale: step.rationale ?? 'Parked for async resume check.',
        };
      case 'abort':
        return {
          action: 'abort',
          rationale: step.rationale ?? 'Scripted abort.',
        };
    }
  }
}
