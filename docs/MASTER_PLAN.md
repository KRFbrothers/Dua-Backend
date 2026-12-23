# Dua Gen AI backend: master plan

This is the roadmap for the Dua Gen AI backend, a private app for the owner (the friend circle was removed on 2026-12-15; before that
also up to 20 friends) (`dua-api` in `apps/api`,
`dua-ai-engine` in `apps/ai-engine`, Supabase in `supabase/`). It records owner-approved decisions so
later PRs do not re-open them. `API_CONTRACT.md` and `SUPABASE.md` stay the source of truth for
shipped behaviour; this file describes the target and the order of work.

## 1. Product principles

- **Owner only, nothing public.** One owner, set by `DUA_ALLOWED_EMAIL`. In
  production (`NODE_ENV=production`) `dua-api` refuses to start without one valid owner email, and the
  access policy fails closed (503). The friend circle (`DUA_FRIEND_EMAILS`, invite codes) was removed
  on 2026-12-15; every other account gets 403. No Play Store, no billing, no public sign-up.
- **One official pinned agent only:**
  - `dua-ai`: "Dua AI", mode `agent` (fast everyday chat, tools, skills, and multi-step execution).

  Always pinned and protected from deletion. It can be configured, not removed. Owner decision
  2026-12-06 (clean break, no external users yet): the older ids were moved to `dua-ai` by migration
  `202612130001_dua_ai_and_tasks_clean.sql` and are no longer accepted; tasks moved to `/api/tasks`
  and table `dua_tasks` in the same change, with no alias for the old names.
- **Skills are not agents.** The 5 reference skills (`frontend-developer`, `backend-architect`,
  `api-tester`, `devops-automator`, `code-reviewer`) are skills that Dua AI can use. They are not
  separate agents.
- **Unlimited skills for Dua AI.** There is no fixed catalogue size. The only limit is a guard
  on the total composed prompt size.
- **Unlimited custom agents.** The owner can create any number of custom agents alongside the one
  official agent.
- **Relational chats.** Conversations and messages live in proper tables (`dua_conversations`,
  `dua_messages`) with search, pinning and recent ordering.
- **Global memory with privacy boundaries.** Memory is shared across agents by default. Agents and
  chats can opt out, and nothing is shared across accounts.
- **Studios.** Focused workspaces (for example Imagine, Build and Voice) reuse the same agents,
  memory and quota policy. They do not get parallel copies.
- **Proactive triggers.** Scheduled and event-driven agent runs build on the existing workflow
  worker and its owner identity. They stay opt-in.
- **Realtime and push.** Supabase Realtime for live chat and task updates, and FCM HTTP v1 for
  Android push notifications. The legacy FCM API is never used.

## 2. Owner decisions (approved)

