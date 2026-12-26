# Contributing to dua-backend

How a human works in this repository. The rules for an AI agent are in [`AGENTS.md`](AGENTS.md);
this file is the human workflow around them. Where the two overlap, `AGENTS.md` wins.

Read [`AGENTS.md`](AGENTS.md) first. It is short and it is enforced by a test.

---

## 1. Before you start

| You want to | Read |
|---|---|
| Understand the system | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) |
| Know what is planned and in what order | [`docs/MASTER_PLAN.md`](docs/MASTER_PLAN.md) |
| Change an HTTP shape | [`API_CONTRACT.md`](API_CONTRACT.md) |
| Change the database | [`SUPABASE.md`](SUPABASE.md) |
| Know what the last audit found | [`docs/audits/`](docs/audits/) |

If your change is not in `MASTER_PLAN.md` and it is not a bug fix, get an owner decision recorded
there before you write code. A decision in chat is not a decision.

---

## 2. Setup

```bash
cd apps/api
npm ci --ignore-scripts --no-audit --no-fund
```

Do not run the full test suite (`npm test`, `python -m pytest`) on the owner's machine: it runs only on
GitHub Actions when you open a pull request (`AGENTS.md` rule 4.17).

Node floor is 24 (`.nvmrc`, `engines` in `apps/api/package.json`). The only runtime dependencies are
`unpdf` and `cfb`.

There is no build step and no formatter. Lint and type checks (Ruff, Pyright, `node --check`, and
pinned ESLint) run only in CI, in the `guardrails` job of `.github/workflows/checks.yml`: never write
"lint passed" in a pull request without reading that job's result.

---

## 3. Branch and commit

- Branch off `main`. Never commit to `main`.
- One branch, one job. A doc fix and a behaviour change are two branches.
- Commit message: a short imperative subject, then a body that says why. One commit, one change.
- Before every push run `git status --short` and `git diff --cached` and read every line. A committed
  secret is reported and rotated, never scrubbed locally.

---

## 4. What CI runs

`.github/workflows/checks.yml` (`Project checks`) runs on every pull request, on push to `main`, and on manual dispatch:

| Job | Command |
|---|---|
| `google-cloud` | `pytest` on `apps/ai-engine/tests`, mocked and then with the real ADK SDK |
| `backend` | `npm run test:ci` in `apps/api` |
| `guardrails` | `node scripts/check-duplicate-files.mjs`, Gitleaks secret scan, Ruff, Pyright on changed files, report-only `pip-audit`, `node --check` across all JS directories (`apps/api/src`, `apps/api/test`, `apps/api/scripts`, `apps/dua-helper`, `scripts`), and pinned ESLint (`eslint@9.39.5`) on changed `.mjs` files across those directories on PRs and pushes to `main` |
| `docker` | Path-filtered Docker Buildx builds (`push: false`) for `apps/api` and `apps/ai-engine` on PRs; builds both on `main` and manual dispatch |

To verify container builds locally before pushing:

```bash
docker build --tag dua-api:local apps/api
docker build --tag dua-ai-engine:local apps/ai-engine
```

The duplicate-file check in `guardrails` fails when the same fact gets a second home: a file name that
appears twice, two byte-identical files, a second doc claiming a topic that already has a canonical
file, or two `.md` files that are mostly the same lines. Run it locally with
`node scripts/check-duplicate-files.mjs` (`--verbose` shows the allowlisted cases and why each one is
allowed).

Two checks are manual and never run in CI, because both need a live Supabase project:

```bash
cd apps/api
npm run verify:rls          # anonymous smoke check, never writes a row
npm run verify:rls:cross    # cross-tenant check, writes real rows, opt-in
```

`verify:rls:cross` needs `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`,
`DUA_RLS_TEST=1` and `DUA_RLS_TEST_PROJECT`. It refuses to run against a project whose host does not
match, and it refuses to run when `DUA_ALLOWED_EMAIL` is set. It deletes its two test users in a
`finally` block, which cascades to every row they wrote.

