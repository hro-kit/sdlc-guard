import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import type { NormalizedChangeMetadata } from '../types.js';
import { parseGitHubEnv } from './github-env-adapter.js';

const execFileAsync = promisify(execFile);

function cleanRepoPath(rawRepoPath: string): string {
  let cleaned = rawRepoPath.trim().replace(/\\/g, '/');
  cleaned = cleaned.replace(/^\/+/, '').replace(/\/+$/, '');
  if (cleaned.toLowerCase().endsWith('.git')) {
    cleaned = cleaned.slice(0, -4);
  }
  cleaned = cleaned.replace(/\/+$/, '');
  return cleaned;
}

/**
 * Strips embedded credentials (`user:token@`, `oauth2:pat@`, `token@`) from HTTPS/SSH
 * remote URLs and extracts a clean normalized `owner/repo` identifier.
 */
export function stripUrlCredentials(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return 'local-repo';
  }

  // 1. Standard protocol URLs: https://token@github.com/org/repo.git, ssh://git@host:22/org/repo.git
  const protoMatch =
    /^(?:git\+)?(?:https?|ssh|git):\/\/(?:[^/@\s]+@)?([^/:\s]+)(?::\d+)?\/(.+)$/i.exec(
      trimmed
    );
  if (protoMatch?.[2] !== undefined) {
    const repoPath = cleanRepoPath(protoMatch[2]);
    if (repoPath.length > 0) {
      return repoPath;
    }
  }

  // 2. SCP-style SSH URLs: git@github.com:org/repo.git (avoid matching Windows drive `C:\...`)
  const scpMatch = /^(?:[^/@\s]+@)?([A-Za-z0-9.-]{2,}):([^/\\].*)$/.exec(
    trimmed
  );
  if (scpMatch?.[2] !== undefined) {
    const repoPath = cleanRepoPath(scpMatch[2]);
    if (repoPath.length > 0) {
      return repoPath;
    }
  }

  // 3. Fallback: scrub any inline `://user:pass@` credentials and clean `.git`
  const scrubbed = trimmed.replace(/:\/\/[^/@\s]+@/g, '://');
  const cleaned = cleanRepoPath(scrubbed);
  return cleaned.length > 0 ? cleaned : 'local-repo';
}

export interface AgentAttributionSignals {
  commitMessages?: readonly string[];
  authorName?: string;
  authorEmail?: string;
  authorLogin?: string;
  prTitle?: string;
  prBody?: string;
  branchName?: string;
}

const AGENT_MATCHERS: ReadonlyArray<{
  agentId: 'claude-code' | 'devin' | 'cursor' | 'copilot';
  coAuthorRe: RegExp;
  authorRe: RegExp;
  branchOrBodyRe: RegExp;
}> = [
  {
    agentId: 'claude-code',
    coAuthorRe: /co-authored-by:[^\n]*(?:claude|noreply@anthropic\.com)/i,
    authorRe: /\b(?:claude(?:-code)?(?:\[bot\])?|noreply@anthropic\.com)\b/i,
    branchOrBodyRe:
      /(?:^claude\/|\bgenerated with \[?claude code\]?|\bclaude-code\b)/i,
  },
  {
    agentId: 'devin',
    coAuthorRe: /co-authored-by:[^\n]*(?:devin|cognition)/i,
    authorRe: /\b(?:devin(?:-ai-integration)?(?:\[bot\])?|@devin\.ai|@cognition\.ai)\b/i,
    branchOrBodyRe: /(?:^devin\/|\bdevin-ai\b)/i,
  },
  {
    agentId: 'cursor',
    coAuthorRe: /co-authored-by:[^\n]*(?:cursor|anysphere)/i,
    authorRe: /\b(?:cursor(?:-agent|agent)?(?:\[bot\])?|@cursor\.com|@anysphere\.inc)\b/i,
    branchOrBodyRe: /(?:^cursor\/|\bcursor-agent\b)/i,
  },
  {
    agentId: 'copilot',
    coAuthorRe: /co-authored-by:[^\n]*copilot/i,
    authorRe: /\b(?:copilot(?:-swe-agent)?(?:\[bot\])?|github-copilot)\b/i,
    branchOrBodyRe: /(?:^copilot\/|\bcopilot-swe-agent\b)/i,
  },
];

/**
 * Deterministically attributes a change to `'claude-code'`, `'cursor'`, `'copilot'`,
 * `'devin'`, or `'human'` from git trailers, commit author metadata, PR body, or branch ref.
 */
export function detectAgentAttribution(
  signals: AgentAttributionSignals
): string {
  const combinedCommits = (signals.commitMessages ?? []).join('\n');
  const prBody = signals.prBody ?? '';
  const trailerCorpus = `${combinedCommits}\n${prBody}`;

  // Pass 1: Explicit Co-Authored-By trailers
  for (const matcher of AGENT_MATCHERS) {
    if (matcher.coAuthorRe.test(trailerCorpus)) {
      return matcher.agentId;
    }
  }

  // Pass 2: Commit author / GitHub PR author identity
  const identityCorpus = [
    signals.authorName ?? '',
    signals.authorEmail ?? '',
    signals.authorLogin ?? '',
  ].join(' ');
  for (const matcher of AGENT_MATCHERS) {
    if (matcher.authorRe.test(identityCorpus)) {
      return matcher.agentId;
    }
  }

  // Pass 3: Branch prefix, PR body signature, or commit text markers
  const contextCorpus = [
    signals.branchName ?? '',
    signals.prTitle ?? '',
    prBody,
    combinedCommits,
  ].join('\n');
  for (const matcher of AGENT_MATCHERS) {
    if (matcher.branchOrBodyRe.test(contextCorpus)) {
      return matcher.agentId;
    }
  }

  return 'human';
}

