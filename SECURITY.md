# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability, use GitHub's **Private vulnerability reporting** or create a private security advisory for this repository. If neither option is available, contact a repository maintainer privately. **Do not** open a public issue for security vulnerabilities. No monitored security email address is published in this repository; repository administrators should enable private vulnerability reporting in GitHub settings.

Include:
- Description of the vulnerability
- Steps to reproduce (if applicable)
- Potential impact
- Your recommended fix (if any)

We will acknowledge reports within 48 hours and aim to provide an update within 7 days.

## Security Guidelines

### Credentials & Secrets
- **Never commit API keys, tokens, or credentials** to version control.
- Use `.env` files (ignored by `.gitignore`) for local development only.
- Store production secrets in:
  - GitHub Actions Secrets for CI/CD
  - Cloud provider Secret Manager (Google Cloud Secret Manager, AWS Secrets Manager, etc.)
  - Supabase Vault for application credentials
- Verify repository/org-level secret scanning and push protection in GitHub settings; this repository does not configure those hosted settings.

### Dependency Management
- Keep dependencies up to date; Dependabot (`.github/dependabot.yml`) proposes weekly npm (`apps/api`) and GitHub Actions updates. Python engine requirements live in `apps/ai-engine/requirements*.txt` and are not covered by Dependabot.
- Verify GitHub dependency graph, Dependabot alerts and update PR settings in repository/org settings; they are not configured by the checked-in CI workflow.

### Code Review & Branch Protection
- Branch protection depends on the GitHub plan; check what the repository's plan allows before relying on it.
- Until it is on, the rule in `AGENTS.md` 4.13 is the gate: every merge waits for `Project checks` green and an explicit owner yes.

### Privacy & Data Handling

#### Audio & Voice
- Audio data captured for speech recognition is:
  - Passed to the selected Android recognition service; processing may be local or remote depending on that service and its settings.
  - Not automatically sent to the chat provider. A reviewed transcript is sent only when the user submits it.
  - Subject to the selected speech service's own privacy and retention terms.
- Optional generated reply audio sends selected reply text to the configured xAI, Google Gemini, or ElevenLabs service.

#### Server-backed Chat and Memory
- Signed-in chat history and memory are authoritative in the owner’s Supabase snapshot; the phone keeps a disposable cache for startup and offline viewing.
- Automatic foreground refresh is opt-in per device. Signed-out use is cache-only and cannot write an authoritative server history.
- Snapshots use Supabase RLS and per-user access controls. They are not end-to-end encrypted by Dua.
- Users can delete snapshots manually; post-deletion backup retention depends on Supabase project policy and has not been verified here.
- Users can request full data export/deletion via account settings.

#### Owner Lock and Storage Verification
- Production access depends on both `DUA_REQUIRE_LOGIN=1` and the exact `DUA_ALLOWED_EMAIL` value. Login-required mode alone does not make the server owner-only.
- `DUA_FRIEND_EMAILS` (optional, at most 20) lets named friends sign in and use AI chat, conversations, agents, artifacts, memories and notifications. Each friend reaches only their own rows through Supabase RLS (`owner_id = auth.uid()`). Files, storage, projects, cloud snapshots, Build mode, the GitHub connector, Imagine, voice, workflows and the Python engine stay owner-only. Remove an email from the list to revoke access on the next request.
- Invite codes (`/api/invites`, owner only) are the other way in. Only a SHA-256 hash of each code is stored, a code works once and expires after 7 days, and `dua_invites` and `dua_members` have no policy for `anon` or `authenticated`, so a friend cannot read the list or add anyone. Membership is checked with the service key on every friend request and fails closed. Removing a member ends access on their next request.
- Dua AI is 100% owner-only: friends and invited members get `403` on every AI request (chat, search, tools, MCP, A2A, prompt and skill generation) in dua-api (`guardChatAccess`) and in the engine (`owner_access_error`). There is no friend AI quota and no gateway token. The owner's own requests are capped only when `DUA_DAILY_REQUEST_LIMIT` is set. With `ADK_PRODUCTION` on, the engine refuses every request while `DUA_APP_TOKEN` is unset.
- Cloud Run IAM between dua-api and the engine (Step 1B) is opt-in, default off, so Android's direct engine calls keep working:
  - `DUA_ENGINE_IAM_AUTH=1` (dua-api): every engine call adds `X-Serverless-Authorization: Bearer <OIDC identity token>` from the Cloud Run metadata server (audience = engine origin, cached until 60s before `exp`, 5 minutes without `exp`). The user's `Authorization` header is unchanged. No token means `503` and no engine call (fail closed). The token is never logged. dua-api's runtime service account needs `roles/run.invoker` on `dua-ai-engine`.
  - `deploy-adk.sh` settings, all unset by default: `ENGINE_SERVICE_ACCOUNT` (dedicated runtime service account), `ENGINE_INGRESS` (`all`, `internal`, `internal-and-cloud-load-balancing`), `ENGINE_REQUIRE_IAM=1` (`--no-allow-unauthenticated`), `ENGINE_UPDATE_SECRETS` (`ENV=secret:version,...`, added with `--update-secrets`; the script never uses `--set-env-vars` or `--set-secrets`), and `ADK_PROMOTE_PERCENT` (1 to 100, default 100, for a 5 then 25 then 100 rollout). `plan` prints the current service account and ingress.
  - `ENGINE_INGRESS=internal` and `ENGINE_REQUIRE_IAM=1` are service-level: they apply to every revision as soon as `deploy` runs, not at promote. Set them only after Android sends every AI request through dua-api and dua-api runs with `DUA_ENGINE_IAM_AUTH=1`; otherwise Android loses Dua AI. Check the engine by hand with `curl -H "X-Serverless-Authorization: Bearer $(gcloud auth print-identity-token)"`.
