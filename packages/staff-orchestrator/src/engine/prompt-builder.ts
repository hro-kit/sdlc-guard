import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_INSTRUCTION_MAX_CHARS,
  DEFAULT_WORKSPACE_INSTRUCTION_FILES,
  type AgentManifest,
  type AgentMessage,
  type VerifyFeedback,
  type WorkSlice,
} from '@hro-kit/schemas';
import { resolveConfinedFilePath } from '../validation/json-schema-validator.js';

export interface UpstreamArtifactInput {
  nodeId: string;
  label: string;
  payload: unknown;
}

export interface DiscoveredInstructionFile {
  relativePath: string;
  resolvedPath: string;
  content: string;
  truncated: boolean;
  originalChars: number;
}

export interface DiscoverWorkspaceInstructionsParams {
  effectiveWorkspaceDir: string;
  instructionFiles?: readonly string[];
  maxInstructionChars?: number;
  excludeContextFiles?: readonly string[];
}

export interface DiscoverWorkspaceInstructionsResult {
  files: DiscoveredInstructionFile[];
  skippedUnsafePaths: string[];
  skippedDuplicatePaths: string[];
}

function canonicalFileKey(absPath: string): string {
  let resolved = path.resolve(absPath);
  try {
    if (existsSync(resolved)) {
      resolved = realpathSync(resolved);
    }
  } catch {
    // Fall back to lexical resolved path if realpathSync cannot resolve
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function truncateInstructionContent(
  rawContent: string,
  budget: number,
  displayPath: string
): { content: string; truncated: boolean; consumedChars: number } {
  if (rawContent.length <= budget) {
    return {
      content: rawContent,
      truncated: false,
      consumedChars: rawContent.length,
    };
  }
  const detailedMarker = `\n\n[Truncated ${displayPath}: exceeded ${budget}-char instruction budget]`;
  const shortMarker = '\n[truncated]';
  const marker =
    budget > detailedMarker.length + 16
      ? detailedMarker
      : budget > shortMarker.length
        ? shortMarker
        : '';
  const keep = Math.max(0, budget - marker.length);
  return {
    content: `${rawContent.slice(0, keep)}${marker}`,
    truncated: true,
    consumedChars: budget,
  };
}

/**
 * Dynamically discovers target-repository instruction files (default: `['AGENTS.md']`)
 * inside `effectiveWorkspaceDir` at runtime.
 *
 * Security & budgeting guarantees:
 * - Never reads files outside `effectiveWorkspaceDir` (blocks `../`, absolute paths,
 *   NUL bytes, and escaping symlinks via `resolveConfinedFilePath`).
 * - Deduplicates against explicit `--context` files and duplicate entries using
 *   canonical resolved paths.
 * - Enforces a cumulative `maxInstructionChars` budget with an explicit truncation marker.
 * - Gracefully no-ops when configured files do not exist or are empty/directories.
 */
export function discoverWorkspaceInstructionFiles(
  params: DiscoverWorkspaceInstructionsParams
): DiscoverWorkspaceInstructionsResult {
  const candidates =
    params.instructionFiles ?? DEFAULT_WORKSPACE_INSTRUCTION_FILES;
  const maxChars = Math.max(
    0,
    Math.floor(params.maxInstructionChars ?? DEFAULT_INSTRUCTION_MAX_CHARS)
  );

  const excludedKeys = new Set<string>();
  for (const rel of params.excludeContextFiles ?? []) {
    try {
      const abs = resolveConfinedFilePath(
        params.effectiveWorkspaceDir,
        rel,
        'contextFiles'
      );
      excludedKeys.add(canonicalFileKey(abs));
    } catch {
      // Unsafe explicit context paths are handled separately when rendering contextFiles
    }
  }

  const files: DiscoveredInstructionFile[] = [];
  const skippedUnsafePaths: string[] = [];
  const skippedDuplicatePaths: string[] = [];
  const seenKeys = new Set<string>();
  let remainingChars = maxChars;

  for (const rel of candidates) {
    let abs: string;
    try {
      abs = resolveConfinedFilePath(
        params.effectiveWorkspaceDir,
        rel,
        'context.instructionFiles'
      );
    } catch {
      skippedUnsafePaths.push(rel);
      continue;
    }

    if (!existsSync(abs)) {
      continue;
    }

    try {
      if (!statSync(abs).isFile()) {
        continue;
      }
    } catch {
      continue;
    }

    const key = canonicalFileKey(abs);
    if (excludedKeys.has(key) || seenKeys.has(key)) {
      skippedDuplicatePaths.push(rel);
      continue;
    }
    seenKeys.add(key);

    if (remainingChars <= 0) {
      break;
    }

    const rawContent = readFileSync(abs, 'utf8');
    if (rawContent.trim().length === 0) {
      continue;
    }

    const displayPath = rel.replace(/\\/g, '/');
    const { content, truncated, consumedChars } = truncateInstructionContent(
      rawContent,
      remainingChars,
      displayPath
    );
    remainingChars = Math.max(0, remainingChars - consumedChars);

    files.push({
      relativePath: displayPath,
      resolvedPath: abs,
      content,
      truncated,
      originalChars: rawContent.length,
    });
  }

  return {
    files,
    skippedUnsafePaths,
    skippedDuplicatePaths,
  };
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
  /**
   * Workspace-relative instruction files to auto-discover in `effectiveWorkspaceDir`.
   * Defaults to `DEFAULT_WORKSPACE_INSTRUCTION_FILES` (`['AGENTS.md']`).
   * Pass `[]` to disable automatic discovery.
   */
  instructionFiles?: readonly string[];
  /**
   * Cumulative maximum character budget across auto-discovered instruction files.
   * Defaults to `DEFAULT_INSTRUCTION_MAX_CHARS` (24_000).
   */
  maxInstructionChars?: number;
  /**
   * When `true`, skips auto-injecting workspace instruction files because the active
   * `AgentDriver` natively loads them (e.g. `AntigravityOAuthDriver` / `agy`).
   * Explicit `contextFiles` are always honored regardless of this flag.
   */
  driverNativelyLoadsWorkspaceInstructions?: boolean;
}

/**
 * Builds the structured user prompt injected into any built-in or custom `AgentManifest`
 * node, including target-repository instructions (for drivers that do not natively load
 * workspace instructions), upstream DAG artifacts, active `WorkSlice` write-scope
 * boundaries, inter-agent message bus history, deterministic `.verify-feedback.json`
 * remediation items, and human revision instructions.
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

  if (!params.driverNativelyLoadsWorkspaceInstructions) {
    const discovered = discoverWorkspaceInstructionFiles({
      effectiveWorkspaceDir: params.effectiveWorkspaceDir,
      instructionFiles: params.instructionFiles,
      maxInstructionChars: params.maxInstructionChars,
      excludeContextFiles: params.contextFiles,
    });
    if (discovered.files.length > 0) {
      const instructionBlocks = discovered.files.map(
        (file) =>
          `## Instruction File: ${file.relativePath}\n\`\`\`markdown\n${file.content}\n\`\`\``
      );
      sections.push(
        `# Target Repository Instructions\n${instructionBlocks.join('\n\n')}`
      );
    }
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
