import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  evaluateRiskGate,
  evaluateRiskGateFromGitHub,
  findRiskAcceptedLabelActor,
  findSecretFindings,
  resolveEffectiveReviews,
} from './risk-gate.mjs';
import { renderMarkdownReport } from './render-verify-summary.mjs';

const HEAD_SHA = '1111111111111111111111111111111111111111';
const OLD_SHA = '0000000000000000000000000000000000000000';

function makePayload(overrides = {}) {
  return {
    schemaVersion: '0.1',
    runId: 'run-1',
    repoId: 'hro-kit/sdlc-guard',
    changeId: 'pr-42',
    headSha: HEAD_SHA,
    agentAttribution: 'human',
    generatedAt: '2026-01-01T00:00:00.000Z',
    overallRisk: 'critical',
    ciTestStatus: 'passed',
    intentChecklist: [],
    riskFlags: [
      {
        ruleId: 'struct-db-destructive-migration',
        category: 'db-migration',
        severity: 'critical',
        filePath: 'db/migrations/001.sql',
        summary: 'Destructive database migration DDL detected.',
      },
    ],
    blastRadius: {
      filesChanged: 1,
      additions: 10,
      deletions: 2,
      touchedModules: ['db'],
    },
    ...overrides,
  };
}

function makeFeedback(overrides = {}) {
  return {
    schemaVersion: '0.1',
    status: 'fail',
    runId: 'run-1',
    headSha: HEAD_SHA,
    generatedAt: '2026-01-01T00:00:00.000Z',
    failures: [
      {
        id: 'risk-1-struct-db-destructive-migration',
        source: 'risk-rule',
        severity: 'critical',
        message: '[db-migration] Destructive database migration DDL detected.',
        suggestedFix: 'Verify rollback safety.',
      },
    ],
    nextAction: 'Blocking verification gate failed.',
    ...overrides,
  };
}

describe('findSecretFindings', () => {
  it('identifies secret rules and secret categories without false-positiving on auth rules', () => {
    const payload = makePayload({
      riskFlags: [
        {
          ruleId: 'glob-auth-security',
          category: 'auth-security',
          severity: 'high',
          filePath: 'src/auth/rbac.ts',
          summary: 'Auth module modified.',
        },
        {
          ruleId: 'ast-ts-security-weakening',
          category: 'auth-security',
          severity: 'critical',
          filePath: 'src/auth/tls.ts',
          summary: 'TLS weakened.',
        },
        {
          ruleId: 'sec-inline-secret',
          category: 'auth-security',
          severity: 'critical',
          filePath: 'src/config.ts',
          summary: 'Hardcoded secret detected.',
        },
        {
          ruleId: 'sec-sensitive-file',
          category: 'auth-security',
          severity: 'critical',
          filePath: '.env.production',
          summary: 'Sensitive file touched.',
        },
        {
          ruleId: 'custom-token-leak',
          category: 'secrets',
          severity: 'critical',
          filePath: 'src/client.ts',
          summary: 'Secret category finding.',
        },
      ],
    });

    const matches = findSecretFindings(payload);
    assert.deepEqual(
      matches.map((f) => f.ruleId),
      ['sec-inline-secret', 'sec-sensitive-file', 'custom-token-leak']
    );
  });
});

describe('resolveEffectiveReviews', () => {
  it('tracks latest decisive review state per user and preserves approval across subsequent comments', () => {
    const reviews = [
      {
        id: 1,
        user: { login: 'alice', type: 'User' },
        state: 'APPROVED',
        commit_id: HEAD_SHA,
        submitted_at: '2026-01-01T00:01:00Z',
      },
      {
        id: 2,
        user: { login: 'alice', type: 'User' },
        state: 'COMMENTED',
        commit_id: HEAD_SHA,
        submitted_at: '2026-01-01T00:02:00Z',
      },
      {
        id: 3,
        user: { login: 'bob', type: 'User' },
        state: 'APPROVED',
        commit_id: HEAD_SHA,
        submitted_at: '2026-01-01T00:01:00Z',
      },
      {
        id: 4,
        user: { login: 'bob', type: 'User' },
        state: 'CHANGES_REQUESTED',
        commit_id: HEAD_SHA,
        submitted_at: '2026-01-01T00:03:00Z',
      },
      {
        id: 5,
        user: { login: 'dependabot[bot]', type: 'Bot' },
        state: 'APPROVED',
        commit_id: HEAD_SHA,
        submitted_at: '2026-01-01T00:04:00Z',
      },
    ];

    const effective = resolveEffectiveReviews(reviews);
    assert.equal(effective.get('alice')?.state, 'APPROVED');
    assert.equal(effective.get('bob')?.state, 'CHANGES_REQUESTED');
    assert.equal(effective.has('dependabot[bot]'), false);
  });
});