- Shared groups keep RLS as the gate: a member reads a conversation and its messages, and inserts a `user` message as themselves, only through the additive policies in `202612020001_dua_conversation_members.sql`. `dua_conversation_members` has no write policy for `authenticated`, so a token cannot add itself to a group; the API adds a member with the service key only after checking the caller owns the group and the person is in the friend circle.
- DMs (`202612030001_dua_direct_messages.sql`) reuse those group policies. A restrictive insert policy lets a token create only `kind = 'chat'` rows, so a DM row is created only by the API with the service key after it checked the other person is in the friend circle. A check constraint keeps the owner inside the pair, a unique constraint allows one DM per pair, and the `dua_conversation_members_dm_guard` trigger refuses any member other than the second person of the pair.
- Stored-file paths are account-scoped and must be checked against the verified Supabase user before signing, opening, deleting, or re-attaching a file.
- A private `dua-files` bucket, RLS policies, signed-link expiry, and account deletion cleanup require live staging verification; repository tests cannot prove deployed project settings.

#### Request Burst Limits
- The former Vercel per-IP burst guard was removed with Vercel. On Cloud Run, every data route still requires the verified owner session (`DUA_ALLOWED_EMAIL`), and Imagine, voice and request quotas are enforced by the Supabase daily counters. Cloud Run's maximum-instances setting bounds concurrency.

#### Device Cache
- Android cache data remains in app-private storage for offline viewing and fast startup; it is not the authoritative copy.
- Export/import operate on the cached view. Deleting the cache does not delete the signed-in server snapshot.

### Secrets Scanning
- GitHub secret scanning and push-protection status are controlled by repository/org settings and must be checked by an administrator.
- Revoke or rotate any credential exposed in a commit; do not assume a provider has automatically revoked it.

## Compliance & Audits

### Current Compliance Status
- ✅ GPL-3.0-or-later License
- ✅ Privacy guidelines documented
- Repository/org settings such as branch protection, required reviews/checks, secret scanning and Dependabot are not verifiable from this checkout.

### Testing & CI/CD
- Backend (`apps/api/`): Node tests cover authentication, owner access, storage, account deletion, providers and sync behavior. Run `cd apps/api && npm test`.
- Engine (`apps/ai-engine/`): pytest suite, run in CI twice (Flask-only and with the real ADK SDK plus a disposable Postgres). Run `python -m pytest -q apps/ai-engine/tests` from the repository root.
- The checked-in workflows do not run dependency or secret scanning. Verify any GitHub-hosted scanning configuration separately.

## Updates & Notifications

Security updates to this policy are made in pull requests to this repository; read the commit history of `SECURITY.md` for changes.

---

*Last Updated: 2026-12-01*
