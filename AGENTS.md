# AGENTS.md

Rules for any agent or human in `dua-backend`. Read before touching a file. A rulebook, not a history.

**Citations.** Name the file plus a function, constant or heading, never a line number. Numbers rot in
one or two commits: `API_CONTRACT.md` gained a section at the top and everything below shifted 15 to 25
lines, so a stale number opened the wrong paragraph. A name survives that. Label each code claim
`FACT` (verified in the file), `ASSUMPTION` (your guess) or `Not found in code`. Never present an
assumption as a fact.

**Goal.** Dua Gen AI is a private app for the owner only (the friend circle was removed on 2026-12-15). It is not on
the Play Store, has no billing and no public sign-up. Build for that size: no payments,
multi-region or 1000-user scale work unless the owner asks for it. No workspaces either: they were
added on 2026-12-06 and removed on 2026-12-07 by owner decision (`docs/MASTER_PLAN.md`, section 6).

## 1. Shape

`apps/api/` is a bare `node:http` ESM server, Cloud Run `dua-api`, entry `src/server/server.mjs`.
`apps/ai-engine/` is Flask plus Google ADK, Cloud Run `dua-ai-engine`, served by `wsgi.py`.
`apps/dua-helper/` is one Node file (built-ins only, no packages) that the owner runs on his own computer to
link it to Dua (Computers, `handleComputers` in `apps/api/src/core/computers.mjs`; Phase 2 lets Dua AI read inside the
shared folders through `apps/ai-engine/dua_engine/agent/computer_files.py`, read only); it is never deployed. Its tests live in
`apps/api/test/dua-helper.test.mjs`.
`supabase/` holds numbered SQL in `supabase/migrations/`. `packages/contracts/` holds one file. Two
clients live elsewhere: Android (`KRFbrothers/Dua-Android-UI`) and the web UI (`KRFbrothers/Dua-Web-UI`),
which reaches the API only through an origin listed in `WEB_ORIGINS` (`allowedWebOrigins` in
`apps/api/src/core/cors.mjs`). Neither process serves a website. There is no build
step and no formatter. Lint and type checks (Ruff, Pyright, ESLint) run only in CI, in the `guardrails`
job of `checks.yml`: never claim one passed without reading that job's result. `archive/` and `apps/android/`
are named in older files but do not exist.

## 2. Commands

**CI-only tests.** The full suite runs only on GitHub Actions (rule 4.17). The test commands below are
listed for reference, not to run on the owner's machine.

