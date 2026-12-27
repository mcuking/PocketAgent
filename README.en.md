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

- **[AGENTS.md](AGENTS.md)** is the project constitution: safety and privacy, constraints enforced in code, consistency and responsiveness, minimal dependencies, honest evidence, and explicit records.
- **[spec/README.md](spec/README.md)** explains the single source of truth and workflow for SPEC / ADR / IDEA / INC / VER records. Git-managed Markdown is authoritative; **[spec/INDEX.md](spec/INDEX.md)** is only a deterministic derived view and must not be edited by hand.
- **[spec/architecture/overview.md](spec/architecture/overview.md)** maps the current architecture, responsibility boundaries, invariants, known gaps, verification matrix and recovery limits.
- **[ADR-0002](spec/decisions/ADR-0002-align-spec-governance-with-interactive-studio.md)** records the accepted migration to the five-type model and supersedes **[ADR-0001](spec/decisions/ADR-0001-adopt-spec-anchored-governance.md)** (historical); **[VER-0002](spec/issues/verifications/VER-0002-spec-model-migration-and-regression.md)** records the actual verification for this migration, while **[VER-0001](spec/issues/verifications/VER-0001-spec-anchored-governance-baseline.md)** preserves the earlier governance run as history. Static checks validate structure, status, references, local links and index freshness; they do not prove semantic correctness or replace real runtime and manual review.

```bash
pnpm spec:index                  # validate, then deterministically rebuild spec/INDEX.md
pnpm spec:check                  # read-only validation of records, references, links and index freshness
pnpm exec vitest run test/spec-governance.test.ts  # validator self-regression on temp-dir fixtures
git diff --check                 # whitespace and conflict-marker check
```

**Observed for this spec-model migration on 2026-12-27** (macOS 27.3.1 arm64, Node.js v22.19.0, pnpm 12.26.0, base commit `b7d102c`): `pnpm spec:index` and `pnpm spec:check` exited 0 with **22 records (SPEC 6, ADR 7, IDEA 4, INC 1, VER 4)** across 32 Markdown files; the rewritten governance suite `test/spec-governance.test.ts` passed **42/42**; `pnpm typecheck` exited 0 (1.93s wall time); `pnpm test` exited 0 with **38 test files passed, 391 tests passed and 2 skipped (393 total)**, Vitest duration 7.21s (7.52s wall time); `node scripts/batch-probe.mjs --out <temp-file>` exited 0 without writing `docs/`. See **[VER-0002](spec/issues/verifications/VER-0002-spec-model-migration-and-regression.md)** for exact commands, timings, the one initial index failure and fix, and out-of-scope boundaries. The earlier governance delivery (38 files, 404 passed, 2 skipped, 55 legacy governance tests) and historical acceptance counts are historical evidence in **[VER-0001](spec/issues/verifications/VER-0001-spec-anchored-governance-baseline.md)**, **[VER-0003](spec/issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)** and **[VER-0004](spec/issues/verifications/VER-0004-batch-probe-historical-evidence.md)**, not this run. The runtime was not changed by this migration, and these offline checks are not product or real-device acceptance.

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

See **[SPEC-0006: named tunnel, Docker deployment and cloud-node bridge](spec/specs/SPEC-0006-tunnel-docker-and-cloud-node.md)** (Simplified Chinese) for the full procedure, rollback semantics, backup/migration and limitations.
