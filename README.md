# SDLC Guard

**Deterministic pull-request risk verification and a sandboxed, human-gated AI engineering staff.**

SDLC Guard gives developers and engineering teams two complementary open-source tools built on shared TypeScript/Zod contracts:

1. **`verify-cli` (`@hro-kit/cli`)** — A fast, zero-LLM static analysis and risk-scoring CLI that inspects git diffs locally or in CI, redacts secrets, enforces configurable risk thresholds, and emits structured verification payloads (`VerificationPayload`) and agent remediation feedback (`.verify-feedback.json`).
2. **`sdlc-staff` (`@hro-kit/staff-orchestrator`)** — A multi-role AI SDLC orchestrator (`Product Manager → Architect → Planner → Executor`) where every agent runs inside an isolated Docker Sandbox (`sbx`) or hardened container, communicates through a persisted message bus, and requires explicit human approval before advancing between stages.

---

## Packages

| Package | Binary | License | Description |
| --- | --- | --- | --- |
| [`@hro-kit/cli`](./packages/cli) | `verify-cli` | Apache-2.0 | Deterministic zero-LLM PR risk-scoring engine, AST/structural analyzers, secret redactor, and `VerificationPayload` CLI |
| [`@hro-kit/staff-orchestrator`](./packages/staff-orchestrator) | `sdlc-staff` | Apache-2.0 | Isolated 4-agent SDLC workflow (`PM → Architect → Planner → Executor`) with human approval gates and audit logging |
| [`@hro-kit/schemas`](./packages/schemas) | — | Apache-2.0 | Shared Zod schemas, JSON Schemas, and TypeScript types (`VerificationPayload`, `VerifyFeedback`, staff specs, audit events) |

---

## Prerequisites

- **Node.js** `>= 20.0.0`
- **pnpm** `>= 12.0.0` (configured with supply-chain hardening in `pnpm-workspace.yaml`: dependency build scripts blocked, 7-day minimum release age, strict exact versions)
- **Git** (for diff analysis and repository metadata)
- **Docker Sandboxes (`sbx`)** or **Docker Desktop** *(only required if running `sdlc-staff`)*

---

## Quick Start

```bash
git clone https://github.com/hro-kit/sdlc-guard.git
cd sdlc-guard
pnpm install
pnpm build
pnpm test
```

---

## 1. PR Risk Verification (`verify-cli`)

`verify-cli` evaluates git diffs deterministically with **zero LLM calls** and **no source code uploaded to external services**.

### Common Commands

Analyze the current branch against `main` and fail if risk is `high` or `critical`:

```bash
node packages/cli/dist/cli.js --base main --head HEAD --pretty --fail-on high
```

Run tests locally, write the verification payload to a file, and generate machine-readable feedback for coding agents:

```bash
node packages/cli/dist/cli.js \
  --base main \
  --test-cmd "pnpm test" \
  --out verification-payload.json \
  --feedback-out .verify-feedback.json \
  --privacy-mode strict \
  --pretty
```

Analyze a unified diff from a file or `stdin`:

```bash
node packages/cli/dist/cli.js --diff-file changes.patch --pretty
git diff main...HEAD | node packages/cli/dist/cli.js --stdin --pretty
```

Print all available flags:

```bash
node packages/cli/dist/cli.js --help
```

### What `verify-cli` Detects

- **Database migrations** — Destructive vs. additive SQL and Prisma schema changes
- **Auth & security** — AST security-weakening patterns, auth/RBAC middleware changes, IAM policy wildcards
- **Public API & contracts** — Breaking TypeScript exported symbol/signature changes, OpenAPI, GraphQL, and Protobuf edits
- **Dependencies** — Package updates and supply-chain risks such as `postinstall` script escalations
- **Infrastructure & CI** — Privileged Dockerfiles, workflow/CI config changes
- **Blast radius & churn** — Multi-module changes, high-churn diffs, and large deletion ratios (with lockfiles ignored by default)
- **Secret protection** — Flags committed `.env`/key files and redacts tokens, JWTs, PEM keys, and database URIs in snippets and test tails (`--privacy-mode default | strict`)

