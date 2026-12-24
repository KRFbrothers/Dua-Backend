#!/usr/bin/env bash
# Deploy only the Node API. No .env is loaded, no secret value is read by this script.
set -euo pipefail
export MSYS_NO_PATHCONV=1

: "${PROJECT_ID:?Set PROJECT_ID to your Google Cloud project ID}"
if [[ ! "$PROJECT_ID" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]]; then
  echo "PROJECT_ID must be a Google Cloud project ID, not its display name or number." >&2
  exit 1
fi
# Audit H-1 (spending limit): cap how many dua-api copies Cloud Run may start. gcloud's service-level
# "--max" is used on purpose: it covers every revision that gets traffic and can be changed later with
# "gcloud run services update --max=N" without a new revision. ("--max-instances" is revision-level and
# a change to it deploys a new revision.) Override with API_MAX_INSTANCES=N. Default 3: enough for the
# the owner (friends were removed on 2026-12-15), and a hard ceiling if a bug or a leaked login loops on requests.
api_max="${API_MAX_INSTANCES:-3}"
if [[ ! "$api_max" =~ ^[1-9][0-9]{0,3}$ ]]; then
  echo "API_MAX_INSTANCES must be a whole number from 1 to 9999 (default 3)." >&2
  exit 1
fi
echo "dua-api service max instances: ${api_max} (API_MAX_INSTANCES overrides the default 3)"

