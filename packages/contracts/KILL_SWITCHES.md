# Kill-switch contract

This is the authoritative definition of kill-switch names, defaults, ownership
and response messages. The Python engine and Node API implement this contract
independently. Their tests consume the definition below; production does not load
this file or call another service to resolve switches. Runtime deployments remain
self-contained and keep their current behavior.

The engine owns enforcement of engine work, including direct clients and old
APKs. The API owns its routes and publishes `/api/config` capabilities. Each
service reads its own Cloud Run environment. Setting a shared flag on one service
does not update or configure the other. There is no cross-service flag polling.

```json
{
  "version": 1,
  "truthy": ["1", "true", "yes", "on"],
  "maintenanceMessageMaxLength": 300,
  "flags": {
    "DUA_DISABLE_AGENT": {
      "kind": "switch", "default": false,
      "implementedBy": ["api", "engine"], "apiField": "agent"
    },
    "DUA_DISABLE_IMAGINE": {
      "kind": "switch", "default": false,
      "implementedBy": ["api", "engine"], "apiField": "imagine"
    },
    "DUA_DISABLE_VOICE": {
      "kind": "switch", "default": false,
      "implementedBy": ["api"], "apiField": "voice"
    },
    "DUA_DISABLE_MENTIONS": {
      "kind": "exact-switch", "default": false,
      "implementedBy": ["api"]
    },
    "DUA_DISABLE_QUERY_REWRITE": {
      "kind": "exact-switch", "default": false,
      "implementedBy": ["api"]
    },
    "DUA_MAINTENANCE": {
      "kind": "switch", "default": false,
      "implementedBy": ["api", "engine"], "apiField": "maintenance.enabled"
    },
    "DUA_MAINTENANCE_MESSAGE": {
      "kind": "message", "default": "",
      "implementedBy": ["api", "engine"]
    },
    "DUA_DISABLE_MCP": {
      "kind": "switch", "default": false,
      "implementedBy": ["engine"]
    },
    "DUA_ENABLE_LEGACY_LOOP": {
      "kind": "switch", "default": false,
      "implementedBy": ["engine"]
    },
    "DUA_ENABLE_SKILL_ROUTER_SHADOW": {
      "kind": "switch", "default": false,
      "implementedBy": ["engine"]
    },
    "DUA_DISABLE_REPLY_SUGGESTIONS": {
      "kind": "switch", "default": false,
      "implementedBy": ["engine"]
    },
    "DUA_DISABLE_CHANNEL_RULES": {
      "kind": "switch", "default": false,
      "implementedBy": ["api", "engine"], "apiField": "channelRules"
    },
    "DUA_DISABLE_COMPUTER_READS": {
      "kind": "switch", "default": false,
      "implementedBy": ["engine"]
    },
    "DUA_DISABLE_AUTO_AGENT": {
      "kind": "switch", "default": false,
      "implementedBy": ["engine"]
    },
    "DUA_ENABLE_CHAT_SUMMARY": {
      "kind": "switch", "default": false,
      "implementedBy": ["engine"]
    },
    "DUA_ENABLE_BQ_TRACES": {
      "kind": "switch", "default": false,
      "implementedBy": ["engine"]
    },
    "DUA_ENABLE_BQ_TRACE_TEXT": {
      "kind": "switch", "default": false,
      "implementedBy": ["engine"]
    }
  },
  "messages": {
    "maintenance": "Dua is taking a short break for maintenance. Please check back soon.",
    "agent": "Agent mode is paused right now. Normal chat still works; try Agent again later.",
    "imagine": "Imagine is paused right now. Please try again later.",
    "mcp": "External MCP tools are paused right now. Nothing was sent to the external server.",
    "voice": "AI voices and live voice are paused right now. Device voice still works."
  }
}
```

Shared: Agent, Imagine, maintenance, the optional maintenance message and channel rules.
API-only: Voice, mention parsing, and follow-up search query rewriting. `DUA_DISABLE_MENTIONS` and `DUA_DISABLE_QUERY_REWRITE` are on only when their value is exactly `1`; unset or any other value leaves them enabled. Neither is published in `/api/config`. When `DUA_DISABLE_QUERY_REWRITE=1`, multi-turn Brave search skips the fast-model rewrite call and searches with the raw last user turn.
Engine-only: MCP, the legacy loop, the skill router shadow, reply suggestions, computer reads, the auto agent and the chat summary. The engine header
documents its complete set and identifies both API-only switches; the API does
not implement the engine-only switches.

