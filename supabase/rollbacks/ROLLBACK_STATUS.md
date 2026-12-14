# Migration rollback status

Inventory of every forward file in `supabase/migrations/` and whether it can be rolled back.
The rollback scripts themselves live in `supabase/rollbacks/`, not beside the forward files.
`supabase db push` applies every `.sql` file in `supabase/migrations/`, so a rollback in that
directory would run as a forward migration or collide on the shared timestamp.

`AGENTS.md` 4.11 and `CONTRIBUTING.md` section 5 both require a rollback file in
`supabase/rollbacks/` for every migration. `AGENTS.md` 4.11 also records the current fact:
49 migrations exist, twenty-four have a rollback file (`202611280001_dua_function_history.rollback.sql`,
`202611280002_dua_quota_rpc_dispatch.rollback.sql`,
`202611280003_dua_task_links_event_backfill.rollback.sql`,
`202611280004_dua_task_lineage_event_backfill.rollback.sql`,
`202611280005_dua_memories_scope_history.rollback.sql`,
`202612010001_dua_friend_invites.rollback.sql`,
`202612020001_dua_conversation_members.rollback.sql`,
`202612030001_dua_direct_messages.rollback.sql`,
`202612050001_dua_skill_catalog.rollback.sql`,
`202612060001_dua_agent_catalog.rollback.sql`,
`202612070001_dua_artifacts_v2.rollback.sql`,
`202612080001_dua_memory_pages.rollback.sql`,
`202612090001_dua_team_templates.rollback.sql`,
`202612100001_dua_artifact_shares.rollback.sql`,
`202612110001_dua_artifact_files.rollback.sql`,
`202612120001_dua_memory_versions.rollback.sql`,
`202612130001_dua_ai_and_tasks_clean.rollback.sql`,
`202612140001_dua_conversation_agents_owner_fk.rollback.sql`,
`202612150001_dua_workspaces.rollback.sql`,
`202612150002_dua_workspaces_backfill.rollback.sql`,
`202612150003_dua_workspace_id_columns.rollback.sql`,
`202612160001_dua_workspaces_remove.rollback.sql`,
`202612170001_dua_agents_kind.rollback.sql` and
`202612180001_dua_conversation_agents_pk_owner.rollback.sql` and
`202612190001_dua_agents_avatar.rollback.sql`).
This file is the record of that gap, one row per migration, so the next schema change can be
judged against a known baseline instead of a guess.

## Summary

| Metric | Count |
| --- | --- |
| Total migrations | 57 |
| Rollback possible (YES) | 51 |
| Rollback not possible (NO) | 6 |
| Unknown | 0 |
| Rollback file present | 32 |

Read the counts as: 51 files can be undone (YES) and 6 cannot (NO). YES does not mean a rollback file
exists: 32 files have one in `supabase/rollbacks/`, and the other 19 YES files are undone by the steps
written in their row below. A NO file cannot be undone without losing data or without re-applying an
earlier migration's function bodies. None is unknown, because every file was read in full.

## How this was produced

Every file in `supabase/migrations/` was read end to end (1859 lines total). Each row states
what the file does, whether a down script exists in principle, how it would run, and the risk.
No migration file was edited, renamed or deleted to produce this document.

## Naming convention

Forward migrations stay in `supabase/migrations/` and are the only `.sql` files there.
Rollback scripts live in `supabase/rollbacks/` with the same timestamp and a `.rollback.sql`
suffix. The seven files that exist today are listed above. There is no `down/` directory and
no `supabase migration` down step in any workflow. Apply a rollback by hand against staging.
Do not use `supabase db push` to run one.

```
supabase/migrations/202611270001_dua_task_lifecycle_workers.sql
supabase/rollbacks/202611270001_dua_task_lifecycle_workers.rollback.sql
```

The `202611270001` pair is the naming example. That rollback file is not in the repo. The
generator `apps/api/scripts/generate-function-rollback.mjs` writes new function rollbacks
into `supabase/rollbacks/`.

## Inventory