---

## 5. Database changes

- Migrations are immutable. Never edit a file in `supabase/migrations/` that is already merged.
- A change is a new numbered file in `supabase/migrations/`, plus a rollback file in `supabase/rollbacks/`.
  The rollback never sits in `supabase/migrations/`, which holds forward files only.
- Test the migration, and the rollback twice, on a throwaway local Postgres. There is no staging project.
- The owner applies it, one file at a time, in the Supabase SQL Editor, with an explicit yes every time.
  Do not use `supabase db push`: earlier files were applied in the SQL Editor (`SUPABASE.md`).
- A new table needs `enable row level security`, an owner-scoped policy for each verb it allows, and
  a line in `SUPABASE.md`.
- If you add a table, add it to `DEFAULT_TABLES` in `apps/api/scripts/verify-rls.mjs`. A test fails
  if that list drifts from the migrations.

---

## 6. Pull request

A pull request carries:

1. What changed and why, in 3 to 6 lines.
2. What you ran, and the result.
3. What you could not run, and why.
4. The risk, in one line.

Review looks for:

- The smallest change that does the job. No drive-by refactor.
- An existing file edited, not a second file with the same job.
- A doc updated in the same pull request as the code it describes.
- No weakened test, no deleted assertion, no `@Ignore`.
- No secret, no `.env`, no service-role key.
- `AGENTS.md` and `apps/api/test/agents-md.test.mjs` updated together if either changed.

---

## 7. Merging and deploying

Three actions need an explicit owner yes, every time, in the pull request thread:

1. Merge to `main`.
2. Applying a migration in the Supabase SQL Editor.
3. A Cloud Run deploy of `dua-api` or `dua-ai-engine`.

Deploys are manual: each one is started by a person, never by a merge or a push. Apply the migration before
the deploy that reads it. Two equal ways run the same scripts:

- Cloud Shell: `apps/ai-engine/deploy-adk.sh plan|deploy|promote|rollback|create` and `apps/api/deploy-cloudrun.sh`.
- GitHub: Actions > **Deploy** (`.github/workflows/deploy.yml`) > Run workflow, from `main` only, with
  `service` (`engine` or `api`) and `action`. Pressing Run workflow is the owner's yes for that one run; an
  agent may dispatch it only after the owner says yes in chat to that exact run. Sign-in is keyless (Workload
  Identity Federation, no key file in GitHub). One-time setup: `bash scripts/setup-github-deploy.sh` in Cloud
  Shell, then add the repository variables it prints. The workflow runs `deploy-cloudrun.sh` with
  `DUA_DEPLOY_SKIP_SETUP=1`, so the deployer needs no IAM-admin role; a newly added `dua-api` secret still needs
  one plain Cloud Shell run to grant runtime access. Engine `deploy` stages at 0% and writes the candidate and
  the pre-deploy traffic (the `rollback_traffic` value) to the run summary.

### Engine region

The database is in Mumbai, so the engine can also run there. In the Deploy workflow `engine_region` picks
`us-central1` (default) or `asia-south1`; in Cloud Shell it is `REGION`. The two are separate services with the
same name: a deploy, promote or rollback in one never touches the other. `dua-api` runs in `us-central1` only.

Chat goes from the app to `dua-api` and from there to the engine in `DEFAULT_ENGINE_URL`
(`apps/api/src/core/engine-client.mjs`), which is `asia-south1`. So an engine change is live only once it is
deployed with `engine_region` `asia-south1`; `us-central1` is still the default choice in the workflow. The app
itself calls `us-central1` for two things, answering an action approval and a status check, so deploy both regions
until those move.

`create` makes the first service in a new region (`create` in `deploy-adk.sh`). It copies the revision that
serves 100% in `us-central1`, stops if the service already exists, and leaves the new one closed: no
`roles/run.invoker` for the public. Opening it, and pointing the app at it, are separate owner decisions.

