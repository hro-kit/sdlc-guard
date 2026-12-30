import type {
  RoleConfig,
  StaffConfig,
  StaffRole,
  TokenUsage,
} from '@hro-kit/schemas';

export interface RoleInvocationRequest {
  runId: string;
  role: StaffRole;
  roleConfig: RoleConfig;
  workspaceRoot: string;
  systemPrompt: string;
  userPrompt: string;
  schemaRelativePath: string;
  jsonSchema: Record<string, unknown>;
}

export interface RoleInvocationResult {
  rawOutput: string;
  parsedJson: unknown;
  modelUsed: string;
  durationMs: number;
  stderr: string;
}

export interface AgentRuntime {
  readonly mode: StaffConfig['auth']['mode'];
  invokeRole(request: RoleInvocationRequest): Promise<RoleInvocationResult>;
  listAvailableModels(workspaceRoot: string): Promise<string>;
}

/**
 * Extracts a JSON object from CLI/LLM output, handling:
 * 1. Direct JSON object
 * 2. Wrapper envelopes from `agy --output-format json`, `claude -p --output-format json`,
 *    `gemini -p --output-format json`, `cursor-agent -p --output-format json`, and `api-gateway`
 * 3. NDJSON / JSONL event streams (`codex exec --json`, `opencode run --format json`,
 *    `copilot -p --output-format json`, `stream-json`)
 * 4. Markdown fenced ```json ... ``` blocks
 */
export function extractStructuredJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Agent produced empty output; expected structured JSON.');
  }

  const direct = tryParseJson(trimmed);
  if (direct !== undefined) {
    return unwrapEnvelope(direct);
  }

  const ndjsonResult = tryExtractFromNdjson(trimmed);
  if (ndjsonResult !== undefined) {
    return ndjsonResult;
  }

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    const fenced = tryParseJson(fenceMatch[1].trim());
    if (fenced !== undefined) {
      return unwrapEnvelope(fenced);
    }
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const sliced = tryParseJson(trimmed.slice(firstBrace, lastBrace + 1));
    if (sliced !== undefined) {
      return unwrapEnvelope(sliced);
    }
  }

  throw new Error(
    `Could not parse structured JSON from agent output. Preview:\n${trimmed.slice(0, 600)}`
  );
}

function parseEnvelopeObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let candidate: unknown = tryParseJson(trimmed);
  if (candidate === undefined) {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      candidate = tryParseJson(trimmed.slice(firstBrace, lastBrace + 1));
    }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return undefined;
  }
  return candidate as Record<string, unknown>;
}

export function extractEnvelopeTokenUsage(raw: string): TokenUsage | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const direct = tryParseJson(trimmed);
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    return extractUsageFromObject(direct as Record<string, unknown>);
  }

  const ndjsonEvents = parseNdjsonEvents(trimmed);
  if (ndjsonEvents.length > 0) {
    let promptSum = 0;
    let completionSum = 0;
    let totalSum = 0;
    let sawPrompt = false;
    let sawCompletion = false;
    let sawTotal = false;

    for (const ev of ndjsonEvents) {
      const u = extractUsageFromObject(ev);
      if (!u) continue;
      if (u.promptTokens !== undefined) {
        promptSum += u.promptTokens;
        sawPrompt = true;
      }
      if (u.completionTokens !== undefined) {
        completionSum += u.completionTokens;
        sawCompletion = true;
      }
      if (u.totalTokens !== undefined) {
        totalSum += u.totalTokens;
        sawTotal = true;
      }
    }

    if (sawPrompt || sawCompletion || sawTotal) {
      return {
        ...(sawPrompt ? { promptTokens: promptSum } : {}),
        ...(sawCompletion ? { completionTokens: completionSum } : {}),
        ...(sawTotal
          ? { totalTokens: totalSum }
          : sawPrompt || sawCompletion
            ? { totalTokens: promptSum + completionSum }
            : {}),
      };
    }
  }

  const obj = parseEnvelopeObject(trimmed);
  if (!obj) return undefined;
  return extractUsageFromObject(obj);
}