### Policy Configuration (`.verify.config.json`)

`verify-cli` automatically discovers `.verify.config.json`, `verify.config.json`, or `.sdlc/verify.config.json` (or pass `--config <path>`):

```json
{
  "version": "1",
  "privacyMode": "default",
  "failOn": "high",
  "ignorePaths": ["docs/**", "**/*.md"],
  "customRules": [
    {
      "ruleId": "payments-core",
      "glob": "src/payments/**",
      "category": "public-api",
      "severity": "high",
      "summary": "Changes to core payments module require security review."
    }
  ]
}
```

### Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | Verification passed |
| `1` | Policy risk threshold (`--fail-on`) or test gate failed |
| `2` | CLI usage or policy configuration validation error |
| `3` | Runtime, git, or filesystem I/O error |

### GitHub Actions CI Integration (2-Job Split + Approval Override)

[`.github/workflows/ci.yml`](./.github/workflows/ci.yml) splits CI into two independent status checks so broken builds/tests stay strictly blocking while elevated risk flags can be explicitly accepted by a human reviewer:

1. **`Build & Test` (always blocking):** Runs build, typecheck, and tests, uploading `.verify-test.log` as a short-lived artifact (`if: always()`). Broken builds or failing tests can **never** be overridden.
2. **`Risk Verification` (`needs: build-and-test`, `if: always()`):** Runs on `pull_request` (`opened`, `synchronize`, `reopened`, `labeled`, `unlabeled`), `pull_request_review` (`submitted`, `dismissed`), and `push` to `main`, passes `--ci-test-status` from `needs.build-and-test.result`, and evaluates risk policy via `verify-cli` + [`.github/scripts/risk-gate.mjs`](./.github/scripts/risk-gate.mjs):
   - **Never overridable:** `Build & Test` failures, `verify-cli` runtime/config errors, or any secret-exposure / sensitive-file findings (`sec-inline-secret`, `sec-sensitive-file`, `category: "secrets"`).
   - **Approval override (risk-only failures):** When `Build & Test` passes and zero secret findings exist, a repository maintainer (`write`/`maintain`/`admin` permission, or `OWNER`/`MEMBER`/`COLLABORATOR` fallback) can clear the risk gate either by submitting an **APPROVED** review on the current PR head commit SHA or by applying the `risk-accepted` label on a non-fork PR. Pushing a new commit, requesting changes, dismissing approval, or removing the label automatically re-evaluates the gate.

To wire `Risk Verification` into an external repository's workflow, point `needs:` at your existing test job, check out the PR head ref (`refs/pull/<number>/head`) so `pull_request_review` checks out the PR commit rather than the default branch, and pass `--ci-test-status` from `needs.<your-test-job>.result`:

```yaml
jobs:
  test:
    # your existing build & test job (uploads .verify-test.log with if: always())
    ...
  risk-verification:
    name: Risk Verification
    needs: [test]
    if: always() && !cancelled()
    steps:
      - uses: actions/checkout@v7
        with:
          ref: ${{ github.event.pull_request.number && format('refs/pull/{0}/head', github.event.pull_request.number) || github.sha }}
          fetch-depth: 0
      # download test log (best-effort), run verify-cli --ci-test-status passed|failed,
      # then evaluate approval override with .github/scripts/risk-gate.mjs
```

### Programmatic API

Embed the deterministic verification pipeline directly in Node.js / TypeScript tooling or GitHub Actions:

```ts
import { runVerificationPipeline } from '@hro-kit/cli';

const result = await runVerificationPipeline({
  diffSource: { kind: 'git-range', cwd: process.cwd(), base: 'main', head: 'HEAD' },
  privacyMode: 'strict',
  failOn: 'high',
  generateFeedback: true,
});

console.log(result.payload.overallRisk, result.gatePassed);
```

