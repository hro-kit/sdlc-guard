#!/usr/bin/env node
import path from 'node:path';
import { applyTimeoutOverrides, formatTimeoutLabel, loadStaffConfig } from './config.js';
import { RunStore } from './bus/run-store.js';
import { StaffOrchestrator } from './orchestrator/engine.js';
import { InteractiveTerminalGate } from './orchestrator/gate.js';
import { createAgentRuntime } from './runtime/index.js';
import { createSandboxProvider, SBX_WINDOWS_INSTALL_INSTRUCTIONS } from './sandbox/index.js';

function printHelp(): void {
  process.stdout.write(`
SDLC Guard — Staff Orchestrator

Usage:
  pnpm staff <command> [options]

Commands:
  doctor                          Verify sbx/Docker sandbox & config health (prints install steps if needed)
  auth                            Sign in ONCE via Google OAuth inside the sbx Antigravity sandbox
  models                          List models available through your authenticated sandbox runtime
  start --goal "<text>" [--context <file> ...]
                                  Start a 4-agent gated run (PM -> Architect -> Planner -> Executor)
  resume <run-id>                 Resume a paused or awaiting-approval run
  status [run-id]                 Show all runs, or inspect a run's stages, messages, and audit log
  destroy-sandbox                 Remove the local staff sandbox microVM/volume

Options:
  --workspace <path>              Workspace directory (defaults to current working directory)
  --config <path>                 Config path relative to workspace (default: .sdlc/staff.config.json)
  --timeout <seconds|unlimited>   Override timeout for all roles (0 or "unlimited" disables timeout; env: SDLC_STAFF_TIMEOUT_SECONDS)
  --executor-timeout <sec|unlim>  Override timeout for the Executor coder role (0 = unlimited; env: SDLC_EXECUTOR_TIMEOUT_SECONDS)
`);
}

function parseArgs(argv: string[]) {
  const positionals: string[] = [];
  const flags: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = [...(flags[key] ?? []), next];
        i += 1;
      } else {
        flags[key] = [...(flags[key] ?? []), 'true'];
      }
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] ?? 'help', rest: positionals.slice(1), flags };
}

