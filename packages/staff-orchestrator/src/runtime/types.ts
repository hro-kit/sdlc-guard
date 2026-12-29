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
 * 2. Wrapper envelopes from `agy --output-format json` and `claude -p --output-format json`
 *    (e.g. `{ structured_output, result, response, output, text }`)
 * 3. Markdown fenced ```json ... ``` blocks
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
  const obj = parseEnvelopeObject(raw);
  if (!obj) return undefined;
  const usageRaw = obj.usage ?? obj.usageMetadata;
  if (!usageRaw || typeof usageRaw !== 'object' || Array.isArray(usageRaw)) {
    return undefined;
  }
  const u = usageRaw as Record<string, unknown>;
  const promptTokens = asNonNegativeInt(
    u.input_tokens ?? u.prompt_tokens ?? u.promptTokens ?? u.promptTokenCount
  );
  const completionTokens = asNonNegativeInt(
    u.output_tokens ??
      u.completion_tokens ??
      u.completionTokens ??
      u.candidatesTokenCount
  );
  const totalTokens =
    asNonNegativeInt(u.total_tokens ?? u.totalTokens ?? u.totalTokenCount) ??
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

export function extractEnvelopeCostUsd(raw: string): number | undefined {
  const obj = parseEnvelopeObject(raw);
  if (!obj) return undefined;
  const cost = obj.total_cost_usd;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
    return cost;
  }
  return undefined;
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
    'duration_seconds' in obj ||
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
