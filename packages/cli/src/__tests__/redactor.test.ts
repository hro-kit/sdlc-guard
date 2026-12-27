import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPrivacyPolicy,
  containsSecretPattern,
  extractBoundedHunkSnippet,
  isSensitiveFilePath,
  redactSecrets,
  sanitizeTestOutput,
} from '../security/redactor.js';
import { DEFAULT_POLICY_CONFIG } from '../config/policy.js';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import type { RiskFlag } from '../types.js';

describe('Sensitive File Classification', () => {
  it('flags .env, private keys, and credentials while allowing .env.example templates', () => {
    assert.equal(isSensitiveFilePath('.env'), true);
    assert.equal(isSensitiveFilePath('apps/api/.env.production'), true);
    assert.equal(isSensitiveFilePath('certs/server.pem'), true);
    assert.equal(isSensitiveFilePath('keys/private.key'), true);
    assert.equal(isSensitiveFilePath('ssh/id_rsa'), true);
    assert.equal(isSensitiveFilePath('ssh/id_ed25519'), true);
    assert.equal(isSensitiveFilePath('.npmrc'), true);
    assert.equal(isSensitiveFilePath('config/gcp-service-account-prod.json'), true);
    assert.equal(isSensitiveFilePath('config/secrets.yaml'), true);

    assert.equal(isSensitiveFilePath('.env.example'), false);
    assert.equal(isSensitiveFilePath('apps/api/.env.sample'), false);
    assert.equal(isSensitiveFilePath('.env.template'), false);
    assert.equal(isSensitiveFilePath('.env.dist'), false);
    assert.equal(isSensitiveFilePath('src/auth/middleware.ts'), false);
  });
});

describe('Secret Redaction Patterns', () => {
  it('redacts cloud/LLM/SCM tokens, JWTs, PEM keys, DB URIs, and secret assignments', () => {
    const fakeJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const sample = [
      'const anthropic = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456";',
      'const openai = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";',
      'const gh = "ghp_1234567890abcdefghijklmnopqrstuvwx";',
      'const aws = "AKIAIOSFODNN7EXAMPLE";',
      `Authorization: Bearer ${fakeJwt}`,
      'const db = "postgresql://admin:SuperSecretPw99!@db.internal:5432/app";',
      'CLIENT_SECRET="my-oauth-client-secret-value"',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7MhgHcTz6sE2I2yPB',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');

    assert.equal(containsSecretPattern(sample), true);
    const redacted = redactSecrets(sample);

    assert.ok(redacted.includes('[REDACTED]'));
    assert.ok(!redacted.includes('sk-ant-'));
    assert.ok(!redacted.includes('sk-proj-'));
    assert.ok(!redacted.includes('ghp_1234567890'));
    assert.ok(!redacted.includes('AKIAIOSFODNN7EXAMPLE'));
    assert.ok(!redacted.includes('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'));
    assert.ok(!redacted.includes('SuperSecretPw99!'));
    assert.ok(redacted.includes('postgresql://admin:[REDACTED]@db.internal:5432/app'));
    assert.ok(!redacted.includes('my-oauth-client-secret-value'));
    assert.ok(!redacted.includes('MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn'));
  });

  it('does not falsely flag benign TypeScript type annotations, Zod schemas, token counters, or process.env reads', () => {
    const safeCode = [
      'export interface AuthInput { authToken: string; password: AuthPassword; }',
      'const NON_SECRET_VALUE_KEYWORDS: ReadonlySet<string> = new Set();',
      'const secretMap: Record<string, unknown> = {};',
      '// Avoid matching TypeScript type annotations like `authToken: AuthTokenType`',
      'const secret = process.env.JWT_SECRET;',
      'export const TokenUsageSchema = z.object({ promptTokens: z.number(), totalTokens: z.number() });',
      'const tokenUsage = extractEnvelopeTokenUsage(stdout);',
      'const tokens = raw.split("\\0");',
      'const config = { sbxSecretName: "google", tokenUsage: TokenUsageSchema.optional() };',
    ].join('\n');
    assert.equal(containsSecretPattern(safeCode), false);
  });
});

