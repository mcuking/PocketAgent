# PocketAgent

**English** | [简体中文](README.zh-CN.md)

A personal assistant agent built on the **Super-agent pattern**: a persistent
**Router** coordinating multiple isolated **Workers**, with event-driven
dispatch, an async ReAct loop, and long-term vs. working memory kept separate.

The point of a Super-agent is to break the agent out of a single manual session:
it should stay continuous across sessions, advance several tasks at once without
stepping on itself, and pick up where it left off.

## Architecture

```
            ┌─────────────────────────────────────────────┐
            │                 Router (persistent)          │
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

### Layer by layer

1. **Front-end interaction** — every surface (terminal, HTTP, webhook) funnels
   into one persistent `Router`; nothing is bound to a single session.
2. **Intake gate** — before anything costs a model call, `src/intake.ts`
   decides how much authority an event carries: who sent it, whether it mentions
   the agent, whether it is a bot, whether that thread already has work open.
   Pure rules, zero cost, three outcomes (`explicit` / `inferred` / `none`), plus
   a `Mandate` snapshot recording who authorized the work and under which rule.
   Candidates can be `off` / `observe` / `auto` — observe records "would accept"
   without acting, which is the only way that mode is worth having. A policy
   fingerprint (`policyVersion`) plus `revalidate()` mean a finished task can be
   resumed by one human sentence on its thread, but never by a bot, never after
   the person stopped it, and never on a mandate that no longer holds today.
3. **Event dispatch** — `EventBus` applies a two-tier filter (program fast-path
   + semantic slow-path) before routing to the owning thread. Workers subscribe
   to their thread, so follow-ups go straight to them (many-to-many, no model
   call) — but every bypassed event still lands in the Router's observation
   ring, so the coordinator never goes blind.
4. **Routing & execution** — `Router` runs in one of two modes. In `llm` mode
   (default) a persistent model session reads each batch of events and decides:
   answer directly, `dispatch_worker`, or `steer_task` an in-flight job; it is the
   only voice the user hears. In `program` mode it dispatches purely by
   `threadId` with a keyword planner and never calls the model. Both share the
   same worker pool. Different threads run in parallel; the same thread is
   serialized so two tasks never mutate one history at once. Serialization lives
   in the single execution entry point, not in each call path — measured with
   `scripts/batch-probe.mjs` (see `docs/BATCH.md`). The Router also
   keeps a few read-only tools (`read_file` / `list_dir` / `run_shell`) for
   one-look questions; anything multi-step is delegated.
5. **Memory** — `LongTermMemory` holds stable facts across sessions, layered as
   project → role → global: reads take the nearest value, writes only ever touch
   the most specific layer, so switching projects naturally stops seeing the
   previous project's conventions. `WorkingMemory` holds per-thread transient
   state. When a thread grows past its character budget, older turns are
   summarized inline instead of being dropped.
6. **Proactive trigger & runtime** — when a task stops making progress, the
   `Watchdog` does not just count seconds: it hands the evidence (tool trace,
   artifacts, running jobs) to a separate judge session that answers
   `continue` / `steer` / `abort`. A steer is injected before the next model
   step, so the correction lands while it still matters. The hard timeout stays
   outside the model as a backstop. Schedulers and file watchers can start work
   on their own; task snapshots survive a crash, so nothing in flight is lost.
7. **Full-duplex execution** — `run_shell` starts a `JobManager` job and returns
   `Started` immediately, so a three-minute build no longer blocks the
   conversation. Output accumulates in the background; when it settles it comes
   back as a new message and the loop continues. `list_jobs` / `job_output` /
   `stop_job` manage them.

## Quick start

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm start            # interactive terminal
```

The demo and the no-key path use a mock LLM, so everything above runs without an
API key. For the real backend set `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL`
and `DEEPSEEK_MODEL` (see `.env.example`); `src/llm.ts` speaks the
OpenAI-compatible protocol over native `fetch`.

### CLI commands

| Command | Purpose |
| --- | --- |
| `/new [name]` | Create and switch to a thread |
| `/use <name>` | Switch thread (keeps its history) |
| `/threads` | List live threads |
| `/sessions` / `/resume <name>` | List on-disk history / resume one after a restart |
| `/planner [mode]` | Show or set task splitting (`off`/`heuristic`/`llm`, `program` mode only) |
| `/router [mode]` | Show or set dispatch mode (`llm`/`program`) |
| `/perm` | Show the current permission policy |
| `/remind 10m X` | One-off or daily reminder (`10m`, `2h`, `13:30`, `每天 9:00`) |
| `/reminders` / `/unremind 1` | List / cancel reminders |
| `/watch <path>` | Notify when a file or directory changes |
| `/watches` / `/unwatch 1` | List / cancel watches |
| `/tasks` | Task list, including unfinished ones from last run |
| `/retry 1` | Re-run an interrupted task |
| `/cancel [n]` | Abort a running task |
| `/steer <n> <note>` | Correct a running task; takes effect on its next step |
| `/intake` | Recent intake verdicts: what was accepted, what was dropped, and why |
| `/drafts` | Drafts done on a guess, with status and expiry |
| `/adopt <draftId>` | Adopt a draft: the result becomes real and joins the thread |
| `/drop <draftId>` | Drop a draft, aborting the task behind it |
| `/exit` | Exit (waits for in-flight tasks) |