Engine-only switches:
- `DUA_DISABLE_MCP` stops every external MCP tool call (`agent_mcp.py`). The
  tool returns the `mcp` message as an error and sends nothing to the server:
  it is checked before the per-server circuit breaker and before any McpToolset
  connection is opened, and it also closes every pooled MCP session (`McpPool`),
  so no server process or connection stays open while the switch is on.
- `DUA_ENABLE_LEGACY_LOOP` is an opt-in, not a kill switch: on means the legacy
  agent loop may be used. It defaults off like every other switch. Off, the ADK
  engine (`AGENT_ENGINE=adk`) answers simple requests in its direct lane
  (`agent_adk.run`), and `tool_loop` in `app.py` never falls back to the old
  `agent_tools.run` loop; if ADK cannot start it answers with an error instead.
  On, simple requests and ADK start failures use the old loop again (rollback).
  Coding mode and engines without `AGENT_ENGINE=adk` keep the old loop either way.
- `DUA_ENABLE_SKILL_ROUTER_SHADOW` is an opt-in that defaults off: on (and with
  `ADK_EMBEDDING_MODEL` set), each agent turn ranks the starter skills with one
  Vertex embedding call on a background thread and logs a `skill_router.shadow`
  trace row (skill ids and scores, never the message text). It never changes the
  prompt or the answer. Off, or with no embedding model, nothing is called; this
  is the switch that stops the cost (`skill_router.py`).
- `DUA_DISABLE_REPLY_SUGGESTIONS` stops the quick replies under Dua AI's answers
  (`reply_suggest.py`): on, no `reply_suggestions` event is sent and the small
  JSON model call that writes them is never made. Off (the default), each
  finished Dua AI answer costs one extra small model call.
- `DUA_DISABLE_CHANNEL_RULES` stops chat channel rules (`agent_context.py`
  `load_channel_context`, `save_channel_rule`): on, a channel chat gets no channel
  block in its prompt, `save_channel_rule` saves nothing and no `dua://channel/<id>`
  link is suggested; the channel is an ordinary chat again. It adds no model call:
  off (the default), a channel chat only reads its rules (owner token, RLS).
  The API worker reads it too (`channelRulesBlock` in `workflow-worker.mjs`): on, a
  schedule in a channel runs without that channel's rules. Set it on both services
  to turn channel rules off everywhere.
- `DUA_DISABLE_COMPUTER_READS` stops Dua AI reading files on the owner's linked
  computers (`dua_engine/agent/computer_files.py`, Computers Phase 2): on,
  `list_computer_files` and `read_computer_file` are not offered and the engine asks
  the API for nothing. Engine only. It adds no model call. The API routes stay up,
  but with the switch on nothing queues a read, so no helper is handed one.
- `DUA_DISABLE_AUTO_AGENT` stops the auto agent (`agent_suggest.py`): on, no agent is
  chosen before the reply, no `agent_selected` event is sent and Dua AI answers every
  message, also when the client sends `agentAuto: true`; the older `agent_suggestion`
  after the reply works as for clients that do not send it. Off (the default), a
  message from a client that sends `agentAuto: true` costs at most one small model
  call before the reply; other clients never pay it.
- `DUA_ENABLE_CHAT_SUMMARY` is an opt-in that defaults off: on (and with migration
  `202701110001_dua_conversation_summaries.sql` applied), a saved chat whose older
  turns the app no longer sends gets a running summary of them
  (`dua_engine/agent/chat_summary.py`). Each request reads the summary with the
  owner's token (no model call) and puts it in the prompt; after the reply is saved,
  once at least 10 older turns are not in the summary yet, one fast-model call
  (`FAST_MODEL`) merges them in, in the background. Off, nothing is read, written or
  called: this is the switch that stops the cost.
- `DUA_ENABLE_BQ_TRACES` is an opt-in that defaults off: on (and with `DUA_BQ_DATASET`
  set), the official ADK BigQuery Agent Analytics plugin writes one row per ADK event
  (model request and response with tokens, tool start/end/error, agent response,
  invocation end) to BigQuery (`dua_engine/agent/bq_analytics.py`). No chat text: the
  `content` column keeps only the tool name, its origin and token counts
  (`metadata_only`), `content_parts` is left out and session state is not logged.
  It adds no model call; the cost is BigQuery storage and Storage Write API use. Off,
  nothing from `google.cloud` is imported and no row is written: this is the switch that
  stops it.