interface LocalGitMetadata {
  headSha?: string;
  repoId?: string;
  branchName?: string;
  authorName?: string;
  authorEmail?: string;
  commitMessages?: string[];
}

async function runGitQuiet(
  cwd: string,
  args: readonly string[]
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

async function inspectLocalGitMetadata(cwd: string): Promise<LocalGitMetadata> {
  const inside = await runGitQuiet(cwd, [
    'rev-parse',
    '--is-inside-work-tree',
  ]);
  if (inside !== 'true') {
    return {};
  }

  const [headSha, remoteOrigin, abbrevBranch, rawLog] = await Promise.all([
    runGitQuiet(cwd, ['rev-parse', 'HEAD']),
    runGitQuiet(cwd, ['remote', 'get-url', 'origin']),
    runGitQuiet(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGitQuiet(cwd, ['log', '-n', '5', '--format=%an%x1f%ae%x1f%B%x1e']),
  ]);

  const meta: LocalGitMetadata = {};
  if (headSha !== undefined) {
    meta.headSha = headSha;
  }
  if (remoteOrigin !== undefined) {
    meta.repoId = stripUrlCredentials(remoteOrigin);
  }
  if (abbrevBranch !== undefined && abbrevBranch !== 'HEAD') {
    meta.branchName = abbrevBranch;
  }

  if (rawLog !== undefined) {
    const entries = rawLog
      .split('\x1e')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const commitMessages: string[] = [];

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry === undefined) {
        continue;
      }
      const parts = entry.split('\x1f');
      const name = parts[0]?.trim();
      const email = parts[1]?.trim();
      const body = parts[2]?.trim();

      if (i === 0) {
        if (name !== undefined && name.length > 0) {
          meta.authorName = name;
        }
        if (email !== undefined && email.length > 0) {
          meta.authorEmail = email;
        }
      }
      if (body !== undefined && body.length > 0) {
        commitMessages.push(body);
      }
    }

    if (commitMessages.length > 0) {
      meta.commitMessages = commitMessages;
    }
  }

  return meta;
}

function nonEmpty(val: string | undefined): string | undefined {
  if (val === undefined) {
    return undefined;
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export interface ResolveChangeMetadataOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  overrides?: Partial<
    Pick<
      NormalizedChangeMetadata,
      'runId' | 'repoId' | 'changeId' | 'headSha' | 'agentAttribution'
    >
  >;
  clock?: () => Date;
  runIdGenerator?: () => string;
  skipGitInspection?: boolean;
}

/**
 * Resolves normalized change metadata with deterministic precedence:
 * CLI/API overrides > GitHub Actions env adapter > read-only local git > safe fallbacks.
 */
export async function resolveChangeMetadata(
  options: ResolveChangeMetadataOptions = {}
): Promise<NormalizedChangeMetadata> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const overrides = options.overrides;

  const ghMeta = await parseGitHubEnv(env);
  const localGit =
    options.skipGitInspection === true
      ? {}
      : await inspectLocalGitMetadata(cwd);

  const fallbackRepoName = path.basename(path.resolve(cwd)) || 'local-repo';

  const runId =
    nonEmpty(overrides?.runId) ??
    nonEmpty(ghMeta.runId) ??
    (options.runIdGenerator !== undefined
      ? options.runIdGenerator()
      : `verify-${randomUUID()}`);

  const rawRepoId =
    nonEmpty(overrides?.repoId) ??
    nonEmpty(ghMeta.repoId) ??
    nonEmpty(localGit.repoId) ??
    fallbackRepoName;
  const repoId = stripUrlCredentials(rawRepoId);

  const headSha =
    nonEmpty(overrides?.headSha) ??
    nonEmpty(ghMeta.headSha) ??
    nonEmpty(localGit.headSha) ??
    'unknown';

  const changeId =
    nonEmpty(overrides?.changeId) ??
    nonEmpty(ghMeta.changeId) ??
    nonEmpty(localGit.branchName) ??
    'local-diff';

  const combinedCommits = [
    ...(localGit.commitMessages ?? []),
    ...(ghMeta.commitMessages ?? []),
  ];

  const agentAttribution =
    nonEmpty(overrides?.agentAttribution) ??
    detectAgentAttribution({
      commitMessages: combinedCommits,
      ...(localGit.authorName !== undefined
        ? { authorName: localGit.authorName }
        : {}),
      ...(localGit.authorEmail !== undefined
        ? { authorEmail: localGit.authorEmail }
        : {}),
      ...(ghMeta.authorLogin !== undefined
        ? { authorLogin: ghMeta.authorLogin }
        : {}),
      ...(ghMeta.prTitle !== undefined ? { prTitle: ghMeta.prTitle } : {}),
      ...(ghMeta.prBody !== undefined ? { prBody: ghMeta.prBody } : {}),
      ...((ghMeta.branchName ?? localGit.branchName) !== undefined
        ? { branchName: ghMeta.branchName ?? localGit.branchName }
        : {}),
    });

  const generatedAt = (options.clock !== undefined
    ? options.clock()
    : new Date()
  ).toISOString();

  const metadata: NormalizedChangeMetadata = {
    runId,
    repoId,
    changeId,
    headSha,
    agentAttribution,
    generatedAt,
  };

  if (ghMeta.prTitle !== undefined) {
    metadata.prTitle = ghMeta.prTitle;
  }
  if (ghMeta.prBody !== undefined) {
    metadata.prBody = ghMeta.prBody;
  }
  if (ghMeta.branchName !== undefined || localGit.branchName !== undefined) {
    metadata.headRef = ghMeta.branchName ?? localGit.branchName;
  }

  return metadata;
}
