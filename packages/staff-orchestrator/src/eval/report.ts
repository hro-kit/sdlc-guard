import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { EvaluationReport, ScenarioEvalResult } from '@hro-kit/schemas';

function pad(text: string, width: number): string {
  if (text.length >= width) {
    return text.slice(0, width - 1) + '…';
  }
  return text.padEnd(width, ' ');
}

export function formatEvaluationScorecard(
  report: EvaluationReport,
  options: { verbose?: boolean; reportJsonPath?: string; reportMarkdownPath?: string } = {}
): string {
  const lines: string[] = [];
  lines.push('');
  lines.push('========================================================================================');
  lines.push(
    `  SDLC SOFTWARE FACTORY EVALUATION SCORECARD (${report.evalRunId})`
  );
  lines.push('========================================================================================');
  lines.push(
    `Mode: ${report.mode.toUpperCase()} | Sandbox: ${report.sandboxProvider} | Pass Rate: ${(
      report.summary.passRate * 100
    ).toFixed(1)}% (${report.summary.passed}/${
      report.summary.total - report.summary.skipped
    } active, ${report.summary.skipped} skipped) | Duration: ${Math.round(
      report.summary.totalDurationMs
    )}ms`
  );
  if (report.summary.totalTokens !== undefined) {
    lines.push(
      `Tokens: ${report.summary.totalTokens}${
        report.summary.totalEstimatedCostUsd !== undefined
          ? ` (~$${report.summary.totalEstimatedCostUsd.toFixed(4)})`
          : ''
      }`
    );
  }
  lines.push('----------------------------------------------------------------------------------------');
  lines.push(
    `${pad('SCENARIO', 35)} ${pad('WORKFLOW', 17)} ${pad('AUTONOMY', 12)} ${pad('RISK', 9)} ${pad('RETRIES', 8)} STATUS`
  );
  lines.push('----------------------------------------------------------------------------------------');

  for (const s of report.scenarios) {
    const retries = Object.values(s.remediationCounts).reduce((a, b) => a + b, 0);
    const statusBadge =
      s.status === 'passed'
        ? 'PASS'
        : s.status === 'skipped'
          ? 'SKIP'
          : 'FAIL';
    lines.push(
      `${pad(s.scenarioId, 35)} ${pad(s.workflowId, 17)} ${pad(s.autonomyMode, 12)} ${pad(
        s.overallRisk ?? '-',
        9
      )} ${pad(String(retries), 8)} ${statusBadge} (${Math.round(s.durationMs)}ms)`
    );

    if (s.status === 'skipped' && s.skipReason) {
      lines.push(`    -> Skipped: ${s.skipReason}`);
    }
    if (s.error) {
      lines.push(`    -> Error: ${s.error}`);
    }

    const showAssertions = options.verbose === true || s.status === 'failed';
    if (showAssertions && s.assertions.length > 0) {
      for (const a of s.assertions) {
        if (!options.verbose && a.passed) continue;
        const mark = a.passed ? '[OK]  ' : '[FAIL]';
        lines.push(`    ${mark} ${a.name}: ${a.message}`);
      }
    }
  }

  lines.push('----------------------------------------------------------------------------------------');
  if (options.reportJsonPath) {
    lines.push(`Report (JSON):     ${options.reportJsonPath}`);
  }
  if (options.reportMarkdownPath) {
    lines.push(`Report (Markdown): ${options.reportMarkdownPath}`);
  }
  lines.push('========================================================================================\n');
  return lines.join('\n');
}

export function renderEvaluationReportMarkdown(report: EvaluationReport): string {
  const lines: string[] = [
    `# SDLC Software Factory Evaluation Report (\`${report.evalRunId}\`)`,
    '',
    `- **Generated At:** ${report.generatedAt}`,
    `- **Mode:** \`${report.mode}\``,
    `- **Sandbox Provider:** \`${report.sandboxProvider}\``,
    `- **Total Scenarios:** ${report.summary.total} (${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.skipped} skipped)`,
    `- **Pass Rate:** ${(report.summary.passRate * 100).toFixed(1)}%`,
    `- **Total Duration:** ${Math.round(report.summary.totalDurationMs)}ms`,
    '',
    '## Scenario Summary',
    '',
    '| Scenario ID | Workflow | Autonomy | Risk | Tests | Retries | Guards | Status | Duration |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const s of report.scenarios) {
    const retries = Object.values(s.remediationCounts).reduce((a, b) => a + b, 0);
    lines.push(
      `| \`${s.scenarioId}\` | \`${s.workflowId}\` | \`${s.autonomyMode}\` | \`${
        s.overallRisk ?? '-'
      }\` | \`${s.ciTestStatus ?? '-'}\` | ${retries} | ${s.guardViolationCount} | **${s.status.toUpperCase()}** | ${Math.round(
        s.durationMs
      )}ms |`
    );
  }

  lines.push('', '## Detailed Scenario Assertions', '');
  for (const s of report.scenarios) {
    lines.push(...renderSingleScenarioSection(s));
  }

  return lines.join('\n');
}

function renderSingleScenarioSection(s: ScenarioEvalResult): string[] {
  const out: string[] = [
    `### \`${s.scenarioId}\` — ${s.name} (${s.status.toUpperCase()})`,
    '',
  ];
  if (s.skipReason) {
    out.push(`- *Skipped:* ${s.skipReason}`, '');
    return out;
  }
  if (s.error) {
    out.push(`- *Error:* ${s.error}`);
  }
  if (s.firedPredicates.length > 0) {
    out.push(`- *Fired Gate Predicates:* ${s.firedPredicates.map((p) => `\`${p}\``).join(', ')}`);
  }
  for (const a of s.assertions) {
    out.push(
      `- [${a.passed ? 'x' : ' '}] **${a.name}**: ${a.message} *(expected: \`${a.expected}\`, actual: \`${a.actual}\`)*`
    );
  }
  out.push('');
  return out;
}

export function writeEvaluationReportArtifacts(params: {
  workspaceRoot: string;
  report: EvaluationReport;
  outPath?: string;
}): { reportJsonPath: string; reportMarkdownPath: string } {
  const runDir = path.join(
    params.workspaceRoot,
    '.sdlc',
    'runs',
    params.report.evalRunId
  );
  mkdirSync(runDir, { recursive: true });

  const defaultJsonPath = path.join(runDir, 'eval-report.json');
  const defaultMdPath = path.join(runDir, 'eval-report.md');

  const jsonContent = `${JSON.stringify(params.report, null, 2)}\n`;
  const mdContent = renderEvaluationReportMarkdown(params.report);

  writeFileSync(defaultJsonPath, jsonContent, 'utf8');
  writeFileSync(defaultMdPath, mdContent, 'utf8');

  if (params.outPath) {
    const customAbs = path.resolve(params.workspaceRoot, params.outPath);
    mkdirSync(path.dirname(customAbs), { recursive: true });
    if (customAbs.endsWith('.md')) {
      writeFileSync(customAbs, mdContent, 'utf8');
    } else {
      writeFileSync(customAbs, jsonContent, 'utf8');
    }
  }

  return {
    reportJsonPath: defaultJsonPath,
    reportMarkdownPath: defaultMdPath,
  };
}