- `DUA_ENABLE_BQ_TRACE_TEXT` is an opt-in that defaults off and works only with
  `DUA_ENABLE_BQ_TRACES`: on, the whole `content` column is kept, so prompts, replies, system
  prompts and tool arguments and results reach BigQuery, scrubbed by
  `agent_policy.Redactor` and cut at 20000 characters (images and files never). This is
  the one place chat text leaves the logs rule in `AGENTS.md` 4.20, by owner decision
  (2026-12-25). Off (or with the first switch off), no chat text is written.

Environment values are strings. Regular switches accept the listed truthy values after
native whitespace trimming and case normalization; missing, empty and other
values leave a switch off. The message is not a boolean switch and has no effect
while maintenance is off. It replaces runs of ASCII control characters
U+0000–U+001F/U+007F with a space, trims whitespace and truncates to the existing
limit, falling back to the maintenance message when empty.
An `exact-switch` uses its documented exact string value instead of truthy
normalization.

Preserve the existing language details: Python's limit counts Unicode code
points; JavaScript's counts UTF-16 code units. Trimming also follows each language's
native rules. The API `maintenanceMessage` helper always returns a message; the
engine `maintenance_message` returns `None` when maintenance is off. Call sites
retain their existing checks and response shapes.

Maintenance takes precedence where the current route guards apply. It pauses
selected AI work, not every route: account, configuration and stored-data access
remain available.
Agent leaves normal chat available; Imagine pauses image work (and API video);
Voice pauses API AI/live voice while device voice remains available. Route
coverage and exemptions are implementation-specific and are not expanded by
this contract. Names and shared messages must stay aligned; keep the existing
endpoint behavior unless a separate behavior change is requested.

When changing this contract, update the affected implementation and its tests
in the same PR. Do not enable a switch by default or change deployed values as
part of a documentation update. Operator commands live only in the operations
guide; this contract requires no deployment or environment changes.

## Engine auto-save switches (outside the JSON contract)

These two switches are not `DUA_*` contract flags, so they are not in the JSON block above and do not
appear in `/api/config`. The engine reads them from its own environment on every save; only the
exact value `1` turns a switch on. Both default to off.

| Name | Read by | Effect when `1` |
| --- | --- | --- |
| `DISABLE_ARTIFACT_AUTOSAVE` | API and engine | No artifact is saved from chat replies, and the engine's Agent tool `save_space_artifact` saves nothing |
| `DISABLE_MEMORY_AUTOSAVE` | engine | The engine's Agent tool `save_space_memory` saves nothing, and `remember` falls back to a Memory suggestion the user confirms in the app |

The Space Graph `same_chat` links (migration `202612300001`) are made by a database trigger on the saved row, so they have no switch of their own: a switch above stops the save and therefore the link. Removing the links feature is the rollback file `supabase/rollbacks/202612300001_dua_space_autolink_same_chat.rollback.sql`.

## Plain chat on the engine (outside the JSON contract)

`DUA_CHAT_ENGINE` has three values, not on and off, so it is not in the JSON block and does not appear in
`/api/config`. Only the API reads it (`chatEngineMode` in `apps/api/src/core/chat-engine.mjs`), on every request.

| Value | Effect |
| --- | --- |
| unset, empty or anything else | Off (default): plain chat calls Gemini from the API with `GEMINI_API_KEY`; the engine is not called |
| `after_limit` | The same, and once Google's daily limit on that key is used up the engine answers (Vertex AI, billed) |
| `first` | The engine answers (Vertex AI, billed); the direct call is the fallback when it fails before any text |

Removing the variable stops that cost at once. `DUA_CHAT_DAILY_TOKEN_LIMIT` caps it per day.

## Deploy live eval switch (outside the JSON contract)

`DUA_LIVE_EVAL` is a GitHub repository variable, not a service environment variable, so it is not in the JSON
block and neither service reads it. Only the exact value `1` turns on the paid "Live eval gate" step of
`.github/workflows/deploy.yml` (engine `deploy` only). Unset or any other value turns it off: the engine deploy
then runs without the live gate and the run shows a warning. The free CI-green step has no switch.
