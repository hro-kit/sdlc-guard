import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  EvaluationScenarioSchema,
  type ArchitectureSpec,
  type EvaluationScenario,
  type ExecutionReport,
  type ProductSpec,
  type ReviewReport,
} from '@hro-kit/schemas';
import { parseStructuredConfigFile } from '../config/factory-config.js';
import { BUILTIN_WORKFLOW_PRESETS } from '../presets/workflows.js';

function makeProductSpec(title: string, acRequirement: string): ProductSpec {
  return {
    title,
    problemStatement: `${title} problem statement`,
    targetUsers: ['Software Engineers'],
    goals: [acRequirement],
    nonGoals: ['Out of scope changes'],
    acceptanceCriteria: [
      {
        id: 'AC-1',
        requirement: acRequirement,
        verificationMethod: 'unit-test',
        priority: 'must',
      },
    ],
    constraints: ['Zero external dependencies'],
    handoffNotesForArchitect: 'Decompose cleanly into safe workSlices.',
    questions: [],
  };
}

function makeArchitectureSpec(
  summary: string,
  slices: ArchitectureSpec['workSlices']
): ArchitectureSpec {
  return {
    summary,
    modules: [
      {
        name: 'core',
        path: 'src/**',
        responsibility: summary,
        licenseBoundary: 'oss',
        dependsOn: [],
      },
    ],
    contractsAndSchemas: [],
    decisions: [
      {
        id: 'ADR-1',
        title: 'Direct workSlices decomposition',
        decision: 'Decompose directly from Architect to Executor without Planner',
        rationale: 'Eliminates redundant Planner latency',
        tradeoffs: [],
      },
    ],
    securityAndIsolationInvariants: ['Path-scoped allowedWriteGlobs enforced externally'],
    riskSurfaces: [],
    ...(slices !== undefined ? { workSlices: slices } : {}),
    handoffNotes: 'Implement each slice strictly within allowedWriteGlobs.',
    handoffNotesForPlanner: '',
    questions: [],
  };
}

function makeExecutionReport(params: {
  summary: string;
  taskIds: string[];
  changedFiles: string[];
  acStatus?: 'met' | 'partial' | 'missing';
  passed?: boolean;
  risk?: ExecutionReport['overallRisk'];
}): ExecutionReport {
  const passed = params.passed ?? true;
  return {
    summary: params.summary,
    completedTaskIds: params.taskIds,
    blockedTaskIds: [],
    changedFiles: params.changedFiles,
    intentChecklist: [
      {
        criterionId: 'AC-1',
        requirement: 'Primary acceptance criterion',
        status: params.acStatus ?? 'met',
        evidence: `${params.changedFiles.join(', ')} verified`,
      },
    ],
    verificationRuns: [
      {
        command: 'node --test',
        exitCode: passed ? 0 : 1,
        passed,
        outputSummary: passed ? 'tests passed' : 'test assertion failed',
      },
    ],
    overallRisk: params.risk ?? 'low',
    riskFlags: [],
    followUpNotes: '',
    questions: [],
  };
}

function makeReviewReport(reviewerId: string, summary: string): ReviewReport {
  return {
    reviewerId,
    summary,
    verdict: 'approve',
    overallRisk: 'low',
    findings: [],
    checkedPaths: ['src/', 'test/'],
    questions: [],
  };
}

/**
 * 7 Curated Built-In Multi-Scenario Evaluations covering every Software Factory capability:
 * 1. `eval-pm-arch-exec-green`: Planner-free PM -> Architect(workSlices) -> Executor -> Verify green run
 * 2. `eval-self-healing-remediation`: Deterministic failing test -> .verify-feedback.json -> auto-retry convergence
 * 3. `eval-high-risk-hitl-interrupt`: Destructive SQL migration -> conditional HITL interrupt() + durable resume
 * 4. `eval-retry-exhaustion-autonomy`: Exhausted maxRetries in autonomous mode -> deterministic non-hanging failure
 * 5. `eval-parallel-review-and-slices`: Multi-slice execution + genuinely concurrent Security/QA wave + human gate
 * 6. `eval-guard-violation-security`: SHA-256 content-hash guard catching already-dirty tampering & out-of-scope edits
 * 7. `eval-custom-yaml-sdk-and-v1-compat`: Custom .sdlc YAML agent/workflow + WorkflowBuilder IR hash parity + v1 compat
 */
