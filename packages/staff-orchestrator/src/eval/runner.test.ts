import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EvaluationReportSchema } from '@hro-kit/schemas';
import { LocalFixtureSandbox } from './scripted-driver.js';
import { runEvaluationSuite } from './runner.js';

describe('Workflow Evaluation Harness (7 Built-In Scenarios & Security Guards)', () => {
  it('executes all 7 built-in evaluation scenarios end-to-end in simulated mode with 100% pass rate', async () => {
    const tmpHost = mkdtempSync(path.join(os.tmpdir(), 'sdlc-eval-host-'));
    try {
      const res = await runEvaluationSuite({
        workspaceRoot: tmpHost,
        mode: 'simulated',
        verbose: true,
      });

      const parsed = EvaluationReportSchema.parse(res.report);
      assert.equal(parsed.summary.total, 7);
      assert.equal(parsed.summary.failed, 0, res.scorecardText);
      assert.equal(parsed.summary.passed, 7, res.scorecardText);
      assert.equal(parsed.summary.passRate, 1);
      assert.ok(existsSync(res.reportJsonPath));
      assert.ok(existsSync(res.reportMarkdownPath));
    } finally {
      rmSync(tmpHost, { recursive: true, force: true });
    }
  });

  it('strictly forbids pairing LocalFixtureSandbox with --mode live', async () => {
    const tmpHost = mkdtempSync(path.join(os.tmpdir(), 'sdlc-eval-guard-'));
    try {
      const localSandbox = new LocalFixtureSandbox({
        allowSimulatedTrustedFixturesOnly: true,
      });
      await assert.rejects(
        () =>
          runEvaluationSuite({
            workspaceRoot: tmpHost,
            mode: 'live',
            sandbox: localSandbox,
          }),
        /LocalFixtureSandbox is strictly forbidden in --mode live/
      );
    } finally {
      rmSync(tmpHost, { recursive: true, force: true });
    }
  });
});
