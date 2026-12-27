/**
 * In-sandbox LLM worker for enterprise `api-gateway` mode.
 *
 * IMPORTANT: This script is invoked ONLY inside the isolated Docker / `sbx` sandbox,
 * never directly on the host machine. It enforces workspace path confinement and
 * role-scoped tools (read-only tools for PM/Architect/Planner; file write + shell
 * tools ONLY for Executor).
 */
import { execSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

interface WorkerJob {
  provider: 'gemini' | 'anthropic' | 'openai' | 'openai-compatible';
  apiBaseUrl: string;
  apiKeyEnvVar: string;
  model: string;
  reasoningEffort: string;
  canMutateWorkspace: boolean;
  maxTurns: number;
  systemPrompt: string;
  userPrompt: string;
  jsonSchema: Record<string, unknown>;
}

const WORKSPACE_ROOT = process.cwd();

function resolveSafePath(relPath: string): string {
  const resolved = path.resolve(WORKSPACE_ROOT, relPath);
  const normalizedRoot = path.resolve(WORKSPACE_ROOT);
  if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) {
    throw new Error(`Path escapes sandbox workspace: ${relPath}`);
  }
  return resolved;
}

function executeTool(
  name: string,
  args: Record<string, unknown>,
  canMutateWorkspace: boolean
): string {
  try {
    switch (name) {
      case 'read_file': {
        const target = resolveSafePath(String(args.path ?? ''));
        const content = readFileSync(target, 'utf8');
        return content.slice(0, 32_000);
      }
      case 'list_dir': {
        const target = resolveSafePath(String(args.path ?? '.'));
        const entries = readdirSync(target, { withFileTypes: true }).map((d) =>
          d.isDirectory() ? `${d.name}/` : d.name
        );
        return entries.join('\n');
      }
      case 'git_status': {
        return execSync('git status --short', { cwd: WORKSPACE_ROOT, encoding: 'utf8' });
      }
      case 'git_diff': {
        return execSync('git diff', { cwd: WORKSPACE_ROOT, encoding: 'utf8' }).slice(0, 32_000);
      }
      case 'write_file': {
        if (!canMutateWorkspace) {
          return 'ERROR: Permission denied. This role is read-only and cannot write files.';
        }
        const target = resolveSafePath(String(args.path ?? ''));
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, String(args.content ?? ''), 'utf8');
        const size = statSync(target).size;
        return `Wrote ${size} bytes to ${args.path}`;
      }
      case 'run_shell': {
        if (!canMutateWorkspace) {
          return 'ERROR: Permission denied. This role is read-only and cannot execute shell commands.';
        }
        const cmd = String(args.command ?? '');
        const out = execSync(cmd, {
          cwd: WORKSPACE_ROOT,
          encoding: 'utf8',
          timeout: 120_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return out.slice(0, 16_000);
      }
      default:
        return `ERROR: Unknown tool "${name}"`;
    }
  } catch (err) {
    return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function buildToolDeclarations(canMutateWorkspace: boolean) {
  const readOnly = [
    {
      name: 'read_file',
      description: 'Read a text file inside the workspace (relative path).',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
    {
      name: 'list_dir',
      description: 'List entries in a directory inside the workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
    {
      name: 'git_status',
      description: 'Run git status --short.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'git_diff',
      description: 'Run git diff for uncommitted changes.',
      parameters: { type: 'object', properties: {} },
    },
  ];

  if (!canMutateWorkspace) return readOnly;

  return [
    ...readOnly,
    {
      name: 'write_file',
      description: 'Create or overwrite a file inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
    {
      name: 'run_shell',
      description: 'Run a build/test/verification shell command inside the sandbox.',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    },
  ];
}

interface WorkerUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

async function runGemini(
  job: WorkerJob,
  apiKey: string
): Promise<{ text: string; usage: WorkerUsage }> {
  const usage: WorkerUsage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  const baseUrl = job.apiBaseUrl || 'https://generativelanguage.googleapis.com/v1beta';
  const url = `${baseUrl.replace(/\/$/, '')}/models/${encodeURIComponent(job.model)}:generateContent`;
  const tools = [{ functionDeclarations: buildToolDeclarations(job.canMutateWorkspace) }];

  const contents: Array<Record<string, unknown>> = [
    {
      role: 'user',
      parts: [
        {
          text:
            `${job.userPrompt}\n\nWhen finished, return ONLY a single valid JSON object matching this schema:\n` +
            JSON.stringify(job.jsonSchema, null, 2),
        },
      ],
    },
  ];

  for (let turn = 0; turn < job.maxTurns; turn++) {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: job.systemPrompt }] },
        contents,
        tools,
      }),
    });

    if (!response.ok) {
      throw new Error(`Gemini API HTTP ${response.status}: ${await response.text()}`);
    }

    const data = (await response.json()) as {
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      };
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
    };
    if (data.usageMetadata) {
      const p = data.usageMetadata.promptTokenCount ?? 0;
      const c = data.usageMetadata.candidatesTokenCount ?? 0;
      usage.input_tokens += p;
      usage.output_tokens += c;
      usage.total_tokens += data.usageMetadata.totalTokenCount ?? p + c;
    }
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const calls = parts.filter((p) => p.functionCall);

    if (calls.length === 0) {
      return { text: parts.map((p) => p.text ?? '').join('\n').trim(), usage };
    }

    contents.push({ role: 'model', parts });
    const responseParts = calls.map((c) => {
      const fc = c.functionCall!;
      const toolOutput = executeTool(fc.name, fc.args ?? {}, job.canMutateWorkspace);
      return {
        functionResponse: {
          name: fc.name,
          response: { output: toolOutput },
        },
      };
    });
    contents.push({ role: 'user', parts: responseParts });
  }

  throw new Error(`Gemini worker reached maxTurns (${job.maxTurns}) without final JSON response.`);
}