In `apps/api`: `npm ci --ignore-scripts --no-audit --no-fund`, `npm test`, `npm run test:ci`,
`npm start`. From the root: `python -m pytest -q apps/ai-engine/tests`, `docker build --tag dua-api:local apps/api`,
and `docker build --tag dua-ai-engine:local apps/ai-engine`. `npm run verify:rls` needs live
Supabase and never runs in CI. Node floor `24` (`.nvmrc`, `engines` in `apps/api/package.json`); deps
are `unpdf` and `cfb` only. Python runtime is pinned to `3.12` in CI (`actions/setup-python` with `pip`
caching in `google-cloud` and `guardrails` of `.github/workflows/checks.yml`), matching
`apps/ai-engine/Dockerfile` and `apps/ai-engine/pyproject.toml`. CI is `.github/workflows/checks.yml`, workflow `Project checks`, four jobs: `google-cloud`,
`backend`, `guardrails` (`node scripts/check-duplicate-files.mjs`, Gitleaks secret scan, Ruff fatal check, ratchet Ruff/Pyright on changed
files only, `node --check` across `apps/api/src`, `apps/api/test`, `apps/api/scripts`, `apps/dua-helper`, and `scripts`,
pinned `eslint@9.39.5` on changed `.mjs` files across those directories on PRs and pushes to `main`, locked
`pip-audit --no-deps --disable-pip -r apps/ai-engine/requirements-adapters-lock.txt` and `npm audit --omit=dev --audit-level=high`
in `apps/api` — blocking on `push` to `main`, `workflow_dispatch`, and PRs modifying `apps/ai-engine/requirements*.txt`
or `apps/api/package*.json`, report-only to `$GITHUB_STEP_SUMMARY` on other PRs; config in `apps/ai-engine/pyproject.toml`, known fake
fixtures in `.gitleaksignore`), and `docker` (path-filtered Buildx container builds with GHA cache and
`push: false` for `apps/api` and `apps/ai-engine`; builds both on `main` pushes and manual dispatch).
`deploy.yml` (`Deploy`) is manual only (rule 4.13), and CodeQL runs from `.github/workflows/codeql.yml` (advanced setup, codeql-action v4; GitHub's default setup must be off). `FACT:` `google-adk[mcp]` is `~=2.16.0` in `requirements.txt` and `2.16.0` (with `mcp` `2.3.0`) in
`requirements-lock.txt`, and CI installs the lock.

## 3. Secrets

`.gitignore` blocks `.env` and `.env.*`; `.env.example` is tracked on purpose and stays tracked. Before
every push run `git status --short` and `git diff --cached` and read every line. A committed secret is
reported and rotated, never scrubbed locally. The service-role key never leaves the server.

## 4. Rules

**4.1 Read-only by default.** Change nothing until the task asks, then the smallest safe change.
**4.2 Ambiguous task: ask, do not guess.** One short question, 2 to 4 concrete options with one marked
`(Recommended)`, and one line on what the wrong pick costs. Ask only when the answer changes the work.
Never build the wrong thing and report it as done.
**4.3 One phase, then stop.** Report it, stop for review, state what you did not do. If a command
fails, retry with a fix at most 3 times, then stop with the exact command, error and what changed.
**4.4 Delete only with a reason and the owner's yes.** Git history is the archive; there is no
`archive/` folder. Before removing a file, route, table or prompt, check imports, routes, tests, deploy
config and docs, and say in the PR what was removed and why. Search for an existing equivalent first:
no duplicate route, table, prompt or skill list.
**4.5 Preserve public APIs and naming.** Tasks are `/api/tasks*` on `dua-api`, `/api/tasks/plan` and
`/api/tasks/step` on the engine, table `dua_tasks`; renaming them is breaking for Android. `Dua Gen AI`
is the platform, `Dua` chat and control plane, `Dua Work` execution and coding (the app's Dua | Work
toggle). The old task names and agent ids were removed in a clean break (owner decision, 2026-12-06,
migration `202612130001_dua_ai_and_tasks_clean.sql`); never add an alias for them back.
**4.6 One official pinned agent: `Dua AI` (`dua-ai`).** `OFFICIAL_AGENT_ID` and `OFFICIAL_AGENTS` in
`apps/api/src/core/agents-skills.mjs` are the only source; `loadAvailableAgents` in
`apps/api/src/core/conversations.mjs`, `mail-inbound.mjs` and `telegram-channel.mjs` import them. Never
add a second pinned agent without an owner decision in `docs/MASTER_PLAN.md`, and never hardcode the id
again. Any other agent id that is not the caller's own agent is `400 Unknown agent_id.` Only
`DUA_AI_OWNER_USER_ID` edits Dua AI (`isDuaAiOwner`); unset means nobody, never everybody.
**4.7 No starter skill catalogue.** No fixed set of 5 skills as a product rule; the owner enables
skills per agent, with no fixed catalogue size. `FACT:` the code lags.
`apps/ai-engine/dua_engine/agent/dua_agent_prompts.json` still ships `frontend-developer`,
`backend-architect`, `api-tester`, `devops-automator`, `code-reviewer`. It is the single source of
truth; `deploy-cloudrun.sh` materializes it into the container at build time, so no committed copy
exists under `apps/api/src/core/`. Do not copy that list into new code.
**4.8 Owner lock fails closed.** Production refuses to start without a valid `DUA_ALLOWED_EMAIL` and
returns 503. Never make that check optional to pass a test. **Only the owner signs in:** friend sign-in
(`DUA_FRIEND_EMAILS`), invite codes, people in group chats, DMs and Space shares were removed by owner
decision on 2026-12-15 (migration `202701010001_dua_remove_friends.sql`). `resolveOwner` admits the owner
only; never add a friend, invite or member path back without an owner decision. **Dua AI is 100%
owner-only:** `guardChatAccess` (`access-policy.mjs`) and the engine's `owner_access_error` (`app.py`) admit
only the owner (`isAiOwner` in `account.mjs`, `verify_owner` in `owner_auth.py`: `DUA_ALLOWED_EMAIL` and, when
set, `DUA_AI_OWNER_USER_ID`). Every other account gets `403` on every AI route (chat, tools, MCP);
never add a friend, member or gateway path back. `ai_access` in `GET /api/account/session` mirrors that gate.
**4.9 Status values stay in sync:** the mapping, the migration comment, this rule and the
`## Task Requirements` list all change in one PR.
**4.10 Never weaken a test to make it pass,** and never claim a check passed whose result you did not read. Fix
the code or report the failure. No deleted assertion, loosened matcher, skipped case or edited fixture
to turn a number green. Lint runs only in the CI `guardrails` job, so never write "lint passed" without reading it.
**4.11 Never edit an applied migration, and every schema change ships a rollback file.** Migrations in
`supabase/migrations/` are immutable once merged: fix forward with a new numbered file. The named
rollback lives in `supabase/rollbacks/` so `supabase db push` never applies it. No rollback, not done.
Which migrations have a rollback is tracked in `supabase/rollbacks/ROLLBACK_STATUS.md` only; do not
copy counts or file lists here, they rot.
**4.12 Database work is tested locally, applied by the owner.** There is one Supabase project and no
staging copy. Run every migration and its rollback on a throwaway local Postgres first (the rollback
twice), never point a local run, test or script at the real project, and leave applying it to the owner:
one file at a time, pasted into the Supabase SQL Editor. Do not use `supabase db push`: earlier files were
applied in the SQL Editor, so the CLI history table may not list them (`SUPABASE.md`).
**4.13 Never push to `main`.** Push a branch, open a PR, wait for `Project checks` green. Merge,
applying a migration and Cloud Run deploy each need an explicit owner yes, every time. Merging does not
deploy. Order: the migration first, then the Node deploy; code that reads a new table or column fails
until the migration is in. The GitHub `Deploy` workflow (`deploy.yml`, manual, `main` only) is a deploy: dispatch
it only after the owner's yes in chat for that exact service and action (CONTRIBUTING.md, section 7).
**4.14 Every PR carries a short Hinglish summary:** 3 to 6 lines on what changed, why, what you ran,
what you could not run and the risk, so the owner can decide without the diff.
**4.15 Every claim carries a file path** plus a function or heading. No bare assertion, no invented
behaviour, no invented test result.
**4.16 Privacy across accounts.** Any change that lets one account reach another's rows (for example a
future sharing feature) ships a test where a non-member gets nothing: a fake-RLS case under `apps/api/test`,
and for a migration a local Postgres run with an owner, a member and a stranger.
**4.17 The test suite runs only on GitHub Actions.** DO NOT run the full test suite (`npm test`, `npm run test:ci`, or `python -m pytest` over `apps/ai-engine/tests`)
locally on the owner's machine (low-RAM laptop hangs).
Verification workflow: push the branch, open a PR (or Draft PR)
targeting `main`, and let `.github/workflows/checks.yml` (`Project checks`) run it on GitHub Actions. Check
results via `gh pr checks` / `gh run view --log-failed`. Never claim tests passed until `Project checks` is green.
The throwaway local Postgres migration run in 4.12 and 4.16 is not the test suite and still applies.
**4.18 Code shape: extend, do not add a parallel path.** A new route is one handler in an existing or new
`apps/api/src/core/<feature>.mjs` (kebab-case, ESM `.mjs`), wired by one `path` line in `handleService`
in `apps/api/src/server/service-handler.mjs`. Errors are JSON `{ "error": "..." }` with
`Cache-Control: no-store`, as `API_CONTRACT.md` says at its top. Reuse what exists before writing a
helper: `readJsonLimited` (`limited-json.mjs`) for bodies, `RequestRateLimiter`
(`request-rate-limit.mjs`) for limits, `withRequestLog` / `withRequestId` (`request-logging.mjs`) for
logs, `resolveOwner` and `guardChatAccess` for access. Engine code goes under
`apps/ai-engine/dua_engine/`. Search first; a second helper with the same job is a duplicate (4.4).
**4.19 Dependencies, env vars and model IDs.** No new npm or pip package without the owner's yes in the PR;
`apps/api` runtime deps stay `unpdf` and `cfb` until then. A new env var goes into the matching
`.env.example` (root, `apps/api/` or `apps/ai-engine/`) in the same PR, with a placeholder, never a real
value. Model IDs come from env (for example `GEMINI_MODEL`); never add a new hardcoded model string.
**4.20 Logs and kill switches.** Never log a token, key, cookie, email, message text, prompt or file
content: log ids, routes, status and timing only. A new AI or paid feature names the kill switch that
stops it. A new switch is added to `packages/contracts/KILL_SWITCHES.md` and to every service listed in
its `implementedBy`, in the same PR.

