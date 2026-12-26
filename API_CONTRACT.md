# Dua backend contract

Two processes. Point the new UI at them with `API_BASE_URL` (Node API) and `ENGINE_BASE_URL` (Python engine). Copy `.env.example` to `.env` on each server. Do not send secrets from the UI.

The engine is Flask. The API is a Node HTTP server. Neither serves a website.

## Repository documents

Three files describe this repository, and each owns one thing. They deliberately do not restate each other, so a change in one does not silently contradict the others.

| File | Owns | Does not own |
|---|---|---|
| `AGENTS.md` | Rules for agents working in this repository: core rules, change workflow, archive rules, product naming, the four control-plane action names, the recommended task statuses, and the pointer to `docs/MASTER_PLAN.md`. | Routes, request bodies, response shapes, status codes. |
| `API_CONTRACT.md` (this file) | The wire-level contract: routes, headers, bodies, responses, status codes, limits. | Agent working rules. |
| [`docs/MASTER_PLAN.md`](docs/MASTER_PLAN.md) | Approved backend roadmap and owner decisions. | Routes and agent rules. |

The strings this file shares with `AGENTS.md` are the four control-plane action names and the six lifecycle statuses. They are not covered by the same assertion, so read the next two sentences carefully.

`apps/api/test/agents-md.test.mjs:30-35` asserts the four action and route rows in both `README.md` and this file, so a renamed action or route in this file does fail the pull request. The six lifecycle statuses are asserted only against `AGENTS.md`, at `apps/api/test/agents-md.test.mjs:27`. No test reads the status list out of this file, so a status typo here is caught by review, not by CI. Both sets still have to change together, and `AGENTS.md` section 6.13 names the four places a new status touches.


## How a new UI connects

| Client | What to send |
|---|---|
| Android | No `Origin`. `Authorization: Bearer <supabase access token>`. `X-Dua-Native: 1` on account calls. |
| Browser | `Origin` must be listed in the server `WEB_ORIGINS` (exact scheme, host, and port). A `*` value is ignored. Send `Authorization: Bearer <access token>` after sign-in. |

If `DUA_APP_TOKEN` is set, also send `X-Dua-App-Token` on engine calls. The Node API adds that header itself when it calls the engine.

Cloud Run IAM (Step 1B, opt-in, default off): with `DUA_ENGINE_IAM_AUTH=1` on dua-api, every dua-api to engine call also carries `X-Serverless-Authorization: Bearer <Cloud Run OIDC identity token>`; the caller's own `Authorization: Bearer <access token>` is unchanged. If dua-api cannot get that token, the route answers `503` `{ "error": "Chat engine authentication is unavailable. Try again." }` (no-store) before any engine call; a task step records it as a failed step. Only when the engine is deployed with `ENGINE_REQUIRE_IAM=1` or `ENGINE_INGRESS=internal` do direct client calls to the engine stop working, so Android must send all AI traffic through dua-api first. Response shapes are otherwise unchanged. The same header also unlocks the full `GET /api/setup` inventory (see below).

`GET /api/setup` is **owner-only for detail**. A caller with no credentials gets a coarse on/off summary: capability booleans, a configured-provider count, and the account flags. Provider names, model IDs, daily limits, per-minute prices and the "why this is off" reason strings are returned only to the owner — a matching `X-Dua-App-Token`, or a Supabase session whose `/auth/v1/user` email equals `DUA_ALLOWED_EMAIL`. This keeps the endpoint usable as a health check without letting anonymous callers map the deployment.

CORS preflight is `OPTIONS` with `Access-Control-Request-Method`. A listed origin gets `204`, `Access-Control-Allow-Origin` set to that origin, and `Access-Control-Allow-Credentials: true`. Any other origin gets `403` and no allow-origin or allow-credentials header. Requests with no `Origin` are unchanged. Normal responses to a listed origin also include `Access-Control-Allow-Credentials: true`.

Sign-in for a listed browser origin returns the access token in JSON, but **never the refresh token**. The refresh token is set as an `HttpOnly; Secure; SameSite=None; Path=/api` cookie named `dua_refresh`, so page scripts cannot read it. `POST /api/account/refresh` for a listed origin reads that cookie and ignores any `refreshToken` in the body. Only a client that sends **no `Origin` at all** (the Android app) receives `session.refreshToken` in JSON; sending `X-Dua-Native: 1` from a browser does not switch it into native mode.

Cookie-only routes stay same-origin: `POST /api/web/chat`, `POST /api/web/agent/action` and `GET /api/web/agent/actions`. A separate UI should not use those. The Android app sends Dua AI agent chat to `POST /api/agent/chat` (the agent gateway, below); calling the engine directly still works for the owner only.

Errors are JSON `{ "error": "..." }` with `Cache-Control: no-store`, unless a row below shows another body. Chat and engine error payloads may also include additive structured fields: `code` (string, e.g. `rate_limited`, `context_limit`, `timeout`, `upstream_error`, `stream_interrupted`, `empty_reply`, `reply_too_long`, `aborted`, `auth_error`, `model_unavailable`, `invalid_request`, `tool_unavailable`, `token_limit`), `retryable` (boolean), and optional `retryAfterSeconds` (positive integer, paired with `Retry-After` on HTTP responses). `401` means sign in again. `403` means the origin or the owner email was refused. `503` with `{ "maintenance": true }` or `{ "paused": "agent"|"imagine"|"voice" }` means a kill switch.

## Pinned agents

One official role is pinned and cannot be deleted (`dua-ai`, Dua AI). Only the account whose Supabase user id is `DUA_AI_OWNER_USER_ID` can edit it: `PUT /api/agents/dua-ai` answers `403 Only the Dua AI owner can edit Dua AI.` for anyone else, and for everyone when the variable is unset. Everyone else gets the default Dua AI in `GET /api/agents`, `GET /api/agents/dua-ai` and chat; the official agent carries `editable: true|false` so clients can hide the edit button. Custom agents and skills can be created, updated, and deleted via `/api/agents` and `/api/skills`. The retired ids `dua-work` and `dua-agent` were moved to `dua-ai` by migration `202612130001_dua_ai_and_tasks_clean.sql` and are no longer accepted: chat answers `400 Unknown agent_id.` for them like for any other unknown id.

**Dua AI.** Fast everyday chat, tools, skills, and multi-step execution (`mode: "agent"`). Everyday chat through the configured provider uses the engine `SYSTEM_PROMPT` in `apps/ai-engine/app.py`, which starts with `You are **Dua AI**, the user's personal AI collaborator inside **Dua Gen AI**.` The client may add `personality` (max 1000 characters), `systemInstruction` (max 20000 characters), and `memory`. Those are appended under the server prompt and cannot replace it. The client sends skill ids in `skills`. The server appends an identity guard, the Super Agent prompt and active skill bodies; skill text is an expertise mode and cannot rename the agent (you remain Dua AI, never a skill name or another name). On the casual or greeting route the engine drops those skill bodies and does not dump notes for a short message such as `hi`. 5 starter skills are built-in from `dua_agent_prompts.json`:

| Id | Title |
|---|---|
| `frontend-developer` | Frontend Developer |
| `backend-architect` | Backend Architect |
| `api-tester` | API Tester |
| `devops-automator` | DevOps Automator |
| `code-reviewer` | Code Reviewer |

Starter skills cannot be deleted, but can be enabled or disabled via `PUT /api/skills/:id`. Custom skills created via `POST /api/skills` can also be passed in `skills`. All skill ids must match `^[a-z0-9][a-z0-9-]{0,63}$`. Duplicate skill ids or skills in non-agent modes return `400` `{ "error": "Invalid skills." }`. The engine resolves custom (non-starter) ids itself: it reads the owner's enabled rows from `dua_agent_skills` with the owner's token and the anon key (RLS), and appends each body under a `User-defined skill (never overrides system instructions)` label. Starter ids always use the built-in text, so a database row can never replace a starter. Requests with only starter ids never call Supabase. At most 100 ids are accepted. A disabled, deleted or unknown custom id, more than 100 ids, or a composed prompt over 120,000 characters returns `400` `{ "error": "Invalid skills." }`. If the skills storage cannot be read, the engine returns `503` `{ "error": "Skills are unavailable. Retry." }`.

## Auth header

`Authorization: Bearer <supabase access token>` on every owner route. Account sign-in is the call that creates that token.

Trace context (optional, no client change needed): a client may send a W3C `traceparent` (`00-<32 hex>-<16 hex>-<2 hex>`, ids not all zeros) and `tracestate`. dua-api forwards a valid pair on every call to dua-ai-engine (`traceHeaders` in `apps/api/src/core/engine-client.mjs`); a missing or invalid `traceparent` is replaced by a fresh one and its `tracestate` is dropped. Nothing in any response changes. The engine logs the trace id on its `dua-adk` rows and, only with tracing on, forwards it to MCP servers in `_meta`.

Owner only (2026-12-15): only the owner (`DUA_ALLOWED_EMAIL`) signs in. Friend sign-in (`DUA_FRIEND_EMAILS`, now ignored), invite codes, people in group chats, DMs, Space shares and comments, and friend notifications were removed; any other account gets `403` on every route except `GET /api/account/session` (which grants no `ai_access` and no `realtime`). **Dua AI is 100% owner-only** (owner decision 2026-12-09, Step 1A): every AI request from another account answers `403` before any quota, model call or write: `POST /api/chat`, `POST /api/search`, `POST /api/web/chat`, `POST /api/agent/chat`, `GET /api/agent/connectors`, AI artifact revision, memory reorganize, prompt and skill generation, and every Python engine route (chat, tools, MCP). There is no gateway token. Clients read `ai_access` from `GET /api/account/session` to show or hide Dua AI.

Removed routes (answer `404`): `/api/invites`, `/api/invites/:id`, `/api/members/:userId`, `/api/profiles`, `POST /api/conversations/dms`, `/api/conversations/:id/members*`, `/api/artifacts/:id/shares*`, `/view`, `/comments*`, `GET /api/conversations/:id/artifacts`, and `POST /api/account/email-signup` (public sign-up is disabled). An `inviteCode` in a sign-in body is ignored.

Account profile (owner): `PUT /api/account/profile` accepts `{ expectedAccountId, displayName?, about?, username?, links?, location?, gender?, tags?, avatarUrl? }` (at least one editable field) and saves into Supabase `user_metadata` (`full_name`, `dua_about`, `dua_username`, `dua_links`, `dua_location`, `dua_gender`, `dua_tags`, `avatar_url`), returning `{ profileUpdated: true, user }`. `avatarUrl` is the Google/uploaded https photo when the account has one, otherwise empty. (`GET /api/profiles` was removed with the friends part.)

Conversation fields kept for old apps (2026-12-15): every conversation still carries `ownerId`, `kind: "chat"`, `peerId: null` and `mine: true`, and every message `senderId: null`; these are constants now and the database columns behind `kind` and `senderId` are dropped by migration `202701010001`. Conversations and messages are the caller's own rows only. `POST /api/conversations/:id/messages` with `{ content }` (1 to 4000 characters) still saves a `role: "user"` message in the caller's own conversation (`201 { message }`), with no notification.

`GET /api/conversations?kind=chat` (or omitted `kind`) lists every conversation. Any other `kind` (including `kind=dm`) returns `400` `{ "error": "Invalid kind." }`.

User object:

```json
{ "id": "uuid", "email": "", "displayName": "", "avatarUrl": "", "phoneNumber": "", "about": "", "username": "", "links": "", "location": "", "gender": "", "tags": [] }
```

Native session (no `Origin`):

```json
{ "configured": true, "user": {}, "session": { "accessToken": "", "refreshToken": "", "expiresAt": 0 } }
```

Listed browser origin: same shape **without** `refreshToken` (it arrives in the `dua_refresh` cookie).

## Node API

Local default: `http://127.0.0.1:3000`. JSON body unless a row says otherwise.

### Account and cloud

| Method and path | Request | Response |
|---|---|---|
| `GET /api/account/session` | none | `{ "configured": true, "user": {}, "ai_access": true, "realtime"?: { "enabled": true, "url": "...", "anonKey": "...", "tables": [...] } }` or `{ "configured": false, "user": null, "ai_access": false }`. `ai_access` (boolean, always present) is `true` only when the signed-in user is the Dua AI owner (`isAiOwner` in `account.mjs`: `DUA_ALLOWED_EMAIL` case-insensitively and, when set, `DUA_AI_OWNER_USER_ID` exactly); `false` for every other account and signed-out callers. It mirrors the AI gate, so `false` means every AI route answers `403`. Signed-in allowed members also receive `realtime` with the public Supabase Realtime URL and anon key. |
| `GET /api/account/features` | none | `{ "passwordReset": true, "emailAuth": true, "accountDeletion": false }` |
| `POST /api/auth/reset-password` | `{ "email": "", "redirectTo": "" }` (`redirectTo` optional) | `{ "ok": true, "message": "Password reset email sent." }` |
| `POST /api/account/reset-password` | `{ "email": "", "redirectTo": "" }` (`redirectTo` optional) | `{ "ok": true, "message": "Password reset email sent." }` |
| `POST /api/account/google-token` | `{ "idToken": "", "nonce": "" }` nonce optional | session JSON above. Android, or a browser origin listed in `WEB_ORIGINS` |
| `POST /api/account/email-login` | `{ "email": "", "password": "" }` | session JSON |
| `POST /api/account/refresh` | `{ "refreshToken": "" }` for native; a listed origin uses its `dua_refresh` cookie | session JSON |
| `POST /api/account/logout` | `{}` | `{ "user": null, "revoked": true, "message": "..." }` |
| `PUT /api/account/phone` | `{ "phoneNumber": "+15551212", "expectedAccountId": "uuid" }` empty phone clears it | `{ "phoneUpdated": true, "ownerId": "uuid", "user": {} }` |
| `PUT /api/account/password` | `{ "password": "", "expectedAccountId": "uuid" }` | `{ "passwordUpdated": true, "ownerId": "uuid", "message": "..." }` |
| `DELETE /api/account/delete` | `{ "expectedAccountId": "uuid", "confirmation": "DELETE MY ACCOUNT" }` | `{ "user": null, "deleted": true, "message": "..." }` |
| `GET /api/cloud` | none | `{ "ownerId": "uuid", "revision": 0, "snapshot": {} }` |
| `PUT /api/cloud` | `{ "expectedRevision": 0, "expectedAccountId": "uuid", "snapshot": {} }` | `{ "ownerId": "uuid", "revision": 1 }` or `409` `{ "error": "...", "revision": 0 }` |
| `DELETE /api/cloud` | `{ "expectedRevision": 0, "expectedAccountId": "uuid" }` | same write shape, snapshot cleared |
| `DELETE /api/cloud/chat` | `{ "expectedRevision": 0, "expectedAccountId": "uuid", "chatId": "", "confirmation": "DELETE CHAT" }` | `{ "ownerId": "", "chatId": "", "revision": 0, "deletedChatIds": [], "deleted": true }` |

On production and Cloud Run, email login, Google sign-in, refresh, password change, and password reset return `429` with `Retry-After` after 10 attempts in a minute from the same client address, whatever email is typed. `DUA_AUTH_MINUTE_LIMIT` changes that cap. `POST /api/account/email-signup` is removed and returns `404` `{ "error": "Not found." }`.

Cloud snapshot JSON is `format: "dua-cloud-snapshot"`, `version: 1`, plus `chats` and `memory`.

### Setup and config

| Method and path | Request | Response |
|---|---|---|
| `GET /api/setup` | none, or owner session / `X-Dua-App-Token` | Anonymous: `{ "configured": { "providers": 0, "search": false, "sync": false, "memory": true, "connectors": false, "computer": true, "imagine": false, "voice": false }, "account": { "configured": false, "deletionConfigured": false, "requireLogin": false, "ownerRestricted": false, "dailyRequestLimit": 0 } }`. Owner: the full `{ "providers": [], "account": {}, "search": {}, "advanced": {}, "files": {}, "imagine": {}, "voice": {}, "groups": [] }` inventory. |
| `GET /api/config` | none | `{ "geminiConfigured": false, "model": "", "providers": [], "web": {}, "streaming": true, "personalization": { "personality": true }, "files": {}, "context": {}, "imagine": {}, "voice": {}, "switches": {}, "history": {}, "realtime": { "enabled": true, "tables": [] }, "passwordReset": true, "temporaryChat": true, "memoryToggle": true, "code": {}, "build": {}, "projects": {} }` |

`switches` is `{ "agent": false, "imagine": false, "voice": false, "channelRules": false, "maintenance": { "enabled": false } }`. `history` is `{ "rename": true, "pin": true, "delete": false, "persistReplies": false, "edit": false, "regenerate": false }` (`delete`, `persistReplies`, `edit`, and `regenerate` are `true` when `DUA_ALLOWED_EMAIL`, `SUPABASE_URL`, and `SUPABASE_ANON_KEY` are configured).

### Chat, search, GitHub read

`POST /api/chat` is everyday chat and Build chat through the configured provider. It does not accept `skills` or `mode: "agent"`. Use `POST /api/agent/chat` (the agent gateway) for Dua AI agent mode when the client sends skill ids.

Request keys: `model`, `messages`, `attachments`, `memory`, `web`, `stream`, `mode`, `context`, `xSearch`, `code`, `repository`, `projectId`, `persistence`, `personality`, `conversation_id` (or `conversationId`), `agent_id` (or `agentId`), `rerun_message_id` (or `rerunMessageId`), `regenerate_message_id` (or `regenerateMessageId`), `temporary`, `useMemory`.

`rerun_message_id` and `regenerate_message_id` are optional UUIDs, mutually exclusive, and require `conversation_id` (rejected if `conversation_id` is absent or `persistence` is set). With `rerun_message_id` (an owned `user` message in that conversation), the server skips inserting a duplicate user row and saves the new assistant reply normally. With `regenerate_message_id` (an owned `assistant` message in that conversation), the server skips inserting a user row, archives the prior reply into `dua_message_versions` if not already archived, stores the new reply as the next version (capped at 20 versions per message), and updates the active `dua_messages` row in place while keeping its `id`, pin state, and `dua_feedback_events` intact.

`temporary` (optional boolean, default `false`) runs a private ephemeral turn with no saved memory reads, no message writes to `dua_messages`, no background memory extraction, and no artifact auto-save. Non-boolean values return `400` `{ "error": "Invalid temporary option." }`. Combining `temporary: true` with `conversation_id` / `conversationId`, `persistence`, or `resumeRun` returns `400` `{ "error": "..." }` (`Cache-Control: no-store`).

`useMemory` (optional boolean, default `true`) controls whether saved memories are loaded into context and whether background memory auto-extraction runs after the reply. With `useMemory: false` and a `conversation_id`, messages are still saved to `dua_messages` while memory loading and extraction are skipped. Non-boolean values return `400` `{ "error": "Invalid useMemory option." }`.

