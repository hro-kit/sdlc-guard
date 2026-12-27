import { readFile } from 'node:fs/promises';

export interface GitHubEnvMetadata {
  repoId?: string;
  changeId?: string;
  headSha?: string;
  runId?: string;
  prTitle?: string;
  prBody?: string;
  authorLogin?: string;
  branchName?: string;
  commitMessages?: string[];
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/**
 * Isolated, zero-dependency, offline adapter that normalizes standard GitHub Actions
 * environment variables and optional `GITHUB_EVENT_PATH` JSON into provider-agnostic fields.
 * Never imports GitHub SDKs or makes network requests.
 */
export async function parseGitHubEnv(
  env: Record<string, string | undefined>
): Promise<GitHubEnvMetadata> {
  const result: GitHubEnvMetadata = {};

  const envRepo = asNonEmptyString(env['GITHUB_REPOSITORY']);
  if (envRepo !== undefined) {
    result.repoId = envRepo;
  }

  const envRunId = asNonEmptyString(env['GITHUB_RUN_ID']);
  if (envRunId !== undefined) {
    result.runId = envRunId;
  }

  const envHeadRef = asNonEmptyString(env['GITHUB_HEAD_REF']);
  const envRefName = asNonEmptyString(env['GITHUB_REF_NAME']);
  const envSha = asNonEmptyString(env['GITHUB_SHA']);

  const eventPath = asNonEmptyString(env['GITHUB_EVENT_PATH']);
  if (eventPath !== undefined) {
    try {
      const rawJson = await readFile(eventPath, 'utf8');
      const parsed = asRecord(JSON.parse(rawJson) as unknown);

      if (parsed !== undefined) {
        const repository = asRecord(parsed['repository']);
        const repoFullName = asNonEmptyString(repository?.['full_name']);
        if (result.repoId === undefined && repoFullName !== undefined) {
          result.repoId = repoFullName;
        }

        const pr = asRecord(parsed['pull_request']);
        if (pr !== undefined) {
          const prNumber = pr['number'];
          if (typeof prNumber === 'number' && Number.isInteger(prNumber)) {
            result.changeId = `pr-${prNumber}`;
          } else if (typeof prNumber === 'string' && prNumber.trim().length > 0) {
            result.changeId = `pr-${prNumber.trim()}`;
          }

          const prTitle = asNonEmptyString(pr['title']);
          if (prTitle !== undefined) {
            result.prTitle = prTitle;
          }

          const prBody = asNonEmptyString(pr['body']);
          if (prBody !== undefined) {
            result.prBody = prBody;
          }

          const prUser = asRecord(pr['user']);
          const login = asNonEmptyString(prUser?.['login']);
          if (login !== undefined) {
            result.authorLogin = login;
          }

          const prHead = asRecord(pr['head']);
          const prHeadSha = asNonEmptyString(prHead?.['sha']);
          if (prHeadSha !== undefined) {
            result.headSha = prHeadSha;
          }
          const prHeadRef = asNonEmptyString(prHead?.['ref']);
          if (prHeadRef !== undefined) {
            result.branchName = prHeadRef;
          }
        }

        const rawCommits = parsed['commits'];
        if (Array.isArray(rawCommits)) {
          const messages: string[] = [];
          for (const item of rawCommits) {
            const commitObj = asRecord(item);
            const msg = asNonEmptyString(commitObj?.['message']);
            if (msg !== undefined) {
              messages.push(msg);
            }
          }
          if (messages.length > 0) {
            result.commitMessages = messages;
          }
        }

        if (result.headSha === undefined) {
          const afterSha = asNonEmptyString(parsed['after']);
          if (afterSha !== undefined) {
            result.headSha = afterSha;
          }
        }
      }
    } catch {
      // Gracefully ignore missing or malformed GITHUB_EVENT_PATH files
    }
  }

  if (result.headSha === undefined && envSha !== undefined) {
    result.headSha = envSha;
  }

  if (result.branchName === undefined) {
    const branch = envHeadRef ?? envRefName;
    if (branch !== undefined) {
      result.branchName = branch;
    }
  }

  if (result.changeId === undefined) {
    if (envRefName !== undefined) {
      const prMergeMatch = /^(\d+)\/merge$/.exec(envRefName);
      if (prMergeMatch?.[1] !== undefined) {
        result.changeId = `pr-${prMergeMatch[1]}`;
      } else if (envHeadRef !== undefined) {
        result.changeId = envHeadRef;
      } else {
        result.changeId = envRefName;
      }
    } else if (envHeadRef !== undefined) {
      result.changeId = envHeadRef;
    }
  }

  return result;
}
