# PocketAgent

[简体中文](README.md) | **English** · [Download Releases (macOS & Android)](https://github.com/mcuking/PocketAgent/releases)

A personal assistant agent built on the **Super-agent pattern**: a persistent
**Router** coordinating multiple isolated **Workers**, equipped with a
**multi-provider ModelHub**, a **three-layer SQLite personal memory & persona
evolution engine**, **life & work tools (schedules, GTD todos, vaults, web, MCP)**,
**proactive morning/evening briefings**, and native **macOS Desktop (`.app`)** &
**Android (`.apk`)** clients.

> Primary documentation is maintained in Simplified Chinese: see **[README.md](README.md)**, **[docs/ROADMAP.md](docs/ROADMAP.md)**, and **[docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md)**.

## Engineering Governance & Specifications

PocketAgent uses **Spec-Anchored** engineering governance: code and versioned, in-repository engineering records form a shared blackboard that outlives chats, agent handoffs and model context compaction.

- **[AGENTS.md](AGENTS.md)** is the project constitution: safety and privacy, constraints enforced in code, consistency and responsiveness, minimal dependencies, honest evidence, and explicit records.
- **[spec/README.md](spec/README.md)** explains the single source of truth and workflow for IDEA / ADR / BUG / TEST records. Git-managed Markdown is authoritative; **[spec/INDEX.md](spec/INDEX.md)** is only a deterministic derived view and must not be edited by hand.
- **[spec/architecture/BLUEPRINT.md](spec/architecture/BLUEPRINT.md)** maps the current architecture, responsibility boundaries, invariants, verification matrix and recovery limits.
- **[ADR-0001](spec/issues/adr/ADR-0001-adopt-spec-anchored-governance.md)** records the accepted governance decision; **[TEST-0001](spec/issues/test/TEST-0001-verify-spec-anchored-governance.md)** records the verification plan and actual evidence. Static checks validate structure, status, relationships, local links and index freshness; they do not prove semantic correctness or replace real runtime and manual review.

```bash
pnpm spec:index                  # validate, then deterministically rebuild spec/INDEX.md
pnpm spec:check                  # read-only validation of records, links and index freshness
git diff --check                 # whitespace and conflict-marker check
```

**Observed for this governance delivery on 2026-12-27** (macOS arm64, Node.js v22.19.0, pnpm 12.26.0, base commit `9fb1289`): `pnpm typecheck` exited 0 in 2.10s wall time; `pnpm test` exited 0 with **38 test files passed, 404 tests passed and 2 skipped (406 total)**, Vitest duration 13.35s (13.73s wall time). The new governance suite `test/spec-governance.test.ts` passed all 55 tests. See **[TEST-0001](spec/issues/test/TEST-0001-verify-spec-anchored-governance.md)** for exact commands, timings, retries and out-of-scope boundaries. Earlier counts in historical documents are historical; the runtime was not changed by this governance delivery, and these offline checks are not product or real-device acceptance.

## Architecture Overview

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

See **[docs/P20-DEPLOYMENT.md](docs/P20-DEPLOYMENT.md)** (Simplified Chinese) for the full procedure, rollback semantics, backup/migration and limitations.
