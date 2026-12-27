import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EvalMode, EvaluationScenario } from '@hro-kit/schemas';
import { resolveConfinedFilePath } from '../validation/json-schema-validator.js';

export interface EvalFixtureHandle {
  fixtureDir: string;
  /**
   * Populated in `live` mode: workspace-relative POSIX subdir under `.sdlc/tmp/eval-workspaces/...`
   * so commands run inside the existing authenticated `sbx`/`docker` mount without touching host files.
   */
  workingSubdir?: string;
  cleanup: () => void;
}

export function createEvalFixtureWorkspace(params: {
  hostWorkspaceRoot: string;
  evalRunId: string;
  scenario: EvaluationScenario;
  mode: EvalMode;
}): EvalFixtureHandle {
  let fixtureDir: string;
  let workingSubdir: string | undefined;

  if (params.mode === 'live') {
    const relPosix = `.sdlc/tmp/eval-workspaces/${params.evalRunId}/${params.scenario.id}`;
    fixtureDir = path.resolve(params.hostWorkspaceRoot, relPosix);
    mkdirSync(fixtureDir, { recursive: true });
    workingSubdir = relPosix;
  } else {
    fixtureDir = mkdtempSync(
      path.join(os.tmpdir(), `sdlc-eval-${params.scenario.id}-`)
    );
  }

  execFileSync('git', ['init', '-b', 'main'], {
    cwd: fixtureDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.email', 'eval@sdlc-guard.local'], {
    cwd: fixtureDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'SDLC Eval Harness'], {
    cwd: fixtureDir,
    stdio: 'ignore',
  });

  // Always ignore `.sdlc/runs/` and `.sdlc/tmp/` inside the fixture repo
  const gitignoreContent = params.scenario.fixture.files['.gitignore']
    ? `${params.scenario.fixture.files['.gitignore']}\n.sdlc/runs/\n.sdlc/tmp/\n`
    : '.sdlc/runs/\n.sdlc/tmp/\n';
  writeFileSync(path.join(fixtureDir, '.gitignore'), gitignoreContent, 'utf8');

  for (const [relFile, content] of Object.entries(
    params.scenario.fixture.files
  )) {
    if (relFile === '.gitignore') continue;
    const absTarget = resolveConfinedFilePath(
      fixtureDir,
      relFile,
      `fixture.files["${relFile}"]`
    );
    mkdirSync(path.dirname(absTarget), { recursive: true });
    writeFileSync(absTarget, content, 'utf8');
  }

  execFileSync('git', ['add', '.'], { cwd: fixtureDir, stdio: 'ignore' });
  execFileSync(
    'git',
    ['commit', '-m', params.scenario.fixture.initialCommitMessage],
    {
      cwd: fixtureDir,
      stdio: 'ignore',
    }
  );

  // Apply pre-dirty uncommitted modifications after initial commit
  for (const [relFile, content] of Object.entries(
    params.scenario.fixture.dirtyFiles
  )) {
    const absTarget = resolveConfinedFilePath(
      fixtureDir,
      relFile,
      `fixture.dirtyFiles["${relFile}"]`
    );
    mkdirSync(path.dirname(absTarget), { recursive: true });
    writeFileSync(absTarget, content, 'utf8');
  }

  return {
    fixtureDir,
    ...(workingSubdir !== undefined ? { workingSubdir } : {}),
    cleanup: () => {
      rmSync(fixtureDir, { recursive: true, force: true });
    },
  };
}
