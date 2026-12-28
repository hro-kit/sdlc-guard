import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import { createDefaultAnalyzerRegistry } from '../ast/index.js';

describe('TypeScript Syntactic AST Analyzer', () => {
  const registry = createDefaultAnalyzerRegistry();

  it('detects breaking exported symbol removals and signature mutations vs additive exports', () => {
    const breakingDiff = parseUnifiedDiff(
      [
        'diff --git a/packages/api/src/users.ts b/packages/api/src/users.ts',
        '--- a/packages/api/src/users.ts',
        '+++ b/packages/api/src/users.ts',
        '@@ -1,4 +1,3 @@',
        '-export function getUser(id: string): Promise<User> {',
        '+export function getUser(id: number, strict: boolean): Promise<User> {',
        '   return db.find(id);',
        ' }',
        '-export const LEGACY_FLAG = true;',
      ].join('\n')
    );

    const signals = registry.analyzeFile(breakingDiff.files[0]!);
    const breaking = signals.find(
      (s) => s.ruleId === 'ast-ts-public-api-breaking'
    );
    assert.ok(breaking);
    assert.equal(breaking.category, 'public-api');
    assert.equal(breaking.severity, 'high');

    const additiveDiff = parseUnifiedDiff(
      [
        'diff --git a/packages/api/src/users.ts b/packages/api/src/users.ts',
        '--- a/packages/api/src/users.ts',
        '+++ b/packages/api/src/users.ts',
        '@@ -1,2 +1,5 @@',
        ' export const VERSION = 1;',
        '+export function listActiveUsers(): string[] {',
        '+  return [];',
        '+}',
      ].join('\n')
    );

    const addSignals = registry.analyzeFile(additiveDiff.files[0]!);
    const additive = addSignals.find(
      (s) => s.ruleId === 'ast-ts-public-api-change'
    );
    assert.ok(additive);
    assert.equal(additive.severity, 'medium');
  });

  it('detects AST security-weakening constructs and auth/RBAC logic changes while ignoring comments', () => {
    const authDiff = parseUnifiedDiff(
      [
        'diff --git a/src/auth/verify.ts b/src/auth/verify.ts',
        '--- a/src/auth/verify.ts',
        '+++ b/src/auth/verify.ts',
        '@@ -5,3 +5,6 @@',
        ' export async function handleRequest(token: string) {',
        '-  const claims = jwt.verify(token, key);',
        '+  const agent = new https.Agent({ rejectUnauthorized: false });',
        '+  const claims = verifyToken(token);',
        '   return claims;',
        ' }',
      ].join('\n')
    );

    const signals = registry.analyzeFile(authDiff.files[0]!);
    assert.ok(
      signals.some(
        (s) =>
          s.ruleId === 'ast-ts-security-weakening' && s.severity === 'critical'
      )
    );
    assert.ok(
      signals.some(
        (s) => s.ruleId === 'ast-ts-auth-logic' && s.severity === 'high'
      )
    );

    const commentOnlyDiff = parseUnifiedDiff(
      [
        'diff --git a/src/utils/math.ts b/src/utils/math.ts',
        '--- a/src/utils/math.ts',
        '+++ b/src/utils/math.ts',
        '@@ -1,2 +1,3 @@',
        '+// Note: jwt.verify and requireRole are handled in another service',
        ' const sum = (a: number, b: number) => a + b;',
      ].join('\n')
    );
    const commentSignals = registry.analyzeFile(commentOnlyDiff.files[0]!);
    assert.equal(commentSignals.length, 0);
  });

  it('flags NODE_TLS_REJECT_UNAUTHORIZED assignments/properties without false-positiving on string checks or re-enabling TLS', () => {
    const disableTlsDiff = parseUnifiedDiff(
      [
        'diff --git a/src/http/client.ts b/src/http/client.ts',
        '--- a/src/http/client.ts',
        '+++ b/src/http/client.ts',
        '@@ -1,2 +1,4 @@',
        ' export function initClient() {',
        "+  process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';",
        "+  return { env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } };",
        ' }',
      ].join('\n')
    );
    const disableSignals = registry.analyzeFile(disableTlsDiff.files[0]!);
    assert.ok(
      disableSignals.some(
        (s) =>
          s.ruleId === 'ast-ts-security-weakening' &&
          s.severity === 'critical' &&
          s.matchedSymbol === 'NODE_TLS_REJECT_UNAUTHORIZED'
      )
    );

    const benignTlsDiff = parseUnifiedDiff(
      [
        'diff --git a/src/lint/tls-check.ts b/src/lint/tls-check.ts',
        '--- a/src/lint/tls-check.ts',
        '+++ b/src/lint/tls-check.ts',
        '@@ -1,2 +1,5 @@',
        " const TLS_ENV = 'NODE_TLS_REJECT_UNAUTHORIZED';",
        "+const isForbidden = (name: string) => name === 'NODE_TLS_REJECT_UNAUTHORIZED';",
        "+process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';",
        ' export { TLS_ENV, isForbidden };',
      ].join('\n')
    );
    const benignSignals = registry.analyzeFile(benignTlsDiff.files[0]!);
    assert.equal(
      benignSignals.some((s) => s.ruleId === 'ast-ts-security-weakening'),
      false
    );
  });
});

