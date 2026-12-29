import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentManifestSchema, FactoryAuthConfigSchema } from '@hro-kit/schemas';
import { loadFactoryConfig } from '../config/factory-config.js';
import {
  AgentRuntimeAdapter,
  AntigravityOAuthDriver,
  ApiGatewayDriver,
  AutoPolicyGate,
  type AgentDriver,
  type AgentInvokeRequest,
  type AgentInvokeResult,
  type SandboxProvider,
} from '../drivers/index.js';
import type { AgentRuntime } from '../runtime/types.js';
import { createSoftwareFactory, WorkflowBuilder } from '../sdk.js';
import {
  buildAgentNodeUserPrompt,
  discoverWorkspaceInstructionFiles,
} from './prompt-builder.js';

const TEST_AGENT = AgentManifestSchema.parse({
  id: 'test-agent',
  displayName: 'Test Agent',
  canMutateWorkspace: false,
  output: { kind: 'markdown' },
});

const SILENT_LOGGER = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const MOCK_SANDBOX: SandboxProvider = {
  name: 'mock-sandbox',
  checkHealth: async () => ({
    ok: true,
    provider: 'mock-sandbox',
    message: 'healthy',
  }),
  ensureSandbox: async () => undefined,
  runInteractiveAuth: async () => 0,
  destroy: async () => undefined,
  exec: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1 }),
};

