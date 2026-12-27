import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { stdin as input, stdout as output } from 'node:process';
import { createInterface } from 'node:readline/promises';
import type { StaffRole } from '@hro-kit/schemas';
import type { HumanGateHandler } from '../orchestrator/gate.js';
import type {
  GateTransport,
  GateTransportDecision,
  NodeInterruptContext,
  StartInterruptContext,
} from './interfaces.js';

/**
 * Interactive terminal `GateTransport` generalized for arbitrary graph node IDs,
 * conditional fired predicates, verification payloads, and DAG ancestor bounce targets.
 */
export class InteractiveTerminalGateTransport implements GateTransport {
  readonly id = 'interactive-terminal';

  async confirmStart(context: StartInterruptContext): Promise<boolean> {
    const rl = createInterface({ input, output });
    try {
      output.write('\n============================================================\n');
      output.write(`  HUMAN PERMISSION GATE — START WORKFLOW (${context.runId})\n`);
      output.write('============================================================\n');
      output.write(`Workflow:   ${context.workflowId} (autonomy: ${context.autonomyMode})\n`);
      output.write(`Goal:       ${context.goal}\n`);
      output.write(`Entry Node: ${context.firstNodeIds.join(', ')}\n`);
      output.write(`Isolation:  ${context.sandboxProvider} sandbox (strictly isolated)\n`);
      output.write(`Auth Mode:  ${context.authMode} (single shared auth)\n`);
      output.write('------------------------------------------------------------\n');
      const answer = (
        await rl.question('Grant permission to launch workflow run? [y/N]: ')
      )
        .trim()
        .toLowerCase();
      return answer === 'y' || answer === 'yes';
    } finally {
      rl.close();
    }
  }

  async requestDecision(
    context: NodeInterruptContext
  ): Promise<GateTransportDecision> {
    const rl = createInterface({ input, output });
    const titleLabel = context.agentDisplayName
      ? `${context.nodeId} (${context.agentDisplayName})`
      : `${context.nodeId} [${context.nodeKind}]`;

    try {
      while (true) {
        output.write('\n============================================================\n');
        output.write(`  HUMAN GATE INTERRUPT — ${titleLabel.toUpperCase()}\n`);
        output.write('============================================================\n');
        output.write(`Reason:     ${context.reason}\n`);
        if (context.firedPredicates.length > 0) {
          output.write(`Predicates: ${context.firedPredicates.join(', ')}\n`);
        }
        output.write('------------------------------------------------------------\n');
        output.write(`${context.digest}\n`);
        output.write('------------------------------------------------------------\n');
        if (context.artifactMarkdownPath) {
          output.write(`Artifact (MD):   ${context.artifactMarkdownPath}\n`);
        }
        if (context.artifactJsonPath) {
          output.write(`Artifact (JSON): ${context.artifactJsonPath}\n`);
        }
        if (context.verificationPayloadPath) {
          output.write(`Verification:    ${context.verificationPayloadPath}\n`);
        }
        output.write(
          context.nextNodeIds.length > 0
            ? `Next Node(s):    ${context.nextNodeIds.join(', ')}\n`
            : 'Next Step:       Complete workflow run\n'
        );
        output.write('------------------------------------------------------------\n');
        output.write('  [A] Approve & continue\n');
        if (context.nodeKind === 'agent') {
          output.write(`  [R] Request revision from ${context.nodeId}\n`);
        }
        if (context.availableBounceTargets.length > 0) {
          output.write(
            `  [B] Bounce back to an upstream DAG ancestor (${context.availableBounceTargets.join(', ')})\n`
          );
        }
        if (context.artifactMarkdownPath) {
          output.write('  [I] Inspect full Markdown artifact\n');
        }
        output.write('  [P] Pause run (resume later)\n');
        output.write('  [X] Abort run\n');

        const choice = (
          await rl.question('\nYour decision [A/R/B/I/P/X]: ')
        )
          .trim()
          .toLowerCase();

        if (choice === 'a' || choice === 'approve') {
          const rationale =
            (
              await rl.question(
                'Optional approval note (Enter to skip): '
              )
            ).trim() || 'Approved by human operator.';
          return { action: 'approve', rationale };
        }

        if ((choice === 'r' || choice === 'revise') && context.nodeKind === 'agent') {
          const feedback = (
            await rl.question(`Revision feedback for ${context.nodeId}: `)
          ).trim();
          if (!feedback) {
            output.write('Revision feedback cannot be empty.\n');
            continue;
          }
          return { action: 'revise', feedback };
        }

        if (
          (choice === 'b' || choice === 'bounce') &&
          context.availableBounceTargets.length > 0
        ) {
          const targetInput = (
            await rl.question(
              `Target ancestor node (${context.availableBounceTargets.join(' / ')}): `
            )
          )
            .trim()
            .toLowerCase();
          if (!context.availableBounceTargets.includes(targetInput)) {
            output.write(`Invalid ancestor node "${targetInput}".\n`);
            continue;
          }
          const message = (
            await rl.question(`Message / revision instruction for ${targetInput}: `)
          ).trim();
          if (!message) {
            output.write('Message cannot be empty.\n');
            continue;
          }
          return {
            action: 'bounce',
            targetNodeId: targetInput,
            message,
          };
        }

        if ((choice === 'i' || choice === 'inspect') && context.artifactMarkdownPath) {
          const absMd = path.resolve(
            context.workspaceRoot,
            context.artifactMarkdownPath
          );
          if (existsSync(absMd)) {
            output.write('\n--- FULL ARTIFACT ---\n');
            output.write(readFileSync(absMd, 'utf8'));
            output.write('\n--- END ARTIFACT ---\n');
          } else {
            output.write(`Artifact not found at ${absMd}\n`);
          }
          continue;
        }

        if (choice === 'p' || choice === 'pause') {
          return {
            action: 'pause',
            rationale: 'Paused by human operator at gate.',
          };
        }

        if (choice === 'x' || choice === 'abort') {
          const rationale =
            (
              await rl.question('Reason for aborting (Enter to skip): ')
            ).trim() || 'Aborted by human operator.';
          return { action: 'abort', rationale };
        }

        output.write('Unrecognized choice. Please enter A, R, B, I, P, or X.\n');
      }
    } finally {
      rl.close();
    }
  }
}

