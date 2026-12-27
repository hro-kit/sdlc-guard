import {
  ArchitectureSpecSchema,
  ExecutionPlanSchema,
  ExecutionReportSchema,
  ProductSpecSchema,
  type ArchitectureSpec,
  type ExecutionPlan,
  type ExecutionReport,
  type ProductSpec,
  type StaffRole,
} from '@hro-kit/schemas';

export type StageArtifactData = ProductSpec | ArchitectureSpec | ExecutionPlan | ExecutionReport;

export function validateStageOutput(role: StaffRole, payload: unknown): StageArtifactData {
  switch (role) {
    case 'product-manager':
      return ProductSpecSchema.parse(payload);
    case 'architect':
      return ArchitectureSpecSchema.parse(payload);
    case 'planner':
      return ExecutionPlanSchema.parse(payload);
    case 'executor':
      return ExecutionReportSchema.parse(payload);
  }
}

export function renderArtifactMarkdown(role: StaffRole, data: StageArtifactData): string {
  switch (role) {
    case 'product-manager':
      return renderProductSpec(data as ProductSpec);
    case 'architect':
      return renderArchitectureSpec(data as ArchitectureSpec);
    case 'planner':
      return renderExecutionPlan(data as ExecutionPlan);
    case 'executor':
      return renderExecutionReport(data as ExecutionReport);
  }
}

export function renderGateDigest(role: StaffRole, data: StageArtifactData): string {
  switch (role) {
    case 'product-manager': {
      const spec = data as ProductSpec;
      return [
        `Title: ${spec.title}`,
        `Goals (${spec.goals.length}): ${spec.goals.slice(0, 3).join('; ')}`,
        `Acceptance Criteria (${spec.acceptanceCriteria.length}):`,
        ...spec.acceptanceCriteria.map(
          (ac) => `  - [${ac.id}] (${ac.priority}/${ac.verificationMethod}) ${ac.requirement}`
        ),
        `Handoff -> Architect: ${spec.handoffNotesForArchitect}`,
        ...formatQuestions(spec.questions),
      ].join('\n');
    }
    case 'architect': {
      const arch = data as ArchitectureSpec;
      return [
        `Summary: ${arch.summary}`,
        `Modules (${arch.modules.length}): ${arch.modules.map((m) => `${m.name} (${m.path})`).join(', ')}`,
        `Key Decisions (${arch.decisions.length}):`,
        ...arch.decisions.map((d) => `  - [${d.id}] ${d.title}: ${d.decision}`),
        `Risk Surfaces (${arch.riskSurfaces.length}): ${
          arch.riskSurfaces.map((r) => `${r.area} [${r.level}]`).join(', ') || 'none'
        }`,
        `Handoff -> Planner: ${arch.handoffNotesForPlanner}`,
        ...formatQuestions(arch.questions),
      ].join('\n');
    }
    case 'planner': {
      const plan = data as ExecutionPlan;
      return [
        `Summary: ${plan.summary}`,
        `Tasks (${plan.tasks.length}):`,
        ...plan.tasks.map(
          (t) =>
            `  - [${t.id}] (${t.riskLevel}) ${t.title} -> files: ${t.filesToCreateOrModify.join(', ')}`
        ),
        `Verification Commands: ${plan.globalVerificationCommands.join(' ; ')}`,
        `Handoff -> Executor: ${plan.handoffNotesForExecutor}`,
        ...formatQuestions(plan.questions),
      ].join('\n');
    }
    case 'executor': {
      const rep = data as ExecutionReport;
      const met = rep.intentChecklist.filter((i) => i.status === 'met').length;
      const passedCmds = rep.verificationRuns.filter((v) => v.passed).length;
      return [
        `Summary: ${rep.summary}`,
        `Overall Risk: ${rep.overallRisk.toUpperCase()}`,
        `Completed Tasks: ${rep.completedTaskIds.join(', ') || 'none'}`,
        `Blocked Tasks: ${rep.blockedTaskIds.join(', ') || 'none'}`,
        `Changed Files (${rep.changedFiles.length}): ${rep.changedFiles.join(', ') || 'none'}`,
        `Intent Checklist: ${met}/${rep.intentChecklist.length} met`,
        `Verification Commands: ${passedCmds}/${rep.verificationRuns.length} passed`,
        ...(rep.riskFlags.length > 0 ? [`Risk Flags: ${rep.riskFlags.join('; ')}`] : []),
        ...formatQuestions(rep.questions),
      ].join('\n');
    }
  }
}

function formatQuestions(
  questions: Array<{ to: string; question: string; blocking?: boolean }>
): string[] {
  if (questions.length === 0) return [];
  return [
    `Open Questions (${questions.length}):`,
    ...questions.map(
      (q) => `  - [to:${q.to}${q.blocking ? ' BLOCKING' : ''}] ${q.question}`
    ),
  ];
}

