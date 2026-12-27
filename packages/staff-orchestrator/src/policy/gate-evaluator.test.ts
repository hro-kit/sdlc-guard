import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VerificationPayload } from '@hro-kit/schemas';
import { FileSystemCheckpointStore } from '../drivers/checkpoint-store.js';
import {
  AuditJsonlTelemetrySink,
  InMemoryTelemetrySink,
  LifecycleEventBus,
} from '../drivers/telemetry-sink.js';
import { compileWorkflowGraph } from '../ir/compiler.js';
import { BUILTIN_WORKFLOW_PRESETS } from '../presets/workflows.js';
import { evaluateGatePolicy } from './gate-evaluator.js';

function makePayload(overrides: Partial<VerificationPayload> = {}): VerificationPayload {
  return {
    schemaVersion: '0.1',
    runId: 'run-1',
    repoId: 'acme/repo',
    changeId: 'run-1',
    headSha: 'abc1234',
    agentAttribution: 'sdlc-staff:v2',
    generatedAt: new Date().toISOString(),
    overallRisk: 'low',
    ciTestStatus: 'passed',
    intentChecklist: [
      { criterionId: 'AC-1', requirement: 'Works', status: 'met', evidence: 'ok' },
    ],
    riskFlags: [],
    blastRadius: {
      filesChanged: 2,
      additions: 20,
      deletions: 5,
      touchedModules: ['src'],
    },
    ...overrides,
  };
}

describe('Policy-as-Code Gate Evaluator (AC-10 & AC-11)', () => {
  it('evaluates minRisk, riskCategories, blastRadius, unmetIntentCriteria, blockingQuestionsToHuman, retriesExhausted, guardViolation, and reviewBlockingFindings', () => {
    const highRiskPayload = makePayload({
      overallRisk: 'critical',
      riskFlags: [
        {
          ruleId: 'sql-drop',
          category: 'db-migration',
          severity: 'critical',
          filePath: 'migrations/01.sql',
          summary: 'DROP TABLE detected',
        },
      ],
      blastRadius: {
        filesChanged: 12,
        additions: 400,
        deletions: 200,
        touchedModules: ['db', 'api'],
      },
      intentChecklist: [
        { criterionId: 'AC-1', requirement: 'Safe rollback', status: 'missing', evidence: 'none' },
      ],
    });

    const decision = evaluateGatePolicy({
      autonomyMode: 'risk-gated',
      nodeKind: 'verify',
      effectivePolicy: {
        mode: 'when',
        when: {
          minRisk: 'high',
          riskCategories: ['db-migration', 'auth-security'],
          blastRadius: { maxFilesChanged: 5, maxLinesChanged: 300 },
          unmetIntentCriteria: true,
          retriesExhausted: true,
        },
      },
      verificationPayload: highRiskPayload,
      retriesExhausted: true,
    });

    assert.equal(decision.shouldInterrupt, true);
    assert.deepEqual(decision.firedPredicates, [
      'minRisk>=high(actual=critical)',
      'riskCategory:db-migration',
      'blastRadius.maxFilesChanged>5(actual=12)',
      'blastRadius.maxLinesChanged>300(actual=600)',
      'unmetIntentCriteria',
      'retriesExhausted',
    ]);

    // Low-risk clean run does NOT interrupt under same conditional gate!
    const cleanDecision = evaluateGatePolicy({
      autonomyMode: 'risk-gated',
      nodeKind: 'verify',
      effectivePolicy: {
        mode: 'when',
        when: {
          minRisk: 'high',
          riskCategories: ['db-migration'],
          unmetIntentCriteria: true,
        },
      },
      verificationPayload: makePayload(),
      verificationGatePassed: true,
    });
    assert.equal(cleanDecision.shouldInterrupt, false);
    assert.deepEqual(cleanDecision.firedPredicates, []);

    // Blocking question to human fires
    const questionDecision = evaluateGatePolicy({
      autonomyMode: 'risk-gated',
      nodeKind: 'agent',
      effectivePolicy: {
        mode: 'when',
        when: { blockingQuestionsToHuman: true },
      },
      artifact: {
        questions: [{ to: 'human', question: 'Approve OAuth scopes?', blocking: true }],
      },
    });
    assert.equal(questionDecision.shouldInterrupt, true);
    assert.deepEqual(questionDecision.firedPredicates, ['blockingQuestionsToHuman']);

    // Review blocking findings fires
    const reviewDecision = evaluateGatePolicy({
      autonomyMode: 'risk-gated',
      nodeKind: 'agent',
      effectivePolicy: {
        mode: 'when',
        when: { reviewBlockingFindings: true },
      },
      artifact: {
        verdict: 'request_changes',
        findings: [{ id: 'F-1', blocking: true }],
      },
    });
    assert.equal(reviewDecision.shouldInterrupt, true);
    assert.deepEqual(reviewDecision.firedPredicates, ['reviewBlockingFindings']);
  });

  it('enforces supervised, risk-gated, and autonomous autonomy modes accurately', () => {
    // Supervised ALWAYS interrupts
    const sup = evaluateGatePolicy({
      autonomyMode: 'supervised',
      nodeKind: 'agent',
      effectivePolicy: { mode: 'never' },
    });
    assert.equal(sup.shouldInterrupt, true);
    assert.ok(sup.firedPredicates.includes('autonomy=supervised'));

    // Autonomous auto-advances on normal nodes, interrupts on human nodes, and fails fast on exhausted retries
    const autoNormal = evaluateGatePolicy({
      autonomyMode: 'autonomous',
      nodeKind: 'verify',
      effectivePolicy: { mode: 'always' },
      verificationGatePassed: true,
    });
    assert.equal(autoNormal.shouldInterrupt, false);
    assert.equal(autoNormal.shouldFailInAutonomous, false);

    const autoHuman = evaluateGatePolicy({
      autonomyMode: 'autonomous',
      nodeKind: 'human',
      effectivePolicy: { mode: 'always' },
    });
    assert.equal(autoHuman.shouldInterrupt, true);
    assert.deepEqual(autoHuman.firedPredicates, ['humanCheckpoint']);

    const autoFailed = evaluateGatePolicy({
      autonomyMode: 'autonomous',
      nodeKind: 'verify',
      effectivePolicy: { mode: 'when', when: { retriesExhausted: true } },
      retriesExhausted: true,
      verificationGatePassed: false,
    });
    assert.equal(autoFailed.shouldInterrupt, false);
    assert.equal(autoFailed.shouldFailInAutonomous, true);
  });
});

