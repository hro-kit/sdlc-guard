import type {
  ArchitectureSpec,
  ExecutionPlan,
  ExecutionReport,
  OutputContract,
  ProductSpec,
  ReviewReport,
  VerificationPayload,
  VerifyFeedback,
} from '@hro-kit/schemas';
import { renderArtifactMarkdown, renderGateDigest } from '../roles/render.js';

function formatQuestionsDigest(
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

function renderReviewReportMarkdown(report: ReviewReport, title: string): string {
  return [
    `# ${title}`,
    '',
    `- **Verdict:** \`${report.verdict.toUpperCase()}\``,
    `- **Overall Risk:** \`${report.overallRisk.toUpperCase()}\``,
    ...(report.reviewerId ? [`- **Reviewer ID:** \`${report.reviewerId}\``] : []),
    '',
    '## Summary',
    report.summary,
    '',
    '## Findings',
    ...(report.findings.length > 0
      ? report.findings.map(
          (f) =>
            `- **[${f.id}]** (${f.severity.toUpperCase()} | ${f.category}${f.blocking ? ' | BLOCKING' : ''})${
              f.filePath ? ` \`${f.filePath}\`` : ''
            }: ${f.summary}\n  - *Recommendation:* ${f.recommendation}`
        )
      : ['- No findings reported.']),
    '',
    '## Checked Paths',
    ...(report.checkedPaths.length > 0
      ? report.checkedPaths.map((p) => `- \`${p}\``)
      : ['- Workspace diff']),
    '',
  ].join('\n');
}

