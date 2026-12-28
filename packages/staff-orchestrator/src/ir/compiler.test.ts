import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowDefinitionSchema } from '@hro-kit/schemas';
import { parseYamlDocument } from '../config/yaml-parser.js';
import { WorkflowBuilder } from '../builder/workflow-builder.js';
import { BUILTIN_WORKFLOW_PRESETS } from '../presets/workflows.js';
import { compileWorkflowGraph, WorkflowCompileError } from './compiler.js';

describe('WorkflowGraphIR Compiler & Dual-Authoring Parity', () => {
  it('compiles all 6 built-in workflow presets into valid WorkflowGraphIR', () => {
    for (const [id, def] of Object.entries(BUILTIN_WORKFLOW_PRESETS)) {
      const ir = compileWorkflowGraph(def);
      assert.equal(ir.id, id);
      assert.equal(ir.schemaVersion, '2');
      assert.ok(ir.irHash.length === 32);
    }
  });

  it('produces identical WorkflowGraphIR and exact irHash parity between declarative YAML, JSON, and programmatic WorkflowBuilder', () => {
    const yamlText = `
version: "2"
id: custom-audit-flow
name: Custom Audit Flow
description: Dual authoring parity check
defaultAutonomy: risk-gated
defaultGate:
  mode: when
  when:
    blockingQuestionsToHuman: true
requireStartApproval: false
maxConcurrency: 4
nodes:
  - id: pm
    kind: agent
    agentId: product-manager
  - id: arch
    kind: agent
    agentId: architect
    dependsOn: [pm]
    inputs: [pm]
  - id: coder
    kind: agent
    agentId: executor
    dependsOn: [arch]
    inputs: [arch, pm]
    fanOut:
      sourceNodeId: arch
      field: workSlices
      overlapPolicy: serialize
  - id: verify
    kind: verify
    dependsOn: [coder]
    failOn: high
    testCommands: ["pnpm test"]
    remediation:
      targetNodeId: coder
      maxRetries: 2
      onExhausted: interrupt
    gate:
      mode: when
      when:
        minRisk: high
  - id: sec-review
    kind: agent
    agentId: security-reviewer
    dependsOn: [verify]
  - id: qa-review
    kind: agent
    agentId: qa-reviewer
    dependsOn: [verify]
  - id: signoff
    kind: human
    dependsOn: [sec-review, qa-review]
    prompt: Final release approval
`;

    const fromYaml = compileWorkflowGraph(
      WorkflowDefinitionSchema.parse(parseYamlDocument(yamlText))
    );

    const fromJson = compileWorkflowGraph(
      WorkflowDefinitionSchema.parse(
        JSON.parse(JSON.stringify(parseYamlDocument(yamlText)))
      )
    );

    // Build with WorkflowBuilder in different sibling registration order & explicit addEdge/addRemediationEdge
    const fromBuilder = WorkflowBuilder.create('custom-audit-flow', 'Custom Audit Flow')
      .describe('Dual authoring parity check')
      .autonomy('risk-gated')
      .defaultGate({ mode: 'when', when: { blockingQuestionsToHuman: true } })
      .maxConcurrency(4)
      .agent('pm', { agentId: 'product-manager' })
      .agent('arch', { agentId: 'architect', inputs: ['pm'] })
      .agent('coder', {
        agentId: 'executor',
        inputs: ['pm', 'arch'],
        fanOut: { sourceNodeId: 'arch', overlapPolicy: 'serialize' },
      })
      .verify('verify', {
        failOn: 'high',
        testCommands: ['pnpm test'],
        gate: { mode: 'when', when: { minRisk: 'high' } },
      })
      // Register qa-review BEFORE sec-review to verify topological tie-breaking determinism!
      .agent('qa-review', { agentId: 'qa-reviewer' })
      .agent('sec-review', { agentId: 'security-reviewer' })
      .human('signoff', { prompt: 'Final release approval' })
      .addEdge('pm', 'arch')
      .addEdge('arch', 'coder')
      .addEdge('coder', 'verify')
      .addEdge('verify', 'sec-review')
      .addEdge('verify', 'qa-review')
      .addEdge('qa-review', 'signoff')
      .addEdge('sec-review', 'signoff')
      .addRemediationEdge('verify', 'coder', { maxRetries: 2, onExhausted: 'interrupt' })
      .compile();

    assert.equal(fromYaml.irHash, fromJson.irHash);
    assert.equal(fromYaml.irHash, fromBuilder.irHash);
    assert.deepEqual(fromYaml, fromBuilder);
  });

  it('rejects unknown agent IDs, broken node references, dependency cycles, and non-ancestor remediation targets', () => {
    // Unknown agent ID
    assert.throws(
      () =>
        WorkflowBuilder.create('bad-agent')
          .agent('step1', { agentId: 'non-existent-agent' })
          .compile(),
      (e: unknown) => e instanceof WorkflowCompileError && /unknown agentId/.test(e.message)
    );

    // Broken dependsOn reference
    assert.throws(
      () =>
        WorkflowBuilder.create('bad-ref')
          .agent('step1', { agentId: 'product-manager', dependsOn: ['missing'] })
          .compile(),
      (e: unknown) => e instanceof WorkflowCompileError && /unknown node "missing"/.test(e.message)
    );

    // Dependency cycle (a -> b -> a)
    assert.throws(
      () =>
        WorkflowBuilder.create('cycle-flow')
          .agent('a', { agentId: 'product-manager', dependsOn: ['b'] })
          .agent('b', { agentId: 'architect', dependsOn: ['a'] })
          .compile(),
      (e: unknown) => e instanceof WorkflowCompileError && /Unbounded dependency cycle/.test(e.message)
    );

    // Remediation targeting non-ancestor node
    assert.throws(
      () =>
        WorkflowBuilder.create('bad-remediation')
          .agent('pm', { agentId: 'product-manager' })
          .verify('verify', { dependsOn: ['pm'] })
          .agent('exec', { agentId: 'executor', dependsOn: ['verify'] })
          .addRemediationEdge('verify', 'exec', { maxRetries: 2 })
          .compile(),
      (e: unknown) => e instanceof WorkflowCompileError && /upstream DAG ancestor/.test(e.message)
    );

    // Remediation targeting a human node
    assert.throws(
      () =>
        WorkflowBuilder.create('bad-rem-kind')
          .human('gate1')
          .verify('verify', { dependsOn: ['gate1'] })
          .addRemediationEdge('verify', 'gate1', { maxRetries: 1 })
          .compile(),
      (e: unknown) => e instanceof WorkflowCompileError && /must target an agent node/.test(e.message)
    );
  });
});