export function extractEnvelopeCostUsd(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const direct = tryParseJson(trimmed);
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    return extractCostFromObject(direct as Record<string, unknown>);
  }

  const ndjsonEvents = parseNdjsonEvents(trimmed);
  if (ndjsonEvents.length > 0) {
    let totalCost = 0;
    let sawCost = false;
    for (const ev of ndjsonEvents) {
      const c = extractCostFromObject(ev);
      if (c !== undefined) {
        totalCost += c;
        sawCost = true;
      }
    }
    if (sawCost) {
      return Math.round(totalCost * 1_000_000) / 1_000_000;
    }
  }

  const obj = parseEnvelopeObject(trimmed);
  if (!obj) return undefined;
  return extractCostFromObject(obj);
}

function extractCostFromObject(obj: Record<string, unknown>): number | undefined {
  const cost = obj.total_cost_usd ?? obj.cost_usd ?? obj.costUsd;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
    return cost;
  }
  if (obj.part && typeof obj.part === 'object' && !Array.isArray(obj.part)) {
    const partCost = (obj.part as Record<string, unknown>).cost;
    if (typeof partCost === 'number' && Number.isFinite(partCost) && partCost >= 0) {
      return partCost;
    }
  }
  return undefined;
}

function extractUsageFromObject(obj: Record<string, unknown>): TokenUsage | undefined {
  const usageRaw = obj.usage ?? obj.usageMetadata;
  if (usageRaw && typeof usageRaw === 'object' && !Array.isArray(usageRaw)) {
    const parsed = parseTokenUsageRecord(usageRaw as Record<string, unknown>);
    if (parsed) return parsed;
  }

  // OpenCode `step_finish`: { type: "step_finish", part: { tokens: { input, output } } }
  if (obj.part && typeof obj.part === 'object' && !Array.isArray(obj.part)) {
    const part = obj.part as Record<string, unknown>;
    if (part.tokens && typeof part.tokens === 'object' && !Array.isArray(part.tokens)) {
      const parsed = parseTokenUsageRecord(part.tokens as Record<string, unknown>);
      if (parsed) return parsed;
    }
  }

  // Gemini CLI `--output-format json`: { stats: { models: { "<model>": { tokens: { prompt, candidates, total } } } } }
  if (obj.stats && typeof obj.stats === 'object' && !Array.isArray(obj.stats)) {
    const stats = obj.stats as Record<string, unknown>;
    if (stats.models && typeof stats.models === 'object' && !Array.isArray(stats.models)) {
      let promptSum = 0;
      let completionSum = 0;
      let totalSum = 0;
      let found = false;
      for (const modelEntry of Object.values(stats.models as Record<string, unknown>)) {
        if (!modelEntry || typeof modelEntry !== 'object' || Array.isArray(modelEntry)) {
          continue;
        }
        const tokens = (modelEntry as Record<string, unknown>).tokens;
        if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) {
          continue;
        }
        const parsed = parseTokenUsageRecord(tokens as Record<string, unknown>);
        if (!parsed) continue;
        found = true;
        promptSum += parsed.promptTokens ?? 0;
        completionSum += parsed.completionTokens ?? 0;
        totalSum +=
          parsed.totalTokens ??
          (parsed.promptTokens ?? 0) + (parsed.completionTokens ?? 0);
      }
      if (found) {
        return {
          promptTokens: promptSum,
          completionTokens: completionSum,
          totalTokens: totalSum,
        };
      }
    }
  }

  return undefined;
}

function parseTokenUsageRecord(u: Record<string, unknown>): TokenUsage | undefined {
  const promptTokens = asNonNegativeInt(
    u.input_tokens ??
      u.prompt_tokens ??
      u.promptTokens ??
      u.promptTokenCount ??
      u.input ??
      u.prompt
  );
  const completionTokens = asNonNegativeInt(
    u.output_tokens ??
      u.completion_tokens ??
      u.completionTokens ??
      u.candidatesTokenCount ??
      u.output ??
      u.candidates
  );
  const totalTokens =
    asNonNegativeInt(u.total_tokens ?? u.totalTokens ?? u.totalTokenCount ?? u.total) ??
    (promptTokens !== undefined || completionTokens !== undefined
      ? (promptTokens ?? 0) + (completionTokens ?? 0)
      : undefined);

  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function asNonNegativeInt(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
    return Math.round(val);
  }
  return undefined;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseNdjsonEvents(text: string): Array<Record<string, unknown>> {
  const lines = text.split(/\r?\n/);
  const events: Array<Record<string, unknown>> = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    const parsed = tryParseJson(line);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      events.push(parsed as Record<string, unknown>);
    }
  }
  return events;
}