deadline="${DUA_CHAT_DEADLINE_SECONDS:-780}"
if [[ ! "$deadline" =~ ^[0-9]{2,3}$ ]] || (( 10#$deadline < 10 || 10#$deadline > 790 )); then
  echo "DUA_CHAT_DEADLINE_SECONDS must be 10\u2013790 (default 780; Cloud Run timeout is 900)." >&2
  exit 1
fi
command -v gcloud >/dev/null || { echo "Install Google Cloud CLI or run this script in Cloud Shell." >&2; exit 1; }
web_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
region=us-central1
service=dua-api
runtime_account="dua-api@${PROJECT_ID}.iam.gserviceaccount.com"
build_account="dua-api-build@${PROJECT_ID}.iam.gserviceaccount.com"
image="${region}-docker.pkg.dev/${PROJECT_ID}/${service}/api:$(date -u +%Y%m%d%H%M%S)"
# The commit this deploy ships, shown as "version" by /readyz. Set on every deploy: --update-env-vars keeps old
# values, so a label set once by hand would stay forever. Read here, before the script writes generated files.
# cd, not git -C: MSYS_NO_PATHCONV=1 above stops Git Bash on Windows from converting the path for git.
build_version="$(cd -- "$web_dir" && git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
if [[ "$build_version" != unknown ]] && ! (cd -- "$web_dir" && git diff --quiet HEAD -- .) 2>/dev/null; then
  build_version+="-dirty"
fi
echo "dua-api build version: ${build_version}"

# DUA_DEPLOY_SKIP_SETUP=1 (the GitHub Deploy workflow, .github/workflows/deploy.yml): skip the one-time
# setup below (API enabling, service accounts, IAM and Artifact Registry grants), so the deployer needs no
# IAM-admin role. A newly added secret still needs one plain run from Cloud Shell to grant runtime access.
skip_setup="${DUA_DEPLOY_SKIP_SETUP:-0}"
if [[ "$skip_setup" != 0 && "$skip_setup" != 1 ]]; then
  echo "DUA_DEPLOY_SKIP_SETUP must be 0 or 1." >&2
  exit 1
fi
if [[ "$skip_setup" == 1 ]]; then
  echo "DUA_DEPLOY_SKIP_SETUP=1: one-time setup skipped (APIs, service accounts, IAM grants)."
else
  echo "Enabling Cloud Run, Cloud Build, Artifact Registry, IAM and Secret Manager APIs..."
  gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
    iam.googleapis.com secretmanager.googleapis.com --project "$PROJECT_ID" --quiet
fi

# Only names from the checked-in template can become runtime settings. Commented tuning
# entries are supported too. PORT is supplied by Cloud Run; login/deadline are set below.
declare -A secret_names=()
# Capture the command status: process substitution would hide list failures.
available_secrets="$(gcloud secrets list --project "$PROJECT_ID" --format='value(name)' | tr -d '\r')"
while IFS= read -r name; do
  name="${name%$'\r'}"
  [[ -n "$name" ]] && secret_names["${name##*/}"]=1
done <<< "$available_secrets"
for required in SUPABASE_URL SUPABASE_ANON_KEY DUA_ALLOWED_EMAIL; do
  if [[ ! -v "secret_names[$required]" ]]; then
    echo "Missing Secret Manager secret: $required. Create it with the existing backend's value, then retry." >&2
    exit 1
  fi
done

# DUA_DISABLE_AGENT, DUA_DISABLE_IMAGINE, DUA_DISABLE_VOICE, DUA_MAINTENANCE, DUA_MAINTENANCE_MESSAGE (and future DUA_DISABLE_*).
is_kill_switch() { [[ "$1" =~ ^DUA_(DISABLE_[A-Z0-9_]+|MAINTENANCE(_MESSAGE)?)$ ]]; }

# Optional, explicit and narrow: DUA_REMOVE_SECRETS=NAME1,NAME2 detaches only those secret bindings
# (for a setting removed from apps/api/.env.example). Nothing else is ever removed.
remove_secrets=()
if [[ -n "${DUA_REMOVE_SECRETS:-}" ]]; then
  IFS=, read -r -a requested_removals <<< "$DUA_REMOVE_SECRETS"
  for name in "${requested_removals[@]}"; do
    if [[ ! "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || is_kill_switch "$name"; then
      echo "DUA_REMOVE_SECRETS: invalid or protected name '$name'." >&2
      exit 1
    fi
    remove_secrets+=("$name")
  done
fi

secret_refs=()
for_settings=()
declare -A attached_settings=()
while IFS= read -r line; do
  if [[ "$line" =~ ^#?[[:space:]]*([A-Z][A-Z0-9_]*)= ]]; then
    name="${BASH_REMATCH[1]}"
    # These workflow controls are explicit, non-secret deployment inputs below.
    # Do not silently turn them into Secret Manager bindings if an operator happens
    # to create a secret with the same name.
    # Never pin the rotating owner-session secret as a Cloud Run env binding; the
    # runtime reads Secret Manager :latest through the API after an approved IAM grant.
    case "$name" in PORT|DUA_REQUIRE_LOGIN|DUA_CHAT_DEADLINE_SECONDS|DUA_WORKFLOWS_ENABLED|DUA_WORKFLOW_EXTERNAL_TRIGGERS_ENABLED|DUA_WORKFLOW_OWNER_ID|DUA_AI_OWNER_USER_ID|DUA_WORKFLOW_OWNER_SESSION|DUA_WORKFLOW_OWNER_SESSION_SECRET) continue ;; esac
    # Remote kill switches are owned by `gcloud run services update --update-env-vars` (packages/contracts/KILL_SWITCHES.md).
    # The deployer never passes them, so they survive every deploy.
    if is_kill_switch "$name"; then continue; fi
    if [[ -v "secret_names[$name]" ]]; then
      # Pin a version so instances of one revision cannot silently load different values.
      version="$(gcloud secrets versions list "$name" --project "$PROJECT_ID" --filter='state=ENABLED' --sort-by='~createTime' --limit=1 --format='value(name)' | tr -d '\r')"
      version="${version##*/}"
      version="${version%$'\r'}"
      if [[ ! "$version" =~ ^[0-9]+$ ]]; then
        echo "Secret $name needs an enabled version before deployment." >&2
        exit 1
      fi
      secret_refs+=("${name}=${name}:${version}")
      for_settings+=("$name")
      attached_settings["$name"]=1
    fi
  fi
done < "$web_dir/.env.example"

feature_flags=(DUA_FILES ENABLE_GITHUB_CONNECTOR DUA_BUILD_PR ENABLE_GENERATED_VOICE)
for flag in "${feature_flags[@]}"; do
  if [[ -v "secret_names[$flag]" && ! -v "attached_settings[$flag]" ]]; then
    echo "Feature flag $flag exists in Secret Manager but was not attached from apps/api/.env.example. Restore its NAME=value entry in apps/api/.env.example, then retry." >&2
    exit 1
  fi
done

# Keep starter skills synced from the engine catalog so the container has access in isolation.
if [[ -f "$web_dir/../ai-engine/dua_engine/agent/dua_agent_prompts.json" ]]; then
  cp "$web_dir/../ai-engine/dua_engine/agent/dua_agent_prompts.json" "$web_dir/src/core/dua_agent_prompts.json"
fi

if [[ "$skip_setup" != 1 ]]; then
  echo "Preparing separate build and runtime service accounts..."
  for account in dua-api dua-api-build; do
    if ! gcloud iam service-accounts describe "${account}@${PROJECT_ID}.iam.gserviceaccount.com" --project "$PROJECT_ID" >/dev/null 2>&1; then
      gcloud iam service-accounts create "$account" --project "$PROJECT_ID" --quiet
    fi
  done
  gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:${build_account}" \
    --role=roles/cloudbuild.builds.builder --quiet --format=none
  gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:${build_account}" \
    --role=roles/logging.logWriter --quiet --format=none
  for name in "${for_settings[@]}"; do
    gcloud secrets add-iam-policy-binding "$name" --project "$PROJECT_ID" \
      --member="serviceAccount:${runtime_account}" --role=roles/secretmanager.secretAccessor --quiet --format=none
  done
  if ! gcloud artifacts repositories describe "$service" --location "$region" --project "$PROJECT_ID" >/dev/null 2>&1; then
    gcloud artifacts repositories create "$service" --repository-format=docker --location "$region" --project "$PROJECT_ID" --quiet
  fi
  gcloud artifacts repositories add-iam-policy-binding "$service" --location "$region" --project "$PROJECT_ID" \
    --member="serviceAccount:${build_account}" --role=roles/artifactregistry.writer --quiet --format=none
fi

echo "Building the Node-only container (no runtime secrets supplied to the build)..."
gcloud builds submit "$web_dir" --project "$PROJECT_ID" --region "$region" \
  --config "$web_dir/cloudbuild.yaml" --substitutions="_IMAGE=${image}" \
  --service-account="projects/${PROJECT_ID}/serviceAccounts/${build_account}" \
  --default-buckets-behavior=regional-user-owned-bucket --quiet

# Owner rule: update only. --update-env-vars / --update-secrets merge into the running service, so every
# other variable and secret (including kill switches set with `gcloud run services update`) is kept.
# Never --set-env-vars, --set-secrets, --clear-env-vars or --clear-secrets here.
# Optional write/file features stay off unless the matching Secret Manager flag enables them.
settings=("NODE_ENV=production" "DUA_REQUIRE_LOGIN=1" "DUA_CHAT_DEADLINE_SECONDS=${deadline}" "DUA_BUILD_VERSION=${build_version}")

# Workflow execution is opt-in. Omitted inputs preserve the current Cloud Run
# values because the deployment uses --update-env-vars. Workflow RPCs use the
# owner JWT (migration 202611260001). SUPABASE_SERVICE_ROLE_KEY remains for
# quota, Imagine, live voice and account deletion, not for workflow tables.
# Do not bind DUA_WORKFLOW_OWNER_SESSION as a pinned Cloud Run secret.
if [[ -v DUA_WORKFLOWS_ENABLED ]]; then
  if [[ "$DUA_WORKFLOWS_ENABLED" != 0 && "$DUA_WORKFLOWS_ENABLED" != 1 ]]; then
    echo "DUA_WORKFLOWS_ENABLED must be 0 or 1." >&2
    exit 1
  fi
  settings+=("DUA_WORKFLOWS_ENABLED=${DUA_WORKFLOWS_ENABLED}")
fi
if [[ -v DUA_WORKFLOW_EXTERNAL_TRIGGERS_ENABLED ]]; then
  if [[ "$DUA_WORKFLOW_EXTERNAL_TRIGGERS_ENABLED" != 0 && "$DUA_WORKFLOW_EXTERNAL_TRIGGERS_ENABLED" != 1 ]]; then
    echo "DUA_WORKFLOW_EXTERNAL_TRIGGERS_ENABLED must be 0 or 1." >&2
    exit 1
  fi
  if [[ "$DUA_WORKFLOW_EXTERNAL_TRIGGERS_ENABLED" == 1 ]]; then
    if [[ "${DUA_WORKFLOWS_ENABLED:-}" != 1 || ! "${DUA_WORKFLOW_OWNER_ID:-}" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
      echo "External triggers require DUA_WORKFLOWS_ENABLED=1 and a UUID DUA_WORKFLOW_OWNER_ID in the same deployment command." >&2
      exit 1
    fi
    if [[ ! -v "attached_settings[DUA_WORKFLOW_WEBHOOK_KEYS_JSON]" ]]; then
      echo "External triggers need an enabled DUA_WORKFLOW_WEBHOOK_KEYS_JSON secret version." >&2
      exit 1
    fi
    settings+=("DUA_WORKFLOW_OWNER_ID=${DUA_WORKFLOW_OWNER_ID}")
  fi
  settings+=("DUA_WORKFLOW_EXTERNAL_TRIGGERS_ENABLED=${DUA_WORKFLOW_EXTERNAL_TRIGGERS_ENABLED}")
fi
# Dua AI owner (Supabase user UUID). Omitted keeps the current Cloud Run value; unset there means nobody
# can edit Dua AI (fail closed).
if [[ -v DUA_AI_OWNER_USER_ID ]]; then
  if [[ ! "$DUA_AI_OWNER_USER_ID" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
    echo "DUA_AI_OWNER_USER_ID must be a Supabase user UUID." >&2
    exit 1
  fi
  settings+=("DUA_AI_OWNER_USER_ID=${DUA_AI_OWNER_USER_ID}")
fi
remove_env=()
for flag in "${feature_flags[@]}"; do
  if [[ -v "attached_settings[$flag]" ]]; then
    # The flag now comes from Secret Manager: drop only its old literal value (narrow, explicit).
    remove_env+=("$flag")
  else
    settings+=("${flag}=0")
  fi
done
join_csv() { local IFS=,; printf '%s' "$*"; }
deploy_args=(--update-env-vars="$(join_csv "${settings[@]}")" --update-secrets="$(join_csv "${secret_refs[@]}")")
(( ${#remove_env[@]} )) && deploy_args+=(--remove-env-vars="$(join_csv "${remove_env[@]}")")
(( ${#remove_secrets[@]} )) && deploy_args+=(--remove-secrets="$(join_csv "${remove_secrets[@]}")")
echo "Staging dua-api candidate revision in us-central1 at 0% traffic (tag api-candidate); application owner authentication remains required..."
# Phase 3 items 8.1, 8.2: probe the real endpoints instead of Cloud Run's default TCP check.
# Liveness never touches the network, so a slow Supabase cannot restart a healthy revision.
# Readiness returns 503 when Supabase is unreachable, so traffic moves to a healthy one.
gcloud run deploy "$service" --project "$PROJECT_ID" --region "$region" --image "$image" \
  --service-account "$runtime_account" --port=8080 --timeout=900s --min-instances=0 --max="${api_max}" \
  --no-traffic --tag api-candidate \
  --startup-probe="httpGet.path=/healthz,httpGet.port=8080,initialDelaySeconds=5,timeoutSeconds=3,periodSeconds=5,failureThreshold=12" \
  --liveness-probe="httpGet.path=/healthz,httpGet.port=8080,timeoutSeconds=3,periodSeconds=30,failureThreshold=3" \
  --allow-unauthenticated "${deploy_args[@]}" --quiet
describe_json="$(gcloud run services describe "$service" --project "$PROJECT_ID" --region "$region" --format=json)"
candidate_info_raw="$(printf '%s' "$describe_json" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except ValueError:
    sys.exit(1)
if not isinstance(data, dict):
    sys.exit(1)
status = data.get("status")
if not isinstance(status, dict):
    sys.exit(1)
candidate = status.get("latestCreatedRevisionName") or ""
service_url = status.get("url") or ""
candidate_url = ""
for entry in status.get("traffic") or []:
    if isinstance(entry, dict) and entry.get("tag") == "api-candidate":
        rev = entry.get("revisionName") or ""
        if not rev or rev == candidate:
            candidate_url = entry.get("url") or ""
            break
print(candidate)
print(candidate_url)
print(service_url)
')" || {
  echo "Failed to parse gcloud run services describe output for $service." >&2
  exit 1
}
mapfile -t candidate_info <<< "$candidate_info_raw"
candidate="${candidate_info[0]:-}"
candidate_url="${candidate_info[1]:-}"
url="${candidate_info[2]:-}"
candidate="${candidate%$'\r'}"
candidate_url="${candidate_url%$'\r'}"
candidate_url="${candidate_url%/}"
url="${url%$'\r'}"
if [[ ! "$candidate" =~ ^[a-z][a-z0-9-]{0,62}$ ]]; then
  echo "Failed to resolve status.latestCreatedRevisionName for $service from gcloud run services describe; live traffic was not shifted." >&2
  exit 1
fi
if [[ ! "$candidate_url" =~ ^https://[^[:space:]]+$ ]]; then
  echo "Failed to resolve api-candidate tagged URL for revision ${candidate} from gcloud run services describe; live traffic was not shifted." >&2
  exit 1
fi
echo "dua-api candidate revision: ${candidate}"
echo "dua-api candidate URL: ${candidate_url}"
# Smoke check (audit H-5): the staged candidate must answer /readyz with 200 (Supabase reachable)
# before any live traffic shifts to it.
# /healthz is not used here: Cloud Run's front end answers 404 for it from outside.
# DUA_SKIP_SMOKE_CHECK=1 skips it, for example where the deployer has no network to run.app.
if [[ "${DUA_SKIP_SMOKE_CHECK:-0}" == 1 ]]; then
  echo "Smoke check skipped (DUA_SKIP_SMOKE_CHECK=1): readiness verification skipped; promoting ${candidate} to 100% traffic."
else
  code=""
  for attempt in 1 2 3 4 5 6; do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "${candidate_url}/readyz" || true)"
    [[ "$code" == 200 ]] && break
    (( attempt < 6 )) && sleep "${DUA_SMOKE_RETRY_SECONDS:-5}"
  done
  if [[ "$code" != 200 ]]; then
    echo "Smoke check failed: ${candidate_url}/readyz answered '${code:-no response}' after 6 tries for candidate revision ${candidate}. Live traffic was not shifted. Inspect logs: gcloud logging read \"resource.type=cloud_run_revision AND resource.labels.revision_name=${candidate}\" --project \"${PROJECT_ID}\" --limit=50" >&2
    exit 1
  fi
  echo "Smoke check passed: ${candidate_url}/readyz 200."
fi
echo "Promoting ${candidate} to 100% traffic..."
gcloud run services update-traffic "$service" --project "$PROJECT_ID" --region "$region" \
  --to-revisions="${candidate}=100" --quiet
if [[ -n "$url" ]]; then
  echo "dua-api URL:"
  echo "$url"
fi
echo "dua-api promoted: ${candidate} now serves 100% traffic."
