#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const MARKER = '<!-- sdlc-guard-verification-report -->';

const RISK_BADGE = {
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
  critical: 'CRITICAL',
};

function escapeCell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

export function renderMarkdownReport(payload, feedback) {
  const risk = RISK_BADGE[payload.overallRisk] ?? String(payload.overallRisk).toUpperCase();
  const statusIcon =
    feedback?.status === 'pass'
      ? 'PASS'
      : feedback?.status === 'fail'
        ? 'FAIL'
        : feedback?.status === 'needs_revision'
          ? 'NEEDS_REVIEW'
          : 'INFO';

  const lines = [
    MARKER,
    `## SDLC Guard Verification Report`,
    '',
    `| Field | Value |`,
    `| --- | --- |`,
    `| **Overall Risk** | \`${risk}\` |`,
    `| **Gate Status** | \`${statusIcon}\` |`,
    `| **CI Tests** | \`${payload.ciTestStatus}\` |`,
    `| **Change** | \`${escapeCell(payload.changeId)}\` (\`${escapeCell(payload.headSha).slice(0, 12)}\`) |`,
    `| **Attribution** | \`${escapeCell(payload.agentAttribution)}\` |`,
    `| **Blast Radius** | ${payload.blastRadius.filesChanged} files (+${payload.blastRadius.additions} / -${payload.blastRadius.deletions}) |`,
    `| **Touched Modules** | ${payload.blastRadius.touchedModules.length > 0 ? payload.blastRadius.touchedModules.map((m) => `\`${escapeCell(m)}\``).join(', ') : 'none'} |`,
    '',
  ];

  if (Array.isArray(payload.riskFlags) && payload.riskFlags.length > 0) {
    lines.push(`### Risk Flags (${payload.riskFlags.length})`, '');
    lines.push('| Severity | Category | Rule | File | Summary |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const flag of payload.riskFlags) {
      lines.push(
        `| \`${escapeCell(flag.severity)}\` | \`${escapeCell(flag.category)}\` | \`${escapeCell(flag.ruleId)}\` | \`${escapeCell(flag.filePath)}\` | ${escapeCell(flag.summary)} |`
      );
    }
    lines.push('');
  } else {
    lines.push('### Risk Flags', '', 'No elevated risk flags detected.', '');
  }

  if (feedback && Array.isArray(feedback.failures) && feedback.failures.length > 0) {
    const heading =
      feedback.status === 'fail' ? 'Blocking Findings' : 'Review Findings';
    lines.push(`### ${heading} (${feedback.failures.length})`, '');
    for (const f of feedback.failures) {
      lines.push(`- **[\`${escapeCell(f.severity)}\`] ${escapeCell(f.source)}**: ${escapeCell(f.message)}`);
      if (f.suggestedFix) {
        lines.push(`  - *Suggested fix:* ${escapeCell(f.suggestedFix)}`);
      }
    }
    lines.push('');
  }

  if (feedback?.nextAction) {
    lines.push(`**Next Action:** ${feedback.nextAction}`, '');
  }

  return lines.join('\n');
}

const payloadPath = process.argv[2];
const feedbackPath = process.argv[3];

if (payloadPath) {
  const payload = JSON.parse(readFileSync(payloadPath, 'utf8'));
  const feedback = feedbackPath ? JSON.parse(readFileSync(feedbackPath, 'utf8')) : undefined;
  process.stdout.write(renderMarkdownReport(payload, feedback));
}