### Crash safety

In-flight tasks are snapshotted to `~/.pocketagent/tasks.json`. After a hard kill
the next start says so:

```
⚠ 1 task from last run did not finish:
   1. [default] count ts files under src
  /retry <n> to resume, /tasks to see all
```

A task you never retried stays in the snapshot — it does not disappear just
because you quit once.

## HTTP entry: `pocketagent serve`

The terminal is only one entry point. The same Router, workers, memory and
permissions can be driven over HTTP, so no client needs its own agent logic:

```bash
POCKETAGENT_TOKEN=some-secret pnpm exec pocketagent serve --port 4318
```

| Endpoint | Purpose |
| --- | --- |
| `POST /ingest` | Submit work; returns 202 with task ids immediately (does not block) |
| `POST /webhook/:thread` | External events (IM, CI, scripts); accepts plain text or JSON |
| `POST /retry` | `{"index":1}` re-runs an interrupted task |
| `GET /events` | SSE stream of task transitions, 15s keep-alive |
| `GET /tasks` / `GET /threads` | Task and thread state |
| `GET /health` | Liveness probe, no token required |

Two deliberate choices:

- **Headless is stricter by default.** With no terminal to prompt, `ask`-level
  tools resolve to deny; allow them explicitly in `config.json` if you want
  unattended file or shell access. Every decision lands in `audit.jsonl`.
- **SSE, not WebSocket.** Only server-to-client status push is needed here, and
  SSE is built into Node. Bidirectional streaming can be added when a real use
  case shows up.

## Design notes

How each mechanism actually works — why the router serializes one thread but
parallelizes threads, why context is compacted by volume instead of message
count, why `/retry` exists separately from `/ingest` — is documented in
[docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) (Chinese, with file and
function references).

- **Unity** — one persistent Router serves every surface; no per-session binding.
- **Continuity** — long-term memory persists across sessions, and long threads are
  compacted into an inline summary instead of losing early context or blowing the
  window.
- **Mobility** — async tools (`start()`/`stop()`) decouple the foreground reply
  from background execution; `serve` lets a phone or a script submit work.
- **Coordination** — parallel threads, serialized within a thread, capped number
  of active threads.
- **Proactivity** — model-judged task supervision, scheduled reminders, file watching, and
  crash recovery that asks you what to do next.

## Layout

```
src/
  types.ts      # shared vocabulary (events/tasks/tools)
  intake.ts     # intake gate: authority, dedupe by triggerId, decision ledger
  events.ts     # EventBus + two-tier filter
  config.ts     # config, state dir, path sandboxing
  permissions.ts# allow/ask/deny, command blacklist, audit log
  router.ts     # persistent router (concurrency + aggregation)
  router-session.ts # resident model session: intent, ownership, batching
  planner.ts    # task splitting (heuristic + optional model planning)
  sessions.ts   # thread history on disk
  context.ts    # context compaction (summary inline, idempotent)
  scheduler.ts  # timers (one-off + daily)
  tasks.ts      # task snapshots for interrupted recovery
  watcher.ts    # file watchers
  worker.ts     # isolated ReActWorker
  agent.ts      # ReAct loop with tool calls and approvals
  memory.ts     # long/short-term memory with file persistence
  llm.ts        # DeepSeek (OpenAI-compatible, streaming tool calls)
  tools.ts      # tool registry: files, dirs, shell, memory
  watchdog.ts   # supervision loop (threshold trigger)
  watchdog-judge.ts # model judge: continue / steer / abort
  trace.ts      # per-task action trace (progress vs. mere activity)
  guidance.ts   # mid-run corrections, injected before the next step
  jobs.ts       # background jobs behind run_shell
  inbox.ts      # message ledger: ids, quotes, explicit gaps
  stage.ts      # stage view: what a task is waiting on, not just its status
  speculative.ts# drafts: work done on a guess, adopted or dropped
  state.ts      # state backend (file / http / memory) for compute-state split
  server.ts     # HTTP entry (ingest, SSE, webhooks, retry)
  serve.ts      # `pocketagent serve` headless mode
  cli.ts        # interactive terminal
docs/
  ROADMAP.md    # P0..P7 plan and completion notes
  IMPLEMENTATION.md  # how it works, chapter by chapter (Chinese)
  ALIGNMENT.md # point-by-point against two public Super-agent articles
  BATCH.md     # measured batching data (reproducible via scripts/batch-probe.mjs)
test/           # 204 cases: events, memory scoping, router, tools, permissions,
                # planning, sessions, compaction, scheduling, watching,
                # recovery, HTTP entry, background jobs, intake gate and
                # mandates, model watchdog, message ledger, drafts, stage view,
                # state backend, same-thread serialization
```