function tryExtractFromNdjson(trimmed: string): unknown {
  const events = parseNdjsonEvents(trimmed);
  if (events.length === 0) return undefined;

  const streamedTextParts: string[] = [];
  const candidateTexts: string[] = [];
  let lastErrorMessage: string | undefined;

  for (const ev of events) {
    if (ev.type === 'error' || ev.type === 'turn.failed' || ev.is_error === true) {
      const errObj =
        ev.error && typeof ev.error === 'object' && !Array.isArray(ev.error)
          ? (ev.error as Record<string, unknown>)
          : undefined;
      const msg =
        (typeof ev.message === 'string' && ev.message) ||
        (typeof ev.error === 'string' && ev.error) ||
        (typeof errObj?.message === 'string' && errObj.message) ||
        (typeof ev.result === 'string' && ev.result) ||
        undefined;
      if (msg) {
        lastErrorMessage = msg;
      }
    }

    if ('structured_output' in ev && ev.structured_output !== undefined && ev.structured_output !== null) {
      const inner = ev.structured_output;
      if (typeof inner === 'string') {
        const parsedInner = parseJsonOrFenced(inner);
        if (parsedInner !== undefined) return parsedInner;
      } else if (typeof inner === 'object') {
        return inner;
      }
    }

    // Codex `codex exec --json`:
    // {"type":"item.completed","item":{"id":"...","type":"agent_message","text":"..."}}
    if (ev.item && typeof ev.item === 'object' && !Array.isArray(ev.item)) {
      const item = ev.item as Record<string, unknown>;
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (itemType === 'agent_message' || itemType === 'message' || itemType === 'assistant_message') {
        if (typeof item.text === 'string' && item.text.trim().length > 0) {
          candidateTexts.push(item.text);
        } else if (typeof item.content === 'string' && item.content.trim().length > 0) {
          candidateTexts.push(item.content);
        } else if (Array.isArray(item.content)) {
          const joined = item.content
            .map((part) => {
              if (typeof part === 'string') return part;
              if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
                return String((part as Record<string, unknown>).text);
              }
              return '';
            })
            .join('');
          if (joined.trim().length > 0) {
            candidateTexts.push(joined);
          }
        }
      }
    }

    // OpenCode `opencode run --format json`:
    // {"type":"text","part":{"type":"text","text":"..."}}
    if (ev.part && typeof ev.part === 'object' && !Array.isArray(ev.part)) {
      const part = ev.part as Record<string, unknown>;
      if (typeof part.text === 'string' && part.text.length > 0) {
        streamedTextParts.push(part.text);
        candidateTexts.push(part.text);
      }
    }

    // Generic NDJSON envelope events (Claude `stream-json`, Copilot, Cursor, Gemini `stream-json`)
    for (const key of ['result', 'response', 'output', 'text', 'content']) {
      const val = ev[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        candidateTexts.push(val);
        if (ev.type === 'text' || ev.type === 'message' || ev.type === 'assistant') {
          streamedTextParts.push(val);
        }
      } else if (val && typeof val === 'object' && !Array.isArray(val) && key === 'result') {
        return val;
      }
    }

    if (ev.message && typeof ev.message === 'object' && !Array.isArray(ev.message)) {
      const msg = ev.message as Record<string, unknown>;
      if (typeof msg.content === 'string' && msg.content.trim().length > 0) {
        candidateTexts.push(msg.content);
      } else if (Array.isArray(msg.content)) {
        const joined = msg.content
          .map((c) =>
            c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string'
              ? String((c as Record<string, unknown>).text)
              : ''
          )
          .join('');
        if (joined.trim().length > 0) {
          candidateTexts.push(joined);
        }
      }
    }
  }

  for (let i = candidateTexts.length - 1; i >= 0; i--) {
    const parsed = parseJsonOrFenced(candidateTexts[i]!);
    if (parsed !== undefined) {
      return parsed;
    }
  }

  if (streamedTextParts.length > 1) {
    const combined = parseJsonOrFenced(streamedTextParts.join(''));
    if (combined !== undefined) {
      return combined;
    }
  }

  if (lastErrorMessage) {
    throw new Error(`CLI harness returned an error event: ${lastErrorMessage}`);
  }

  return undefined;
}

