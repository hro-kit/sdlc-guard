import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { STAFF_PIPELINE_ORDER, type StaffRole } from '@hro-kit/schemas';
import { ROLE_DISPLAY_NAMES } from '../roles/prompts.js';

export type GateDecision =
  | { action: 'approve'; rationale: string }
  | { action: 'revise'; feedback: string }
  | { action: 'bounce'; targetRole: StaffRole; message: string }
  | { action: 'pause'; rationale: string }
  | { action: 'abort'; rationale: string };

export interface StartGateContext {
  runId: string;
  goal: string;
  firstRole: StaffRole;
  model: string;
  effort: string;
  authMode: string;
  sandboxProvider: string;
}

export interface StageGateContext {
  runId: string;
  completedRole: StaffRole;
  nextRole: StaffRole | null;
  nextRoleModel?: string;
  nextRoleEffort?: string;
  digest: string;
  artifactJsonPath: string;
  artifactMarkdownPath: string;
  workspaceRoot: string;
  availableEarlierRoles: StaffRole[];
}

export interface HumanGateHandler {
  confirmStart(context: StartGateContext): Promise<boolean>;
  reviewStage(context: StageGateContext): Promise<GateDecision>;
}

export class InteractiveTerminalGate implements HumanGateHandler {
  async confirmStart(context: StartGateContext): Promise<boolean> {
    const rl = createInterface({ input, output });
    try {
      output.write('\n============================================================\n');
      output.write(`  HUMAN PERMISSION GATE — START RUN (${context.runId})\n`);
      output.write('============================================================\n');
      output.write(`Goal:       ${context.goal}\n`);
      output.write(`First Role: ${ROLE_DISPLAY_NAMES[context.firstRole]}\n`);
      output.write(`Model:      ${context.model || 'antigravity-default'} (effort: ${context.effort})\n`);
      output.write(`Isolation:  ${context.sandboxProvider} sandbox (strictly isolated)\n`);
      output.write(`Auth Mode:  ${context.authMode} (single shared auth)\n`);
      output.write('------------------------------------------------------------\n');
      const answer = (
        await rl.question(`Grant permission to launch ${ROLE_DISPLAY_NAMES[context.firstRole]}? [y/N]: `)
      )
        .trim()
        .toLowerCase();
      return answer === 'y' || answer === 'yes';
    } finally {
      rl.close();
    }
  }

  async reviewStage(context: StageGateContext): Promise<GateDecision> {
    const rl = createInterface({ input, output });
    try {
      while (true) {
        output.write('\n============================================================\n');
        output.write(
          `  HUMAN PERMISSION GATE — ${ROLE_DISPLAY_NAMES[context.completedRole].toUpperCase()} FINISHED\n`
        );
        output.write('============================================================\n');
        output.write(`${context.digest}\n`);
        output.write('------------------------------------------------------------\n');
        output.write(`Artifact (MD):   ${context.artifactMarkdownPath}\n`);
        output.write(`Artifact (JSON): ${context.artifactJsonPath}\n`);
        if (context.nextRole) {
          output.write(
            `Next Agent:      ${ROLE_DISPLAY_NAMES[context.nextRole]} ` +
              `(model: ${context.nextRoleModel || 'default'}, effort: ${context.nextRoleEffort ?? 'default'})\n`
          );
        } else {
          output.write('Next Step:       Finalize Change Package & complete run\n');
        }
        output.write('------------------------------------------------------------\n');
        output.write(
          context.nextRole
            ? `  [A] Approve & grant permission to proceed to ${ROLE_DISPLAY_NAMES[context.nextRole]}\n`
            : '  [A] Approve & finalize run\n'
        );
        output.write(`  [R] Request revisions from ${ROLE_DISPLAY_NAMES[context.completedRole]}\n`);
        if (context.availableEarlierRoles.length > 0) {
          output.write(
            `  [B] Bounce back with a message to an earlier agent (${context.availableEarlierRoles.join(', ')})\n`
          );
        }
        output.write('  [I] Inspect full Markdown artifact\n');
        output.write('  [P] Pause run (resume later)\n');
        output.write('  [X] Abort run\n');

        const choice = (await rl.question('\nYour decision [A/R/B/I/P/X]: ')).trim().toLowerCase();

        if (choice === 'a' || choice === 'approve') {
          const rationale =
            (await rl.question('Optional approval note for next agent (Enter to skip): ')).trim() ||
            'Approved by human operator.';
          return { action: 'approve', rationale };
        }

        if (choice === 'r' || choice === 'revise') {
          const feedback = (
            await rl.question(`Feedback for ${ROLE_DISPLAY_NAMES[context.completedRole]}: `)
          ).trim();
          if (!feedback) {
            output.write('Revision feedback cannot be empty.\n');
            continue;
          }
          return { action: 'revise', feedback };
        }

        if ((choice === 'b' || choice === 'bounce') && context.availableEarlierRoles.length > 0) {
          const roleInput = (
            await rl.question(`Target role (${context.availableEarlierRoles.join(' / ')}): `)
          )
            .trim()
            .toLowerCase();
          const matched = STAFF_PIPELINE_ORDER.find(
            (r) => r === roleInput && context.availableEarlierRoles.includes(r)
          );
          if (!matched) {
            output.write(`Invalid role "${roleInput}".\n`);
            continue;
          }
          const message = (await rl.question(`Message / revision instruction for ${matched}: `)).trim();
          if (!message) {
            output.write('Message cannot be empty.\n');
            continue;
          }
          return { action: 'bounce', targetRole: matched, message };
        }

        if (choice === 'i' || choice === 'inspect') {
          const absMd = path.resolve(context.workspaceRoot, context.artifactMarkdownPath);
          output.write('\n--- FULL ARTIFACT ---\n');
          output.write(readFileSync(absMd, 'utf8'));
          output.write('\n--- END ARTIFACT ---\n');
          continue;
        }

        if (choice === 'p' || choice === 'pause') {
          return { action: 'pause', rationale: 'Paused by human operator at gate.' };
        }

        if (choice === 'x' || choice === 'abort') {
          const rationale =
            (await rl.question('Reason for aborting (Enter to skip): ')).trim() ||
            'Aborted by human operator.';
          return { action: 'abort', rationale };
        }

        output.write('Unrecognized choice. Please enter A, R, B, I, P, or X.\n');
      }
    } finally {
      rl.close();
    }
  }
}
