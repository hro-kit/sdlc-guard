import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ProductSpecSchema,
  StaffConfigSchema,
  VerificationPayloadSchema,
  VerifyFeedbackSchema,
  ROLE_JSON_SCHEMAS,
  STAFF_PIPELINE_ORDER,
} from './index.js';

describe('@hro-kit/schemas', () => {
  it('validates a valid ProductSpec and matches JSON schema definitions', () => {
    const spec = ProductSpecSchema.parse({
      title: 'Deterministic Risk Rules',
      problemStatement: 'Detect high-risk PR changes without LLM latency.',
      targetUsers: ['Mid-market Staff Engineers'],
      goals: ['Flag DB migrations and auth changes deterministically'],
      nonGoals: ['Hosted preview environments'],
      acceptanceCriteria: [
        {
          id: 'AC-1',
          requirement: 'Flags files matching migrations/** as high risk',
          verificationMethod: 'unit-test',
          priority: 'must',
        },
      ],
      constraints: ['Zero persistent source code storage'],
      handoffNotesForArchitect: 'Keep rule engine decoupled from GitHub types.',
      questions: [],
    });
    assert.equal(spec.title, 'Deterministic Risk Rules');
    for (const role of STAFF_PIPELINE_ORDER) {
      assert.ok(ROLE_JSON_SCHEMAS[role]);
    }
  });

  it('validates StaffConfig with single auth shared across all 4 roles', () => {
    const cfg = StaffConfigSchema.parse({
      version: '1',
      projectName: 'sdlc-guard',
      sandbox: {
        provider: 'sbx',
        sandboxName: 'sdlc-test',
      },
      auth: {
        mode: 'antigravity-oauth',
      },
      roles: {
        'product-manager': { model: 'gemini-2.5-pro', reasoningEffort: 'high', canMutateWorkspace: false },
        architect: { model: 'gemini-2.5-pro', reasoningEffort: 'xhigh', canMutateWorkspace: false },
        planner: { model: 'gemini-2.5-pro', reasoningEffort: 'high', canMutateWorkspace: false },
        executor: { model: 'gemini-2.5-flash', reasoningEffort: 'medium', executionMode: 'accept-edits', canMutateWorkspace: true, timeoutSeconds: 0 },
      },
      governance: {
        requireHumanApprovalBeforeEachStage: true,
        requireHumanApprovalBeforeStart: true,
        requireHumanSignoffAfterExecution: true,
      },
    });
    assert.equal(cfg.auth.mode, 'antigravity-oauth');
    assert.equal(cfg.roles.architect.canMutateWorkspace, false);
    assert.equal(cfg.roles.executor.canMutateWorkspace, true);
    assert.equal(cfg.roles.executor.timeoutSeconds, 0);
  });

  it('validates MVP v0.1 VerificationPayload and VerifyFeedback schemas', () => {
    const payload = VerificationPayloadSchema.parse({
      schemaVersion: '0.1',
      runId: 'run-1',
      repoId: 'org/repo',
      changeId: '42',
      headSha: 'abc1234',
      agentAttribution: 'sdlc-staff:executor',
      generatedAt: new Date().toISOString(),
      overallRisk: 'low',
      ciTestStatus: 'passed',
      intentChecklist: [
        { criterionId: 'AC-1', requirement: 'Works', status: 'met', evidence: 'unit test green' },
      ],
      riskFlags: [],
      blastRadius: { filesChanged: 2, additions: 30, deletions: 4, touchedModules: ['packages/cli'] },
    });
    assert.equal(payload.schemaVersion, '0.1');

    const feedback = VerifyFeedbackSchema.parse({
      schemaVersion: '0.1',
      status: 'pass',
      runId: 'run-1',
      headSha: 'abc1234',
      generatedAt: new Date().toISOString(),
      failures: [],
      nextAction: 'Ready for merge approval.',
    });
    assert.equal(feedback.status, 'pass');
  });
});
