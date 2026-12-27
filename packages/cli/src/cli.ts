#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadPolicyConfig } from './config/policy.js';
import { readStreamWithLimit } from './git/diff-source.js';
import { runVerificationPipeline } from './pipeline.js';
import {
  CliUsageError,
  ConfigError,
  DiffSourceError,
  type DiffSourceInput,
  type NormalizedChangeMetadata,
  type PrivacyMode,
  type RiskLevel,
  type VerifyExitCode,
} from './types.js';

export const CLI_VERSION = '0.1.0';

const HELP_TEXT = `verify-cli v${CLI_VERSION} (@hro-kit/cli)
Deterministic zero-LLM PR risk-scoring engine & VerificationPayload generator.

Usage:
  verify-cli [options]

Diff Source Options (mutually exclusive modes):
  --base <ref>                  Git base ref (auto-detected if omitted in git mode; HEAD in --working-tree)
  --head <ref>                  Git head ref (default: HEAD; not valid with --working-tree)
  --working-tree                Inspect uncommitted working-tree edits (staged, unstaged & untracked, excluding .sdlc/**)
  --diff-file <path>            Read unified diff from a file instead of git
  --stdin                       Read unified diff from standard input
  --cwd <dir>                   Target repository/working directory (default: process.cwd())

Output & Feedback Options:
  --out <path>                  Write VerificationPayload JSON to file (defaults to stdout)
  --feedback-out <path>         Write .verify-feedback.json agent remediation artifact
  --pretty                      Pretty-print JSON outputs with 2-space indentation

Policy & Privacy Options:
  --privacy-mode <mode>         Privacy mode: default | strict (default: policy or "default")
  --config <path>               Path to .verify.config.json policy file
  --fail-on <severity>          Exit 1 if overallRisk >= low | medium | high | critical

Test Execution Options:
  --test-cmd <command>          Execute test command locally with captured/redacted output
  --test-timeout-ms <ms>        Timeout in milliseconds for --test-cmd (default: 300000)
  --ci-test-status <status>     Inject CI test status: passed | failed | skipped
  --test-log-file <path>        Path to raw CI test log for sanitizedTestTail extraction

Metadata Override Options:
  --run-id <id>                 Override runId
  --repo-id <owner/repo>        Override repoId
  --change-id <id>              Override changeId (e.g., pr-123)
  --head-sha <sha>              Override headSha
  --agent <attribution>         Override agentAttribution (e.g., claude-code, cursor, human)

General:
  -h, --help                    Show this help message
  -v, --version                 Print CLI version

Exit Codes:
  0   Verification passed
  1   Policy risk threshold or test gate failed
  2   CLI usage or policy configuration validation error
  3   Runtime, git, or filesystem I/O error
`;

const VALID_PRIVACY_MODES: ReadonlySet<string> = new Set(['default', 'strict']);
const VALID_RISK_LEVELS: ReadonlySet<string> = new Set([
  'low',
  'medium',
  'high',
  'critical',
]);
const VALID_CI_TEST_STATUSES: ReadonlySet<string> = new Set([
  'passed',
  'failed',
  'skipped',
]);

export interface CliIo {
  stdin: NodeJS.ReadableStream;
  writeStdout: (text: string) => void;
  writeStderr: (text: string) => void;
  env: Record<string, string | undefined>;
  cwd: string;
}