async function runOpenAICompatible(
  job: WorkerJob,
  apiKey: string
): Promise<{ text: string; usage: WorkerUsage }> {
  const usage: WorkerUsage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  const baseUrl = job.apiBaseUrl || 'https://api.openai.com/v1';
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  const tools = buildToolDeclarations(job.canMutateWorkspace).map((t) => ({
    type: 'function',
    function: t,
  }));

  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: job.systemPrompt },
    {
      role: 'user',
      content:
        `${job.userPrompt}\n\nWhen finished, return ONLY a single valid JSON object matching this schema:\n` +
        JSON.stringify(job.jsonSchema, null, 2),
    },
  ];

  for (let turn = 0; turn < job.maxTurns; turn++) {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: job.model,
        messages,
        tools,
      }),
    });

    if (!response.ok) {
      throw new Error(`OpenAI-compatible API HTTP ${response.status}: ${await response.text()}`);
    }

    const data = (await response.json()) as {
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };
    if (data.usage) {
      const p = data.usage.prompt_tokens ?? 0;
      const c = data.usage.completion_tokens ?? 0;
      usage.input_tokens += p;
      usage.output_tokens += c;
      usage.total_tokens += data.usage.total_tokens ?? p + c;
    }

    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error('Empty response from OpenAI-compatible API.');

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      return { text: (msg.content ?? '').trim(), usage };
    }

    messages.push(msg);
    for (const tc of msg.tool_calls) {
      const parsedArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
      const toolOutput = executeTool(tc.function.name, parsedArgs, job.canMutateWorkspace);
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: toolOutput,
      });
    }
  }

  throw new Error(`OpenAI-compatible worker reached maxTurns (${job.maxTurns}).`);
}

async function runAnthropic(
  job: WorkerJob,
  apiKey: string
): Promise<{ text: string; usage: WorkerUsage }> {
  const usage: WorkerUsage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  const baseUrl = job.apiBaseUrl || 'https://api.anthropic.com/v1';
  const url = `${baseUrl.replace(/\/$/, '')}/messages`;
  const tools = buildToolDeclarations(job.canMutateWorkspace).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));

  const messages: Array<Record<string, unknown>> = [
    {
      role: 'user',
      content:
        `${job.userPrompt}\n\nWhen finished, return ONLY a single valid JSON object matching this schema:\n` +
        JSON.stringify(job.jsonSchema, null, 2),
    },
  ];

  for (let turn = 0; turn < job.maxTurns; turn++) {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: job.model,
        max_tokens: 8192,
        system: job.systemPrompt,
        messages,
        tools,
      }),
    });

    if (!response.ok) {
      throw new Error(`Anthropic API HTTP ${response.status}: ${await response.text()}`);
    }

    const data = (await response.json()) as {
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
      };
      content: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
    };
    if (data.usage) {
      const p = data.usage.input_tokens ?? 0;
      const c = data.usage.output_tokens ?? 0;
      usage.input_tokens += p;
      usage.output_tokens += c;
      usage.total_tokens += p + c;
    }

    const toolUses = data.content.filter((b) => b.type === 'tool_use');
    if (toolUses.length === 0) {
      return {
        text: data.content
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('\n')
          .trim(),
        usage,
      };
    }

    messages.push({ role: 'assistant', content: data.content });
    messages.push({
      role: 'user',
      content: toolUses.map((tu) => ({
        type: 'tool_result',
        tool_use_id: tu.id,
        content: executeTool(tu.name!, tu.input ?? {}, job.canMutateWorkspace),
      })),
    });
  }

  throw new Error(`Anthropic worker reached maxTurns (${job.maxTurns}).`);
}

async function main(): Promise<void> {
  const jobPath = process.argv[2];
  if (!jobPath) {
    throw new Error('Usage: sandbox-api-worker.js <job-json-path>');
  }
  const job = JSON.parse(readFileSync(resolveSafePath(jobPath), 'utf8')) as WorkerJob;
  const apiKey = process.env[job.apiKeyEnvVar];
  if (!apiKey) {
    throw new Error(
      `Missing API credential env var "${job.apiKeyEnvVar}" inside sandbox. ` +
        `Configure it ONCE via "sbx secret set <name>" or set ${job.apiKeyEnvVar}.`
    );
  }

  let res: { text: string; usage: WorkerUsage };
  if (job.provider === 'gemini') {
    res = await runGemini(job, apiKey);
  } else if (job.provider === 'anthropic') {
    res = await runAnthropic(job, apiKey);
  } else {
    res = await runOpenAICompatible(job, apiKey);
  }

  process.stdout.write(
    JSON.stringify({
      status: 'SUCCESS',
      structured_output: res.text,
      usage: res.usage,
    })
  );
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