describe('Privacy Mode Barrier & Bounded Snippets', () => {
  it('suppresses snippets on sensitive files even in default mode and bounds maxChars', () => {
    const envDiff = parseUnifiedDiff(
      [
        'diff --git a/.env b/.env',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/.env',
        '@@ -0,0 +1 @@',
        '+API_SECRET=topsecretvalue123',
      ].join('\n')
    );
    const envFile = envDiff.files[0];
    assert.ok(envFile);
    assert.equal(extractBoundedHunkSnippet(envFile, 0, 800), undefined);

    const codeDiff = parseUnifiedDiff(
      [
        'diff --git a/src/auth.ts b/src/auth.ts',
        '--- a/src/auth.ts',
        '+++ b/src/auth.ts',
        '@@ -1,1 +1,2 @@',
        ' export const ok = true;',
        '+const key = "ghp_abcdefghijklmnopqrstuvwxyz123456"; ' + 'x'.repeat(200),
      ].join('\n')
    );
    const codeFile = codeDiff.files[0];
    assert.ok(codeFile);
    const snippet = extractBoundedHunkSnippet(codeFile, 0, 120);
    assert.ok(snippet !== undefined);
    assert.ok(snippet.length <= 120);
    assert.ok(snippet.includes('[REDACTED]'));
    assert.ok(!snippet.includes('ghp_abcdefghijklmnopqrstuvwxyz123456'));
  });

  it('enforces strict vs default privacy mode across low/medium/high/critical flags', () => {
    const flags: RiskFlag[] = [
      {
        ruleId: 'r-low',
        category: 'other',
        severity: 'low',
        filePath: 'README.md',
        summary: 'Low doc edit',
        hunkSnippet: '@@ -1 +1 @@\n+hello',
      },
      {
        ruleId: 'r-med',
        category: 'dependency',
        severity: 'medium',
        filePath: 'package.json',
        summary: 'Dep update',
        hunkSnippet: '@@ -1 +1 @@\n+"zod": "^3.24.2"',
      },
      {
        ruleId: 'r-high',
        category: 'auth-security',
        severity: 'high',
        filePath: 'src/auth.ts',
        summary: 'Auth change',
        hunkSnippet: '@@ -1 +1 @@\n+const tok = "sk-ant-1234567890abcdefghijklmnop";',
      },
      {
        ruleId: 'r-env',
        category: 'auth-security',
        severity: 'critical',
        filePath: '.env.local',
        summary: 'Committed env file',
        hunkSnippet: '@@ -0,0 +1 @@\n+SECRET_KEY=leaked123456',
      },
    ];

    const strictOut = applyPrivacyPolicy(flags, 'strict', DEFAULT_POLICY_CONFIG);
    for (const f of strictOut) {
      assert.equal(f.hunkSnippet, undefined);
      assert.equal('hunkSnippet' in f, false);
    }

    const defaultOut = applyPrivacyPolicy(flags, 'default', DEFAULT_POLICY_CONFIG);
    assert.equal(defaultOut[0]?.hunkSnippet, undefined);
    assert.equal(defaultOut[1]?.hunkSnippet, undefined);
    assert.ok(defaultOut[2]?.hunkSnippet?.includes('[REDACTED]'));
    assert.ok(!defaultOut[2]?.hunkSnippet?.includes('sk-ant-'));
    // Sensitive .env.local must NEVER retain hunkSnippet even at critical severity in default mode
    assert.equal(defaultOut[3]?.hunkSnippet, undefined);
  });
});

describe('Test Output Sanitization', () => {
  it('strips ANSI codes, scrubs secret env dumps & tokens, and truncates tail to maxChars', () => {
    const rawLog = [
      '\u001b[31mFAIL\u001b[39m test/auth.test.ts',
      'DATABASE_URL=postgres://user:mySecretPass@localhost:5432/db',
      'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      'Token leaked: ghp_1234567890abcdefghijklmnopqrstuvwx',
      'AssertionError: expected 200 to equal 401',
    ].join('\n');

    const sanitized = sanitizeTestOutput(rawLog, 4000);
    assert.ok(sanitized !== undefined);
    assert.ok(!sanitized.includes('\u001b'));
    assert.ok(!sanitized.includes('mySecretPass'));
    assert.ok(!sanitized.includes('wJalrXUtnFEMI'));
    assert.ok(!sanitized.includes('ghp_1234567890'));
    assert.ok(sanitized.includes('[REDACTED]'));
    assert.ok(sanitized.includes('AssertionError: expected 200 to equal 401'));

    const truncated = sanitizeTestOutput('line\n'.repeat(100), 80);
    assert.ok(truncated !== undefined);
    assert.ok(truncated.length <= 80);
    assert.ok(truncated.startsWith('...[truncated]\n'));
  });
});