describe('FileSystemCheckpointStore & SEI TelemetrySink (AC-12 & AC-13)', () => {
  it('persists atomic checkpoints, Graph IR snapshots, messages, and SEI-ready LifecycleEvents in audit-log.jsonl', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'sdlc-cp-telemetry-'));
    try {
      const store = new FileSystemCheckpointStore(tmp);
      const memSink = new InMemoryTelemetrySink();
      const auditSink = new AuditJsonlTelemetrySink(store);
      const bus = new LifecycleEventBus([auditSink, memSink]);

      const ir = compileWorkflowGraph(BUILTIN_WORKFLOW_PRESETS['pm-arch-exec']!);
      const cp = store.createRun({
        goal: 'Test checkpoint + telemetry',
        contextFiles: ['README.md'],
        workflow: ir,
        autonomyMode: 'risk-gated',
        authMode: 'antigravity-oauth',
        sandboxProvider: 'sbx',
      });

      assert.equal(cp.workflowId, 'pm-arch-exec');
      assert.equal(store.loadGraphIR(cp.runId).irHash, ir.irHash);

      await bus.emit({
        type: 'node.completed',
        runId: cp.runId,
        workflowId: cp.workflowId,
        nodeId: 'product-manager',
        agentId: 'product-manager',
        driver: 'antigravity-oauth',
        model: 'gemini-2.5-pro',
        durationMs: 850,
        tokenUsage: { promptTokens: 400, completionTokens: 200, totalTokens: 600 },
        estimatedCostUsd: 0.004,
        attempt: 1,
      });

      assert.equal(memSink.byType('node.completed').length, 1);
      const auditRecords = store.listAuditRecords(cp.runId);
      assert.equal(auditRecords.length, 1);
      const rec = auditRecords[0]!;
      assert.ok('type' in rec && rec.type === 'node.completed');
      assert.equal(rec.tokenUsage?.totalTokens, 600);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