### Deploy gates

The deploy job of `deploy.yml` runs two gates before it changes Cloud Run:

1. **CI green (free, always on).** Step "Require Project checks green on this commit", `scripts/require-green-checks.mjs`: every `Project checks` job
   must have passed on the exact `main` commit, for `deploy` and `promote` of both services and for `create`. A red, missing or still
   running job stops the run; wait for the checks or re-run them, then run Deploy again. `plan` and `rollback` skip
   it, so an emergency rollback never waits on CI. The 24-case offline eval gate (`tests/test_evals_gate.py`) runs
   inside `Project checks`, so it now guards every deploy too.
2. **Live eval (paid, engine `deploy` only, off by default).** Step "Live eval gate", `python adk_cli.py live-eval`, before the image is built: the
   cases in `apps/ai-engine/evals/live-gate.json` go through the real agent and the real Vertex model on the GitHub
   runner (no owner sign-in, no database, no GitHub token). Every `block` case must pass (up to `attempts` tries);
   `report` cases are only shown in the run summary. Scoring is the same deterministic rubric as the offline gate, no
   judge model. Each run is 16 cases (a failing block case gets one more try), capped per case by `AGENT_RUN_TOKEN_CAP`
   (repository variable `DUA_EVAL_TOKEN_CAP`, default 60000); the summary shows the model calls and tokens used.

   One-time setup, all by the owner:
   - Give the deployer service account Vertex access (Cloud Shell; the account is the `GCP_DEPLOY_SA` variable):
     `gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:$GCP_DEPLOY_SA" --role=roles/aiplatform.user`
   - Set the repository variable `DUA_LIVE_EVAL` to `1`. Any other value, or no variable, turns the live gate off and
     the engine deploy goes ahead with a warning.
   - Optional repository variables: `DUA_EVAL_MODEL` (Vertex model id; unset means the engine's own default),
     `DUA_EVAL_VERTEX_LOCATION` (default `global`), `DUA_EVAL_TOKEN_CAP`.

   To run it by hand from `apps/ai-engine` (paid): sign in with `gcloud auth application-default login`, set
   `GOOGLE_CLOUD_PROJECT`, then `python adk_cli.py live-eval --output live-eval.json`.

### Plain chat score (paid, by hand)

The gates above test Agent mode. Plain chat (`POST /api/chat` on `dua-api`) has its own 20 questions in
`apps/ai-engine/evals/chat-v1.json`, so a prompt or model change, or a move of plain chat to the engine, can be compared
before and after. It never runs in CI or in a deploy; CI tests it with a fake model only.

- **Node path (today's plain chat):** in Cloud Shell, `bash scripts/chat-eval.sh`. It reads the live `GEMINI_*` settings and key
  of `dua-api`, asks for a typed `yes`, runs this checkout's chat code there and prints the score table. Nothing is
  deployed or saved to the database, and the daily token limit does not move; the calls are billed to the Gemini key.
  If Gemini's limits cut a run short, the same command later asks only the unanswered questions.
  Pass an earlier `report.json` as the argument to see which questions changed.
- **Engine path (same questions, no Agent mode):** from `apps/ai-engine`, signed in as for `live-eval` above and with the
  engine's own `VERTEX_MODEL` and chat settings exported, `python adk_cli.py collect-chat --output responses.jsonl`, then
  `python adk_cli.py evaluate --cases evals/chat-v1.json --responses responses.jsonl --output report.json --summary score.md --baseline <node report.json>`.

Scoring is the same fixed word and number checks as the other gates, no judge model. Answers vary between runs, so one
changed question is not proof of a better or worse path; run it again before deciding.

### Spending and concurrency limits (audits H-1, M3)

Both deploy scripts set a **service-level** max-instances cap with gcloud `--max` (not the revision-level
`--max-instances`, which deploys a new revision when changed):

| Service | Script | Override | Default |
|---|---|---|---|
| `dua-api` | `apps/api/deploy-cloudrun.sh` | `API_MAX_INSTANCES=N` | 3 |
| `dua-ai-engine` | `apps/ai-engine/deploy-adk.sh` (`deploy` and `promote`) | `ENGINE_MAX_INSTANCES=N` | 3 |

`deploy-adk.sh plan` prints the caps currently on the engine. To cap a service that is already running,
without a redeploy or a traffic change:

```bash
gcloud run services update dua-api --project global-healer-m6shk --region us-central1 --max=3
gcloud run services update dua-ai-engine --project global-healer-m6shk --region us-central1 --max=3
gcloud run services update dua-ai-engine --project global-healer-m6shk --region asia-south1 --max=3
```

`AGENT_DAILY_TOKEN_LIMIT` (engine, daily per-owner Agent token cap, code default `0` = off) is passed by
`deploy-adk.sh deploy` only when it is exported in the deploy shell. Otherwise the script warns and the
service keeps its current value.

**Engine concurrency (audit M3).** One engine instance is 1 gunicorn process serving `ENGINE_CONCURRENCY`
requests at once (default 8). A streamed chat/agent reply holds one thread until it ends. The process starts
`ENGINE_CONCURRENCY + 2` threads (`gunicorn_threads` and `PROBE_HEADROOM_THREADS` in
`apps/ai-engine/adk_server.py`): Cloud Run's `/healthz` startup and liveness probes do not count toward
concurrency, so the 2 spare threads keep the liveness check answering when every request thread is busy with
a long stream, instead of Cloud Run restarting the instance mid-reply. `deploy-adk.sh deploy` sets the candidate revision's Cloud Run concurrency
(`--concurrency`, revision-level, Cloud Run default 80) and the container's `ENGINE_CONCURRENCY` env var from
the same value (default 8, override `ENGINE_CONCURRENCY=N`, 1 to 1000). Extra requests then start another
instance (up to the max-instances cap) instead of queueing inside the server. Total capacity is
max instances x concurrency: 3 x 8 = 24 requests at once. Because concurrency is revision-level, a change
goes through stage (0%) -> verify -> promote. `promote` does not change it. `deploy-adk.sh plan` prints the
concurrency and thread setting currently on the service. Rolling back to a revision staged before audit M3
brings back that revision's own settings (Cloud Run default concurrency 80 with 8 threads) until the next
deploy. After moving the traffic, `rollback` reads each target revision (read-only) and prints a warning when
its concurrency and `ENGINE_CONCURRENCY` do not match; the fix is a fresh `deploy` and `promote`. A failed
read only warns and never undoes the rollback. `ENGINE_CONCURRENCY` follows the same rule in the script and
in `server_threads` (`adk_server.py`): ASCII digits, no leading zero, 1 to 1000. `rollback` never checks `ENGINE_MAX_INSTANCES`, `ENGINE_CONCURRENCY` or `AGENT_DAILY_TOKEN_LIMIT`, so a
bad value left in the shell cannot block it; `plan`, `deploy` and `promote` still refuse one.

---

## 8. Where a fact lives

One home per fact. If you need it elsewhere, link it.

| Fact | Home |
|---|---|
| HTTP shapes | `API_CONTRACT.md` |
| Database schema | `supabase/migrations/` |
| Approved roadmap | `docs/MASTER_PLAN.md` |
| Architecture | `docs/ARCHITECTURE.md` |
| AI and human rules | `AGENTS.md` |
| Audit findings | `docs/audits/<date>-<topic>.md` |
| Kill switches | `packages/contracts/KILL_SWITCHES.md` |

Do not add a second roadmap file, a second architecture file, or a second copy of a prompt JSON.
Versioning is git, not filenames: no `roadmap_v2.md`, no `*New.mjs`. Use `git log` and `git tag`.

---

## 9. License

GPL-3.0-or-later. See [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
