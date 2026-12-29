import { WorkflowDefinitionSchema, type WorkflowDefinition } from '@hro-kit/schemas';

export const BUILTIN_WORKFLOW_PRESETS: Readonly<Record<string, WorkflowDefinition>> = {
  'pm-arch-exec': WorkflowDefinitionSchema.parse({
    version: '2',
    id: 'pm-arch-exec',
    name: 'PM -> Architect -> Executor <-> Verify',
    description:
      'Modern planner-free Software Factory workflow: Product Manager -> Architect (with optional workSlices) -> Executor <-> deterministic verify-cli remediation loop.',
    defaultAutonomy: 'risk-gated',
    defaultGate: {
      mode: 'when',
      when: { blockingQuestionsToHuman: true },
    },
    requireStartApproval: false,
    maxConcurrency: 4,
    nodes: [
      {
        id: 'product-manager',
        kind: 'agent',
        label: 'Product Manager',
        agentId: 'product-manager',
        dependsOn: [],
        gate: {
          mode: 'when',
          when: { blockingQuestionsToHuman: true },
        },
      },
      {
        id: 'architect',
        kind: 'agent',
        label: 'Architect',
        agentId: 'architect',
        dependsOn: ['product-manager'],
        inputs: ['product-manager'],
        gate: {
          mode: 'when',
          when: { blockingQuestionsToHuman: true },
        },
      },
      {
        id: 'executor',
        kind: 'agent',
        label: 'Executor',
        agentId: 'executor',
        dependsOn: ['architect'],
        inputs: ['product-manager', 'architect'],
        fanOut: {
          sourceNodeId: 'architect',
          field: 'workSlices',
          overlapPolicy: 'serialize',
        },
        gate: {
          mode: 'when',
          when: { blockingQuestionsToHuman: true, guardViolation: true },
        },
      },
      {
        id: 'verify',
        kind: 'verify',
        label: 'Deterministic verify-cli Gate',
        dependsOn: ['executor'],
        verifier: 'verify-cli',
        failOn: 'high',
        requireAllIntentCriteriaMet: true,
        remediation: {
          targetNodeId: 'executor',
          maxRetries: 2,
          onExhausted: 'interrupt',
        },
        gate: {
          mode: 'when',
          when: {
            minRisk: 'high',
            riskCategories: ['db-migration', 'auth-security'],
            unmetIntentCriteria: true,
            retriesExhausted: true,
            verificationFailed: true,
          },
        },
      },
    ],
  }),

  'arch-only': WorkflowDefinitionSchema.parse({
    version: '2',
    id: 'arch-only',
    name: 'Architect Only (Read-Only Design Check)',
    description:
      'Read-only architectural review and design workflow: runs Architect directly from goal and context files to produce an ArchitectureSpec with zero workspace mutations.',
    defaultAutonomy: 'risk-gated',
    defaultGate: {
      mode: 'when',
      when: { blockingQuestionsToHuman: true },
    },
    requireStartApproval: false,
    maxConcurrency: 1,
    nodes: [
      {
        id: 'architect',
        kind: 'agent',
        label: 'Architect',
        agentId: 'architect',
        dependsOn: [],
        gate: {
          mode: 'when',
          when: { blockingQuestionsToHuman: true },
        },
      },
    ],
  }),

  'arch-exec': WorkflowDefinitionSchema.parse({
    version: '2',
    id: 'arch-exec',
    name: 'Architect -> Executor <-> Verify',
    description:
      'Architect-entry Software Factory workflow (skips Product Manager): Architect (with optional workSlices) -> Executor <-> deterministic verify-cli remediation loop.',
    defaultAutonomy: 'risk-gated',
    defaultGate: {
      mode: 'when',
      when: { blockingQuestionsToHuman: true },
    },
    requireStartApproval: false,
    maxConcurrency: 4,
    nodes: [
      {
        id: 'architect',
        kind: 'agent',
        label: 'Architect',
        agentId: 'architect',
        dependsOn: [],
        gate: {
          mode: 'when',
          when: { blockingQuestionsToHuman: true },
        },
      },
      {
        id: 'executor',
        kind: 'agent',
        label: 'Executor',
        agentId: 'executor',
        dependsOn: ['architect'],
        inputs: ['architect'],
        fanOut: {
          sourceNodeId: 'architect',
          field: 'workSlices',
          overlapPolicy: 'serialize',
        },
        gate: {
          mode: 'when',
          when: { blockingQuestionsToHuman: true, guardViolation: true },
        },
      },
      {
        id: 'verify',
        kind: 'verify',
        label: 'Deterministic verify-cli Gate',
        dependsOn: ['executor'],
        verifier: 'verify-cli',
        failOn: 'high',
        requireAllIntentCriteriaMet: true,
        remediation: {
          targetNodeId: 'executor',
          maxRetries: 2,
          onExhausted: 'interrupt',
        },
        gate: {
          mode: 'when',
          when: {
            minRisk: 'high',
            riskCategories: ['db-migration', 'auth-security'],
            unmetIntentCriteria: true,
            retriesExhausted: true,
            verificationFailed: true,
          },
        },
      },
    ],
  }),

  'legacy-4-stage': WorkflowDefinitionSchema.parse({
    version: '2',
    id: 'legacy-4-stage',
    name: 'Legacy 4-Stage Pipeline (PM -> Architect -> Planner -> Executor)',
    description:
      'Classic v1 4-role supervised pipeline with explicit human approval gates after every stage.',
    defaultAutonomy: 'supervised',
    defaultGate: { mode: 'always' },
    requireStartApproval: true,
    maxConcurrency: 1,
    nodes: [
      {
        id: 'product-manager',
        kind: 'agent',
        label: 'Product Manager',
        agentId: 'product-manager',
        dependsOn: [],
        gate: { mode: 'always' },
      },
      {
        id: 'architect',
        kind: 'agent',
        label: 'Architect',
        agentId: 'architect',
        dependsOn: ['product-manager'],
        inputs: ['product-manager'],
        gate: { mode: 'always' },
      },
      {
        id: 'planner',
        kind: 'agent',
        label: 'Planner',
        agentId: 'planner',
        dependsOn: ['architect'],
        inputs: ['product-manager', 'architect'],
        gate: { mode: 'always' },
      },
      {
        id: 'executor',
        kind: 'agent',
        label: 'Executor',
        agentId: 'executor',
        dependsOn: ['planner'],
        inputs: ['product-manager', 'architect', 'planner'],
        gate: { mode: 'always' },
      },
    ],
  }),

  'quick-fix': WorkflowDefinitionSchema.parse({
    version: '2',
    id: 'quick-fix',
    name: 'Quick Fix (Executor <-> Verify)',
    description:
      'Low-latency bugfix workflow: direct coding Executor paired with a bounded deterministic verify-cli self-healing loop and conditional risk gate.',
    defaultAutonomy: 'risk-gated',
    defaultGate: { mode: 'never' },
    requireStartApproval: false,
    maxConcurrency: 2,
    nodes: [
      {
        id: 'executor',
        kind: 'agent',
        label: 'Executor',
        agentId: 'executor',
        dependsOn: [],
        gate: {
          mode: 'when',
          when: { blockingQuestionsToHuman: true, guardViolation: true },
        },
      },
      {
        id: 'verify',
        kind: 'verify',
        label: 'Deterministic verify-cli Gate',
        dependsOn: ['executor'],
        verifier: 'verify-cli',
        failOn: 'high',
        remediation: {
          targetNodeId: 'executor',
          maxRetries: 2,
          onExhausted: 'interrupt',
        },
        gate: {
          mode: 'when',
          when: {
            minRisk: 'high',
            riskCategories: ['db-migration', 'auth-security'],
            retriesExhausted: true,
            verificationFailed: true,
          },
        },
      },
    ],
  }),

  'feature-factory': WorkflowDefinitionSchema.parse({
    version: '2',
    id: 'feature-factory',
    name: 'Feature Factory (WorkSlices + Verify Loop + Parallel Security/QA + Release Gate)',
    description:
      'Full Software Factory DAG: PM -> Architect (workSlices) -> Executor <-> Verify -> concurrent Security & QA Reviewers -> Human Release Sign-Off.',
    defaultAutonomy: 'risk-gated',
    defaultGate: {
      mode: 'when',
      when: { blockingQuestionsToHuman: true },
    },
    requireStartApproval: false,
    maxConcurrency: 4,
    nodes: [
      {
        id: 'product-manager',
        kind: 'agent',
        label: 'Product Manager',
        agentId: 'product-manager',
        dependsOn: [],
      },
      {
        id: 'architect',
        kind: 'agent',
        label: 'Architect',
        agentId: 'architect',
        dependsOn: ['product-manager'],
        inputs: ['product-manager'],
      },
      {
        id: 'executor',
        kind: 'agent',
        label: 'Executor',
        agentId: 'executor',
        dependsOn: ['architect'],
        inputs: ['product-manager', 'architect'],
        fanOut: {
          sourceNodeId: 'architect',
          field: 'workSlices',
          overlapPolicy: 'serialize',
        },
      },
      {
        id: 'verify',
        kind: 'verify',
        label: 'Deterministic verify-cli Gate',
        dependsOn: ['executor'],
        verifier: 'verify-cli',
        failOn: 'high',
        requireAllIntentCriteriaMet: true,
        remediation: {
          targetNodeId: 'executor',
          maxRetries: 2,
          onExhausted: 'interrupt',
        },
        gate: {
          mode: 'when',
          when: {
            minRisk: 'high',
            riskCategories: ['db-migration', 'auth-security'],
            unmetIntentCriteria: true,
            retriesExhausted: true,
            verificationFailed: true,
          },
        },
      },
      {
        id: 'security-review',
        kind: 'agent',
        label: 'Security Reviewer',
        agentId: 'security-reviewer',
        dependsOn: ['verify'],
        inputs: ['product-manager', 'architect', 'executor'],
        gate: {
          mode: 'when',
          when: { reviewBlockingFindings: true, blockingQuestionsToHuman: true },
        },
      },
      {
        id: 'qa-review',
        kind: 'agent',
        label: 'QA Reviewer',
        agentId: 'qa-reviewer',
        dependsOn: ['verify'],
        inputs: ['product-manager', 'architect', 'executor'],
        gate: {
          mode: 'when',
          when: { reviewBlockingFindings: true, blockingQuestionsToHuman: true },
        },
      },
      {
        id: 'release-signoff',
        kind: 'human',
        label: 'Release Sign-Off',
        dependsOn: ['security-review', 'qa-review'],
        prompt:
          'Review deterministic VerificationPayload plus parallel Security & QA ReviewReports before final sign-off.',
        gate: { mode: 'always' },
      },
    ],
  }),
};