1. **Service-role rule.** User tables (conversations, messages, agents, skills) are read and
   written with the user's JWT plus the anon key, so RLS decides every access. `service_role` is
   allowed only server-side, after the backend has verified the caller, and is never sent to a client.
   It is used for: the quota and Imagine RPCs (PR #15, `SUPABASE.md`); the friend circle tables
   `dua_invites` and `dua_members` (removed on 2026-12-15, history only) and the user directory in Supabase Auth (`members.mjs`,
   `invites.mjs`); and adding or removing a group member in `dua_conversation_members`
   (`conversations.mjs`), only after checking the caller owns the group (or is leaving it) and the
   person is in the circle. That last write keeps a token from adding itself to a group; reading a
   group and posting in it still go through RLS. Updated 2026-12-01 with shared groups; needs the
   owner's yes on the pull request that adds this text. Updated 2026-12-06 (owner decision on Phase 5):
   when a group member triggers an `@agent` reply in a shared group (`POST /api/chat` with
   `conversation_id`), the caller's own quota is debited (`guardChatAccess`), the caller's token saves
   their `user` turn through RLS (`dua_messages_insert_member`), and the server may use `service_role`
   only to read the group's assigned agents (`dua_conversation_agents` and those assigned `dua_agents`)
   and write the resulting `assistant` message to `dua_messages`.
2. **Skills: zero duplicates.**
   - The starter 5 skills keep a single source of truth:
     `apps/ai-engine/dua_engine/agent/dua_agent_prompts.json`.
   - The Node duplicate list (`DUA_AGENT_SKILL_IDS` in `apps/api/src/server/service-handler.mjs`) is
     removed in PR E.
   - The starter skills are not seeded into the database.
   - `dua_agent_skills` stores only user-created skills plus enable or disable overrides for
     starter skills.
   - The static catalogue-size cap (Node `DUA_AGENT_SKILL_IDS.length`, engine `len(SKILL_ORDER)`)
     is removed, so Dua AI gets unlimited skills, guarded by total prompt size.
3. **No snapshot migration.** `dua_cloud_snapshots` holds only dummy test data, so there is no
   migration script from it. The new tables start clean, and the existing `/api/cloud` endpoints
   stay intact for backward compatibility.
4. **Defaults.**
   - New tables use the `dua_` prefix.
   - Migration names use 12 digits, for example `202611190001_<name>.sql`, in `supabase/migrations/`.
   - The prompt and skill generate endpoints live in Node.
   - Token, usage and model columns are nullable.
5. **Process.** Every PR follows Step A (audit and plan), Step B (owner OK) and Step C (implement,
   test, PR). Applying a migration (by the owner, in the Supabase SQL Editor) and every Cloud Run deploy
   need separate, explicit owner approval, migration first.

## 3. Roadmap: 5 small PRs (A → B → C → D → E)

### PR A: plan, owner fail-fast, shared engine client (done: PR #18)

- This file, linked from `AGENTS.md` (Project docs section).
- `dua-api` refuses to start in production when `DUA_ALLOWED_EMAIL` is missing, empty or invalid
  (clear error, exit code 1). The access policy fails closed in production. Request-time 503
  behaviour is unchanged.
- `apps/api/src/core/engine-client.mjs` is the single source for the engine default URL, URL
  validation and headers (`Authorization: Bearer <user token>`, optional `X-Dua-App-Token`,
  `x-dua-native: 1` where the call site used it). It replaces the copies in `service-handler.mjs`,
  `tasks.mjs`, `web-agent-action.mjs` and `workflow-worker.mjs`.
- Follow-ups, not in this PR:
  - an engine (Python) startup owner check;
  - reusing `engineEndpoint` in `workflow-runtime.mjs`, which has its own startup URL check.

### PR B: engine handler modularization (no behaviour change; B1 done: PR #19)

- Split `apps/ai-engine/app.py` (about 1,600 lines) into modules under `apps/ai-engine/dua_engine/`,
  using the existing `register_*_routes(app)` pattern (see `dua_engine/tasks/routes.py`).
- Same routes, payloads, status codes and tests. No new features.

### PR C: relational conversations (done: PR #20)

- Migration `supabase/migrations/202611190001_<name>.sql` creates the clean tables `dua_conversations`
  and `dua_messages`, with RLS `owner_id = (select auth.uid())` on every policy.
- Endpoints (user JWT + anon key only):
  - `GET /api/conversations`: `q` (ILIKE title search), pinned first then most recent, with
    `last_message_preview`.
  - `POST /api/conversations`
  - `GET /api/conversations/:id/messages`
  - `PUT /api/conversations/:id/pin`
  - `DELETE /api/conversations/:id`
- `/api/cloud` and `dua_cloud_snapshots` stay as they are.
- Shipped as `202611190001_dua_conversations_messages.sql` and `apps/api/src/core/conversations.mjs`:
  uuid ids (an optional client id makes a retried create safe), `timestamptz`, `agent_id` slug
  (no foreign key until PR E), a composite `(conversation_id, owner_id)` foreign key, a trigger-kept
  `last_message_preview`, literal title search, limit/offset and `before` paging, hard delete with
  cascade, nullable `model`, `token_count` and `usage`. Messages are read-only until PR D.

### PR D: chat persistence via `conversation_id` (done: PR #21)

- Node `/api/chat` accepts an optional `conversation_id` (or `conversationId`) and optional `agent_id`.
- It saves the user message to `dua_messages` before the stream or generation starts. When the stream
  or reply completes cleanly, it saves the assistant message with `agent_id`, `model` and nullable
  token or usage. The database trigger updates `last_message_at` and `last_message_preview`.
- Requests without `conversation_id` and the engine path are unchanged.
- D-fix-1: user turn saved only after all checks (no orphans), unknown `agent_id` is `400`, `model` stores the provider id, one token-count helper, a failed save returns the reply with a `notice`, and `GET /api/memories?q=`. D-fix-2: migration `202611260002_dua_messages_preview_guard` (preview only follows a message at least as new as `last_message_at`; `authenticated` can no longer insert `dua_messages.id`/`created_at`) and the optional `beforeId` tie-breaker for `before`.

### PR E: agents and skills (completed)

- Tables `dua_agents` and `dua_agent_skills` with owner-only RLS and delete protection on official agents.
- Agents CRUD: official `dua-ai` pinned and protected from deletion.
- AI generators: `POST /api/agents/generate-prompt` and `POST /api/skills/generate` in Node using Gemini with quota guard.
- Skills CRUD: starter skills loaded without DB seed, overrides persisted, custom skills created/deleted.
- Unlimited skills: removed static skill cap in Python engine (`MAX_COMPOSED_PROMPT_CHARS = 120_000` guard) and Node web chat (`SKILL_ID` regex).
- Custom skills in chat (BB-5): the engine loads the owner's enabled custom skills from `dua_agent_skills` (owner token + anon key, RLS; only non-starter ids; at most 100 ids; read capped at 1 MB) in `dua_engine/agent/dua_agent_skills.py` (`load_custom_skills`). Custom bodies are labelled as user-defined, fake `# Enabled skill:` headers are escaped, and starter ids can never be shadowed. Disabled, deleted or unknown ids return `400` "Invalid skills."; a storage failure returns `503` "Skills are unavailable. Retry.". Node and the Android request shape are unchanged (skill ids only).

### PR F: Universal Living Memory + Privacy Boundaries (completed)

- **Migration** `202611190003_dua_memories_scope.sql`: added `scope text not null default 'global'` (check: `'global'` or `'group:<uuid>'`) and `source_conversation_id uuid` columns to `dua_memories`, plus `dua_memories_owner_scope_idx` on `(owner_id, scope, updated_at_ms desc)`.
- **Scope boundary**: memories are tagged `global` (all conversations) or `group:<conversation_id>` (single thread only). The PostgREST filter `scope=in.(global,group:<id>)` is the strict privacy boundary — `group:<other_id>` memories can never leak cross-thread.
- **PUT /api/memories/:id**: new endpoint to toggle `scope`, `sourceConversationId`, `title`, `summary`, `category`, `url`.
- **Privacy-safe context injection** (`loadPrivacySafeMemories`): on every `/api/chat` with `conversation_id`, top-10 memories are prepended to the model context. Exported from `artifacts-memories.mjs`, called in `prepareConversationChat`.
- **Background auto-extraction** (`triggerMemoryAutoExtraction`): non-blocking `queueMicrotask` after each assistant reply. Calls Gemini to extract 0–2 durable facts, filters secrets with `SECRET_PATTERNS`, saves as `global` or `group:<conversation_id>`. Skipped silently if `DISABLE_MEMORY_EXTRACTION=1` or Gemini key missing.
- **Tests**: 6 new Phase 3 tests in `artifacts-memories.test.mjs` covering scope defaults, PUT toggle, invalid scope rejection, `?scope=global` filter, and cross-thread privacy boundary.

### PR G: Multi-Agent Group Chat & @mention (completed)

- **Migration** `202611190004_dua_conversation_agents.sql`: created `dua_conversation_agents` table `(conversation_id uuid, agent_id text, owner_id uuid, added_at timestamptz)` with primary key `(conversation_id, agent_id)`, owner RLS policies and index.
- **Group membership endpoints**:
  - `GET /api/conversations/:id/agents`: lists agents assigned to a conversation.
  - `POST /api/conversations/:id/agents`: assigns an official or verified custom agent to a conversation.
  - `DELETE /api/conversations/:id/agents/:agentId`: removes an agent from a conversation.
- **@mention parser** (`parseMentions`): extracts `@agent-id` and `@AgentName` from user turn, matching case-insensitively and ignoring punctuation/emails.
- **Parallel multi-agent execution**:
  - When specific agents are `@mention`ed (or a group thread has multiple assigned agents), all targeted agents execute concurrently in parallel via `Promise.allSettled`.
  - Each agent's custom system prompt / personality is injected into its generation.
  - SSE stream events are tagged with `agentId` and `agentName` (`type: 'text'`, `type: 'agent_done'`).
  - Each responding agent commits its own assistant message turn to `dua_messages` tagged with its `agent_id`.
- **Tests**: comprehensive unit tests in `conversations.test.mjs` for `@mention` parsing, `/api/conversations/:id/agents` CRUD, tagged streaming execution, and multi-agent reply persistence.

### PR H: Collaborative Studios & Proactive Agent Triggers (completed)

- **Migration** `202611190005_dua_studios_triggers.sql`: created 3 tables with strict owner RLS (`owner_id = (select auth.uid())`):
  - `dua_artifact_versions`: `(id uuid, owner_id uuid, artifact_id text, version_num int, content text, prompt_note text, created_at timestamptz)`, unique `(owner_id, artifact_id, version_num)`, foreign key referencing `dua_artifacts`.
  - `dua_agent_instructions`: `(id uuid, owner_id uuid, agent_id text, instruction text, is_active bool, created_at timestamptz)`.
  - `dua_agent_triggers`: `(id uuid, owner_id uuid, agent_id text, conversation_id uuid fk, trigger_type text, cron_expr text, prompt text, enabled bool, last_run_at timestamptz, created_at timestamptz)`.
- **Collaborative Studios endpoints**:
  - `GET /api/artifacts/:id/versions`: lists artifact version history ordered by `version_num desc`.
  - `POST /api/artifacts/:id/revise`: accepts `{ instruction }`, uses Gemini or fallback to revise artifact content, creates incremental version record in `dua_artifact_versions`, and updates artifact timestamp and byte size.
- **Proactive Agents endpoints**:
  - `GET /api/agents/:id/instructions`: lists instructions for an agent.
  - `POST /api/agents/:id/instructions`: creates an instruction (`{ instruction, isActive }`).
  - `GET /api/agents/:id/instructions/:instructionId`: returns a single instruction.
  - `PUT /api/agents/:id/instructions/:instructionId`: updates instruction text or active status.
  - `DELETE /api/agents/:id/instructions/:instructionId`: deletes an instruction.
  - `GET /api/agents/:id/triggers`: lists triggers for an agent.
  - `POST /api/agents/:id/triggers`: creates a trigger (`schedule`, `webhook`, `missed_summary`).
  - `GET /api/agents/:id/triggers/:triggerId`: returns a single trigger.
  - `PUT /api/agents/:id/triggers/:triggerId`: updates trigger fields.
  - `DELETE /api/agents/:id/triggers/:triggerId`: deletes a trigger.
  - `POST /api/agents/:id/triggers/:triggerId/run`: triggers manual execution, updating `last_run_at`.
- **Tests**: comprehensive unit tests in `artifacts-memories.test.mjs` and `agents-skills.test.mjs`, all passing.

### PR I: Cross-Device Supabase Realtime Sync & FCM HTTP v1 Push Notifications (completed)

- **Migration** `202611190006_dua_realtime_push.sql`:
  - Added `dua_conversations`, `dua_messages`, `dua_agents`, `dua_artifacts`, and `dua_artifact_versions` to `supabase_realtime` publication for cross-device live sync.
  - Created `dua_device_tokens` table `(id uuid, owner_id uuid, token text, platform text, device_name text, created_at, updated_at)` with unique `(owner_id, token)` and strict owner RLS.
  - Created `dua_notifications` table `(id uuid, owner_id uuid, conversation_id uuid fk, agent_id text, title text, body text, data jsonb, status text, sent_at, created_at)` with strict owner RLS.
- **Config & Sync**:
  - `GET /api/config` exposes `realtime: { enabled: true, tables: [...] }`.
- **Device & Notification endpoints**:
  - `POST /api/devices/register`: upserts device token and platform.
  - `DELETE /api/devices/:token`: deletes device token.
  - `GET /api/notifications`: lists notifications for owner.
  - `PUT /api/notifications/:id/read`: marks notification as read.
- **FCM HTTP v1 Dispatcher**:
  - Implemented `buildFcmV1Payload`, `sendFcmV1Message`, and `dispatchPushNotification` targeting `https://fcm.googleapis.com/v1/projects/${FCM_PROJECT_ID}/messages:send` via OAuth2.
  - Integrated with proactive triggers (`POST /api/agents/:id/triggers/:triggerId/run`) to record notifications and trigger push.
  - Graceful fallback when FCM is not configured in local testing.
- **Tests**: comprehensive unit tests in `notifications.test.mjs` (8/8 passing) and verify-rls (24 tables).

### PR J: Context-Aware Semantic Cost Router & Password Reset (completed)

- **Phase 6A: Context-Aware Semantic Cost Router** (`apps/ai-engine/dua_engine/agent/agent_models.py`):
  - Added `classify_complexity(data, mode, text, task)` classifying tasks into `fast` and `frontier` tiers:
    - **Fast/Low-Cost Tier (`Gemini Flash`)**: Title generation, `@mention` routing, short casual Q&A, memory fact extraction.
    - **Frontier Reasoning Tier (`Gemini Pro` / `Claude`)**: Multi-step `mode: "agent"` tool loops, coding/PR tasks, Studio artifact revisions (`/revise`), complex analysis.
  - Added `select_semantic_model(data, mode, text, task, default_model)` returning `(model_name, tier)`.
  - Preserved `AGENT_DAILY_TOKEN_LIMIT` enforcement and recording `model` in `dua_messages`.
- **Phase 6B: Password Reset & Feature Polish** (`apps/api`):
  - Added `POST /api/auth/reset-password` and alias `POST /api/account/reset-password` invoking Supabase GoTrue Auth `POST /auth/v1/recover`.
  - Enforced single-user `DUA_ALLOWED_EMAIL` owner lock (rejects non-owner emails with 403).
  - Enforced redirect URL origin check against `WEB_ORIGINS` allowlist and server origin to strictly prevent open-redirect phishing.
  - Flipped `passwordReset: true` in `GET /api/config` and `GET /api/account/features`.
- **Tests**: 11 new tests in `test_semantic_router.py` (all passing) and comprehensive password reset tests in `account.test.mjs` (all 452 Node tests passing).
- **K6 trigger worker**: PR H triggers now run through the one server workflow worker (`workflow-worker.mjs` / `workflow-runtime.mjs`), no second runner. `POST /api/agents/:id/triggers/:triggerId/run` queues a one-step execution (`agent-trigger:<triggerId>`) via the shared `enqueueExecution` helper and returns `runId` + `status` (the `push` field stays as `{ dispatched: false, reason: 'queued', count: 0 }`). The worker applies the agent persona (`dua_agents.system_prompt`, owner token), allows only read tools (`google_search`, `fetch_url`, `search_notes`, `search_documents`, intersected with the engine catalog), then on success saves the reply into the trigger conversation (if set) and writes + pushes a notification; on failure it writes + pushes a failure notification. `schedule` triggers use IST cron (latest due slot only, request key `trg:<id>:<slotEpoch>`), evaluated by the worker tick only with `DUA_WORKFLOW_AUTOMATION_ENABLED=1`; unreadable cron is skipped and logged. `webhook` / `missed_summary` stay manual-only. No new tables or migrations; `dua_workflow_credentials`, `dua_workflow_identity` and `dua_workflow_runs` untouched. Rollout: merge → owner session provision → VM worker → dua-api deploy → automation flag → smoke.
- **K7 wiring**: `classify_complexity` now picks the plain (non-agent) engine chat model behind `CHAT_MODEL_ROUTER` (default `0`): complex requests use `AGENT_MODEL` with `VERTEX_MODEL` fallback, the client `task` field is ignored, and the tier is logged on the server only. Agent intent stays in `route_agent`. `API_CONTRACT.md` (Semantic Cost Router) was corrected: no Claude route, no `dua_messages` write on the engine path, and the title/`@mention`/`/revise` paths are Node work.

## 4. Out of scope until separately approved

- Applying a migration or running a deploy without the owner.
- Moving or deleting data in `dua_cloud_snapshots`.
- Billing, payments, multi-region or 1000-user scale work. Workspaces were added and removed again (section 6).

## 5. Social plan (friend circle, 6 phases)

> Removed by owner decision on 2026-12-15: only the owner signs in. Friend sign-in, invites, people in
> group chats, DMs and Space shares were deleted (migration `202701010001_dua_remove_friends.sql`).
> Agent group chats and agent teams stay. Kept below as history.

The plan the owner chose on 2026-12-01: a friend circle of up to 20 people where friends and AI agents
chat in groups and DMs, and each friend keeps private AI chat. It replaces the earlier 7-phase
enterprise plan (workspaces, Stripe billing, 1000 concurrent chats), which did not match the goal; that
text stays in git history and in [`audits/2026-11-27-rls-and-roadmap-audit.md`](audits/2026-11-27-rls-and-roadmap-audit.md).

| Phase | What | Status |
|---|---|---|
| 0 | Owner's own phone tests (token refresh, Home chat saving, group creation) | Owner |
| 1 | Friend accounts: `DUA_FRIEND_EMAILS`, invite codes, daily cap per friend, names and photos | Shipped (PRs #80 to #83) |
| 2 | Shared groups: members table, RLS, sender on every message, add, remove, leave | Shipped (PR #84, Android #192) |
| 3 | DMs: a two-person group on the Phase 2 tables | Built, waiting for owner review (migration `202612030001`) |
| 4 | New-message alerts: polling first, then FCM push on Android | Shipped (PR #112) |
| 5 | Agents with friends: an @mentioned agent answers in a group for everyone; caller's quota pays | Built in this PR |

Rules for every phase: a migration ships its rollback and a local Postgres run (`AGENTS.md` 4.11, 4.12),
a sharing change ships a non-member test (`AGENTS.md` 4.16), and the owner applies the migration before
the deploy.

## 6. Workspaces: added 2026-12-06, removed 2026-12-07

> History only. The friend circle itself was removed on 2026-12-15 (`202701010001_dua_remove_friends.sql`),
> so the friend, member and team-agent-for-friends lines below no longer apply. Only the owner signs in.

The owner asked on 2026-12-06 to move data from `owner_id` to `workspace_id`. Phases 1 to 3 shipped
(PRs #116 to #118, migrations `202612150001` to `202612150003`) and were applied live. On 2026-12-07 the
owner decided against workspaces, and `202612160001_dua_workspaces_remove.sql` removes every object they
added. Owner decisions that stand:

- One shared friend circle: `dua_members`, the owner plus at most 20 friends (`MAX_FRIENDS` 20).
- Private chats, messages, memories, daily usage, device tokens and notifications stay on `owner_id` and
  `dua_conversation_members`; friends never see each other's private rows. No `owner_id` drop and no
  generic workspace RLS.
- Team agents: members can see and use them in chat and @mention them, read-only. Only the owner or an
  admin edits agent instructions and triggers. Any member can make their own personal agents (many),
  visible only to them, shown with a "Personal" badge. Built with `dua_agents.kind` (`202612170001`):
  team agents are the Dua AI owner's own rows with `kind = 'team'`, read for friends with the service role
  only where `owner_id` is the Dua AI owner, so no RLS changed.
- Dua AI: only `DUA_AI_OWNER_USER_ID` edits its prompt and model; nobody deletes it (PR #119).
- Never add a unique index of one personal agent per user, and never a foreign key from
  `dua_conversation_agents` to `dua_agents` (`dua-ai` is served from `OFFICIAL_AGENTS` and often has no row).
- Run `npm run verify:rls:cross` against the live project before any RLS change.
