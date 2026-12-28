# AGENTS.md

Instructions and repository conventions for AI coding agents working in **SDLC Guard** (`sdlc-guard`).

---

## Monorepo structure

This is a `pnpm` TypeScript monorepo (`"type": "module"`, Node.js `>= 20.0.0`, `pnpm@12.28.0`) with a strict one-way package dependency graph:

```text
@hro-kit/schemas  -->  @hro-kit/cli  -->  @hro-kit/staff-orchestrator
```

| Path | Package | Binary | Purpose |
| --- | --- | --- | --- |
| `packages/schemas` | `@hro-kit/schemas` | — | Shared Zod schemas, JSON Schemas (`src/json-schemas.ts`), and TypeScript contracts (`VerificationPayload`, `VerifyFeedback`, staff, factory, telemetry, eval). |
| `packages/cli` | `@hro-kit/cli` | `verify-cli` | Deterministic, zero-LLM PR risk-scoring engine, AST/structural analyzers, secret redactor, and verification CLI/API. |
| `packages/staff-orchestrator` | `@hro-kit/staff-orchestrator` | `sdlc-staff` | Open SDLC Software Factory backbone (`./sdk`, `./drivers`, `./eval`), composable workflow DAG runtime, `sbx`/Docker sandbox providers, workspace mutation guard, and evaluation harness. |
| `docker/` | — | — | Hardened non-root container (`Dockerfile.agent`) for Docker fallback mode. |
| `docs/` | — | — | Setup and architectural documentation (`docs/staff-setup.md`, etc.). |
| `.sdlc/examples/` | — | — | Tracked provider config templates with model placeholders (`antigravity`, `claude`, `codex`, `grok`, `gemini-api`). |
| `.github/` | — | — | CI workflow (`workflows/ci.yml`), PR template, and verification summary renderer. |

**OSS boundary invariant:** Everything under `packages/` is Apache-2.0 OSS. Never introduce dependencies on commercial/private `ee/` modules from `packages/`.

---

## Multi-agent concurrency (same repo, same device)

Multiple AI coding agents frequently work on this repository concurrently on the same machine. Follow these rules strictly to prevent git lock contention, `dist/` build races, `workspace-guard` false positives, and sandbox collisions.

### 1. Default rule: one `git worktree` per concurrent agent

Every concurrent coding session MUST run in its own sibling Git worktree on its own branch, **outside** the primary repository directory:

```bash
# Run from the main repo root
git worktree add ../sdlc-wt-<short-topic> -b <type>/<short-topic> main
cd ../sdlc-wt-<short-topic>
pnpm install --frozen-lockfile
```

- **Worktree location:** Always create worktrees as siblings (e.g., `../sdlc-wt-<short-topic>`), never nested inside the repository root.
- **No branch switching inside a worktree:** Do **not** run `git checkout <branch>` or `git switch <branch>` inside an active worktree; Git forbids checking out the same branch in two worktrees and switching corrupts active sessions.
- **Filesystem confinement:** Read and edit files only inside your assigned worktree directory.
- **Cleanup:** When work is merged or abandoned, remove only your own worktree (`git worktree remove ../sdlc-wt-<short-topic>`). Never prune or delete another agent's worktree.

### 2. Shared checkout rules (e.g., `sdlc-staff` `workSlices` in one tree)

If you are explicitly instructed to work inside a shared working tree alongside other agents (such as parallel or serialized `workSlices`):

- **Strict write scope:** Modify ONLY files matching your assigned `allowedWriteGlobs`. `packages/staff-orchestrator/src/sandbox/workspace-guard.ts` hashes *every* dirty and untracked file outside `.sdlc/` via `git status --porcelain=v1 -z`; any out-of-scope edit or stray untracked file triggers a workspace guard violation for active agents.
- **Forbidden git mutations:** Never run `git checkout`, `git switch`, `git reset`, `git clean`, `git stash`, or `git commit` while scoped in a shared tree (commits that change `HEAD` during a scoped slice also fail `evaluateMutationGuard`).
- **Build/test serialization:** Because tests execute compiled JS under `packages/*/dist/`, do not run `pnpm build` concurrently with another agent running `pnpm test` or `pnpm typecheck` in the same checkout.

### 3. Output artifacts & temp directory isolation

- **Never write to shared default root output paths** (`verification-payload.json`, `.verify-feedback.json`, `.verify-test.log`, `verify-summary.md`) during local concurrent runs—they overwrite other agents' files and pollute `verify-cli --working-tree` and `workspace-guard`.
- Direct local CLI outputs to a unique directory under `.sdlc/tmp/<agent-or-task-id>/` (gitignored and excluded by `workspace-guard` and `verify-cli` working-tree scans) or `os.tmpdir()`.
- In tests, always create isolated temp directories via `fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-...-'))` and clean them up in `finally` / `after` hooks. Never hardcode shared temp paths (especially important on Windows where file locks cause `EPERM`).

### 4. Sandbox (`sbx` / Docker) isolation for `sdlc-staff`

