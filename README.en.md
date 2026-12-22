# PocketAgent

[简体中文](README.md) | **English** · [Download Releases (macOS & Android)](https://github.com/mcuking/PocketAgent/releases)

A personal assistant agent built on the **Super-agent pattern**: a persistent
**Router** coordinating multiple isolated **Workers**, equipped with a
**multi-provider ModelHub**, a **three-layer SQLite personal memory & persona
evolution engine**, **life & work tools (schedules, GTD todos, vaults, web, MCP)**,
**proactive morning/evening briefings**, and native **macOS Desktop (`.app`)** &
**Android (`.apk`)** clients.

> Primary documentation is maintained in Simplified Chinese: see **[README.md](README.md)**, **[docs/ROADMAP.md](docs/ROADMAP.md)**, and **[docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md)**.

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
pnpm start            # interactive terminal
pnpm serve            # HTTP + companion web UI on :4318
pnpm app:mac:install  # build & install /Applications/PocketAgent.app (macOS)
pnpm app:android      # build signed Android APK in dist/
```

Configure providers and role slots (`fast` / `smart` / `reasoning` / `vision` / `local`) in `~/.pocketagent/config.json` or set `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` in `.env`.