function defaultCliIo(): CliIo {
  return {
    stdin: process.stdin,
    writeStdout: (text: string) => {
      process.stdout.write(text);
    },
    writeStderr: (text: string) => {
      process.stderr.write(text);
    },
    env: process.env,
    cwd: process.cwd(),
  };
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = defaultCliIo()
): Promise<VerifyExitCode> {
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: [...argv],
        strict: true,
        allowPositionals: false,
        options: {
          base: { type: 'string' },
          head: { type: 'string' },
          'working-tree': { type: 'boolean' },
          'diff-file': { type: 'string' },
          stdin: { type: 'boolean' },
          cwd: { type: 'string' },
          out: { type: 'string' },
          'feedback-out': { type: 'string' },
          pretty: { type: 'boolean' },
          'privacy-mode': { type: 'string' },
          config: { type: 'string' },
          'fail-on': { type: 'string' },
          'test-cmd': { type: 'string' },
          'test-timeout-ms': { type: 'string' },
          'ci-test-status': { type: 'string' },
          'test-log-file': { type: 'string' },
          'run-id': { type: 'string' },
          'repo-id': { type: 'string' },
          'change-id': { type: 'string' },
          'head-sha': { type: 'string' },
          agent: { type: 'string' },
          help: { type: 'boolean', short: 'h' },
          version: { type: 'boolean', short: 'v' },
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new CliUsageError(msg);
    }

    const vals = parsed.values;

    if (vals.help === true) {
      io.writeStdout(HELP_TEXT);
      return 0;
    }

    if (vals.version === true) {
      io.writeStdout(`${CLI_VERSION}\n`);
      return 0;
    }

    const effectiveCwd =
      vals.cwd !== undefined ? path.resolve(io.cwd, vals.cwd) : io.cwd;

    const hasWorkingTree = vals['working-tree'] === true;
    const hasGitRefs = vals.base !== undefined || vals.head !== undefined;
    const hasDiffFile = vals['diff-file'] !== undefined;
    const hasStdin = vals.stdin === true;

    if (hasWorkingTree && vals.head !== undefined) {
      throw new CliUsageError(
        'Flags --working-tree and --head cannot be combined (--working-tree always inspects live working directory changes).'
      );
    }

    const sourceModeCount =
      (hasWorkingTree ? 1 : hasGitRefs ? 1 : 0) +
      (hasDiffFile ? 1 : 0) +
      (hasStdin ? 1 : 0);
    if (sourceModeCount > 1) {
      throw new CliUsageError(
        'Mutually exclusive diff input flags specified: combine only one of (--base/--head), (--working-tree [--base]), --diff-file, or --stdin.'
      );
    }

    let privacyMode: PrivacyMode | undefined;
    if (vals['privacy-mode'] !== undefined) {
      if (!VALID_PRIVACY_MODES.has(vals['privacy-mode'])) {
        throw new CliUsageError(
          `Invalid --privacy-mode "${vals['privacy-mode']}". Expected "default" or "strict".`
        );
      }
      privacyMode = vals['privacy-mode'] as PrivacyMode;
    }

    let failOn: RiskLevel | undefined;
    if (vals['fail-on'] !== undefined) {
      if (!VALID_RISK_LEVELS.has(vals['fail-on'])) {
        throw new CliUsageError(
          `Invalid --fail-on "${vals['fail-on']}". Expected "low", "medium", "high", or "critical".`
        );
      }
      failOn = vals['fail-on'] as RiskLevel;
    }

    let ciTestStatus: 'passed' | 'failed' | 'skipped' | undefined;
    if (vals['ci-test-status'] !== undefined) {
      if (!VALID_CI_TEST_STATUSES.has(vals['ci-test-status'])) {
        throw new CliUsageError(
          `Invalid --ci-test-status "${vals['ci-test-status']}". Expected "passed", "failed", or "skipped".`
        );
      }
      ciTestStatus = vals['ci-test-status'] as 'passed' | 'failed' | 'skipped';
    }

    let testTimeoutMs: number | undefined;
    if (vals['test-timeout-ms'] !== undefined) {
      const parsedNum = Number(vals['test-timeout-ms']);
      if (!Number.isInteger(parsedNum) || parsedNum <= 0) {
        throw new CliUsageError(
          `Invalid --test-timeout-ms "${vals['test-timeout-ms']}". Expected a positive integer.`
        );
      }
      testTimeoutMs = parsedNum;
    }

    if (
      vals['test-cmd'] !== undefined &&
      vals['ci-test-status'] !== undefined
    ) {
      throw new CliUsageError(
        'Flags --test-cmd and --ci-test-status are mutually exclusive.'
      );
    }

    // Validate policy eagerly so invalid --config exits 2 before reading stdin/git
    const { config: preloadedPolicy } = await loadPolicyConfig({
      cwd: effectiveCwd,
      ...(vals.config !== undefined ? { configPath: vals.config } : {}),
    });

    let diffSource: DiffSourceInput;
    if (hasDiffFile && vals['diff-file'] !== undefined) {
      diffSource = {
        kind: 'diff-file',
        filePath: path.resolve(effectiveCwd, vals['diff-file']),
      };
    } else if (hasStdin) {
      const stdinContent = await readStreamWithLimit(
        io.stdin,
        preloadedPolicy.limits.maxDiffBytes
      );
      diffSource = {
        kind: 'raw',
        content: stdinContent,
      };
    } else if (hasWorkingTree) {
      diffSource = {
        kind: 'working-tree',
        cwd: effectiveCwd,
        ...(vals.base !== undefined ? { base: vals.base } : {}),
      };
    } else {
      diffSource = {
        kind: 'git-range',
        cwd: effectiveCwd,
        ...(vals.base !== undefined ? { base: vals.base } : {}),
        ...(vals.head !== undefined ? { head: vals.head } : {}),
      };
    }

    const metadataOverrides: Partial<
      Pick<
        NormalizedChangeMetadata,
        'runId' | 'repoId' | 'changeId' | 'headSha' | 'agentAttribution'
      >
    > = {
      ...(vals['run-id'] !== undefined ? { runId: vals['run-id'] } : {}),
      ...(vals['repo-id'] !== undefined ? { repoId: vals['repo-id'] } : {}),
      ...(vals['change-id'] !== undefined
        ? { changeId: vals['change-id'] }
        : {}),
      ...(vals['head-sha'] !== undefined ? { headSha: vals['head-sha'] } : {}),
      ...(vals.agent !== undefined ? { agentAttribution: vals.agent } : {}),
    };

    const outPath =
      vals.out !== undefined
        ? path.resolve(effectiveCwd, vals.out)
        : undefined;
    const feedbackOutPath =
      vals['feedback-out'] !== undefined
        ? path.resolve(effectiveCwd, vals['feedback-out'])
        : undefined;
    const testLogFile =
      vals['test-log-file'] !== undefined
        ? path.resolve(effectiveCwd, vals['test-log-file'])
        : undefined;

    const result = await runVerificationPipeline({
      cwd: effectiveCwd,
      diffSource,
      ...(privacyMode !== undefined ? { privacyMode } : {}),
      ...(vals.config !== undefined ? { configPath: vals.config } : {}),
      ...(failOn !== undefined ? { failOn } : {}),
      ...(vals['test-cmd'] !== undefined
        ? { testCommand: vals['test-cmd'] }
        : {}),
      ...(testTimeoutMs !== undefined ? { testTimeoutMs } : {}),
      ...(ciTestStatus !== undefined ? { ciTestStatus } : {}),
      ...(testLogFile !== undefined ? { testLogFile } : {}),
      metadataOverrides,
      env: io.env,
      generateFeedback: feedbackOutPath !== undefined,
    });

    const indent = vals.pretty === true ? 2 : undefined;
    const payloadJson = `${JSON.stringify(result.payload, null, indent)}\n`;

    if (outPath !== undefined) {
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, payloadJson, 'utf8');
    } else {
      io.writeStdout(payloadJson);
    }

    if (feedbackOutPath !== undefined && result.feedback !== undefined) {
      const feedbackJson = `${JSON.stringify(result.feedback, null, indent)}\n`;
      await mkdir(path.dirname(feedbackOutPath), { recursive: true });
      await writeFile(feedbackOutPath, feedbackJson, 'utf8');
    }

    if (!result.gatePassed) {
      io.writeStderr(
        `[verify-cli] Policy gate failed: ${result.gateReasons.join(' ')}\n`
      );
    }

    return result.exitCode;
  } catch (err) {
    if (err instanceof CliUsageError || err instanceof ConfigError) {
      io.writeStderr(`[verify-cli] ${err.name}: ${err.message}\n`);
      return 2;
    }
    if (err instanceof DiffSourceError) {
      io.writeStderr(`[verify-cli] ${err.name}: ${err.message}\n`);
      return 3;
    }
    const msg = err instanceof Error ? err.message : String(err);
    io.writeStderr(`[verify-cli] RuntimeError: ${msg}\n`);
    return 3;
  }
}

function isExecutedDirectly(): boolean {
  const entryArg = process.argv[1];
  if (entryArg === undefined) {
    return false;
  }
  const thisFile = fileURLToPath(import.meta.url);
  try {
    return realpathSync(thisFile) === realpathSync(entryArg);
  } catch {
    return path.resolve(thisFile) === path.resolve(entryArg);
  }
}

if (isExecutedDirectly()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[verify-cli] Fatal error: ${msg}\n`);
      process.exitCode = 3;
    });
}