---

## 2. Sandboxed Multi-Agent SDLC Staff (`sdlc-staff`)

`sdlc-staff` orchestrates four specialized agents inside an isolated sandbox with mandatory human approval gates between every stage:

1. **Product Manager** *(read-only)* → Produces `ProductSpec` with numbered acceptance criteria
2. **Architect** *(read-only)* → Produces `ArchitectureSpec` with module boundaries, contracts, and ADRs
3. **Planner** *(read-only)* → Produces an ordered, task-level `ExecutionPlan`
4. **Executor** *(sandbox write + test)* → Implements the plan, runs verification commands, and outputs `ExecutionReport`, `VerificationPayload`, and `.verify-feedback.json`

Read-only roles are enforced both by execution mode and by a workspace mutation guard; every handoff, approval, revision, and bounce is recorded under `<target-repo>/.sdlc/runs/<run-id>/`.

### Target Repository `.sdlc/` Layout

When you run `sdlc-staff`, `.sdlc/` lives inside the **target repository** you are operating on—specified via `--workspace <path/to/target-repo>`, or the current working directory if you run `sdlc-staff` from inside the target repo:

- `<target-repo>/.sdlc/config.yaml` — Local staff configuration (provider, sandbox, auth, and per-role models/timeouts). Should be gitignored in the target repo (or override with `--config <path>`).
- `<target-repo>/.sdlc/runs/<run-id>/` — Persisted checkpoints, stage artifacts, inter-agent message bus, and audit logs. Should be gitignored in the target repo.
- `<target-repo>/.sdlc/agents/*.yaml` & `<target-repo>/.sdlc/workflows/*.yaml` — Optional custom agent manifests and workflow DAGs. Can be committed to share with your team.

> **Note:** `.sdlc/examples/` inside **this** (`sdlc-guard`) repository is only a collection of starter templates to copy into `<target-repo>/.sdlc/config.yaml`.

Add these entries to your target repository's `.gitignore`:

```gitignore
.sdlc/config.yaml
.sdlc/runs/
.sdlc/tmp/
```

### Using with Claude Code CLI

`sdlc-staff` has a first-class native Claude Code CLI driver (`auth.mode: claude-code`) supporting two isolated sandbox modes. Run the `pnpm staff ...` commands below from the `sdlc-guard` checkout targeting `<target-repo>` via `--workspace` (if `sdlc-staff` is installed/linked globally, or invoked directly via `node /path/to/sdlc-guard/packages/staff-orchestrator/dist/cli.js`, you can run it from inside `<target-repo>` without `--workspace`).

#### Option A: Docker Sandboxes (`sbx`, recommended default)