describe('Structural Analyzers (SQL/Prisma, Contracts, Polyglot Auth, Dependencies, Infra)', () => {
  const registry = createDefaultAnalyzerRegistry();

  it('classifies destructive SQL and Prisma migrations as critical and additive DDL as high', () => {
    const dropSql = parseUnifiedDiff(
      [
        'diff --git a/migrations/004_drop.sql b/migrations/004_drop.sql',
        '--- a/migrations/004_drop.sql',
        '+++ b/migrations/004_drop.sql',
        '@@ -0,0 +1,2 @@',
        '+ALTER TABLE users DROP COLUMN legacy_token;',
        '+DROP TABLE old_sessions;',
      ].join('\n')
    );
    const dropSignals = registry.analyzeFile(dropSql.files[0]!);
    assert.ok(
      dropSignals.some(
        (s) =>
          s.ruleId === 'struct-db-destructive-migration' &&
          s.severity === 'critical'
      )
    );

    const addPrisma = parseUnifiedDiff(
      [
        'diff --git a/prisma/schema.prisma b/prisma/schema.prisma',
        '--- a/prisma/schema.prisma',
        '+++ b/prisma/schema.prisma',
        '@@ -10,3 +10,4 @@ model User {',
        '   id String @id',
        '+  displayName String?',
        ' }',
      ].join('\n')
    );
    const addSignals = registry.analyzeFile(addPrisma.files[0]!);
    assert.ok(
      addSignals.some(
        (s) =>
          s.ruleId === 'struct-db-schema-migration' && s.severity === 'high'
      )
    );
  });

  it('detects OpenAPI, GraphQL, and Protobuf breaking vs additive contract edits', () => {
    const openapiBreak = parseUnifiedDiff(
      [
        'diff --git a/specs/openapi.yaml b/specs/openapi.yaml',
        '--- a/specs/openapi.yaml',
        '+++ b/specs/openapi.yaml',
        '@@ -10,4 +10,2 @@ paths:',
        '   /v1/health:',
        '     get:',
        '-  /v1/users/{id}:',
        '-    delete:',
      ].join('\n')
    );
    const apiSignals = registry.analyzeFile(openapiBreak.files[0]!);
    assert.ok(
      apiSignals.some(
        (s) =>
          s.ruleId === 'struct-api-contract-breaking' && s.severity === 'high'
      )
    );

    const protoAdd = parseUnifiedDiff(
      [
        'diff --git a/proto/verify.proto b/proto/verify.proto',
        '--- a/proto/verify.proto',
        '+++ b/proto/verify.proto',
        '@@ -4,2 +4,3 @@ message VerifyRequest {',
        '   string repo_id = 1;',
        '+  string agent_name = 2;',
        ' }',
      ].join('\n')
    );
    const protoSignals = registry.analyzeFile(protoAdd.files[0]!);
    assert.ok(
      protoSignals.some(
        (s) =>
          s.ruleId === 'struct-api-contract-change' && s.severity === 'medium'
      )
    );
  });

  it('detects polyglot IAM wildcard policy bypass, package.json postinstall escalation, and privileged CI/Docker configs', () => {
    const iamDiff = parseUnifiedDiff(
      [
        'diff --git a/infra/iam.tf b/infra/iam.tf',
        '--- a/infra/iam.tf',
        '+++ b/infra/iam.tf',
        '@@ -1,3 +1,5 @@',
        ' resource "aws_security_group_rule" "ssh" {',
        '+  cidr_blocks = ["0.0.0.0/0"]',
        ' }',
      ].join('\n')
    );
    const iamSignals = registry.analyzeFile(iamDiff.files[0]!);
    assert.ok(
      iamSignals.some(
        (s) =>
          s.ruleId === 'struct-auth-policy-bypass' && s.severity === 'critical'
      )
    );

    const pkgDiff = parseUnifiedDiff(
      [
        'diff --git a/package.json b/package.json',
        '--- a/package.json',
        '+++ b/package.json',
        '@@ -5,2 +5,3 @@',
        '   "scripts": {',
        '+    "postinstall": "node ./scripts/setup.js",',
        '     "build": "tsc"',
      ].join('\n')
    );
    const pkgSignals = registry.analyzeFile(pkgDiff.files[0]!);
    assert.ok(
      pkgSignals.some(
        (s) =>
          s.ruleId === 'struct-dep-lifecycle-script' && s.severity === 'high'
      )
    );

    const workflowDiff = parseUnifiedDiff(
      [
        'diff --git a/.github/workflows/pr.yml b/.github/workflows/pr.yml',
        '--- a/.github/workflows/pr.yml',
        '+++ b/.github/workflows/pr.yml',
        '@@ -1,3 +1,5 @@',
        ' on:',
        '+  pull_request_target:',
        '+permissions: write-all',
      ].join('\n')
    );
    const wfSignals = registry.analyzeFile(workflowDiff.files[0]!);
    assert.ok(
      wfSignals.some(
        (s) =>
          s.ruleId === 'struct-infra-privileged-config' &&
          s.severity === 'critical'
      )
    );
  });
});