function unwrapEnvelope(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const obj = value as Record<string, unknown>;

  if (obj.status === 'ERROR' && typeof obj.error === 'string' && obj.error.trim().length > 0) {
    throw new Error(`Antigravity CLI returned an error: ${obj.error}`);
  }

  if (obj.is_error === true) {
    const errorDetail =
      typeof obj.result === 'string' && obj.result.trim().length > 0
        ? obj.result.trim()
        : typeof obj.error === 'string' && obj.error.trim().length > 0
          ? obj.error.trim()
          : 'Unknown error';
    throw new Error(`Claude Code CLI returned an error: ${errorDetail}`);
  }

  if (obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)) {
    const errMsg = (obj.error as Record<string, unknown>).message;
    if (
      typeof errMsg === 'string' &&
      errMsg.trim().length > 0 &&
      !('response' in obj) &&
      !('structured_output' in obj)
    ) {
      throw new Error(`CLI harness returned an error: ${errMsg}`);
    }
  }

  // `agy --output-format json --json-schema ...` and `claude -p --output-format json --json-schema ...`
  // wrap the schema-validated object under `structured_output` alongside envelope metadata keys
  // (`conversation_id` / `session_id`, `status` / `subtype`, `total_cost_usd`, `usage`, etc.).
  if ('structured_output' in obj && obj.structured_output !== undefined && obj.structured_output !== null) {
    const inner = obj.structured_output;
    if (typeof inner === 'string') {
      const parsedInner = parseJsonOrFenced(inner);
      if (parsedInner !== undefined) {
        return parsedInner;
      }
    } else if (typeof inner === 'object') {
      return inner;
    }
  }

  const looksLikeCliEnvelope =
    'conversation_id' in obj ||
    'session_id' in obj ||
    'subtype' in obj ||
    'total_cost_usd' in obj ||
    'is_error' in obj ||
    'permission_denials' in obj ||
    'status' in obj ||
    'usage' in obj ||
    'stats' in obj ||
    'duration_seconds' in obj ||
    'duration_ms' in obj ||
    Object.keys(obj).length <= 10;

  if (looksLikeCliEnvelope) {
    for (const key of ['result', 'response', 'output', 'text', 'content']) {
      if (key in obj) {
        const inner = obj[key];
        if (typeof inner === 'string') {
          const parsedInner = parseJsonOrFenced(inner);
          if (parsedInner !== undefined) {
            return parsedInner;
          }
        } else if (inner && typeof inner === 'object') {
          return inner;
        }
      }
    }

    if (Array.isArray(obj.denied_actions) && obj.denied_actions.length > 0) {
      throw new Error(
        `Agent turn stopped because headless mode denied tool action(s): ${JSON.stringify(obj.denied_actions)}`
      );
    }

    if (Array.isArray(obj.permission_denials) && obj.permission_denials.length > 0) {
      throw new Error(
        `Agent turn stopped because headless mode denied tool action(s): ${JSON.stringify(obj.permission_denials)}`
      );
    }
  }

  return value;
}

function parseJsonOrFenced(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  const direct = tryParseJson(trimmed);
  if (direct !== undefined) {
    return direct;
  }

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    const parsedFence = tryParseJson(fenceMatch[1].trim());
    if (parsedFence !== undefined) {
      return parsedFence;
    }
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return tryParseJson(trimmed.slice(firstBrace, lastBrace + 1));
  }

  return undefined;
}
