import type { StaffRole } from './staff.js';

export type BuiltinOutputSchemaName =
  | 'ProductSpec'
  | 'ArchitectureSpec'
  | 'ExecutionPlan'
  | 'ExecutionReport'
  | 'ReviewReport';

const outgoingQuestionSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['to', 'question'],
  properties: {
    to: {
      type: 'string',
      pattern: '^[a-z0-9][a-z0-9-_]{0,63}$',
    },
    question: { type: 'string', minLength: 1 },
    blocking: { type: 'boolean' },
  },
};

const workSliceJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'title', 'description', 'allowedWriteGlobs'],
  properties: {
    id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-_]{0,63}$' },
    title: { type: 'string', minLength: 1 },
    description: { type: 'string', minLength: 1 },
    allowedWriteGlobs: {
      type: 'array',
      minItems: 1,
      items: { type: 'string', minLength: 1 },
    },
    targetPaths: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
    },
    acceptanceCriteriaIds: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
    },
    dependsOn: {
      type: 'array',
      items: { type: 'string', pattern: '^[a-z0-9][a-z0-9-_]{0,63}$' },
    },
    verificationCommands: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
    },
    riskLevel: {
      type: 'string',
      enum: ['low', 'medium', 'high', 'critical'],
    },
  },
};

const productSpecJsonSchema: Record<string, unknown> = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'ProductSpec',
  type: 'object',
  additionalProperties: false,
  required: [
    'title',
    'problemStatement',
    'targetUsers',
    'goals',
    'nonGoals',
    'acceptanceCriteria',
    'constraints',
    'handoffNotesForArchitect',
    'questions',
  ],
  properties: {
    title: { type: 'string', minLength: 1 },
    problemStatement: { type: 'string', minLength: 1 },
    targetUsers: { type: 'array', minItems: 1, items: { type: 'string' } },
    goals: { type: 'array', minItems: 1, items: { type: 'string' } },
    nonGoals: { type: 'array', items: { type: 'string' } },
    acceptanceCriteria: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'requirement', 'verificationMethod', 'priority'],
        properties: {
          id: { type: 'string' },
          requirement: { type: 'string' },
          verificationMethod: {
            type: 'string',
            enum: ['unit-test', 'integration-test', 'schema-check', 'manual-review', 'ci-check'],
          },
          priority: { type: 'string', enum: ['must', 'should', 'could'] },
        },
      },
    },
    constraints: { type: 'array', items: { type: 'string' } },
    handoffNotesForArchitect: { type: 'string' },
    questions: { type: 'array', items: outgoingQuestionSchema },
  },
};

const architectureSpecJsonSchema: Record<string, unknown> = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'ArchitectureSpec',
  type: 'object',
  additionalProperties: false,
  required: [
    'summary',
    'modules',
    'contractsAndSchemas',
    'decisions',
    'securityAndIsolationInvariants',
    'riskSurfaces',
    'questions',
  ],
  properties: {
    summary: { type: 'string', minLength: 1 },
    modules: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'path', 'responsibility', 'licenseBoundary', 'dependsOn'],
        properties: {
          name: { type: 'string' },
          path: { type: 'string' },
          responsibility: { type: 'string' },
          licenseBoundary: { type: 'string', enum: ['oss', 'ee'] },
          dependsOn: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    contractsAndSchemas: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'description', 'definitionHint'],
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          definitionHint: { type: 'string' },
        },
      },
    },
    decisions: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'decision', 'rationale', 'tradeoffs'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          decision: { type: 'string' },
          rationale: { type: 'string' },
          tradeoffs: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    securityAndIsolationInvariants: { type: 'array', minItems: 1, items: { type: 'string' } },
    riskSurfaces: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['area', 'level', 'mitigation'],
        properties: {
          area: { type: 'string' },
          level: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
          mitigation: { type: 'string' },
        },
      },
    },
    workSlices: {
      type: 'array',
      items: workSliceJsonSchema,
    },
    handoffNotes: { type: 'string', minLength: 1 },
    handoffNotesForPlanner: { type: 'string' },
    questions: { type: 'array', items: outgoingQuestionSchema },
  },
};