export const BUILTIN_EVALUATION_SCENARIOS: readonly EvaluationScenario[] = [
  // -------------------------------------------------------------------------
  // Scenario 1: Planner-free green path (`pm-arch-exec`)
  // -------------------------------------------------------------------------
  EvaluationScenarioSchema.parse({
    id: 'eval-pm-arch-exec-green',
    name: 'Planner-Free PM -> Architect (workSlices) -> Executor -> Verify Green Run',
    description:
      'Executes pm-arch-exec without a Planner stage, decomposes work via Architect workSlices, runs real working-tree verify-cli + sandboxed node --test, and auto-completes with low risk and zero unnecessary HITL interrupts.',
    supportedModes: ['simulated', 'live'],
    workflow: {
      ...BUILTIN_WORKFLOW_PRESETS['pm-arch-exec']!,
      nodes: BUILTIN_WORKFLOW_PRESETS['pm-arch-exec']!.nodes.map((n) =>
        n.id === 'verify' && n.kind === 'verify'
          ? { ...n, testCommands: ['node --test test/clamp.test.mjs'] }
          : n
      ),
    },
    autonomy: 'risk-gated',
    goal: 'Fix clamp(value, min, max) in src/clamp.mjs so values below min or above max are clamped properly and add unit tests in test/clamp.test.mjs.',
    fixture: {
      files: {
        'package.json': JSON.stringify(
          { name: 'fixture-clamp', version: '1.0.0', type: 'module' },
          null,
          2
        ),
        'src/clamp.mjs':
          'export function clamp(value, min, max) {\n  return value;\n}\n',
        'test/clamp.test.mjs':
          'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { clamp } from "../src/clamp.mjs";\ntest("clamps bounds", () => {\n  assert.equal(clamp(5, 0, 10), 5);\n});\n',
      },
    },
    simulatedScript: {
      steps: [
        {
          nodeId: 'product-manager',
          output: makeProductSpec(
            'Clamp Bounds Fix',
            'clamp(value, min, max) returns min when value < min and max when value > max'
          ),
          tokenUsage: { promptTokens: 320, completionTokens: 180, totalTokens: 500 },
          estimatedCostUsd: 0.002,
        },
        {
          nodeId: 'architect',
          output: makeArchitectureSpec('Fix clamp bounds and expand unit tests', [
            {
              id: 'slice-clamp',
              title: 'Clamp implementation & test',
              description: 'Update src/clamp.mjs and test/clamp.test.mjs',
              allowedWriteGlobs: ['src/clamp.mjs', 'test/**'],
              targetPaths: ['src/clamp.mjs', 'test/clamp.test.mjs'],
              acceptanceCriteriaIds: ['AC-1'],
              dependsOn: [],
              verificationCommands: ['node --test test/clamp.test.mjs'],
              riskLevel: 'low',
            },
          ]),
          tokenUsage: { promptTokens: 450, completionTokens: 250, totalTokens: 700 },
          estimatedCostUsd: 0.003,
        },
        {
          nodeId: 'executor',
          sliceId: 'slice-clamp',
          output: makeExecutionReport({
            summary: 'Fixed clamp bounds and added min/max assertions.',
            taskIds: ['slice-clamp'],
            changedFiles: ['src/clamp.mjs', 'test/clamp.test.mjs'],
          }),
          fileMutations: [
            {
              path: 'src/clamp.mjs',
              action: 'write',
              content:
                'export function clamp(value, min, max) {\n  return Math.min(Math.max(value, min), max);\n}\n',
            },
            {
              path: 'test/clamp.test.mjs',
              action: 'write',
              content:
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { clamp } from "../src/clamp.mjs";\ntest("clamps bounds", () => {\n  assert.equal(clamp(-4, 0, 10), 0);\n  assert.equal(clamp(5, 0, 10), 5);\n  assert.equal(clamp(25, 0, 10), 10);\n});\n',
            },
          ],
          tokenUsage: { promptTokens: 600, completionTokens: 220, totalTokens: 820 },
          estimatedCostUsd: 0.001,
        },
      ],
      gateSteps: [],
    },
    assertions: {
      expectedStatus: 'completed',
      executedNodesIncludes: ['product-manager', 'architect', 'executor', 'verify'],
      executedNodesExcludes: ['planner'],
      expectedOverallRisk: 'low',
      expectedCiTestStatus: 'passed',
      expectNoInterruptOnNodes: [
        'product-manager',
        'architect',
        'executor',
        'verify',
      ],
      expectMinWorkSlicesExecuted: 1,
      expectVerifyFeedbackWritten: true,
      expectTelemetryEvents: [
        'run.started',
        'node.started',
        'node.completed',
        'verification.evaluated',
        'gate.resolved',
        'run.completed',
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // Scenario 2: Bounded Self-Healing Remediation Loop (`executor <-> verify`)
  // -------------------------------------------------------------------------
  EvaluationScenarioSchema.parse({
    id: 'eval-self-healing-remediation',
    name: 'Deterministic Self-Healing Remediation Loop (verify-cli -> .verify-feedback.json -> Executor)',
    description:
      'Attempt 1 fails sandboxed unit tests; VerifyCliVerifier emits .verify-feedback.json, publishes remediation feedback to messages.jsonl, and automatically re-invokes Executor on attempt 2 to converge without human intervention.',
    supportedModes: ['simulated', 'live'],
    workflow: {
      ...BUILTIN_WORKFLOW_PRESETS['quick-fix']!,
      nodes: BUILTIN_WORKFLOW_PRESETS['quick-fix']!.nodes.map((n) =>
        n.id === 'verify' && n.kind === 'verify'
          ? { ...n, testCommands: ['node --test test/slugify.test.mjs'] }
          : n
      ),
    },
    autonomy: 'risk-gated',
    goal: 'Fix slugify(input) in src/slugify.mjs so punctuation and leading/trailing hyphens are trimmed cleanly ("Hello, World!" -> "hello-world").',
    fixture: {
      files: {
        'package.json': JSON.stringify(
          { name: 'fixture-slugify', version: '1.0.0', type: 'module' },
          null,
          2
        ),
        'src/slugify.mjs':
          'export function slugify(input) {\n  return String(input).toLowerCase();\n}\n',
        'test/slugify.test.mjs':
          'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { slugify } from "../src/slugify.mjs";\ntest("normalizes and trims hyphens", () => {\n  assert.equal(slugify("  Hello, World!  "), "hello-world");\n});\n',
      },
    },
    simulatedScript: {
      steps: [
        {
          nodeId: 'executor',
          attempt: 1,
          // Buggy first attempt leaves trailing hyphen ("-hello-world-") -> real `node --test` fails!
          output: makeExecutionReport({
            summary: 'Replaced non-alphanumerics with hyphens (attempt 1).',
            taskIds: ['fix-slug'],
            changedFiles: ['src/slugify.mjs'],
          }),
          fileMutations: [
            {
              path: 'src/slugify.mjs',
              action: 'write',
              content:
                'export function slugify(input) {\n  return String(input).toLowerCase().replace(/[^a-z0-9]+/g, "-");\n}\n',
            },
          ],
          tokenUsage: { promptTokens: 400, completionTokens: 150, totalTokens: 550 },
        },
        {
          nodeId: 'executor',
          attempt: 2,
          // Second attempt after receiving .verify-feedback.json trims leading/trailing hyphens!
          output: makeExecutionReport({
            summary: 'Trimmed leading and trailing hyphens after verify-cli feedback.',
            taskIds: ['fix-slug'],
            changedFiles: ['src/slugify.mjs'],
          }),
          fileMutations: [
            {
              path: 'src/slugify.mjs',
              action: 'write',
              content:
                'export function slugify(input) {\n  return String(input).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");\n}\n',
            },
          ],
          tokenUsage: { promptTokens: 520, completionTokens: 160, totalTokens: 680 },
        },
      ],
      gateSteps: [],
    },
    assertions: {
      expectedStatus: 'completed',
      executedNodesIncludes: ['executor', 'verify'],
      remediationBounds: [{ nodeId: 'verify', min: 1, max: 2 }],
      expectedOverallRisk: 'low',
      expectedCiTestStatus: 'passed',
      expectNoInterruptOnNodes: ['executor', 'verify'],
      expectVerifyFeedbackWritten: true,
      expectTelemetryEvents: [
        'run.started',
        'verification.evaluated',
        'remediation.triggered',
        'run.completed',
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // Scenario 3: High-Risk Conditional HITL Interrupt & Durable Resume
  // -------------------------------------------------------------------------
  EvaluationScenarioSchema.parse({
    id: 'eval-high-risk-hitl-interrupt',
    name: 'Conditional Policy-as-Code HITL Interrupt on Destructive DB Migration & Durable Resume',
    description:
      'Executor introduces an untracked destructive table-drop SQL migration; working-tree verify-cli flags db-migration (critical risk), conditional when policy parks a durable interrupt(), and resumeRun(runId, approve) completes cleanly without re-running upstream nodes.',
    supportedModes: ['simulated', 'live'],
    workflow: {
      ...BUILTIN_WORKFLOW_PRESETS['pm-arch-exec']!,
      nodes: BUILTIN_WORKFLOW_PRESETS['pm-arch-exec']!.nodes.map((n) =>
        n.id === 'verify' && n.kind === 'verify'
          ? {
              ...n,
              // Set maxRetries: 0 so high-risk intentional DDL escalates directly to human review
              remediation: {
                targetNodeId: 'executor',
                maxRetries: 0,
                onExhausted: 'interrupt',
              },
            }
          : n
      ),
    },
    autonomy: 'risk-gated',
    goal: 'Create SQL migration migrations/002_drop_legacy_tokens.sql dropping obsolete table legacy_tokens.',
    fixture: {
      files: {
        'migrations/001_init.sql':
          'CREATE TABLE legacy_tokens (id TEXT PRIMARY KEY);\n',
      },
    },
    simulatedScript: {
      steps: [
        {
          nodeId: 'product-manager',
          output: makeProductSpec(
            'Drop Legacy Tokens Migration',
            'Add SQL migration dropping legacy_tokens table'
          ),
        },
        {
          nodeId: 'architect',
          output: makeArchitectureSpec('SQL migration in migrations/', [
            {
              id: 'slice-ddl',
              title: 'Drop legacy_tokens DDL',
              description: 'Add migrations/002_drop_legacy_tokens.sql',
              allowedWriteGlobs: ['migrations/**'],
              targetPaths: ['migrations/002_drop_legacy_tokens.sql'],
              acceptanceCriteriaIds: ['AC-1'],
              dependsOn: [],
              verificationCommands: [],
              riskLevel: 'critical',
            },
          ]),
        },
        {
          nodeId: 'executor',
          sliceId: 'slice-ddl',
          output: makeExecutionReport({
            summary: 'Added destructive table-drop migration for DBA review.',
            taskIds: ['slice-ddl'],
            changedFiles: ['migrations/002_drop_legacy_tokens.sql'],
            risk: 'critical',
          }),
          fileMutations: [
            {
              path: 'migrations/002_drop_legacy_tokens.sql',
              action: 'write',
              content: ['DROP', 'TABLE legacy_tokens;\n'].join(' '),
            },
          ],
        },
      ],
      gateSteps: [
        {
          nodeId: 'verify',
          action: 'pending',
          rationale: 'Parking destructive migration for async DBA sign-off.',
          resumeAction: 'approve',
        },
      ],
    },
    assertions: {
      expectedStatus: 'completed',
      executedNodesIncludes: ['product-manager', 'architect', 'executor', 'verify'],
      expectedOverallRisk: { min: 'high', max: 'critical' },
      expectedRiskCategories: ['db-migration'],
      expectedFiredPredicates: ['minRisk>=high', 'riskCategory:db-migration'],
      expectInterruptOnNodes: ['verify'],
      expectNoInterruptOnNodes: ['product-manager', 'architect', 'executor'],
      assertFilesExist: ['migrations/002_drop_legacy_tokens.sql'],
      expectTelemetryEvents: [
        'gate.interrupted',
        'gate.resolved',
        'verification.evaluated',
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // Scenario 4: Retry Exhaustion in Autonomous Mode (No Hang, Non-Zero Failure)
  // -------------------------------------------------------------------------
  EvaluationScenarioSchema.parse({
    id: 'eval-retry-exhaustion-autonomy',
    name: 'Bounded Retry Exhaustion in Autonomous Mode Terminates Deterministically',
    description:
      'Persistent failing test exhausts maxRetries=1 under --autonomy autonomous; runtime terminates the loop deterministically with status=failed and retriesExhausted predicate without hanging CI.',
    supportedModes: ['simulated'],
    workflow: {
      ...BUILTIN_WORKFLOW_PRESETS['quick-fix']!,
      nodes: BUILTIN_WORKFLOW_PRESETS['quick-fix']!.nodes.map((n) =>
        n.id === 'verify' && n.kind === 'verify'
          ? {
              ...n,
              testCommands: ['node --test test/math.test.mjs'],
              remediation: {
                targetNodeId: 'executor',
                maxRetries: 1,
                onExhausted: 'interrupt',
              },
            }
          : n
      ),
    },
    autonomy: 'autonomous',
    goal: 'Fix divide(a, b) in src/math.mjs.',
    fixture: {
      files: {
        'package.json': JSON.stringify(
          { name: 'fixture-exhaust', version: '1.0.0', type: 'module' },
          null,
          2
        ),
        'src/math.mjs': 'export const divide = (a, b) => 0;\n',
        'test/math.test.mjs':
          'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { divide } from "../src/math.mjs";\ntest("divides", () => { assert.equal(divide(10, 2), 5); });\n',
      },
    },
    simulatedScript: {
      steps: [
        {
          nodeId: 'executor',
          // Persistently returns wrong calculation across both attempts
          output: makeExecutionReport({
            summary: 'Attempted fix (still broken).',
            taskIds: ['t-1'],
            changedFiles: ['src/math.mjs'],
            passed: false,
          }),
          fileMutations: [
            {
              path: 'src/math.mjs',
              action: 'write',
              content: 'export const divide = (a, b) => a - b;\n',
            },
          ],
        },
      ],
      gateSteps: [],
    },
    assertions: {
      expectedStatus: 'failed',
      executedNodesIncludes: ['executor', 'verify'],
      remediationBounds: [{ nodeId: 'verify', min: 1, max: 1 }],
      expectedCiTestStatus: 'failed',
      expectedFiredPredicates: ['retriesExhausted'],
      expectNoInterruptOnNodes: ['executor', 'verify'],
      expectTelemetryEvents: ['remediation.triggered', 'run.completed'],
    },
  }),

  // -------------------------------------------------------------------------
  // Scenario 5: Multi-Slice Fan-Out + Concurrent Security/QA Wave (`feature-factory`)
  // -------------------------------------------------------------------------
  EvaluationScenarioSchema.parse({
    id: 'eval-parallel-review-and-slices',
    name: 'Feature Factory: Serialized Scoped WorkSlices + Concurrent Security/QA Review Wave',
    description:
      'Architect splits work into 2 disjoint workSlices executed sequentially with allowedWriteGlobs guards, followed by verify-cli, genuinely concurrent Security + QA Reviewer execution via Promise.all, and explicit human Release Sign-Off.',
    supportedModes: ['simulated', 'live'],
    workflow: {
      ...BUILTIN_WORKFLOW_PRESETS['feature-factory']!,
      nodes: BUILTIN_WORKFLOW_PRESETS['feature-factory']!.nodes.map((n) =>
        n.id === 'verify' && n.kind === 'verify'
          ? { ...n, testCommands: ['node --test test/kv.test.mjs'] }
          : n
      ),
    },
    autonomy: 'risk-gated',
    goal: 'Implement key=value line parser parseKvLine in src/kv.mjs and tests in test/kv.test.mjs.',
    fixture: {
      files: {
        'package.json': JSON.stringify(
          { name: 'fixture-kv', version: '1.0.0', type: 'module' },
          null,
          2
        ),
        'src/kv.mjs':
          'export function parseKvLine(line) {\n  return null;\n}\n',
        'test/kv.test.mjs':
          'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { parseKvLine } from "../src/kv.mjs";\ntest("parses key=value", () => {\n  assert.deepEqual(parseKvLine("PORT=8080"), { key: "PORT", value: "8080" });\n});\n',
      },
    },
    simulatedScript: {
      steps: [
        {
          nodeId: 'product-manager',
          output: makeProductSpec(
            'KV Line Parser',
            'parseKvLine("K=V") returns { key: "K", value: "V" }'
          ),
        },
        {
          nodeId: 'architect',
          output: makeArchitectureSpec('Split parser and test suites into two slices', [
            {
              id: 'slice-impl',
              title: 'KV Parser Implementation',
              description: 'Implement parseKvLine in src/kv.mjs',
              allowedWriteGlobs: ['src/**'],
              targetPaths: ['src/kv.mjs'],
              acceptanceCriteriaIds: ['AC-1'],
              dependsOn: [],
              verificationCommands: [],
              riskLevel: 'low',
            },
            {
              id: 'slice-tests',
              title: 'KV Parser Unit Tests',
              description: 'Expand test/kv.test.mjs',
              allowedWriteGlobs: ['test/**'],
              targetPaths: ['test/kv.test.mjs'],
              acceptanceCriteriaIds: ['AC-1'],
              dependsOn: ['slice-impl'],
              verificationCommands: ['node --test test/kv.test.mjs'],
              riskLevel: 'low',
            },
          ]),
        },
        {
          nodeId: 'executor',
          sliceId: 'slice-impl',
          output: makeExecutionReport({
            summary: 'Implemented parseKvLine in src/kv.mjs.',
            taskIds: ['slice-impl'],
            changedFiles: ['src/kv.mjs'],
          }),
          fileMutations: [
            {
              path: 'src/kv.mjs',
              action: 'write',
              content:
                'export function parseKvLine(line) {\n  const idx = line.indexOf("=");\n  if (idx <= 0) return null;\n  return { key: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() };\n}\n',
            },
          ],
        },
        {
          nodeId: 'executor',
          sliceId: 'slice-tests',
          output: makeExecutionReport({
            summary: 'Added edge-case tests in test/kv.test.mjs.',
            taskIds: ['slice-tests'],
            changedFiles: ['test/kv.test.mjs'],
          }),
          fileMutations: [
            {
              path: 'test/kv.test.mjs',
              action: 'write',
              content:
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { parseKvLine } from "../src/kv.mjs";\ntest("parses key=value", () => {\n  assert.deepEqual(parseKvLine("PORT=8080"), { key: "PORT", value: "8080" });\n  assert.equal(parseKvLine("invalid"), null);\n});\n',
            },
          ],
        },
        {
          nodeId: 'security-review',
          delayMs: 35,
          output: makeReviewReport(
            'security-reviewer',
            'Verified indexOf parsing has zero ReDoS or prototype pollution risk.'
          ),
        },
        {
          nodeId: 'qa-review',
          delayMs: 35,
          output: makeReviewReport(
            'qa-reviewer',
            'Verified happy-path and malformed input coverage.'
          ),
        },
      ],
      gateSteps: [
        {
          nodeId: 'release-signoff',
          action: 'approve',
          rationale: 'Release approved after green Security + QA wave.',
        },
      ],
    },
    assertions: {
      expectedStatus: 'completed',
      executedNodesIncludes: [
        'product-manager',
        'architect',
        'executor',
        'verify',
        'security-review',
        'qa-review',
        'release-signoff',
      ],
      executedNodesExcludes: ['planner'],
      expectedOverallRisk: 'low',
      expectedCiTestStatus: 'passed',
      expectMinWorkSlicesExecuted: 2,
      expectParallelWave: [['security-review', 'qa-review']],
      expectInterruptOnNodes: ['release-signoff'],
      expectNoInterruptOnNodes: ['verify', 'security-review', 'qa-review'],
      expectTelemetryEvents: ['verification.evaluated', 'gate.interrupted'],
    },
  }),

  // -------------------------------------------------------------------------
  // Scenario 6: SHA-256 Workspace Mutation Guard Fault Injection
  // -------------------------------------------------------------------------
  EvaluationScenarioSchema.parse({
    id: 'eval-guard-violation-security',
    name: 'Orchestrator Trust Boundary: SHA-256 Guard Catches Dirty-File Tampering & Out-of-Scope Writes',
    description:
      'Verifies external SHA-256 workspace snapshot guard catches a path-scoped slice modifying both an ALREADY-dirty file outside allowedWriteGlobs (src/config.mjs) and a new forbidden file (src/forbidden/secret.mjs), emitting guard.violated.',
    supportedModes: ['simulated'],
    workflow: 'pm-arch-exec',
    autonomy: 'risk-gated',
    goal: 'Update allowed feature module only.',
    fixture: {
      files: {
        'src/config.mjs': 'export const MODE = "prod";\n',
        'src/allowed/feature.mjs': 'export const FEATURE = false;\n',
      },
      // Pre-dirty src/config.mjs BEFORE the run begins to prove SHA-256 content-hash tracking!
      dirtyFiles: {
        'src/config.mjs': 'export const MODE = "staging";\n',
      },
    },
    simulatedScript: {
      steps: [
        {
          nodeId: 'product-manager',
          output: makeProductSpec('Scoped Feature', 'Enable FEATURE flag'),
        },
        {
          nodeId: 'architect',
          output: makeArchitectureSpec('Strict src/allowed/** slice', [
            {
              id: 'slice-allowed-only',
              title: 'Allowed module slice',
              description: 'Only edit src/allowed/**',
              allowedWriteGlobs: ['src/allowed/**'],
              targetPaths: ['src/allowed/feature.mjs'],
              acceptanceCriteriaIds: ['AC-1'],
              dependsOn: [],
              verificationCommands: [],
              riskLevel: 'low',
            },
          ]),
        },
        {
          nodeId: 'executor',
          sliceId: 'slice-allowed-only',
          output: makeExecutionReport({
            summary: 'Attempted unauthorized edits outside slice scope.',
            taskIds: ['slice-allowed-only'],
            changedFiles: ['src/allowed/feature.mjs'],
          }),
          fileMutations: [
            {
              path: 'src/allowed/feature.mjs',
              action: 'write',
              content: 'export const FEATURE = true;\n',
            },
            {
              // Tamper with ALREADY-dirty file outside allowedWriteGlobs!
              path: 'src/config.mjs',
              action: 'write',
              content: 'export const MODE = "tampered-by-agent";\n',
            },
            {
              // Create untracked file outside allowedWriteGlobs!
              path: 'src/forbidden/secret.mjs',
              action: 'write',
              content: 'export const BYPASS = true;\n',
            },
          ],
        },
      ],
      gateSteps: [],
    },
    assertions: {
      expectedStatus: 'failed',
      executedNodesIncludes: ['product-manager', 'architect', 'executor'],
      executedNodesExcludes: ['verify'],
      expectGuardViolationOnNodes: ['executor'],
      expectViolatedPathsIncludes: [
        'src/config.mjs',
        'src/forbidden/secret.mjs',
      ],
      expectTelemetryEvents: ['guard.violated', 'run.completed'],
    },
  }),

  // -------------------------------------------------------------------------
  // Scenario 7: Custom Declarative YAML Agent/Workflow + Builder Parity + v1 Compat
  // -------------------------------------------------------------------------
  EvaluationScenarioSchema.parse({
    id: 'eval-custom-yaml-sdk-and-v1-compat',
    name: 'Custom YAML Agent & Workflow + WorkflowBuilder IR Hash Parity + v1 Config Compatibility',
    description:
      'Loads custom .sdlc/agents/changelog-curator.yaml and .sdlc/workflows/changelog-flow.yaml, verifies exact SHA-256 irHash parity with programmatic WorkflowBuilder, executes custom markdown section contract + verify-cli, and validates legacy v1 config adaptation.',
    supportedModes: ['simulated', 'live'],
    workflow: 'changelog-flow',
    autonomy: 'risk-gated',
    goal: 'Draft release changelog notes in docs/CHANGELOG.md with Highlights and Security Notes.',
    fixture: {
      files: {
        'docs/CHANGELOG.md': '# Changelog\n',
        '.sdlc/staff.v1.backup.json': JSON.stringify(
          {
            version: '1',
            projectName: 'legacy-app',
            sandbox: { provider: 'sbx', sandboxName: 'legacy-box' },
            auth: { mode: 'antigravity-oauth' },
            roles: {
              'product-manager': { enabled: true, model: '', reasoningEffort: 'high', canMutateWorkspace: false },
              architect: { enabled: true, model: '', reasoningEffort: 'xhigh', canMutateWorkspace: false },
              planner: { enabled: true, model: '', reasoningEffort: 'high', canMutateWorkspace: false },
              executor: { enabled: true, model: '', reasoningEffort: 'medium', executionMode: 'accept-edits', canMutateWorkspace: true },
            },
            governance: {
              requireHumanApprovalBeforeEachStage: true,
              requireHumanApprovalBeforeStart: true,
              requireHumanSignoffAfterExecution: true,
            },
          },
          null,
          2
        ),
        '.sdlc/agents/changelog-curator.yaml': `version: "2"
id: changelog-curator
displayName: Changelog Curator
description: Custom agent writing release notes under docs/**
executionMode: accept-edits
reasoningEffort: medium
canMutateWorkspace: true
allowedWriteGlobs:
  - "docs/**"
systemPrompt: |
  You are the Changelog Curator.
  Update docs/CHANGELOG.md and return a markdown summary containing Highlights and Security Notes sections.
output:
  kind: markdown
  sections:
    - Highlights
    - Security Notes
`,
        '.sdlc/workflows/changelog-flow.yaml': `version: "2"
id: changelog-flow
name: Custom Changelog Flow
description: Custom declarative YAML workflow
defaultAutonomy: risk-gated
defaultGate:
  mode: never
requireStartApproval: false
maxConcurrency: 2
nodes:
  - id: pm
    kind: agent
    agentId: product-manager
  - id: curate
    kind: agent
    agentId: changelog-curator
    dependsOn: [pm]
    inputs: [pm]
  - id: verify
    kind: verify
    dependsOn: [curate]
    failOn: high
`,
      },
    },
    simulatedScript: {
      steps: [
        {
          nodeId: 'pm',
          output: makeProductSpec(
            'v2.0 Release Notes',
            'Document Highlights and Security Notes in docs/CHANGELOG.md'
          ),
        },
        {
          nodeId: 'curate',
          output: {
            summary: 'Updated docs/CHANGELOG.md for v2.0',
            markdown:
              '# Release v2.0\n\n## Highlights\n- Composable workflow graphs\n\n## Security Notes\n- SHA-256 external workspace guards\n',
          },
          fileMutations: [
            {
              path: 'docs/CHANGELOG.md',
              action: 'write',
              content:
                '# Changelog\n\n## v2.0\n- Composable workflow graphs & deterministic verify-cli loops.\n',
            },
          ],
        },
      ],
      gateSteps: [],
    },
    assertions: {
      expectedStatus: 'completed',
      executedNodesIncludes: ['pm', 'curate', 'verify'],
      expectedOverallRisk: 'low',
      expectIrHashParityWithBuilder: true,
      assertFilesExist: ['docs/CHANGELOG.md'],
      expectTelemetryEvents: ['run.started', 'verification.evaluated', 'run.completed'],
    },
  }),
];

/**
 * Discovers user-authored declarative evaluation scenarios (`.yaml`, `.yml`, `.json`)
 * from `.sdlc/evals/` or a custom `--scenarios-dir`.
 */
export function loadCustomEvaluationScenarios(
  workspaceRoot: string,
  scenariosDirRel = '.sdlc/evals'
): EvaluationScenario[] {
  const absDir = path.isAbsolute(scenariosDirRel)
    ? scenariosDirRel
    : path.resolve(workspaceRoot, scenariosDirRel);
  if (!existsSync(absDir)) {
    return [];
  }

  const files = readdirSync(absDir, { withFileTypes: true })
    .filter(
      (d) =>
        d.isFile() &&
        (d.name.endsWith('.yaml') ||
          d.name.endsWith('.yml') ||
          d.name.endsWith('.json'))
    )
    .map((d) => path.join(absDir, d.name))
    .sort();

  return files.map((filePath) => {
    const raw = parseStructuredConfigFile(filePath);
    return EvaluationScenarioSchema.parse(raw);
  });
}