describe('evaluateRiskGate', () => {
  it('passes cleanly when Build & Test succeeds and verify-cli exits 0', () => {
    const decision = evaluateRiskGate({
      buildAndTestResult: 'success',
      verifyExitCode: 0,
      payload: makePayload({ overallRisk: 'low', riskFlags: [] }),
      isPullRequest: true,
      headSha: HEAD_SHA,
    });

    assert.equal(decision.passed, true);
    assert.equal(decision.overridden, false);
    assert.equal(decision.status, 'pass');
    assert.equal(decision.gateStatusLabel, 'PASS');
  });

  it('NEVER overrides when Build & Test failed, even with maintainer approval and risk-accepted label', () => {
    const decision = evaluateRiskGate({
      buildAndTestResult: 'failure',
      verifyExitCode: 1,
      payload: makePayload({ ciTestStatus: 'failed' }),
      isPullRequest: true,
      isFork: false,
      headSha: HEAD_SHA,
      prAuthorLogin: 'dev',
      reviews: [
        {
          id: 1,
          user: { login: 'maintainer', type: 'User' },
          state: 'APPROVED',
          commit_id: HEAD_SHA,
          author_association: 'OWNER',
          submitted_at: '2026-01-01T00:01:00Z',
        },
      ],
      labels: [{ name: 'risk-accepted' }],
      labelActor: { login: 'maintainer', userType: 'User' },
      permissionsByLogin: new Map([['maintainer', { permission: 'admin' }]]),
    });

    assert.equal(decision.passed, false);
    assert.equal(decision.overridden, false);
    assert.equal(decision.canOverride, false);
    assert.equal(decision.status, 'fail_build_and_test');
  });

  it('NEVER overrides secret exposure or sensitive-file findings even with maintainer approval and label', () => {
    const decision = evaluateRiskGate({
      buildAndTestResult: 'success',
      verifyExitCode: 1,
      payload: makePayload({
        riskFlags: [
          {
            ruleId: 'sec-inline-secret',
            category: 'auth-security',
            severity: 'critical',
            filePath: 'src/secrets.ts',
            summary: 'Potential hardcoded secret introduced.',
          },
        ],
      }),
      isPullRequest: true,
      isFork: false,
      headSha: HEAD_SHA,
      prAuthorLogin: 'dev',
      reviews: [
        {
          id: 1,
          user: { login: 'maintainer', type: 'User' },
          state: 'APPROVED',
          commit_id: HEAD_SHA,
          author_association: 'OWNER',
          submitted_at: '2026-01-01T00:01:00Z',
        },
      ],
      labels: [{ name: 'risk-accepted' }],
      labelActor: { login: 'maintainer', userType: 'User' },
      permissionsByLogin: new Map([['maintainer', { permission: 'admin' }]]),
    });

    assert.equal(decision.passed, false);
    assert.equal(decision.overridden, false);
    assert.equal(decision.canOverride, false);
    assert.equal(decision.status, 'fail_secrets');
    assert.equal(decision.credentialExposureCount, 1);
  });

  it('NEVER overrides verify-cli runtime or config errors (exit code 2/3)', () => {
    const decision = evaluateRiskGate({
      buildAndTestResult: 'success',
      verifyExitCode: 3,
      payload: makePayload(),
      isPullRequest: true,
      headSha: HEAD_SHA,
      reviews: [
        {
          id: 1,
          user: { login: 'maintainer', type: 'User' },
          state: 'APPROVED',
          commit_id: HEAD_SHA,
          author_association: 'OWNER',
          submitted_at: '2026-01-01T00:01:00Z',
        },
      ],
    });

    assert.equal(decision.passed, false);
    assert.equal(decision.canOverride, false);
    assert.equal(decision.status, 'fail_runtime');
  });

  it('overrides risk-only failure when a maintainer approves the current PR head SHA', () => {
    const decision = evaluateRiskGate({
      buildAndTestResult: 'success',
      verifyExitCode: 1,
      payload: makePayload(),
      isPullRequest: true,
      isFork: false,
      headSha: HEAD_SHA,
      prAuthorLogin: 'contributor',
      reviews: [
        {
          id: 10,
          user: { login: 'alice', type: 'User' },
          state: 'APPROVED',
          commit_id: HEAD_SHA,
          author_association: 'MEMBER',
          submitted_at: '2026-01-01T00:05:00Z',
        },
      ],
      permissionsByLogin: new Map([['alice', { permission: 'write' }]]),
    });

    assert.equal(decision.passed, true);
    assert.equal(decision.overridden, true);
    assert.equal(decision.overrideMethod, 'approved_review');
    assert.equal(decision.overrideActor, 'alice');
    assert.equal(decision.overrideCommitSha, HEAD_SHA);
    assert.equal(decision.gateStatusLabel, 'OVERRIDDEN (Approved by @alice)');
  });

  it('rejects stale approval on an older commit SHA and reports staleApprovers', () => {
    const decision = evaluateRiskGate({
      buildAndTestResult: 'success',
      verifyExitCode: 1,
      payload: makePayload(),
      isPullRequest: true,
      isFork: false,
      headSha: HEAD_SHA,
      prAuthorLogin: 'contributor',
      reviews: [
        {
          id: 10,
          user: { login: 'alice', type: 'User' },
          state: 'APPROVED',
          commit_id: OLD_SHA,
          author_association: 'OWNER',
          submitted_at: '2026-01-01T00:05:00Z',
        },
      ],
      permissionsByLogin: new Map([['alice', { permission: 'admin' }]]),
    });

    assert.equal(decision.passed, false);
    assert.equal(decision.overridden, false);
    assert.equal(decision.canOverride, true);
    assert.equal(decision.gateStatusLabel, 'FAIL — Reviewer Approval Required');
    assert.deepEqual(decision.staleApprovers, ['alice']);
    assert.match(decision.reason, /older commit/);
  });

  it('rejects self-approval, bot approval, and non-write reviewer approval', () => {
    const decision = evaluateRiskGate({
      buildAndTestResult: 'success',
      verifyExitCode: 1,
      payload: makePayload(),
      isPullRequest: true,
      isFork: false,
      headSha: HEAD_SHA,
      prAuthorLogin: 'owner-author',
      reviews: [
        {
          id: 1,
          user: { login: 'owner-author', type: 'User' },
          state: 'APPROVED',
          commit_id: HEAD_SHA,
          author_association: 'OWNER',
          submitted_at: '2026-01-01T00:01:00Z',
        },
        {
          id: 2,
          user: { login: 'readonly-member', type: 'User' },
          state: 'APPROVED',
          commit_id: HEAD_SHA,
          author_association: 'MEMBER',
          submitted_at: '2026-01-01T00:02:00Z',
        },
        {
          id: 3,
          user: { login: 'helper[bot]', type: 'Bot' },
          state: 'APPROVED',
          commit_id: HEAD_SHA,
          author_association: 'OWNER',
          submitted_at: '2026-01-01T00:03:00Z',
        },
      ],
      permissionsByLogin: new Map([
        ['owner-author', { permission: 'admin' }],
        ['readonly-member', { permission: 'read' }],
      ]),
    });

    assert.equal(decision.passed, false);
    assert.equal(decision.overridden, false);
    assert.equal(decision.gateStatusLabel, 'FAIL — Reviewer Approval Required');
  });

  it('blocks override when an authorized maintainer has an active CHANGES_REQUESTED review', () => {
    const decision = evaluateRiskGate({
      buildAndTestResult: 'success',
      verifyExitCode: 1,
      payload: makePayload(),
      isPullRequest: true,
      isFork: false,
      headSha: HEAD_SHA,
      prAuthorLogin: 'dev',
      reviews: [
        {
          id: 1,
          user: { login: 'alice', type: 'User' },
          state: 'APPROVED',
          commit_id: HEAD_SHA,
          author_association: 'OWNER',
          submitted_at: '2026-01-01T00:01:00Z',
        },
        {
          id: 2,
          user: { login: 'bob', type: 'User' },
          state: 'CHANGES_REQUESTED',
          commit_id: HEAD_SHA,
          author_association: 'MEMBER',
          submitted_at: '2026-01-01T00:02:00Z',
        },
      ],
      labels: [{ name: 'risk-accepted' }],
      labelActor: { login: 'alice', userType: 'User' },
      permissionsByLogin: new Map([
        ['alice', { permission: 'admin' }],
        ['bob', { permission: 'write' }],
      ]),
    });

    assert.equal(decision.passed, false);
    assert.equal(decision.overridden, false);
    assert.deepEqual(decision.blockingReviewers, ['bob']);
    assert.match(decision.reason, /CHANGES_REQUESTED/);
  });

  it('overrides via risk-accepted label on non-fork PR when applied by write/maintain/admin collaborator', () => {
    const decision = evaluateRiskGate({
      buildAndTestResult: 'success',
      verifyExitCode: 1,
      payload: makePayload(),
      isPullRequest: true,
      isFork: false,
      headSha: HEAD_SHA,
      prAuthorLogin: 'dev',
      labels: [{ name: 'risk-accepted' }],
      labelActor: { login: 'carol', userType: 'User' },
      permissionsByLogin: new Map([['carol', { permission: 'maintain' }]]),
    });

    assert.equal(decision.passed, true);
    assert.equal(decision.overridden, true);
    assert.equal(decision.overrideMethod, 'risk_accepted_label');
    assert.equal(decision.overrideActor, 'carol');
    assert.equal(
      decision.gateStatusLabel,
      'OVERRIDDEN (Label risk-accepted by @carol)'
    );
  });

  it('rejects risk-accepted label on fork PRs', () => {
    const decision = evaluateRiskGate({
      buildAndTestResult: 'success',
      verifyExitCode: 1,
      payload: makePayload(),
      isPullRequest: true,
      isFork: true,
      headSha: HEAD_SHA,
      prAuthorLogin: 'external-dev',
      labels: [{ name: 'risk-accepted' }],
      labelActor: { login: 'carol', userType: 'User' },
      permissionsByLogin: new Map([['carol', { permission: 'admin' }]]),
    });

    assert.equal(decision.passed, false);
    assert.equal(decision.overridden, false);
    assert.match(decision.reason, /fork pull requests/);
  });
});