1. Copy the starter template from `sdlc-guard` into your target repository and optionally adjust `projectName` or per-role `model` aliases (`"opus"`, `"sonnet"`, `"haiku"`, `""` for Claude Code's default, or full Anthropic model IDs):
   ```bash
   mkdir -p /path/to/target-repo/.sdlc
   cp .sdlc/examples/claude-code.config.yaml /path/to/target-repo/.sdlc/config.yaml
   ```
2. Verify sandbox and config health:
   ```bash
   pnpm staff doctor --workspace /path/to/target-repo
   ```
3. Authenticate **once** inside the isolated `sbx` `claude` microVM (opens interactive `claude` to complete login; or use `sbx secret set anthropic` for API key billing):
   ```bash
   pnpm staff auth --workspace /path/to/target-repo
   ```
4. Start a gated run:
   ```bash
   pnpm staff start --workspace /path/to/target-repo --goal "Add rate limiting to the API gateway"
   ```

#### Option B: Docker Engine Fallback (`provider: docker`)

1. Build the hardened non-root image from the `sdlc-guard` repo (bundles `@anthropic-ai/claude-code` with no baked-in credentials):
   ```bash
   docker build -t sdlc-staff-agent:local -f docker/Dockerfile.agent .
   ```
2. In `<target-repo>/.sdlc/config.yaml`, change `sandbox.provider` from `sbx` to `docker`.
3. Authenticate **once** (launches interactive `claude` inside the container and persists credentials in the shared `/home/agent` Docker volume), or export `ANTHROPIC_API_KEY` in your shell:
   ```bash
   pnpm staff auth --workspace /path/to/target-repo
   ```
4. Start a gated run:
   ```bash
   pnpm staff start --workspace /path/to/target-repo --goal "Add rate limiting to the API gateway"
   ```

**Security & runtime highlights:**
- **Read-only enforcement:** Read-only stages run with `--permission-mode plan --disallowedTools Edit,Write,NotebookEdit,Bash`, `readOnlyWorkspace: true`, and host-side `workspace-guard` mutation checks.
- **Native workspace instructions:** Claude Code reads the target repo's `CLAUDE.md` / `AGENTS.md` natively, so the orchestrator avoids duplicating them in the prompt.
- **Automatic telemetry:** Token usage and cost (`total_cost_usd`) from Claude Code's JSON envelope are captured automatically per stage.

### Basic Workflow

```bash
# 1. Copy a harness/provider config template from sdlc-guard into <target-repo>/.sdlc/config.yaml (gitignored)
cp .sdlc/examples/claude-code.config.yaml /path/to/target-repo/.sdlc/config.yaml
# Native CLI harnesses: antigravity, claude-code, codex-cli, gemini-cli, opencode, copilot-cli, cursor-cli
# API gateway templates: claude, codex, grok, gemini-api

# 2. Check sandbox health and configured agent models/timeouts
pnpm staff doctor --workspace /path/to/target-repo

# 3. Authenticate once inside the isolated sandbox (shared across all roles)
pnpm staff auth --workspace /path/to/target-repo

# 4. Inspect available models
pnpm staff models --workspace /path/to/target-repo

# 5. Start a gated run
pnpm staff start --workspace /path/to/target-repo --goal "Add rate limiting to the API gateway"

# 6. Resume a paused or interrupted run from its current stage
pnpm staff resume <run-id> --workspace /path/to/target-repo

# 7. Inspect run status, message bus, and audit log
pnpm staff status [run-id] --workspace /path/to/target-repo
```

### Timeout Configuration

Role timeouts are configurable in `.sdlc/config.yaml` (or legacy `.sdlc/staff.config.json`, where `timeoutSeconds: 0` disables the timeout and waits until completion—recommended for long coding runs), via environment variables (`SDLC_STAFF_TIMEOUT_SECONDS`, `SDLC_EXECUTOR_TIMEOUT_SECONDS`), or per command:

```bash
pnpm staff start --goal "..." --executor-timeout unlimited
pnpm staff resume <run-id> --timeout 3600 --executor-timeout 0
```

See [docs/staff-setup.md](./docs/staff-setup.md) for full Docker Sandbox (`sbx`) installation, Docker fallback, and authentication setup (Antigravity, Claude Code, Codex CLI, Gemini CLI, OpenCode, Copilot CLI, Cursor CLI, or enterprise API gateway).

---

## Development

```bash
pnpm build      # Build all workspace packages
pnpm typecheck  # Type-check all workspace packages
pnpm test       # Run test suites across all packages
```

### Repository Layout

```text
packages/
  schemas/             Shared Zod & JSON schemas (@hro-kit/schemas)
  cli/                 Deterministic PR verification engine & verify-cli (@hro-kit/cli)
  staff-orchestrator/  Sandboxed 4-agent SDLC orchestrator & sdlc-staff (@hro-kit/staff-orchestrator)
docker/                Hardened container definition for Docker fallback mode
docs/                  Setup and operational guides
.sdlc/
  examples/            Harness & provider config templates (Antigravity, Claude Code, Codex CLI, Gemini CLI, OpenCode, Copilot CLI, Cursor CLI, plus API gateways)
```

---

## License

Licensed under the [Apache License 2.0](./LICENSE).
