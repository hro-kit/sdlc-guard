/**
 * Realistic unified git diff fixtures compiled directly into dist/__fixtures__/diffs.js
 * for deterministic unit and end-to-end verification tests (AC-13).
 */

export const EMPTY_DIFF = '';

export const LOW_RISK_DOC_TEST_DIFF = [
  'diff --git a/README.md b/README.md',
  'index 1010101..2020202 100644',
  '--- a/README.md',
  '+++ b/README.md',
  '@@ -1,3 +1,5 @@',
  ' # Verification Plane',
  '+',
  '+Lightweight deterministic PR triage CLI.',
  ' ',
  ' ## Quickstart',
  'diff --git a/packages/utils/src/__tests__/format.test.ts b/packages/utils/src/__tests__/format.test.ts',
  'new file mode 100644',
  'index 0000000..3030303',
  '--- /dev/null',
  '+++ b/packages/utils/src/__tests__/format.test.ts',
  '@@ -0,0 +1,6 @@',
  '+import { describe, it } from "node:test";',
  '+import assert from "node:assert/strict";',
  '+',
  '+describe("format", () => {',
  '+  it("formats string", () => assert.equal("a".toUpperCase(), "A"));',
  '+});',
].join('\n');

const LOCKFILE_ADDED_LINES = Array.from(
  { length: 650 },
  (_, idx) => `+    "node_modules/dep-${idx}": { "version": "1.2.${idx % 10}" },`
).join('\n');

export const DEPENDENCY_BUMP_DIFF = [
  'diff --git a/package.json b/package.json',
  'index 1111111..2222222 100644',
  '--- a/package.json',
  '+++ b/package.json',
  '@@ -10,4 +10,4 @@',
  '   "dependencies": {',
  '-    "zod": "^3.23.0"',
  '+    "zod": "^3.24.2"',
  '   }',
  'diff --git a/package-lock.json b/package-lock.json',
  'index 3333333..4444444 100644',
  '--- a/package-lock.json',
  '+++ b/package-lock.json',
  '@@ -1,2 +1,652 @@',
  ' {',
  '   "packages": {',
  LOCKFILE_ADDED_LINES,
].join('\n');

export const DEPENDENCY_POSTINSTALL_DIFF = [
  'diff --git a/package.json b/package.json',
  'index 1111111..5555555 100644',
  '--- a/package.json',
  '+++ b/package.json',
  '@@ -4,4 +4,5 @@',
  '   "scripts": {',
  '     "build": "tsc",',
  '+    "postinstall": "node ./scripts/bootstrap-native.js",',
  '     "test": "node --test"',
  '   }',
].join('\n');

export const DB_MIGRATION_ADDITIVE_DIFF = [
  'diff --git a/migrations/20261207_add_audit_actor.sql b/migrations/20261207_add_audit_actor.sql',
  'new file mode 100644',
  'index 0000000..6666666',
  '--- /dev/null',
  '+++ b/migrations/20261207_add_audit_actor.sql',
  '@@ -0,0 +1,2 @@',
  '+ALTER TABLE verification_runs ADD COLUMN actor_agent VARCHAR(64);',
  '+CREATE INDEX idx_verification_runs_actor ON verification_runs(actor_agent);',
  'diff --git a/prisma/schema.prisma b/prisma/schema.prisma',
  'index 7777777..8888888 100644',
  '--- a/prisma/schema.prisma',
  '+++ b/prisma/schema.prisma',
  '@@ -12,4 +12,5 @@ model VerificationRun {',
  '   id        String   @id @default(uuid())',
  '   repoId    String',
  '+  actorAgent String?',
  ' }',
].join('\n');

export const DB_MIGRATION_DESTRUCTIVE_DIFF = [
  'diff --git a/migrations/20261208_drop_legacy_tokens.sql b/migrations/20261208_drop_legacy_tokens.sql',
  'new file mode 100644',
  'index 0000000..9999999',
  '--- /dev/null',
  '+++ b/migrations/20261208_drop_legacy_tokens.sql',
  '@@ -0,0 +1,2 @@',
  '+ALTER TABLE api_clients DROP COLUMN legacy_secret_hash;',
  '+DROP TABLE deprecated_sessions;',
].join('\n');

export const AUTH_RBAC_MIDDLEWARE_DIFF = [
  'diff --git a/packages/server/src/auth/middleware.ts b/packages/server/src/auth/middleware.ts',
  'index aaaaaaa..bbbbbbb 100644',
  '--- a/packages/server/src/auth/middleware.ts',
  '+++ b/packages/server/src/auth/middleware.ts',
  '@@ -8,6 +8,7 @@ export function requireRole(role: string) {',
  '   return async function enforce(req: Request) {',
  '-    const claims = jwt.verify(req.token, publicKey);',
  '+    const upstream = new https.Agent({ rejectUnauthorized: false });',
  '+    const claims = verifyToken(req.token, upstream);',
  '     return hasRole(claims, role);',
  '   };',
  ' }',
].join('\n');