/**
 * Non-interactive `GateTransport` used for programmatic/CI `--autonomy autonomous`
 * or async external approval pipelines.
 *
 * When a mandatory `human` checkpoint node interrupts in headless mode, returns
 * `{ action: 'pending' }` by default so the run parks durably in `awaiting_approval`
 * without hanging stdin (resumable via `resumeRun(runId, { action: 'approve', ... })`).
 */
export class AutoPolicyGate implements GateTransport {
  readonly id = 'auto-policy';

  constructor(
    private readonly options: {
      humanNodeAction?: 'pending' | 'approve' | 'pause';
      rationale?: string;
    } = {}
  ) {}

  async confirmStart(_context: StartInterruptContext): Promise<boolean> {
    return true;
  }

  async requestDecision(
    context: NodeInterruptContext
  ): Promise<GateTransportDecision> {
    const rationale =
      this.options.rationale ?? 'Auto-approved by AutoPolicyGate.';
    if (context.nodeKind === 'human') {
      const mode = this.options.humanNodeAction ?? 'pending';
      if (mode === 'approve') {
        return { action: 'approve', rationale };
      }
      if (mode === 'pause') {
        return {
          action: 'pause',
          rationale: 'Paused at human checkpoint node in non-interactive mode.',
        };
      }
      return {
        action: 'pending',
        rationale:
          'Parked at explicit human checkpoint node awaiting external approval.',
      };
    }

    return { action: 'approve', rationale };
  }
}

/**
 * Backwards-compatibility adapter wrapping a v1 `HumanGateHandler` as a Layer 3 `GateTransport`.
 */
export class LegacyHumanGateAdapter implements GateTransport {
  readonly id = 'legacy-human-gate';

  constructor(private readonly handler: HumanGateHandler) {}

  async confirmStart(context: StartInterruptContext): Promise<boolean> {
    const firstRole = (context.firstNodeIds[0] ?? 'product-manager') as StaffRole;
    return this.handler.confirmStart({
      runId: context.runId,
      goal: context.goal,
      firstRole,
      model: '',
      effort: 'high',
      authMode: context.authMode,
      sandboxProvider: context.sandboxProvider,
    });
  }

  async requestDecision(
    context: NodeInterruptContext
  ): Promise<GateTransportDecision> {
    const completedRole = context.nodeId as StaffRole;
    const nextRole = (context.nextNodeIds[0] ?? null) as StaffRole | null;
    const res = await this.handler.reviewStage({
      runId: context.runId,
      completedRole,
      nextRole,
      digest: context.digest,
      artifactJsonPath: context.artifactJsonPath ?? '',
      artifactMarkdownPath: context.artifactMarkdownPath ?? '',
      workspaceRoot: context.workspaceRoot,
      availableEarlierRoles: context.availableBounceTargets as StaffRole[],
    });

    if (res.action === 'bounce') {
      return {
        action: 'bounce',
        targetNodeId: res.targetRole,
        message: res.message,
      };
    }
    return res;
  }
}