function renderArchitectureWithSlicesMarkdown(arch: ArchitectureSpec): string {
  const base = renderArtifactMarkdown('architect', arch);
  const extra: string[] = [];
  if (arch.workSlices && arch.workSlices.length > 0) {
    extra.push(
      '## Work Slices (Direct Executor Decomposition)',
      ...arch.workSlices.map(
        (s) =>
          `- **${s.id} — ${s.title}** [${s.riskLevel.toUpperCase()}]: ${s.description}\n` +
          `  - *Write Scope:* ${s.allowedWriteGlobs.map((g) => `\`${g}\``).join(', ')}\n` +
          `  - *Depends On:* ${s.dependsOn.join(', ') || 'none'}\n` +
          `  - *Acceptance Criteria:* ${s.acceptanceCriteriaIds.join(', ') || 'N/A'}`
      ),
      ''
    );
  }
  if (arch.handoffNotes) {
    extra.push('## Handoff Notes', arch.handoffNotes, '');
  }
  return extra.length > 0 ? `${base}\n${extra.join('\n')}` : base;
}

export function renderAgentArtifactMarkdown(
  contract: OutputContract,
  displayName: string,
  payload: unknown
): string {
  if (contract.kind === 'builtin') {
    switch (contract.schema) {
      case 'ProductSpec':
        return renderArtifactMarkdown('product-manager', payload as ProductSpec);
      case 'ArchitectureSpec':
        return renderArchitectureWithSlicesMarkdown(payload as ArchitectureSpec);
      case 'ExecutionPlan':
        return renderArtifactMarkdown('planner', payload as ExecutionPlan);
      case 'ExecutionReport':
        return renderArtifactMarkdown('executor', payload as ExecutionReport);
      case 'ReviewReport':
        return renderReviewReportMarkdown(payload as ReviewReport, `${displayName} Report`);
    }
  }

  if (contract.kind === 'markdown') {
    if (
      payload &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      typeof (payload as Record<string, unknown>).markdown === 'string'
    ) {
      return String((payload as Record<string, unknown>).markdown);
    }
    return typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  }

  const title = contract.title ?? displayName;
  return `# ${title}\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`;
}

export function renderVerificationMarkdown(
  nodeId: string,
  payload: VerificationPayload,
  feedback: VerifyFeedback,
  gatePassed: boolean,
  gateReasons: string[]
): string {
  return [
    `# Deterministic Verification Report (${nodeId})`,
    '',
    `- **Gate Status:** \`${gatePassed ? 'PASSED' : 'FAILED'}\``,
    `- **Overall Risk:** \`${payload.overallRisk.toUpperCase()}\``,
    `- **CI / Sandbox Test Status:** \`${payload.ciTestStatus.toUpperCase()}\``,
    `- **Blast Radius:** ${payload.blastRadius.filesChanged} file(s), +${payload.blastRadius.additions} / -${payload.blastRadius.deletions} lines (${
      payload.blastRadius.touchedModules.join(', ') || 'none'
    })`,
    ...(gateReasons.length > 0
      ? [`- **Gate Reasons:** ${gateReasons.join(' ')}`]
      : []),
    '',
    '## Risk Flags',
    ...(payload.riskFlags.length > 0
      ? payload.riskFlags.map(
          (f) =>
            `- **[${f.severity.toUpperCase()}]** \`${f.category}\` (\`${f.ruleId}\`) on \`${f.filePath}\`: ${f.summary}`
        )
      : ['- Zero risk flags triggered.']),
    '',
    '## Intent Checklist',
    ...(payload.intentChecklist.length > 0
      ? payload.intentChecklist.map(
          (i) =>
            `- [${i.status.toUpperCase()}] **${i.criterionId}**: ${i.requirement} — *${i.evidence}*`
        )
      : ['- No acceptance criteria mapped.']),
    '',
    '## Remediation Feedback Summary',
    `- **Status:** \`${feedback.status}\``,
    `- **Next Action:** ${feedback.nextAction}`,
    ...(feedback.failures.length > 0
      ? feedback.failures.map(
          (f) =>
            `  - [${f.severity.toUpperCase()}/${f.source}] ${f.message}${
              f.suggestedFix ? ` -> *${f.suggestedFix}*` : ''
            }`
        )
      : []),
    ...(payload.sanitizedTestTail
      ? ['', '## Sanitized Test Log Tail', '```text', payload.sanitizedTestTail, '```']
      : []),
    '',
  ].join('\n');
}

export function renderNodeInterruptDigest(params: {
  nodeId: string;
  nodeKind: 'agent' | 'verify' | 'command' | 'human';
  contract?: OutputContract;
  artifact?: unknown;
  verificationPayload?: VerificationPayload;
  verifyFeedback?: VerifyFeedback;
  humanPrompt?: string;
}): string {
  if (params.nodeKind === 'human') {
    return `Human Checkpoint (${params.nodeId}):\n${
      params.humanPrompt ?? 'Review upstream artifacts and approve continuation.'
    }`;
  }

  if (params.nodeKind === 'verify' && params.verificationPayload) {
    const vp = params.verificationPayload;
    const unmet = vp.intentChecklist.filter((i) => i.status !== 'met').length;
    return [
      `Verification Node: ${params.nodeId}`,
      `Overall Risk: ${vp.overallRisk.toUpperCase()} | Tests: ${vp.ciTestStatus.toUpperCase()}`,
      `Blast Radius: ${vp.blastRadius.filesChanged} files (+${vp.blastRadius.additions}/-${vp.blastRadius.deletions})`,
      `Intent Checklist: ${vp.intentChecklist.length - unmet}/${vp.intentChecklist.length} met`,
      ...(vp.riskFlags.length > 0
        ? [
            `Risk Flags (${vp.riskFlags.length}):`,
            ...vp.riskFlags.map(
              (f) => `  - [${f.severity}] ${f.category} (${f.filePath}): ${f.summary}`
            ),
          ]
        : ['Risk Flags: none']),
      ...(params.verifyFeedback ? [`Next Action: ${params.verifyFeedback.nextAction}`] : []),
    ].join('\n');
  }

  if (params.nodeKind === 'command' && params.artifact) {
    const obj = params.artifact as {
      passed?: boolean;
      runs?: Array<{ command: string; exitCode: number }>;
    };
    return [
      `Command Node: ${params.nodeId} (${obj.passed ? 'PASSED' : 'FAILED'})`,
      ...(obj.runs ?? []).map((r) => `  - \`${r.command}\` -> exit ${r.exitCode}`),
    ].join('\n');
  }

  if (params.contract?.kind === 'builtin' && params.artifact) {
    switch (params.contract.schema) {
      case 'ProductSpec':
        return renderGateDigest('product-manager', params.artifact as ProductSpec);
      case 'ArchitectureSpec': {
        const arch = params.artifact as ArchitectureSpec;
        const base = renderGateDigest('architect', arch);
        if (arch.workSlices && arch.workSlices.length > 0) {
          return `${base}\nWork Slices (${arch.workSlices.length}): ${arch.workSlices
            .map((s) => `${s.id} [${s.allowedWriteGlobs.join(',')}]`)
            .join('; ')}`;
        }
        return base;
      }
      case 'ExecutionPlan':
        return renderGateDigest('planner', params.artifact as ExecutionPlan);
      case 'ExecutionReport':
        return renderGateDigest('executor', params.artifact as ExecutionReport);
      case 'ReviewReport': {
        const rev = params.artifact as ReviewReport;
        const blockingCount = rev.findings.filter((f) => f.blocking).length;
        return [
          `Summary: ${rev.summary}`,
          `Verdict: ${rev.verdict.toUpperCase()} | Risk: ${rev.overallRisk.toUpperCase()}`,
          `Findings: ${rev.findings.length} total (${blockingCount} blocking)`,
          ...rev.findings.map(
            (f) =>
              `  - [${f.severity}${f.blocking ? '/BLOCKING' : ''}] ${f.category}: ${f.summary}`
          ),
          ...formatQuestionsDigest(rev.questions),
        ].join('\n');
      }
    }
  }

  if (params.artifact && typeof params.artifact === 'object') {
    const obj = params.artifact as Record<string, unknown>;
    if (typeof obj.summary === 'string') {
      return `Summary: ${obj.summary}`;
    }
  }

  return `Node "${params.nodeId}" completed. Inspect artifact for full details.`;
}