describe('evaluateRiskGateFromGitHub', () => {
  it('does not call GitHub API when verify-cli already passed or secrets were detected', async () => {
    let calls = 0;
    const github = {
      rest: {
        pulls: {
          get: async () => {
            calls += 1;
            return { data: {} };
          },
          listReviews: async () => {
            calls += 1;
            return { data: [] };
          },
        },
      },
      paginate: async () => {
        calls += 1;
        return [];
      },
    };
    const context = {
      eventName: 'pull_request',
      repo: { owner: 'hro-kit', repo: 'sdlc-guard' },
      payload: { pull_request: { number: 42 } },
      issue: { number: 42 },
    };

    const passDecision = await evaluateRiskGateFromGitHub({
      github,
      context,
      buildAndTestResult: 'success',
      verifyExitCode: 0,
      payload: makePayload({ overallRisk: 'low', riskFlags: [] }),
      headSha: HEAD_SHA,
    });
    assert.equal(passDecision.passed, true);
    assert.equal(calls, 0);

    const secretDecision = await evaluateRiskGateFromGitHub({
      github,
      context,
      buildAndTestResult: 'success',
      verifyExitCode: 1,
      payload: makePayload({
        riskFlags: [
          {
            ruleId: 'sec-sensitive-file',
            category: 'auth-security',
            severity: 'critical',
            filePath: '.env',
            summary: 'Sensitive file committed.',
          },
        ],
      }),
      headSha: HEAD_SHA,
    });
    assert.equal(secretDecision.passed, false);
    assert.equal(secretDecision.status, 'fail_secrets');
    assert.equal(calls, 0);
  });

  it('handles pull_request_review on fork PR with 403 permission fallback to author_association', async () => {
    const github = {
      rest: {
        pulls: {
          get: async () => ({
            data: {
              user: { login: 'fork-contributor' },
              author_association: 'FIRST_TIME_CONTRIBUTOR',
              head: { sha: HEAD_SHA, repo: { full_name: 'fork-user/sdlc-guard' } },
              labels: [],
            },
          }),
          listReviews: 'pulls.listReviews',
        },
        repos: {
          getCollaboratorPermissionLevel: async () => {
            const err = new Error('Resource not accessible by integration');
            err.status = 403;
            throw err;
          },
        },
      },
      paginate: async (fn) => {
        if (fn === 'pulls.listReviews') {
          return [
            {
              id: 99,
              user: { login: 'repo-owner', type: 'User' },
              state: 'APPROVED',
              commit_id: HEAD_SHA,
              author_association: 'OWNER',
              submitted_at: '2026-01-01T00:10:00Z',
            },
          ];
        }
        return [];
      },
    };

    const decision = await evaluateRiskGateFromGitHub({
      github,
      context: {
        eventName: 'pull_request_review',
        repo: { owner: 'hro-kit', repo: 'sdlc-guard' },
        payload: { pull_request: { number: 77 } },
        issue: { number: 77 },
      },
      core: { info: () => {} },
      buildAndTestResult: 'success',
      verifyExitCode: 1,
      payload: makePayload(),
      headSha: HEAD_SHA,
    });

    assert.equal(decision.passed, true);
    assert.equal(decision.overridden, true);
    assert.equal(decision.overrideActor, 'repo-owner');
    assert.equal(
      decision.gateStatusLabel,
      'OVERRIDDEN (Approved by @repo-owner)'
    );
  });

  it('finds latest risk-accepted label actor via issue events', () => {
    const actor = findRiskAcceptedLabelActor([
      {
        event: 'labeled',
        created_at: '2026-01-01T00:01:00Z',
        label: { name: 'risk-accepted' },
        actor: { login: 'first-user', type: 'User' },
      },
      {
        event: 'labeled',
        created_at: '2026-01-01T00:05:00Z',
        label: { name: 'risk-accepted' },
        actor: { login: 'latest-maintainer', type: 'User' },
      },
    ]);

    assert.equal(actor?.login, 'latest-maintainer');
  });
});