function renderProductSpec(spec: ProductSpec): string {
  return [
    `# Product Spec: ${spec.title}`,
    '',
    '## Problem Statement',
    spec.problemStatement,
    '',
    '## Target Users',
    ...spec.targetUsers.map((u) => `- ${u}`),
    '',
    '## Goals',
    ...spec.goals.map((g) => `- ${g}`),
    '',
    '## Non-Goals',
    ...(spec.nonGoals.length > 0 ? spec.nonGoals.map((n) => `- ${n}`) : ['- None specified']),
    '',
    '## Acceptance Criteria',
    ...spec.acceptanceCriteria.map(
      (ac) => `- **${ac.id}** _(${ac.priority} | ${ac.verificationMethod})_: ${ac.requirement}`
    ),
    '',
    '## Constraints',
    ...(spec.constraints.length > 0 ? spec.constraints.map((c) => `- ${c}`) : ['- None']),
    '',
    '## Handoff Notes for Architect',
    spec.handoffNotesForArchitect,
    '',
    ...(spec.questions.length > 0
      ? [
          '## Open Questions',
          ...spec.questions.map(
            (q) => `- **To ${q.to}**${q.blocking ? ' (BLOCKING)' : ''}: ${q.question}`
          ),
          '',
        ]
      : []),
  ].join('\n');
}

function renderArchitectureSpec(arch: ArchitectureSpec): string {
  return [
    '# Architecture Spec',
    '',
    '## Summary',
    arch.summary,
    '',
    '## Module Boundaries',
    ...arch.modules.map(
      (m) =>
        `- **${m.name}** (\`${m.path}\`, ${m.licenseBoundary.toUpperCase()}): ${m.responsibility}${
          m.dependsOn.length > 0 ? ` — depends on: ${m.dependsOn.join(', ')}` : ''
        }`
    ),
    '',
    '## Contracts & Schemas',
    ...arch.contractsAndSchemas.map(
      (c) => `### ${c.name}\n${c.description}\n\n\`\`\`\n${c.definitionHint}\n\`\`\``
    ),
    '',
    '## Architectural Decisions',
    ...arch.decisions.map(
      (d) =>
        `- **${d.id} — ${d.title}**: ${d.decision}\n  - *Rationale:* ${d.rationale}${
          d.tradeoffs.length > 0 ? `\n  - *Tradeoffs:* ${d.tradeoffs.join('; ')}` : ''
        }`
    ),
    '',
    '## Security & Isolation Invariants',
    ...arch.securityAndIsolationInvariants.map((i) => `- ${i}`),
    '',
    '## Risk Surfaces',
    ...(arch.riskSurfaces.length > 0
      ? arch.riskSurfaces.map(
          (r) => `- **${r.area}** [${r.level.toUpperCase()}]: ${r.mitigation}`
        )
      : ['- None flagged']),
    '',
    '## Handoff Notes for Planner',
    arch.handoffNotesForPlanner,
    '',
  ].join('\n');
}

function renderExecutionPlan(plan: ExecutionPlan): string {
  return [
    '# Execution Plan',
    '',
    '## Summary',
    plan.summary,
    '',
    '## Prerequisites',
    ...(plan.prerequisites.length > 0 ? plan.prerequisites.map((p) => `- ${p}`) : ['- None']),
    '',
    '## Tasks',
    ...plan.tasks.map((t) =>
      [
        `### ${t.id}: ${t.title} [${t.riskLevel.toUpperCase()}]`,
        t.description,
        `- **Files:** ${t.filesToCreateOrModify.map((f) => `\`${f}\``).join(', ')}`,
        `- **Acceptance Criteria:** ${t.acceptanceCriteriaIds.join(', ') || 'N/A'}`,
        `- **Verification:** ${t.verificationCommands.join(' ; ') || 'Global suite'}`,
      ].join('\n')
    ),
    '',
    '## Global Verification Commands',
    ...plan.globalVerificationCommands.map((c) => `- \`${c}\``),
    '',
    '## Rollback Strategy',
    plan.rollbackStrategy,
    '',
    '## Handoff Notes for Executor',
    plan.handoffNotesForExecutor,
    '',
  ].join('\n');
}

function renderExecutionReport(rep: ExecutionReport): string {
  return [
    '# Execution Report (Change Package Candidate)',
    '',
    `**Overall Risk:** \`${rep.overallRisk.toUpperCase()}\``,
    '',
    '## Summary',
    rep.summary,
    '',
    '## Tasks',
    `- **Completed:** ${rep.completedTaskIds.join(', ') || 'None'}`,
    `- **Blocked:** ${rep.blockedTaskIds.join(', ') || 'None'}`,
    '',
    '## Changed Files',
    ...(rep.changedFiles.length > 0
      ? rep.changedFiles.map((f) => `- \`${f}\``)
      : ['- No files reported']),
    '',
    '## Intent vs. Reality Checklist',
    ...rep.intentChecklist.map(
      (i) => `- [${i.status.toUpperCase()}] **${i.criterionId}**: ${i.requirement} — *${i.evidence}*`
    ),
    '',
    '## Verification Command Results',
    ...(rep.verificationRuns.length > 0
      ? rep.verificationRuns.map(
          (v) =>
            `- ${v.passed ? 'PASS' : 'FAIL'} \`${v.command}\` (exit ${v.exitCode}): ${v.outputSummary}`
        )
      : ['- None recorded']),
    '',
    ...(rep.riskFlags.length > 0
      ? ['## Risk Flags', ...rep.riskFlags.map((f) => `- ${f}`), '']
      : []),
    ...(rep.followUpNotes ? ['## Follow-Up Notes', rep.followUpNotes, ''] : []),
  ].join('\n');
}
