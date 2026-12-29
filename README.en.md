# PocketAgent

[简体中文](README.md) | **English** · [Download Releases (macOS & Android)](https://github.com/mcuking/PocketAgent/releases)

A personal assistant agent built on the **Super-agent pattern**: a persistent
**Router** coordinating multiple isolated **Workers**, equipped with a
**multi-provider ModelHub**, a **three-layer SQLite personal memory & persona
evolution engine**, **life & work tools (schedules, GTD todos, vaults, web, MCP)**,
**proactive morning/evening briefings**, and native **macOS Desktop (`.app`)** &
**Android (`.apk`)** clients.

> Primary documentation is maintained in Simplified Chinese: see **[README.md](README.md)** and the **[engineering context guide](spec/README.md)**. The former `docs/` long-form documents have been merged into `spec/` and removed.

## Engineering Governance & Specifications

PocketAgent uses **Spec-Anchored** engineering governance: code and versioned, in-repository engineering records form a shared blackboard that outlives chats, agent handoffs and model context compaction.

- **[AGENTS.md](AGENTS.md)** keeps non-negotiable rules, engineering redlines, and Git commit/push policy; **[spec/README.md](spec/README.md)** is the sole authority for the record workflow, [task navigation](spec/README.md#task-navigation), risk-based delivery tiers, and stable clause evolution. **[spec/INDEX.md](spec/INDEX.md)** is deterministically generated and must not be edited by hand.
- **[spec/architecture/overview.md](spec/architecture/overview.md)** maps modules, runtime flows, invariants, and known gaps; domain contracts live in **[spec/specs/](spec/specs/)** (with stable clause mappings piloted in **[SPEC-0001#serial-contract](spec/specs/SPEC-0001-intake-routing-and-session-serial-execution.md#serial-contract)** and **[SPEC-0005#guardrail-contract](spec/specs/SPEC-0005-clients-sync-and-tools.md#guardrail-contract)**).
- Verification records are scoped to their exact commit, environment, and commands: see **[VER-0005](spec/issues/verifications/VER-0005-spec-workflow-and-clause-evidence.md)** (workflow, validator across Node 20/22/24, and targeted clause verification), **[VER-0002](spec/issues/verifications/VER-0002-spec-model-migration-and-regression.md)** (migration baseline), and historical records **[VER-0001](spec/issues/verifications/VER-0001-spec-anchored-governance-baseline.md)**, **[VER-0003](spec/issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)**, and **[VER-0004](spec/issues/verifications/VER-0004-batch-probe-historical-evidence.md)**.

```bash
pnpm spec:index                  # validate, then deterministically rebuild spec/INDEX.md
pnpm spec:check                  # read-only validation of records, references, links and index freshness
pnpm spec:test                   # dependency-free Node built-in test suite for the validator
git diff --check                 # whitespace and conflict-marker check
```

Static checks and offline unit suites do not prove semantic truth or replace real cloud, browser, device, or third-party delivery acceptance; see **[VER-0005](spec/issues/verifications/VER-0005-spec-workflow-and-clause-evidence.md)** for the latest scoped verification evidence.

## Architecture Overview

![PocketAgent always-on architecture](spec/architecture/pocketagent-always-on.png)

*Five-primitive view of the current implementation (Event Inbox · Timers · Memory · Permissions · Outbox): runs wake from events/timers, persist before execution, inject memory across runs, pass tool calls through one permission gate, and deliver proactive notices through a durable outbox. Deferred checkpoint resume and Run Memory are implemented: under `serve`, `ask`-level tool calls are suspended as durable tickets with a saved ReAct checkpoint, the run ends and the worker is released, and the approval result returns as an event through the durable inbox to resume the same task/session; cross-run memory lives in `run-memory/` as `instructions.md`, `reported.md`, `progress/<thread>.md` and `index.md`, injected every run and updated automatically. Boundaries (at-least-once rather than exactly-once, no cross-process lock, in-memory JobManager, unverified real environments) are recorded in [ADR-0008](spec/decisions/ADR-0008-durable-run-inbox-and-outbox-at-least-once.md), [ADR-0009](spec/decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md), [ADR-0010](spec/decisions/ADR-0010-run-memory-markdown-file-layer.md) and [spec/architecture/overview.md](spec/architecture/overview.md). Editable vector source: [SVG](spec/architecture/pocketagent-always-on.svg).*

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  Clients: CLI · Native macOS App (⌥Space) · Android App · HTTPS Tunnel  │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Persistent Router (intent / batching / mandate gate) + Worker Pool     │
└─────────┬─────────────────────────┼─────────────────────────────┬───────┘
          ▼                         ▼                             ▼
┌───────────────────┐   ┌───────────────────────┐   ┌─────────────────────┐
│ Multi-LLM Hub     │   │ 3-Layer SQLite Memory │   │ Life & Work Suite   │
│ • OpenAI / Claude │   │ • L1 Core Persona     │   │ • Persistent Cron   │
│ • Responses API   │   │ • L2 Episodic Timeline│   │ • Todos/Goals/Logs  │
│ • Ollama Local    │   │ • L3 People & Prefs   │   │ • Vaults / Web / MCP│
│ • Role Fallbacks  │   │ • Implicit Extraction │   │ • ApprovalBroker    │
└───────────────────┘   └───────────────────────┘   └─────────────────────┘
```

## Quick Start

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm spec:check      # governance links, records, relationships and index freshness
pnpm start            # interactive terminal
pnpm serve            # HTTP + companion web UI on :4318
pnpm app:mac:install  # build & install /Applications/PocketAgent.app (macOS)
pnpm app:android      # build signed Android APK in dist/
```

Configure providers and role slots (`fast` / `smart` / `reasoning` / `vision` / `local`) in `~/.pocketagent/config.json` or set `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` in `.env`.

## Fixed-Domain Named Tunnel and Docker Deployment (P20)

Status: **source implemented with offline and static checks; real Docker builds, Cloudflare connectivity, container restarts and browser E2E have not been verified yet.**

The companion settings page can save a Cloudflare Named Tunnel token and an HTTPS fixed origin for hot reconfiguration of the existing tunnel manager. For a persistent Linux deployment, the repository ships a multi-stage `Dockerfile`, `docker-compose.yml`, and a root entrypoint that loads the state-volume `.env` before starting Node. The default container exposes only host loopback `127.0.0.1:4318`; all persistent state belongs in the dedicated `/data/.pocketagent` volume (mapped to `./pocketagent-data`).

```bash
install -d -m 700 pocketagent-data
# Create pocketagent-data/.env (mode 0600) with a random POCKETAGENT_TOKEN first.
# Then create a Named Tunnel and route the fixed hostname to http://127.0.0.1:4318 in Cloudflare.
docker compose up -d --build
```

- **Two separate credentials:** `CLOUDFLARE_TUNNEL_TOKEN` only connects `cloudflared`; a public deployment still requires its own random `POCKETAGENT_TOKEN`. Tokens are masked in the UI and status, but the tunnel token is visible in local process arguments and the startup log may include a login URL containing the access token. Protect logs, backups and host access. `/health` is unauthenticated and only reports Node HTTP liveness, not tunnel or model readiness.
- **Saving:** leaving the token field blank keeps the stored token; the Clear action removes it and attempts to stop Named mode. Config lives in `config.json` and `.env`. A `saved: true` 502 means the files were written but hot restart failed; restarting the service reloads them. The two files are not a single atomic transaction: a hard kill or failed rollback can leave `config.json.rollback.tmp` or inconsistency, so back up the whole state directory and avoid concurrent writes. Node's env-file loader can truncate values containing `#` or strip enclosing paired quotes; use URL-safe access tokens/model keys, and use the raw Cloudflare token without wrapping quotes because restart readback can otherwise differ.
- **Container limits:** started as root, the entrypoint recursively `chown`s the dedicated state directory to UID/GID 10001 and drops privileges via gosu. Never point it at `/`, system/home or shared directories; `..` and symlinks are not fully canonicalized, and SELinux, read-only or non-root volumes remain unverified. `restart: unless-stopped`, `init: true` and a 30-second grace period depend on a continuously running Docker daemon and do not guarantee uptime on desktop hosts or phones.
- **Build limits:** the image fetches cloudflared `latest` by default without checksum/signature verification; pin `CLOUDFLARED_VERSION` and add verification for production. Registry access and platform-specific build/runtime behavior are unverified.

See **[SPEC-0006: named tunnel, Docker deployment and cloud-node bridge](spec/specs/SPEC-0006-tunnel-docker-and-cloud-node.md)** (Simplified Chinese) for the full procedure, rollback semantics, backup/migration and limitations.
