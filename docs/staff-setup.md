# SDLC Agent Staff Setup & Docker Sandbox (`sbx`) Guide

This workspace is part of **SDLC Guard**, which includes a multi-role AI engineering staff:

1. **Product Manager** (`product-manager`) — High-reasoning model, read-only workspace, outputs `ProductSpec`
2. **Architect** (`architect`) — Highest-reasoning model (`xhigh`), read-only workspace, outputs `ArchitectureSpec`
3. **Planner** (`planner`) — High-reasoning model, read-only workspace, outputs `ExecutionPlan`
4. **Executor** (`executor`) — Fast coding model of choice, isolated workspace write/test access, outputs `ExecutionReport` + `VerificationPayload` + `.verify-feedback.json`

Every agent runs **exclusively inside an isolated Docker Sandbox (`sbx`) microVM**, communicates via the persisted inter-agent message bus (`.sdlc/runs/<run-id>/messages.jsonl`), and **asks for your explicit permission before advancing to the next agent**.

---

## 1. Install Docker Sandboxes (`sbx`) on Windows

`sbx` runs lightweight microVMs directly (with its own isolated Linux kernel, private Docker engine, live workspace mount, and host-side credential/network proxy). You do **not** need to run agents directly on your Windows host.

### Option A: Using `sbx` (Recommended — Default)
1. Install `sbx` via WinGet (in PowerShell):
   ```powershell
   winget install Docker.sbx
   ```
   *(If `winget` is unavailable, download the Windows installer from Docker's official Docker Sandboxes docs.)*
2. Open a **new** terminal window and verify:
   ```powershell
   sbx --version
   ```
3. Sign in to Docker if prompted by your `sbx` version:
   ```powershell
   sbx login
   ```
4. Verify the orchestrator sees `sbx`:
   ```powershell
   pnpm staff doctor
   ```

### Option B: Standard Docker Desktop Fallback (`provider: "docker"`)
If you ever want to run on a CI box or machine with standard Docker Engine instead of `sbx`:
1. Install Docker Desktop on Windows:
   ```powershell
   winget install Docker.DockerDesktop
   ```
2. Build the hardened non-root container image:
   ```powershell
   docker build -t sdlc-staff-agent:local -f docker/Dockerfile.agent .
   ```
3. Set `provider: docker` in `.sdlc/config.yaml` (or legacy `.sdlc/staff.config.json`).

---

## 2. Create Your Local Config from a Provider Example

Personal staff configs (`.sdlc/config.yaml`, `.sdlc/staff.config.json`) are **gitignored** so model choices and provider preferences stay local to each developer. Starter templates with model placeholders live in `.sdlc/examples/`:

| Template | Provider / Auth Mode | Secret / Env Var |
| --- | --- | --- |
| `.sdlc/examples/antigravity.config.yaml` | Native Google Antigravity CLI (`antigravity-oauth`) | One-time `pnpm staff auth` OAuth login |
| `.sdlc/examples/claude-code.config.yaml` | Native Claude Code CLI (`claude-code`, `sbx` Claude microVM or Docker fallback) | One-time `pnpm staff auth` login, `sbx secret set anthropic`, or `ANTHROPIC_API_KEY` |
| `.sdlc/examples/codex-cli.config.yaml` | Native OpenAI Codex CLI (`codex-cli`, `sbx` Codex microVM) | One-time `pnpm staff auth` login, `sbx secret set openai`, or `OPENAI_API_KEY` |
| `.sdlc/examples/gemini-cli.config.yaml` | Native Google Gemini CLI (`gemini-cli`, `sbx` Gemini microVM) | One-time `pnpm staff auth` login, `sbx secret set google`, or `GEMINI_API_KEY` |
| `.sdlc/examples/opencode.config.yaml` | Native OpenCode (`opencode`, `sbx` OpenCode microVM — 75+ providers) | One-time `pnpm staff auth` or provider keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`, etc.) |
| `.sdlc/examples/copilot-cli.config.yaml` | Native GitHub Copilot CLI (`copilot-cli`, `sbx` Copilot microVM) | One-time `pnpm staff auth` login or `GH_TOKEN` / `GITHUB_TOKEN` |
| `.sdlc/examples/cursor-cli.config.yaml` | Native Cursor CLI (`cursor-cli`, `sbx` Cursor microVM) | One-time `pnpm staff auth` login or `CURSOR_API_KEY` |
| `.sdlc/examples/claude.config.yaml` | Anthropic / Claude (`api-gateway`, `anthropic`) | `sbx secret set anthropic` / `ANTHROPIC_API_KEY` |
| `.sdlc/examples/codex.config.yaml` | OpenAI / Codex (`api-gateway`, `openai`) | `sbx secret set openai` / `OPENAI_API_KEY` |
| `.sdlc/examples/grok.config.yaml` | xAI / Grok (`api-gateway`, `openai-compatible` → `https://api.x.ai/v1`) | `sbx secret set xai` / `XAI_API_KEY` |
| `.sdlc/examples/gemini-api.config.yaml` | Google Gemini (`api-gateway`, `gemini`) | `sbx secret set google` / `GEMINI_API_KEY` |

Copy the template that matches your provider to `.sdlc/config.yaml` and adjust model aliases or `<..._MODEL>` placeholders as needed:

```powershell
Copy-Item .sdlc/examples/codex-cli.config.yaml .sdlc/config.yaml
```

*(Note: Antigravity, Claude Code, Codex CLI, Gemini CLI, OpenCode, Copilot CLI, and Cursor CLI run via first-class native CLI drivers inside the sandbox; direct REST APIs and xAI/Grok or corporate gateways run through the sandboxed `api-gateway` worker.)*

---

## 3. Authenticate ONCE for All Agents & All Models

You never need to configure API keys per agent or repeat OAuth per agent.

### Mode A: Single Google OAuth via Antigravity / Gemini Pro
All agents run inside the same isolated `sbx` Antigravity microVM (`sdlc-staff-workspace`) using `docker.io/sbx/antigravity-kit:latest`, sharing ONE persisted OAuth login while selecting different models and reasoning effort per role:

```powershell
pnpm staff auth
```

During the one-time login:
1. If `sbx` asks to configure an optional `google` API key, choose **Skip** (so Antigravity uses your Gemini Pro OAuth subscription instead of API billing).
2. Open the printed Google OAuth URL in your browser, sign in, and paste the callback URL back into the sandbox terminal.
3. Exit the interactive `agy` session (`/exit`).

Check which exact model IDs are available in your subscription:
```powershell
pnpm staff models
```
Update `agents.<role>.model` in `.sdlc/config.yaml` if you want to pin specific model names returned by `pnpm staff models` (leave `""` to use Antigravity's default model for a role, or set a lighter/faster coding model for `executor` vs a stronger reasoning model for `architect`).

### Mode B: Native Claude Code CLI (`claude-code` in `sbx` or Docker Fallback)
Run the native `claude` CLI directly inside an isolated sandbox with structured JSON Schema enforcement, read-only tool blocking for planning/review roles, and automatic cost/token telemetry:

1. Copy `.sdlc/examples/claude-code.config.yaml` to `.sdlc/config.yaml` (`auth.mode: claude-code`, `sandbox.sbxAgent: claude`, `sandbox.sbxKit: ""`).
2. **With `sbx` (recommended):**
   ```powershell
   pnpm staff auth
   ```
   This creates/launches an isolated `sbx` built-in `claude` microVM (`sbx run --name <sandbox> claude <workspace>`) so you sign in once via Claude OAuth (or configure API billing with `sbx secret set anthropic`).
3. **With Docker fallback (`provider: "docker"`):**
   Build the hardened non-root image (which installs `@anthropic-ai/claude-code` with zero baked-in secrets):
   ```powershell
   docker build -t sdlc-staff-agent:local -f docker/Dockerfile.agent .
   ```
   Set `sandbox.provider: docker` in `.sdlc/config.yaml`, then run `pnpm staff auth` once to sign in inside the container (credentials persist in the shared `${sandboxName}-home` Docker volume mounted at `/home/agent`), or export `ANTHROPIC_API_KEY` in your shell.
4. Configure per-role models in `.sdlc/config.yaml` using Claude Code aliases (`opus`, `sonnet`, `haiku`), `""` for default, or full Anthropic model IDs (`pnpm staff models` prints available options).

### Mode C: Other Native CLI Harnesses (`codex-cli`, `gemini-cli`, `opencode`, `copilot-cli`, `cursor-cli`)
Run OpenAI Codex (`codex exec`), Google Gemini CLI (`gemini -p`), OpenCode (`opencode run`), GitHub Copilot CLI (`copilot -p`), or Cursor CLI (`cursor-agent -p`) directly inside their built-in `sbx` microVM (`sbxAgent` is inferred automatically from `auth.mode`):

1. Copy the matching starter config from `.sdlc/examples/` (for example, `codex-cli.config.yaml` or `opencode.config.yaml`) to `.sdlc/config.yaml`.
2. Authenticate **once** inside the isolated sandbox:
   ```powershell
   pnpm staff auth
   ```
   *(Or configure a host proxy secret via `sbx secret set <provider>` / environment variable.)*
3. Inspect model guidance via `pnpm staff models` and optionally pin per-role models in `.sdlc/config.yaml`.

### Mode D: Single API Key / Unified LLM Gateway (`api-gateway`)
For Anthropic/Claude, OpenAI/Codex, xAI/Grok, Gemini API, or a single corporate OAuth/OIDC LLM Gateway (LiteLLM, OpenRouter, Vertex/Bedrock gateway):
1. Start from one of the `api-gateway` templates in `.sdlc/examples/` and copy it to `.sdlc/config.yaml`, replacing the `<..._MODEL>` placeholders with current model IDs.
   Supported `apiProvider` values: `"gemini"`, `"anthropic"`, `"openai"`, `"openai-compatible"` (for xAI Grok or a corporate gateway endpoint via `apiBaseUrl`).
2. Store **one** credential on the host proxy (never baked into the VM):
   ```powershell
   sbx secret set <sbxSecretName>
   ```
   *(e.g., `anthropic`, `openai`, `xai`, or `google`)*
   All agents inherit that single proxy-injected credential automatically while using their own configured `model`.

---

## 4. Run Your First Gated Build

Start a gated run for any feature or milestone (optionally pass one or more `--context <file>` docs):

```powershell
pnpm staff start --goal "Add rate limiting to the API gateway" --context "README.md"
```

### Selecting Built-In Workflows & Slicing Nodes

Use `--workflow <id>` to select a built-in workflow preset (inspect all DAGs with `pnpm staff workflows`):

| Workflow ID | Graph | Use Case |
| --- | --- | --- |
| `pm-arch-exec` *(default)* | `product-manager -> architect -> executor <-> verify` | End-to-end feature delivery from requirements through deterministic verification |
| `arch-exec` | `architect -> executor <-> verify` | Skip Product Manager and enter directly at Architect with `workSlices` fan-out and verification loop |
| `arch-only` | `architect` | Read-only architectural design check producing an `ArchitectureSpec` with zero workspace mutations |
| `quick-fix` | `executor <-> verify` | Low-latency coding fix paired with deterministic `verify-cli` remediation |
| `feature-factory` | `pm -> architect -> executor <-> verify -> security-review & qa-review -> release-signoff` | Full DAG with parallel Security/QA reviewers and human release sign-off |
| `legacy-4-stage` | `product-manager -> architect -> planner -> executor` | Classic supervised 4-stage pipeline with approval gates after every stage |

You can also slice any built-in or custom workflow on the fly using `--start-from <node-id>` or `--only <node-id>` (mutually exclusive):

```powershell
# Run only a read-only architectural review
pnpm staff start --workflow arch-only --goal "Review sandbox isolation boundaries" --context "AGENTS.md"

# Start directly at Architect and implement + verify
pnpm staff start --workflow arch-exec --goal "Add rate limiting to the API gateway"

# Slice an existing workflow from a specific node onward (skips upstream nodes)
pnpm staff start --workflow pm-arch-exec --start-from architect --goal "Refactor parser module"

# Run a single node standalone (or inspect the sliced DAG first)
pnpm staff workflows pm-arch-exec --only architect
pnpm staff start --workflow pm-arch-exec --only architect --goal "Audit API contracts"
```

At every gate you will be asked for permission before the next agent launches:
- **`[A]` Approve** — Grants permission and hands off to the next agent (logged in `audit-log.jsonl`).
- **`[R]` Revise** — Sends structured feedback on the message bus and re-runs the current agent inside the sandbox.
- **`[B]` Bounce** — Sends a question/revision back to an earlier agent (e.g., from Planner back to Architect).
- **`[I]` Inspect** — Prints the full rendered Markdown artifact.
- **`[P]` Pause** — Saves state so you can resume later with `pnpm staff resume <run-id>`.
- **`[X]` Abort** — Halts cleanly and records the reason in `audit-log.jsonl`.

Inspect any run's stages, inter-agent message bus, and governance audit log:
```powershell
pnpm staff status
pnpm staff status <run-id>
```
