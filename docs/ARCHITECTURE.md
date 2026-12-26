# Dua Gen AI backend: architecture

How the system is built today. This file describes what the code does, not what it should do. The
target and the order of work live in [`MASTER_PLAN.md`](MASTER_PLAN.md); the HTTP shapes live in
[`../API_CONTRACT.md`](../API_CONTRACT.md); the database lives in [`../SUPABASE.md`](../SUPABASE.md)
and `supabase/migrations/`.

Every claim below was read in the repository at commit `7a72f0e` (plus this documentation update).
Where a number is given it was counted, not estimated. Where something is not in the code it says so.

---

## 1. Shape

Two services, one database, one client.

| Piece | What it is | Where |
|---|---|---|
| `dua-api` | Node 24, bare `node:http`, ESM, no framework | `apps/api/` |
| `dua-ai-engine` | Python, Flask plus Google ADK | `apps/ai-engine/` |
| Database | Supabase Postgres with row level security | `supabase/migrations/` |
| Client | Android app, separate repository | `KRFbrothers/Dua-Android-UI` |

Neither service serves a website. There is no build step, no linter, no formatter and no type
checker in this repository. The two test suites are the only automated checks.

Size, counted with `find` and `wc -l` on 2026-12-07 (main after PR #123):

| Measure | Count |
|---|---|
| `apps/api` `.mjs` files | 164 |
| `apps/api` `.mjs` lines | 30,650 |
| `apps/ai-engine` `.py` files | 103 |
| `apps/ai-engine` `.py` lines | 21,249 |
| `supabase/migrations` `.sql` lines | 4,030 |
| Migrations | 49 |
| Tables created | 40 (38 live: `dua_workspaces` and `dua_workspace_members` were dropped by `202612160001`) |
| `create policy` statements | 82 |
| `apps/api` test files | 80 |
| `apps/ai-engine` test files | 41 |

---

## 2. Control plane and execution plane

The split is by job, not by process.

**Control plane (`dua-api`).** Owns identity, the owner lock, conversations, messages, agents,
skills, artifacts, memories, files, notifications, quota, and the workflow registry. It is the only
process that talks to Supabase with the user's JWT for user tables.

**Execution plane (`dua-ai-engine`).** Owns the ADK agent graph, tool execution and coding runs. It is
called by `dua-api` over HTTP and never holds the user's session.

Text chat has two paths today. `POST /api/agent/chat` (the official Dua AI thread) is checked by `dua-api`
and forwarded to the engine (`handleNativeAgentChat` in `service-handler.mjs`). `POST /api/chat` (other
threads, @mention turns, Build mode) calls the model provider from `dua-api` itself (`handleChat` in
`providers.mjs`). Voice, TTS, transcribe and Imagine run in `dua-api` (`voice*.mjs`, `transcribe.mjs`,
`imagine*.mjs`) and stay there. The Dual Provider Path plan moves text model calls to the engine step by
step, each behind a flag; first, `chat-metrics.mjs` logs one `dua-chat-metrics` line per chat on both
paths (time, first text time, tokens) so the two can be compared.

`apps/api/src/core/engine-client.mjs` is the only place `dua-api` calls the engine. A new engine
endpoint is added there, not by a second HTTP client.

### Request path for a chat turn

```
Android app, official Dua AI thread
  -> POST /api/agent/chat      (dua-api, apps/api/src/server/service-handler.mjs)
     -> access-policy.mjs      owner lock, 403 for any other account
     -> engine-client.mjs      POST to dua-ai-engine /api/chat
        -> app.py              Flask route
        -> dua_engine/agent/   ADK graph, tools, memory
     -> stream relayed to the client unchanged

Android app, any other thread
  -> POST /api/chat            (dua-api, apps/api/src/server/service-handler.mjs)
     -> access-policy.mjs      owner lock, 403 for any other account
     -> conversations.mjs      load or create the conversation row
     -> providers.mjs          call the model provider (Gemini for model "Dua")
     -> reply-persistence.mjs  write the assistant message
     -> sse.mjs                stream deltas back to the client
```

Both routes pass through `withChatMetrics` (`chat-metrics.mjs`), which only watches the reply on its way
out and writes one log line; `DUA_CHAT_METRICS=0` turns it off.

`DUA_CHAT_DAILY_TOKEN_LIMIT` (off by default) caps the tokens of the model calls `providers.mjs` makes for
`/api/chat` (`chatTokenGuard` in `chat-token-limit.mjs`). It reads and adds to the engine's daily row in
`dua_adk.owner_usage` through two service_role functions (migration `202701120001`), so plain chat and Agent chat
share one count per IST day.

`DUA_CHAT_ENGINE` (off by default) moves only the model call of a plain, text-only `/api/chat` turn to the engine
(`chat-engine.mjs`): `first` always, `after_limit` once Google's daily limit on dua-api's Gemini key is used up. The
engine gets no conversation id, so dua-api still loads, saves and counts every turn itself. If the engine fails before
the app saw anything, `providers.mjs` makes the direct call as before.

`apps/api/src/server/server.mjs` is 86 lines: it parses the request, enforces the body size limit,
and hands off to `service-handler.mjs` (247 lines), which routes on `url.pathname`. There is no
router library and no route table object. A new route is a new branch in `service-handler.mjs`.

---

## 3. `apps/api` layout

`src/core/` holds 97 `.mjs` files. They are grouped by job, not by layer:

| Group | Files |
|---|---|
| Identity and access | `access-policy.mjs`, `account.mjs`, `cors.mjs`, `invites.mjs`, `members.mjs`, `request-rate-limit.mjs` |
| Chat and channels | `conversations.mjs`, `chat-web.mjs`, `mail-inbound.mjs`, `notifications.mjs`, `reply-persistence.mjs`, `sse.mjs`, `context.mjs`, `telegram-channel.mjs` |
| Agents, skills and teams | `agents-skills.mjs`, `teams.mjs`, `web-agent-action.mjs` |
| Artifacts and memory | `artifact-autosave.mjs`, `artifact-shares.mjs`, `artifacts-memories.mjs`, `cloud-snapshot.mjs`, `memory-reorganize.mjs` |
| Files and attachments | `files.mjs`, `attachments.mjs`, `file-context.mjs`, `file-types.mjs`, `storage.mjs` |
| Models and providers | `providers.mjs`, `gemini.mjs`, `gemini-files.mjs`, `adapters.mjs`, `engine-client.mjs`, `chat-engine.mjs` |
| Connectors and search | `github.mjs`, `github-write.mjs`, `github-validation.mjs`, `advanced-integrations.mjs`, `native-search.mjs`, `page-reader.mjs`, `search.mjs`, `sheets.mjs`, `spreadsheet-formats.mjs`, `spreadsheet-xml.mjs` |
| Workflows | `workflow-runs.mjs`, `workflow-execution.mjs`, `workflow-automation.mjs`, `workflow-identity.mjs`, `workflow-runtime.mjs`, `workflow-worker.mjs` |
| Tasks | `tasks.mjs`, `task-events.mjs`, `task-reaper.mjs`, `worker-health.mjs` |
| Media | `imagine.mjs`, `imagine-jobs.mjs`, `imagine-providers.mjs`, `imagine-usage.mjs`, `voice.mjs`, `voice-live.mjs`, `voice-tts.mjs`, `transcribe.mjs` |
| Build and code | `build-chat.mjs`, `build-pr.mjs`, `code-execution.mjs`, `projects.mjs` |
| Ops | `health.mjs`, `kill-switches.mjs`, `request-logging.mjs`, `chat-metrics.mjs`, `setup.mjs`, `limited-json.mjs` |

`src/server/` holds two files: `server.mjs`, `service-handler.mjs`.

`scripts/` holds `README.md`, `generate-function-rollback.mjs`, `imagine-smoke.mjs`, `verify-rls.mjs`, and `verify-rls-cross-tenant.mjs`. The live-DB verification scripts are manual and never run in CI.

---

## 4. `apps/ai-engine` layout

`app.py` is the Flask entry, served by `wsgi.py`. `dua_engine/` holds the packages:

| Package | Job |
|---|---|
| `agent/` | 19 Python files: the ADK graph, tools, memory, policy, safety, resilience, observability (plus `dua_agent_prompts.json`) |
| `chat/` | 2 Python files: chat turn handling and routes |
| `coding/` | 15 Python files: coding runs, profiles, checkpoints, PR flow, and sandbox runner |
| `automation/` | 5 Python files: device automation tools and drivers |
| `tasks/` | 3 Python files: task plan and step execution (`/api/tasks/plan`, `/api/tasks/step`) |

`agent/agent_adk.py` is the orchestration core. A controller (planner) call decides whether the request
splits. A split request runs one ADK 2.0 `Workflow` named `dua_root` (`workflow_root`): the helper waves,
then the merger, and optionally a reviewer and a reviser. Helpers run one after another by default and fan
out in parallel only when `ADK_HELPERS_SEQUENTIAL=0`; the Workflow's `retry_config` (no node retries) is
set at construction. A simple request runs in the direct lane: one `LlmAgent` (`dua_direct`) with the same
tools and guards. Only `DUA_ENABLE_LEGACY_LOOP=1` sends simple requests back to the old `agent_tools` loop.
The reviewer and reviser are added only when `DUA_AGENT_REVIEW=1`.

`agent/agent_documents.py` holds the vector store: a `Vector()` column and `cosine_distance` search.
`agent/agent_notes.py` holds the notes store, which uses that vector store for semantic recall when
`agent_documents.enabled()` is true.

---

## 5. Data model

37 tables, all in `public`, all created by numbered files in `supabase/migrations/`. 28 of the 37
carry `owner_id`; the 9 without `owner_id` are shared read-only catalogs (`dua_agent_catalog`,
`dua_skill_catalog`, `dua_team_templates`), circle/group tables (`dua_invites`, `dua_members`,
`dua_conversation_members`; dropped by `202701010001` once it is applied), and server/worker tables (`dua_function_history`, `dua_workers`,
`dua_workflow_deliveries`). The 79 `create policy` statements across migrations cover 76 policies
on `public` tables plus 3 policies on `storage.objects` (`dua-files` bucket).

| Table | `owner_id` | Policies |
|---|---|---|
| `agent_notes` | yes | 3 |
| `dua_agent_catalog` | no | 1 |
| `dua_agent_instructions` | yes | 4 |
| `dua_agent_skills` | yes | 4 |
| `dua_agent_triggers` | yes | 4 |
| `dua_agents` | yes | 4 |
| `dua_artifact_comments` | yes | 3 |
| `dua_artifact_shares` | yes | 3 |
| `dua_artifact_versions` | yes | 4 |
| `dua_artifacts` | yes | 5 |
| `dua_cloud_snapshots` | yes | 1 |
| `dua_conversation_agents` | yes | 3 |
| `dua_conversation_members` | no | 1 |
| `dua_conversations` | yes | 6 |
| `dua_daily_usage` | yes | 0 |
| `dua_device_tokens` | yes | 4 |
| `dua_function_history` | no | 0 |
| `dua_imagine_usage` | yes | 0 |
| `dua_invites` | no | 0 |
| `dua_members` | no | 0 |
| `dua_memories` | yes | 4 |
| `dua_memories_scope_history` | yes | 1 |
| `dua_memory_versions` | yes | 1 |
| `dua_messages` | yes | 4 |
| `dua_notifications` | yes | 4 |
| `dua_tasks` | yes | 3 |
| `dua_skill_catalog` | no | 1 |
| `dua_task_events` | yes | 2 |
| `dua_team_templates` | no | 1 |
| `dua_voice_sessions` | yes | 0 |
| `dua_voice_usage` | yes | 0 |
| `dua_workers` | no | 0 |
| `dua_workflow_automation` | yes | 1 |
| `dua_workflow_credentials` | yes | 0 |
| `dua_workflow_deliveries` | no | 0 |
| `dua_workflow_executions` | yes | 1 |
| `dua_workflow_runs` | yes | 3 |

The five tables with `owner_id` and zero policies are not unprotected. Access goes through a
`security definer` RPC that reads `auth.uid()` itself, and the table is revoked from `anon` and
`authenticated`. A direct PostgREST read returns nothing for every user, which is why a direct probe
proves nothing about them.

`dua_workers` and `dua_workflow_deliveries` are service-role only: revoked from `public`, `anon` and
`authenticated`, granted to `service_role`.

### RLS rules

- Every table has `enable row level security`.
- Every owner-scoped policy compares `owner_id` to `(select auth.uid())`.
- `dua_messages` and `dua_task_events` are append-only: select and insert policies only, no update
  and no delete.
- `dua_cloud_snapshots` is select-only for the owner; writes go through `dua_write_cloud_snapshot`,
  which checks the expected revision.
- Migrations are immutable. A change is a new numbered file with a rollback.

---

## 6. Multi-tenancy

One owner per deployment, set by `DUA_ALLOWED_EMAIL`. In production `dua-api` refuses to start
without a valid owner email, and `access-policy.mjs` fails closed with 503 rather than allowing open
access. Every other account gets 403.

The friend circle (friend sign-in, invite codes, people in group chats, DMs and Space shares) was
removed by owner decision on 2026-12-15; migration `202701010001_dua_remove_friends.sql` (run by hand
after deploy) drops its tables. There is no cross-account read: group chats hold the owner and agents only
(agent teams). This is still not a workspace model: no organisation, no team and no billing.

---

## 7. Connectors

Two different files, two different access levels. Do not read one and assume the other.

| Path | Access | File |
|---|---|---|
| Chat connector | read-only: tree, file, search | `core/advanced-integrations.mjs` |
| Build mode | write, but only pull requests | `core/github-write.mjs` |

`github-write.mjs` is 81 lines. Its allowlist is GET and POST only: no PATCH, no PUT, no DELETE. The
only POST targets are `git/blobs`, `git/trees`, `git/commits`, `git/refs` and `pulls`. A new ref must
be under `refs/heads/dua/*`, and a pull request can only come from a `dua/*` branch. There is no
force-push, no merge and no branch deletion.

---

## 8. Memory

Two stores, two retrieval modes.

| Store | Retrieval | File |
|---|---|---|
| Chat memory (artifacts and memories) | keyword, `ilike` | `core/artifacts-memories.mjs` |
| Agent notes | semantic, cosine distance | `agent/agent_notes.py` via `agent/agent_documents.py` |

The vector store is a `Vector()` column with `cosine_distance` search. It is used only when
`agent_documents.enabled()` is true, which needs a Vertex embedding client. When it is off, notes
fall back to keyword matching.

So "memory is keyword-only" is wrong, and "memory is fully semantic" is also wrong. It depends on
which store and whether the vector path is enabled.

---

## 9. Workflows and tasks

`dua_workflow_runs` stores lifecycle metadata for a run; the transcript stays in the owner's chat.
`dua_workflow_executions` is the durable execution record with a lease, an attempt count and a due
time. `dua_workflow_automation` holds interval and webhook triggers. `dua_workflow_deliveries` is the
idempotency table for webhook events, keyed on `(trigger_id, event_id)`.

`dua_tasks` is the task table behind `/api/tasks*` (renamed from the old task table by migration
`202612130001_dua_ai_and_tasks_clean.sql`). `dua_task_events` is the append-only event log for a task, and
`dua_workers` is the worker registry with heartbeat and drain.

`workflow-runtime.mjs` and `workflow-worker.mjs` are separate processes started by their own npm
scripts, not by the API server.

---

## 10. Checks

`.github/workflows/checks.yml` runs two jobs on every pull request and on push to `main`:

| Job | What it runs |
|---|---|
| `google-cloud` | `pytest` on `apps/ai-engine/tests`, twice: once with mocked Vertex, once with the real ADK SDK against a disposable pgvector Postgres |
| `backend` | `npm run test:ci` in `apps/api` |

`npm run verify:rls` needs a live Supabase project and never runs in CI. `npm run verify:rls:cross`
is the same: manual, opt-in, and it writes real rows.

`apps/api/test/agents-md.test.mjs` reads `AGENTS.md` and fails the pull request if the control-plane
action table, the task statuses or the master plan link drift. That is why an `AGENTS.md` edit and a
code edit belong in the same pull request.

---

## 11. What is not here

Named in older files but not present: `archive/`, `apps/android/`. There is no formatter in CI;
lint, type checking, secret scanning, dependency audit, the duplicate-file check, and container builds run in
`.github/workflows/checks.yml` (`guardrails` and `docker` jobs).

---

## 12. Where to look next

| Question | File |
|---|---|
| What should this become, and in what order | [`MASTER_PLAN.md`](MASTER_PLAN.md) |
| What does the HTTP API look like | [`../API_CONTRACT.md`](../API_CONTRACT.md) |
| How is the database set up | [`../SUPABASE.md`](../SUPABASE.md) |
| What are the rules for an agent working here | [`../AGENTS.md`](../AGENTS.md) |
| What did the last audit find | [`audits/2026-11-27-rls-and-roadmap-audit.md`](audits/2026-11-27-rls-and-roadmap-audit.md) |