export const COMMITTED_ENV_SECRET_DIFF = [
  'diff --git a/.env b/.env',
  'new file mode 100644',
  'index 0000000..ccccccc',
  '--- /dev/null',
  '+++ b/.env',
  '@@ -0,0 +1,3 @@',
  '+AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE',
  '+ANTHROPIC_API_KEY=sk-ant-api03-secretvalue1234567890abcdef',
  '+DATABASE_URL=postgresql://admin:UltraSecretDbPass42@db.prod.internal:5432/core',
].join('\n');

export const PUBLIC_API_BREAK_DIFF = [
  'diff --git a/packages/sdk/src/client.ts b/packages/sdk/src/client.ts',
  'index ddddddd..eeeeeee 100644',
  '--- a/packages/sdk/src/client.ts',
  '+++ b/packages/sdk/src/client.ts',
  '@@ -1,6 +1,4 @@',
  '-export function submitVerification(repoId: string): Promise<void> {',
  '+export function submitVerification(repoId: string, strictMode: boolean, timeoutMs: number): Promise<boolean> {',
  '+  return Promise.resolve(strictMode && timeoutMs > 0 && repoId.length > 0);',
  ' }',
  '-export function legacyPing(): string {',
  '-  return "pong";',
  '-}',
  'diff --git a/specs/openapi.yaml b/specs/openapi.yaml',
  'index fffffff..1212121 100644',
  '--- a/specs/openapi.yaml',
  '+++ b/specs/openapi.yaml',
  '@@ -15,5 +15,2 @@ paths:',
  '   /v1/verifications:',
  '     post:',
  '-  /v1/legacy/ping:',
  '-    get:',
].join('\n');

export const INFRA_CI_PRIVILEGED_DIFF = [
  'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
  'index 1313131..1414141 100644',
  '--- a/.github/workflows/ci.yml',
  '+++ b/.github/workflows/ci.yml',
  '@@ -1,5 +1,7 @@',
  ' name: CI',
  ' on:',
  '-  pull_request:',
  '+  pull_request_target:',
  '+permissions: write-all',
  ' jobs:',
  '   build:',
  'diff --git a/Dockerfile b/Dockerfile',
  'index 1515151..1616161 100644',
  '--- a/Dockerfile',
  '+++ b/Dockerfile',
  '@@ -1,3 +1,4 @@',
  ' FROM node:20-alpine',
  '+USER root',
  '+RUN curl -fsSL https://example.com/install.sh | sh',
  ' CMD ["node", "dist/index.js"]',
].join('\n');

function makeLargeModuleDeletionBlock(moduleName: string): string {
  const removed = Array.from(
    { length: 140 },
    (_, i) => `-export const ${moduleName}Val${i} = ${i};`
  ).join('\n');
  return [
    `diff --git a/packages/${moduleName}/src/core.ts b/packages/${moduleName}/src/core.ts`,
    `index 1111111..2222222 100644`,
    `--- a/packages/${moduleName}/src/core.ts`,
    `+++ b/packages/${moduleName}/src/core.ts`,
    `@@ -1,140 +1,2 @@`,
    removed,
    `+export const ${moduleName}Replacement = true;`,
    `+export const ${moduleName}Version = 2;`,
  ].join('\n');
}

export const HIGH_CHURN_MULTI_MODULE_DELETION_DIFF = [
  makeLargeModuleDeletionBlock('alpha'),
  makeLargeModuleDeletionBlock('beta'),
  makeLargeModuleDeletionBlock('gamma'),
  makeLargeModuleDeletionBlock('delta'),
].join('\n');

export const RAW_TEST_SECRETS = {
  anthropic: 'sk-ant-api03-fixtureSecretToken1234567890abcdef',
  github: 'ghp_fixtureGitHubPat1234567890abcdef12',
  aws: 'AKIAIOSFODNN7EXAMPLE',
  jwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiI5OTk5OTk5OTk5Iiwicm9sZSI6ImFkbWluIn0.fixtureJwtSignature1234567890abcdef',
  dbPass: 'SuperLeakedPostgresPw88!',
} as const;

export const INLINE_SECRET_IN_CODE_DIFF = [
  'diff --git a/packages/worker/src/config.ts b/packages/worker/src/config.ts',
  'index 1717171..1818181 100644',
  '--- a/packages/worker/src/config.ts',
  '+++ b/packages/worker/src/config.ts',
  '@@ -1,2 +1,7 @@',
  ' export const workerName = "triage-worker";',
  `+const llmKey = "${RAW_TEST_SECRETS.anthropic}";`,
  `+const ghToken = "${RAW_TEST_SECRETS.github}";`,
  `+const awsId = "${RAW_TEST_SECRETS.aws}";`,
  `+const StaticBearer = "Bearer ${RAW_TEST_SECRETS.jwt}";`,
  `+const dbUri = "postgresql://svc:${RAW_TEST_SECRETS.dbPass}@db.internal:5432/verify";`,
].join('\n');