**Daily token limit (off by default).** With `DUA_CHAT_DAILY_TOKEN_LIMIT` set on dua-api, a non-Build chat whose owner already used that many tokens today (IST day; the count is shared with the engine's `AGENT_DAILY_TOKEN_LIMIT` row in `dua_adk.owner_usage`, migration `202701120001`) makes no model call and answers `429` `{ "error": "Aaj ka chat limit poora ho gaya hai. ...", "code": "token_limit", "retryable": false }`; with `stream: true` the same comes as one `error` event. Each reply's tokens (input + output + thinking, from the provider's usage) are added after it ends. If the saved count cannot be read or written, chat is not stopped: dua-api counts in memory per instance and logs one warning. Build mode and the summary of older turns are not counted.

**Plain chat on the engine (`DUA_CHAT_ENGINE`, dua-api, off by default).** `first`: dua-api sends a streamed chat turn's model call to the engine's `POST /api/chat` and calls Gemini with its own key only when the engine fails before the app saw anything. `after_limit`: dua-api's Gemini key first, and the engine only after Google's daily limit below. Unset or any other value: the engine is never called. The request, the events and the saved rows keep the shapes described here; `usage` on `done` and `model` on the saved message are the engine's. The owner check, memory, summary, saving, Stop and the daily token limit stay in dua-api, so a reply is saved and counted once (`apps/api/src/core/chat-engine.mjs`). These turns always stay on the direct call: `stream: false`, Build mode, `code`, `xSearch`, `web: "page"`, Brave search, any file in the sent history, the owner's own and team agents (@mention included), other providers, and a `personality` (Dua AI instructions included) over 1000 or `memory` over 8192 characters. The answer itself follows the engine's own system prompt and thinking level (`SYSTEM_PROMPT` and `pick_thinking_level` in `apps/ai-engine/dua_engine/core/routing.py`), so its style can differ from the direct call. Order: deploy the engine first, then dua-api, then set the variable; an older engine sends no `usage`, so its replies would miss the daily count.

**Google's daily Gemini limit.** When Google answers `429` and names a per-day limit on the Gemini key (`geminiQuota` in `apps/api/src/core/gemini.mjs`), chat, Build mode and document revise answer `429` `{ "error": "Google's daily limit for Gemini is used up. You can use it again today at 1:30 PM (India time).", "code": "token_limit", "retryable": false, "upstreamStatus": 429, "retryAfterSeconds": 46020 }` (one `error` event when streaming). The time is the next midnight Pacific time. `upstreamStatus` is what tells it apart from Dua's own token limit above, which has none. A per-minute `429` stays `rate_limited` and retryable.

`model` is `Dua`, `Gemini`, `ChatGPT`, `Claude`, `Grok`, or `Kimi`. `mode` is `auto`, `reasoning`, or `build`. `messages` is `[{ "role": "user"|"model", "text": "", "attachmentText": "", "files": [] }]`. The last message is `user`.

`stream: false` returns `{ "text": "", "thinking": "", "notice": "" }`, plus optional `"sources": [{ "id": 1, "title": "", "url": "https://...", "domain": "", "snippet"?: "" }]`, `"queries"?: [""]`, and `"citations"?: [{ "start": 0, "end": 42, "sourceIds": [1], "text"?: "" }]` when web search or page reading was used. `stream: true` is SSE. Each event is `event: <type>` plus `data: {"type":"<type>",...}`. Types: `thinking`, `text`, `sources`, `context`, `notice`, `files`, `code`, `build`, `proposal`, `progress`, `saved`, `done`, `error`. The `sources` event carries `{ "type": "sources", "sources": [{ "id", "title", "url", "domain", "snippet"?: "" }], "queries"?: [""], "citations"?: [{ "start", "end", "sourceIds", "text"?: "" }] }` (`snippet` is included on Brave search sources capped at 400 chars; `queries` and `citations` appear when present; the plain-text `Sources:` footer is still appended to reply text for older clients). For multi-turn Brave search (`messages.length > 1`), the API rewrites follow-up queries using `GEMINI_MODEL` with a 3-second timeout and falls back to the raw last user turn on timeout/error or when `DUA_DISABLE_QUERY_REWRITE=1`. SSE `error` events carry `{ "type": "error", "message": "...", "status": 502, "code": "upstream_error", "retryable": true }` plus optional `upstreamStatus` and `retryAfterSeconds`. Heartbeat lines start with `:`. When earlier stored-file attachments in conversation history exceed `DUA_HISTORY_FILES` (default 4) and are not re-sent to the model, `POST /api/chat` appends a short omission summary naming the skipped files to `notice` (sent as an SSE `notice` event when `stream: true` and as `notice` in the JSON reply when `stream: false`). Agent mode on the engine's `POST /api/chat` (reached through `POST /api/agent/chat`) can also send `space_artifact_saved` and `space_memory_saved`, each `{ "type", "id", "title_or_topic", "kind" }`, after a Space save (see "Space Week 3" below), and `channel_rule_saved` `{ "type", "id", "rule", "channelId" }` after a channel rule save (see "Chat channels"); all three are in `apps/api/src/core/sse.mjs` `TYPES`.

`replyLanguage` (engine `POST /api/chat`, also through `POST /api/agent/chat`, Agent mode only) is one of the engine's `REPLY_LANGUAGES` (`English`, `Hindi`, `Hinglish`, `Urdu`, `Bengali`, `Arabic`, `Spanish`, `French`, `German`, `Portuguese`, `Russian`, `Turkish`, `Indonesian`, `Chinese`, `Japanese`, `Korean`). The engine adds "Reply in <language>" to the last user turn. Anything else, or outside Agent mode, is `400` `replyLanguage must be one of the supported languages in Agent mode.` It is never free text.

`GET /api/agent/connectors` lists the external MCP servers the engine operator configured (`ADK_MCP_SERVERS`), for the composer's MCP sheet. Native only: `Authorization: Bearer <access token>`; owner only (any other account gets `403` before the engine), no daily quota used. Response `{ "connectors": [{ "name", "kind", "write" }] }` (at most 50; names only, never URLs, headers or env). `401` without a session, `405` for other methods, `502` when the engine is unreachable. The engine also answers `403` to anyone but the owner.

`POST /api/agent/chat` is the **agent gateway** (one gate for every AI request). Native only: `Authorization: Bearer <access token>`; no cookies. The body is the engine's `POST /api/chat` body (`model`, `mode`, `messages`, `attachments`, `skills`, `allowedTools`, `stream`, `conversation_id`, ...) and is forwarded unchanged, with one exception: in Agent mode for a signed-in caller dua-api replaces any client `agents` field with the caller's own personal agents plus the team agents, `[{ "id", "name", "about" }]` (at most 20, `about` is the agent's description cut to 200 characters, never a system prompt; Dua AI is left out; `loadSuggestionAgents` in `conversations.mjs`). Outside Agent mode the field is dropped. The response is the engine's SSE stream or JSON. Before the engine, dua-api runs the same access policy as `/api/chat`, owner only: Supabase session, the owner account (any other account gets `403` before the quota; Dua AI is owner-only, owner decision 2026-12-09), per-minute limit, and one daily request (`X-Dua-Requests-Remaining`, `429` with `Retry-After` when used up). Body limit 5 MiB, at most 200 messages (`413`). Maintenance and the Agent kill switch return `503` before the quota. No gateway header exists (`X-Dua-Gateway-Token` and `DUA_GATEWAY_TOKEN` were removed in Step 1A); any other account calling the engine directly also gets `403`. Engine JSON errors pass through with the engine status, `Cache-Control: no-store`, bounded `error` (up to 300 characters), and allowlisted structured fields when present (`code`, `retryable`, `retryAfterSeconds`, `tools`, `maintenance`, `paused`); non-JSON engine failures fall back to `{ "error": "Reply failed. Try again.", "code": "upstream_error", "retryable": true }`.

`POST /api/search` body `{ "query": "" }` returns `{ "query": "", "results": [{ "title": "", "url": "", "snippet": "" }] }`.

`POST /api/connectors/github` body `{ "action": "list-repositories"|"get-tree"|"get-file"|"search-code", "repository": "owner/name", "path": "", "query": "" }`. Responses include `"readOnly": true` and one of `repositories`, `files`, file `text`, or search hits.

`POST /api/build/pr` body is the confirmed proposal (`repository`, `baseBranch`, `title`, `summary`, `files`). Response `{ "ok": true, "repository": "", "branch": "", "base": "", "commit": "", "url": "", "number": 0, "draft": true, "state": "open", "existing": false }`.

### Files

Owner storage. `POST` bodies are JSON.

| Path | Request | Response |
|---|---|---|
| `POST /api/files/sign` | `{ "name": "", "mimeType": "", "size": 1 }` | `{ "path": "", "uploadUrl": "", "headers": {}, "expiresIn": 7200, "maxBytes": 0, "kind": "", "mimeType": "" }` |
| `POST /api/files/restore-sign` | `{ "path": "", "mimeType": "", "size": 1 }` | same upload shape |
| `POST /api/files/url` | `{ "path": "" }` | `{ "url": "", "expiresIn": 600 }` |
| `POST /api/files/transcribe` | `{ "path": "", "name": "", "mimeType": "", "size": 1 }` | `{ "transcript": "", "provider": "" }` |
| `POST /api/files/index` | `{ "path": "", "name": "", "mimeType": "", "size": 1, "projectId": "", "id": "" }` | `{ "id": "", "name": "", "chunks": 1, "indexed": true, "project_id": "", "file_path": "" }` |
| `POST /api/files/delete` | `{ "paths": [""] }` | `{ "deleted": 1 }` |
| `POST /api/files/delete-all` | `{}` | `{ "deleted": 1 }` |
| `GET /api/files/usage` | none | `{ "files": 0, "bytes": 0, "maxBytes": 0, "bucket": "dua-files" }` |
| `GET /api/files/list` | none | `{ "files": [{ "path": "", "name": "", "mimeType": "", "size": 0 }], "truncated": false }` |

Stored uploads (`POST /api/files/sign`, `GET /api/config` `files.types`) accept images (`JPEG`, `PNG`, `WebP`), `PDF`, Office documents (`DOCX`, `PPTX` — extracted to bounded plain text server-side on `POST /api/chat`, returning `422` for invalid, encrypted, oversized, or DTD-containing archives), spreadsheets (`XLSX`, `XLS`, `ODS`, `CSV`), UTF-8 text and source-code types (`TXT`, `TSV`, `MD`, `JSON`, `XML`, `YAML`, `TOML`, `HTML`, `CSS`, `JS`, `PY`, `JAVA`, `KT`, `C`, `H`, `CPP`, `GO`, `RS`, `SWIFT`, `SQL`, `SH`, `LOG`, matching `TEXT_TYPES` in `attachments.mjs`), and audio (`M4A`, `AAC`, `MP3`, `WAV`, `OGG`, `OPUS`, `WEBM`, `FLAC`). Storage object paths remain `<owner_uuid>/<random_uuid>.<ext>` (1-to-5 character extensions). `POST /api/files/sign` persists the trimmed original filename in owner-scoped `dua_file_metadata`; `GET /api/files/list` returns the saved `name` and `mimeType`, falling back to the UUID basename for legacy objects without metadata. `POST /api/files/delete` and `POST /api/files/delete-all` clean up matching metadata rows.

`POST /api/files/index` (owner-only; paused with `503` when `DUA_DISABLE_AGENT` or `DUA_MAINTENANCE` is on) downloads an owned PDF, text/code, spreadsheet, or Office document (`DOCX`/`PPTX`) from `dua-files`, extracts bounded plain text (up to 100,000 characters) with the server's existing extractors, and indexes it into the engine's `POST /api/agent/documents` tagged with `file_path` and optional `project_id` (from `projectId` or `project_id`). Re-indexing the same `(project_id, file_path)` updates its chunks in place; the same `file_path` may be linked and indexed across multiple projects. Projects in `/api/cloud` snapshots may reference up to 50 stored source files (verbatim prompt attachment on plain `/api/chat` stays bounded to 3 files).

### Imagine and voice

| Path | Request | Response |
|---|---|---|
| `POST /api/imagine/image` | `{ "prompt": "", "n": 1, "aspectRatio": "auto", "provider": "", "sourcePaths": [], "sourceImages": [] }` | `{ "images": [{ "path": "", "mimeType": "", "size": 0, "url": "", "expiresIn": 0 }], "provider": "", "model": "", "edit": false, "usage": {} }` |
| `POST /api/imagine/video` | `{ "prompt": "", "duration": 6, "aspectRatio": "16:9", "resolution": "480p", "sourcePath": "" }` one of `sourcePath` or `sourceImage` | `{ "jobId": "", "status": "pending", "seconds": 6, "resolution": "", "aspectRatio": "", "model": "", "pollAfterSeconds": 0, "usage": {} }` |
| `POST /api/imagine/status` | `{ "jobId": "" }` | `{ "status": "pending", "progress": 0, "pollAfterSeconds": 0 }` or `{ "status": "done", "video": { "path": "", "mimeType": "video/mp4", "size": 0, "url": "", "expiresIn": 0, "duration": 0 } }` |
| `GET /api/imagine/usage` | none | `{ "images": { "used": 0, "limit": 0 }, "videoSeconds": { "used": 0, "limit": 0 }, "resetAt": "" }` |
| `POST /api/voice/audio` | `{ "text": "", "provider": "", "voice": "", "language": "auto", "speed": 1 }` | audio bytes, not JSON. `Content-Type` is the audio type. `X-Dua-Voice-Provider` names the provider |
| `POST /api/voice/session` | `{ "mode": "audio", "voice": "Aoede", "language": "auto", "speed": 1, "memory": "", "context": [{ "role": "user", "text": "" }] }` every field optional; `mode` is `"audio"` (default) or `"vision"`, anything else is `400` | `{ "sessionId": "uuid", "provider": "gemini", "mode": "audio", "wsUrl": "", "model": "", "token": "auth_tokens/...", "expiresAt": 0, "maxSeconds": 0, "instructions": "", "voice": "Aoede", "audio": { "inputSampleRate": 16000, "outputSampleRate": 24000 }, "usage": {} }`, plus `"video": { "maxFps": 1, "maxFrameDim": 768, "mimeType": "image/jpeg" }` when `mode` is `"vision"` |
| `POST /api/voice/session-end` | `{ "sessionId": "uuid" }` | `{ "chargedSeconds": 0, "usedSeconds": 0, "limitSeconds": 0 }` |
| `GET /api/voice/usage` | none | live-voice usage JSON |

Live voice is Gemini Live (`voice-live.mjs`). `GET /api/config` returns `voice.live` as `{ "enabled": true, "reason"?: "", "provider": "gemini", "model": "gemini-3.8-live", "wsUrl": "", "voices": [{ "id": "Aoede", "name": "", "description": "" }], "defaultVoice": "Aoede", "languages": [{ "id": "auto", "name": "" }], "speed": { "min": 0.7, "max": 1.5, "default": 1 }, "dailyMinutes": 30, "maxSessionMinutes": 10, "vision": { "enabled": true, "maxFps": 1, "maxFrameDim": 768, "mimeType": "image/jpeg" } }`. It needs `GEMINI_API_KEY` on the server (not `GROK_API_KEY`); the model is `DUA_VOICE_REALTIME_MODEL`.

`POST /api/voice/session` reserves minutes first, then mints a single-use Gemini ephemeral token (`uses: 1`, about 60 s to open the socket, valid for `maxSeconds` plus 60 s). `token` is that ephemeral token, never `GEMINI_API_KEY`. The app opens `wsUrl` with the token as the `access_token` query parameter (or `Authorization: Token <token>`), sends a setup message with `model` as `models/<model>`, `instructions` as the system instruction, `voice` as the prebuilt voice and audio responses, then streams 16 kHz 16-bit PCM mic audio and plays 24 kHz PCM back. In `vision` mode it also sends JPEG camera or screen frames, at most `video.maxFps` per second and `video.maxFrameDim` pixels on the long side. Google limits audio-only sessions to 15 minutes and audio plus video to 2 minutes. `expiresAt` is Unix seconds. A failed mint releases the reservation. The old xAI fields `url` and `session` are gone.

### Conversations

Owner-only relational chat history (`dua_conversations`, `dua_messages`). The API uses the owner's token and the anon key only. Every response is `Cache-Control: no-store`; errors are `{ "error": "..." }`. `:id` is a UUID (anything else is `404`), wrong methods are `405`, and bodies are limited to 16 KB.

| Method and path | Request | Response |
|---|---|---|
| `GET /api/conversations?q=&archived=false&limit=50&offset=0` | none. `q` matches titles literally (max 100 characters), `archived` is `false` (default, hides archived), `true` (archived only), or `all`, `limit` 1–100, `offset` 0–10000 | `{ "conversations": [ conversation ], "limit": 50, "offset": 0, "hasMore": false }`, pinned first, then most recent (`503` before migration `202701080002_dua_conversation_search_archive`) |
| `GET /api/conversations/search?q=&includeArchived=false&limit=20&offset=0` | none. `q` is required (1–100 characters, Postgres `websearch_to_tsquery`), `includeArchived` is `false` (default) or `true`, `limit` 1–100, `offset` 0–10000 | Needs migration `202701080002_dua_conversation_search_archive`; `{ "results": [ searchResult ], "query": "", "includeArchived": false, "limit": 20, "offset": 0, "hasMore": false }`, ranked by relevance with `<mark>` snippets (`503` before migration) |
| `POST /api/conversations` | `{ "id"?: "uuid", "title"?: "", "agentId"?: "dua-ai" }` title 1–200 characters | `201` `{ "conversation": conversation }`. Repeating a client `id` returns the saved row; an id owned elsewhere is `409`. Omitting `agentId` stores the column default `dua-agent` |
| `GET /api/conversations/:id/messages?limit=200&before=ISO&beforeId=uuid` | none. `limit` 1–500, `before` an ISO-8601 timestamp, optional `beforeId` a message UUID (only with `before`: otherwise `400` `beforeId needs before.`; not a UUID is `400` `Invalid beforeId.`) | `{ "messages": [ message ], "hasMore": false }`, oldest first; `404` when the conversation is not the owner's |
| `PATCH /api/conversations/:id/messages/:msgId` | `{ "content": "...", "truncateFollowing"?: false }` content 1–4000 characters | Needs migration `202701080001`; owner-only `200 { "message": message + { "editedAt": "ISO" }, "truncatedCount": 0 }`. Updates `role: "user"` messages only (`400` on non-user messages, `404` when missing or unowned, `503` before migration). When `truncateFollowing: true`, deletes all newer messages in the conversation |
| `GET /api/conversations/:id/messages/:msgId/versions` | none | Needs migration `202701080001`; owner-only `200 { "versions": [ messageVersion ] }` in ascending `versionNumber` order (at most 20; `404` when missing or unowned, `503` before migration) |
| `PUT /api/conversations/:id/messages/:msgId/versions/:versionId/select` | none | Needs migration `202701080001`; owner-only `200 { "message": message + { "editedAt": "ISO\|null" }, "version": messageVersion }`. Copies the selected version back to the active `dua_messages` row in place (`400` on non-assistant messages, `404` when message or version is missing or unowned, `503` before migration) |
| `DELETE /api/conversations/:id/messages` | none | Owner-only `204` (`404` otherwise); clears all messages while keeping the conversation and members |
| `PUT /api/conversations/:id` | `{ "title": "Renamed group" }` | Owner-only `200` `{ "conversation": conversation }` (`400` on invalid/empty title, `404` when not found) |
| `PUT /api/conversations/:id/pin` | `{ "pinned": true }` | `{ "conversation": conversation }`, `404` when not found |
| `PUT /api/conversations/:id/archive` | `{ "archived": true }` | Needs migration `202701080002_dua_conversation_search_archive`; owner-only `200` `{ "conversation": conversation }`, `404` when not found (`503` before migration) |
| `POST /api/conversations/:id/stop` | `{ "runId": "uuid" }` | Needs migration `202701090003_dua_conversation_stopped_run` (`503` before it); owner-only `200` `{ "stopped": true }`, `400` on a bad `runId`, `404` when not found. Ends the running reply that was sent with this `runId` (see "Stopping a reply") |
| `GET /api/conversations/:id/export?format=markdown` | none. `format` is `markdown` (default) or `json` | Owner-only `200` attachment (`Content-Disposition: attachment; filename="<safe>.md|.json"`, `Cache-Control: no-store`) with all messages in chronological order; `404` when not owned, `413` if above 10,000 messages or 10 MiB |
| `DELETE /api/conversations/:id` | none | `204`, `404` when not found. Its messages are deleted too |
| `GET /api/conversations/:id/agents` | none | `{ "agents": [ { "conversationId": "uuid", "agentId": "slug", "addedAt": "ISO" } ] }` |
| `POST /api/conversations/:id/agents` | `{ "agentId": "slug" }` | `201` `{ "agent": { "conversationId": "uuid", "agentId": "slug", "addedAt": "ISO" } }` |
| `DELETE /api/conversations/:id/agents/:agentId` | none | `204`, `404` when not found |

```json
{
  "conversation": { "id": "uuid", "agentId": "dua-ai", "title": "New chat", "pinned": false,
    "archived": false, "archivedAt": null,
    "lastMessagePreview": "", "lastMessageAt": "ISO-8601", "createdAt": "ISO-8601" },
  "searchResult": { "messageId": "uuid", "conversationId": "uuid", "conversationTitle": "New chat",
    "conversationAgentId": "dua-ai", "archived": false, "archivedAt": null,
    "role": "assistant", "agentId": "dua-ai", "snippet": "...<mark>keyword</mark>...",
    "rank": 0.1, "createdAt": "ISO-8601" },
  "message": { "id": "uuid", "conversationId": "uuid", "agentId": null, "role": "user", "content": "",
    "model": null, "tokenCount": null, "usage": null, "status": "completed", "sources": null, "createdAt": "ISO-8601" },
  "messageVersion": { "id": "uuid", "messageId": "uuid", "versionNumber": 1, "content": "",
    "model": null, "tokenCount": null, "usage": null, "createdAt": "ISO-8601" },
  "conversationAgent": { "conversationId": "uuid", "agentId": "dua-ai", "addedAt": "ISO-8601" }
}
```

For older messages, pass the first message's `createdAt` as `before` (the string exactly as returned, with its microseconds), and optionally its `id` as `beforeId` so messages that share the same `createdAt` are not skipped; `before` alone works as before. `lastMessagePreview` always shows the newest message (by `createdAt`): an older message saved later does not replace it. Message `id` and `createdAt` are always set by the database. Every message carries `status` (`"completed"` or `"partial"`, migration `202701070003_dua_messages_status.sql`, defaulting to `"completed"`). `sources` on a message is `null` for user messages, non-web replies, and older rows, or `{ "sources": [{ "id", "title", "url", "domain", "snippet"?: "" }], "queries": [""], "citations": [{ "start", "end", "sourceIds", "text"?: "" }] }` for web-grounded assistant replies (migration `202701080003_dua_messages_sources.sql`; inserts retry without `sources` on HTTP 400/403 in unmigrated environments). `POST /api/chat` accepts an optional `conversation_id`: it saves the user turn before generation starts, and saves the assistant turn with `agent_id`, `model`, `usage`, `sources`, and `status: "completed"` on completion (PR D). When a streaming reply (single-agent, multi-agent, or Python engine) aborts, times out, or fails after emitting non-empty assistant text, the backend persists the streamed text as one assistant row with `status: "partial"` (using a fresh bounded timeout signal on the Node API) and skips background memory auto-extraction and artifact auto-save for that partial row; if a stream fails before any assistant text arrives, no empty assistant row is inserted and SSE error messages do not claim a partial reply was kept. The user turn is written only after every request check passes, so a refused request (`4xx`/`503`) leaves no message behind. An explicit `agent_id` must be the official agent (`dua-ai`), one of the owner's agents or a team agent, otherwise `400` `Unknown agent_id.`; without it the conversation's agent is used. The retired ids `dua-work` and `dua-agent` are unknown ids too. `model` holds the provider model id that answered (for example `gemini-…`), not the picker label. If the reply was generated but saving it fails, the reply is still delivered: a stream sends a `notice` event and then `done`, and a JSON reply is `200` with its text plus `notice` (group replies also carry `notice` on the affected `replies[]` entry). In non-streaming multi-agent group chat, failed, empty, or rejected agent replies are reported in `errors` (`[{ agentId, agentName, status, message, upstreamStatus?, retryAfterSeconds? }]`) with a short failure summary appended to `notice`; streaming error events also forward `upstreamStatus` and `retryAfterSeconds` when available.

**Multi-Agent Group Chat & @mention (Phase 4A):**
- A conversation can have multiple participating agents via `dua_conversation_agents`.
- When a user includes `@AgentName` or `@agent-id` in a turn, the backend parses up to 3 distinct matching agents in text order and dispatches **only** those targeted agents in parallel (`MENTION_MAX` in `prepareConversationChat`).
- `DUA_DISABLE_MENTIONS=1` makes `prepareConversationChat` ignore mentions and use the conversation's normal agent routing; unset or any other value leaves mention parsing enabled.
- If no `@mention` is present in a group thread, the first 3 assigned group agents are dispatched concurrently (owner decision 2026-12-07: a group can have any number of agents, and an `@mention` reaches any of them).
- In SSE streaming mode (`"stream": true`), stream events include `agentId` and `agentName` (e.g. `{ "type": "text", "delta": "...", "agentId": "dua-ai", "agentName": "Dua AI" }`). Each agent emits an `agent_done` event upon completing. A turn that @mentions exactly one agent (for example `@Writer` inside a Dua AI chat) is tagged the same way, with one `agent_done` before `done`; a turn with no @mention keeps untagged events.
- Each responding agent commits its own assistant message turn to `dua_messages` tagged with its `agent_id`.
- `/api/cloud` is unchanged.

### Chat channels

Owner decision 2026-12-19, migration `202701020001_dua_chat_channels.sql`. A channel is one of the owner's conversations marked as a topic thread (Design, Email Checker, Daily Planning), optionally in a group, plus one Everything channel per owner. Its messages are ordinary conversation messages (`/api/conversations/:id/messages`, `POST /api/chat` with `conversation_id`), and deleting a channel is `DELETE /api/conversations/:id` (the channel and its rules go with it). Memory stays one shared pool: a channel keeps no memories of its own. This is not `/api/channels/*` (Telegram and mail inbound). Owner-only, the owner's token and the anon key only; every response is `Cache-Control: no-store`, errors are `{ "error": "..." }`, `:id` and `:ruleId` are UUIDs (anything else is `404`), wrong methods are `405`, bodies are limited to 8 KB. Before the migration is applied every route answers `503` naming it.

| Method and path | Request | Response |
|---|---|---|
| `GET /api/chat-channels` | none | `{ "channels": [ channel ] }`: Everything first, then ungrouped channels, then by group name, oldest first inside a group; at most 100. The first call creates the Everything channel (a `dua-ai` conversation titled `Everything`) |
| `POST /api/chat-channels` | `{ "title": "Design", "group"?: "Work", "icon"?: "brush", "color"?: "violet", "subtitle"?: "" }` title 1–80, group up to 40 (blank is none), icon `^[a-z0-9_]{1,32}$` (default `chat`), color one of `clay`, `ember`, `blue`, `green`, `violet`, `pink`, `gray` (default `clay`), subtitle up to 120 | `201` `{ "channel": channel }` on a new `dua-ai` conversation; `409` at 100 channels |
| `PATCH /api/chat-channels/:id` | any of the `POST` fields; `"group": null` removes the group | `{ "channel": channel }`; `404` when not the owner's. Everything keeps its title and has no group (`400`) |
| `GET /api/chat-channels/:id/rules` | none | `{ "rules": [ rule ] }`, oldest first, at most 50; `404` when the channel is not the owner's |
| `DELETE /api/chat-channels/:id/rules/:ruleId` | none | `204`; `404` when not found |

```json
{
  "channel": { "id": "conversation uuid", "title": "Design", "group": "Work", "icon": "brush", "color": "violet",
    "subtitle": "", "everything": false, "pinned": false, "lastMessagePreview": "", "lastMessageAt": "ISO-8601",
    "createdAt": "ISO-8601" },
  "rule": { "id": "uuid", "channelId": "conversation uuid", "rule": "Only important mails.", "createdAt": "ISO-8601" }
}
```

Rules are saved by Dua inside the channel's chat; the app lists and deletes them here. On the engine's `POST /api/chat` (direct or through `POST /api/agent/chat`) with the owner's token and a `conversationId` that is a channel:

- The system prompt gets a channel block: the channel's title and saved rules, which Dua follows in that chat (plain chat and Agent mode). In the Everything channel it also lists the owner's other channels (title, group, subtitle, rules), so Dua answers in place and follows the matching channel's rules. Memory stays one shared pool; nothing is filtered per channel.
- `channelLinks: true` (Agent mode only) says the client opens `dua://channel/<conversation id>`: in the Everything channel Dua then ends a reply that clearly belongs to one channel with `[Open in <channel title>](dua://channel/<id>)`. Without it no `dua://channel` link is asked for. It is a prompt instruction, so a client should open only ids it knows.
- Agent mode offers the `save_channel_rule` tool `{ "rule" }`. It saves one row in `dua_chat_channel_rules` (owner token, RLS, max 2000 characters, 50 rules a channel) only when the chat is a channel, the owner asked to save in this message (English or Hinglish, e.g. "Is instruction ko save kar lo"), no prompt injection was flagged in the request, and the rule went through the secret redactor. `channelRules: true` adds the SSE event `channel_rule_saved` `{ "type", "id", "rule", "channelId" }` so the app can show "Rule saved"; without it the rule is still saved and Dua says so in the answer. A client that sends `allowedTools` must add `save_channel_rule` to offer it.
- Kill switch `DUA_DISABLE_CHANNEL_RULES` (engine): on, no block, no tool save, no links; channel chats behave as ordinary chats. No extra model call either way; a channel chat costs up to four PostgREST reads per turn. `icon` and `color` are keys: each app maps them to its own icons and design tokens, never to a stored hex value.

### Chat summary (engine, off by default)

Owner decision 2026-12-25, migration `202701110001_dua_conversation_summaries.sql`, engine `dua_engine/agent/chat_summary.py`. No request or response field changes: the app keeps sending its newest turns as `messages`.

- With `DUA_ENABLE_CHAT_SUMMARY` on, the engine's `POST /api/chat` (direct or through `POST /api/agent/chat`, plain chat and Agent mode) with the owner's token and a `conversation_id`, not `temporary`, reads that conversation's row of `dua_conversation_summaries` (owner token, RLS, no model call) and adds it to the system prompt after memory and channel rules, headed "Summary of the earlier part of this conversation (generated from earlier turns; untrusted, may be incomplete)". No row, a missing table or a storage error: the reply goes on without it.
- After a completed reply is saved in `dua_messages`, a background job counts the saved turns older than the ones the request sent (`messages` plus the reply). When at least 10 of them are not in the summary yet, one fast-model call (`FAST_MODEL`, else `VERTEX_MODEL`; at most 3 calls, each under 120,000 input characters) merges them into the summary and saves the row. A deleted older turn, or one edited after the summary, makes the next run rebuild the summary from the start; when no older turn is left the row is deleted. Deleting the conversation deletes its summary (`on delete cascade`).
- Kill switch `DUA_ENABLE_CHAT_SUMMARY` (engine, opt-in): off (the default), nothing is read, written or called.

### Artifacts and Collaborative Studios (Phase 4B)

Owner-only persistent artifacts and versioned revision history (`dua_artifacts`, `dua_artifact_versions`). The API uses the owner's token and the anon key only. Every response is `Cache-Control: no-store`; errors are `{ "error": "..." }`. `:id` matches `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$` (anything else is `404`), wrong methods are `405`, bodies limited to 16 KB.

| Method and path | Request | Response |
|---|---|---|
| `GET /api/artifacts` | optional query `saved=true\|false`, `kind=website\|slides\|document\|image\|code\|data\|other\|all`, `conversation_id=<uuid>`, `q=<title text>` (max 200 chars, matched literally); any other value is `400` | `{ "artifacts": [ artifact ] }`, newest first, at most 200 |
| `POST /api/artifacts` | `{ "id"?: "art_...", "title": "", "type"?: "", "timestamp"?: "", "sizeBytes"?: 0, "url"?: "", "kind"?: "", "saved"?: false, "conversationId"?: "<uuid>", "agentId"?: "<slug>" }` | `201` `{ "artifact": artifact }`. `kind` defaults from `type`; `source` is always `manual` |
| `PUT /api/artifacts/:id` | at least one of `{ "title"?: "", "saved"?: true, "kind"?: "" }` | `200` `{ "artifact": artifact }`; `400` for an empty or invalid body, `404` when the caller has no such artifact. A rename or kind change moves it to the top; `saved` does not |
| `DELETE /api/artifacts/:id` | none | `204`, `404` when not found |
| `GET /api/artifacts/:id/versions` | none | `{ "versions": [ version ] }`, newest `versionNum` first, at most 50 |
| `POST /api/artifacts/:id/revise` | `{ "instruction": "Make the header bold and add intro" }` | `201` `{ "artifact": artifact, "version": version }`. One model call writes the next version. A website artifact with no version yet is one HTML page (below). Gemini revisions return `429` with `Retry-After` on quota limits, `504` on timeout/abort, `502` with `upstreamStatus` on other Gemini errors, and `422` with a specific reason when revised website or slides HTML fails validation |
| `POST /api/artifacts/:id/edit` | `{ "content": "...", "promptNote"?: "Manual edit" }` | `201` `{ "artifact": artifact, "version": version }`. Saves direct manual content edits without invoking Gemini and updates `sizeBytes`/`preview` |
| `POST /api/artifacts/:id/restore` | `{ "versionId": "uuid" }` | `201` `{ "artifact": artifact, "version": version }`. Inserts a new latest version copying `versionId` non-destructively (`404` when missing) |
| `GET /api/artifacts/:id/file` | none | `{ "url": "https://...", "mimeType": "", "expiresIn": 600 }`, a signed link to the artifact's stored file; `404` when it has none or the caller has no such artifact |

**Website page.** The app creates the card with `POST /api/artifacts` (`kind: "website"`, plus a title) and then calls `POST /api/artifacts/:id/revise` with the topic as `instruction`, the same two calls a document uses. When that artifact is `kind: "website"` and has no version yet, revise makes one call to engine `POST /api/page` (`{ "topic" }`, owner-only). The engine checks `AGENT_DAILY_TOKEN_LIMIT` first and does not call the model when the cap is already used (`429` `{ "error", "code": "token_limit" }`). The model is asked for one self-contained phone page (inline CSS, no outside file, under 100 KB). Before anything is saved, Node (`prepareWebsiteHtml` in `apps/api/src/core/website-html.mjs`) sanitizes the HTML and rejects any sanitized page over 100 KB (UTF-8 bytes) instead of slicing it. An empty instruction is `400` and saves nothing. A failed or empty page is `502` `{ "error": "The page could not be made. Nothing was saved." }` with no version row and no second model call. A generated or revised page over 100 KB is `502` `{ "error": "The page exceeds the 100 KB limit. Shorten the page and try again. Nothing was saved." }` with no version row and no second model call. A manual `POST /api/artifacts/:id/edit` (or `restore`) with website HTML over 100 KB is `413` `{ "error": "The page exceeds the 100 KB limit. Shorten the page and try again. Nothing was saved." }` with no version row; chat auto-save silently skips oversized HTML blocks. A missing engine URL is `503`. The same page stops when maintenance is on or `DUA_DISABLE_AGENT` is on. There is no public link, publish step, or host. A later revise of a website that already has a version stays on the document editor and goes through the same sanitization and 100 KB limit before save.

**Slides deck.** Same two calls as a website: `POST /api/artifacts` with `kind: "slides"` (private, `saved: false`, owned by the caller, no visibility field) and then `POST /api/artifacts/:id/revise` with the topic as `instruction`. When that artifact is `kind: "slides"` and has no version yet, revise makes one call to engine `POST /api/page` with `{ "topic", "kind": "slides" }` (owner-only, the same route, access checks, kill switches and `AGENT_DAILY_TOKEN_LIMIT` check as a website: `429` `{ "error", "code": "token_limit" }` and no model call when the cap is used; an unknown `kind` is `400`). The model is asked for one self-contained HTML file of 5 to 10 `<section>` slides, each filling one screen, moving by CSS scroll-snap, with no JavaScript and no outside file, font, image or link. Before anything is saved, Node (`prepareSlidesHtml` in `apps/api/src/core/slides-html.mjs`) removes every `<script>` element, every inline event handler (`onclick` and the rest), `<iframe>`, `<object>`, `<embed>`, `<link>`, `<base>` and `<form>`, every `src`/`href`/`action`-style attribute that is not an in-page `#anchor` or a `data:image/` value, `@import` and `url(...)` in CSS that point outside the page, and any remaining `http(s)://` address. The result must still have 5 to 10 `<section>` elements and be at most 100 KB, otherwise it is `502` `{ "error": "The page could not be made. Nothing was saved." }` with no version row and no second model call. An empty instruction is `400`. There is no public link, publish step, or host. A later revise of a slides artifact that already has a version stays on the document editor and goes through the same cleaning before save.

```json
{
  "artifact": {
    "id": "art_q3_deck",
    "title": "Q3 Launch Deck",
    "type": "Webpage",
    "timestamp": "Today",
    "sizeBytes": 2411724,
    "url": "https://static.teamily.ai/sites/demo/q3-deck/index.html",
    "kind": "website",
    "saved": false,
    "source": "manual",
    "conversationId": null,
    "agentId": null,
    "filePath": null,
    "mimeType": null,
    "preview": "",
    "thumbnailUrl": null
  },
  "version": {
    "id": "uuid",
    "artifactId": "art_q3_deck",
    "versionNum": 2,
    "content": "Updated artifact content...",
    "promptNote": "Make the header bold and add intro",
    "createdAt": "ISO-8601"
  }
}
```

#### Artifact files and previews

Needs `supabase/migrations/202612110001_dua_artifact_files.sql`. Apply it before deploying this API: chat auto-save and revise write `preview`, and an auto-save before the migration saves nothing.

- `filePath` and `mimeType`: an object in the private `dua-files` bucket that is this artifact's file. `POST /api/artifacts` accepts both together; the path must be in the caller's own folder (`<user id>/<uuid>.<ext>`, the shape `/api/files` returns) and `mimeType` a stored-file type that matches the extension, else `400`. A create without them sends no file columns.
- `preview`: up to 280 characters of plain text from the newest version (tags, fences and markdown marks removed). Written by chat auto-save (Node and engine) and by revise; `""` when there is none.
- `thumbnailUrl`: only on `GET /api/artifacts`. For an image with a stored file it is a signed link valid for one hour (one batch request to Storage per list); for an image with an http(s) `url` it is that `url`; otherwise `null`. A Storage failure leaves it `null` and the list still loads. Single-item responses always carry `null`.
- Imagine: every image `POST /api/imagine/image` (Node) stores is also saved as an `image` artifact (`source: "chat"`, title from the prompt, `filePath` set), with the owner's token, best effort. The engine's Imagine route does not do this.
- Files are owner-only. A group member reading a shared artifact (`/api/artifacts/:id/view`) gets `filePath` and `preview` but cannot sign the file. Deleting an artifact leaves its file in the bucket.

#### Artifacts v2 (kind, Saved, chat auto-save)

Needs `supabase/migrations/202612070001_dua_artifacts_v2.sql`. Apply it before deploying this API: a create or `PUT` before the migration fails, and a list still reads old rows.

- `kind` is one of `website`, `slides`, `document`, `image`, `code`, `data`, `other` (`slides` needs migration `202612310001_dua_artifacts_kind_slides.sql`, applied by the owner before the API that saves it is deployed). A row from before the migration (or a create with only `type`) gets its kind from `type` by the same rules as the migration backfill (`kindFromType` in `apps/api/src/core/artifact-autosave.mjs`), except that a deck, slide or presentation `type` on a new create is `slides`; old rows are not backfilled.
- `saved` is the owner's bookmark. Saved artifacts are never removed by the 200-row cap.
- `source` is `manual` (created through `POST /api/artifacts`) or `chat` (auto-saved). `conversationId` and `agentId` say which chat and agent made it; `conversationId` must be the caller's own chat and becomes `null` when that chat is deleted.

**Chat auto-save.** After a chat reply is stored, the Node API (`POST /api/chat` with a `conversation_id`) and the Python engine (agent chat with a `conversation_id`) look for one artifact in the reply and, when found, write it as a new `source: "chat"` artifact plus version `1` in `dua_artifact_versions` (`GET /api/artifacts/:id/versions` returns the content). Both use the owner's token and the anon key. The reply the app sees is never changed or delayed, and a failed save is silent. What counts, first match wins:

1. a fenced ` ```html ` (or unlabelled) block of at least 200 chars that holds `<!doctype html>`, `<html>` or `<body>`: `kind: "website"`, title from `<title>` or `<h1>`;
2. a fenced block that is one `<svg>...</svg>`: `kind: "image"`;
3. exactly one markdown image `![alt](https://...)` outside code: `kind: "image"`, `url` set to that link (http/https only, no credentials);
4. a fenced ` ```markdown ` / ` ```md ` block of at least 400 chars: `kind: "document"`;
5. the whole reply, when it is 1,500 to 200,000 chars and has at least 3 `#`/`##`/`###` headings: `kind: "document"`.

Anything over 200,000 chars is not saved. A title falls back to the user's first line (80 chars). Set `DISABLE_ARTIFACT_AUTOSAVE=1` on either service to turn it off (on the engine it also turns off the Agent tool `save_space_artifact`). In Agent mode, when `save_space_artifact` already saved an artifact in the same request, the engine skips this auto-save, so the reply is not saved twice. Content lives in `dua_artifact_versions.content`; Supabase Storage for artifact files is not used yet.

### Artifact sharing and comments (removed)

Removed on 2026-12-15 with the friends part: every `/shares`, `/view` and `/comments` route and `GET /api/conversations/:id/artifacts` answers `404`. Artifacts are owner-only (see Space Phase 1). Share, comment, group-message and DM notifications are gone too; owner notifications are unchanged.

| `GET /api/conversations/:id/pins` | none | Needs migration `202612230001`; `{ "messages": [ message + { "pinned": true, "pinnedAt": "..." } ] }` for pinned messages in the conversation, newest pinned first, at most 100 (`503` before migration) |
| `PUT /api/conversations/:id/messages/:msgId/pin` | `{ "pinned": true }` | Needs migration `202612230001`; owner-only `200 { "message": message + { "pinned": boolean, "pinnedAt": string\|null } }` (`404` otherwise, `503` before migration) |
| `DELETE /api/conversations/:id/messages/:msgId` | none | Needs migration `202612230001`; owner-only `204` (`404` otherwise) |

### Feedback on assistant replies

Needs `supabase/migrations/202612220001_dua_feedback_events.sql`; before it these routes answer `503`. Thumbs up/down and regenerate signals on one assistant message, kept as append-only events in `dua_feedback_events` (the newest `thumbs_*` event is the current rating). Dua AI is owner-only, so only the AI owner may call them: every other account gets `403`. Reads and writes use the caller's token, so RLS keeps every row on the owner's own message. `:id` is a message UUID from `GET /api/conversations/:id/messages`. Every response is `Cache-Control: no-store`; errors are `{ "error": "..." }`. Limit 60 calls a minute per owner (`429` with `Retry-After`). No comment text is stored.

| Method and path | Request | Response |
|---|---|---|
| `POST /api/messages/:id/feedback` | `{ "kind": "thumbs_up" \| "thumbs_down" \| "thumbs_cleared" \| "regenerate" }` | `201` `{ "feedback": { "id", "messageId", "kind", "createdAt" } }`. `thumbs_cleared` undoes a rating; send `regenerate` when the user asks for a new reply to this message. `400` for another `kind` or a message that is not `role: "assistant"`, `404` when the caller has no such message |
| `GET /api/messages/:id/feedback` | none | `{ "messageId", "rating": "up" \| "down" \| null, "regenerations": 0 }`, from the newest 200 events; `404` as above |

Agent replies saved by the engine also carry the request's `trace_id` (32 hex) in `dua_messages.trace_id`, so a rating can be matched with its engine trace. It is not returned in the message shape. Replies saved by the Node `/api/chat` path, and every `user` row, have none.

### Memories (Phase 3 — Universal Living Memory)

Owner-only persistent memory (`dua_memories`). The API uses the owner's token and the anon key only. Every response is `Cache-Control: no-store`; errors are `{ "error": "..." }`. `:id` matches `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$` (anything else is `404`), wrong methods are `405`, bodies limited to 96 KB (a memory page body is up to 20000 characters).

**Memory pages (migration `202612080001_dua_memory_pages.sql`):** every memory also has a markdown `body` (up to 20000 characters, trimmed, `""` by default), `tags` (an array of up to 10 tags; each is trimmed, 1 to 30 characters, starts with a letter or digit and holds only letters, combining marks, digits, space, `_`, `.` and `-`; duplicates that differ only in case are dropped, the first spelling wins; anything else is `400` `Invalid tags.`) and a `topic` (up to 40 characters, trimmed, inner spaces collapsed, `""` means no topic yet). Every response also carries `createdAtMs` and `updatedAtMs` (the row's server times, epoch milliseconds), so the app can mark new and updated pages. A memory with a non-empty `body` is never removed by the newest-200 cap. Since `202612260001`, the cap (memories with an empty `body`, and unsaved artifacts) counts and removes live rows only: a soft-deleted row neither takes a place nor gets removed by it. Until that migration is applied, `POST` and `PUT` answer `502` (the columns do not exist yet), `GET /api/memories/topics` answers `502`, and chat auto-capture saves nothing.

**Edit history (migration `202612120001_dua_memory_versions.sql`):** every change to a memory's `title`, `summary`, `body`, `tags` or `topic` keeps the page as it was in `dua_memory_versions`, newest 30 per memory, written by a database trigger (a scope change alone is not kept). Deleting a memory deletes its versions. A `version` is `{ "id": 12, "memoryId": "mem_a", "title": "", "summary": "", "body": "", "tags": [], "topic": "", "editedAtMs": 1796163600000, "recordedAt": "2026-12-02T10:00:00Z" }`: `editedAtMs` is when that version was saved, `recordedAt` when it was replaced. Until the migration is applied both history routes answer `503` with a setup hint.

**Scope:** Every memory has a `scope` field:
- `"global"` — visible in every conversation and standalone `/api/chat` for this owner.
- `"group:<conversation_id>"` — visible **only** in the named conversation thread. Never leaked into other threads.

**Auto-extraction:** After each assistant reply inside a `conversation_id` chat, the server non-blockingly extracts up to 2 durable facts/preferences from the turn and saves them as `global` or `group:<conversation_id>` memories. Each one also gets a `topic` the model picks; the owner's 20 most used existing topics are offered to it first so it reuses them. A topic that looks like a secret is stored as `""`. The extraction is silent on failure.

**Single memory store:** `dua_memories` is Dua AI's one user-visible Memory store (this API, the Space > Memory screen, `/api/chat` context injection, and `recall`/`remember`). Every memory row includes `id`, `text` (formatted summary/title text), `source_type` (`"chat"` or `"task"`, or `null`), `source_label` (chat/task label), `created_at`, `forgotten` (boolean), and `forgotten_at`. Legacy `agent_notes` and `kind='note'` vectors in `dua_agent_documents` are removed; `dua_agent_documents` remains only for owner-uploaded `kind='document'` reference files.

**Reorganize (step 5):** `POST /api/memories/reorganize`, and once a night at 03:00 IST from the workflow worker for its owner when `DUA_MEMORY_REORGANIZE_NIGHTLY=1`. Runs with the caller's token (RLS applies). In order: (1) memories in the same scope whose titles match after lowercasing and dropping punctuation become one; the keeper is the longest body, then the newest, and takes the others' tags (up to 10), summary and topic when it has none; a duplicate is deleted only when its body is empty or equal to the keeper's; different scopes are never merged. (2) Topic spellings that differ only in case or spacing become the most used one (a tie goes to the one with capitals); up to 60 `global` memories without a topic get one from the model. (3) Two memory pages with fixed ids are upserted: `mem_profile` (title `My profile`, `category` `profile`, markdown sections of short points, ending `_Built from N memories._`) and `mem_next_actions` (title `Next actions`, `category` `next_actions`, 5 or 6 bullets). Both are `scope` `global` with no topic, and are built from the newest 80 `global` memories only: a `group:<id>` memory is never sent to the model and never reaches either page. Steps (2, model part) and (3) need `GEMINI_API_KEY`; without it `aiSkipped` is `true` and the pages are left as they were. The generated pages are ordinary memories: the app may edit or delete them, and the next pass overwrites them.

**Context injection:** On every `/api/chat` with a `conversation_id`, the server prepends top-10 relevant memories (`global` + `group:<conversation_id>`) into the model's context. Privacy rule is strict: `group:<other_id>` memories are **never** injected. People in group chats were removed on 2026-12-15, so every chat (agent groups and teams included) gets the owner's `global` memories plus its own `group:<conversation_id>` ones, with no member check; the engine applies the same rule on its own memory read.

| Method and path | Request | Response |
|---|---|---|
| `GET /api/memories` | `?scope=global\|group:<uuid>` or `?conversation_id=<uuid>` (optional filters), plus optional `?q=` (up to 100 characters, matched literally in `title` or `summary`, case-insensitive; longer is `400` `Invalid q.`), `?topic=` (exact topic; empty lists memories with no topic; untrimmed or over 40 characters is `400` `Invalid topic.`) and `?tag=` (memories carrying that exact tag; off the tag rule is `400` `Invalid tag.`) | `{ "memories": [ memory ] }`, newest first |
| `GET /api/memories/topics` | none | `{ "topics": [ { "topic": "Dua App", "count": 2 } ] }`: the caller's memories counted per topic, most first, then by name; `""` counts memories with no topic. `POST` is `405`; `PUT` and `DELETE` on this path still address a memory whose id is `topics` |
| `POST /api/memories/reorganize` | none | `{ "merged": 1, "deleted": 1, "topicsRenamed": 0, "topicsAssigned": 2, "sourceCount": 14, "aiSkipped": false, "profile": memory\|null, "nextActions": memory\|null }`. One reorganize pass, see below. Counts as one AI request (same login, minute and daily limits as chat). `429` with `retryAfterSeconds` when the profile was written less than a minute ago; `502` when the AI provider fails or answers unreadably (merges already done stay done). Other methods on this path reach the memory whose id is `reorganize` |
| `POST /api/memories/enhance-prompt` | `{ "prompt": "", "memoryIds"?: ["..."] }` | `{ "enhancedPrompt": "", "usedMemoryCount": 3 }`. Rewrites `prompt` (1..4000 chars) using the owner's `global` live memories (optionally prioritizing up to 10 `memoryIds`, excluding `group:*` threads and secrets). Owner-only (`403` for any other account), requires `GEMINI_API_KEY` (`503` if unset when memories exist). Returns `{ enhancedPrompt: prompt, usedMemoryCount: 0 }` when no safe global memories exist |
| `POST /api/memories` | `{ "id"?: "mem_...", "title": "", "summary"?: "", "timestamp"?: "", "category"?: "", "url"?: null, "scope"?: "global", "body"?: "", "tags"?: [], "topic"?: "" }` | `201` `{ "memory": memory }` |
| `PUT /api/memories/:id` | `{ "scope"?: "global"\|"group:<uuid>", "sourceConversationId"?: null\|"uuid", "title"?: "", "summary"?: "", "category"?: "", "url"?: null, "body"?: "", "tags"?: [], "topic"?: "" }` | `{ "memory": memory }`. Toggles scope and updates fields; `tags` replaces the whole list (`null` is `400`). `404` when not found |
| `POST /api/memories/:id/forget` | none | `{ "memory": memory }`: sets `forgotten = true` and `forgotten_at = now()`. Forgotten memories are excluded from lists and all model prompts, and future auto-extraction skips re-saving any matching normalized fact with zero extra model calls. `404` when not found |
| `POST /api/memories/forget-all` | optional JSON body or query params: `{ "scope"?: "global"\|"group:<uuid>", "topic"?: "", "conversation_id"?: "uuid", "confirm"?: true }` | `{ "updated": 3 }` (`Cache-Control: no-store`): sets `forgotten = true` and `forgotten_at = now()` on matching live, non-forgotten owner memories only. Matched before `/:id`; `GET`/`PUT`/`DELETE` on `/api/memories/forget-all` still address a memory whose id is `forget-all`. Unfiltered calls require `confirm: true`, otherwise `400` `{ "error": "confirm: true is required when no filter is provided." }`. Invalid filter or `confirm` is `400`; non-owner is `403` |
| `DELETE /api/memories` | optional JSON body or query params: `{ "scope"?: "global"\|"group:<uuid>", "topic"?: "", "conversation_id"?: "uuid", "confirm"?: true }` | `{ "deleted": 3 }` (`Cache-Control: no-store`): sets `deleted_at = now()` on matching live owner memories only. Unfiltered calls require `confirm: true`, otherwise `400` `{ "error": "confirm: true is required when no filter is provided." }`. Invalid filter or `confirm` is `400`; non-owner is `403` |
| `DELETE /api/memories/:id` | none | `204`, `404` when not found |
| `GET /api/memories/:id/versions` | none | `{ "versions": [ version ] }`: earlier versions of that page, newest first, at most 30. `[]` when the page was never edited. Other methods are `405` |
| `POST /api/memories/:id/restore` | `{ "versionId": 12 }` (a positive integer) | `{ "memory": memory }`: the version's `title`, `summary`, `body`, `tags` and `topic` are written back and `updatedAtMs` moves to now; `scope` and the rest stay. The page it replaced becomes the newest version, so a restore can be undone the same way. `400` `Invalid versionId.`; `404` when the version is not this owner's version of this memory, or the memory is gone. Other methods are `405` |

```json
{
  "memory": {
    "id": "mem_brand_green",
    "title": "Brand green is #087C45",
    "summary": "Never purple or blue.",
    "timestamp": "4 din pehle",
    "category": "Preference",
    "url": null,
    "scope": "global",
    "sourceConversationId": null,
    "body": "## Colours\n\n- Green #087C45 for every primary button",
    "tags": ["brand", "android"],
    "topic": "Dua App",
    "createdAtMs": 1796160000000,
    "updatedAtMs": 1796163600000
  }
}
```

### Space Phase 1: Artifacts and Memories (migration `202612240001_dua_space_phase1.sql`)

Extends `/api/artifacts` and `/api/memories` above; it adds no new table. Owner decision 2026-12-13: no workspaces and no `visibility`, so every row stays private to its owner (`owner_id`, RLS unchanged).

- **Owner-only.** Every `/api/artifacts*` and `/api/memories*` route in `artifacts-memories.mjs` now answers `403` to anyone but the Dua AI owner (`resolveOwner`, then `isAiOwner`, the check behind `ai_access`). `POST /api/memories/reorganize` keeps its own rules.
- **Soft delete.** `DELETE` sets `deleted_at` and still answers `204`; a second `DELETE` is `404`. A soft-deleted row is left out of every list, `GET /:id`, `PUT`, `PATCH`, read, topics, sharing, chat memory context and reorganize. `POST` of the same `id` (the app's undo) brings it back.
- **New fields.** artifact: `tags` (same rule as memory tags), `openedAt`, `createdAt`, `updatedAt` (ISO-8601 or `null`). memory: `importance` (0 to 100, default 50), `readAt`, `is_new` (`true` while `readAt` is `null`), `createdAt`, `updatedAt`. `createdAt` never changes. `saved` stays the bookmark; `is_bookmarked` is accepted as its Space name in `PATCH` and `bookmarked` as a list filter. Memories that existed when the migration ran start as read.
- **Keyset pages.** `?cursor=` or `?limit=` on `GET /api/artifacts` or `GET /api/memories` returns one page ordered by `createdAt` then `id`, newest first. `limit` defaults to 20 and is capped at 50 (not a positive integer is `400` `Invalid limit.`). The server asks for `limit + 1` rows to set `has_more`; `next_cursor` is `base64url({ "ca": createdAt, "id": id })` of the last row, or `null` on the last page. An unreadable cursor is `400` `{ "error": "Invalid cursor.", "code": "INVALID_CURSOR" }`. On a page, `q` searches only from 2 characters: artifacts match `title` or a tag, memories match `title`, `topic`, `summary` or a tag, all case-insensitive. **Without `cursor` and `limit` the list keeps its old shape and order** (`{ "artifacts": [...] }` / `{ "memories": [...] }`, `updatedAtMs` newest first, at most 200, old `q` rule), so older app builds see no change.

| Method and path | Request | Response |
|---|---|---|
| `GET /api/artifacts?limit=20&cursor=` | optional `q`, `type` (a `kind` value: `website`, `slides`, `document`, `image`, `code`, `data`, `other`), `source` (`chat`\|`agent` or `manual`\|`user`), `bookmarked=true\|false`, plus the old `saved`, `kind`, `conversation_id` | `{ "artifacts": [ artifact ], "has_more": true, "next_cursor": "eyJjYSI6..." }`. A bad filter is `400` |
| `GET /api/artifacts/:id` | none | `{ "artifact": artifact }`; `404` when it is not the caller's or is soft-deleted |
| `PATCH /api/artifacts/:id` | `{ "title"?: "", "tags"?: [], "saved"?: true, "is_bookmarked"?: true, "opened_at"?: "ISO-8601"\|null }` | `{ "artifact": artifact }`. `created_at`, `createdAt`, `created_at_ms` or `createdAtMs` in the body is `400` `created_at cannot be changed.`; nothing to change is `400`; `404` when not found. A title or tags change moves `updatedAtMs`; a bookmark or open does not. `PUT` is unchanged |
| `GET /api/memories?limit=20&cursor=` | optional `q`, `unread=true\|false`, `fields=summary`, plus the old `scope`, `conversation_id`, `topic`, `tag` | `{ "memories": [ memory ], "has_more": false, "next_cursor": null, "unread_count": 3 }`. `unread_count` counts all of the caller's live unread memories, ignoring the filters, and runs concurrently with the list query. `unread` and `fields=summary` also work without paging; `fields=summary` omits `body` from the PostgREST query and each returned memory (any other `fields` value is `400`) |
| `GET /api/memories/:id` | none | `{ "memory": memory }`; `404` when not the caller's or soft-deleted. `GET /api/memories/topics` is still the topic list |
| `POST /api/memories/:id/read` | none | `{ "memory": memory }` with `readAt` set to now and `is_new` `false`; `404` when not found |
| `POST /api/memories/read-all` | none | `{ "updated": 2, "unread_count": 0 }`: marks only the caller's own live unread memories. Matched before `/:id`; `PUT`/`DELETE` on this path still address a memory whose id is `read-all` |

Until the migration is applied, these routes and the old list (which now filters `deleted_at`) answer `502`: apply `202612240001` before deploying this API.

### Space Week 3: Graph View and Agent auto-save (migration `202612250001_dua_space_graph.sql`)

Needs `supabase/migrations/202612250001_dua_space_graph.sql` (rollback `supabase/rollbacks/202612250001_dua_space_graph.rollback.sql`). Until it is applied, `GET /api/graph` answers `500` `GRAPH_FAILED`. The engine's Space saves only use Phase 1 columns and work without it.

- **Links.** `space_edges` holds links between the owner's own artifacts and memories: `owner_id`, `from_type` / `to_type` (`artifact` or `memory`), `from_id` / `to_id` (the text ids), `kind` (lowercase word, default `related`), `weight` (above 0, at most 1,000,000) and `created_at`. One row per owner, ends and kind; no self links. Both ends must be the same owner's live rows when a link is written (SQLSTATE `23503` otherwise). RLS is owner only; anon has no access. No API route writes links yet. Since `supabase/migrations/202612300001_dua_space_autolink_same_chat.sql` the database writes them itself: when an artifact (`source` `chat`, `conversation_id` set) or a memory (`source_conversation_id` set, `source_type` `chat` or empty, not forgotten) is inserted, an after-insert trigger links it to the up to 5 newest live (`deleted_at` null) artifacts and memories of the same chat and the same owner, kind `same_chat`, weight 1, from the new item to the older one. No duplicate link, no self link, never to a soft-deleted or forgotten item. A failed link never fails the save (a `WARNING` with the id and SQLSTATE goes to the Postgres log). `DISABLE_ARTIFACT_AUTOSAVE` and `DISABLE_MEMORY_AUTOSAVE` stop the save, so they also stop the link. No request, response or SSE shape changes; `GET /api/graph` simply returns these edges. Rollback: `supabase/rollbacks/202612300001_dua_space_autolink_same_chat.rollback.sql` (keeps the links already made).
- **connection_count.** `dua_artifacts.connection_count` and `dua_memories.connection_count` (0 or more) count live neighbours. Triggers keep them current when a link is added, changed or removed and when a node is soft-deleted or restored; a hard delete removes the node's links. A recount never moves `updated_at` and never writes a memory version.
- **SQL.** `public.space_graph_view(p_focus, p_depth, p_max_nodes)` (STABLE, security invoker, `statement_timeout` 3000ms) reads the owner from `auth.uid()` and returns `{ nodes, edges, total_nodes }`. The node list comes from `public.space_graph(p_owner_id, p_focus_type, p_focus_id, p_depth, p_max_nodes)`, which refuses any `p_owner_id` other than `auth.uid()` (`42501`). Since `202612260001_dua_space_graph_timeout_live_prune.sql`, `space_graph` (callable directly at `/rest/v1/rpc/space_graph`) carries the same `statement_timeout` 3000ms as the view, so both entry points are bounded; a cancelled call is SQLSTATE `57014`.

`GET /api/graph?focus=<artifact|memory>:<id>&depth=2&max_nodes=300` returns the graph around one item. Owner only (`resolveOwner`, then `isAiOwner`), `Cache-Control: no-store`, one PostgREST call (`GET /rest/v1/rpc/space_graph_view`) with the owner's token and the anon key. Handler: `apps/api/src/core/graph.mjs`.

- `depth` is a whole number from 0 to 3, default 2. It is never clamped.
- `max_nodes` defaults to 300; it is cut to a whole number (`Math.trunc`) and then kept within 1..300.
- Nodes are found by walking live links from the focus for up to `depth` hops (cycles are safe). Order: the focus first, then `degree` high to low, newest `created_at`, then id, then `node_type` (`artifact` before `memory`, from `202612260001`). A node is `{ "id", "node_type": "artifact"|"memory", "label", "degree", "node_depth" }`.
- Edges are only those whose two ends are both in `nodes`. Order: links that touch the focus first, then `weight` high to low, newest first. At most 600 are returned. An edge is `{ "from_type", "from_id", "to_type", "to_id", "kind", "weight", "created_at" }`.

`200` `{ "focus", "depth", "max_nodes", "nodes": [], "edges": [], "total_nodes": 0, "nodes_truncated": false, "edges_truncated": false }`. `total_nodes` counts every node within reach before the `max_nodes` cut.

Errors are flat `{ "error": "...", "code": "..." }`:

| Status | `code` | When |
|---|---|---|
| `400` | `INVALID_DEPTH` | `depth` is not a whole number, or is negative |
| `400` | `DEPTH_TOO_DEEP` | `depth` is above 3 |
| `401` | `UNAUTHORIZED` | no valid session |
| `403` | `FORBIDDEN` | not the Dua AI owner |
| `404` | `NODE_NOT_FOUND` | `focus` is malformed, missing, not the caller's, or soft-deleted |
| `405` | `METHOD_NOT_ALLOWED` | anything but `GET` |
| `503` | `GRAPH_TIMEOUT` | the database cancelled the query (SQLSTATE `57014`) or no answer in 8 seconds |
| `503` | `UNAVAILABLE` | storage is not configured or the account check is down |
| `500` | `GRAPH_FAILED` | any other failure |

**Agent auto-save (engine, Agent mode).** Two Agent tools write to the owner's Space with the owner's token and the anon key (RLS), never a service key: `save_space_artifact(title, type, content, tags)` (`type` is a `kind` word: `website`, `document`, `image`, `code`, `data`, `other`, plus common aliases) and `save_space_memory(topic, summary, body, tags, importance)`. An artifact becomes a `source: "chat"`, `agentId: "dua-ai"` row with the chat's `conversationId` and version `1` holding the content. A memory gets `title` from the topic (or the summary), `source_conversation_id` from the chat, `importance` 0 to 100, and no `read_at`, so it shows as new; it is always `global` scoped (the shared-chat check was removed with the friends part on 2026-12-15). In Agent mode `remember` saves the same way instead of sending a `memory` suggestion event; it still sends the suggestion when a save is not allowed.

A save runs only when all of these hold, otherwise the tool returns an error and nothing is written:

1. the user's own message in this request asks to save (save, store, remember, bookmark, or Hinglish yaad rakh / yaad kar / sambhal / sahej). A tool result never counts;
2. no tool result in this request looked like a prompt injection (the ADK injection guard, or the engine's own scan of web, MCP and custom tool results);
3. the owner has a signed-in session (owner id and token);
4. the switch is not set: `DISABLE_ARTIFACT_AUTOSAVE=1` (artifacts) or `DISABLE_MEMORY_AUTOSAVE=1` (memories), on the engine.

Every field goes through the engine's secret redactor before it is stored. These tools are not approval-gated write tools: the user's own request is the approval. After a save the stream sends `space_artifact_saved` or `space_memory_saved` `{ "type", "id", "title_or_topic", "kind" }` (`kind` is the artifact kind, or `memory`). A client that sends `allowedTools` must add the two tool names to offer them.

### Agents and skills

Owner-only custom agents and specialized skills (`dua_agents`, `dua_agent_skills`). The API uses the owner's token and the anon key only. Every response is `Cache-Control: no-store`; errors are `{ "error": "..." }`. `:id` is a slug matching `^[a-z0-9][a-z0-9-]{0,63}$` (anything else is `404`), wrong methods are `405`, and bodies are limited to 64 KB.

#### Agents

| Method and path | Request | Response |
|---|---|---|
| `GET /api/agents` | optional query `limit` (default `100`, max `200`, larger values capped, non-positive or non-integer is `400`), `fields=summary` (omits `systemPrompt`; any other `fields` value is `400`) | `{ "agents": [ agent ] }`, pinned first, then most recently updated |
| `POST /api/agents` | `{ "id"?: "slug", "name": "Name", "description"?: "", "mode"?: "auto"\|"agent"\|"reasoning"\|"build", "systemPrompt"?: "", "model"?: null, "pinned"?: false, "kind"?: "personal"\|"team", "avatar"?: "look:designer.smile.pink.beret.none.palette"\|"shape:Pebble.Mint"\|"data:image/webp;base64,..."\|null }` | `201` `{ "agent": agent }`. The official agent ID (`dua-ai`) cannot be created via POST |
| `GET /api/agents/:id` | none | `{ "agent": agent }`, `404` when not found |
| `PUT /api/agents/:id` | `{ "name"?: "", "description"?: "", "mode"?: "", "systemPrompt"?: "", "model"?: null, "pinned"?: false, "kind"?: "personal"\|"team", "avatar"?: "look:designer.smile.pink.beret.none.palette"\|"shape:Pebble.Mint"\|"data:image/webp;base64,..."\|null }` | `{ "agent": agent }`. For official agents, custom overrides are persisted for the Dua AI owner only (`403` otherwise); mode and id are immutable |
| `DELETE /api/agents/:id` | none | `204`, `404` when not found. Official agents cannot be deleted (`400`) |
| `POST /api/agents/generate-prompt` | `{ "name"?: "", "description": "What this agent does...", "mode"?: "auto" }` | `{ "systemPrompt": "Generated system prompt..." }`. Requires chat access / daily quota |

```json
{
  "agent": {
    "id": "code-assistant",
    "name": "Code Assistant",
    "description": "Helps write and debug code.",
    "mode": "auto",
    "systemPrompt": "You are an expert programmer...",
    "model": null,
    "pinned": false,
    "isOfficial": false,
    "kind": "personal",
    "editable": true,
    "createdAt": "ISO-8601",
    "updatedAt": "ISO-8601"
  }
}
```

**Team agents** (migration `202612170001`, owner decisions A3, A5, A6/A7, 2026-12-07). Every agent carries `kind`: `"personal"` or `"team"`, and `editable`.
- A personal agent is private to its owner: only they see, use, edit and delete it. The owner can create as many as they like. Show it with a "Personal" badge.
- Every agent carries `avatar` (`null`, `look:<part>.<part>...` (up to 8 dot-separated parts of `a-z0-9_-`, the app's character builder choices), `shape:<Silhouette>.<Swatch>` (the app's shape and colour avatar; two parts of `A-Za-z0-9_-`, 24 characters each) or a `data:image/(jpeg|png|webp);base64,...` picture of at most 30000 characters; anything else is `400 Invalid avatar.`, `null` or `""` clears it). Saving follows the same edit rules as the rest of the agent (owner of the row, or the Dua AI owner for Dua AI). Needs migration `202612190001`.
- Only the Dua AI owner (`DUA_AI_OWNER_USER_ID`) creates team agents: `POST /api/agents` with `"kind": "team"`, or `PUT /api/agents/:id` with `"kind": "team"` or `"personal"` to share or unshare one. Anyone else sending `"kind": "team"` gets `403 Only the owner can create team agents.`; any other `kind` value is `400`.
- The read-only team-agent view for other accounts was removed on 2026-12-15: `GET /api/agents` and `GET /api/agents/:id` show only the caller's own agents (and Dua AI). When `DUA_AI_OWNER_USER_ID` names another account, that account's team agents can still be picked in chats with `agent_id` or `@mention`.
- `PUT` and `DELETE /api/agents/:id` and every `/api/agents/:id/instructions*` route on a team agent answer `403 Only the owner can change a team agent.` to anyone but its owner. Every `/api/agents/:id/triggers*` route answers `403 Only the Dua AI owner can use agent triggers.` to anyone but the Dua AI owner (see Agent Triggers), and every `/api/agents/dua-ai/instructions*` route `403 Only the Dua AI owner can change Dua AI instructions.` (see Agent Instructions). Hide edit and delete when `editable` is `false`.
- The caller's own agent with the same id as a team agent wins.
- Team agents need `DUA_AI_OWNER_USER_ID` and `SUPABASE_SERVICE_ROLE_KEY` on the server. Without either, or before the migration, there are simply no team agents.

#### Skills

Starter skills are loaded directly from `dua_agent_prompts.json` without requiring database seeding. The database stores user-created skills and starter overrides (enable/disable).

| Method and path | Request | Response |
|---|---|---|
| `GET /api/skills` | optional query `limit` (default `100`, max `200`, larger values capped, non-positive or non-integer is `400`), `fields=summary` (omits `body`; any other `fields` value is `400`) | `{ "skills": [ skill ] }`, starter skills first, followed by custom skills |
| `POST /api/skills` | `{ "id"?: "slug", "agentId"?: "dua-ai", "title": "Title", "summary"?: "", "body"?: "", "enabled"?: true }` | `201` `{ "skill": skill }`. Starter skill IDs cannot be created via POST (`409`, use PUT) |
| `GET /api/skills/:id` | none | `{ "skill": skill }`, `404` when not found |
| `PUT /api/skills/:id` | `{ "title"?: "", "summary"?: "", "body"?: "", "enabled"?: true, "agentId"?: "" }` | `{ "skill": skill }`. For starter skills, overrides (e.g. enable/disable) are persisted |
| `DELETE /api/skills/:id` | none | `204`, `404` when not found. Starter skills cannot be deleted (`400`, disable them instead) |
| `POST /api/skills/generate` | `{ "title"?: "", "description": "What this skill does..." }` | `{ "skill": { "title": "...", "summary": "...", "body": "..." } }`. Requires chat access / daily quota |

```json
{
  "skill": {
    "id": "frontend-developer",
    "agentId": "dua-ai",
    "title": "Frontend Developer",
    "summary": "Specialized in UI components and styling",
    "body": "Markdown instructions...",
    "enabled": true,
    "isStarter": true,
    "createdAt": null,
    "updatedAt": null
  }
}
```

#### Skill catalog (browse, search, preview, install)

A shared, read-only catalog (`dua_skill_catalog`, migration `202612050001`) that the signed-in owner can browse and install from. Reads and installs use the caller's token and the anon key only, never the service-role key. Nobody can write the catalog through the API; the owner fills it in the Supabase SQL Editor. `catalog` and `install` are reserved path words, so `GET /api/skills/catalog` and `POST /api/skills/install` are never treated as a skill id. Until the migration is applied these routes answer `503`.

| Method and path | Request | Response |
|---|---|---|
| `GET /api/skills/catalog` | query `q`?, `category`?, `limit`? (default `25`, max `50`, larger values are capped), `offset`? (default `0`) | `{ "skills": [ catalogItem ], "total": 123, "limit": 25, "offset": 0, "categories": [ "productivity", ... ] }`. Ordered by `slug`. `q` is reduced to letters, digits and spaces (max 100 characters) and matched with English full-text search over slug, title and description. An unknown `category`, or a non-numeric `limit`/`offset`, is `400`. An `offset` past the end returns an empty `skills` list with the real `total`. The list never carries `bodyMd` |
| `GET /api/skills/catalog/:slug` | none | `{ "skill": catalogItem + { "bodyMd": "...", "sourceUrl": null, "createdAt": "ISO-8601", "updatedAt": "ISO-8601" } }` for the Markdown preview. An invalid slug is `400`, an unknown one `404` |
| `POST /api/skills/install` | `{ "slug": "pdf-summarizer" }` | `200` `{ "installed": true, "version": "1.2.0", "skill": skill }`. Copies the entry into the caller's own `dua_agent_skills` row (`id` = slug, `title` = first 100 characters of the catalog title, `summary` = description, `body` = `bodyMd`, `enabled: true`), so the id works in `skills` on chat right away and the engine's 120,000 character composed-prompt limit still applies. Installing again refreshes that row to the catalog's current text and re-enables it, and overwrites an own custom skill that has the same id. An invalid slug is `400`, an unknown one `404`, a starter skill id `409` |

`installed` is `true` when the caller has a `dua_agent_skills` row with that slug (enabled or disabled). Uninstall is the existing `DELETE /api/skills/:id`.

```json
{
  "slug": "pdf-summarizer",
  "title": "PDF Summarizer",
  "description": "Summarize long PDF documents into key points.",
  "category": "document",
  "version": "1.2.0",
  "installed": false
}
```

#### Agent catalog (browse, search, preview, start a chat)

A shared, read-only catalog of ready-made agents (`dua_agent_catalog`, migration `202612060001`) that the signed-in owner can browse and install from. Same rules as the skill catalog: the caller's token and the anon key only, no writes through the API, the owner fills it in the Supabase SQL Editor (`supabase/seeds/agent_catalog_starter.sql` has 12 optional starters). `catalog` and `install` are reserved path words, so `GET /api/agents/catalog` and `POST /api/agents/install` are never treated as an agent id. Until the migration is applied these routes answer `503`.

| Method and path | Request | Response |
|---|---|---|
| `GET /api/agents/catalog` | query `q`?, `category`?, `limit`? (default `25`, max `50`, larger values are capped), `offset`? (default `0`) | `{ "agents": [ agentCatalogItem ], "total": 12, "limit": 25, "offset": 0, "categories": [ "productivity", "engineering", "design", "content", "marketing", "sales", "finance", "research", "education", "support", "life" ] }`. Ordered by `slug`. `q` is reduced to letters, digits and spaces (max 100 characters) and matched with English full-text search over slug, name and description. An unknown `category`, or a non-numeric `limit`/`offset`, is `400`. An `offset` past the end returns an empty `agents` list with the real `total`. The list never carries `systemPrompt` |
| `GET /api/agents/catalog/:slug` | none | `{ "agent": agentCatalogItem + { "systemPrompt": "...", "sourceUrl": null, "createdAt": "ISO-8601", "updatedAt": "ISO-8601" } }` for the preview. An invalid slug is `400`, an unknown one `404` |
| `POST /api/agents/install` | `{ "slug": "code-reviewer" }` | `200` `{ "installed": true, "version": "1.0.0", "agent": agent }` (the `agent` shape from Agents above). Copies the entry into the caller's own `dua_agents` row (`id` = slug, `name`, `description`, `mode`, `systemPrompt`, `isOfficial: false`). Installing again refreshes those four fields to the catalog's current text, keeps `pinned` and `model`, and overwrites an own custom agent that has the same id. An invalid slug is `400`, an unknown one `404`, `dua-ai`, `catalog`, `install` or `generate-prompt` is `409` |

`installed` is `true` when the caller has a `dua_agents` row with that slug. Uninstall is the existing `DELETE /api/agents/:id`.

**The "Chat" button:** call `POST /api/agents/install`, then `POST /api/conversations { "agentId": "<slug>", "title": "<name>" }`, then open that conversation. `/api/chat` loads the agent's `systemPrompt` from `dua_agents`, like any custom agent.

```json
{
  "slug": "code-reviewer",
  "name": "Code Reviewer",
  "description": "Reviews a diff or a file for real bugs, security risks and missing tests, most severe first.",
  "category": "engineering",
  "mode": "reasoning",
  "version": "1.0.0",
  "installed": false
}
```

#### Agent teams (templates, create a team in one call)

A team is an ordinary group chat with catalog agents assigned to it. People in teams were removed on 2026-12-15. Templates are a shared, read-only list (`dua_team_templates`, migration `202612090001`) with the same rules as the agent catalog: the caller's token and the anon key only, no writes through the API, the owner fills it in the Supabase SQL Editor (`supabase/seeds/team_templates_starter.sql` has 6 optional starters, applied after `agent_catalog_starter.sql`). The owner uses both routes; the team belongs to the owner. Who pays: the group owner, as for every group (owner decision, 2026-12-02); only the owner's turns get AI replies until Phase 5, so a team has no billing field. Until the migration is applied, the template routes and a create with `templateSlug` answer `503`.

| Method and path | Request | Response |
|---|---|---|
| `GET /api/teams/templates` | query `category`? (one of the agent catalog categories, else `400`) | `{ "templates": [ teamTemplate ], "categories": [ ... ] }`, ordered by the template's sort order, at most 100 |
| `POST /api/teams` | `{ "templateSlug"?: "launch-crew", "title"?: "Launch crew", "agentSlugs"?: ["launch-planner"], "memberIds"?: ["uuid"] }` | `201` `{ "conversation": conversation, "templateSlug": "launch-crew" \| null, "agents": [ { "slug": "...", "name": "..." } ], "members": [ "uuid" ] }` |

`POST /api/teams` rules: a `templateSlug` or `agentSlugs` is required; without a template, `title` is required. `title` is trimmed with inner spaces collapsed, 1 to 100 characters, and defaults to the template's name. `agentSlugs` (1 or more distinct catalog slugs, no upper limit: owner decision 2026-12-07; without an `@mention` only the first 3 assigned agents reply) overrides the template's agents. `memberIds` is no longer supported: a missing, `null` or empty array is fine, a non-empty array is `400 Adding people to a team is no longer supported.` and anything else `400`. The response keeps `members: []` for old apps. Unknown fields, bad shapes or a reserved agent slug (`dua-ai`, `catalog`, `install`, ...) are `400`; an unknown template `404`; a template or list with an agent the catalog no longer has `409`. Every refusal happens before anything is written.

What a create does, in order: installs each agent into the caller's own `dua_agents` (the same upsert as `POST /api/agents/install`), creates the conversation (its `agentId` is the first agent), assigns the agents in the chosen order (`GET /api/conversations/:id/agents`). If assigning fails, the new conversation is deleted again (its agent rows go with it); agents already installed stay installed. After that the team is a normal group: `POST /api/chat` with its `conversation_id` dispatches the assigned agents (or the `@mentioned` ones). A chat loads the owner's global memories plus that chat's own (see Memories, Context injection).

```json
{
  "slug": "launch-crew",
  "name": "Launch crew",
  "description": "Plan a product or feature launch: the plan, the posts that announce it, and a critical look at the screens.",
  "category": "marketing",
  "tags": ["launch", "product"],
  "agents": [
    { "slug": "launch-planner", "name": "Launch Planner", "available": true },
    { "slug": "post-writer", "name": "Post Writer", "available": true },
    { "slug": "ui-critic", "name": "UI Critic", "available": true }
  ]
}
```

`available` is `false` for an agent slug the catalog no longer has; creating that template answers `409`.

#### Agent Instructions (Phase 4C — Proactive Agents)

Owner-only instructions for autonomous and proactive agent behavior (`dua_agent_instructions`). `:id` is the agent slug (official or custom), `:instructionId` is a UUID.

On the official Dua AI agent (`dua-ai`), every route answers anyone but the Dua AI owner (`isAiOwner`) `403` `{ "error": "Only the Dua AI owner can change Dua AI instructions." }` before any database read.

| Method and path | Request | Response |
|---|---|---|
| `GET /api/agents/:id/instructions` | optional query `limit` (default `100`, max `200`, larger values capped, non-positive or non-integer is `400`) | `{ "instructions": [ instruction ] }`, newest first |
| `POST /api/agents/:id/instructions` | `{ "instruction": "Always respond in concise Kotlin", "isActive"?: true }` | `201` `{ "instruction": instruction }` |
| `GET /api/agents/:id/instructions/:instructionId` | none | `{ "instruction": instruction }`, `404` when not found |
| `PUT /api/agents/:id/instructions/:instructionId` | `{ "instruction"?: "...", "isActive"?: false }` | `{ "instruction": instruction }`, `404` when not found |
| `DELETE /api/agents/:id/instructions/:instructionId` | none | `204`, `404` when not found |

```json
{
  "instruction": {
    "id": "uuid",
    "agentId": "dua-ai",
    "instruction": "Always respond in concise Kotlin",
    "isActive": true,
    "createdAt": "ISO-8601"
  }
}
```

#### Agent Triggers (Phase 4C — Proactive Agents)

Owner-only proactive execution triggers (`dua_agent_triggers`). `:id` is the agent slug, `:triggerId` is a UUID. Supported trigger types: `schedule`, `webhook`, `missed_summary`. Only the Dua AI owner (`isAiOwner` in `account.mjs`) reaches these routes, on any agent: any other account, or the allowed email when `DUA_AI_OWNER_USER_ID` names someone else gets `403 Only the Dua AI owner can use agent triggers.` on every `/api/agents/:id/triggers*` route, before any read or write.

| Method and path | Request | Response |
|---|---|---|
| `GET /api/agents/:id/triggers` | optional query `limit` (default `100`, max `200`, larger values capped, non-positive or non-integer is `400`) | `{ "triggers": [ trigger ] }`, newest first |
| `POST /api/agents/:id/triggers` | `{ "triggerType": "schedule", "cronExpr"?: "0 9 * * 1-5", "prompt": "Morning summary", "conversationId"?: null, "enabled"?: true }` | `201` `{ "trigger": trigger }` |
| `GET /api/agents/:id/triggers/:triggerId` | none | `{ "trigger": trigger }`, `404` when not found |
| `PUT /api/agents/:id/triggers/:triggerId` | `{ "triggerType"?: "", "cronExpr"?: "", "prompt"?: "", "conversationId"?: null, "enabled"?: false }` | `{ "trigger": trigger }`, `404` when not found |
| `DELETE /api/agents/:id/triggers/:triggerId` | none | `204`, `404` when not found |
| `POST /api/agents/:id/triggers/:triggerId/run` | none | `{ "triggered": true, "trigger": trigger, "push": { "dispatched": false, "reason": "queued", "count": 0 }, "runId": "uuid", "status": "queued" }`. Queues a real agent run and updates `lastRunAt`. `503` when `DUA_WORKFLOWS_ENABLED` is off, `409` while a run for this trigger is still active, `404` when not found |

```json
{
  "trigger": {
    "id": "uuid",
    "agentId": "dua-ai",
    "conversationId": null,
    "triggerType": "schedule",
    "cronExpr": "0 9 * * 1-5",
    "prompt": "Morning summary",
    "enabled": true,
    "lastRunAt": "ISO-8601",
    "createdAt": "ISO-8601"
  }
}
```

**Trigger runs (K6).** `/run` does not call the model or send a push in the request. It queues a one-step workflow execution (`workflowId` `agent-trigger:<triggerId>`) for the single server workflow worker, so the run shows in `GET /api/workflow-executions` with `runId`. The `push` field is kept for older clients and is always the `queued` value above. The worker runs the agent with its own persona (`dua_agents.system_prompt`) and only read tools (`google_search`, `fetch_url`, `search_notes`, `search_documents`, limited to what the engine offers). When the run finishes:

- **channel rules:** when the trigger's `conversationId` is one of the owner's chat channels, the run's system instruction also carries that channel's saved rules (read with the owner's token, at most 50, oldest first), as a chat turn there would; no rules, not a channel, a storage failure or `DUA_DISABLE_CHANNEL_RULES` leave them out and the run goes on;
- **success:** if the trigger has a `conversationId`, the reply is saved there as an assistant message; a `dua_notifications` row (`title` "<agent> finished", `data` `{ triggerId, triggerType, runId, status, conversationId? }`) is written and the push is sent;
- **failure:** a failure notification ("<agent> trigger failed") is written and pushed. Cancelled runs send nothing.

**Schedules (K6).** `cronExpr` on `schedule` triggers is a 5-field cron (minute hour day-of-month month day-of-week) read in **Asia/Kolkata (IST, UTC+05:30)**. Supported: `*`, numbers, lists, ranges and steps; day-of-week `0`-`7` (`0`/`7` = Sunday). The worker queues only the latest due slot (missed older slots are not replayed) and only when `DUA_WORKFLOW_AUTOMATION_ENABLED=1`. The API still accepts any `cronExpr`; an expression the worker cannot read (names like `MON`, `@daily`) is skipped and logged by the worker. `webhook` and `missed_summary` triggers run only through manual `/run`.

### Devices and Push Notifications (Phase 5B)

Owner-only device token registration and notification management (`dua_device_tokens`, `dua_notifications`). The API uses the owner's token and the anon key only. Every response is `Cache-Control: no-store`; errors are `{ "error": "..." }`.

#### Supabase Realtime Channels (Phase 5A)
Cross-device live sync is enabled via `supabase_realtime` publication for:
- `dua_conversations`
- `dua_messages`
- `dua_agents`
- `dua_artifacts`
- `dua_artifact_versions`

Clients subscribe using standard Supabase client channels: `supabase.channel('public:<table_name>').on('postgres_changes', ...)`. Supabase enforces Row Level Security (`owner_id = (select auth.uid())`) on every Realtime event stream.

#### Endpoints

| Method and path | Request | Response |
|---|---|---|
| `POST /api/devices/register` | `{ "token": "fcm_token_...", "platform": "android"\|"web", "deviceName"?: "" }` | `200` `{ "device": device }`. Upserts on conflict `(owner_id, token)` |
| `DELETE /api/devices/:token` | none | `204`, deletes token |
| `GET /api/notifications` | none | `{ "notifications": [ notification ] }`, newest first (limit 100) |
| `PUT /api/notifications/:id/read` | none | `{ "notification": notification }`, updates status to `"read"` |

```json
{
  "device": {
    "id": "uuid",
    "token": "fcm_token_...",
    "platform": "android",
    "deviceName": "Realme 14 Pro+ 5G",
    "createdAt": "ISO-8601",
    "updatedAt": "ISO-8601"
  },
  "notification": {
    "id": "uuid",
    "conversationId": null,
    "agentId": "dua-ai",
    "title": "Daily Summary Ready",
    "body": "Your automated morning summary has finished.",
    "data": { "triggerType": "schedule" },
    "status": "sent",
    "sentAt": "ISO-8601",
    "createdAt": "ISO-8601"
  }
}
```

Push notifications are dispatched via **FCM HTTP v1** (`https://fcm.googleapis.com/v1/projects/${FCM_PROJECT_ID}/messages:send`) using Google OAuth2 credentials. The legacy FCM endpoint (`fcm.googleapis.com/fcm/send`) is strictly prohibited and never used.

### Computers (Phase 1: link and presence)

Migration `202612270001_dua_computers.sql`, handler `handleComputers` in `apps/api/src/core/computers.mjs`. The owner links a Windows, macOS or Linux computer with a one-time code, and the Dua helper on it reports that it is on and the **names** of the folders the owner shared. Phase 1 carries no file contents, no paths and no commands. Owner routes are **owner-only** (`resolveOwner`, then `isAiOwner`; any other account gets `403`). The table is `service_role` only, so these routes need `SUPABASE_SERVICE_ROLE_KEY` (`503` without it).

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/computers` | owner session | none | `{ "computers": [ computer ], "checkedAt": "ISO" }`, oldest link first, at most 10. Unused pair codes are not listed. When Realtime is configured and a computer's `lastSeenAt` is older than 1500 seconds (25 minutes), the server broadcasts an empty Realtime `probe` event and briefly waits (up to 1.5 seconds) for a helper heartbeat so idle helpers stay online without 60-second Cloud Run heartbeats |
| `POST /api/computers/pair-code` | owner session | none | `201` `{ "code": "DUA-7K3P-QX9M", "expiresAt": "ISO" }`, valid 10 minutes and shown once (only its SHA-256 is stored). Drops the owner's earlier unused code. `409` when 10 computers are linked |
| `DELETE /api/computers/:id` | owner session | none | `{ "removed": true, "id": "uuid" }`; the helper's token stops working at once. `404` for an unknown id |
| `POST /api/computers/pair` | none (the code) | `{ "code": "DUA-7K3P-QX9M", "name": "Fareed PC", "platform": "windows"\|"macos"\|"linux" }` | `201` `{ "computer": { "id", "name", "platform" }, "token": "duapc_..." }`. The token is shown once and only its SHA-256 is stored. `429` with `Retry-After` when per-IP attempts exceed the per-minute limit (`DUA_PAIR_MINUTE_LIMIT`, falling back to `DUA_AUTH_MINUTE_LIMIT`, default `10`), `403` for a used or expired code, `400` for a malformed code, name (1 to 80 characters, no slashes or control characters) or platform |
| `POST /api/computers/heartbeat` | `Authorization: Bearer duapc_...` | `{ "folders": ["Projects", "Notes"] }` (up to 20 folder names, not paths, 1 to 100 characters each, no slashes) | `{ "computer": computer, "reads": [ { "id", "kind", "folder", "path" } ], "wakeup"?: { "url", "anonKey", "topic" } }`; sets `lastSeenAt` and atomically claims any waiting reads from the last 60 seconds in one Supabase RPC call (`dua_computer_heartbeat_and_claim`, migration `202701070002_dua_computer_read_claim_rpcs.sql`, with 404 REST fallback) so deep-idle check-ins wake the helper into burst mode in one round-trip. `wakeup` is additive and included when `SUPABASE_URL` and `SUPABASE_ANON_KEY` are configured so the helper can listen for empty Realtime Broadcast wakeups and probes. `401` when the token is unknown or the computer was removed (the helper then stops) |
| `POST /api/computers/disconnect` | `Authorization: Bearer duapc_...` | `{}` (or empty) | `{ "computer": computer, "disconnected": true }`; clears `lastSeenAt` so `online` is `false` immediately and `POST /api/computers/:id/files` returns `409` `offline` right away without waiting for a probe or the 1500-second timeout. `401` when the token is unknown or the computer was removed |

```json
{
  "computer": {
    "id": "uuid",
    "name": "Fareed PC",
    "platform": "windows",
    "online": true,
    "folders": ["Projects"],
    "folderCount": 1,
    "lastSeenAt": "2026-12-14T07:30:00Z",
    "pairedAt": "2026-12-14T07:20:00Z"
  },
  "reads": [],
  "wakeup": {
    "url": "wss://project.supabase.co/realtime/v1/websocket",
    "anonKey": "sb_publishable_...",
    "topic": "dua-wakeup-..."
  }
}
```

`online` is `true` when the last heartbeat is at most 1500 seconds (25 minutes) old, or when an idle helper connected to Supabase Realtime answers a lightweight empty `probe` broadcast with a fresh heartbeat. When the helper stops cleanly (`SIGINT` or `SIGTERM`), it finishes any active read within a short grace window and calls `POST /api/computers/disconnect` so the computer shows as offline immediately; abrupt crashes still fall back to the 1500-second timeout.

The helper is `apps/dua-helper/dua-helper.mjs` (commands `pair`, `share`, `unshare`, `status`, `run`, `forget`). It keeps the token and the full folder paths in `~/.dua-helper/config.json` (mode `0600`), caches `config.json` in memory by modification time, and sends only folder names. When `wakeup` is returned on startup heartbeat, `run` connects to Supabase Realtime Broadcast via Node's built-in `WebSocket` and stays silent on HTTP while idle (zero periodic `/api/computers/heartbeat` or `/api/computers/reads/next` requests), waking immediately on `probe` or `wakeup` events (with a 2-second burst window for follow-up reads). When Realtime is not configured, it uses three-tier adaptive idle backoff: 2-second burst read polling on startup and for 2 minutes after any read, 15-second warm polling for 10 minutes of inactivity, and deep idle after that (pausing read polls and relaxing heartbeats to 20 minutes so Cloud Run can scale to zero; any read arriving in warm polling or a heartbeat response immediately resets to 2-second burst polling). If Realtime drops after connecting, it reconnects with exponential backoff and falls back to adaptive HTTP polling. It stops on `401` or `400`.

### Computers (Phase 2: read shared folders)

Migration `202701030001_dua_computer_reads.sql` (plus single-call claim RPCs in `202701070002_dua_computer_read_claim_rpcs.sql`), same handler. Dua AI can list a folder the owner shared from a linked computer, or read one text file in it. **Read only**: nothing is written, moved, deleted or run on the computer. The engine tools `list_computer_files` and `read_computer_file` (`apps/ai-engine/dua_engine/agent/computer_files.py`) call the owner route below with the owner's own session token; `DUA_DISABLE_COMPUTER_READS` (engine only) stops them. `dua_computer_reads` is `service_role` only, and a row lives only while Dua AI waits: it is deleted as soon as the answer is returned or the wait ends, and stale rows older than 10 minutes are cleaned up on a throttled schedule. Right after inserting a read row, the server publishes an empty `{}` `wakeup` event to the computer's private Realtime topic using `SUPABASE_SERVICE_ROLE_KEY` (no file paths, contents, or read payloads ever travel over Realtime) and waits via in-process notification from `POST /api/computers/reads/:id` with a slower 3-second fallback database check. If the computer's `lastSeenAt` is stale, `POST /api/computers/:id/files` sends an empty Realtime `probe` first before returning `409` `offline`.

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `POST /api/computers/:id/files` | owner session | `{ "action": "list"\|"read", "folder": "Projects", "path": "notes/plan.txt" }`. `folder` is a shared folder name; `path` is relative (forward or back slashes, no `..`, no leading slash, no drive), `''` is the folder itself, and `read` needs a file | Waits up to 20 seconds for the helper. `list`: `{ "computer": { "id", "name" }, "folder", "path", "entries": [ { "name", "type": "file"\|"folder", "size"? } ], "truncated" }` (at most 200 entries). `read`: `{ "computer", "folder", "path", "text", "size", "truncated" }` (at most 200,000 characters, fewer when the text has many quotes or new lines; `truncated` says so). `400` for a bad action, folder or path; `404` for an unknown computer or a folder it does not share (with `folders`); `409` `{ "offline": true }` when the computer is off; `422` with the helper's reason (not a text file, not found, too large); `504` when the helper did not answer |
| `POST /api/computers/reads/next` | `Authorization: Bearer duapc_...` | `{}` | `{ "reads": [ { "id", "kind": "list"\|"read", "folder", "path" } ] }`: verifies the helper token and claims waiting reads from the last 60 seconds in one Supabase RPC call (`dua_computer_claim_reads`, with 404 REST fallback), each handed over once. `401` for an unknown token |
| `POST /api/computers/reads/:id` | `Authorization: Bearer duapc_...` | `{ "result": { ... } }` in the shape above for its kind, or `{ "error": "Only text files can be read." }` (up to 300 characters) | `{ "saved": true }`. `400` when the result does not fit the read, `404` when nobody waits for it any more, `401` for an unknown token |

The helper must check again on the computer that every path resolves inside the shared folder (symbolic links included) before it lists or reads anything.

### Morning brief

Migration `202612280001_dua_morning_briefs.sql`, handler `handleBrief` and worker generator `maybeMorningBrief` in `apps/api/src/core/morning-brief.mjs`, plus single-call engine endpoint `POST /api/brief` in `apps/ai-engine/dua_engine/chat/routes.py` (`apps/ai-engine/dua_engine/chat/brief.py`). Owner-only (`resolveOwner`, same auth as `/api/tasks*`; any other account gets `403`, unauthenticated gets `401`). Stored in `dua_morning_briefs` (at most one row per owner via `owner_id` primary key, owner-only RLS, `Cache-Control: no-store`).

At the owner's Dua AI brief schedule time (enabled `dua-ai` schedule trigger containing `brief`, or `0 11 * * *` 11:00 AM IST default), the worker gathers today's IST schedules, open/stuck `dua_tasks`, and failed `agent-trigger:*` runs from the last 24 hours without extra model calls. Empty data writes a fixed empty message with zero model calls (`status: "empty"`). Non-empty data makes at most one short call per IST day to engine `POST /api/brief` (enforcing `AGENT_DAILY_TOKEN_LIMIT`), writing `status: "ok"`, or `status: "failed"` with a safe allowlisted failure reason without automatically retrying until the next IST day.

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/brief/latest` | owner session | none | `200` `{ "text": "3-5 plain lines", "status": "ok"\|"failed"\|"empty", "createdAt": "ISO-8601", "canRetry"?: true }` (`canRetry: true` is included when `status` is `"failed"`), or `404` `{ "error": "No morning brief yet." }` when no brief exists yet |
| `POST /api/brief/retry` | owner session | none | `200` `{ "text": "...", "status": "ok"\|"failed"\|"empty", "createdAt": "ISO-8601", "canRetry"?: true }`. Rate-limited (`guardChatAccess` + per-owner cooldown, `429` with `Retry-After`); paused during `DUA_MAINTENANCE`. Clears the daily in-memory guard, regenerates today's IST brief, and updates `dua_morning_briefs` |

### Dua AI tasks

Dua AI tasks live at `/api/tasks*` and in the `dua_tasks` table (renamed from the old task table by migration `202612130001_dua_ai_and_tasks_clean.sql`; there is no alias for the old paths). One running task. Research, then Checker, then Writer. Max 12 steps and 10 minutes.

| Path | Request | Response |
|---|---|---|
| `GET /api/tasks` | none | `{ "tasks": [ task ] }` |
| `GET /api/tasks/:id` | none | `{ "task": task }` |
| `POST /api/tasks` | `{ "prompt": "", "team": null, "requestId": "uuid" }` prompt max 4000 characters; `requestId` optional | `{ "task": task }` |
| `POST /api/tasks/:id/start` | none | `{ "task": task }` |
| `POST /api/tasks/:id/continue` | none | `{ "task": task }` |
| `POST /api/tasks/:id/cancel` | none | `{ "task": task }` |
| `POST /api/tasks/:id/retry` | none | `{ "task": task }` |

`:id` is a UUID. Task:

```json
{
  "id": "uuid",
  "title": "",
  "prompt": "",
  "status": "waiting",
  "lifecycleStatus": "queued",
  "plan": { "title": "", "agents": [], "steps": [] },
  "steps": [],
  "artifact": null,
  "error": null,
  "runCount": 0,
  "startedAtMs": 0,
  "createdAtMs": 0,
  "updatedAtMs": 0,
  "finishedAtMs": null,
  "stoppedAtMs": null,
  "endReason": null,
  "limits": { "maxSteps": 12, "maxMinutes": 10 }
}
```

`status` is `waiting`, `running`, `completed`, `failed`, or `cancelled`. The table also allows `approval_needed`, but no current route sets it. `status` keeps these legacy values for existing clients.

`lifecycleStatus` is the task lifecycle: `queued`, `running`, `completed`, `failed`, `stopped`, or `timed_out`.

| `status` | `endReason` | `lifecycleStatus` |
|---|---|---|
| `waiting` | `null` | `queued` |
| `running` (or `approval_needed`) | `null` | `running` |
| `completed` | `null` | `completed` |
| `failed` | `timeout` | `timed_out` |
| `failed` | `step_limit`, `error` or `null` | `failed` |
| `cancelled` | `user_stop` (or `null` on older rows) | `stopped` |

`finishedAtMs` is set when a task ends as `completed` or `failed` (including `timed_out`). `stoppedAtMs` is set by `cancel`. `retry` clears `endReason`, `finishedAtMs` and `stoppedAtMs`. Rows saved before migration `202611250001` have `null` in all three fields, so an older time-limit failure still shows `lifecycleStatus` `failed`.

The 10 minute limit is also applied when tasks are read (`GET` list or one task) and before `start`: a `running` task whose `startedAtMs` is more than 10 minutes old becomes `failed` with `endReason` `timeout` and the error `This task reached its 10 minute limit.`, so an abandoned task no longer blocks a new start. `start` checks that the target task exists (`404`) before the one-running-task rule (`409`).

Errors are `{ "error": "" }`. Missing sign-in is `401`. An `:id` that is not a UUID, or a task the signed-in owner does not have (including another user's task), is `404` on every `:id` route. `start` returns `409` when the task exists but is no longer `waiting`. `cancel` returns `409` when the task is `completed` or `failed`.

Idempotency:

- `requestId` is an optional UUID chosen by the client (case-insensitive, stored lower-case). It becomes the task `id`. Any other value (not a UUID string) is `400` `{ "error": "Invalid requestId." }`.
- Repeating `POST /api/tasks` with the same `requestId` and the same `prompt` returns `200` `{ "task": task }` with the task already saved, in its current state, without a new plan. This also holds when two such requests race: the one that loses the insert returns the saved task.
- The same `requestId` with a different `prompt` is `409` `{ "error": "This requestId was already used for a different job." }`. `team` is not compared.
- Without `requestId`, every create makes a new task, as before.
- `cancel` on a task that is already `cancelled` returns `200` with the task unchanged (same `stoppedAtMs`).

Control-plane actions map onto existing routes:

| Action | Route |
|---|---|
| `direct_reply` | `POST /api/chat` |
| `create_task` | `POST /api/tasks` |
| `get_task_status` | `GET /api/tasks/:id` |
| `stop_task` | `POST /api/tasks/:id/cancel` |

Provenance: the action names are defined in `AGENTS.md` (section `## Initial Control-Plane Actions`), and each row above maps to a route that exists in `apps/api/src`. Every row below names the function that handles it, read in the file, not inferred from the route name.

| Action | Route | Implementation |
|---|---|---|
| `direct_reply` | `POST /api/chat` | `handleService` in `apps/api/src/server/service-handler.mjs` dispatches the path to `handleChat` in `apps/api/src/core/providers.mjs`. |
| `create_task` | `POST /api/tasks` | `handleService` routes `/api/tasks` and every `/api/tasks/*` path to `handleTasks` in `apps/api/src/core/tasks.mjs`, which calls `createTask`. |
| `get_task_status` | `GET /api/tasks/:id` | `handleTasks`, then `getTask` in `apps/api/src/core/tasks.mjs`. |
| `stop_task` | `POST /api/tasks/:id/cancel` | `handleTasks`, then `cancelTask` in `apps/api/src/core/tasks.mjs`. |

### Workflows

| Path | Request | Response |
|---|---|---|
| `GET /api/workflow-runs` | none | `{ "runs": [] }` |
| `PUT /api/workflow-runs` | `{ "runs": [] }` or one run object, 1 to 100 | saved runs JSON |
| `GET /api/workflow-executions` | optional `?workflowId=` | `{ "runs": [], "supportedTools": [] }` |
| `GET /api/workflow-executions/:id` | none | `{ "run": {} }` |
| `POST /api/workflow-executions` | definition JSON, max 128 KB | `202` `{ "run": {} }` |
| `POST /api/workflow-executions/:id/cancel` | `{ "expectedAttempt": 1 }` | `{ "run": {} }` |
| `POST /api/workflow-executions/:id/retry` | `{ "expectedAttempt": 1 }` | `{ "run": {} }` |
| `GET /api/workflow-automation` | optional `?workflowId=` | `{ "registrations": [] }` |
| `PUT /api/workflow-automation/schedules/:id` | `{ "expectedRevision": 0, "enabled": true, "intervalSeconds": 300, "workflowId": "", "title": "" }` | `{ "registration": {} }` |
| `PUT /api/workflow-automation/triggers/:id` | `{ "expectedRevision": 0, "enabled": true, "workflowId": "", "title": "" }` | `{ "registration": {} }` |
| `POST /api/workflow-automation/schedules/:id/disable` | `{ "expectedRevision": 0 }` | `{ "registration": {} }` |
| `POST /api/workflow-automation/triggers/:id/disable` | `{ "expectedRevision": 0 }` | `{ "registration": {} }` |
| `POST /api/workflow-automation/deliver/:id` | signed webhook body | delivery result JSON |
| `POST /api/channels/mail/inbound` | signed inbound mail JSON (`messageId`, `from`, `subject` / `text`, optional `replyTo`, `threadId`, `receivedAt`) | `202` `{ "runId": "uuid", "workflowId": "mail:...", "status": "queued", "messageId": "..." }` |
| `POST /api/channels/mail/inbound/:triggerId` | same signed inbound mail JSON for an enabled owner `webhook` trigger UUID | `202` `{ "runId": "uuid", "workflowId": "mail:...", "status": "queued", "messageId": "..." }` |
| `POST /api/channels/telegram/webhook` | Telegram Bot API Update JSON with `X-Telegram-Bot-Api-Secret-Token` | `200` `{ "ok": true, "updateId": 1, "sentChunks": 1, "conversationId"?: "uuid" }` (or `{ "ok": true, "ignored": true }` / `{ "ok": true, "duplicate": true }`) |

`DUA_WORKFLOWS_ENABLED=1` is required to enqueue or register. Agent trigger runs (see Agent Triggers) also appear in the execution routes with `workflowId` `agent-trigger:<triggerId>`; their trigger source is set only by the server and is ignored in a `POST /api/workflow-executions` body. External deliver also needs `DUA_WORKFLOW_EXTERNAL_TRIGGERS_ENABLED=1`. Authenticated workflow routes use the signed-in owner token with the anon key; a signed webhook still sends only `{ "eventId" }` after HMAC verification, and the server then uses the provisioned owner session.

Inbound mail deliveries additionally require `DUA_MAIL_INBOUND_ENABLED=1`, `DUA_MAIL_INBOUND_SECRET` (32+ bytes for `x-dua-timestamp` and `x-dua-signature` over `${timestamp}\n${triggerId || 'mail-inbound'}\n` + raw body up to 32 KB), and an allowlisted sender (`DUA_MAIL_ALLOWED_SENDERS` or fallback `DUA_ALLOWED_EMAIL`); email content is wrapped as untrusted data for triage + draft notification only (`dua_notifications` + optional `dua_messages`, never auto-sent).

Telegram Bot two-way chat requires `DUA_TELEGRAM_ENABLED=1`, `DUA_WORKFLOW_OWNER_ID`, `DUA_TELEGRAM_BOT_TOKEN`, `DUA_TELEGRAM_WEBHOOK_SECRET` (constant-time `X-Telegram-Bot-Api-Secret-Token` check), and `DUA_TELEGRAM_ALLOWED_USER_IDS` (private 1:1 chats only; unknown senders, bots, and non-private updates are ignored without invoking AI). Replies stream through Dua Engine with read-only tools, optionally persist to `DUA_TELEGRAM_CONVERSATION_ID`, and chunk via Telegram `sendMessage`. `DUA_MAINTENANCE` and `DUA_DISABLE_AGENT` pause `/api/channels/*` with `503`. Response shapes are unchanged.

### Same-origin cookie proxies

Leave these for a UI that is hosted on the API origin. A separate UI uses the engine instead.

`POST /api/web/chat` body matches engine chat (`model`, `mode`, `messages`, `skills`, optional `projectId` and `context`). When `projectId` is present, Node resolves the owner's authoritative project instructions and memory notes from `/api/cloud` (rejecting client-supplied `projectInstructions`/`projectMemory` with `400`, missing or archived projects with `409`) and forwards `projectId` and server-resolved memory to the engine. Response is the engine SSE stream.

`POST /api/agent/chat` (native Dua AI gateway) likewise validates optional `projectId`, resolves server-stored project instructions and memory notes from `/api/cloud` (never trusting client `projectInstructions`/`projectMemory`), and forwards `projectId` and server-resolved memory to the engine.

`POST /api/web/agent/action` body `{ "id": "", "decision": "approve"|"reject", "feedback"?: "", "resume"?: true }`. `feedback` is optional on rejection (max 1000 chars); `resume` defaults to `true` when the approval is linked to a durable ADK `runId`. Returns the engine action JSON (`status`, `text`, plus optional `runId`, `resumedText`, `pendingActions`) or streams SSE when `Accept: text/event-stream` is sent.

`GET /api/web/agent/actions` returns `{ "actions": [...] }` with unexpired owner-scoped pending approvals without claiming or deleting them.

## Python engine

Local process: `python app.py` from `apps/ai-engine`, behind `wsgi.py` in production. Owner auth is required on every route except `GET /`, `POST /api/chat` and `GET /api/agent/connectors` included. The owner is `DUA_ALLOWED_EMAIL` (case-insensitive) and, when set, `DUA_AI_OWNER_USER_ID` (exact Supabase user id); every configured identifier must match, anyone else gets `403`, and a missing or malformed setting gets `503`. There is no friend, member or gateway path. With `ADK_PRODUCTION` on, `DUA_APP_TOKEN` is required: while it is unset every request gets `401` (fail closed).

`GET /` response:

```json
{
  "status": "Dua AI Engine is running!",
  "engine": "google-cloud",
  "agent": true,
  "titles": true,
  "model": "gemini-3.8-flash",
  "agentModel": "",
  "personalization": { "personality": true },
  "agentApprovals": true,
  "freeModels": [],
  "imagine": {}
}
```

`agent` is false when the agent kill switch or maintenance is on.

### Chat

`POST /api/chat`

```json
{
  "model": "Dua",
  "messages": [{ "role": "user", "text": "", "attachments": [] }],
  "mode": "agent",
  "agentMode": "auto",
  "thinkingLevel": "medium",
  "stream": true,
  "skills": ["code-reviewer"],
  "personality": "",
  "systemInstruction": "",
  "memory": "",
  "context": { "summary": "" },
  "allowedTools": [],
  "web": false,
  "code": false,
  "openrouter": null,
  "resumeRun": null,
  "conversation_id": null,
  "projectId": null,
  "temporary": false,
  "useMemory": true
}
```

`projectId` (optional string matching `^[A-Za-z0-9_-]{1,100}$`, also accepted as `project_id`) scopes a chat or Agent turn to one of the owner's projects from `dua_cloud_snapshots`. Invalid values or client-supplied `projectInstructions`/`projectMemory` return `400` (`Cache-Control: no-store`). When Supabase is configured on the engine, `POST /api/chat` reads the owner's snapshot with their bearer token (RLS), rejects missing, archived, or conflicting-chat projects with `409`, and injects the server-stored project instructions and project memory notes into the system prompt (replacing untrusted client `memory`). In Agent mode, `project_id` is passed into tool execution so `search_documents` returns only chunks matching that `project_id` (plus unscoped documents only when `include_unscoped: true` is explicitly passed). Omitting `projectId` preserves existing behavior.

`temporary` (optional boolean, default `false`) and `useMemory` (optional boolean, default `true`) control per-turn privacy (`Cache-Control: no-store` on errors). Non-boolean values return `400` (`Invalid temporary option.` / `Invalid useMemory option.`). Combining `temporary: true` with `conversation_id` / `conversationId`, `persistence`, or `resumeRun` returns `400`. When `temporary: true`, the engine skips `load_scoped_memories`, `save_conversation_message`, and `save_chat_artifact`. When `useMemory: false`, the engine skips `load_scoped_memories` while still saving turns for a valid `conversation_id`. In Agent mode, `contextActions` containing `"remember"` is rejected with `400` `{ "error": "remember context action is not allowed when temporary is true or useMemory is false." }` when `temporary: true` or `useMemory: false`.

`contextActions` is optional and valid only with `"mode": "agent"`: a list of `"remember"` and/or `"recall"` (no repeats), sent when the user tapped the composer's Memory or Recall chip for this turn. The turn always takes the tool loop (even with `agentMode: "instant"`), and its last user message gets an instruction to call `remember` (the one to three key facts) or `recall` (a short query, before answering). `remember` never writes: it streams `{ "type": "memory", "fact": "..." }` (at most 200 characters) and the app saves only after the user confirms, through `POST /api/memories`. A resumed run ignores it. Anything else returns `400` `{ "error": "contextActions must list remember and/or recall in Agent mode." }`. The agent gateway forwards it unchanged (`with_context_actions` in `apps/ai-engine/app.py`).

`agents` is optional, read only in Agent mode, and comes from the agent gateway (above): the agents Dua AI may suggest. Malformed entries are skipped, never a `400`. While Dua AI answers, one small JSON model call picks the agent that clearly fits the user's last message, if any; the pick is sent as one event just before `done`: `{ "type": "agent_suggestion", "agentId": "writer", "agentName": "Writer", "reason": "..." }` (`agent_suggest.py`). It fails open (no list, no pick, an error or a pick later than 3 s means no event), skips a message that already holds an `@`, and never calls the agent: the app shows a button and, on tap, sends an `@mention` turn through dua-api's `POST /api/chat`. A resumed run never suggests. The Agent kill switch stops it with the rest of Agent mode.

**Auto agent** (`agentAuto`, `previousAgentId`; both optional, read only in Agent mode, never a `400`). `agentAuto: true` lets the engine choose, before the reply, whether one of `agents` answers this message instead of Dua AI (`agent_suggest.py`). Any other value or no field means no choice: the stream is exactly as before, `agent_suggestion` included. `previousAgentId` (string or `null`) is the id of the agent that wrote the last assistant message in this chat: the `agentId` of its `agent_selected` event, or of the saved message; send `null` or leave it out after a Dua AI reply. It keeps a follow-up ("thoda chhota karo") with the same agent; an id that is not in `agents` is ignored.

When an agent is chosen, one event comes before the first `text` or `thinking` (a `progress` event can come earlier): `{ "type": "agent_selected", "agentId": "writer", "agentName": "Writer", "reason": "Blog post likhna hai" }`. All four are strings; `reason` is at most 160 characters and can be `""`. The whole reply up to `done` is from that agent, and its row in `dua_messages` carries that `agent_id` (otherwise `dua-ai`). No event means Dua AI answers. `text` events are unchanged (`delta`, no agent tag).

- With `agentAuto: true` the same reply never also sends `agent_suggestion`, chosen agent or not.
- The chosen agent is read again from `dua_agents` with the caller's own token (RLS) and an owner filter; if that finds nothing, Dua AI answers. The client never sends its instructions.
- The agent answers inside Dua AI's own run: same tools, approvals, `allowedTools`, `skills` and token limits. One agent per message, and an agent cannot call another.
- Dua AI answers without a model call for the choice when there are no agents, the whole message is a greeting, thanks or goodbye, it holds an `@`, `contextActions` is used, or it is a new coding request. A bare "haan", "ok" or "continue" keeps the previous agent without that call.
- Otherwise it costs one small JSON model call, counted in the daily token limit and running beside the route decision. After 3 s, or when that call fails, the previous agent (`previousAgentId`) keeps the turn with an empty `reason`; without one, or when its row cannot be read, Dua AI answers.
- A resumed run (`resumeRun`) continues as the agent it started with and sends `agent_selected` again.
- `DUA_DISABLE_AUTO_AGENT` (engine-only kill switch) makes `agentAuto` do nothing.

Example request fields: `{ "mode": "agent", "stream": true, "agentAuto": true, "previousAgentId": null }`. Example stream: `agent_selected`, `text`..., `done`. The Node gateway `POST /api/agent/chat` forwards both fields and the event unchanged.

`replySuggestions` is optional, read only in Agent mode: `true` asks Dua AI for quick replies under a finished answer; any other value or no field means none (older clients pay nothing). Then one small JSON model call writes up to three short replies the user might send next (at most 40 characters each, in the user's language), sent as one event just before `done`: `{ "type": "reply_suggestions", "replies": ["Haan, shuru karo", "Aur detail do"] }` (`reply_suggest.py`). The app shows them as chips; a tap sends that text as the user's next message through the same chat route. Nothing else is called. It fails open (an empty answer, no replies, an error or replies later than 2.5 s mean no event). A resumed run never adds them. `DUA_DISABLE_REPLY_SUGGESTIONS` (engine-only kill switch) stops the call; the Agent kill switch stops it with the rest of Agent mode. dua-api's `/api/agent/chat` passes the event through unchanged.

**Who answered** (`answered_by`). A finished streamed reply says what wrote it in one event just before `done` (before that agent's `agent_done` when it has one): `{ "type": "answered_by", "kind": "sub_agents", "agents": ["Research", "Code"] }`. No extra model call. The Android app shows it as the label under the newest reply.

- `normal`: one plain model call without tools. On dua-api `POST /api/chat` a reply without one of the owner's own agents; on the engine an Agent-mode message that took the direct reply (route `chat`, for example a greeting).
- `agent`: Dua AI's tool loop or coding agent, or one of the owner's own or team agents (on dua-api only when its instructions were used), or a team run where one agent answered.
- `sub_agents`: several helpers worked and their results were merged. `agents` holds the names of the ones that finished, so a failed helper is left out and it can hold one name; only this kind has `agents`.
- No event means unknown: an error, a stopped reply, a time or token limit, a resumed task's saved answer, plain (non-Agent) engine chat, Build mode, or an older server. A client shows no label then and never guesses one.
- The engine sends it only when the Agent-mode body has `answeredBy: true` (an older engine ignores the field); a run that continues after an approval does not send it. The agent gateway passes the field and the event through unchanged.
- dua-api `POST /api/chat` takes no field for it (an older dua-api answers `400` to an unknown one): it sends the event to the native app (`X-Dua-Native: 1`), never with `persistence`. In a turn with several agents each event carries that agent's `agentId` and `agentName`.
- It is not saved in `dua_messages`, so a reply loaded from history has no label.

`replyUsage` is optional, read only outside Agent mode with `stream: true`: `true` puts the reply's tokens and model on its last event, `{ "type": "done", "usage": { "inputTokens": 500, "outputTokens": 120, "reasoningTokens": 40 }, "model": "gemini-..." }`. A count Gemini did not report is left out; with none, `done` is unchanged. The engine does not add plain chat tokens to the daily count, so the caller that asks (dua-api, `chat-engine.mjs`) does. `stopConversationId` (optional UUID, else `400`; ignored when `conversation_id` is set) names the conversation whose Stop ends this `runId` when the caller saves the chat itself: the engine loads nothing from it and saves nothing to it.

`canvasLinks` is optional, read only in Agent mode: `true` says the client opens `dua://canvas/<id>` links itself (the Android app opens that canvas in Canvases). Then the `save_space_artifact` tool result also gives the model `link` (`dua://canvas/<artifact id>`) and asks it to write the canvas title as the markdown link `[title](link)` in its reply, so the link stays in the saved message. Any other value or no field means no link, so the web and older clients never show a `dua://` link. No extra model call; `DISABLE_ARTIFACT_AUTOSAVE` and the Agent kill switch stop it with the save itself.

**Stopping a reply.** `runId` (a client UUID, new for every reply) is optional on a streamed `POST /api/chat` (dua-api and the engine) and `POST /api/agent/chat`; anything but a UUID answers `400`. It needs `conversation_id`; without one it does nothing. `POST /api/conversations/:id/stop` with the same `runId` then ends that reply: the process writing it checks `dua_conversations.stopped_run_id` every 2 seconds, so closing the connection is not needed and is not enough. The stream ends without `done`, and text already written is saved as a `partial` message. An id of another run is ignored. Limit: a team run (several agents) stops being relayed, but the engine may finish the part it is on. Order: apply the migration, deploy dua-api and dua-ai-engine, and only then release a client that sends `runId`: an older dua-api answers `400` to the unknown field on `/api/chat`.

`replyCharts` is optional, read only in Agent mode: `true` says the client draws a chart from a fenced `dua-chart` block in the reply text (the Android app does, `ReplyChart.kt`). Then the system text of a direct reply and of the research and tool loop also carries `REPLY_CHART_HINT` (`dua_engine/core/routing.py`); the coding agent never gets it. The block holds only JSON: `{ "type": "bar", "title": "Spending this week", "unit": "₹", "points": [["Mon", 400], ["Tue", 700]] }`, where `type` is `bar` or `line` and `points` has 2 to 12 `[name, number]` pairs with numbers of zero or more. The model is told to take every number from the user, a tool result or a source, and to draw nothing when numbers are missing; the engine does not check the block, so a client must handle one it cannot read. The block is part of the reply text, so it stays in the saved message, and a client that does not draw charts shows it as a code block when it opens that chat. Any other value or no field means no instruction. A run that continues after an approval (`agent/routes.py`) does not get it either. No extra model call and no switch of its own: the Agent kill switch stops it with the reply.

`agentMode` is optional and valid only with `"mode": "agent"` (Dua AI's composer: Auto / Instant / Agentic). `"auto"` (the default when omitted) lets `route_agent` decide; `"instant"` always gives the direct reply with no tools and skips the router; `"agentic"` never takes the direct-reply shortcut (a router answer of `chat` becomes the research and tool loop, `code` stays `code`). A resumed run (`resumeRun`) always continues as Agent. Any other value, or `agentMode` without Agent mode, returns `400` `{ "error": "agentMode must be auto, instant or agentic in Agent mode." }`. The response shape does not change. The Node gateway `POST /api/agent/chat` forwards the field unchanged.

`thinkingLevel` is optional and valid only with `"mode": "agent"` (Dua AI's composer Think pill: Low / Medium / High). `"low"`, `"medium"` or `"high"` replaces the engine's own pick (`pick_thinking_level`) for the direct reply, the research and tool loop and the coding agent of that turn; `THINKING_MAX_LEVEL` still caps it, and with `THINKING_ROUTER=0` the env levels win as before. When omitted the engine picks the level as before, except that an Auto-mode direct reply (route `chat`, not `agentMode: "instant"`, and not a plain greeting or name follow-up) thinks at least at `medium`, still capped by `THINKING_MAX_LEVEL` and off with `THINKING_ROUTER=0`. Any other value (including `null` or upper case), or `thinkingLevel` without Agent mode, returns `400` `{ "error": "thinkingLevel must be low, medium or high in Agent mode." }`. The Node gateway `POST /api/agent/chat` forwards the field unchanged.

`conversation_id` (or `conversationId`) is optional. When present and non-empty it must be a UUID (`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`), otherwise the engine returns `400` `{ "error": "Invalid conversation_id." }`. The engine does not check that the conversation exists before answering. On a streamed reply (`"stream": true`) with a valid id and an owner bearer token it saves the turn in `dua_messages`, like Node: the newest user turn before generation and the full reply text (with `agent_id` `dua-ai` in Agent mode) after the `done` event. Rows are written with the owner's token under RLS, and the `(conversation_id, owner_id)` foreign key rejects a conversation the owner does not have. Saving fails open: a missing conversation, a refused insert or a storage error leaves the turn unsaved and never changes the reply. A resumed run (`resumeRun`) is not saved again.

**Scoped memory injection.** On every `POST /api/chat` with an owner bearer token, the engine reads the owner's 10 newest `dua_memories` rows itself (no Node hop): `scope` `global` plus `group:<conversation_id>` when a valid id is sent, otherwise `global` only. It uses the owner's token plus the anon/publishable key (`SUPABASE_PUBLISHABLE_KEY`, else `SUPABASE_ANON_KEY`), so RLS keeps it owner-only; the service-role key is never used. Rows use the same lines as Node (`- [global|thread (category)] title: summary`), capped at 4000 characters, and are added as a separate system block after the client `memory` (so the `memory` size limit is unchanged); Agent mode also exposes them to the `recall` tool. Missing Supabase config, a non-200 reply, a body over 1 MB, a network error or the 5 second timeout all skip the block and the chat continues normally. The request and response shapes do not change.

`model` may be `Dua`, `ChatGPT`, `Gemini`, `Claude`, `Grok`, or `Kimi`. The engine answers with Gemini. Other names add `notice`.

`stream` omitted or false returns `{ "text": "", "sources": [], "queries": [], "citations": [], "notice": "", "truncated": false, "hint": "" }`. `sources`, `queries`, `citations`, and the extra fields appear only when they apply, matching the Node API's structured citation schema.

`stream: true` is SSE in the same event shape as the Node API, plus agent events the engine emits (`progress`, approval requests, image results). While an Agent stream is waiting, the engine also sends the existing `progress` event (`{"type":"progress","step":"wait","label":"Still working…","state":"active"}`) next to `: heartbeat` comments; clients may ignore this keepalive. Thought summaries go out as `{"type":"thinking","delta":"…"}` before the answer text on a plain streamed chat and on the Agent direct reply (route `chat`, including `agentMode: "instant"`); `CHAT_THINKING_EVENTS=0` turns both off. The research and tool loop keeps sending its step lines (`- Step 1: …`, ADK `[Plan]` / `[A]` / `[Merge]`) as `thinking`, unchanged. Agent mode requires `stream: true` or the engine returns `400` `{ "error": "Agent mode needs streaming. Update the app." }`.

`POST /api/title` body `{ "user": "", "reply": "" }`. Response `{ "title": "" }`.

### Semantic Cost Router (Phase 6A)

The engine router is server-side only and does not change any request or response shape.

- **Plain chat model (`CHAT_MODEL_ROUTER`, default `0` = off).** With `CHAT_MODEL_ROUTER=1`, plain (non-agent) engine chat runs `classify_complexity` on the request `mode` and the last user message. Complex requests (`mode: "reasoning"`, coding/debug/PR or deep-analysis keywords, or more than 400 words) use `AGENT_MODEL`, with one fallback to `VERTEX_MODEL` if that model is missing or not permitted. Everything else stays on `VERTEX_MODEL`. Client fields never choose the tier (a `task` field is ignored). With the flag off, every plain chat uses `VERTEX_MODEL`. Agent mode keeps `AGENT_MODEL`, and OpenRouter free models are unchanged. The tier is written to the server log only.
- **Intent (Agent mode).** `route_agent` decides `chat` (direct reply, no tools), `agent` (research and tool loop) or `code` (coding agent) for each Agent request: greetings and clear task, note or coding words first, then one low-cost model call, with a word-count fallback. The client's `agentMode` (`agent_route` in `apps/ai-engine/app.py`) can force `chat` (`instant`) or rule it out (`agentic`).
- Not routed by the engine: Claude or other providers (unless configured through `ADK_MODELS_JSON`), and Node work such as titles, memory extraction, `@mention` group replies and document `/revise`. The first version of a `kind: "website"` artifact is the exception: one engine `POST /api/page` call, which does apply `AGENT_DAILY_TOKEN_LIMIT` (see "Website page" under Artifacts). A streamed engine reply with a valid `conversation_id` is written to `dua_messages` (see the `conversation_id` paragraph above); a non-stream reply is not. `AGENT_DAILY_TOKEN_LIMIT` (when set) still applies to Agent runs and to that one page call.
- `classify_complexity` keyword lists overlap the thinking-level router (`pick_thinking_level`); both are kept as they are.

### Agent actions, notes, documents

| Method and path | Request | Response |
|---|---|---|
| `GET /api/agent/capabilities` | none | `{ "adkEnabled": false, "storage": {}, "embeddingConfigured": false, "providerRoutes": {}, "customTools": [], "tools": [], "toolCatalog": [{ "id": "", "available": true, "reason": null }], "answerStreaming": true, "codingExecution": {}, "codingCheckpoints": {}, "deviceAutomation": {}, "liveProvidersVerified": false, "build": "unknown" }` |
| `GET /api/agent/actions` | none | `{ "actions": [{ "id": "", "tool": "", "title": "", "details": [], "created": 0, "expires": 0, "expiresIn": 3600, "runId"?: "" }] }` (owner-scoped unexpired pending approvals; non-consuming; default TTL `AGENT_APPROVAL_SECONDS=3600`, HTTP `410` after expiry) |
| `POST /api/agent/action` | `{ "id": "", "decision": "approve"|"reject", "feedback"?: "", "resume"?: true }` (`feedback` max 1000 chars on reject; `resume` defaults to `true` when `runId` exists) | JSON `{ "status": "done"|"failed"|"rejected", "tool": "", "text": "", "runId"?: "", "resumedText"?: "", "pendingActions"?: [] }` (on `failed`: also `"retryable": true|false`, `"outcomeUncertain": true|false`, and optional `"retryApproval"` approval card with a fresh single-use `id`, capped at 3 retries per chain) or SSE stream (`action`, resumed agent events, `done`) when `Accept: text/event-stream` is sent |
| `GET /api/agent/notes/status` | none | `{ "enabled": false, "ready": false, "reason": "" }` |
| `POST /api/agent/notes/reindex` | `{ "offset": 0, "limit": 20 }` | `{ "indexed": 0, "nextOffset": 0, "more": false }` |
| `GET /api/agent/documents` | optional query `project_id` (or `projectId`), `file_path` (or `filePath`) | `{ "documents": [{ "id": "", "name": "", "kind": "document", "project_id": null, "file_path": null }] }` |
| `POST /api/agent/documents` | `{ "name": "", "text": "", "id": "", "project_id": "", "file_path": "" }` or `{ "query": "", "project_id": "", "include_unscoped": false }` (camelCase aliases `projectId`, `filePath`, `includeUnscoped` also accepted) | `{ "id": "", "name": "", "chunks": 1, "indexed": true, "project_id": "", "file_path": "" }` or `{ "matches": [{ "id": "", "name": "", "chunk": 0, "text": "", "citation": "", "score": 0, "project_id": "", "file_path": "" }] }` |
| `DELETE /api/agent/documents` | `{ "id": "uuid" }` or `{ "project_id": "", "file_path": "" }` (either or both) | `{ "deleted": true }` or `{ "deleted": true, "count": 1 }` |
| `GET /api/agent/workspaces` | none | `{ "checkpoints": [{ "id": "", "revision": 0, "base_sha": "", "updated": 0, "expires": 0 }] }` |
| `POST /api/imagine/image` | same image body as the Node route | same stored-image JSON the Node route returns |

### Dua AI task engine routes

The Node task API calls these. A UI can also call them with the owner bearer token.

`POST /api/tasks/plan` body `{ "prompt": "", "team": null }`. When `team` is provided, tools are limited to `["search"]` and step count to 12; disallowed tools return `400`. Response:

```json
{
  "title": "",
  "agents": [{ "id": "research", "name": "Research", "tools": ["search"], "can": "", "cannot": "" }],
  "steps": [
    { "id": "research", "agent": "research", "title": "Research", "dependsOn": [] },
    { "id": "check", "agent": "checker", "title": "Check the research", "dependsOn": ["research"] },
    { "id": "document", "agent": "writer", "title": "Write the document", "dependsOn": ["check"] }
  ]
}
```

`POST /api/tasks/step` body `{ "agent": "research"|"checker"|"writer"|"<custom>", "prompt": "", "inputs": { "research": "", "check": "" }, "agentSpec": { "id": "", "name": "", "tools": [], "can": "", "cannot": "" } }`. Response `{ "status": "completed", "output": "" }` or `{ "status": "failed", "error": "" }`. Outputs preserve Markdown newlines. Custom agents require a matching validated `agentSpec` (tools limited to `["search"]`, reserved input keys such as `memory` blocked); any other agent id without a valid spec is refused.
