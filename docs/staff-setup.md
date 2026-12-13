# SDLC Agent Staff Setup & Docker Sandbox (`sbx`) Guide

This workspace is part of **SDLC Guard**, which includes a multi-role AI engineering staff:

1. **Product Manager** (`product-manager`) — High-reasoning model, read-only workspace, outputs `ProductSpec`
2. **Architect** (`architect`) — Highest-reasoning model (`xhigh`), read-only workspace, outputs `ArchitectureSpec`
3. **Planner** (`planner`) — High-reasoning model, read-only workspace, outputs `ExecutionPlan`
4. **Executor** (`executor`) — Fast coding model (`gemini-4-carbon-medium` or coding model of choice), isolated workspace write/test access, outputs `ExecutionReport` + `VerificationPayload` + `.verify-feedback.json`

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
3. Set `"provider": "docker"` in `.sdlc/staff.config.json`.

---

## 2. Authenticate ONCE for All 4 Agents & All Models

You never need to configure API keys per agent or repeat OAuth per agent.

### Mode A: Single Google OAuth via Antigravity / Gemini Pro (Default)
All 4 agents run inside the same isolated `sbx` Antigravity microVM (`sdlc-staff-workspace`) using `docker.io/sbx/antigravity-kit:latest`, sharing ONE persisted OAuth login while selecting different models and reasoning effort per role:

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
Update `roles.<role>.model` in `.sdlc/staff.config.json` if you want to pin specific model names returned by `pnpm staff models` (leave `""` to use Antigravity's default model for a role, or set a lighter/faster coding model for `executor` vs a stronger reasoning model for `architect`).

### Mode B: Enterprise Single API Key / Unified LLM Gateway (`api-gateway`)
For teams/companies using API keys or a single corporate OAuth/OIDC LLM Gateway (LiteLLM, OpenRouter, Vertex/Bedrock gateway):
1. In `.sdlc/staff.config.json`, change:
   ```json
   "auth": {
     "mode": "api-gateway",
     "apiProvider": "gemini",
     "apiBaseUrl": "",
     "apiKeyEnvVar": "GEMINI_API_KEY",
     "sbxSecretName": "google"
   }
   ```
   Supported `apiProvider` values: `"gemini"`, `"anthropic"`, `"openai"`, `"openai-compatible"` (for a single corporate OAuth/OIDC gateway endpoint via `apiBaseUrl`).
2. Store **one** credential on the host proxy (never baked into the VM):
   ```powershell
   sbx secret set google
   ```
   All 4 agents inherit that single proxy-injected credential automatically while using their own configured `model`.

---

## 3. Run Your First Gated 4-Agent Build

Start a gated run for any feature or milestone (optionally pass one or more `--context <file>` docs):

```powershell
pnpm staff start --goal "Add rate limiting to the API gateway" --context "README.md"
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
