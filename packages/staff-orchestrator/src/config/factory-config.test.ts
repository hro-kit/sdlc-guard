import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFactoryConfig } from './factory-config.js';
import { parseYamlDocument, YamlParseError } from './yaml-parser.js';
import {
  validateJsonSchema,
  validateOutputContractPayload,
} from '../validation/json-schema-validator.js';

describe('Zero-Dependency Safe YAML 1.2 Parser', () => {
  it('parses block mappings, compact sequences, literal & folded multiline scalars, flow collections, and comments', () => {
    const yaml = `---
# Declarative agent manifest
version: "2"
id: compliance-reviewer
displayName: "Compliance & Privacy Reviewer"
extends: security-reviewer
timeoutSeconds: 900
canMutateWorkspace: false
allowedWriteGlobs: [ "docs/**", 'reports/*.md' ]
systemPrompt: |
  You are the Compliance Reviewer.
  Rules:
  - Keep # hashtags and key: colons intact!
  - Never mutate files.
description: >-
  Audits GDPR and SOC2
  controls across diffs.
output:
  kind: json-schema
  schema:
    type: object
    additionalProperties: false
    required: [passed, score]
    properties:
      passed: { type: boolean }
      score: { type: integer, minimum: 0, maximum: 100 }
nodes:
  - id: pm
    kind: agent
    dependsOn: []
  - id: verify
    kind: verify
    dependsOn:
      - pm
...
`;
    const doc = parseYamlDocument(yaml) as Record<string, unknown>;
    assert.equal(doc.version, '2');
    assert.equal(doc.id, 'compliance-reviewer');
    assert.equal(doc.timeoutSeconds, 900);
    assert.equal(doc.canMutateWorkspace, false);
    assert.deepEqual(doc.allowedWriteGlobs, ['docs/**', 'reports/*.md']);
    assert.ok(String(doc.systemPrompt).includes('Keep # hashtags and key: colons intact!'));
    assert.equal(doc.description, 'Audits GDPR and SOC2 controls across diffs.');
    const nodes = doc.nodes as Array<Record<string, unknown>>;
    assert.equal(nodes.length, 2);
    assert.equal(nodes[1]?.id, 'verify');
    assert.deepEqual(nodes[1]?.dependsOn, ['pm']);
  });

  it('rejects anchors, aliases, merge keys, custom tags, tabs, and multi-doc streams', () => {
    assert.throws(
      () => parseYamlDocument('base: &anchor\n  a: 1\n'),
      (e: unknown) => e instanceof YamlParseError && /anchors/i.test(e.message)
    );
    assert.throws(
      () => parseYamlDocument('ref: *anchor\n'),
      (e: unknown) => e instanceof YamlParseError && /aliases/i.test(e.message)
    );
    assert.throws(
      () => parseYamlDocument('merged:\n  <<: base\n'),
      (e: unknown) => e instanceof YamlParseError && /merge keys/i.test(e.message)
    );
    assert.throws(
      () => parseYamlDocument('evil: !!js/function "alert(1)"\n'),
      (e: unknown) => e instanceof YamlParseError && /custom tags/i.test(e.message)
    );
    assert.throws(
      () => parseYamlDocument('a:\n\tb: 1\n'),
      (e: unknown) => e instanceof YamlParseError && /Tab characters/i.test(e.message)
    );
    assert.throws(
      () => parseYamlDocument('a: 1\n---\nb: 2\n'),
      (e: unknown) => e instanceof YamlParseError && /Multi-document/i.test(e.message)
    );
  });
});

describe('Zero-Eval JSON Schema Draft-07 Validator', () => {
  it('validates local $ref, combinators, object/array/string/number constraints, and rejects remote $ref', () => {
    const schema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: ['status', 'items'],
      definitions: {
        item: {
          type: 'object',
          additionalProperties: false,
          required: ['code', 'weight'],
          properties: {
            code: { type: 'string', pattern: '^[A-Z]{2}-[0-9]+$' },
            weight: { type: 'integer', minimum: 1, maximum: 10 },
          },
        },
      },
      properties: {
        status: { type: 'string', enum: ['ok', 'warn'] },
        items: {
          type: 'array',
          minItems: 1,
          items: { $ref: '#/definitions/item' },
        },
      },
    };

    const ok = validateJsonSchema(schema, {
      status: 'ok',
      items: [{ code: 'AC-1', weight: 5 }],
    });
    assert.equal(ok.valid, true, ok.errors.join('; '));

    const bad = validateJsonSchema(schema, {
      status: 'invalid',
      extra: true,
      items: [{ code: 'bad', weight: 99 }],
    });
    assert.equal(bad.valid, false);
    assert.ok(bad.errors.length >= 3);

    assert.throws(
      () =>
        validateJsonSchema(
          { $ref: 'https://evil.example.com/schema.json' },
          {}
        ),
      /Remote or external JSON Schema \$ref/
    );

    const mdValidated = validateOutputContractPayload(
      { kind: 'markdown', sections: ['Summary', 'Findings'] },
      { summary: 'Done', markdown: '# Summary\nAll good.\n\n## Findings\nNone.' },
      '',
      process.cwd()
    ) as { summary: string; markdown: string };
    assert.equal(mdValidated.summary, 'Done');
  });
});

