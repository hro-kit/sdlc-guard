#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

function resolveGateStatusLabel(feedback, gateDecision) {
  if (gateDecision?.gateStatusLabel) {
    return gateDecision.gateStatusLabel;
  }
  if (feedback?.status === 'pass') {
    return 'PASS';
  }
  if (feedback?.status === 'fail') {
    return 'FAIL';
  }
  if (feedback?.status === 'needs_revision') {
    return 'NEEDS_REVIEW';
  }
  return 'INFO';
}

export function renderMarkdownReport(payload, feedback, gateDecision) {
  const risk = RISK_BADGE[payload.overallRisk] ?? String(payload.overallRisk).toUpperCase();
  const gateStatus = resolveGateStatusLabel(feedback, gateDecision);

  const lines = [
    MARKER,
    `## SDLC Guard Verification Report`,
    '',
    `| Field | Value |`,
    `| --- | --- |`,
    `| **Overall Risk** | \`${risk}\` |`,
    `| **Gate Status** | \`${escapeCell(gateStatus)}\` |`,
    `| **CI Tests** | \`${escapeCell(payload.ciTestStatus)}\` |`,
    `| **Change** | \`${escapeCell(payload.changeId)}\` (\`${escapeCell(payload.headSha).slice(0, 12)}\`) |`,
    `| **Attribution** | \`${escapeCell(payload.agentAttribution)}\` |`,
    `| **Blast Radius** | ${payload.blastRadius.filesChanged} files (+${payload.blastRadius.additions} / -${payload.blastRadius.deletions}) |`,
    `| **Touched Modules** | ${payload.blastRadius.touchedModules.length > 0 ? payload.blastRadius.touchedModules.map((m) => `\`${escapeCell(m)}\``).join(', ') : 'none'} |`,
  ];

  if (gateDecision?.overridden) {
    const methodLabel =
      gateDecision.overrideMethod === 'approved_review'
        ? 'Maintainer PR Approval'
        : gateDecision.overrideMethod === 'risk_accepted_label'
          ? '`risk-accepted` Label'
          : 'Manual Override';
    const actorPart = gateDecision.overrideActor
      ? ` by \`@${escapeCell(gateDecision.overrideActor)}\``
      : '';
    const commitPart = gateDecision.overrideCommitSha
      ? ` on \`${escapeCell(gateDecision.overrideCommitSha).slice(0, 12)}\``
      : '';
    lines.push(`| **Risk Override** | ${methodLabel}${actorPart}${commitPart} |`);
  }

  lines.push('');

  if (gateDecision?.overridden) {
    lines.push(
      `### Approval Override`,
      '',
      `> **Risk gate overridden:** ${gateDecision.reason}`,
      ''
    );
  } else if (gateDecision && !gateDecision.passed) {
    lines.push(`### Gate Decision`, '', `> ${gateDecision.reason}`, '');
  }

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
    const heading = gateDecision?.overridden
      ? 'Risk Findings (Accepted via Override)'
      : feedback.status === 'fail'
        ? 'Blocking Findings'
        : 'Review Findings';
    lines.push(`### ${heading} (${feedback.failures.length})`, '');
    for (const f of feedback.failures) {
      lines.push(`- **[\`${escapeCell(f.severity)}\`] ${escapeCell(f.source)}**: ${escapeCell(f.message)}`);
      if (f.suggestedFix) {
        lines.push(`  - *Suggested fix:* ${escapeCell(f.suggestedFix)}`);
      }
    }
    lines.push('');
  }

  if (gateDecision?.overridden) {
    lines.push(
      `**Next Action:** Risk threshold findings were accepted via override (${gateDecision.gateStatusLabel}). Proceed to merge once all required checks are green.`,
      ''
    );
  } else if (gateDecision && !gateDecision.passed && gateDecision.remediationHint) {
    lines.push(`**Next Action:** ${gateDecision.remediationHint}`, '');
  } else if (feedback?.nextAction) {
    lines.push(`**Next Action:** ${feedback.nextAction}`, '');
  }

  return lines.join('\n');
}

function isExecutedDirectly() {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  const thisFile = fileURLToPath(import.meta.url);
  try {
    return realpathSync(thisFile) === realpathSync(entryArg);
  } catch {
    return path.resolve(thisFile) === path.resolve(entryArg);
  }
}

if (isExecutedDirectly()) {
  const payloadPath = process.argv[2];
  const feedbackPath = process.argv[3];
  const gateDecisionPath = process.argv[4];

  if (payloadPath) {
    const payload = JSON.parse(readFileSync(payloadPath, 'utf8'));
    const feedback =
      feedbackPath && existsSync(feedbackPath)
        ? JSON.parse(readFileSync(feedbackPath, 'utf8'))
        : undefined;
    const gateDecision =
      gateDecisionPath && existsSync(gateDecisionPath)
        ? JSON.parse(readFileSync(gateDecisionPath, 'utf8'))
        : undefined;
    process.stdout.write(renderMarkdownReport(payload, feedback, gateDecision));
  }
}
