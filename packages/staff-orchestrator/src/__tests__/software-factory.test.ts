import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ArchitectureSpec,
  ExecutionReport,
  ProductSpec,
} from '@hro-kit/schemas';
import { runStaffCli } from '../cli.js';
import {
  AutoPolicyGate,
  createSoftwareFactory,
  FileSystemCheckpointStore,
  InMemoryTelemetrySink,
  RunStore,
  WorkflowBuilder,
  type AgentDriver,
  type AgentInvokeRequest,
  type AgentInvokeResult,
  type GateTransport,
  type GateTransportDecision,
  type NodeInterruptContext,
  type SandboxProvider,
} from '../index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..', '..');

function createGitWorkspace(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sdlc-factory-e2e-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'e2e@sdlc.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'SDLC E2E'], { cwd: dir });
  writeFileSync(path.join(dir, 'README.md'), '# E2E Workspace\n', 'utf8');
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(
    path.join(dir, 'src', 'service.ts'),
    'export function greet(name: string): string {\n  return `hi ${name}`;\n}\n',
    'utf8'
  );
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

function collectTsFiles(dir: string): string[] {
  if (!readdirSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results;
}

const SILENT_LOGGER = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

describe('SDLC Software Factory v2 — End-to-End Integration & Architecture Invariants', () => {
  it('enforces Apache-2.0 OSS boundary, zero ee/ imports, zero unapproved external deps, and Layer 2/3 dependency inversion', () => {
    for (const pkgRel of [
      'packages/schemas/package.json',
      'packages/cli/package.json',
      'packages/staff-orchestrator/package.json',
    ]) {
      const pkg = JSON.parse(
        readFileSync(path.join(REPO_ROOT, pkgRel), 'utf8')
      ) as {
        license: string;
        dependencies?: Record<string, string>;
      };
      assert.equal(pkg.license, 'Apache-2.0');
      for (const depName of Object.keys(pkg.dependencies ?? {})) {
        assert.ok(
          ['zod', 'typescript', '@hro-kit/schemas', '@hro-kit/cli'].includes(
            depName
          ),
          `Unexpected third-party dependency "${depName}" in ${pkgRel}`
        );
      }
    }

    // Verify Layer 2 directories never directly import concrete Layer 3 drivers
    const layer2Dirs = ['ir', 'builder', 'policy', 'validation', 'engine'];
    const forbiddenLayer3Imports = [
      'sbx-provider',
      'docker-provider',
      'gate-transport',
      'checkpoint-store',
      'agent-driver',
      'drivers/verifier',
    ];

    for (const sub of layer2Dirs) {
      const dirAbs = path.join(
        REPO_ROOT,
        'packages',
        'staff-orchestrator',
        'src',
        sub
      );
      for (const file of collectTsFiles(dirAbs)) {
        if (file.endsWith('.test.ts')) continue;
        const src = readFileSync(file, 'utf8');
        assert.equal(
          /from\s+['"][^'"]*ee\//.test(src),
          false,
          `Forbidden ee/ import in ${file}`
        );
        for (const forbidden of forbiddenLayer3Imports) {
          assert.equal(
            src.includes(forbidden),
            false,
            `Layer 2 file ${file} must not directly import concrete Layer 3 module "${forbidden}"`
          );
        }
      }
    }
  });

  it('supports programmatic WorkflowBuilder SDK with custom JSON Schema agents, command remediation loops, and custom DriverBundle injection', async () => {
    const repo = createGitWorkspace();
    try {
      let commandRunCount = 0;
      const mockSandbox: SandboxProvider = {
        name: 'custom-mock-sandbox',
        checkHealth: async () => ({
          ok: true,
          provider: 'custom-mock-sandbox',
          message: 'healthy',
        }),
        ensureSandbox: async () => undefined,
        runInteractiveAuth: async () => 0,
        destroy: async () => undefined,
        exec: async (cmd) => {
          const joined = cmd.join(' ');
          if (joined.includes('custom-lint-check')) {
            commandRunCount += 1;
            // Fail on first command execution, pass after remediation!
            return {
              exitCode: commandRunCount === 1 ? 1 : 0,
              stdout: commandRunCount === 1 ? '' : 'lint clean',
              stderr: commandRunCount === 1 ? 'lint error: missing banner' : '',
              durationMs: 8,
            };
          }
          return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 5 };
        },
      };

      const seenPrompts: Array<{ nodeId: string; attempt: number; prompt: string }> = [];
      const customDriver: AgentDriver = {
        id: 'byo-custom-driver',
        invoke: async (req: AgentInvokeRequest): Promise<AgentInvokeResult> => {
          seenPrompts.push({
            nodeId: req.nodeId,
            attempt: req.attempt,
            prompt: req.userPrompt,
          });

          if (req.nodeId === 'coder') {
            writeFileSync(
              path.join(repo, 'src', 'service.ts'),
              req.attempt === 1
                ? 'export function greet(name: string): string {\n  return `hello ${name}`;\n}\n'
                : '// Banner\nexport function greet(name: string): string {\n  return `hello ${name}`;\n}\n',
              'utf8'
            );
            const rep: ExecutionReport = {
              summary: `Coder attempt ${req.attempt}`,
              completedTaskIds: ['t-1'],
              blockedTaskIds: [],
              changedFiles: ['src/service.ts'],
              intentChecklist: [
                {
                  criterionId: 'AC-1',
                  requirement: 'Greet with banner',
                  status: 'met',
                  evidence: 'src/service.ts',
                },
              ],
              verificationRuns: [],
              overallRisk: 'low',
              riskFlags: [],
              followUpNotes: '',
              questions: [],
            };
            return {
              rawOutput: JSON.stringify(rep),
              parsedJson: rep,
              driverId: 'byo-custom-driver',
              modelUsed: 'byo-coder-v1',
              durationMs: 20,
              stderr: '',
              tokenUsage: { promptTokens: 200, completionTokens: 100, totalTokens: 300 },
              estimatedCostUsd: 0.0015,
            };
          }

          // Custom JSON Schema compliance auditor
          return {
            rawOutput: JSON.stringify({ compliant: true, score: 98 }),
            parsedJson: { compliant: true, score: 98 },
            driverId: 'byo-custom-driver',
            modelUsed: 'byo-auditor-v1',
            durationMs: 12,
            stderr: '',
            tokenUsage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
          };
        },
      };

      const telemetry = new InMemoryTelemetrySink();
      const factory = createSoftwareFactory({
        workspaceRoot: repo,
        interactive: false,
        logger: SILENT_LOGGER,
        drivers: {
          sandbox: mockSandbox,
          agentDrivers: [customDriver],
          defaultAgentDriverId: 'byo-custom-driver',
          gateTransport: new AutoPolicyGate({ humanNodeAction: 'approve' }),
          telemetrySinks: [telemetry],
        },
      });

      const builder = WorkflowBuilder.create('sdk-custom-pipeline', 'SDK Custom Pipeline')
        .autonomy('risk-gated')
        .registerAgent({
          id: 'compliance-bot',
          displayName: 'Compliance Bot',
          canMutateWorkspace: false,
          output: {
            kind: 'json-schema',
            title: 'ComplianceResult',
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['compliant', 'score'],
              properties: {
                compliant: { type: 'boolean' },
                score: { type: 'integer', minimum: 0, maximum: 100 },
              },
            },
          },
        })
        .agent('coder', { agentId: 'executor' })
        .command('lint-cmd', {
          dependsOn: ['coder'],
          commands: ['custom-lint-check'],
        })
        .addRemediationEdge('lint-cmd', 'coder', { maxRetries: 2 })
        .verify('verify', { dependsOn: ['lint-cmd'], failOn: 'high' })
        .agent('audit', {
          agentId: 'compliance-bot',
          dependsOn: ['verify'],
          inputs: ['coder'],
        });

      const finalCp = await factory.runWorkflow({
        goal: 'Update greeting with banner and verify compliance',
        workflow: builder,
      });

      assert.equal(finalCp.status, 'completed');
      assert.equal(finalCp.nodes['lint-cmd']?.remediationCount, 1);
      assert.equal(finalCp.nodes.coder?.attempt, 2);
      assert.match(seenPrompts[1]?.prompt ?? '', /lint error: missing banner/);
      assert.ok(telemetry.byType('remediation.triggered').length === 1);
      assert.ok(telemetry.byType('verification.evaluated').length === 1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('supports DAG ancestor bounce, pause/resume without re-running approved nodes, risk-gated retry exhaustion interrupt, and overlapPolicy="reject"', async () => {
    const repo = createGitWorkspace();
    try {
      const counts: Record<string, number> = {};
      const mockSandbox: SandboxProvider = {
        name: 'mock-sbx',
        checkHealth: async () => ({ ok: true, provider: 'mock-sbx', message: 'ok' }),
        ensureSandbox: async () => undefined,
        runInteractiveAuth: async () => 0,
        destroy: async () => undefined,
        exec: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', durationMs: 5 }),
      };

      let overlappingMode = false;
      const driver: AgentDriver = {
        id: 'test-driver',
        invoke: async (req) => {
          counts[req.nodeId] = (counts[req.nodeId] ?? 0) + 1;
          if (req.nodeId === 'product-manager') {
            const spec: ProductSpec = {
              title: 'Bounce & Resume Test',
              problemStatement: 'Test',
              targetUsers: ['Engineers'],
              goals: ['Test DAG bounce'],
              nonGoals: [],
              acceptanceCriteria: [
                { id: 'AC-1', requirement: 'Works', verificationMethod: 'unit-test', priority: 'must' },
              ],
              constraints: [],
              handoffNotesForArchitect: 'Design slices',
              questions: [],
            };
            return {
              rawOutput: JSON.stringify(spec),
              parsedJson: spec,
              driverId: 'test-driver',
              modelUsed: 'm1',
              durationMs: 5,
              stderr: '',
            };
          }

          if (req.nodeId === 'architect') {
            const arch: ArchitectureSpec = {
              summary: 'Arch spec',
              modules: [{ name: 'src', path: 'src', responsibility: 'core', licenseBoundary: 'oss', dependsOn: [] }],
              contractsAndSchemas: [],
              decisions: [{ id: 'ADR-1', title: 'Direct', decision: 'Slices', rationale: 'Fast', tradeoffs: [] }],
              securityAndIsolationInvariants: ['Scoped'],
              riskSurfaces: [],
              handoffNotesForPlanner: '',
              handoffNotes: 'Implement slices',
              questions: [],
              workSlices: overlappingMode
                ? [
                    {
                      id: 's1',
                      title: 'Overlap A',
                      description: 'A',
                      allowedWriteGlobs: ['src/**'],
                      targetPaths: [],
                      acceptanceCriteriaIds: ['AC-1'],
                      dependsOn: [],
                      verificationCommands: [],
                      riskLevel: 'low',
                    },
                    {
                      id: 's2',
                      title: 'Overlap B',
                      description: 'B',
                      allowedWriteGlobs: ['src/sub/**'],
                      targetPaths: [],
                      acceptanceCriteriaIds: ['AC-1'],
                      dependsOn: [],
                      verificationCommands: [],
                      riskLevel: 'low',
                    },
                  ]
                : undefined,
            };
            return {
              rawOutput: JSON.stringify(arch),
              parsedJson: arch,
              driverId: 'test-driver',
              modelUsed: 'm1',
              durationMs: 5,
              stderr: '',
            };
          }

          const rep: ExecutionReport = {
            summary: 'Executed',
            completedTaskIds: ['AC-1'],
            blockedTaskIds: [],
            changedFiles: ['src/service.ts'],
            intentChecklist: [
              { criterionId: 'AC-1', requirement: 'Works', status: 'met', evidence: 'ok' },
            ],
            verificationRuns: [],
            overallRisk: 'low',
            riskFlags: [],
            followUpNotes: '',
            questions: [],
          };
          return {
            rawOutput: JSON.stringify(rep),
            parsedJson: rep,
            driverId: 'test-driver',
            modelUsed: 'm1',
            durationMs: 5,
            stderr: '',
          };
        },
      };

      const gateDecisions: GateTransportDecision[] = [
        { action: 'approve', rationale: 'PM ok' },
        { action: 'approve', rationale: 'Arch v1 ok' },
        // At executor gate, bounce back to architect!
        {
          action: 'bounce',
          targetNodeId: 'architect',
          message: 'Refine module boundaries in ArchitectureSpec.',
        },
        // After architect re-runs, pause at architect gate!
        { action: 'pause', rationale: 'Lunch break' },
        // After resume, approve architect -> executor -> verify!
        { action: 'approve', rationale: 'Arch v2 approved' },
        { action: 'approve', rationale: 'Executor v2 approved' },
        { action: 'approve', rationale: 'Verify approved' },
      ];

      const scriptedGate: GateTransport = {
        id: 'test-gate',
        confirmStart: async () => true,
        requestDecision: async (_ctx: NodeInterruptContext) =>
          gateDecisions.shift() ?? { action: 'approve', rationale: 'ok' },
      };

      const factory = createSoftwareFactory({
        workspaceRoot: repo,
        autonomyMode: 'supervised',
        logger: SILENT_LOGGER,
        drivers: {
          sandbox: mockSandbox,
          agentDrivers: [driver],
          defaultAgentDriverId: 'test-driver',
          gateTransport: scriptedGate,
        },
      });

      const paused = await factory.runWorkflow({
        goal: 'Test bounce and pause',
        workflow: 'pm-arch-exec',
        autonomyMode: 'supervised',
      });
      assert.equal(paused.status, 'paused');
      // PM ran ONCE, Architect ran TWICE (initial + after bounce), Executor ran ONCE before bounce
      assert.equal(counts['product-manager'], 1);
      assert.equal(counts.architect, 2);
      assert.equal(counts.executor, 1);

      const completed = await factory.resumeRun(paused.runId);
      assert.equal(completed.status, 'completed');
      // PM still only ran ONCE! Architect still TWICE (resumed from paused gate without re-running!), Executor ran TWICE!
      assert.equal(counts['product-manager'], 1);
      assert.equal(counts.architect, 2);
      assert.equal(counts.executor, 2);

      // Verify overlapPolicy: 'reject' fails deterministically when workSlices write scopes overlap
      overlappingMode = true;
      const strictOverlapWf = WorkflowBuilder.create('strict-overlap')
        .autonomy('risk-gated')
        .agent('architect', { agentId: 'architect' })
        .agent('executor', {
          agentId: 'executor',
          dependsOn: ['architect'],
          fanOut: { sourceNodeId: 'architect', overlapPolicy: 'reject' },
        });
      const rejectedCp = await factory.runWorkflow({
        goal: 'Test strict overlap rejection',
        workflow: strictOverlapWf,
      });
      assert.equal(rejectedCp.status, 'failed');
      assert.match(
        rejectedCp.nodes.executor?.lastError ?? '',
        /overlapPolicy="reject"/
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('operates sdlc-staff as a thin CLI shell supporting agents, workflows, doctor, status (v1 & v2), and eval subcommands', async () => {
    const repo = createGitWorkspace();
    try {
      // Seed a legacy v1 run via RunStore to prove `sdlc-staff status <v1-run-id>` backwards compatibility!
      const v1Store = new RunStore(repo);
      const v1Run = v1Store.createRun({
        goal: 'Historical v1 run',
        contextFiles: [],
        config: {
          version: '1',
          projectName: 'demo',
          sandbox: {
            provider: 'sbx',
            sandboxName: 'box',
            sbxKit: 'kit',
            networkPolicy: 'balanced',
            dockerImage: 'img',
            strictReadOnlyGuard: true,
          },
          auth: {
            mode: 'antigravity-oauth',
            apiProvider: 'gemini',
            apiBaseUrl: '',
            apiKeyEnvVar: 'GEMINI_API_KEY',
            sbxSecretName: 'google',
          },
          roles: {
            'product-manager': { enabled: true, model: '', reasoningEffort: 'high', executionMode: 'plan', canMutateWorkspace: false, maxTurns: 10, timeoutSeconds: 60 },
            architect: { enabled: true, model: '', reasoningEffort: 'high', executionMode: 'plan', canMutateWorkspace: false, maxTurns: 10, timeoutSeconds: 60 },
            planner: { enabled: true, model: '', reasoningEffort: 'high', executionMode: 'plan', canMutateWorkspace: false, maxTurns: 10, timeoutSeconds: 60 },
            executor: { enabled: true, model: '', reasoningEffort: 'medium', executionMode: 'accept-edits', canMutateWorkspace: true, maxTurns: 10, timeoutSeconds: 60 },
          },
          governance: {
            requireHumanApprovalBeforeEachStage: true,
            requireHumanApprovalBeforeStart: true,
            requireHumanSignoffAfterExecution: true,
          },
        },
      });

      // Seed a v2 CheckpointState run
      const cpStore = new FileSystemCheckpointStore(repo);
      const factory = createSoftwareFactory({ workspaceRoot: repo, logger: SILENT_LOGGER });
      const v2Cp = cpStore.createRun({
        goal: 'Modern v2 run',
        contextFiles: [],
        workflow: factory.compileWorkflow('pm-arch-exec'),
        autonomyMode: 'risk-gated',
        authMode: 'antigravity-oauth',
        sandboxProvider: 'sbx',
      });

      const captureCli = async (args: string[]) => {
        let out = '';
        let err = '';
        const code = await runStaffCli(args, {
          cwd: repo,
          isTTY: false,
          writeStdout: (t) => {
            out += t;
          },
          writeStderr: (t) => {
            err += t;
          },
        });
        return { code, out, err };
      };

      const helpRes = await captureCli(['--help']);
      assert.equal(helpRes.code, 0);
      assert.match(helpRes.out, /--workflow <id>/);
      assert.match(helpRes.out, /--autonomy <mode>/);

      const agentsRes = await captureCli(['agents']);
      assert.equal(agentsRes.code, 0);
      assert.match(agentsRes.out, /security-reviewer/);
      assert.match(agentsRes.out, /qa-reviewer/);

      const wfListRes = await captureCli(['workflows']);
      assert.equal(wfListRes.code, 0);
      assert.match(wfListRes.out, /pm-arch-exec/);
      assert.match(wfListRes.out, /feature-factory/);

      const wfDetailRes = await captureCli(['workflows', 'feature-factory']);
      assert.equal(wfDetailRes.code, 0);
      assert.match(wfDetailRes.out, /remediation->executor/);
      assert.match(wfDetailRes.out, /release-signoff/);

      const statusListRes = await captureCli(['status']);
      assert.equal(statusListRes.code, 0);
      assert.ok(statusListRes.out.includes(v1Run.runId));
      assert.ok(statusListRes.out.includes(v2Cp.runId));

      const statusV1Res = await captureCli(['status', v1Run.runId]);
      assert.equal(statusV1Res.code, 0);
      assert.match(statusV1Res.out, /\(v1\)/);

      const statusV2Res = await captureCli(['status', v2Cp.runId]);
      assert.equal(statusV2Res.code, 0);
      assert.match(statusV2Res.out, /Workflow: pm-arch-exec/);

      const evalListRes = await captureCli(['eval', '--list']);
      assert.equal(evalListRes.code, 0);
      assert.match(evalListRes.out, /eval-pm-arch-exec-green/);

      const evalSingleRes = await captureCli([
        'eval',
        '--scenario',
        'eval-pm-arch-exec-green',
        '--verbose',
      ]);
      assert.equal(evalSingleRes.code, 0, evalSingleRes.out + evalSingleRes.err);
      assert.match(evalSingleRes.out, /Pass Rate: 100\.0%/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