- `sbx` binds `sandbox.sandboxName` (default: `sdlc-staff-workspace`) to the first `workspaceRoot` that created it. Two concurrent live `sdlc-staff` runs from different worktrees with the same `sandboxName` will collide inside the same microVM.
- For concurrent live `sdlc-staff` runs across worktrees, set a unique `sandbox.sandboxName` in that worktree's gitignored `.sdlc/config.yaml`.
- **Never run `pnpm staff destroy-sandbox`** unless explicitly asked by the user—it destroys the shared `sbx` microVM or Docker `${sandboxName}-home` auth volume for all sessions on the machine.
- Prefer `pnpm eval` (`--mode simulated`, default) for fast offline validation (<5s, zero sandbox contention) instead of launching live sandboxes.

---

## Environment and dependency management

- **Package manager:** Use `pnpm` (`pnpm@12.28.0`) exclusively. Do **not** invoke `npm`, `yarn`, or `npx`.
- **Install dependencies** with `pnpm install --frozen-lockfile`.
- **Supply-chain hardening (`pnpm-workspace.yaml`):**
  - `allowBuilds: {}` and `strictDepBuilds: true` — dependency lifecycle scripts (`preinstall`/`install`/`postinstall`) are blocked.
  - `minimumReleaseAge: 10080` — dependencies must be published for at least 7 days before installation/upgrade.
  - `saveExact: true` and `savePrefix: ''` — exact pinned versions only (no `^` or `~`).
  - `blockExoticSubdeps: true` — no git URLs or remote tarballs.
  - Modifying `pnpm-workspace.yaml` triggers a `high` severity risk flag (`sdlc-guard-supply-chain-policy`) in `.verify.config.json`; do not relax these rules without explicit maintainer approval.
- **Avoid concurrent lockfile edits:** Do not add or upgrade dependencies (`pnpm-lock.yaml`) in parallel across multiple agents unless coordinated.
- **Never commit local/secret files:** `.env`, `.env.*`, `.sdlc/config.yaml`, `.sdlc/staff.config.json`, `.sdlc/staff.*.config.json`, `.sdlc/runs/`, and `.sdlc/tmp/` are gitignored and must remain untracked.

---

## Development, testing, and verification commands

Run commands from the workspace (or worktree) root:

```bash
pnpm build          # Build all packages in dependency order (schemas -> cli -> staff-orchestrator)
pnpm typecheck      # Build schemas & cli, then type-check all packages
pnpm test           # Run node:test suites across all packages
pnpm eval           # Run offline simulated workflow evaluation suite (<5s)
```

### Critical build-before-test rule

Every package runs Node's built-in test runner against **compiled JavaScript in `dist/`** (`node --test dist/.../*.test.js`), not directly against `src/*.ts`.

- Always run `pnpm build` (or build the modified package and its upstream dependencies) **before** running `pnpm test` or targeted tests.
- Running targeted package builds/tests:

```bash
# Example: iterate on @hro-kit/cli (after @hro-kit/schemas is already built)
pnpm --filter @hro-kit/cli build
pnpm --filter @hro-kit/cli test

# Run a single compiled test file
node --test packages/cli/dist/__tests__/risk-engine.test.js

# Run a single eval scenario offline
pnpm eval --scenario <scenario-id> --verbose
```

### Local PR risk verification (`verify-cli`)

Before finishing a task, run `verify-cli` against `main` (writing any file outputs to a unique `.sdlc/tmp/` path or stdout):

```bash
# Inspect current branch vs main (stdout only — safe for concurrent agents)
pnpm verify --base main --head HEAD --pretty --fail-on critical

# Inspect uncommitted working-tree edits (inside an isolated worktree)
pnpm verify --working-tree --pretty
```

`verify-cli` automatically loads `.verify.config.json`. Exit codes: `0` = passed, `1` = risk threshold or test gate failed, `2` = CLI/config error, `3` = runtime/git/I/O error.

---

## Coding conventions and architectural invariants

- **TypeScript & ESM:**
  - All packages are pure ESM (`"type": "module"`) with `module: "NodeNext"` and `moduleResolution: "NodeNext"` (`tsconfig.base.json`).
  - Use explicit `.js` extensions on all relative TypeScript imports (e.g., `import { foo } from './foo.js';`).
  - Respect `strict: true`, `noUncheckedIndexedAccess: true`, and `noImplicitOverride: true`. Do not weaken compiler checks or suppress errors with `any` unless unavoidable and justified.
- **Cross-platform paths (Windows dev / Linux CI):**
  - Development runs on Windows (PowerShell 5.1) while CI runs on `ubuntu-latest`.
  - Normalize repository paths and globs to POSIX forward slashes (`/`) using `normalizeRepoPath` from `@hro-kit/cli` wherever paths cross git, schema, or glob boundaries.
- **Zero-LLM & zero-upload invariant (`@hro-kit/cli`):**
  - `@hro-kit/cli` must remain 100% deterministic with zero LLM calls and zero outbound network/source uploads.
- **Orchestrator-held trust boundary (`@hro-kit/staff-orchestrator`):**
  - Agents never hold approval or merge authority.
  - All untrusted agent commands and `Verifier` test commands must execute strictly inside `SandboxProvider.exec(...)`, never directly on the host.
  - Keep read-only and path-scoped `workspace-guard` checks enforced outside the agent process.
