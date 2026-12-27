import type { SandboxProvider } from '../sandbox/index.js';
import {
  extractStructuredJson,
  type AgentRuntime,
  type RoleInvocationRequest,
  type RoleInvocationResult,
} from './types.js';

/**
 * Single-OAuth runtime powered by Google Antigravity (`agy`) running strictly
 * inside the isolated Docker Sandbox (`sbx` microVM with `antigravity-kit`).
 *
 * Authentication happens ONCE (`pnpm staff auth`) inside the sandbox.
 * All 4 staff roles share that single Google OAuth session (e.g., Gemini Pro)
 * while selecting per-role models, reasoning effort, and execution mode.
 */
export class AntigravityOAuthRuntime implements AgentRuntime {
  readonly mode = 'antigravity-oauth' as const;

  constructor(private readonly sandbox: SandboxProvider) {}

  async invokeRole(request: RoleInvocationRequest): Promise<RoleInvocationResult> {
    // Pass the prompt via stdin without a bare `--print` flag: `agy --print` expects
    // a string prompt argument (`--print=<prompt>`), whereas piping stdin without
    // `--print` runs `agy` in non-interactive print mode and avoids OS argv limits.
    const args: string[] = [
      'agy',
      '--output-format',
      'json',
      '--json-schema',
      request.schemaRelativePath.replace(/\\/g, '/'),
      '--mode',
      request.roleConfig.executionMode,
      '--effort',
      request.roleConfig.reasoningEffort,
      '--print-timeout',
      `${request.roleConfig.timeoutSeconds}s`,
      '--disable-slash-commands',
    ];

    if (request.roleConfig.model.trim().length > 0) {
      args.push('--model', request.roleConfig.model.trim());
    }

    // Only the executor is permitted to auto-apply edits & run build/test commands
    // inside the isolated sandbox microVM.
    if (request.roleConfig.canMutateWorkspace) {
      args.push('--dangerously-skip-permissions');
    }

    const readOnlyReminder = request.roleConfig.canMutateWorkspace
      ? ''
      : '\nIMPORTANT: You are in headless read-only plan mode. Do NOT execute shell/bash commands or edit files; rely on the provided context and read-only file inspection.';

    const combinedPrompt = [
      '=== SYSTEM ROLE INSTRUCTIONS ===',
      request.systemPrompt,
      '',
      '=== TASK & UPSTREAM CONTEXT ===',
      request.userPrompt,
      '',
      'IMPORTANT: Return ONLY valid JSON conforming strictly to the provided JSON Schema.' +
        readOnlyReminder,
    ].join('\n');

    const result = await this.sandbox.exec(args, {
      workspaceRoot: request.workspaceRoot,
      readOnlyWorkspace: !request.roleConfig.canMutateWorkspace,
      stdin: combinedPrompt,
      timeoutSeconds: request.roleConfig.timeoutSeconds,
    });

    if (result.exitCode !== 0) {
      const combinedErr = `${result.stderr}\n${result.stdout}`.toLowerCase();
      const authHint =
        combinedErr.includes('auth') || combinedErr.includes('login') || combinedErr.includes('oauth')
          ? `Hint: If not authenticated yet, run "pnpm staff auth" once to sign in via OAuth.\n`
          : '';
      throw new Error(
        `Antigravity sandbox execution failed for role "${request.role}" (exit ${result.exitCode}).\n` +
          authHint +
          `stderr:\n${result.stderr}\nstdout:\n${result.stdout.slice(0, 800)}`
      );
    }

    const parsedJson = extractStructuredJson(result.stdout);

    return {
      rawOutput: result.stdout,
      parsedJson,
      modelUsed: request.roleConfig.model || 'antigravity-default',
      durationMs: result.durationMs,
      stderr: result.stderr,
    };
  }

  async listAvailableModels(workspaceRoot: string): Promise<string> {
    const res = await this.sandbox.exec(['agy', 'models'], {
      workspaceRoot,
      readOnlyWorkspace: true,
      timeoutSeconds: 30,
    });
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to query Antigravity models inside sandbox (exit ${res.exitCode}): ${res.stderr || res.stdout}`
      );
    }
    return res.stdout.trim();
  }
}
