# PocketAgent

A personal assistant agent built on the **Super-agent pattern**: a persistent
Router that coordinates multiple isolated Workers, with event-driven dispatch,
an async ReAct loop, and separation of long-term vs. working memory.

## Architecture

```
            ┌─────────────────────────────────────────────┐
            │                 Router (常驻)                │
            │  unified intake · global coordination        │
            │  dispatches tasks · caps active threads      │
            └───────────────┬─────────────────────────────┘
                            │ event bus (two-tier filter)
        ┌───────────────────┼───────────────────┐
        ▼                   ▼                   ▼
   ┌─────────┐        ┌─────────┐        ┌─────────┐
   │ Worker 1│        │ Worker 2│        │ Worker N│   (isolated, concurrent)
   └─────────┘        └─────────┘        └─────────┘
        │  async tools (start/stop)
        ▼
   long-term memory  ·  working memory  ·  Watchdog (supervision)
```

### Layer-by-layer (matching the Super-agent breakdown)

1. **Front-end interaction & control** — everything funnels into `Router.ingest()`.
2. **Event dispatch** — `EventBus` applies a two-tier filter (program fast-path
   + semantic slow-path) before routing to the owning thread.
3. **Router & Workers** — `Router` turns intent into `Task`s and hands them to
   free `ReActWorker`s; multiple workers run concurrently and independently.
4. **Long/short-term memory** — `LongTermMemory` (stable facts) + `WorkingMemory`
   (per-thread transient state, cleared on convergence).
5. **Proactive trigger & runtime** — `Watchdog` supervises task progress and
   flags stuck tasks, ready for auto-recovery.

## Quick start

```bash
npm install
npm run typecheck
npm test
npm run build && node dist/demo.js
```

The demo uses a mock LLM so it runs without an API key. To wire the real
DeepSeek backend, construct `DeepSeekLLM` with your key and pass it to `Router`.

## Design notes

- **Unity** — one persistent Router, no per-session binding.
- **Continuity** — context survives across sessions via long-term memory.
- **Mobility** — async tools (`start()`/`stop()`) decouple foreground response
  from background execution.
- **Coordination** — multiple tasks advance in parallel without interference.
- **Proactivity** — Watchdog supervises progress; timers/callbacks can trigger
  new events.