## Initial Control-Plane Actions

The first stable actions are:

- `direct_reply`
- `create_task`
- `get_task_status`
- `stop_task`

`FACT:` each maps to an existing route, asserted in `apps/api/test/agents-md.test.mjs`:
`direct_reply` is `POST /api/chat`; `create_task` is `POST /api/tasks`; `get_task_status` is
`GET /api/tasks/:id`; `stop_task` is `POST /api/tasks/:id/cancel`. `handleTasks` in
`apps/api/src/core/tasks.mjs` accepts only `start`, `continue`, `cancel`, `retry` and `events` as
the fourth segment, locks one running task per owner, caps at `MAX_STEPS` 12 and `MAX_MINUTES` 10, and
runs research then checker then writer.

## Task Requirements

Every task has a unique ID, a status, created and updated times, request metadata, a result or artifact
reference, error detail on failure, stop detail, and timeout handling.

Recommended statuses:

- `queued`
- `running`
- `completed`
- `failed`
- `stopped`
- `timed_out`

`FACT:` all six exist. The stored row also carries `idempotency_key`, `parent_task_id`, `root_task_id`,
`attempt` and `end_reason` (task record builder in `tasks.mjs`).

## 5. This file is tested by CI

`FACT:` `apps/api/test/agents-md.test.mjs` reads this file and asserts it keeps the
[`docs/MASTER_PLAN.md`](docs/MASTER_PLAN.md) link, both headings above, the four action bullets and the
six status bullets. `npm run test:ci` runs it, so dropping any of those strings fails the PR.

## 6. Cross-repo and done

`API_CONTRACT.md` is the source of truth for every shape the Android and web clients depend on: update it
in the same PR. Do not change `X-Dua-Native`, the `Origin` check, `WEB_ORIGINS` or the `dua_refresh`
cookie without a coordinated change in `Dua-Android-UI` and `Dua-Web-UI`. A change to `POST /api/chat` on either process, or to status values, is
cross-repo. Done means behaviour implemented, no duplicate added, no unrelated file touched, imports
resolve, `Project checks` green on the PR head commit, contract updated, diff read for secrets, every limitation named with the
check you could not run.

## 7. Open items

A 5 skill starter set is still in the code against 4.7. Rollback scripts live in
`supabase/rollbacks/` and are tracked by `supabase/rollbacks/ROLLBACK_STATUS.md`. `FACT:` the fallback
model string `gemini-3.8-flash` has one home per service (`geminiModel` / `DEFAULT_GEMINI_MODEL` in
`apps/api/src/core/gemini.mjs`, `DEFAULT_FAST_MODEL` in `apps/ai-engine/dua_engine/agent/agent_models.py`).
No formatter exists; lint and type checks run only in CI (`guardrails` job).