| # | File | What it does | Rollback | How | Risk |
| --- | --- | --- | --- | --- | --- |
| 1 | `202610040001_dua_cloud.sql` | Creates `dua_cloud_snapshots` and the `dua_write_cloud_snapshot` RPC | YES | `drop function public.dua_write_cloud_snapshot(bigint,jsonb); drop table public.dua_cloud_snapshots;` | Data loss: every saved cloud snapshot is deleted. The Android app reads this table, so rollback breaks cloud sync until the app is rolled back too. |
| 2 | `202610040002_dua_usage.sql` | Creates `dua_daily_usage` and the `dua_consume_daily_request` RPC | YES | `drop function public.dua_consume_daily_request(uuid,integer); drop table public.dua_daily_usage;` | Data loss: daily request counters reset. The API calls this RPC, so a rollback without a code rollback returns 503 on quota checks. |
| 3 | `202610060001_dua_read_daily_usage.sql` | Adds the read-only `dua_read_daily_usage` RPC | YES | `drop function public.dua_read_daily_usage(uuid);` | No data. The usage screen loses its read path. Depends on table 2, so roll back this file before file 2. |
| 4 | `202610080001_dua_files_storage.sql` | Creates the private `dua-files` bucket and three owner-folder policies on `storage.objects` | YES | Drop the three `dua_files_*` policies, then `delete from storage.buckets where id = 'dua-files';` | High. The bucket delete fails while objects exist, and emptying it deletes every uploaded file. Policies must go first or the bucket row is orphaned. |
| 5 | `202610090001_dua_imagine.sql` | Appends `video/mp4` to the bucket mime list, creates `dua_imagine_usage` and two RPCs | YES | `drop function public.dua_read_imagine_usage(); drop function public.dua_consume_imagine(uuid,text,integer,integer); drop table public.dua_imagine_usage;` then remove `video/mp4` from the bucket list | Data loss: Imagine usage counters reset, so a user can exceed the daily cap once. The function signature is the one from file 15, not the original, so roll back file 15 first. |
| 6 | `202610100001_dua_voice.sql` | Creates `dua_voice_usage`, `dua_voice_sessions` and four RPCs | YES | Drop the four functions, then both tables | Data loss: voice minutes and open sessions are lost. An open session at rollback time is never charged. Signature again comes from file 15. |
| 7 | `202610160001_dua_agent_notes.sql` | Creates `agent_notes`, its prune trigger and function | YES | `drop trigger if exists agent_notes_prune on public.agent_notes; drop function public.agent_notes_prune(); drop table public.agent_notes;` | Data loss: the agent's self-learning notes are deleted. The engine reads this table, so it degrades to no notes rather than failing. |
| 8 | `202611020001_dua_workflow_runs.sql` | Creates `dua_workflow_runs` and three owner policies | YES | `drop table public.dua_workflow_runs;` | Data loss: workflow run history is deleted. The run transcript lives in chat, so only the history list is lost. |
| 9 | `20261102180726_workflow_execution.sql` | Creates `dua_workflow_executions` and five workflow RPCs | YES | Drop the five functions, then the table | Data loss: queued and running workflow runs are lost. Files 10, 11 and 23 build on these functions, so roll them back first. |
| 10 | `20261102183410_workflow_identity_recovery.sql` | Creates `dua_workflow_credentials`, adds `dua_workflow_identity` and `dua_workflow_recover`, and replaces `dua_workflow_claim` and `dua_workflow_checkpoint` | NO | Would need the two replaced function bodies re-applied from file 9, plus a drop of the new table and functions | The file overwrites two functions from file 9. A plain drop leaves the workflow with no claim or checkpoint function at all. The credentials table holds encrypted refresh tokens, so dropping it forces every owner to reauthorize. |
| 11 | `20261102183411_workflow_automation.sql` | Creates `dua_workflow_automation`, `dua_workflow_deliveries` and four RPCs | YES | Drop the four functions, then `dua_workflow_deliveries`, then `dua_workflow_automation` | Data loss: every interval and webhook trigger is deleted. `dua_workflow_deliveries` has a foreign key to `dua_workflow_executions`, so it must be dropped before file 9. |
| 12 | `202611090001_dua_orhan_tasks.sql` | Creates `dua_orhan_tasks`, its prune trigger and function | YES | Drop the trigger and function, then the table | Data loss: every Orhan task is deleted. The phone reads this table, so the task list goes empty. |
| 13 | `202611140001_revoke_quota_authenticated.sql` | Revokes `authenticated` execute on two quota RPCs and grants `service_role` only | YES | Re-grant execute to `authenticated` on both functions | No data. Reverting reopens the F-01 bypass where any signed-in user could pass a huge daily limit. Only revert together with the code that depends on the revoke. |
| 14 | `202611140002_dua_artifacts_memories.sql` | Creates `dua_artifacts`, `dua_memories` and two prune triggers | YES | Drop both triggers and functions, then both tables | Data loss: the artifact and memory lists are deleted. File 18 alters `dua_memories`, so roll that back first. |
| 15 | `202611160001_owner_scoped_quota_rpcs.sql` | Drops the `auth.uid()` versions of two quota RPCs and recreates them with an explicit `owner` argument | NO | Would need the original bodies re-applied from files 5 and 6, and the backend reverted to the old call shape | The file drops the old signatures on purpose so PostgREST has one function per name. A rollback that only drops the new ones leaves Imagine and live voice with no RPC, and the API already calls the new signature. |
| 16 | `202611190001_dua_conversations_messages.sql` | Creates `dua_conversations`, `dua_messages` and the preview trigger | YES | Drop the trigger and function, then `dua_messages`, then `dua_conversations` | Data loss: every chat and message is deleted. This is the largest data loss in the set. Files 18, 19, 20, 21 and 24 depend on these tables. |
| 17 | `202611190002_dua_agents_skills.sql` | Creates `dua_agents` and `dua_agent_skills` | YES | `drop table public.dua_agent_skills; drop table public.dua_agents;` | Data loss: custom agents and user skills are deleted. The two official pinned agents are recreated by the app, so only user data is lost. |
| 18 | `202611190003_dua_memories_scope.sql` | Adds `scope` and `source_conversation_id` columns to `dua_memories` | NO | Would need `drop column` on both | Dropping the columns destroys every scope assignment and every memory to conversation link. There is no way to rebuild which memory belonged to which thread. |
| 19 | `202611190004_dua_conversation_agents.sql` | Creates the `dua_conversation_agents` junction table | YES | `drop table public.dua_conversation_agents;` | Data loss: group chat membership is lost, so multi-agent conversations fall back to a single agent. |
| 20 | `202611190005_dua_studios_triggers.sql` | Creates `dua_artifact_versions`, `dua_agent_instructions` and `dua_agent_triggers` | YES | Drop the three tables in that order | Data loss: artifact version history, agent instructions and proactive triggers are deleted. `dua_artifact_versions` has a foreign key to `dua_artifacts`, so file 14 must stay. |
| 21 | `202611190006_dua_realtime_push.sql` | Adds five tables to the `supabase_realtime` publication, creates `dua_device_tokens` and `dua_notifications` | YES | `alter publication supabase_realtime drop table` for each of the five, then drop both new tables | Data loss: device tokens and notification history are deleted, so push stops until devices re-register. The publication block is wrapped in `exception when duplicate_object`, so a partial rollback is safe to retry. |
| 22 | `202611250001_dua_orhan_tasks_lifecycle.sql` | Adds `end_reason`, `finished_at_ms`, `stopped_at_ms` and three check constraints to `dua_orhan_tasks` | NO | Would need `drop column` on all three | Dropping the columns destroys why each task ended and when. The API maps these to the user-visible stopped and timed out states, so history becomes unreadable. |
| 23 | `202611260001_workflow_rpcs_authenticated.sql` | Replaces ten workflow RPCs with `security definer` versions that require `auth.uid() = p_owner`, and moves execute grants to `authenticated` | NO | Would need the previous bodies re-applied from files 9, 10 and 11, plus the old grants | The file rewrites ten functions across three earlier migrations. A drop leaves the workflow with no RPCs, and the API already calls the owner-scoped shape. Reverting also reopens the service-role-only access the file closed. |
| 24 | `202611260002_dua_messages_preview_guard.sql` | Replaces the preview trigger function and narrows the `dua_messages` insert grant to named columns | YES | Re-apply the trigger function body from file 16, then `revoke insert` and `grant insert on public.dua_messages to authenticated` | No data loss. Reverting lets a client set `created_at` and `id` again, which is the bug the file fixes, so only revert with the matching code. |
| 25 | `202611270001_dua_task_lifecycle_workers.sql` | Adds five columns and four constraints to `dua_orhan_tasks`, creates `dua_task_events` and `dua_workers`, adds six functions and an append-only trigger | NO | Would need `drop column` on five columns plus dropping two tables and six functions | Dropping the columns destroys parent and root task links, the attempt counter and the idempotency key, so retry and continue history is lost. `dua_task_events` is the audit trail and cannot be rebuilt. |
| 26 | `202611280001_dua_function_history.sql` | Creates `dua_function_history`, the `dua_capture_function` helper and two indexes, and captures the current body of eleven workflow functions | YES | `supabase/rollbacks/202611280001_dua_function_history.rollback.sql`: drop the helper, the two indexes, then the table | Data loss: every captured function definition is deleted, so a function replaced after this migration loses its restore point. Export the table first if a body is still needed. The table is inert until a migration calls the helper, so the rollback cannot break a running workflow. |
| 27 | `202611280002_dua_quota_rpc_dispatch.sql` | Moves the `dua_consume_imagine` and `dua_start_voice_session` bodies to `_v2` names and leaves the public names as thin dispatchers, so a future signature change is a swap instead of a `drop function` | YES | `supabase/rollbacks/202611280002_dua_quota_rpc_dispatch.rollback.sql`, generated from `dua_function_history`: restore both public bodies, then `drop function` the two `_v2` names | Data loss: none. Quota counters and voice sessions are untouched, and the dispatcher passes every argument through unchanged. The rollback drops the `_v2` functions, so a caller that started using `_v2` directly would break; the API calls the public names only. |
| 28 | `202611280003_dua_task_links_event_backfill.sql` | Copies `end_reason`, `finished_at_ms` and `stopped_at_ms` from `dua_orhan_tasks` into one `dua_task_events` row per finished task, so the three columns from file 24 become a cache instead of the only copy | YES | `supabase/rollbacks/202611280003_dua_task_links_event_backfill.rollback.sql`, hand written because no function body changes: drop the append-only trigger, delete the rows marked `backfill_migration = 202611280003`, recreate the trigger | Data loss: none. The three values stay in `dua_orhan_tasks`, which this file only reads. The rollback has to drop the append-only trigger for the length of one transaction, so a concurrent writer could in principle delete an event row in that window; the delete itself only matches rows carrying the backfill marker. |
| 29 | `202611280004_dua_task_lineage_event_backfill.sql` | Backfills the five Orhan task lineage values (`parent_task_id`, `root_task_id`, `continue_thread_id`, `attempt`, `idempotency_key`) into `dua_task_events.detail` for every task that already carries at least one of them, so the columns added by file 25 become a cache over the event stream | YES | `supabase/rollbacks/202611280004_dua_task_lineage_event_backfill.rollback.sql`, hand written: drop the append-only trigger, delete only the rows carrying the `202611280004_dua_task_lineage_event_backfill` marker, then recreate the trigger | Data loss: none. The five values still live in `dua_orhan_tasks`, which this file only read. The rollback deletes only its own backfilled rows, so events written by the API and the `202611280003` backfill are untouched. |
| 30 | `202611280005_dua_memories_scope_history.sql` | Creates `dua_memories_scope_history`, an append-only table that records the old and new `scope` and `source_conversation_id` of every `dua_memories` row, plus the `dua_memories_scope_record` trigger, the `dua_memories_scope_history_immutable` guard and a baseline row per existing memory. This is the forward fix for file 18, so the two columns become a cache over the history | YES | `supabase/rollbacks/202611280005_dua_memories_scope_history.rollback.sql`, hand written because no existing function body changes: drop the `dua_memories_scope_record` trigger, drop the append-only trigger, drop both functions, then drop the table | Data loss: the recorded history is deleted, which is the point of the rollback. `dua_memories` is never touched, so every current `scope` and `source_conversation_id` value stays. What is lost is the ability to recover a scope after file 18's columns are dropped. |
| 31 | `202612010001_dua_friend_invites.sql` | Creates `dua_invites` (hashed one-time friend invite codes) and `dua_members` (invited friends), both service_role only, plus the service_role-only `dua_redeem_invite` RPC | YES | `supabase/rollbacks/202612010001_dua_friend_invites.rollback.sql`, hand written because no existing function body changes: drop the RPC, then both tables | Data loss: every invite and invited-member row is deleted, so invited friends lose access until re-invited. Their own conversations, agents and memories are not touched. |
| 32 | `202612020001_dua_conversation_members.sql` | Shared groups: creates `dua_conversation_members` (writes service_role only), adds `dua_messages.sender_id`, the `dua_is_conversation_member` helper and four additive member policies (read the conversation, its messages and its member list, insert a `user` message as yourself). Owner policies are untouched | YES | `supabase/rollbacks/202612020001_dua_conversation_members.rollback.sql`, hand written: drop the four policies, the table, the helper and the `sender_id` column | Data loss: every group membership and every message's `sender_id` is deleted. Message text stays, owned by the group owner, so members lose access to groups they did not create. |
| 33 | `202612030001_dua_direct_messages.sql` | DMs: adds `dua_conversations.kind` (`chat` or `dm`) and the pair `dm_user_a`/`dm_user_b` with a check and a unique pair constraint, a restrictive insert policy so a token creates only `chat` rows, and the `dua_conversation_members_dm_guard` trigger so a DM's only member is the other person | YES | `supabase/rollbacks/202612030001_dua_direct_messages.rollback.sql`, hand written: drop the trigger, its function, the policy, both constraints and the three columns | Data loss: only the DM marker. Every DM stays as a two-person group with its messages, but the one-DM-per-pair rule is gone and its starter could add more people. |
| 34 | `202612050001_dua_skill_catalog.sql` | Skill catalog: creates the shared read-only `dua_skill_catalog` (slug key, generated `search_tsv` with a GIN index, a `(category, slug)` index) with RLS on and one `select to authenticated using (true)` policy; no write grant for `authenticated` or `anon` | YES | `supabase/rollbacks/202612050001_dua_skill_catalog.rollback.sql`, hand written: `drop table if exists public.dua_skill_catalog cascade` | Data loss: every catalog row is deleted. Skills users already installed are copies in their own `dua_agent_skills` rows and keep working; only browsing, preview and new installs stop. |
| 35 | `202612060001_dua_agent_catalog.sql` | Agent catalog: creates the shared read-only `dua_agent_catalog` (slug key that refuses reserved path words and the official id, generated `search_tsv` with a GIN index, a `(category, slug)` index) with RLS on and one `select to authenticated using (true)` policy; no write grant for `authenticated` or `anon` | YES | `supabase/rollbacks/202612060001_dua_agent_catalog.rollback.sql`, hand written: `drop table if exists public.dua_agent_catalog cascade` | Data loss: every catalog row is deleted. Agents users already installed are copies in their own `dua_agents` rows and keep working; only browsing, preview and new installs stop. |
| 36 | `202612070001_dua_artifacts_v2.sql` | Artifacts v2: adds `kind` (six fixed values, backfilled from `type`), `saved`, `source` (`manual` or `chat`), `conversation_id` (composite FK to the same owner's `dua_conversations`, `on delete set null (conversation_id)`) and `agent_id` to `dua_artifacts`, two partial indexes, and replaces `dua_artifacts_prune()` so the 200-row cap skips saved rows | YES | `supabase/rollbacks/202612070001_dua_artifacts_v2.rollback.sql`, hand written: drop the two indexes, four constraints and five columns, then re-apply the previous prune body from file 14 | Data loss: the Saved bookmark, kind and chat/agent link of every artifact. Titles, urls and every version in `dua_artifact_versions` stay. After rollback the old prune can remove formerly saved rows past 200. |
| 37 | `202612080001_dua_memory_pages.sql` | Memory pages: adds `body` (markdown, max 20000 characters), `tags` (`text[]`, max 10) and `topic` (max 40 characters, trimmed) to `dua_memories`, the `dua_memories_owner_topic` index, and replaces `dua_memories_prune()` so the 200-row cap only removes memories with an empty body | YES | `supabase/rollbacks/202612080001_dua_memory_pages.rollback.sql`, hand written: drop the index, three constraints and three columns, then re-apply the previous prune body from file 14 | Data loss: every page body, tag and topic. Titles, summaries, scopes and `dua_memories_scope_history` stay. After rollback the old prune can remove a memory that had a page, past 200. |
| 38 | `202612090001_dua_team_templates.sql` | Agent team templates: creates the shared read-only `dua_team_templates` (slug key that refuses the `templates` path word, name, description, the eleven catalog categories, up to 5 tags, 1 to 3 agent slugs checked for shape, a sort order, a `(category, sort_order, slug)` index) with RLS on and one `select to authenticated using (true)` policy; no write grant for `authenticated` or `anon` | YES | `supabase/rollbacks/202612090001_dua_team_templates.rollback.sql`, hand written: `drop table if exists public.dua_team_templates cascade` | Data loss: every template row is deleted. Teams already created are ordinary groups with installed agent copies and keep working; only browsing templates and creating from a template stop. |
| 39 | `202612100001_dua_artifact_shares.sql` | Artifact sharing and comments: creates `dua_artifact_shares` (owner, artifact, group; owner-only insert and delete, readable by the group) and `dua_artifact_comments` (body 1 to 2000 trimmed chars, author or artifact owner deletes), the security definer `dua_can_read_artifact` helper, and additive select policies on `dua_artifacts` and `dua_artifact_versions` so a group member reads a shared artifact while the sharer and the reader are both in the group. Writes on artifacts stay owner-only | YES | `supabase/rollbacks/202612100001_dua_artifact_shares.rollback.sql`, hand written: drops the two select policies, both tables and the helper | Data loss: every share and comment is deleted. Artifacts themselves are untouched and become owner-only again. |
| 40 | `202612110001_dua_artifact_files.sql` | Artifact files and previews: adds nullable `file_path` (an object in the owner's own `dua-files` folder, checked), `mime_type` (set with `file_path` or both null) and `preview` (max 300 chars) to `dua_artifacts`; no bucket or policy change | YES | `supabase/rollbacks/202612110001_dua_artifact_files.rollback.sql`, hand written: drops the three checks and columns | Data loss: artifact-to-file links and card previews. Files stay in the bucket; artifacts and versions stay. |
| 41 | `202612120001_dua_memory_versions.sql` | Memory page edit history: creates `dua_memory_versions` (a copy of title, summary, body, tags and topic as they were before each page edit, newest 30 per memory, no foreign key), owner-only select RLS with no write grant, an update guard, an `after update` recorder trigger and an `after delete` trigger on `dua_memories` that removes a deleted memory's versions | YES | `supabase/rollbacks/202612120001_dua_memory_versions.rollback.sql`, hand written: drops both triggers on `dua_memories`, the guard, the three functions and the table | Data loss: every earlier version of every page. Live memories in `dua_memories` are untouched. |
| 42 | `202612130001_dua_ai_and_tasks_clean.sql` | Clean break: moves agent ids `dua-work` and `dua-agent` to `dua-ai` in nine tables (not `dua_workflow*`) and sets the defaults, makes the agent catalog reserve `dua-ai`, renames `dua_orhan_tasks` to `dua_tasks` with its indexes, constraints and policies, replaces the prune function and trigger and the reaper RPC with `dua_tasks_prune` and `dua_tasks_reap`, and changes worker kind `orhan` to `tasks` | YES | `supabase/rollbacks/202612130001_dua_ai_and_tasks_clean.rollback.sql`: every old name, function body, grant and default back | Lossy in one way: `dua-work` and `dua-agent` both became `dua-ai`, so the rollback writes `dua-work` for all of them (the old API accepts it). Deploy the previous API and engine first |
| 43 | `202612140001_dua_conversation_agents_owner_fk.sql` | Deletes `dua_conversation_agents` rows whose `owner_id` is not the conversation's owner, adds the composite foreign key (conversation_id, owner_id) -> `dua_conversations` (id, owner_id), and makes the insert policy check the caller owns the conversation | YES | `supabase/rollbacks/202612140001_dua_conversation_agents_owner_fk.rollback.sql`: drops the foreign key and restores the 202611190004 insert policy | Lossy in one way: the deleted rows (never written by the API, never read by dispatch) are not restored. After the rollback the gap is open again |
| 44 | `202612150001_dua_workspaces.sql` | Workspaces phase 1: creates `dua_workspaces` (slug, name, kind, max_members, legacy_user_id, soft delete) and `dua_workspace_members` (role owner/admin/member, one owner per workspace), select-only RLS for members, no write grant for `authenticated`, and helpers `dua_workspace_role`, `dua_ai_owner`, `dua_is_dua_ai_owner` | YES | `supabase/rollbacks/202612150001_dua_workspaces.rollback.sql`: drops both tables and the three functions; refuses while any table still has `workspace_id` | Data loss: workspaces and memberships only. Roll back later workspace files first |
| 45 | `202612150002_dua_workspaces_backfill.sql` | Workspaces phase 2: adds `dua_ensure_owner_workspace(user)` (service_role only; creates the user's workspace with them as owner, null for unknown users) and calls it for every distinct `owner_id` in the 28 owner-scoped tables. `dua_members` is not mapped | YES | `supabase/rollbacks/202612150002_dua_workspaces_backfill.rollback.sql`: deletes workspaces with a `legacy_user_id` (and their members) and drops the function; refuses while any table still has `workspace_id` | Data loss: those workspaces and memberships only. No owner_id row is touched |
| 46 | `202612150003_dua_workspace_id_columns.sql` | Workspaces phase 3: adds nullable `workspace_id` (FK to `dua_workspaces`, `on delete restrict`, index) to the 28 owner-scoped tables, fills it from the owner's workspace with each table's own triggers off during the fill, and adds a `before insert or update of owner_id, workspace_id` trigger (`dua_set_workspace_id`) that always derives it from `owner_id` | YES | `supabase/rollbacks/202612150003_dua_workspace_id_columns.rollback.sql`: drops the 28 triggers and columns and the function | None that matters: the values are derived from `owner_id` and come back by re-applying the forward file. Roll back before any later phase reads `workspace_id` |
| 47 | `202612160001_dua_workspaces_remove.sql` | Owner decision 2026-12-07, no workspaces: drops the 28 `_set_workspace_id` triggers and `workspace_id` columns, the five workspace functions and both workspace tables. No `owner_id` column, policy or row changes | YES | `supabase/rollbacks/202612160001_dua_workspaces_remove.rollback.sql`: re-apply `202612150001`, `202612150002`, `202612150003` in order | Workspace ids and names come back as new values; nothing read them |
| 48 | `202612170001_dua_agents_kind.sql` | Team agents (owner decisions A3, A5, A6/A7): adds `dua_agents.kind` ('personal' default or 'team'), checks `dua_agents_kind_check` and `dua_agents_official_personal_check`, and the partial index `dua_agents_team_idx`. No RLS change | YES | `supabase/rollbacks/202612170001_dua_agents_kind.rollback.sql`: drops the index, both checks and the column | Lossy in one way: which agents were shared as team agents. They stay in the owner's own list as plain agents |
| 49 | `202612180001_dua_conversation_agents_pk_owner.sql` | Owner review 2026-12-07: `dua_conversation_agents` primary key becomes (conversation_id, agent_id, owner_id), so a row from someone else can never block the owner even if the 202612140001 foreign key is gone. No data, policy or grant change | YES | `supabase/rollbacks/202612180001_dua_conversation_agents_pk_owner.rollback.sql`: restores the (conversation_id, agent_id) key; refuses while two rows share that pair | None |
| 50 | `202612190001_dua_agents_avatar.sql` | Agent avatars: adds nullable `dua_agents.avatar` (character look string or small data-URL picture) and check `dua_agents_avatar_check` (30000 chars max). No RLS change | YES | `supabase/rollbacks/202612190001_dua_agents_avatar.rollback.sql`: drops the check and the column | Lossy: chosen avatars. Agents fall back to the generated one |
| 51 | `202612200001_dua_task_events_account_delete.sql` | Account deletion fix: replaces the body of `dua_task_events_immutable()` so a DELETE on `dua_task_events` is allowed only once the owner row is gone from `auth.users` (the FK cascade) and is still refused while the owner exists. UPDATE is always refused. Trigger, grants, policies and FK unchanged | YES | `supabase/rollbacks/202612200001_dua_task_events_account_delete.rollback.sql`: restores the original function body that refuses every UPDATE and DELETE | None: no data changes. After a rollback, account deletion fails again for accounts that have task events |
| 52 | `202612210001_dua_memories_scope_history_account_delete.sql` | Account deletion follow-up: replaces the body of `dua_memories_scope_history_immutable()` with the same rule as 202612200001 (DELETE allowed only once the owner is gone from `auth.users`, UPDATE always refused), deletes history rows whose owner is already gone, and adds `dua_memories_scope_history_owner_fk` (`owner_id` -> `auth.users(id)`, `on delete cascade`). Trigger, grants and policies unchanged | YES | `supabase/rollbacks/202612210001_dua_memories_scope_history_account_delete.rollback.sql`: drops the foreign key and restores the original guard that refuses every UPDATE and DELETE | Lossy in one way: the leftover rows of already deleted accounts are not restored. After a rollback, deleting an account leaves its memory scope history behind again |
| 53 | `202612220001_dua_feedback_events.sql` | Feedback signals: adds nullable `dua_messages.trace_id` (32 lowercase hex, `dua_messages_trace_id_check`) and the unique key `dua_messages_id_owner_key (id, owner_id)`, then creates the append-only `dua_feedback_events` table (`kind` thumbs_up / thumbs_down / thumbs_cleared / regenerate) whose composite foreign key `(message_id, owner_id)` keeps a row on the owner's own message. RLS on, select and insert policies for the owner only, no update or delete for `authenticated` | YES | `supabase/rollbacks/202612220001_dua_feedback_events.rollback.sql`: drops the table, the unique key, the check and the `trace_id` column | Lossy: every feedback event and every saved `trace_id` is deleted. Messages themselves are untouched. Roll back the API and engine first, or the feedback routes answer `503` and the engine retries each agent reply save without `trace_id` |
| 54 | `202612230001_dua_messages_pin_delete.sql` | Message pin and delete: adds `dua_messages.pinned` (default false) and `pinned_at`, the index `dua_messages_conversation_pinned`, and owner-only `update` (pinned columns) and `delete` grants and policies on `dua_messages` | YES | `supabase/rollbacks/202612230001_dua_messages_pin_delete.rollback.sql`: drops both policies and grants, the index and both columns | Lossy: every pin is lost. Messages themselves are kept |
| 55 | `202612240001_dua_space_phase1.sql` | Space Phase 1 on `dua_artifacts` / `dua_memories` (no new table, no workspaces): timestamptz `created_at` / `updated_at` backfilled from the `_ms` columns, `deleted_at` (soft delete), artifact `opened_at` and `tags`, memory `read_at` (existing rows backfilled as read) and `importance`, generated `tags_text`, keyset indexes `(owner_id, created_at desc, <id> desc)` with a `pg_indexes` shape guard, and `space_guard_created_at()` before-update triggers (created_at immutable, SQLSTATE 23514; updated_at upkeep) | YES | `supabase/rollbacks/202612240001_dua_space_phase1.rollback.sql`: hard-deletes soft-deleted rows, then drops the triggers, function, indexes, `tags_text` and its function, both checks and every added column | Lossy: soft-deleted rows are deleted for real (so none comes back), read state, importance, artifact tags and opened times are lost. Roll back the API first, or the Space routes and the list answer `502` |
| 56 | `202612250001_dua_space_graph.sql` | Space Week 3 Graph View: adds `connection_count` (0 or more) and an owner degree index to `dua_artifacts` and `dua_memories`, creates `space_edges` (owner-only RLS, text ids, kind and weight checks, unique edge key, traversal indexes), the degree trigger `trg_space_edges_degree`, after-delete cleanup and soft-delete recount triggers on both node tables, a backfill, and the read functions `space_graph` and `space_graph_view` (STABLE, security invoker, `statement_timeout` 3000ms) | YES | `supabase/rollbacks/202612250001_dua_space_graph.rollback.sql`: drops both read functions, the four node triggers, `space_edges`, the helper functions, both indexes, both checks and both `connection_count` columns; safe to run twice | Lossy: every link and count is deleted. Artifacts and memories themselves are untouched. Roll back the API first, or `GET /api/graph` answers `500` |
| 57 | `202612260001_dua_space_graph_timeout_live_prune.sql` | Space audit fixes: replaces `space_graph` with the same body plus `statement_timeout` 3000ms (the direct `/rpc/space_graph` path is bounded like `space_graph_view`) and a last `k.t` tie-breaker in the node order, and replaces `dua_artifacts_prune()` and `dua_memories_prune()` so the newest-200 caps count and remove live rows only (`deleted_at is null`; soft-deleted rows are left alone). Refuses to run before 202612240001 and 202612250001. No table, column or data change | YES | `supabase/rollbacks/202612260001_dua_space_graph_timeout_live_prune.rollback.sql`: restores the 202612250001 `space_graph` body (only if the function still exists) and the 202612070001 / 202612080001 prune bodies; safe to run twice | No data. Soft-deleted rows count toward the caps again. Run it before the file 56 and file 55 rollbacks |

## The six that cannot be rolled back

**Read this before the table.** NO means irreversible, not unfinished. These six files cannot be
undone by a script because each one either adds columns with `alter table ... add column` or
drops and replaces function bodies, and the old value is not recorded anywhere the file itself
writes. That property does not change with time.

All six now have a forward fix shipped, so the data they would lose is recorded somewhere else
before it can be lost. The last column of the table below names the fix and its PR.

A forward fix does not make the original file rollback-able. It makes the changes that come
after it reversible, by capturing the value before it is overwritten or dropped. The original
`add column` or `drop function` in these six files stays irreversible.

For the full per item status, the approach each fix takes and what is still open, see the
`Current status` section of `docs/FORWARD_FIX_PLAN_NO_ROLLBACK.md`.

| File | Why not | Forward fix |
| --- | --- | --- |
| `20261102183410_workflow_identity_recovery.sql` | Replaces two functions from an earlier file and holds encrypted refresh tokens | `202611280001_dua_function_history.sql`, PR #58 |
| `202611160001_owner_scoped_quota_rpcs.sql` | Drops the old function signatures on purpose, so a drop leaves no RPC | `202611280002_dua_quota_rpc_dispatch.sql`, PR #60 |
| `202611190003_dua_memories_scope.sql` | Column drop destroys scope and thread links that cannot be rebuilt | `202611280005_dua_memories_scope_history.sql`, PR #64 |
| `202611250001_dua_orhan_tasks_lifecycle.sql` | Column drop destroys why and when each task ended | `202611280003_dua_task_links_event_backfill.sql`, PR #61, API half PR #65 |
| `202611260001_workflow_rpcs_authenticated.sql` | Rewrites ten functions across three earlier files | `202611280001_dua_function_history.sql` plus generator, PR #58 and #59 |
| `202611270001_dua_task_lifecycle_workers.sql` | Column drop destroys task lineage and the append-only audit trail | `202611280004_dua_task_lineage_event_backfill.sql`, PR #62, API half PR #63 |

## Highest risk cases

1. `202611190001_dua_conversations_messages.sql` deletes every chat and message. It is the
   single largest data loss and five later files depend on it.
2. `202610080001_dua_files_storage.sql` deletes the storage bucket, which means every uploaded
   file. The bucket cannot be dropped while objects exist, so a careless rollback either fails
   or destroys user files.
3. `202611160001_owner_scoped_quota_rpcs.sql` and `202611260001_workflow_rpcs_authenticated.sql`
   both replace functions in place. A rollback that only drops the new version leaves the
   feature with no function at all, which is worse than the migration never having run.
4. `202611140001_revoke_quota_authenticated.sql` is trivially reversible, but reverting it
   reopens a known security bypass (F-01). It should never be reverted alone.

## Ordering rule

Rollback must run newest first. Several files depend on tables and functions from earlier
files, and a few replace functions in place. The safe order is the reverse of the file name
order, with these extra constraints:

- File 24 before file 16, because it replaces file 16's trigger function.
- File 15 before files 5 and 6, because it replaced their function signatures.
- File 23 before files 9, 10 and 11, because it replaced their function bodies.
- File 11 before file 9, because `dua_workflow_deliveries` references `dua_workflow_executions`.
- File 18 before file 14, because it alters `dua_memories`.
- File 36 before files 14 and 16, because it alters `dua_artifacts` and references `dua_conversations`.
- File 37 before file 14, because it alters `dua_memories` and replaces file 14's prune function.
- File 57 (`202612260001`) before files 56 and 55: its prune bodies read `deleted_at`, which the file 55
  rollback drops, so every insert into `dua_artifacts` / `dua_memories` would fail until file 57 is rolled back.
- File 56 (`202612250001`, Graph View) before file 55 (`202612240001`, Space Phase 1): the graph functions and
  triggers read `deleted_at`, which the file 55 rollback drops. Full Space order: 57, then 56, then 55, and
  roll the API back first (`GET /api/graph` and the Space routes need these objects).
- File 4 last among the storage files, and only after the bucket is empty.

## What this document does not do

- It does not add rollback files. The five that exist are in `supabase/rollbacks/`.
- It does not change any forward migration. Every file in `supabase/migrations/` stays untouched.
- It does not claim any rollback was run by this inventory. Applying one needs an explicit
  owner yes and a staging database. Do not use `supabase db push` to run a rollback.
