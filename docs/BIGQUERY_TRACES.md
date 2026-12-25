# BigQuery traces

Dua engine runs can write one row per ADK event to BigQuery through the official ADK BigQuery Agent Analytics
plugin (`google-adk[bigquery-analytics]`). Code: `apps/ai-engine/dua_engine/agent/bq_analytics.py`, wired in
`run_agent_async` in `apps/ai-engine/dua_engine/agent/adk_runtime.py`. Switches: `DUA_ENABLE_BQ_TRACES` and
`DUA_ENABLE_BQ_TRACE_TEXT` in `packages/contracts/KILL_SWITCHES.md`. Both default off.

## What a row holds

- `error_message` on an error row is the plugin's own short, secret-scrubbed text and can hold part of an error.
- Always: `timestamp`, `event_type` (`USER_MESSAGE_RECEIVED`, `LLM_REQUEST`, `LLM_RESPONSE`, `TOOL_STARTING`,
  `TOOL_COMPLETED`, `TOOL_ERROR`, `AGENT_RESPONSE`, `INVOCATION_COMPLETED`, ...), `agent`, `session_id`,
  `invocation_id`, `user_id`, `trace_id`, `latency_ms`, `status`, `error_message`, and `attributes` (model,
  `usage_metadata` token counts, finish reason).
- Without `DUA_ENABLE_BQ_TRACE_TEXT`: `content` keeps only `tool`, `tool_origin` and `usage` (token counts),
  through `metadata_only` in `bq_analytics.py`; `content_parts` is not written and session state is not logged, so
  no message, reply, system prompt, tool argument or tool result reaches BigQuery.
- With it: `content` holds that text, scrubbed by `agent_policy.Redactor` and cut at 20000 characters. Images and
  files are never stored.

Not covered: replies that skip ADK (the direct reply path in `agent_producer`, `dua_engine/core/orchestrator.py`)
and `dua-api`. Their content-free log rows stay in Cloud Logging (`Trace.emit` in `agent_observability.py`).

## Owner setup (once, after merge)

1. Enable the BigQuery API in the project.
2. Create dataset `dua_traces` in `us-central1`. A default partition expiration (for example 90 days) removes old
   rows by itself.
3. Give the `dua-ai-engine` runtime service account `roles/bigquery.dataEditor` on the dataset and
   `roles/bigquery.jobUser` on the project. The plugin creates table `agent_events` and its views itself.
4. Deploy `dua-ai-engine` with `DUA_ENABLE_BQ_TRACES=1` and `DUA_BQ_DATASET=dua_traces`. Optional:
   `DUA_BQ_PROJECT`, `DUA_BQ_TABLE`, `DUA_BQ_LOCATION`, and `DUA_ENABLE_BQ_TRACE_TEXT=1` for chat text.
5. Send one Dua AI message, then open `dua_traces.agent_events` in the BigQuery console. The engine log shows
   `[dua-adk] BigQuery traces on (...)` once, or `BigQuery traces off: setup failed (<ErrorClass>)`.

To stop: set `DUA_ENABLE_BQ_TRACES=0` (or remove it) and redeploy. Rows already written stay until the dataset's
expiration or until deleted in BigQuery.

## Example queries

Slowest tool calls today:

```sql
SELECT JSON_VALUE(content, '$.tool') AS tool, agent,
       CAST(JSON_VALUE(latency_ms, '$.total_ms') AS INT64) AS ms, status, timestamp
FROM `dua_traces.agent_events`
WHERE DATE(timestamp) = CURRENT_DATE() AND event_type IN ('TOOL_COMPLETED', 'TOOL_ERROR')
ORDER BY ms DESC
LIMIT 20;
```

Tokens per model in the last 7 days:

```sql
SELECT JSON_VALUE(attributes, '$.model') AS model,
       SUM(CAST(JSON_VALUE(attributes, '$.usage_metadata.prompt_token_count') AS INT64)) AS input_tokens,
       SUM(CAST(JSON_VALUE(attributes, '$.usage_metadata.candidates_token_count') AS INT64)) AS output_tokens
FROM `dua_traces.agent_events`
WHERE timestamp > TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY) AND event_type = 'LLM_RESPONSE'
GROUP BY model;
```

Errors in the last 24 hours:

```sql
SELECT timestamp, event_type, agent, status, error_message, invocation_id
FROM `dua_traces.agent_events`
WHERE timestamp > TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 DAY) AND (status = 'ERROR' OR error_message IS NOT NULL)
ORDER BY timestamp DESC;
```

`ASSUMPTION:` the JSON paths above (`$.tool` in `content`, `usage_metadata.*` in `attributes`) follow the plugin's 2.16.0 views; if one
returns null, read the plugin's `v_*` views (for example `v_llm_response`) in the dataset for the exact fields.