const executionPlanJsonSchema: Record<string, unknown> = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'ExecutionPlan',
  type: 'object',
  additionalProperties: false,
  required: [
    'summary',
    'prerequisites',
    'tasks',
    'globalVerificationCommands',
    'rollbackStrategy',
    'handoffNotesForExecutor',
    'questions',
  ],
  properties: {
    summary: { type: 'string', minLength: 1 },
    prerequisites: { type: 'array', items: { type: 'string' } },
    tasks: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'title',
          'description',
          'filesToCreateOrModify',
          'acceptanceCriteriaIds',
          'verificationCommands',
          'riskLevel',
        ],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          filesToCreateOrModify: { type: 'array', minItems: 1, items: { type: 'string' } },
          acceptanceCriteriaIds: { type: 'array', items: { type: 'string' } },
          verificationCommands: { type: 'array', items: { type: 'string' } },
          riskLevel: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        },
      },
    },
    globalVerificationCommands: { type: 'array', minItems: 1, items: { type: 'string' } },
    rollbackStrategy: { type: 'string' },
    handoffNotesForExecutor: { type: 'string' },
    questions: { type: 'array', items: outgoingQuestionSchema },
  },
};

const executionReportJsonSchema: Record<string, unknown> = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'ExecutionReport',
  type: 'object',
  additionalProperties: false,
  required: [
    'summary',
    'completedTaskIds',
    'blockedTaskIds',
    'changedFiles',
    'intentChecklist',
    'verificationRuns',
    'overallRisk',
    'riskFlags',
    'followUpNotes',
    'questions',
  ],
  properties: {
    summary: { type: 'string', minLength: 1 },
    completedTaskIds: { type: 'array', items: { type: 'string' } },
    blockedTaskIds: { type: 'array', items: { type: 'string' } },
    changedFiles: { type: 'array', items: { type: 'string' } },
    intentChecklist: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['criterionId', 'requirement', 'status', 'evidence'],
        properties: {
          criterionId: { type: 'string' },
          requirement: { type: 'string' },
          status: { type: 'string', enum: ['met', 'partial', 'missing'] },
          evidence: { type: 'string' },
        },
      },
    },
    verificationRuns: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['command', 'exitCode', 'passed', 'outputSummary'],
        properties: {
          command: { type: 'string' },
          exitCode: { type: 'integer' },
          passed: { type: 'boolean' },
          outputSummary: { type: 'string' },
        },
      },
    },
    overallRisk: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
    riskFlags: { type: 'array', items: { type: 'string' } },
    followUpNotes: { type: 'string' },
    questions: { type: 'array', items: outgoingQuestionSchema },
  },
};

const reviewReportJsonSchema: Record<string, unknown> = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'ReviewReport',
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'verdict', 'overallRisk', 'findings', 'checkedPaths', 'questions'],
  properties: {
    reviewerId: { type: 'string', pattern: '^[a-z0-9][a-z0-9-_]{0,63}$' },
    summary: { type: 'string', minLength: 1 },
    verdict: { type: 'string', enum: ['approve', 'request_changes', 'comment'] },
    overallRisk: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'severity', 'category', 'summary', 'recommendation', 'blocking'],
        properties: {
          id: { type: 'string', minLength: 1 },
          severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
          category: { type: 'string', minLength: 1 },
          filePath: { type: 'string' },
          summary: { type: 'string', minLength: 1 },
          recommendation: { type: 'string', minLength: 1 },
          blocking: { type: 'boolean' },
        },
      },
    },
    checkedPaths: { type: 'array', items: { type: 'string' } },
    questions: { type: 'array', items: outgoingQuestionSchema },
  },
};

export const BUILTIN_OUTPUT_JSON_SCHEMAS: Record<
  BuiltinOutputSchemaName,
  Record<string, unknown>
> = {
  ProductSpec: productSpecJsonSchema,
  ArchitectureSpec: architectureSpecJsonSchema,
  ExecutionPlan: executionPlanJsonSchema,
  ExecutionReport: executionReportJsonSchema,
  ReviewReport: reviewReportJsonSchema,
};

export const ROLE_JSON_SCHEMAS: Record<StaffRole, Record<string, unknown>> = {
  'product-manager': productSpecJsonSchema,
  architect: architectureSpecJsonSchema,
  planner: executionPlanJsonSchema,
  executor: executionReportJsonSchema,
};