describe('renderMarkdownReport', () => {
  it('renders OVERRIDDEN gate status and override details clearly', () => {
    const decision = evaluateRiskGate({
      buildAndTestResult: 'success',
      verifyExitCode: 1,
      payload: makePayload(),
      isPullRequest: true,
      isFork: false,
      headSha: HEAD_SHA,
      prAuthorLogin: 'dev',
      reviews: [
        {
          id: 1,
          user: { login: 'alice', type: 'User' },
          state: 'APPROVED',
          commit_id: HEAD_SHA,
          author_association: 'OWNER',
          submitted_at: '2026-01-01T00:01:00Z',
        },
      ],
      permissionsByLogin: new Map([['alice', { permission: 'admin' }]]),
    });

    const md = renderMarkdownReport(makePayload(), makeFeedback(), decision);
    assert.match(md, /\| \*\*Gate Status\*\* \| `OVERRIDDEN \(Approved by @alice\)` \|/);
    assert.match(md, /\| \*\*Risk Override\*\* \| Maintainer PR Approval by `@alice` on `111111111111` \|/);
    assert.match(md, /### Approval Override/);
    assert.match(md, /### Risk Findings \(Accepted via Override\) \(1\)/);
  });

  it('renders FAIL — Reviewer Approval Required with actionable instructions', () => {
    const decision = evaluateRiskGate({
      buildAndTestResult: 'success',
      verifyExitCode: 1,
      payload: makePayload(),
      isPullRequest: true,
      isFork: false,
      headSha: HEAD_SHA,
      prAuthorLogin: 'dev',
    });

    const md = renderMarkdownReport(makePayload(), makeFeedback(), decision);
    assert.match(md, /\| \*\*Gate Status\*\* \| `FAIL — Reviewer Approval Required` \|/);
    assert.match(md, /### Gate Decision/);
    assert.match(md, /risk-accepted/);
    assert.match(md, /APPROVED/);
  });

  it('remains backwards-compatible when gateDecision is omitted', () => {
    const md = renderMarkdownReport(
      makePayload({ overallRisk: 'low', riskFlags: [] }),
      makeFeedback({ status: 'pass', failures: [], nextAction: 'All good.' })
    );
    assert.match(md, /\| \*\*Gate Status\*\* \| `PASS` \|/);
    assert.match(md, /\*\*Next Action:\*\* All good\./);
  });
});