describe('Declarative Factory Config Loader & v1 Adapter', () => {
  it('loads custom YAML & JSON agents (with extends + systemPromptFile) and workflows while confining paths', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'sdlc-factory-cfg-'));
    try {
      mkdirSync(path.join(tmp, '.sdlc', 'agents'), { recursive: true });
      mkdirSync(path.join(tmp, '.sdlc', 'workflows'), { recursive: true });
      mkdirSync(path.join(tmp, 'prompts'), { recursive: true });

      writeFileSync(
        path.join(tmp, 'prompts', 'docs-writer.md'),
        'You are the Docs Writer. Update markdown docs only.',
        'utf8'
      );

      writeFileSync(
        path.join(tmp, '.sdlc', 'agents', 'docs-writer.yaml'),
        `id: docs-writer
displayName: Docs Writer
extends: executor
systemPromptFile: prompts/docs-writer.md
allowedWriteGlobs:
  - "docs/**"
  - "README.md"
`,
        'utf8'
      );

      writeFileSync(
        path.join(tmp, '.sdlc', 'workflows', 'docs-flow.yml'),
        `id: docs-flow
name: Docs Flow
defaultAutonomy: risk-gated
nodes:
  - id: write-docs
    kind: agent
    agentId: docs-writer
  - id: check-docs
    kind: verify
    dependsOn: [write-docs]
`,
        'utf8'
      );

      const env = loadFactoryConfig(tmp, { executorTimeoutSeconds: '600' });
      assert.ok(env.agents['docs-writer']);
      assert.equal(env.agents['docs-writer']?.canMutateWorkspace, true);
      assert.equal(env.agents['docs-writer']?.executionMode, 'accept-edits');
      assert.equal(env.agents['docs-writer']?.timeoutSeconds, 600);
      assert.deepEqual(env.agents['docs-writer']?.allowedWriteGlobs, [
        'docs/**',
        'README.md',
      ]);
      assert.match(
        env.agents['docs-writer']?.systemPrompt ?? '',
        /Update markdown docs only/
      );
      assert.ok(env.workflows['docs-flow']);
      assert.ok(env.workflows['pm-arch-exec']);
      assert.ok(env.workflows['feature-factory']);

      // Path traversal in systemPromptFile must fail fast!
      writeFileSync(
        path.join(tmp, '.sdlc', 'agents', 'escape.json'),
        JSON.stringify({
          id: 'escape-agent',
          displayName: 'Escape',
          systemPromptFile: '../outside.md',
        }),
        'utf8'
      );
      assert.throws(() => loadFactoryConfig(tmp), /escapes workspaceRoot/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('auto-adapts v1 .sdlc/staff.config.json seamlessly into legacy-4-stage v2 config', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'sdlc-v1-adapt-'));
    try {
      mkdirSync(path.join(tmp, '.sdlc'), { recursive: true });
      writeFileSync(
        path.join(tmp, '.sdlc', 'staff.config.json'),
        JSON.stringify({
          version: '1',
          projectName: 'v1-demo',
          sandbox: { provider: 'sbx', sandboxName: 'box-1' },
          auth: { mode: 'antigravity-oauth' },
          roles: {
            'product-manager': { enabled: true, model: 'm-pm', reasoningEffort: 'high', canMutateWorkspace: false },
            architect: { enabled: true, model: 'm-arch', reasoningEffort: 'xhigh', canMutateWorkspace: false },
            planner: { enabled: false, model: 'm-plan', reasoningEffort: 'high', canMutateWorkspace: false },
            executor: { enabled: true, model: 'm-exec', reasoningEffort: 'medium', executionMode: 'accept-edits', canMutateWorkspace: true, timeoutSeconds: 0 },
          },
          governance: {
            requireHumanApprovalBeforeEachStage: false,
            requireHumanApprovalBeforeStart: false,
            requireHumanSignoffAfterExecution: true,
          },
        }),
        'utf8'
      );

      const loaded = loadFactoryConfig(tmp);
      assert.equal(loaded.sourceVersion, '1');
      assert.equal(loaded.config.defaultWorkflow, 'legacy-4-stage');
      assert.equal(loaded.agents.architect?.model, 'm-arch');
      const adaptedWf = loaded.workflows['legacy-4-stage']!;
      // Planner was disabled in v1 config, so adapted workflow links PM -> Architect -> Executor!
      assert.deepEqual(
        adaptedWf.nodes.map((n) => n.id),
        ['product-manager', 'architect', 'executor']
      );
      assert.equal(adaptedWf.nodes[0]?.gate?.mode, 'never');
      assert.equal(adaptedWf.nodes[2]?.gate?.mode, 'always');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('loads and validates all tracked provider example configs in .sdlc/examples/', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(testDir, '..', '..', '..', '..');
    const examplesDir = path.join(repoRoot, '.sdlc', 'examples');
    const exampleFiles = readdirSync(examplesDir)
      .filter((f) => f.endsWith('.config.yaml'))
      .sort();

    assert.ok(
      exampleFiles.length >= 11,
      `Expected at least 11 provider/harness examples, found: ${exampleFiles.join(', ')}`
    );

    for (const file of exampleFiles) {
      const loaded = loadFactoryConfig(repoRoot, {
        configPath: `.sdlc/examples/${file}`,
      });
      assert.equal(loaded.sourceVersion, '2', `${file} should parse as v2 FactoryConfig`);
      assert.ok(loaded.agents['product-manager'], `${file} missing product-manager agent`);
      assert.ok(loaded.agents.architect, `${file} missing architect agent`);
      assert.ok(loaded.agents.executor, `${file} missing executor agent`);
      assert.equal(
        loaded.agents.executor.canMutateWorkspace,
        true,
        `${file} executor should preserve canMutateWorkspace=true`
      );
      assert.equal(
        loaded.agents.architect.canMutateWorkspace,
        false,
        `${file} architect should remain read-only`
      );
    }
  });
});