function createTempRepo(prefix = 'sdlc-prompt-builder-'): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createTempGitRepo(prefix = 'sdlc-prompt-git-'): string {
  const dir = createTempRepo(prefix);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@sdlc.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'SDLC Test'], { cwd: dir });
  writeFileSync(path.join(dir, 'README.md'), '# Target Fixture Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

describe('Target-Repository Instruction Discovery & Prompt Builder (SDL-2)', () => {
  it('auto-injects target repo AGENTS.md when driver does not natively load workspace instructions', () => {
    const repo = createTempRepo();
    try {
      const targetMarker = 'TARGET_REPO_UNIQUE_RULE_ALPHA_9481';
      writeFileSync(
        path.join(repo, 'AGENTS.md'),
        `# Target Repo Agents\nFollow ${targetMarker}.\n`,
        'utf8'
      );

      const promptDefault = buildAgentNodeUserPrompt({
        nodeId: 'arch',
        agent: TEST_AGENT,
        goal: 'Design feature X',
        effectiveWorkspaceDir: repo,
        contextFiles: [],
        upstreamArtifacts: [],
        messages: [],
      });

      assert.match(promptDefault, /# Target Repository Instructions/);
      assert.match(promptDefault, /## Instruction File: AGENTS\.md/);
      assert.match(promptDefault, new RegExp(targetMarker));

      const promptExplicitFalse = buildAgentNodeUserPrompt({
        nodeId: 'arch',
        agent: TEST_AGENT,
        goal: 'Design feature X',
        effectiveWorkspaceDir: repo,
        contextFiles: [],
        upstreamArtifacts: [],
        messages: [],
        driverNativelyLoadsWorkspaceInstructions: false,
      });

      assert.equal(promptExplicitFalse, promptDefault);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('skips auto-injection when driverNativelyLoadsWorkspaceInstructions is true while still honoring explicit --context files', () => {
    const repo = createTempRepo();
    try {
      mkdirSync(path.join(repo, 'docs'), { recursive: true });
      writeFileSync(
        path.join(repo, 'AGENTS.md'),
        '# Target Agents\nAUTO_INJECT_SENTINEL\n',
        'utf8'
      );
      writeFileSync(
        path.join(repo, 'docs', 'brief.md'),
        '# Brief\nEXPLICIT_CONTEXT_SENTINEL\n',
        'utf8'
      );

      const prompt = buildAgentNodeUserPrompt({
        nodeId: 'pm',
        agent: TEST_AGENT,
        goal: 'Draft spec',
        effectiveWorkspaceDir: repo,
        contextFiles: ['docs/brief.md'],
        upstreamArtifacts: [],
        messages: [],
        driverNativelyLoadsWorkspaceInstructions: true,
      });

      assert.doesNotMatch(prompt, /# Target Repository Instructions/);
      assert.doesNotMatch(prompt, /AUTO_INJECT_SENTINEL/);
      assert.match(prompt, /# Provided Context Files/);
      assert.match(prompt, /EXPLICIT_CONTEXT_SENTINEL/);

      // Even when driver natively loads instructions, explicit `--context AGENTS.md` is still honored
      const explicitAgentsPrompt = buildAgentNodeUserPrompt({
        nodeId: 'pm',
        agent: TEST_AGENT,
        goal: 'Draft spec',
        effectiveWorkspaceDir: repo,
        contextFiles: ['AGENTS.md'],
        upstreamArtifacts: [],
        messages: [],
        driverNativelyLoadsWorkspaceInstructions: true,
      });
      assert.doesNotMatch(explicitAgentsPrompt, /# Target Repository Instructions/);
      assert.match(explicitAgentsPrompt, /# Provided Context Files/);
      assert.match(explicitAgentsPrompt, /AUTO_INJECT_SENTINEL/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('deduplicates AGENTS.md when also passed via --context (including ./AGENTS.md and normalized paths)', () => {
    const repo = createTempRepo();
    try {
      mkdirSync(path.join(repo, 'sub'), { recursive: true });
      const uniqueMarker = 'DEDUP_AGENTS_MARKER_7721';
      writeFileSync(
        path.join(repo, 'AGENTS.md'),
        `# Target Repo\n${uniqueMarker}\n`,
        'utf8'
      );

      for (const contextVariant of [
        'AGENTS.md',
        './AGENTS.md',
        'sub/../AGENTS.md',
      ]) {
        const prompt = buildAgentNodeUserPrompt({
          nodeId: 'exec',
          agent: TEST_AGENT,
          goal: 'Implement task',
          effectiveWorkspaceDir: repo,
          contextFiles: [contextVariant],
          upstreamArtifacts: [],
          messages: [],
        });

        const occurrences = prompt.split(uniqueMarker).length - 1;
        assert.equal(
          occurrences,
          1,
          `Expected "${contextVariant}" to inject AGENTS.md once, found ${occurrences}`
        );
        assert.doesNotMatch(prompt, /# Target Repository Instructions/);
        assert.match(prompt, /# Provided Context Files/);
      }

      // Duplicate entries inside instructionFiles itself are also deduplicated
      const discovered = discoverWorkspaceInstructionFiles({
        effectiveWorkspaceDir: repo,
        instructionFiles: ['AGENTS.md', './AGENTS.md', 'sub/../AGENTS.md'],
      });
      assert.equal(discovered.files.length, 1);
      assert.deepEqual(discovered.skippedDuplicatePaths, [
        './AGENTS.md',
        'sub/../AGENTS.md',
      ]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('rejects path traversal, absolute paths, and escaping symlinks without reading external files', () => {
    const parentDir = createTempRepo('sdlc-prompt-escape-');
    try {
      const repo = path.join(parentDir, 'target-repo');
      mkdirSync(repo, { recursive: true });
      const outsideMarker = 'OUTSIDE_FILE_DO_NOT_READ_9991';
      const outsideFile = path.join(parentDir, 'outside.md');
      writeFileSync(outsideFile, outsideMarker, 'utf8');
      writeFileSync(
        path.join(repo, 'AGENTS.md'),
        'SAFE_INSIDE_INSTRUCTIONS\n',
        'utf8'
      );

      const discovered = discoverWorkspaceInstructionFiles({
        effectiveWorkspaceDir: repo,
        instructionFiles: [
          '../outside.md',
          outsideFile,
          'bad\0path.md',
          'AGENTS.md',
        ],
      });

      assert.equal(discovered.files.length, 1);
      assert.equal(discovered.files[0]?.relativePath, 'AGENTS.md');
      assert.deepEqual(discovered.skippedUnsafePaths, [
        '../outside.md',
        outsideFile,
        'bad\0path.md',
      ]);

      const prompt = buildAgentNodeUserPrompt({
        nodeId: 'exec',
        agent: TEST_AGENT,
        goal: 'Check confinement',
        effectiveWorkspaceDir: repo,
        contextFiles: [],
        instructionFiles: ['../outside.md', outsideFile, 'AGENTS.md'],
        upstreamArtifacts: [],
        messages: [],
      });

      assert.doesNotMatch(prompt, new RegExp(outsideMarker));
      assert.match(prompt, /SAFE_INSIDE_INSTRUCTIONS/);

      // Test escaping symlink if OS permits symlink creation
      const symlinkPath = path.join(repo, 'ESCAPE_LINK.md');
      let symlinkCreated = false;
      try {
        symlinkSync(outsideFile, symlinkPath);
        symlinkCreated = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'EACCES') {
          throw err;
        }
      }

      if (symlinkCreated) {
        const symDiscovered = discoverWorkspaceInstructionFiles({
          effectiveWorkspaceDir: repo,
          instructionFiles: ['ESCAPE_LINK.md'],
        });
        assert.equal(symDiscovered.files.length, 0);
        assert.deepEqual(symDiscovered.skippedUnsafePaths, ['ESCAPE_LINK.md']);
      }

      // Config-time validation also fails fast on traversal in .sdlc/config.yaml
      mkdirSync(path.join(repo, '.sdlc'), { recursive: true });
      writeFileSync(
        path.join(repo, '.sdlc', 'config.yaml'),
        `version: "2"
context:
  instructionFiles:
    - "../outside.md"
`,
        'utf8'
      );
      assert.throws(() => loadFactoryConfig(repo), /escapes workspaceRoot/);
    } finally {
      rmSync(parentDir, { recursive: true, force: true });
    }
  });

  it('enforces maxInstructionChars budget with a clear truncation marker across single and multiple files', () => {
    const repo = createTempRepo();
    try {
      const headSentinel = 'HEAD_KEEP_12345';
      const tailSentinel = 'TAIL_MUST_BE_TRUNCATED_67890';
      const hugeBody = `${headSentinel}\n${'A'.repeat(600)}\n${tailSentinel}`;
      writeFileSync(path.join(repo, 'AGENTS.md'), hugeBody, 'utf8');
      writeFileSync(
        path.join(repo, 'EXTRA.md'),
        'SECOND_FILE_SHOULD_FIT_OR_TRUNCATE\n',
        'utf8'
      );

      const single = discoverWorkspaceInstructionFiles({
        effectiveWorkspaceDir: repo,
        instructionFiles: ['AGENTS.md'],
        maxInstructionChars: 200,
      });
      assert.equal(single.files.length, 1);
      const file = single.files[0]!;
      assert.equal(file.truncated, true);
      assert.equal(file.originalChars, hugeBody.length);
      assert.ok(file.content.length <= 200);
      assert.match(file.content, new RegExp(headSentinel));
      assert.doesNotMatch(file.content, new RegExp(tailSentinel));
      assert.match(file.content, /Truncated AGENTS\.md/i);

      // Cumulative budget across multiple files stops once exhausted
      const multi = discoverWorkspaceInstructionFiles({
        effectiveWorkspaceDir: repo,
        instructionFiles: ['AGENTS.md', 'EXTRA.md'],
        maxInstructionChars: 200,
      });
      assert.equal(multi.files.length, 1);
      assert.equal(multi.files[0]?.relativePath, 'AGENTS.md');

      // When budget covers first file + part of second file, both stay within cumulative cap
      writeFileSync(path.join(repo, 'FIRST.md'), '1234567890', 'utf8');
      writeFileSync(
        path.join(repo, 'SECOND.md'),
        `START_SECOND_${'B'.repeat(200)}_END_SECOND`,
        'utf8'
      );
      const twoFiles = discoverWorkspaceInstructionFiles({
        effectiveWorkspaceDir: repo,
        instructionFiles: ['FIRST.md', 'SECOND.md'],
        maxInstructionChars: 120,
      });
      assert.equal(twoFiles.files.length, 2);
      assert.equal(twoFiles.files[0]?.truncated, false);
      assert.equal(twoFiles.files[1]?.truncated, true);
      const totalChars = twoFiles.files.reduce(
        (sum, f) => sum + f.content.length,
        0
      );
      assert.ok(totalChars <= 120, `Total chars ${totalChars} exceeded 120`);
      assert.doesNotMatch(twoFiles.files[1]!.content, /_END_SECOND/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('gracefully no-ops when AGENTS.md is missing, empty, or a directory', () => {
    const repo = createTempRepo();
    try {
      // Missing AGENTS.md
      const promptMissing = buildAgentNodeUserPrompt({
        nodeId: 'pm',
        agent: TEST_AGENT,
        goal: 'Missing test',
        effectiveWorkspaceDir: repo,
        contextFiles: [],
        upstreamArtifacts: [],
        messages: [],
      });
      assert.doesNotMatch(promptMissing, /# Target Repository Instructions/);

      // Whitespace-only AGENTS.md
      writeFileSync(path.join(repo, 'AGENTS.md'), '   \n\t\n', 'utf8');
      const promptEmpty = buildAgentNodeUserPrompt({
        nodeId: 'pm',
        agent: TEST_AGENT,
        goal: 'Empty test',
        effectiveWorkspaceDir: repo,
        contextFiles: [],
        upstreamArtifacts: [],
        messages: [],
      });
      assert.doesNotMatch(promptEmpty, /# Target Repository Instructions/);

      // Directory named AGENTS.md
      rmSync(path.join(repo, 'AGENTS.md'));
      mkdirSync(path.join(repo, 'AGENTS.md'));
      const promptDir = buildAgentNodeUserPrompt({
        nodeId: 'pm',
        agent: TEST_AGENT,
        goal: 'Dir test',
        effectiveWorkspaceDir: repo,
        contextFiles: [],
        upstreamArtifacts: [],
        messages: [],
      });
      assert.doesNotMatch(promptDir, /# Target Repository Instructions/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('supports custom instructionFiles lists and disabling via empty list', () => {
    const repo = createTempRepo();
    try {
      mkdirSync(path.join(repo, 'docs'), { recursive: true });
      writeFileSync(path.join(repo, 'AGENTS.md'), 'ROOT_AGENTS_RULE', 'utf8');
      writeFileSync(
        path.join(repo, 'docs', 'CONVENTIONS.md'),
        'CUSTOM_CONVENTION_RULE',
        'utf8'
      );

      const promptCustom = buildAgentNodeUserPrompt({
        nodeId: 'arch',
        agent: TEST_AGENT,
        goal: 'Custom instructions',
        effectiveWorkspaceDir: repo,
        contextFiles: [],
        instructionFiles: ['AGENTS.md', 'docs/CONVENTIONS.md', 'MISSING.md'],
        upstreamArtifacts: [],
        messages: [],
      });

      assert.match(promptCustom, /## Instruction File: AGENTS\.md/);
      assert.match(promptCustom, /ROOT_AGENTS_RULE/);
      assert.match(promptCustom, /## Instruction File: docs\/CONVENTIONS\.md/);
      assert.match(promptCustom, /CUSTOM_CONVENTION_RULE/);
      assert.doesNotMatch(promptCustom, /MISSING\.md/);

      const promptDisabled = buildAgentNodeUserPrompt({
        nodeId: 'arch',
        agent: TEST_AGENT,
        goal: 'Disabled instructions',
        effectiveWorkspaceDir: repo,
        contextFiles: [],
        instructionFiles: [],
        upstreamArtifacts: [],
        messages: [],
      });
      assert.doesNotMatch(promptDisabled, /# Target Repository Instructions/);
      assert.doesNotMatch(promptDisabled, /ROOT_AGENTS_RULE/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('NEVER loads sdlc-guard own root AGENTS.md when effectiveWorkspaceDir is a separate target repo', () => {
    const emptyTargetRepo = createTempRepo('sdlc-isolated-empty-');
    const customTargetRepo = createTempRepo('sdlc-isolated-custom-');
    try {
      // Unique phrases from sdlc-guard's own contributor AGENTS.md
      const sdlcGuardMarkers = [
        'SDLC Guard',
        '@hro-kit/staff-orchestrator',
        'sdlc-guard-supply-chain-policy',
      ];

      // 1. Target repo has NO AGENTS.md: prompt must contain zero content from sdlc-guard's AGENTS.md
      const emptyPrompt = buildAgentNodeUserPrompt({
        nodeId: 'pm',
        agent: TEST_AGENT,
        goal: 'Analyze external Python repository',
        effectiveWorkspaceDir: emptyTargetRepo,
        contextFiles: [],
        upstreamArtifacts: [],
        messages: [],
      });
      assert.doesNotMatch(emptyPrompt, /# Target Repository Instructions/);
      for (const marker of sdlcGuardMarkers) {
        assert.equal(
          emptyPrompt.includes(marker),
          false,
          `Prompt leaked sdlc-guard AGENTS.md marker "${marker}" into empty target repo`
        );
      }

      // 2. Target repo has its OWN AGENTS.md: prompt loads ONLY the target repo's AGENTS.md
      writeFileSync(
        path.join(customTargetRepo, 'AGENTS.md'),
        '# External FinTech Service\nAlways run pytest before committing.\n',
        'utf8'
      );
      const customPrompt = buildAgentNodeUserPrompt({
        nodeId: 'pm',
        agent: TEST_AGENT,
        goal: 'Analyze external Python repository',
        effectiveWorkspaceDir: customTargetRepo,
        contextFiles: [],
        upstreamArtifacts: [],
        messages: [],
      });
      assert.match(customPrompt, /Always run pytest before committing/);
      for (const marker of sdlcGuardMarkers) {
        assert.equal(
          customPrompt.includes(marker),
          false,
          `Prompt leaked sdlc-guard AGENTS.md marker "${marker}" into target repo`
        );
      }
    } finally {
      rmSync(emptyTargetRepo, { recursive: true, force: true });
      rmSync(customTargetRepo, { recursive: true, force: true });
    }
  });

  it('exposes accurate nativelyLoadsWorkspaceInstructions flags on built-in drivers', () => {
    const oauthDriver = new AntigravityOAuthDriver(MOCK_SANDBOX);
    assert.equal(oauthDriver.nativelyLoadsWorkspaceInstructions, true);

    const apiDriver = new ApiGatewayDriver(
      MOCK_SANDBOX,
      FactoryAuthConfigSchema.parse({ mode: 'api-gateway', apiProvider: 'anthropic' })
    );
    assert.equal(apiDriver.nativelyLoadsWorkspaceInstructions, false);

    const fakeOauthRuntime: AgentRuntime = {
      mode: 'antigravity-oauth',
      invokeRole: async () => {
        throw new Error('not invoked');
      },
      listAvailableModels: async () => '',
    };
    const fakeApiRuntime: AgentRuntime = {
      mode: 'api-gateway',
      invokeRole: async () => {
        throw new Error('not invoked');
      },
      listAvailableModels: async () => '',
    };
    assert.equal(
      new AgentRuntimeAdapter(fakeOauthRuntime).nativelyLoadsWorkspaceInstructions,
      true
    );
    assert.equal(
      new AgentRuntimeAdapter(fakeApiRuntime).nativelyLoadsWorkspaceInstructions,
      false
    );
  });

  it('wires driver capability flag and .sdlc/config.yaml context settings through WorkflowEngine', async () => {
    const repo = createTempGitRepo();
    try {
      mkdirSync(path.join(repo, '.sdlc'), { recursive: true });
      mkdirSync(path.join(repo, 'docs'), { recursive: true });
      writeFileSync(
        path.join(repo, 'AGENTS.md'),
        '# Target Repo Rules\nENGINE_AGENTS_MARKER_5512\n',
        'utf8'
      );
      writeFileSync(
        path.join(repo, 'docs', 'RULES.md'),
        'ENGINE_CUSTOM_RULES_MARKER_8834\n',
        'utf8'
      );
      writeFileSync(
        path.join(repo, 'docs', 'spec.md'),
        'EXPLICIT_SPEC_CONTEXT_MARKER\n',
        'utf8'
      );
      writeFileSync(
        path.join(repo, '.sdlc', 'config.yaml'),
        `version: "2"
projectName: target-demo
context:
  instructionFiles:
    - AGENTS.md
    - docs/RULES.md
  maxInstructionChars: 8192
`,
        'utf8'
      );

      const seenByDriver: Record<string, string> = {};
      const makeRecordingDriver = (
        id: string,
        nativelyLoads?: boolean
      ): AgentDriver => ({
        id,
        ...(nativelyLoads !== undefined
          ? { nativelyLoadsWorkspaceInstructions: nativelyLoads }
          : {}),
        invoke: async (req: AgentInvokeRequest): Promise<AgentInvokeResult> => {
          seenByDriver[`${id}:${req.nodeId}`] = req.userPrompt;
          const payload = { summary: `ok ${req.nodeId}`, markdown: `# ${req.nodeId}\nDone.` };
          return {
            rawOutput: JSON.stringify(payload),
            parsedJson: payload,
            driverId: id,
            modelUsed: 'mock-model',
            durationMs: 5,
            stderr: '',
          };
        },
      });

      const nativeDriver = makeRecordingDriver('native-driver', true);
      const apiLikeDriver = makeRecordingDriver('api-like-driver', false);
      const omittedFlagDriver = makeRecordingDriver('custom-default-driver');

      const factory = createSoftwareFactory({
        workspaceRoot: repo,
        interactive: false,
        logger: SILENT_LOGGER,
        drivers: {
          sandbox: MOCK_SANDBOX,
          agentDrivers: [nativeDriver, apiLikeDriver, omittedFlagDriver],
          defaultAgentDriverId: 'api-like-driver',
          gateTransport: new AutoPolicyGate({ humanNodeAction: 'approve' }),
        },
      });

      // Parallel read-only wave with 3 nodes using different drivers
      const builder = WorkflowBuilder.create(
        'instruction-routing-test',
        'Instruction Routing Test'
      )
        .autonomy('autonomous')
        .registerAgent({
          id: 'native-agent',
          displayName: 'Native Agent',
          driver: 'native-driver',
          canMutateWorkspace: false,
          output: { kind: 'markdown' },
        })
        .registerAgent({
          id: 'api-agent',
          displayName: 'API Agent',
          driver: 'api-like-driver',
          canMutateWorkspace: false,
          output: { kind: 'markdown' },
        })
        .registerAgent({
          id: 'custom-agent',
          displayName: 'Custom Agent',
          driver: 'custom-default-driver',
          canMutateWorkspace: false,
          output: { kind: 'markdown' },
        })
        .agent('n-native', { agentId: 'native-agent' })
        .agent('n-api', { agentId: 'api-agent' })
        .agent('n-custom', { agentId: 'custom-agent', dependsOn: ['n-api'] });

      const finalState = await factory.runWorkflow({
        goal: 'Verify driver-aware AGENTS.md injection',
        workflow: builder,
        contextFiles: ['docs/spec.md'],
      });

      assert.equal(finalState.status, 'completed');

      // Native driver (nativelyLoadsWorkspaceInstructions: true) skips auto-injection, keeps explicit --context
      const nativePrompt = seenByDriver['native-driver:n-native'] ?? '';
      assert.doesNotMatch(nativePrompt, /# Target Repository Instructions/);
      assert.doesNotMatch(nativePrompt, /ENGINE_AGENTS_MARKER_5512/);
      assert.doesNotMatch(nativePrompt, /ENGINE_CUSTOM_RULES_MARKER_8834/);
      assert.match(nativePrompt, /EXPLICIT_SPEC_CONTEXT_MARKER/);

      // API driver (nativelyLoadsWorkspaceInstructions: false) gets both configured instructionFiles + explicit --context
      const apiPrompt = seenByDriver['api-like-driver:n-api'] ?? '';
      assert.match(apiPrompt, /# Target Repository Instructions/);
      assert.match(apiPrompt, /ENGINE_AGENTS_MARKER_5512/);
      assert.match(apiPrompt, /ENGINE_CUSTOM_RULES_MARKER_8834/);
      assert.match(apiPrompt, /EXPLICIT_SPEC_CONTEXT_MARKER/);

      // Custom driver omitting flag defaults to false -> receives target repo instructions
      const customPrompt = seenByDriver['custom-default-driver:n-custom'] ?? '';
      assert.match(customPrompt, /# Target Repository Instructions/);
      assert.match(customPrompt, /ENGINE_AGENTS_MARKER_5512/);
      assert.match(customPrompt, /ENGINE_CUSTOM_RULES_MARKER_8834/);
      assert.match(customPrompt, /EXPLICIT_SPEC_CONTEXT_MARKER/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
