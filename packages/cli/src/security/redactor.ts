import { normalizeRepoPath } from '../engine/glob.js';
import type {
  ParsedFileDiff,
  PrivacyMode,
  RiskFlag,
  VerifyPolicyConfig,
} from '../types.js';

const SAFE_ENV_TEMPLATE_BASENAMES: ReadonlySet<string> = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
]);

const SENSITIVE_EXACT_BASENAMES: ReadonlySet<string> = new Set([
  '.env',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  '.npmrc',
  '.pypirc',
  '.netrc',
  'credentials',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
]);

const SENSITIVE_EXTENSIONS: readonly string[] = [
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
];

const MAX_LINE_SCAN_CHARS = 4096;

/**
 * Determines whether a repository file path represents a sensitive secret/credential file
 * whose raw hunk contents must NEVER be emitted in any privacy mode.
 */
export function isSensitiveFilePath(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath).toLowerCase();
  if (normalized.length === 0 || normalized === '<aggregate>') {
    return false;
  }

  const slashIdx = normalized.lastIndexOf('/');
  const basename = slashIdx === -1 ? normalized : normalized.slice(slashIdx + 1);

  if (SAFE_ENV_TEMPLATE_BASENAMES.has(basename)) {
    return false;
  }

  if (SENSITIVE_EXACT_BASENAMES.has(basename)) {
    return true;
  }

  if (basename.startsWith('.env.')) {
    return true;
  }

  for (const ext of SENSITIVE_EXTENSIONS) {
    if (basename.endsWith(ext)) {
      return true;
    }
  }

  if (basename.endsWith('.json') && basename.includes('service-account')) {
    return true;
  }

  return false;
}

// ReDoS-safe token patterns (linear time, no nested quantifiers)
const PEM_FULL_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g;

const PEM_PARTIAL_HEADER_RE =
  /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----(?:\r?\n[+ -]?[A-Za-z0-9+/=]{16,})*/g;

const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