- **Secret protection:**
  - Never log raw credentials, tokens, or `.env` values. Preserve redaction guarantees in `packages/cli/src/security/redactor.ts` (`default` and `strict` privacy modes).
- **Schema-first contracts (`@hro-kit/schemas`):**
  - Define shared data shapes with Zod in `packages/schemas/src/` and keep `packages/schemas/src/json-schemas.ts` synchronized whenever structured agent or verification contracts change.

---

## Downstream compatibility checks

Because packages are tightly layered and `.verify.config.json` flags contract edits, always verify downstream consumers after upstream edits:

1. **Changes in `packages/schemas/src/**`** *(flagged `high` by `sdlc-guard-shared-schemas` in `.verify.config.json`)*:
   - Update `packages/schemas/src/json-schemas.ts` and `packages/schemas/src/schemas.test.ts` if schemas change.
   - Preserve backwards compatibility with v1 `.sdlc/staff.config.json` (`packages/staff-orchestrator/src/config/v1-adapter.ts`) and historical v1 `RunState` (`AnyRunStateSchema`) unless making an explicit breaking change.
   - Run the full downstream suite: `pnpm build && pnpm typecheck && pnpm test && pnpm eval`.
2. **Changes in `packages/cli/src/**`**:
   - Keep exported APIs consumed by `@hro-kit/staff-orchestrator` backwards-compatible (`runVerificationPipeline`, `buildVerifyFeedback`, `matchGlob`, `matchAnyGlob`, `normalizeRepoPath`, `IntentAnalyzer`).
   - Rebuild and test both `@hro-kit/cli` and `@hro-kit/staff-orchestrator` (`pnpm build && pnpm typecheck && pnpm test && pnpm eval`).

---

## Branch naming, commits, and PR guidelines

### Branch naming (Conventional Branch — uniform for humans and agents)

Never commit directly to `main`. Use lowercase ASCII letters, digits, and hyphens only (`a-z`, `0-9`, `-`; dots `.` allowed only in `release/` versions):

```text
<type>/<short-kebab-description>
<type>/<issue-number>-<short-kebab-description>   # optional when tied to an issue
```

Allowed `<type>` prefixes: `feat`, `fix`, `refactor`, `test`, `docs`, `chore`, `ci`, `release`.

Examples:
- `feat/worktree-sandbox-isolation`
- `fix/verify-cli-gate-false-positives`
- `chore/provider-config-examples`
- `docs/42-add-agents-guide`
- `release/v0.2.0`

### Commit and PR titles (Conventional Commits)

Use Conventional Commits for both commit subjects and PR titles:

```text
<type>(<scope>): <concise lowercase imperative summary>
<type>: <concise lowercase imperative summary>   # omit scope for repo-wide changes
```

- **Types:** `feat`, `fix`, `refactor`, `test`, `docs`, `chore`, `ci`, `perf`, `build`
- **Scopes:** `schemas`, `cli`, `staff`, `ci`, `docs`, `repo`
- **Examples:**
  - `feat(staff): load target repository AGENTS.md in prompt builder`
  - `fix(cli): prevent double-counted risk scoring on fixture diffs`
  - `docs: add AGENTS.md with multi-agent concurrency rules`
  - `chore(schemas): pin zod schema snapshot tests`

### Task finalization, automatic PR creation, and PR scoping

- **Always open a PR automatically when finalizing a task:** Once a task's changes are verified (`build`, `typecheck`, `test`, `verify-cli`), automatically commit on the task's dedicated branch (branched off latest `origin/main` in an isolated worktree), push to `origin`, open a PR targeting `main` (`gh pr create`), remove the temporary worktree, and return the PR URL—do not wait for the user to ask. Skip PR creation only when explicitly operating in read-only/planning mode or when the user asks to hold off.
- **One cohesive change per PR:** Keep PRs small, focused, and independently reviewable. Do **not** bundle unrelated follow-up features, refactors, or opportunistic cleanups into the same PR—ship the current task in its own PR and track follow-ups for separate branches/PRs. Push additional commits to an existing open PR only for direct review feedback or refinements belonging strictly to that PR's scope.

### Commit signing & PR checklist

- **Signed commits:** `.github/PULL_REQUEST_TEMPLATE.md` expects SSH/GPG signed commits. If running inside a sandbox without access to the user's signing key, either leave changes uncommitted or explicitly inform the user that commits need local re-signing before merge.
- Never use `git commit --no-verify` or `git push --force` to `main`.
- **PR description:** Explain *what* changed and *why*, note any elevated `verify-cli` risk flags (`high`/`critical`) and why they are safe, and complete the verification checklist matching `.github/workflows/ci.yml`:
  - `pnpm build`
  - `pnpm typecheck`
  - `pnpm test`
  - `pnpm eval` (when touching `@hro-kit/schemas` or `@hro-kit/staff-orchestrator`)
  - `pnpm verify --base main --head HEAD --pretty`
