# Supabase account and cloud sync setup

Supabase provides Google-backed accounts, device logout, the authoritative server snapshot for chats and memory, reviewed transfers and optional foreground cache refresh for the Android app. The app supports native Google sign-in and owner-only email login/signup; signed-in Google accounts can set an email password without creating another account. Production uses the dua-api Cloud Run backend at `https://dua-api-228305912525.us-central1.run.app`; deployed settings must be verified in the hosting dashboard. Credentials remain in server configuration. Native Google sign-in, deletion and account protection are described below.

## 1. Create and configure the project

1. Reuse the existing Supabase project for this app. Create a project only when setting up a separate installation, retaining its database password securely.
2. In Authentication → Providers, enable Google (see [Native Google sign-in](#native-google-sign-in)). Keep Google enabled. For the new email flow, enable Email and keep **Confirm email on**; see [Owner email login and signup](#owner-email-login-and-signup). Password reset/recovery routes are not implemented.
3. In Authentication → URL Configuration, review Site URL and the allowed redirect URLs. The removed web client used `https://YOUR-SITE/profile.html` (and the web Google OAuth flow used `/api/account/oauth/callback`); neither page exists any more, so remove those redirect entries. The Android app does not consume confirmation or redirect links (native Google sign-in needs none). Set Site URL to an HTTPS page you control (for example your backend origin); the confirmation itself succeeds regardless of where the browser lands afterwards.
4. Apply `supabase/migrations/202610040001_dua_cloud.sql` using the [CLI workspace](#repository-paths-and-cli-workspace) workflow (not a casual `db push`). It creates the snapshot table, owner-only read policy and authenticated revision-checked write function. Do not disable RLS or grant direct snapshot writes to app users.

## Repository paths and CLI workspace

Checked-in migrations live in `supabase/migrations/`. This repository includes
`supabase/config.toml` (`project_id = "dua-backend"`, `[db.seed] enabled = false`).
Run the CLI from the repository root with `npx supabase` (do not add it as a
package dependency). Never commit an access token, database password,
`supabase/.env`, `supabase/.temp` or `supabase/.branches`.

Create a new migration with:

```bash
npx supabase migration new your_change_description
```

That writes a 14-digit timestamped file under `supabase/migrations/`. Do not
rename the existing 12-digit version prefixes; the CLI version id is the digit
prefix of the filename.

Applying migrations to the hosted project is a live-database change. Do not run
`npx supabase link` or `npx supabase db push` without explicit owner approval.
After that approval, the sequence is:

1. `npx supabase login` (the access token stays in the CLI credential store, never in git).
2. `npx supabase link --project-ref <ref>` (the project ref is stored under gitignored `supabase/.temp`).
3. `npx supabase migration list --remote` to compare local files with `supabase_migrations.schema_migrations`. That history table may not exist yet, because earlier migrations were applied in the SQL editor.
4. For versions already applied in production, mark history without re-running SQL:

   `npx supabase migration repair --status applied <version> ... --remote`

   Do **not** blindly repair every file. `20261102183410_workflow_identity_recovery.sql` is commented "not applied" and `20261102183411_workflow_automation.sql` is commented "source only". Repairing a never-applied version skips SQL that production may still need. Confirm the live schema (or a dry-run) first.
5. `npx supabase db push --dry-run --remote` and review the plan.
6. A real `npx supabase db push --remote` only after a further explicit owner approval. Never run `npx supabase db reset --remote` on production.

## Anonymous access smoke check

Use Node 24+ from `apps/api/` with `SUPABASE_URL` and `SUPABASE_ANON_KEY` (or `SUPABASE_PUBLISHABLE_KEY`) exported, then run `npm run verify:rls`. For an ignored local `.env` instead, run `node --env-file-if-exists=.env scripts/verify-rls.mjs`. Do not use a user access token, secret key or service-role key. The URL must be the project root, not `/rest/v1/`. Missing credentials print a helpful SKIP and exit 0; configuration, network and unverified access results exit 1. The script never prints keys or returned row contents.

The default table list is every table created by `supabase/migrations/` (24 tables: `dua_cloud_snapshots`, `dua_daily_usage`, `dua_imagine_usage`, `dua_voice_usage`, `dua_voice_sessions`, `agent_notes`, `dua_workflow_runs`, `dua_workflow_executions`, `dua_workflow_credentials`, `dua_workflow_automation`, `dua_workflow_deliveries`, `dua_tasks` (created as `dua_orhan_tasks`, renamed in 1q), `dua_artifacts`, `dua_memories`, `dua_conversations`, `dua_messages`, `dua_agents`, `dua_agent_skills`, `dua_conversation_agents`, `dua_artifact_versions`, `dua_agent_instructions`, `dua_agent_triggers`, `dua_device_tokens`, `dua_notifications`; later migrations add more, such as the shared read-only `dua_skill_catalog`, and `DEFAULT_TABLES` in `scripts/verify-rls.mjs` is the full list). Running `npm run verify:rls` with no arguments checks all of them:

```sh
cd apps/api
npm run verify:rls
```

`test/verify-rls.test.mjs` parses the migrations and fails if this list drifts, so a new migration that adds a table must also add it to `DEFAULT_TABLES` in `scripts/verify-rls.mjs`.

Optional `--tables=name,name` checks a subset or other exposed public tables. A missing table/REST schema-cache error is UNVERIFIED, never a pass. This script does not create tables or change grants/policies.

The checker first validates the public key through `/auth/v1/settings`, so a bad credential's 401 cannot make all tables look secure. Each anonymous GET uses `select=*&limit=1`: only an empty array or 401/403 passes. Each POST sends **an empty array, never a row**, with `Prefer: return=minimal,tx=rollback`. Only 401/403 proves INSERT admission is denied. A successful empty batch is inconclusive (and exits 1), because it cannot evaluate a row-level `WITH CHECK` expression. Constraint/validation errors also do not prove protection. No rows can be inserted even if rollback preferences are ignored or RLS is broken. Restrictive row policies that allow empty batches require separate SQL/advisor verification; this conservative script does not claim to audit policy definitions. An empty table returning `[]` also does not, by itself, prove RLS is enabled.

The credential-free backend test suite verifies these outcomes with mocked responses. Live database verification is a separate operator check, not part of PR CI.

## 1b. Stored files bucket (Phase 2: uploads, PDFs, spreadsheets, audio)

Apply `supabase/migrations/202610080001_dua_files_storage.sql` once, using the [CLI workspace](#repository-paths-and-cli-workspace) workflow. It:

- creates a **private** bucket `dua-files` with a 50 MB per-file limit (52,428,800 bytes) and an allowed MIME list (images, PDF, XLSX/XLS/ODS/CSV, TXT/MD/JSON, common audio types);
- adds RLS policies on `storage.objects` so a signed-in user can only **select, insert and delete** objects whose first folder is their own `auth.uid()`. There is no update policy: files are immutable and uploads use `x-upsert: false`.

**Plan limits:** 50 MB is the Supabase Free plan's maximum file size. The bucket limit cannot exceed the project's global limit (Storage → Settings). On Pro and above you can raise both, then set `DUA_FILES_MAX_MB` on dua-api (Secret Manager) to match. Free projects also have a total storage quota; Settings → History and data → Data controls in the app shows how much you use.

The backend talks to Storage with **your own access token** plus the public anon key, so RLS decides every access. No service-role key is used for files. The app uploads straight to Storage with a signed upload URL (valid 2 hours), which avoids the Node API's 4.5 MB request body limit.

Keep new sign-ups off (Authentication → Sign In / Providers → "Allow new users to sign up" off; on older dashboards it sits under each provider, Google and Email). With sign-ups on, anyone could create a Supabase account and upload to their own folder directly through Storage with the public key, even though the backend refuses them every Dua route. Since 2026-12-15 only the owner (`DUA_ALLOWED_EMAIL`) can sign in: friend sign-in (`DUA_FRIEND_EMAILS`) and invite codes were removed (section 1y). Old friend users under Authentication → Users can no longer use Dua; delete one there only if their saved data should go too.

Stored-file variables (dua-api, Secret Manager):

| Variable | Default | Purpose |
| --- | --- | --- |
| `DUA_ALLOWED_EMAIL` | — (required) | Owner lock: only this owner account can sign in, refresh, use cloud snapshots, stored files and online AI, or delete the account. Must be your sign-in email. |
| `DUA_FILES` | on | Set `0` to turn stored files off (the app falls back to small inline files). |
| `DUA_FILES_BUCKET` | `dua-files` | Bucket name, if you renamed it in the migration. |
| `DUA_FILES_MAX_MB` | `50` | Per-file limit the backend enforces. Keep it ≤ the bucket limit. |
| `DUA_HISTORY_FILES` | `4` | How many earlier files are re-attached in full on follow-ups. Older files become a short note. Audio transcripts are always included. |
| `DUA_FILE_TEXT_MAX_CHARS` | `150000` | Cap for text extracted from PDFs/text files. |
| `DUA_SHEET_MAX_ROWS` / `DUA_SHEET_MAX_COLS` / `DUA_SHEET_MAX_CHARS` | `300` / `40` / `120000` | Spreadsheet → CSV caps (per sheet rows/columns, total characters). Truncation is noted in the text sent to the model. |
| `DUA_TRANSCRIBE_PROVIDER` | `auto` | `auto` (Grok → Gemini → OpenAI, whichever keys exist), or `grok`, `gemini`, `openai`. |
| `GROK_TRANSCRIBE_MODEL` | `grok-voice-transcribe-2.0` | xAI speech-to-text model. |
| `OPENAI_TRANSCRIBE_MODEL` | `gpt-transcribe` | OpenAI transcription model (≤ 25 MB; mp3, mp4, mpeg, mpga, m4a, wav, webm). |
| `GROK_FILE_INPUTS` | on | Set `0` to send Grok extracted PDF text instead of an xAI file input. |

API routes: `POST /api/files/sign`, `POST /api/files/url`, `POST /api/files/delete`, `POST /api/files/delete-all`, `GET /api/files/usage`. All require the owner's Supabase sign-in. `/api/config.files` reports `{enabled, maxBytes, types, requiresSignIn}`; older apps ignore it.

Per-file cleanup checks the owner's current server snapshot with the same owner token and retains referenced uploads and generated media. It returns `retained` when paths are kept, so old queued cache-deletion requests finish without deleting those files. If the snapshot cannot be read or validated, no Storage deletion is attempted. Apply the server snapshot migration as well as the Storage migration before using cleanup. Snapshot reads and Storage deletion are separate requests; this guard is not atomic with concurrent snapshot writes. The explicitly reviewed Delete all uploaded files action intentionally deletes files even when chats reference them.

**Deploy order:** apply the migration, set the variables, deploy the backend, then install the new APK. Old APKs keep working unchanged: they never send file references.

## 1c. Imagine (Phase 3: generated images and videos)

Apply `supabase/migrations/202610090001_dua_imagine.sql` once, after the §1b migration, using the [CLI workspace](#repository-paths-and-cli-workspace) workflow. It is safe to run again. It:

- adds `video/mp4` to the `dua-files` bucket's allowed MIME list (nothing else about the bucket changes: still private, 50 MB per file, owner-folder policies);
- creates `public.dua_imagine_usage` (per account and UTC day: images and video seconds; RLS on, no client access);
- creates Imagine usage RPCs as `security definer` functions (they can only add usage, never reset it). After `202611140001_revoke_quota_authenticated.sql` and `202611160001_owner_scoped_quota_rpcs.sql`, `dua_consume_imagine(owner uuid, feature, amount, daily_limit)` is executable by `service_role` only. The backend verifies the caller is the configured owner (`resolveOwner` / `owner_auth`) and passes that user's id; it does not use `auth.uid()`, which is empty on a service-role call. `dua_read_imagine_usage()` still runs with the owner's own token and uses `auth.uid()`.

Generated files live next to your uploads under `<your user id>/`. Deleting or clearing cached chats keeps those files available for server restore. **Delete all uploaded files** permanently removes them; account deletion also attempts file cleanup. Discarded unsent uploads are cleaned up separately. Cloud snapshots keep references to generated images and videos (paths only, never bytes).

Without this migration the backend refuses Imagine requests with a setup message instead of generating without caps; video storage fails with a "run the Phase 3 migration" message.

**Deploy order:** run the migration, set `GROK_API_KEY` (and optionally `GEMINI_API_KEY`) plus any `DUA_IMAGINE_*` variables (see [apps/api/.env.example](apps/api/.env.example)), deploy the backend, then install the new APK.

## 1d. Live voice minutes (Phase 4: realtime voice)

Apply `supabase/migrations/202610100001_dua_voice.sql` once, using the [CLI workspace](#repository-paths-and-cli-workspace) workflow. It is safe to run again and does not change earlier tables. It:

- creates `public.dua_voice_usage` (seconds charged per account and UTC day) and `public.dua_voice_sessions` (one row per live session: reserved seconds, start, end, charged seconds); RLS on, no client access;
- creates live-voice RPCs as `security definer` functions. After the same F-01 and owner-scoped migrations, `dua_start_voice_session(owner uuid, session_id, reserve_seconds, daily_limit_seconds, min_seconds)` is executable by `service_role` only; the backend verifies the owner and passes that user's id. `dua_end_voice_session(session_id)` and `dua_read_voice_usage()` still run with the owner's own token on `auth.uid()`. Starting a session reserves minutes under a row lock, so the daily cap holds even with parallel requests; ending charges the time used (never more than reserved); sessions left open are charged their full reservation once overdue.

Without this migration `/api/voice/session` refuses with a setup message and live voice never starts (hands-free mode still works).

**Deploy order:** run the migration, set the `DUA_VOICE_*` variables if you want non-defaults (see [apps/api/.env.example](apps/api/.env.example)), deploy the backend, then install the new APK.

## 1e. Conversations and messages (relational chat history)

Apply `supabase/migrations/202611190001_dua_conversations_messages.sql` once, using the [CLI workspace](#repository-paths-and-cli-workspace) workflow (`db push` only after explicit owner approval). It is safe to run again and does not change earlier tables. It:

- creates `public.dua_conversations` (uuid id, `agent_id` default `dua-ai` since 1q, `title` default `New chat`, `pinned`, `last_message_preview`, `last_message_at`, `created_at`) and `public.dua_messages` (`role` in `user`/`assistant`/`system`/`tool`, `content` up to 200,000 characters, nullable `model`, `token_count` and `usage` jsonb);
- turns on RLS with `owner_id = (select auth.uid())` policies. Authenticated users may select, insert and delete their conversations and update only `title` and `pinned`; messages are select and insert only and are deleted by the conversation cascade. `anon` has no access;
- ties each message to a conversation of the same owner with a composite foreign key `(conversation_id, owner_id)`;
- adds a `security definer` insert trigger that keeps `last_message_at` and `last_message_preview` (first 200 characters) current. Clients cannot execute it directly.

`dua-api` reads and writes these tables only with the signed-in owner's token and the anon key (`/api/conversations`, see [API_CONTRACT.md](API_CONTRACT.md)). The `service_role` table grant exists only for the scheduled backup job; the API never uses it here. Nothing is copied from `dua_cloud_snapshots`, and `/api/cloud` is unchanged.

## 1f. Task lifecycle columns (table `dua_tasks` since 1q)

Apply `supabase/migrations/202611250001_dua_orhan_tasks_lifecycle.sql` after `202611090001_dua_orhan_tasks.sql`, using the [CLI workspace](#repository-paths-and-cli-workspace) workflow (`db push` only after explicit owner approval). It is safe to run again. It:

- adds three nullable columns to the task table (then `public.dua_orhan_tasks`, now `public.dua_tasks`): `end_reason` (`timeout`, `step_limit`, `user_stop` or `error`), `finished_at_ms` and `stopped_at_ms` (positive epoch milliseconds);
- does not rewrite existing rows and does not change the `status` check, RLS policies, grants or the prune trigger. It adds no table, so the `verify:rls` table list is unchanged.

`dua-api` reads and writes these columns with the signed-in owner's token and the anon key, and maps `status` + `end_reason` to `lifecycleStatus` (see [API_CONTRACT.md](API_CONTRACT.md)).

**Deploy order:** apply this migration before deploying a `dua-api` that includes PR K2. That API selects the new columns, so without them every task route (now `/api/tasks`) fails with the "migration" setup error.

## 1g. Workflow RPCs as the signed-in owner

Apply `supabase/migrations/202611260001_workflow_rpcs_authenticated.sql` after the workflow execution, identity and automation migrations, using the [CLI workspace](#repository-paths-and-cli-workspace) workflow (`db push` only after explicit owner approval). It is safe to run again. It:

- keeps the existing workflow tables and row-level security as they are (`authenticated` may `SELECT` its own executions and automation rows; `dua_workflow_credentials` and `dua_workflow_deliveries` stay locked);
- replaces the workflow mutation RPCs (`enqueue`, `claim`, `control`, `checkpoint`, `recover`, `register`, `automation_disable`, `tick`, `deliver`) as `SECURITY DEFINER` functions with `search_path ''` and requires `auth.uid() = p_owner`;
- grants `EXECUTE` on those RPCs and on `dua_workflow_history` to `authenticated` only (not `anon`, including `dua_workflow_deliver`);
- leaves `dua_workflow_identity` and `dua_workflow_credentials` unchanged. The worker stores the sealed owner session in Secret Manager instead. That table and RPC are unused after this API is deployed and may be archived later; they are not dropped here.

`dua-api` and the workflow worker call these RPCs only with the signed-in owner's access token and the anon key (see [API_CONTRACT.md](API_CONTRACT.md)). External webhook delivery still verifies the HMAC first, then uses a provisioned owner session. `SUPABASE_SERVICE_ROLE_KEY` remains for quota, Imagine, live-voice start, account deletion and the scheduled backup job, not for these workflow tables.

**Agent triggers (K6):** the same worker also runs PR H agent triggers. `/run` queues a one-step execution; with `DUA_WORKFLOW_AUTOMATION_ENABLED=1` each worker tick also reads the owner's enabled `schedule` rows in `dua_agent_triggers` (owner token + anon key), queues the latest due IST cron slot with request key `trg:<id>:<slotEpoch>` and sets `last_run_at` to that slot. On completion the worker inserts into `dua_messages` (only the columns granted by `202611260002`) and `dua_notifications`, then sends the FCM push, all as the owner. No new tables, grants or migrations are needed. Unreadable cron rows are skipped and logged as `trigger_cron_invalid` (trigger ID only, never the prompt).

**Deploy order:** apply this migration, then deploy `dua-api` (and update the VM worker) in the same window if workflow execution is enabled. After the migration, a service-role call has a null `auth.uid()` and is refused. Creating the Secret Manager session secret and granting `secretAccessor` plus `secretVersionAdder` on that one secret are separate, approved live steps; do not pin that secret as a Cloud Run env binding.

## 1h. Function definition history (`dua_function_history`)

Apply `supabase/migrations/202611280001_dua_function_history.sql` after `202611260001_workflow_rpcs_authenticated.sql`, using the [CLI workspace](#repository-paths-and-cli-workspace) workflow (`db push` only after explicit owner approval). It is safe to run again. It:

- creates `public.dua_function_history`, one row per captured function version (`schema_name`, `function_name`, `identity_args`, `definition`, `captured_at`, `captured_by`), with RLS on and no grant to `anon` or `authenticated`; only `service_role` reads or writes it;
- adds `public.dua_capture_function(p_name, p_args, p_captured_by)`, which copies `pg_get_functiondef` for `public.<p_name>(<p_args>)` into the table and raises `function_not_found` when the name and type list match nothing, so a typo fails loudly instead of recording nothing;
- captures the current body of the eleven workflow functions that files 10 and 23 replaced in place, so the next change to any of them has a restore point that predates it;
- adds two indexes: newest version of one function, and capture time.

`p_args` is the type list only, for example `uuid, uuid`, because the helper matches on `oidvectortypes(proargtypes)`. A rollback re-applies the newest captured `definition` for that function. The table is inert until a migration calls the helper, so it cannot affect a running workflow.

Rollback: `supabase/rollbacks/202611280001_dua_function_history.rollback.sql` drops the helper, the indexes and the table. It deletes every captured definition, so export the table first if a body is still needed.


## 1i. Skill catalog (`dua_skill_catalog`)

Apply `supabase/migrations/202612050001_dua_skill_catalog.sql` once, pasted into the Supabase SQL Editor (do not use `supabase db push`). It is safe to run again. It:

- creates `public.dua_skill_catalog` keyed by `slug` (`^[a-z0-9][a-z0-9-]{0,63}$`) with `title` (1 to 120), `description` (1 to 500), `category` (one of `productivity`, `development`, `creative`, `business`, `document`, `communication`, `research`, `automation`), `version` (default `1.0.0`), `body_md` (1 to 50,000), optional `source_url`, timestamps, and a stored generated `search_tsv` over slug, title and description;
- adds a GIN index on `search_tsv` and a B-tree index on `(category, slug)`, so search and category paging stay fast from 50 to 5,000+ rows;
- turns on RLS with one policy, `for select to authenticated using (true)`. `authenticated` has a `select` grant only and `anon` has nothing, so no token can insert, update or delete a catalog row.

The table starts empty. The owner adds or edits rows in the SQL Editor, for example:

```sql
insert into public.dua_skill_catalog (slug, title, description, category, version, body_md)
values ('pdf-summarizer', 'PDF Summarizer', 'Summarize long PDF documents.', 'document', '1.0.0', '# PDF Summarizer
...')
on conflict (slug) do update set title = excluded.title, description = excluded.description,
  category = excluded.category, version = excluded.version, body_md = excluded.body_md, updated_at = now();
```

`dua-api` reads it with the signed-in user's token and the anon key (`/api/skills/catalog`, see [API_CONTRACT.md](API_CONTRACT.md)). Install copies a row into the caller's own `dua_agent_skills` through its existing owner policies, so a later catalog edit reaches a user only when they install again.

**Deploy order:** apply this migration, then deploy `dua-api`. Before that the catalog routes answer `503`.

Rollback: `supabase/rollbacks/202612050001_dua_skill_catalog.rollback.sql` drops the table (and with it the indexes and policy). Installed copies in `dua_agent_skills` stay.

## 1j. Agent catalog (`dua_agent_catalog`)

Apply `supabase/migrations/202612060001_dua_agent_catalog.sql` once, pasted into the Supabase SQL Editor (do not use `supabase db push`). It is safe to run again. It follows the skill catalog (1i) exactly:

- creates `public.dua_agent_catalog` keyed by `slug` (`^[a-z0-9][a-z0-9-]{0,63}$`, never `catalog`, `install` or `generate-prompt`, nor the official agent id; 1q made that `dua-ai`) with `name` (1 to 100), `description` (1 to 500), `category` (one of `productivity`, `engineering`, `design`, `content`, `marketing`, `sales`, `finance`, `research`, `education`, `support`, `life`), `mode` (`auto`, `agent`, `reasoning` or `build`), `version` (default `1.0.0`), `system_prompt` (1 to 20,000), optional `source_url`, timestamps, and a stored generated `search_tsv` over slug, name and description;
- adds a GIN index on `search_tsv` and a B-tree index on `(category, slug)`;
- turns on RLS with one policy, `for select to authenticated using (true)`. `authenticated` has a `select` grant only and `anon` has nothing.

The table starts empty. `supabase/seeds/agent_catalog_starter.sql` holds 12 optional starter agents: paste it into the SQL Editor after the migration (it only upserts rows and is safe to run again), or add your own rows the same way.

`dua-api` reads it with the signed-in user's token and the anon key (`/api/agents/catalog`, see [API_CONTRACT.md](API_CONTRACT.md)). Install copies a row into the caller's own `dua_agents` through its existing owner policies.

**Deploy order:** apply this migration, then deploy `dua-api`. Before that the agent catalog routes answer `503`.

Rollback: `supabase/rollbacks/202612060001_dua_agent_catalog.rollback.sql` drops the table (and with it the indexes and policy). Installed copies in `dua_agents` stay.

## 1k. Artifacts v2 (`dua_artifacts` kind, saved, chat link)

Apply `supabase/migrations/202612070001_dua_artifacts_v2.sql` once, pasted into the Supabase SQL Editor (do not use `supabase db push`). It is safe to run again. It:

- adds `kind` (`website`, `document`, `image`, `code`, `data` or `other`, default `other`, backfilled once from the old free-text `type`), `saved` (default `false`), `source` (`manual` or `chat`), `conversation_id` and `agent_id` to `public.dua_artifacts`;
- ties `conversation_id` to the same owner's chat with a composite foreign key on `(conversation_id, owner_id)`, so a token cannot link another account's chat, and `on delete set null (conversation_id)` keeps the artifact when the chat is deleted;
- adds two partial indexes (saved rows, rows with a chat);
- replaces `public.dua_artifacts_prune()` so the newest-200 cap only counts and removes unsaved rows.

RLS is unchanged: the owner-only policies from `202611140002_dua_artifacts_memories.sql` cover the new columns.

**Deploy order:** apply this migration, then deploy `dua-api` and `dua-ai-engine`. Before the migration the new API fails to create or update artifacts, and chat auto-save quietly saves nothing.

Rollback: `supabase/rollbacks/202612070001_dua_artifacts_v2.rollback.sql` drops the five columns, their constraints and indexes, and restores the previous prune. Titles, urls and versions stay; bookmarks, kinds and chat links are lost.

## 1l. Memory pages (`dua_memories` body, tags, topic)

Apply `supabase/migrations/202612080001_dua_memory_pages.sql` once, pasted into the Supabase SQL Editor (do not use `supabase db push`). It is safe to run again. It:

- adds `body` (markdown, up to 20000 characters, default `''`), `tags` (`text[]`, at most 10, default `'{}'`) and `topic` (up to 40 characters, trimmed, default `''`) to `public.dua_memories`; old rows keep an empty body, no tags and no topic;
- adds the index `dua_memories_owner_topic` on `(owner_id, topic, updated_at_ms desc)` for the topic chips and the topic filter;
- replaces `public.dua_memories_prune()` so the newest-200 cap only counts and removes memories with an empty body: a page the owner wrote is never pruned.

RLS is unchanged: the owner-only policies from `202611140002_dua_artifacts_memories.sql` cover the new columns. `dua_memories_scope_history` is untouched; its trigger only fires on `scope` and `source_conversation_id`. The per-tag rule (characters, length) is checked by the API, not the database.

**Deploy order:** apply this migration, then deploy `dua-api`. Before the migration the new API fails to create or edit memories (`502`) and chat auto-capture quietly saves nothing.

Rollback: `supabase/rollbacks/202612080001_dua_memory_pages.rollback.sql` drops the three columns, their constraints and the index, and restores the previous prune. Titles, summaries, scopes and the scope history stay; page bodies, tags and topics are lost.

## 1m. Agent team templates (`dua_team_templates`)

Apply `supabase/migrations/202612090001_dua_team_templates.sql` once, pasted into the Supabase SQL Editor (do not use `supabase db push`). It is safe to run again. It:

- creates `public.dua_team_templates`: slug, name, description, category (the eleven agent catalog categories), up to 5 `tags`, 1 to 3 `agent_slugs` (each shaped like a catalog slug) and a `sort_order`;
- adds the index `dua_team_templates_category_order_idx` on `(category, sort_order, slug)`;
- turns RLS on with one policy: every signed-in user may read every row. There is no write policy and no write grant for `authenticated` or `anon`, so only the SQL Editor or the service role fills it.

Then, optionally, paste `supabase/seeds/team_templates_starter.sql` (6 starter templates). Apply `supabase/seeds/agent_catalog_starter.sql` first: every agent slug in the templates is a row of that seed, and creating a team whose agent is missing from `dua_agent_catalog` answers `409`.

No billing column: a team's AI replies are paid by the group owner, as for every group (owner decision, 2026-12-02).

**Deploy order:** apply this migration (and the seeds), then deploy `dua-api`. Before the migration `GET /api/teams/templates` and a create from a template answer `503`; a create with your own `agentSlugs` still works.

Rollback: `supabase/rollbacks/202612090001_dua_team_templates.rollback.sql` drops the table. Teams already created stay as normal groups.

## 1n. Artifact sharing and comments (`dua_artifact_shares`, `dua_artifact_comments`)

> Removed on 2026-12-15 with the friends part: `202701010001_dua_remove_friends.sql` (section 1y) drops these tables. Kept below as history.

Apply `supabase/migrations/202612100001_dua_artifact_shares.sql` once, pasted into the Supabase SQL Editor (do not use `supabase db push`). It is not safe to run twice: a second run fails on `create table` and changes nothing. It:

- creates `public.dua_artifact_shares` (`owner_id`, `artifact_id`, `conversation_id`, `shared_at`): the artifact's owner shares it into a group they own or are a member of. Only that owner inserts or deletes the row; the group can read it;
- creates `public.dua_can_read_artifact(owner, artifact)`, a security definer helper: true for the owner, and for a member or owner of a group the artifact is shared into, but only while the sharer is still in that group;
- adds `dua_artifacts_select_shared` and `dua_artifact_versions_select_shared`, extra select policies through that helper. Existing owner policies are untouched and no write policy is added, so a member can never rename, revise or delete someone else's artifact;
- creates `public.dua_artifact_comments`: anyone who can read the artifact comments as themselves (1 to 2000 trimmed characters). The author, or the artifact's owner, deletes a comment.

Removing a share, or the sharer or the reader leaving the group, ends read access on the next query.

**Deploy order:** apply this migration, then deploy `dua-api`. Before the migration every `/shares`, `/comments`, `/view` and `GET /api/conversations/:id/artifacts` call answers `503`; the rest of the artifacts API is unaffected.

Rollback: `supabase/rollbacks/202612100001_dua_artifact_shares.rollback.sql` drops the two select policies, both tables and the helper. Every share and comment is lost; artifacts become owner-only again.

## 1o. Artifact files and previews (`dua_artifacts` columns)

Apply `supabase/migrations/202612110001_dua_artifact_files.sql` once, pasted into the Supabase SQL Editor (do not use `supabase db push`). It is safe to run again. It adds three nullable columns to `public.dua_artifacts`:

- `file_path`: an object in the existing private `dua-files` bucket, which must sit in the owner's own folder (a check constraint repeats the bucket's folder rule);
- `mime_type`: that file's type, set together with `file_path` or both null;
- `preview`: up to 300 characters of card text.

No new bucket and no Storage policy change: `dua-files` from `202610080001_dua_files_storage.sql` must already exist. RLS on `dua_artifacts` is unchanged.

**Deploy order:** apply this migration, then deploy `dua-api` and `dua-ai-engine`. Before the migration the new chat auto-save and revise fail to save (the column is missing), so do not deploy first.

Rollback: `supabase/rollbacks/202612110001_dua_artifact_files.rollback.sql` drops the three columns and their checks. Files stay in the bucket; the links from artifacts and every preview are lost.

## 1p. Memory page edit history (`dua_memory_versions`)

Apply `supabase/migrations/202612120001_dua_memory_versions.sql` once, pasted into the Supabase SQL Editor (do not use `supabase db push`). It is safe to run again. It needs `202612080001_dua_memory_pages.sql` (the `body`, `tags` and `topic` columns) applied first.

- Every update of a memory's title, summary, body, tags or topic keeps the page as it was in `public.dua_memory_versions`, newest 30 per memory. A scope change alone is not a page edit.
- Deleting a memory deletes its versions too.
- RLS: the owner can read their own versions; nobody can insert, update or delete them with a token. Only the triggers write.

**Deploy order:** apply this migration, then deploy `dua-api`. Before the migration the two new routes answer 503 with a setup hint; nothing else changes.

Rollback: `supabase/rollbacks/202612120001_dua_memory_versions.rollback.sql` drops the two triggers, the three functions and the table. Every earlier version is lost; live memories stay.

## 1q. Clean break: one agent `dua-ai`, tasks in `dua_tasks`

Apply `supabase/migrations/202612130001_dua_ai_and_tasks_clean.sql` once, pasted into the Supabase SQL Editor (do not use `supabase db push`). It is safe to run again. Owner decision 2026-12-06, made while the app has no external users. It:

- moves every stored agent id `dua-work` or `dua-agent` to `dua-ai` in `dua_conversations`, `dua_messages`, `dua_conversation_agents`, `dua_agents` (renamed to `Dua AI`; one row per owner kept), `dua_agent_skills`, `dua_agent_instructions`, `dua_agent_triggers`, `dua_artifacts` and `dua_notifications`, and sets the `dua_conversations` and `dua_agent_skills` defaults to `dua-ai`. `dua_workflow*` tables are not touched;
- makes `dua_agent_catalog` reserve `dua-ai` (with `catalog`, `install`, `generate-prompt`); it stops if a catalog row already uses `dua-ai`;
- renames `dua_orhan_tasks` to `dua_tasks` with every index, constraint and policy (same rules, new names), replaces the prune trigger and function with `dua_tasks_prune`, and replaces `dua_orhan_tasks_reap` with `dua_tasks_reap` (same body, `service_role` execute only);
- changes the `dua_workers` kind `orhan` to `tasks` in the check, the rows and `dua_worker_heartbeat`.

`dua_task_events` needs no change: it has no foreign key to the task table. The task table was never in the `supabase_realtime` publication, and there was never a lifecycle view.

**Deploy order:** apply this migration, then deploy `dua-api` and `dua-ai-engine` from the same commit. The old API reads `dua_orhan_tasks`, so task routes fail between the two steps.

Rollback: `supabase/rollbacks/202612130001_dua_ai_and_tasks_clean.rollback.sql` restores every old name and the old defaults. Deploy the previous API and engine first. It cannot tell `dua-work` from `dua-agent` any more, so every `dua-ai` row becomes `dua-work`, which the old API accepts.

## 1r. Workspaces, phase 1: tables and helpers (`dua_workspaces`, `dua_workspace_members`; removed by 1u)

Apply `supabase/migrations/202612150001_dua_workspaces.sql` once, pasted into the Supabase SQL Editor (do not use `supabase db push`). It is safe to run again. Owner request 2026-12-06 (workspace plan). It is additive: no existing table, policy or function changes, and no API code reads the new tables yet.

- `dua_workspaces`: id, slug, name, `kind` (`workspace` or `personal`), `max_members` (default 20), `legacy_user_id` (set by the phase 2 backfill), soft delete with `deleted_at`.
- `dua_workspace_members`: (workspace_id, user_id), role `owner`, `admin` or `member`, exactly one owner per workspace.
- RLS: a signed-in user reads only the workspaces they belong to and their member lists. Nobody writes with a token; only the service role and the backfill write.
- Helpers: `dua_workspace_role(workspace)` (the caller's role or null), `dua_ai_owner()` and `dua_is_dua_ai_owner()` (read the per-request setting `dua.ai_owner_user_id`; missing means false). Nothing calls them yet.

**Deploy order:** none needed. The live API ignores these tables.

Rollback: `supabase/rollbacks/202612150001_dua_workspaces.rollback.sql` drops both tables and the three functions. Roll back the later workspace files first; it refuses while any table still has `workspace_id`.

## 1s. Workspaces, phase 2: backfill (one workspace per owner)

Apply `supabase/migrations/202612150002_dua_workspaces_backfill.sql` once, after 1r, pasted into the Supabase SQL Editor. It is safe to run again. It prints a notice with how many owners got a workspace and how many `owner_id` values are not in `auth.users` (those rows get no workspace).

- Adds `dua_ensure_owner_workspace(user)` (service_role only): the user's workspace, created on first use with the user as its only `owner`.
- Gives every user who owns rows today their own workspace. Friends in `dua_members` are not added to anyone's workspace: each user keeps exactly today's privacy. Sharing one workspace between friends is a later owner decision.

**Deploy order:** none needed. The live API ignores workspaces.

Rollback: `supabase/rollbacks/202612150002_dua_workspaces_backfill.rollback.sql` deletes the workspaces that have a `legacy_user_id` with their memberships and drops the function. Roll back 1t first if applied.

## 1t. Workspaces, phase 3: `workspace_id` on every owner-scoped table

Apply `supabase/migrations/202612150003_dua_workspace_id_columns.sql` once, after 1s, pasted into the Supabase SQL Editor. It is safe to run again. If it stops with a lock timeout, nothing was applied: run it again.

- Adds a nullable `workspace_id` (foreign key to `dua_workspaces`, `on delete restrict`, indexed) to the 28 tables that carry `owner_id`, and fills it from each owner's workspace. It prints how many rows it filled per table.
- A `before insert or update of owner_id, workspace_id` trigger on each table sets `workspace_id` to the owner's workspace (created on first use). A client value is ignored.
- Policies, `on_conflict` targets, primary keys and API responses do not change; the API never sends or reads `workspace_id`.

**Deploy order:** none needed. The API that is live today keeps working, and every row it writes gets its `workspace_id` from the trigger.

Rollback: `supabase/rollbacks/202612150003_dua_workspace_id_columns.rollback.sql` drops the 28 triggers and columns and `dua_set_workspace_id`. The values can be recomputed by applying the forward file again.

## 1u. Remove workspaces (`202612160001`)

Apply `supabase/migrations/202612160001_dua_workspaces_remove.sql` once, after 1t, pasted into the Supabase SQL Editor. It is safe to run again, and safe where 1r to 1t never ran. Owner decision 2026-12-07: no workspaces.

- Drops the 28 `<table>_set_workspace_id` triggers and `workspace_id` columns, the functions `dua_set_workspace_id`, `dua_ensure_owner_workspace`, `dua_workspace_role`, `dua_is_dua_ai_owner`, `dua_ai_owner`, and the tables `dua_workspace_members` and `dua_workspaces`.
- Every `owner_id` column, policy and row stays as it is.

**Deploy order:** none needed. The API never used workspaces.

Rollback: apply 1r, 1s and 1t again (`supabase/rollbacks/202612160001_dua_workspaces_remove.rollback.sql` explains).

## 1v. Team agents (`dua_agents.kind`, `202612170001`)

Apply `supabase/migrations/202612170001_dua_agents_kind.sql` once, after 1u, pasted into the Supabase SQL Editor. It is safe to run again. Owner decisions 2026-12-07 (A3, A5, A6/A7).

- Adds `dua_agents.kind`: `personal` (default, every existing row) or `team`, with `dua_agents_kind_check`, `dua_agents_official_personal_check` (Dua AI is never a team row) and the partial index `dua_agents_team_idx`.
- No RLS change. Only the Dua AI owner (`DUA_AI_OWNER_USER_ID`) creates team agents, as their own rows. The API reads them with the service role, only where `kind = 'team'` and `owner_id` is the Dua AI owner, for chats when `DUA_AI_OWNER_USER_ID` is another account; the read-only friend view in `GET /api/agents` was removed on 2026-12-15.

**Deploy order:** migration first, then the API. An API deployed first shows no team agents and saves personal agents as before; it never breaks.

Rollback: `supabase/rollbacks/202612170001_dua_agents_kind.rollback.sql`.

## 1w. Group agents primary key (`202612180001`)

Apply `supabase/migrations/202612180001_dua_conversation_agents_pk_owner.sql` once, after 1v, pasted into the Supabase SQL Editor. It is safe to run again. Owner review 2026-12-07.

- The `dua_conversation_agents` primary key becomes (conversation_id, agent_id, owner_id). The 202612140001 foreign key already blocks agent slot squatting; this keeps it blocked even if that key is ever rolled back.
- No row, policy or grant changes.

**Deploy order:** either. The API's add-agent call upserts on whatever the primary key is.

Rollback: `supabase/rollbacks/202612180001_dua_conversation_agents_pk_owner.rollback.sql`.

## 1x. Agent avatars (`dua_agents.avatar`, `202612190001`)

Apply `supabase/migrations/202612190001_dua_agents_avatar.sql` once, after 1w, pasted into the Supabase SQL Editor. It is safe to run again. Owner decision 2026-12-07.

- Adds nullable `dua_agents.avatar`: a character look (`look:<part>.<part>...`), a shape and colour avatar (`shape:<Silhouette>.<Swatch>`, no migration: the check is length only) or a small `data:image/...;base64,...` picture, with `dua_agents_avatar_check` (30000 characters at most). Null means the app draws the generated avatar.
- No RLS change: the avatar lives on the agent row, so it is seen and edited by exactly the people who see and edit the agent.

**Deploy order:** migration first, then the API. An API deployed first lists agents without avatars and rejects nothing it already accepted; only saving an avatar fails until the migration is in.

Rollback: `supabase/rollbacks/202612190001_dua_agents_avatar.rollback.sql`.

## 1y. Remove the friends part (`202701010001`)

Owner decision 2026-12-15: only the owner signs in. `supabase/migrations/202701010001_dua_remove_friends.sql` removes friend invites and the circle (`dua_invites`, `dua_members`, `dua_redeem_invite`), people in group chats (`dua_conversation_members`, `dua_messages.sender_id`, `dua_is_conversation_member`), DMs (`dua_conversations.kind`, `dm_user_a`, `dm_user_b`) and Space shares and comments (`dua_artifact_shares`, `dua_artifact_comments`, `dua_can_read_artifact`). Before dropping `kind` it deletes DM conversations and friend groups (`agent_id = 'friend-group'`) with their messages. Agent group chats, agent teams, `dua_conversation_agents` and `dua_team_runs` are untouched.

- **Order:** deploy `dua-api` and the engine (then promote the engine to 100%) and test first. Older code still reads these tables and fails once they are gone.
- **Run by hand** in the Supabase SQL Editor, after a backup. One transaction, safe to run twice. Never `supabase db push`.
- Rollback: `supabase/rollbacks/202701010001_dua_remove_friends.rollback.sql` re-creates the empty tables, columns, functions and policies only. Deleted rows do not come back, and the old friend code must be redeployed for them to be useful.

## 1z. Chat channels (`202701020001`)

Owner decision 2026-12-19: channels are topic threads (Design, Email Checker, Daily Planning) kept in groups, plus one Everything channel. `supabase/migrations/202701020001_dua_chat_channels.sql` creates `dua_chat_channels` (one row marks one of the owner's conversations as a channel: group, icon key, colour key, subtitle, at most one `is_everything` per owner) and `dua_chat_channel_rules` (the rules Dua saved for a channel). Both follow their conversation (`on delete cascade`) and are owner-only under RLS. Memories, messages and tasks are not touched: memory stays one shared pool.

- **Order:** apply this file first, then deploy `dua-api`. Until it is applied, `/api/chat-channels` answers `503` with the migration name; nothing else changes.
- **Run by hand** in the Supabase SQL Editor. One transaction. Never `supabase db push`.
- Rollback: `supabase/rollbacks/202701020001_dua_chat_channels.rollback.sql` drops both tables (rules first); the conversations and their messages stay as ordinary chats. Roll the API back first.

## 1za. Chat summary (`202701110001`)

Owner decision 2026-12-25: the app sends only its newest turns, so Dua AI keeps a running summary of the older turns of a chat. `supabase/migrations/202701110001_dua_conversation_summaries.sql` creates `dua_conversation_summaries` (one row per conversation: the summary and how far it reaches). It follows its conversation (`on delete cascade`) and is owner-only under RLS. Only the engine reads and writes it (`dua_engine/agent/chat_summary.py`), and only with `DUA_ENABLE_CHAT_SUMMARY` on.

- **Order:** apply this file first, then set `DUA_ENABLE_CHAT_SUMMARY=1` on dua-ai-engine. With the switch on and no table, the engine reads and saves nothing and chat works as before.
- **Run by hand** in the Supabase SQL Editor. One transaction. Never `supabase db push`.
- Rollback: `supabase/rollbacks/202701110001_dua_conversation_summaries.rollback.sql` drops the table; conversations and messages stay. Turn the switch off first.

## 1zb. Chat token limit (`202701120001`)

Phase 1 of the Dual Provider Path plan: plain chat (`POST /api/chat` on dua-api) gets a daily token limit that shares one count with the engine's Agent limit. `supabase/migrations/202701120001_dua_chat_token_usage_rpcs.sql` adds `dua_chat_tokens_today` and `dua_add_chat_tokens`, two `service_role`-only functions that read and add to the engine's row in `dua_adk.owner_usage` (owner, IST day). No table change.

- **Order:** `202701100001` must already be applied (this file stops with an error otherwise). Apply this file, deploy dua-api, then set `DUA_CHAT_DAILY_TOKEN_LIMIT` on dua-api. Unset, nothing calls these functions.
- **Run by hand** in the Supabase SQL Editor. One transaction. Never `supabase db push`.
- Rollback: `supabase/rollbacks/202701120001_dua_chat_token_usage_rpcs.rollback.sql` drops both functions; the counts stay. Unset the variable first.

## 2. Configure the shared backend

Add these as Secret Manager secrets (same names) and re-run `apps/api/deploy-cloudrun.sh`:

- `SUPABASE_URL`: project URL, such as `https://PROJECT.supabase.co`.
- `SUPABASE_ANON_KEY`: the project's public publishable key or legacy anon key.

`SUPABASE_ANON_KEY` accepts only the project's public publishable/anon credential; service-role/secret credentials are rejected in that field. Optional deletion and durable request quotas use a separate server-only `SUPABASE_SERVICE_ROLE_KEY`. Keep existing model configuration. Supabase credentials are read by the backend and are not embedded in the Android app. Local development uses an ignored `apps/api/.env`; run `npm start` from `apps/api` with Node 24 or newer.

Android defaults to the dua-api Cloud Run backend through `DUA_API_BASE_URL`. Native source changes reach installed apps through a later release; routine compilation/JVM tests do not package an APK. The backend serves `/api/account/*`, `/api/cloud` and `/api/cloud/chat`. No separate Supabase key belongs in Android.

### Delete one conversation

The updated backend reports `/api/config.history.delete` when owner/cloud setup is configured. Android shows **Delete chat** alongside the separate **Remove cached chat** action. After confirmation, `DELETE /api/cloud/chat` sends `chatId`, `expectedAccountId`, `expectedRevision` and `confirmation: "DELETE CHAT"`. The backend verifies the owner, reads their snapshot through RLS and uses the existing `dua_write_cloud_snapshot` RPC to write only that chat's removal with a revision check. Concurrent changes fail with a conflict; retrying an already recorded deletion does not write another revision.

The snapshot's optional `deletedChatIds` field retains up to 10,000 IDs within the existing 4 MiB limit. All current backend snapshot uploads/clears preserve these server-created IDs, and uploads containing a deleted chat ID are rejected. Client-supplied IDs cannot create deletion records. Updated Android sync/download flows apply confirmed IDs to the cache and active buffers; older APKs cannot re-upload those IDs through the updated backend, but may still show an old cached copy. Stored files are retained. Existing exports can restore independently imported copies with fresh IDs.

No additional SQL migration is required. Deploy this backend before installing the updated APK; refresh setup if the action is missing. An older backend rollback can strip deletion metadata and remove the protection. Database backup retention and live owner/RLS settings still require production verification.

### Native Google sign-in

Google is the main sign-in method; owner-only email login also exists (Android Account screen and the same-origin website). Android uses native Google Sign-In (Credential Manager) and sends the ID token plus the raw nonce to `POST /api/account/google-token`, which exchanges them with Supabase. To enable it:

- In Supabase Authentication → Providers, enable Google with the OAuth web client ID.
- Build the app with that web client ID via the `duaGoogleWebClientId` Gradle property or the `GOOGLE_CLIENT_ID` environment variable.
- In the existing Google Cloud Android OAuth client, register package `com.dua.ai` and the permanent signing certificate's SHA-1 from `apps/android/app/signing-certificate.properties`. Use the saved key for every update. A different build machine's debug certificate will not match this client.
- The **Sign in with Google** button appears on the first-launch welcome screen and in Settings → Profile. Without a web client ID the button reports that sign-in is not configured for the build. **Skip for now** on the welcome screen goes straight to local chat and is remembered on the device.

`SUPABASE_AUTH_REDIRECT_URL` was only used by the removed web OAuth redirect flow and is no longer read; do not recreate it on Cloud Run.

## 3. Verify after deployment

- On a fresh install, the welcome screen shows **Sign in with Google**. Sign in and check the app opens chat. Settings → Profile shows the account card (Google name and email) and a single **Log out** button. Chat greetings use the first word of the Google account name (`full_name`, then `name`; an older saved `display_name` is the fallback).
- Open Settings → Cloud sync. Review an upload before confirming it. Automatic sync starts only after device/account consent; sign-in alone does not enable it.
- Sign into the same account on another device, review Download, then confirm the merge. Check drafts and explicitly saved memory notes.
- Test two accounts: account B must not read account A's snapshot.
- Review an upload on both devices, upload from one, then confirm the older review on the other. The latter must report a conflict instead of overwriting silently.
- Stored files: sign in as the owner, attach a PDF over 2 MB, check the upload progress, send, then ask a follow-up about it. Delete the chat and check Storage → `dua-files` → your folder no longer has the file. Try `GET /api/files/usage` as a different account: it must return 403.
- Log out from Profile, confirm the dialog, and check the session clears while the server snapshot remains authoritative. The phone cache may remain until cleared; use the separate reviewed Clear server snapshot action to delete server data.

## Data and security behavior

Cloud storage uses whole snapshots with revision checks. Manual uploads replace the snapshot after review. Reviewed downloads restore each server chat at its original ID, including the open chat's messages, draft, model, summary and Build repository. Different phone versions are retained as separate `unsynced-` copies; phone-only chats remain cached. Repeating the same download does not create extra copies. Server memory notes replace cached notes, including when the server has no notes. The combined snapshot must fit the limits before history or memory is changed; finish an active reply or PR request before downloading.

Optional automatic sync runs only while the app is in the foreground and pauses for account changes, deletions, conflicts, failed storage or active PR creation. Consent is specific to the device/account. Sync reads include drafts waiting for their save debounce. After a successful cache write, the open chat's messages, draft, model, summary and Build repository are rebound to the merged server version, so the next draft save preserves downloaded content. Pending attachments stay attached to the open chat. Unlike reviewed downloads, automatic sync uses its last-sync baseline to preserve offline edits and propagate memory changes: notes deleted on the phone since the last sync are intentionally removed from the server snapshot; new local notes are retained. Clearing cloud writes an empty revision so stale uploads still conflict. Background/realtime sync remains pending.

Before the first automatic sync establishes a saved baseline, transient content hashes protect chat edits made during its account/cloud checks, including retries in the same app session. The server chat keeps its original ID; a differing live phone edit is retained as an `unsynced-` copy and included in the revision-checked upload. An unchanged pre-existing cache still yields to the server, and first-sync memory still follows the server (phone notes are kept only if the server snapshot is empty). If the combined recovery exceeds snapshot limits, sync pauses for review before changing the cache or uploading. These first-read hashes are not saved to sync settings and do not survive process termination; reset/review starts a new comparison.

User-initiated version-1 chat JSON backups preserve the same bounded chat metadata, including extracted attachment text, stored-file references/transcripts, summaries, Run code and Build results and Imagine state. They exclude memory notes, account sessions and raw file/audio bytes. Imports create separate cache chats with fresh chat/message IDs and remapped summary references; an authenticated sync makes those copies server-backed. A JSON backup cannot recover deleted Storage objects or expired provider-only video links. Export is validated before its destination is opened, and the combined imported cache must fit the same count/byte limits before persistence.

Limits: 100 chats per snapshot, 500 messages per chat, 8,000 draft characters, 1,048,576 message characters, 10 memory notes of 200 characters each, and 4 MiB of normalized app JSON. PostgreSQL's JSON representation includes spaces, so snapshots near the limit may need to be reduced. Raw file/audio bytes, local settings and provider keys are not synced; file references, bounded text attachment context, audio transcripts and other server-backed chat metadata are synced as metadata. Saved memory notes are included even if memory use is currently switched off; download preserves that opt-in switch. The review shows drafts and notes before upload.

The backend preserves and validates stable message IDs, bounded attachment context, file references/audio transcripts, summaries, Imagine state, Run code results and Build proposals/PR links on both snapshot write and read. Older version 1 snapshots without these optional fields remain readable. Raw file/audio bytes and unknown credential fields are not copied into the normalized snapshot.

The phone cache is disposable and is separate from the signed-in server snapshot. Imported chats first enter the phone cache and become server-backed only after an authenticated sync. Logout does not delete server data; clear the cache when appropriate on a shared device. Never treat a restored cache as authoritative before signing in and syncing the owner account.

For non-native callers the backend still issues Secure, HttpOnly, SameSite=Strict cookies scoped to `/api`. Android encrypts tokens with Android Keystore and excludes session preferences from cloud backup and device transfer. Logout attempts server revocation and always permits local native session removal; if revocation cannot be confirmed, an already issued JWT may remain usable until expiry.

Cloud storage is protected by user-token RLS and revision checks; it is not end-to-end encrypted. Account deletion and native Google sign-in are implemented with separate setup. Model-based automatic memory extraction, server push and background/realtime synchronization remain pending. Reviewed memory proposals and foreground cache refresh are available.

## Completed reply saving

Updated native clients use `/api/config.history.persistReplies` (explicit `true`) and send owner-bound `persistence` metadata with streaming `/api/chat` requests. Auto/Reasoning and Build replies are written by the backend using the existing `dua_write_cloud_snapshot` RPC before the stream sends `saved` and `done`. This works with foreground sync disabled and needs no new schema, admin key or migration. Deploy the backend first, install the updated APK and refresh Feature setup. Old clients/requests without this metadata keep their existing sync flow.

The request binds chat, prompt and reply IDs plus a versioned digest of the phone's message history. The backend verifies the signed-in owner, project and current snapshot before generation. Imported/older unsynced chats and earlier stopped offline turns need reviewed sync before continuing. A retry replaces only the latest reply; a stopped pair never previously saved can be completed against its matching server prefix. Completed replies, summaries, source footers, code results and Build metadata are retained with stable IDs; raw inline file bytes are not stored in the snapshot.

Before saving, the backend re-reads the snapshot and preserves unrelated chats, memory, projects, deletion markers and concurrent draft/title/pin edits. Changed/deleted target history or a cleared snapshot causes a conflict. A CAS conflict can re-read and retry the write once, without another AI call. The existing whole-request deadline remains; generation reserves up to 45 seconds for the final authenticated read/write. Cancellation before completion does not save a completed reply; a write already in flight can commit before its acknowledgement is lost.

`saved` includes the owner/chat/reply IDs, revision, chat metadata and reply-content digest. Android validates it before applying server metadata and does not mark a persisted request complete without the receipt. Local unsynced title/pin/draft edits stay in the cache for the existing review flow. Failed/uncertain saves retain received text on the phone and require cloud review instead of silently regenerating or overwriting a newer version. Snapshot count/byte limits still apply. Imagine and live realtime voice use their existing flows.

## Validation status

Mocked tests cover authentication, refresh, ownership, redacted errors, limits, conflicts and foreground synchronization. The SQL migration was exercised with owner isolation, write permissions and revision tests. Routine Android checks compile sources and run JVM tests without assembling an APK. Live account/deployment and physical Android Keystore/lifecycle checks remain separate.

## Hosting migration

The Node API moved from Vercel to Cloud Run (`dua-api`) and kept the existing Supabase project, schema and SMTP. Environment values do not transfer automatically between hosts; each one is a Secret Manager secret.

## Chat pins (optional snapshot metadata)

Version 1 chat records now accept optional `pinned: true/false`. Missing fields decode as unpinned; invalid non-Booleans are rejected. New Android uploads send both states explicitly. On an existing account-bound, revision-checked `/api/cloud` PUT, the updated backend preserves the server’s pin for a matching chat when a legacy APK omits `pinned`. Explicit false unpins. Server deletion removes the chat and its pin together; a pin cannot bypass deleted-ID protection.

Deploy this backend before installing the pin-enabled APK and refresh setup (`history.pin: true`). No SQL/RLS migration or new API route is required. Automatic sync stores pin IDs separately from content hashes, preserving old content baselines and avoiding pin-only recovery copies. Owner lock, account checks and the existing RPC conflict checks remain in force. Source tests use mocked Auth/REST/RPC responses; no live database write or physical-device sync is verified by them.

## Owner email login and signup

Deploy the matching backend before installing this APK. The owner lock (`DUA_ALLOWED_EMAIL`) must contain the same verified email used by the account; keep `DUA_REQUIRE_LOGIN=1`. No new secret, database migration or Google signing-key change is needed. `/api/account/features.emailAuth` advertises backend support, not proof that the Supabase provider or email delivery is configured.

1. In Supabase Authentication → Providers, keep Google enabled, enable **Email**, and keep **Confirm email on**. The backend checks `/auth/v1/settings` (`external.email: true`, `mailer_autoconfirm: false`) and fails closed otherwise. Do not disable email confirmation to get signup working.
2. Fareed’s existing Google account: sign in with Google → Profile & Settings → Account → **Set email password**. This updates that account with its existing user ID; it does not create another account or move chats. Use 8–128 characters and repeat the password. A stricter project password/secure-change policy can require a fresh Google sign-in before retrying; the app does not bypass it.
3. A separate fresh installation without an owner account: allow signup only while establishing that owner, then use **Sign in with email → Create owner account** for `DUA_ALLOWED_EMAIL`. Confirm the email link, return to the app and use **Email sign-in**. A confirmation-pending response is not signed-in success. Once the owner exists, turn new signups off in Supabase; Google/email login and authenticated password setup remain available. The underlying Supabase signup policy is separate from the backend’s owner filter.
4. Verify actual mail delivery. Supabase’s default SMTP has recipient restrictions and low rate limits; configure SMTP in Supabase if required for the owner’s address. New Free projects using default SMTP cannot customize templates (June 2026 change). The app uses the existing confirmation link and does not depend on a custom OTP template. Keep Site URL/redirects on an HTTPS page you control. This backend has no confirmation web page, and the APK does not import URL tokens; after confirmation, return manually and sign in.
5. In the APK, Account should show the email button after setup refresh. Welcome also offers **Continue with email** when backend support is known. Verify login, logout, restart/session refresh and an attempted non-owner email. Auth CAPTCHA/MFA challenges and password reset/recovery need separate integration and are not claimed as supported by this flow.

Native-only routes: `POST /api/account/email-login`, `POST /api/account/email-signup`, `PUT /api/account/password`. Signup/login reject other emails before contacting Supabase. Password setup requires the authenticated owner and matching `expectedAccountId`. Verified owner sessions use the same encrypted Android token store and auth-generation guards as Google; late responses cannot undo logout or cancellation. The routes rely on owner-only access and Supabase rate limits. No service-role key is used.

Automated tests use local TLS/mocked Auth responses and native UI renders. They do not verify live provider settings, SMTP delivery, link confirmation, CAPTCHA/MFA policy or physical-device behavior. Signup never automatically uploads chats or enables sync consent. Passwords are cleared rather than restored through Android saved state, and remain absent from chat backups and local session serialization.

## Account contact phone number

Account → Phone number uses `PUT /api/account/phone` on the base account backend, with the signed-in access token, `expectedAccountId`, and `phoneNumber`. The route requires a configured owner email and rejects changed accounts and extra fields. Use an international number (`+` followed by 7–15 digits); common spaces, brackets and dots are normalized. Saving an empty value removes it.

The backend updates only `data.dua_phone_number` through Supabase Auth's authenticated `PUT /auth/v1/user`, leaving email/password, Google identities and verified Auth phone untouched. This is optional contact information, not SMS verification or phone login. No new table, migration, admin key or SMS provider is required. Deploy the updated base backend before testing save/edit on a device; the Cloud Run chat engine is unchanged. Auth/session responses return `user.phoneNumber`; the Android encrypted session caches confirmed updates and clears them on logout.
