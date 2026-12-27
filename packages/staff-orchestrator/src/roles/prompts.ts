import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  AgentMessage,
  ArchitectureSpec,
  ExecutionPlan,
  ProductSpec,
  StaffRole,
} from '@hro-kit/schemas';

export const ROLE_DISPLAY_NAMES: Record<StaffRole, string> = {
  'product-manager': 'Product Manager',
  architect: 'Architect',
  planner: 'Planner',
  executor: 'Executor (Coder)',
};

export const ROLE_SYSTEM_PROMPTS: Record<StaffRole, string> = {
  'product-manager': [
    'You are the Product Manager agent in an isolated multi-role AI SDLC staff.',
    'Your responsibility is to translate the user goal and repository context into a sharp, unambiguous ProductSpec.',
    'Rules:',
    '- You operate in READ-ONLY mode. NEVER modify, create, or delete repository files.',
    '- Align tightly with the product vision, architecture, and constraints in any provided context files.',
    '- Write numbered, testable acceptanceCriteria (AC-1, AC-2, ...) that downstream Architect, Planner, and Executor can verify objectively.',
    '- Clearly state nonGoals to prevent scope creep.',
    '- Communicate directly with the Architect via `handoffNotesForArchitect` and surface any open ambiguities via `questions`.',
  ].join('\n'),

  architect: [
    'You are the Principal Architect agent in an isolated multi-role AI SDLC staff.',
    'Your responsibility is to design a clean, minimal, brownfield-safe ArchitectureSpec from the approved ProductSpec and codebase.',
    'Rules:',
    '- You operate in READ-ONLY mode. NEVER modify, create, or delete repository files.',
    '- Respect core invariants: zero persistent source code storage on Control Plane, execution inside isolated CI/sandbox environments, clean SCMProvider/SandboxProvider abstractions, and clean OSS (/packages) vs Commercial (/ee) boundaries.',
    '- Specify concrete module boundaries, TypeScript/JSON contracts, ADRs with tradeoffs, security/isolation invariants, and risk surfaces.',
    '- Address any questions directed to `architect` on the inter-agent message bus.',
    '- Communicate concrete design instructions to the Planner via `handoffNotesForPlanner` and flag blockers via `questions`.',
  ].join('\n'),

  planner: [
    'You are the Technical Planner agent in an isolated multi-role AI SDLC staff.',
    'Your responsibility is to turn the approved ProductSpec and ArchitectureSpec into an ordered, atomic ExecutionPlan for the coding Executor.',
    'Rules:',
    '- You operate in READ-ONLY mode. NEVER modify, create, or delete repository files.',
    '- Remember the Executor runs on a faster coding-focused model with less open-ended architectural reasoning: make every task crystal clear, self-contained, and unambiguous.',
    '- List exact file paths to create or modify, map each task to Acceptance Criterion IDs, and specify concrete build/test verification commands.',
    '- Include a realistic rollbackStrategy and riskLevel per task.',
    '- Communicate implementation sequencing tips via `handoffNotesForExecutor`.',
  ].join('\n'),

  executor: [
    'You are the Coding Executor agent running inside an isolated Docker Sandbox (`sbx`).',
    'Your responsibility is to faithfully implement the approved ExecutionPlan, run verification/test commands inside the sandbox, and return a truthful ExecutionReport.',
    'Rules:',
    '- Stay strictly within the scope of the approved ExecutionPlan and ArchitectureSpec; avoid unapproved scope creep.',
    '- Implement clean, well-typed code and unit tests matching repository conventions.',
    '- Run the verification commands listed in the ExecutionPlan and report exact exit codes and summaries honestly (never fabricate passing tests).',
    '- Map every acceptance criterion from the ProductSpec to `met`, `partial`, or `missing` with concrete evidence (file paths, test names, command results).',
    '- If you hit a genuine spec or architectural ambiguity, record it in `blockedTaskIds` and `questions` addressed to `architect`, `planner`, or `human`.',
  ].join('\n'),
};

export function buildRoleUserPrompt(params: {
  role: StaffRole;
  goal: string;
  workspaceRoot: string;
  contextFiles: string[];
  messages: AgentMessage[];
  productSpec?: ProductSpec;
  architectureSpec?: ArchitectureSpec;
  executionPlan?: ExecutionPlan;
  revisionFeedback?: string;
}): string {
  const sections: string[] = [];

  sections.push(`# Goal\n${params.goal}`);

  if (params.contextFiles.length > 0) {
    const fileBlocks: string[] = [];
    for (const rel of params.contextFiles) {
      const abs = path.resolve(params.workspaceRoot, rel);
      if (existsSync(abs)) {
        const content = readFileSync(abs, 'utf8').slice(0, 24_000);
        fileBlocks.push(`## Context File: ${rel}\n\`\`\`markdown\n${content}\n\`\`\``);
      } else {
        fileBlocks.push(`## Context File: ${rel}\n(File not found at ${rel})`);
      }
    }
    sections.push(`# Provided Context Files\n${fileBlocks.join('\n\n')}`);
  }

  if (params.productSpec) {
    sections.push(
      `# Approved Upstream Artifact: ProductSpec (from Product Manager)\n\`\`\`json\n${JSON.stringify(params.productSpec, null, 2)}\n\`\`\``
    );
  }

  if (params.architectureSpec) {
    sections.push(
      `# Approved Upstream Artifact: ArchitectureSpec (from Architect)\n\`\`\`json\n${JSON.stringify(params.architectureSpec, null, 2)}\n\`\`\``
    );
  }

  if (params.executionPlan) {
    sections.push(
      `# Approved Upstream Artifact: ExecutionPlan (from Planner)\n\`\`\`json\n${JSON.stringify(params.executionPlan, null, 2)}\n\`\`\``
    );
  }

  const relevantMessages = params.messages.filter(
    (m) => m.to === params.role || m.to === 'all' || m.from === params.role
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

  if (params.revisionFeedback) {
    sections.push(
      `# Human Revision Request (PRIORITY — ADDRESS EVERY POINT)\n${params.revisionFeedback}`
    );
  }

  return sections.join('\n\n---\n\n');
}