const URI_CREDENTIALS_RE =
  /((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?):\/\/[^:\s/@'"]+:)[^@\s/'"]+(@)/gi;

const SPECIFIC_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\bpypi-[A-Za-z0-9_-]{20,}\b/g,
];

const AUTH_HEADER_RE =
  /(\bAuthorization\s*[:=]\s*['"]?(?:Bearer|Basic|Token)\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

const BEARER_TOKEN_RE = /(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/g;

const QUOTED_SECRET_ASSIGNMENT_RE =
  /(['"]?\b[A-Za-z0-9_]{0,64}(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CLIENT_SECRET|ACCESS_KEY)[A-Za-z0-9_]{0,64}\b['"]?)(\s*[=:]\s*)(['"])(?!\[REDACTED\])([^'"\r\n]{6,})\3/gi;

const UNQUOTED_SECRET_ASSIGNMENT_RE =
  /\b([A-Za-z0-9_]{0,64}(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CLIENT_SECRET|ACCESS_KEY)[A-Za-z0-9_]{0,64})(\s*[=:]\s*)(?!\[REDACTED\])([^\s'",`;#{}[\]()]{6,})/gi;

const NON_SECRET_VALUE_KEYWORDS: ReadonlySet<string> = new Set([
  'string',
  'number',
  'boolean',
  'unknown',
  'object',
  'undefined',
  'null',
  'true',
  'false',
  'required',
  'optional',
  'readonly',
]);

const NON_SECRET_IDENTIFIER_PATTERNS: readonly RegExp[] = [
  /tokens$/i,
  /tokenusage/i,
  /tokencount/i,
  /secretname$/i,
];

function isNonSecretIdentifierKey(rawKeyPart: string): boolean {
  const cleaned = rawKeyPart.replace(/^['"]|['"]$/g, '').trim();
  return NON_SECRET_IDENTIFIER_PATTERNS.some((re) => re.test(cleaned));
}

function isBenignCodeReference(rawValue: string): boolean {
  const lower = rawValue.toLowerCase();
  if (NON_SECRET_VALUE_KEYWORDS.has(lower)) {
    return true;
  }
  if (
    lower.startsWith('process.env') ||
    lower.startsWith('import.meta.env') ||
    lower.startsWith('os.environ') ||
    lower.startsWith('os.getenv') ||
    lower.startsWith('env.') ||
    lower.startsWith('z.') ||
    lower.startsWith('${') ||
    lower.startsWith('$')
  ) {
    return true;
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*Schema(?:\.[A-Za-z0-9_]+)*$/.test(rawValue)) {
    return true;
  }
  if (rawValue.startsWith('<') && rawValue.endsWith('>')) {
    return true;
  }
  return false;
}

function redactLineAssignments(line: string): string {
  const scanSlice =
    line.length > MAX_LINE_SCAN_CHARS
      ? line.slice(0, MAX_LINE_SCAN_CHARS)
      : line;
  const tail =
    line.length > MAX_LINE_SCAN_CHARS ? line.slice(MAX_LINE_SCAN_CHARS) : '';

  let out = scanSlice.replace(
    QUOTED_SECRET_ASSIGNMENT_RE,
    (full, keyPart: string, sep: string, quote: string, val: string) => {
      if (isNonSecretIdentifierKey(keyPart) || isBenignCodeReference(val.trim())) {
        return full;
      }
      return `${keyPart}${sep}${quote}[REDACTED]${quote}`;
    }
  );

  out = out.replace(
    UNQUOTED_SECRET_ASSIGNMENT_RE,
    (full, keyPart: string, sep: string, val: string, offset: number, source: string) => {
      if (isNonSecretIdentifierKey(keyPart) || isBenignCodeReference(val)) {
        return full;
      }
      // Avoid matching function call expressions like `const token = extractToken(...)`
      const nextChar = source[offset + full.length];
      if (nextChar === '(') {
        return full;
      }
      // Avoid matching TypeScript type annotations like `authToken: AuthTokenType` or `ReadonlySet<string>`
      if (
        sep.includes(':') &&
        /^[A-Z][A-Za-z0-9_]*(?:<[A-Za-z0-9_.,<>|&?]+>?)?(?:\[\])?$/.test(val)
      ) {
        return full;
      }
      return `${keyPart}${sep}[REDACTED]`;
    }
  );

  return out + tail;
}

/**
 * Deterministically scrubs common secret patterns (private keys, JWTs, Bearer headers,
 * cloud/LLM/SCM tokens, URI passwords, and secret assignments) from arbitrary text.
 */
export function redactSecrets(input: string): string {
  if (input.length === 0) {
    return input;
  }

  let out = input.replace(PEM_FULL_BLOCK_RE, '[REDACTED]');
  out = out.replace(PEM_PARTIAL_HEADER_RE, '[REDACTED]');
  out = out.replace(JWT_RE, '[REDACTED]');
  out = out.replace(URI_CREDENTIALS_RE, '$1[REDACTED]$2');

  for (const tokenRe of SPECIFIC_TOKEN_PATTERNS) {
    tokenRe.lastIndex = 0;
    out = out.replace(tokenRe, '[REDACTED]');
  }

  out = out.replace(AUTH_HEADER_RE, '$1[REDACTED]');
  out = out.replace(BEARER_TOKEN_RE, '$1[REDACTED]');

  const lines = out.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line !== undefined) {
      lines[i] = redactLineAssignments(line);
    }
  }

  return lines.join('\n');
}

/**
 * Returns true if `input` matches at least one recognized secret pattern.
 */
export function containsSecretPattern(input: string): boolean {
  if (input.length === 0) {
    return false;
  }
  return redactSecrets(input) !== input;
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

/**
 * Strips ANSI terminal color and cursor escape sequences.
 */
export function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, '');
}

function truncateHead(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const suffix = '\n...[truncated]';
  if (maxChars <= suffix.length) {
    return text.slice(0, maxChars);
  }
  return text.slice(0, maxChars - suffix.length) + suffix;
}

function truncateTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const prefix = '...[truncated]\n';
  if (maxChars <= prefix.length) {
    return text.slice(text.length - maxChars);
  }
  return prefix + text.slice(text.length - (maxChars - prefix.length));
}

/**
 * Builds a secret-redacted, size-bounded hunk preview for a non-sensitive text file.
 * Returns `undefined` for binary files, empty hunks, or sensitive file paths.
 */
export function extractBoundedHunkSnippet(
  file: ParsedFileDiff,
  hunkIndex: number | undefined,
  maxChars: number
): string | undefined {
  if (
    file.isBinary ||
    file.hunks.length === 0 ||
    isSensitiveFilePath(file.filePath)
  ) {
    return undefined;
  }

  const targetHunk = file.hunks[hunkIndex ?? 0] ?? file.hunks[0];
  if (targetHunk === undefined) {
    return undefined;
  }

  const formattedLines: string[] = [targetHunk.header];
  for (const line of targetHunk.lines) {
    const prefix =
      line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
    formattedLines.push(`${prefix}${line.content}`);
  }

  const rawSnippet = formattedLines.join('\n');
  const redacted = redactSecrets(rawSnippet);
  return truncateHead(redacted, maxChars);
}

/**
 * Centralized Privacy Mode Barrier (ADR-003):
 * - `'strict'` mode: omits `hunkSnippet` across EVERY RiskFlag (zero raw source lines emitted).
 * - `'default'` mode: omits `hunkSnippet` on `'low'`/`'medium'` flags and unconditionally on
 *   sensitive file paths (`.env*`, `*.pem`, `*.key`, etc.), while redacting and bounding
 *   `hunkSnippet` on `'high'` and `'critical'` flags.
 */
export function applyPrivacyPolicy(
  flags: readonly RiskFlag[],
  mode: PrivacyMode,
  policy: VerifyPolicyConfig
): RiskFlag[] {
  const maxChars = policy.limits.hunkSnippetMaxChars;

  return flags.map((flag) => {
    const { hunkSnippet, ...baseFlag } = flag;

    if (mode === 'strict') {
      return baseFlag;
    }

    if (
      flag.severity === 'low' ||
      flag.severity === 'medium' ||
      isSensitiveFilePath(flag.filePath) ||
      hunkSnippet === undefined ||
      hunkSnippet.length === 0
    ) {
      return baseFlag;
    }

    const sanitizedSnippet = truncateHead(redactSecrets(hunkSnippet), maxChars);
    return {
      ...baseFlag,
      hunkSnippet: sanitizedSnippet,
    };
  });
}

const ENV_DUMP_SECRET_LINE_RE =
  /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|KEY|CREDENTIAL|AUTH|DATABASE_URL|REDIS_URL|MONGO_URI|CONNECTION_STRING)[A-Za-z0-9_]*\s*=\s*).+$/i;

/**
 * Strips ANSI escapes, scrubs secret-bearing environment variable dump lines and inline tokens,
 * and returns a length-bounded tail (`<= maxChars`), or `undefined` if empty.
 */
export function sanitizeTestOutput(
  raw: string,
  maxChars: number
): string | undefined {
  if (raw.length === 0) {
    return undefined;
  }

  const noAnsi = stripAnsi(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const envScrubbedLines = noAnsi.split('\n').map((line) => {
    const slice =
      line.length > MAX_LINE_SCAN_CHARS
        ? line.slice(0, MAX_LINE_SCAN_CHARS)
        : line;
    const match = ENV_DUMP_SECRET_LINE_RE.exec(slice);
    if (match !== null && match[1] !== undefined) {
      return `${match[1]}[REDACTED]`;
    }
    return line;
  });

  const redacted = redactSecrets(envScrubbedLines.join('\n')).trim();
  if (redacted.length === 0) {
    return undefined;
  }

  return truncateTail(redacted, maxChars);
}