async function main(): Promise<void> {
  const { command, rest, flags } = parseArgs(process.argv.slice(2));
  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  const workspaceRoot = path.resolve(flags.workspace?.[0] ?? process.cwd());
  const config = applyTimeoutOverrides(loadStaffConfig(workspaceRoot, flags.config?.[0]), {
    timeoutSeconds: flags.timeout?.[0],
    executorTimeoutSeconds: flags['executor-timeout']?.[0],
  });
  const sandbox = createSandboxProvider(config.sandbox);
  const runtime = createAgentRuntime(config, sandbox);

  if (command === 'doctor') {
    const health = await sandbox.checkHealth(workspaceRoot);
    process.stdout.write(`\nSandbox Provider: ${health.provider}\n`);
    process.stdout.write(`Auth Mode:        ${config.auth.mode}\n`);
    process.stdout.write(`Status:           ${health.ok ? 'READY' : 'NOT READY'}\n`);
    if (health.version) process.stdout.write(`Version:          ${health.version}\n`);
    process.stdout.write(`Details:          ${health.message}\n`);
    process.stdout.write('\nConfigured Staff Models:\n');
    for (const [role, cfg] of Object.entries(config.roles)) {
      process.stdout.write(
        `  - ${role.padEnd(16)} model=${(cfg.model || 'default').padEnd(24)} effort=${cfg.reasoningEffort.padEnd(6)} mode=${cfg.executionMode.padEnd(12)} write=${String(cfg.canMutateWorkspace).padEnd(5)} timeout=${formatTimeoutLabel(cfg.timeoutSeconds)}\n`
      );
    }
    if (!health.ok && health.installInstructions) {
      process.stdout.write('\nSetup Instructions:\n');
      for (const line of health.installInstructions) {
        process.stdout.write(`  ${line}\n`);
      }
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'auth') {
    if (config.auth.mode === 'api-gateway') {
      process.stdout.write(
        [
          '\nAuth mode is "api-gateway" (single shared enterprise credential for all 4 roles).',
          `Set your credential ONCE in the sbx host proxy:`,
          `  sbx secret set ${config.auth.sbxSecretName}`,
          `Or export ${config.auth.apiKeyEnvVar} in your shell before running the staff.`,
        ].join('\n') + '\n'
      );
      return;
    }

    const health = await sandbox.checkHealth(workspaceRoot);
    if (!health.ok) {
      process.stderr.write(`${health.message}\n\n`);
      for (const line of health.installInstructions ?? SBX_WINDOWS_INSTALL_INSTRUCTIONS) {
        process.stderr.write(`${line}\n`);
      }
      process.exitCode = 1;
      return;
    }

    process.stdout.write(
      [
        `\nLaunching isolated sbx sandbox "${config.sandbox.sandboxName}" for ONE-TIME Google OAuth login.`,
        '1. If sbx prompts for an optional "google" API key, choose SKIP to use your Gemini Pro OAuth subscription.',
        '2. Complete the Google sign-in URL in your browser and paste the callback URL back here.',
        '3. Once Antigravity is authenticated, exit (/exit). All 4 staff agents will share this single session!\n',
      ].join('\n')
    );
    const code = await sandbox.runInteractiveAuth(workspaceRoot);
    process.exitCode = code;
    return;
  }

  if (command === 'models') {
    const out = await runtime.listAvailableModels(workspaceRoot);
    process.stdout.write(`${out}\n`);
    return;
  }

  if (command === 'destroy-sandbox') {
    await sandbox.destroy();
    process.stdout.write(`Removed sandbox "${config.sandbox.sandboxName}".\n`);
    return;
  }

  if (command === 'status') {
    const store = new RunStore(workspaceRoot);
    const runId = rest[0];
    if (!runId) {
      const runs = store.listRuns();
      if (runs.length === 0) {
        process.stdout.write('No staff runs yet. Start one with: pnpm staff start --goal "..."\n');
        return;
      }
      for (const r of runs) {
        process.stdout.write(`${r.runId}  [${r.status.toUpperCase()}]  ${r.goal}\n`);
      }
      return;
    }

    const state = store.loadState(runId);
    const messages = store.listMessages(runId);
    const audit = store.listAuditEvents(runId);
    process.stdout.write(`\nRun:    ${state.runId}\nStatus: ${state.status}\nGoal:   ${state.goal}\n`);
    process.stdout.write('\nStages:\n');
    for (const s of state.stages) {
      process.stdout.write(
        `  - ${s.role.padEnd(16)} status=${s.status.padEnd(18)} attempts=${s.attempt} model=${s.modelUsed ?? '-'}\n`
      );
    }
    process.stdout.write(`\nInter-Agent Messages (${messages.length}):\n`);
    for (const m of messages) {
      process.stdout.write(`  - [${m.type}] ${m.from} -> ${m.to}: ${m.subject}\n`);
    }
    process.stdout.write(`\nAudit Log Events (${audit.length}):\n`);
    for (const a of audit) {
      process.stdout.write(`  - [${a.timestamp}] ${a.actorRole} ${a.action} (${a.stage ?? '-'})\n`);
    }
    return;
  }

  const orchestrator = new StaffOrchestrator(
    workspaceRoot,
    config,
    sandbox,
    runtime,
    new InteractiveTerminalGate()
  );

  if (command === 'start') {
    const goal = flags.goal?.[0];
    if (!goal) {
      throw new Error('Missing --goal "<description>". Example: pnpm staff start --goal "Add rate limiting to the API gateway" --context "README.md"');
    }
    const contextFiles = flags.context ?? [];
    const health = await sandbox.checkHealth(workspaceRoot);
    if (!health.ok) {
      process.stderr.write(`Cannot run staff outside isolated sandbox: ${health.message}\n`);
      for (const line of health.installInstructions ?? []) {
        process.stderr.write(`  ${line}\n`);
      }
      process.exitCode = 1;
      return;
    }
    await orchestrator.startNewRun({ goal, contextFiles });
    return;
  }

  if (command === 'resume') {
    const runId = rest[0];
    if (!runId) {
      throw new Error('Usage: pnpm staff resume <run-id>');
    }
    await orchestrator.resumeRun(runId);
    return;
  }

  throw new Error(`Unknown command "${command}". Run "pnpm staff help".`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
