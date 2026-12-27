import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  AgentManifest,
  AgentMessage,
  VerifyFeedback,
  WorkSlice,
} from '@hro-kit/schemas';
import { resolveConfinedFilePath } from '../validation/json-schema-validator.js';

export interface UpstreamArtifactInput {
  nodeId: string;
  label: string;
  payload: unknown;
}

export interface BuildAgentPromptParams {
  nodeId: string;
  agent: AgentManifest;
  goal: string;
  effectiveWorkspaceDir: string;
  contextFiles: string[];
  upstreamArtifacts: UpstreamArtifactInput[];
  messages: AgentMessage[];
  activeSlice?: WorkSlice;
  remediationFeedback?: {
    fromNodeId: string;
    attempt: number;
    maxRetries: number;
    feedback?: VerifyFeedback;
    failureSummary: string;
  };
  revisionFeedback?: string;
}

/**
 * Builds the structured user prompt injected into any built-in or custom `AgentManifest`
 * node, including upstream DAG artifacts, active `WorkSlice` write-scope boundaries,
 * inter-agent message bus history, deterministic `.verify-feedback.json` remediation items,
 * and human revision instructions.
 */
export function buildAgentNodeUserPrompt(params: BuildAgentPromptParams): string {
  const sections: string[] = [];

  sections.push(`# Goal\n${params.goal}`);

  if (params.activeSlice) {
    const s = params.activeSlice;
    const sliceLines = [
      `# Active Work Slice: ${s.id} — ${s.title}`,
      s.description,
      `- **STRICT Permitted Write Globs (\`allowedWriteGlobs\`):** ${s.allowedWriteGlobs.map((g) => `\`${g}\``).join(', ')}`,
      ...(s.targetPaths.length > 0
        ? [`- **Target Paths:** ${s.targetPaths.map((p) => `\`${p}\``).join(', ')}`]
        : []),
      ...(s.acceptanceCriteriaIds.length > 0
        ? [`- **Acceptance Criteria IDs:** ${s.acceptanceCriteriaIds.join(', ')}`]
        : []),
      ...(s.verificationCommands.length > 0
        ? [`- **Slice Verification Commands:** ${s.verificationCommands.map((c) => `\`${c}\``).join(' ; ')}`]
        : []),
      '',
      'IMPORTANT: Modify ONLY files matching `allowedWriteGlobs` above (excluding `.sdlc/`). Any file edit outside permitted globs will trigger a workspace guard violation.',
    ];
    sections.push(sliceLines.join('\n'));
  } else if (
    params.agent.canMutateWorkspace &&
    params.agent.allowedWriteGlobs &&
    params.agent.allowedWriteGlobs.length > 0
  ) {
    sections.push(
      [
        '# Permitted Write Scope',
        `You may ONLY create, modify, or delete files matching: ${params.agent.allowedWriteGlobs
          .map((g) => `\`${g}\``)
          .join(', ')}`,
      ].join('\n')
    );
  }

  if (params.contextFiles.length > 0) {
    const fileBlocks: string[] = [];
    for (const rel of params.contextFiles) {
      try {
        const abs = resolveConfinedFilePath(
          params.effectiveWorkspaceDir,
          rel,
          'contextFiles'
        );
        if (existsSync(abs)) {
          const content = readFileSync(abs, 'utf8').slice(0, 24_000);
          fileBlocks.push(`## Context File: ${rel}\n\`\`\`markdown\n${content}\n\`\`\``);
        } else {
          fileBlocks.push(`## Context File: ${rel}\n(File not found at ${rel})`);
        }
      } catch {
        const fallbackAbs = path.resolve(params.effectiveWorkspaceDir, rel);
        fileBlocks.push(`## Context File: ${rel}\n(Skipped unsafe path ${fallbackAbs})`);
      }
    }
    sections.push(`# Provided Context Files\n${fileBlocks.join('\n\n')}`);
  }

  for (const upstream of params.upstreamArtifacts) {
    sections.push(
      `# Approved Upstream Artifact: ${upstream.label} (from node "${upstream.nodeId}")\n\`\`\`json\n${JSON.stringify(
        upstream.payload,
        null,
        2
      )}\n\`\`\``
    );
  }

  const relevantMessages = params.messages.filter(
    (m) =>
      m.to === params.nodeId ||
      m.to === params.agent.id ||
      m.to === 'all' ||
      m.from === params.nodeId ||
      m.from === params.agent.id
  );
  if (relevantMessages.length > 0) {
    const formatted = relevantMessages
      .slice(-20)
      .map(
        (m) =>
          `- [${m.timestamp}] (${m.type}) ${m.from} -> ${m.to} | **${m.subject}**: ${m.body}`
      )
      .join('\n');
    sections.push(`# Inter-Agent Message Bus History\n${formatted}`);
  }

  if (params.remediationFeedback) {
    const rem = params.remediationFeedback;
    const remBlocks = [
      `# Deterministic Verification Remediation Required (Retry ${rem.attempt}/${rem.maxRetries} from "${rem.fromNodeId}")`,
      rem.failureSummary,
    ];
    if (rem.feedback) {
      remBlocks.push(
        `## Structured .verify-feedback.json\n\`\`\`json\n${JSON.stringify(
          rem.feedback,
          null,
          2
        )}\n\`\`\``
      );
    }
    remBlocks.push(
      'Resolve every failing test, risk gate violation, or unmet acceptance criterion above and re-verify before returning your updated output.'
    );
    sections.push(remBlocks.join('\n\n'));
  }

  if (params.revisionFeedback) {
    sections.push(
      `# Human Revision Request (PRIORITY — ADDRESS EVERY POINT)\n${params.revisionFeedback}`
    );
  }

  return sections.join('\n\n---\n\n');
}
