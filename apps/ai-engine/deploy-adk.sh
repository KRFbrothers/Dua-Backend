#!/usr/bin/env bash
# Plan is read-only. Deploy stages at 0% traffic; promotion/rollback are explicit.
# Create copies the serving engine from us-central1 into another REGION once; it never changes an existing service.
set -euo pipefail
export MSYS_NO_PATHCONV=1
adk_project="${PROJECT_ID:-global-healer-m6shk}"
adk_region="${REGION:-us-central1}"
adk_home_region=us-central1
adk_service="${SERVICE:-dua-ai-engine}"
adk_action="${1:-plan}"
adk_snapshot="${ADK_SNAPSHOT:-/tmp/dua-adk-rollout.json}"
adk_root="$(cd "$(dirname "$0")/../.." && pwd)"
# Audit H-1 (spending limit). gcloud has two caps:
#   --max            service-level: shared by every revision that gets traffic; changing it never creates a
#                    revision and never moves traffic (annotation run.googleapis.com/maxScale).
#   --max-instances  revision-level: stored on each revision; changing it deploys a new revision.
# The engine is staged at 0% and promoted later, so the cap must be service-level: it then covers the
# candidate, the serving revision and any rollback target. Override with ENGINE_MAX_INSTANCES=N.
# Default 3: enough for the owner alone (friends were removed on 2026-12-15); the engine runs 1 process x 8 threads per instance.
engine_max="${ENGINE_MAX_INSTANCES:-3}"
# AGENT_DAILY_TOKEN_LIMIT (engine code default 0 = off) is never turned on silently. When this shell has it,
# deploy passes it through; when it is unset, the service keeps its current value and a warning is printed.
# Audit M3 (engine concurrency). One engine instance is 1 gunicorn process with ENGINE_CONCURRENCY request
# threads (apps/ai-engine/adk_server.py, default 8). Streamed chat/agent replies hold a thread until they end,
# so Cloud Run must not send more requests to one instance than it has threads; otherwise the extra requests
# queue inside the server (Cloud Run's default concurrency is 80). deploy therefore sets both from one value:
# the revision's --concurrency and the container's ENGINE_CONCURRENCY env var. adk_server.py starts
# ENGINE_CONCURRENCY + 2 threads, so the /healthz probes always find a free thread. Concurrency is
# revision-level, so it rides on the 0% candidate and reaches traffic only through promote.
engine_concurrency="${ENGINE_CONCURRENCY:-8}"
engine_deploy_opts=(--max "$engine_max" --concurrency "$engine_concurrency")
# Step 1B (Cloud Run IAM between dua-api and the engine). Every setting below is OPT-IN: unset keeps the
# service exactly as it is today, so Android's direct calls to the engine keep working.
#   ENGINE_SERVICE_ACCOUNT  dedicated runtime service account email for the candidate (revision-level).
#   ENGINE_INGRESS          all | internal | internal-and-cloud-load-balancing. SERVICE-LEVEL: it applies to
#                           every revision as soon as deploy runs, not at promote.
#   ENGINE_REQUIRE_IAM=1    --no-allow-unauthenticated: removes public invoke. SERVICE-LEVEL, applies at deploy.
#                           dua-api's runtime service account then needs roles/run.invoker on this service,
#                           and dua-api needs DUA_ENGINE_IAM_AUTH=1.
#   ENGINE_UPDATE_SECRETS   comma-separated ENV_NAME=secret-name:version Secret Manager bindings, added with
#                           --update-secrets (existing bindings stay; this script never uses --set-*).
#   ADK_PROMOTE_PERCENT     traffic for ADK_VERIFIED_REVISION on promote, 1..100 (default 100). Staged rollout:
#                           5, then 25, then 100. The rest stays on the revisions serving now.
# ENGINE_INGRESS=internal and ENGINE_REQUIRE_IAM=1 cut off Android's direct engine calls: set them only after
# Android sends every AI request through dua-api.
engine_service_account="${ENGINE_SERVICE_ACCOUNT:-}"
engine_ingress="${ENGINE_INGRESS:-}"
engine_require_iam="${ENGINE_REQUIRE_IAM:-}"
engine_update_secrets="${ENGINE_UPDATE_SECRETS:-}"
adk_promote_percent="${ADK_PROMOTE_PERCENT:-100}"
# Validates the scaling and token settings. Called by plan, deploy and promote only: rollback moves traffic
# back to the snapshot and must never be blocked by an unrelated bad value left in the shell.
engine_validate_settings() {
  if [[ ! "$engine_max" =~ ^[1-9][0-9]{0,3}$ ]]; then
    echo "ENGINE_MAX_INSTANCES must be a whole number from 1 to 9999 (default 3)." >&2
    exit 2
  fi
  if [[ ! "$engine_concurrency" =~ ^[1-9][0-9]{0,3}$ ]] || (( 10#$engine_concurrency > 1000 )); then
    echo "ENGINE_CONCURRENCY must be a whole number from 1 to 1000 (default 8, requests per engine instance)." >&2
    exit 2
  fi
  if [[ -v AGENT_DAILY_TOKEN_LIMIT && ! "$AGENT_DAILY_TOKEN_LIMIT" =~ ^[0-9]{1,12}$ ]]; then
    echo "AGENT_DAILY_TOKEN_LIMIT must be a whole number of tokens (0 = off)." >&2
    exit 2
  fi
  if [[ -n "$engine_service_account" && ! "$engine_service_account" =~ ^[a-z0-9][a-z0-9-]{0,62}@([a-z][a-z0-9-]{4,28}[a-z0-9]\.iam|developer)\.gserviceaccount\.com$ ]]; then
    echo "ENGINE_SERVICE_ACCOUNT must be a service account email (name@project.iam.gserviceaccount.com)." >&2
    exit 2
  fi
  case "$engine_ingress" in
    ''|all|internal|internal-and-cloud-load-balancing) ;;
    *) echo "ENGINE_INGRESS must be all, internal or internal-and-cloud-load-balancing (unset keeps the current value)." >&2; exit 2 ;;
  esac
  case "$engine_require_iam" in
    ''|0|1) ;;
    *) echo "ENGINE_REQUIRE_IAM must be 1 (require Cloud Run IAM) or unset/0 (keep the current invoker policy)." >&2; exit 2 ;;
  esac
  if [[ -n "$engine_update_secrets" ]]; then
    local spec
    for spec in ${engine_update_secrets//,/ }; do
      if [[ ! "$spec" =~ ^[A-Z_][A-Z0-9_]{0,99}=[A-Za-z0-9_-]{1,255}:(latest|[1-9][0-9]{0,9})$ ]]; then
        echo "ENGINE_UPDATE_SECRETS entries must look like ENV_NAME=secret-name:latest or ENV_NAME=secret-name:3, comma-separated." >&2
        exit 2
      fi
    done
  fi
  if [[ ! "$adk_promote_percent" =~ ^[1-9][0-9]{0,2}$ ]] || (( 10#$adk_promote_percent > 100 )); then
    echo "ADK_PROMOTE_PERCENT must be a whole number from 1 to 100 (default 100)." >&2
    exit 2
  fi
}
# Step 1B opt-in flags for gcloud run deploy. Empty settings add nothing, so the service keeps its values.
engine_security_opts=()
[[ -n "$engine_service_account" ]] && engine_security_opts+=(--service-account "$engine_service_account")
[[ -n "$engine_ingress" ]] && engine_security_opts+=(--ingress "$engine_ingress")
[[ "$engine_require_iam" == 1 ]] && engine_security_opts+=(--no-allow-unauthenticated)
[[ -n "$engine_update_secrets" ]] && engine_security_opts+=(--update-secrets "$engine_update_secrets")
case "$adk_action" in
  plan|deploy|promote|create) engine_validate_settings ;;
esac

# Read-only view of the caps now on the service.
engine_scaling_report() {
  python3 -c '
import json,sys
d=json.load(sys.stdin)
service_max=(d.get("metadata",{}).get("annotations") or {}).get("run.googleapis.com/maxScale")
template=(d.get("spec",{}).get("template") or {})
revision_max=((template.get("metadata") or {}).get("annotations") or {}).get("autoscaling.knative.dev/maxScale")
concurrency=(template.get("spec") or {}).get("containerConcurrency")
threads="unset"
token="unset"
for c in (template.get("spec") or {}).get("containers") or []:
    for e in c.get("env") or []:
        if e.get("name")=="AGENT_DAILY_TOKEN_LIMIT":
            token=e.get("value","(from secret)")
        if e.get("name")=="ENGINE_CONCURRENCY":
            threads=e.get("value","(from secret)")
print(json.dumps({"serviceMaxInstances":service_max or "unset (no cap)",
                  "latestTemplateRevisionMaxInstances":revision_max or "unset",
                  "latestTemplateRevisionConcurrency":concurrency if concurrency else "unset (Cloud Run default 80)",
                  "engineThreadsEnvOnService":threads,
                  "agentDailyTokenLimitOnService":token}))
'
}
# Step 1B: read-only view of the runtime service account and the ingress now on the service.
engine_security_report() {
  python3 -c '
import json,sys
d=json.load(sys.stdin)
template=(d.get("spec",{}).get("template") or {})
service_account=(template.get("spec") or {}).get("serviceAccountName")
ingress=(d.get("metadata",{}).get("annotations") or {}).get("run.googleapis.com/ingress")
print(json.dumps({"serviceAccountOnService":service_account or "unset (Compute Engine default service account)",
                  "ingressOnService":ingress or "unset (all)"}))
'
}
# Audit M3 follow-up: rollback can move traffic back to a revision staged before M3 (Cloud Run default
# concurrency 80 with 8 threads). Revision settings are immutable, so this only reads and warns, after the
# traffic has moved: a failed read never blocks or undoes a rollback.
engine_check_rollback_concurrency() {
  local entry rev desc
  for entry in ${1//,/ }; do
    rev="${entry%%=*}"
    desc="$(gcloud run revisions describe "$rev" --project "$adk_project" --region "$adk_region" --format=json 2>/dev/null)" || desc=''
    printf '%s' "$desc" | python3 -c '
import json,sys
rev=sys.argv[1]
try:
    spec=(json.load(sys.stdin).get("spec") or {})
except ValueError:
    print(f"WARNING: could not read revision {rev}; check its concurrency with deploy-adk.sh plan.", file=sys.stderr); raise SystemExit
concurrency=spec.get("containerConcurrency")
threads=None
for c in spec.get("containers") or []:
    for e in c.get("env") or []:
        if e.get("name")=="ENGINE_CONCURRENCY": threads=e.get("value")
if not concurrency or threads is None or str(concurrency)!=str(threads):
    print(f"WARNING: rolled-back revision {rev} has concurrency {concurrency or "unset (Cloud Run default 80)"} "
          f"and ENGINE_CONCURRENCY {threads if threads is not None else "unset (8 threads, no probe headroom)"}. "
          "It can queue requests and starve /healthz (audit M3). Traffic stays on it; to fix, stage a new "
          "candidate with deploy-adk.sh deploy and promote it.", file=sys.stderr)
' "$rev" || true
  done
}
engine_warn_token_limit() {
  if [[ ! -v AGENT_DAILY_TOKEN_LIMIT ]]; then
    echo "WARNING: AGENT_DAILY_TOKEN_LIMIT is not set in this shell, so this run does not change it. If the service has none either, the engine's daily Agent token limit stays off (code default 0). To turn it on, export AGENT_DAILY_TOKEN_LIMIT=<tokens per owner per IST day> before deploy." >&2
  fi
}
case "$adk_action" in
  plan)
    adk_plan_json="$(gcloud run services describe "$adk_service" --project "$adk_project" --region "$adk_region" --format=json)"
    python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(json.dumps({"service":d["metadata"]["name"],"readyRevision":d["status"].get("latestReadyRevisionName"),"traffic":d["status"].get("traffic",[])}))' "$adk_plan_json"
    printf '%s' "$adk_plan_json" | engine_scaling_report
    echo "Requested service max instances for the next deploy/promote: ${engine_max} (ENGINE_MAX_INSTANCES overrides the default 3)."
    echo "Requested candidate revision concurrency for the next deploy: ${engine_concurrency} (ENGINE_CONCURRENCY overrides the default 8). Total capacity: ${engine_max} x ${engine_concurrency} = $(( 10#$engine_max * 10#$engine_concurrency )) requests at once."
    engine_warn_token_limit
    printf '%s' "$adk_plan_json" | engine_security_report
    echo "ENGINE_SERVICE_ACCOUNT: ${engine_service_account:-unset (keep current)}. ENGINE_INGRESS: ${engine_ingress:-unset (keep current)}. ENGINE_REQUIRE_IAM: ${engine_require_iam:-unset (keep current invoker policy)}."
    if [[ -n "$engine_update_secrets" ]]; then
      echo "ENGINE_UPDATE_SECRETS is set: deploy adds/updates $(tr ',' '\n' <<< "$engine_update_secrets" | wc -l | tr -d ' ') Secret Manager binding(s) with --update-secrets."
    else
      echo "ENGINE_UPDATE_SECRETS: unset (secret bindings unchanged)."
    fi
    echo "ADK_PROMOTE_PERCENT for the next promote: ${adk_promote_percent}."
    if [[ "$engine_ingress" == internal* || "$engine_require_iam" == 1 ]]; then
      echo "WARNING: ENGINE_INGRESS=${engine_ingress:-unset} / ENGINE_REQUIRE_IAM=${engine_require_iam:-unset} apply to the whole service at deploy time and block Android's direct engine calls. Deploy them only after Android routes all AI traffic through dua-api, and after dua-api has DUA_ENGINE_IAM_AUTH=1 and roles/run.invoker on this service." >&2
    fi
    ;;
  deploy)
    test -n "${ADK_IMAGE:-}" || { echo 'Set ADK_IMAGE to the intended Artifact Registry image URL.' >&2; exit 2; }
    test -z "$(git -C "$adk_root" status --porcelain)" || { echo 'Use a clean checkout.' >&2; exit 2; }
    test "$(git -C "$adk_root" branch --show-current)" = main || { echo 'Deploy only merged main.' >&2; exit 2; }
    test "$(git -C "$adk_root" rev-parse HEAD)" = "$(git -C "$adk_root" rev-parse origin/main)" || { echo 'Fetch and fast-forward main first.' >&2; exit 2; }
    gcloud run services describe "$adk_service" --project "$adk_project" --region "$adk_region" --format=json |
      python3 -c 'import json,sys; d=json.load(sys.stdin); print(json.dumps({"service":d["metadata"]["name"],"project":sys.argv[1],"region":sys.argv[2],"traffic":d["status"]["traffic"]}))' "$adk_project" "$adk_region" > "$adk_snapshot"
    # Existing secret/env bindings and IAM stay on the service. No --set-* reset.
    engine_deploy_env="AGENT_ENGINE=adk,ADK_PRODUCTION=1,DUA_BUILD_SHA=$(git -C "$adk_root" rev-parse HEAD)"
    if [[ -v AGENT_DAILY_TOKEN_LIMIT ]]; then
      engine_deploy_env="${engine_deploy_env},AGENT_DAILY_TOKEN_LIMIT=${AGENT_DAILY_TOKEN_LIMIT}"
    fi
    engine_deploy_env="${engine_deploy_env},ENGINE_CONCURRENCY=${engine_concurrency}"
    gcloud builds submit "$adk_root/apps/ai-engine" --project "$adk_project" \
      --config "$adk_root/apps/ai-engine/cloudbuild-adk.yaml" \
      --substitutions "_IMAGE=$ADK_IMAGE,_SOURCE_SHA=$(git -C "$adk_root" rev-parse HEAD)"
    gcloud run deploy "$adk_service" --project "$adk_project" --region "$adk_region" --image "$ADK_IMAGE" \
      --timeout 900 --no-traffic --tag adk-candidate \
      --startup-probe="httpGet.path=/healthz,httpGet.port=8080,initialDelaySeconds=5,timeoutSeconds=3,periodSeconds=5,failureThreshold=12" \
      --liveness-probe="httpGet.path=/healthz,httpGet.port=8080,timeoutSeconds=3,periodSeconds=30,failureThreshold=3" \
      "${engine_deploy_opts[@]}" \
      ${engine_security_opts[@]+"${engine_security_opts[@]}"} \
      --update-env-vars "$engine_deploy_env"
    echo "Service max instances set to ${engine_max} (service-level, applies to every revision with traffic)."
    echo "Candidate revision concurrency set to ${engine_concurrency} (= ENGINE_CONCURRENCY; the engine runs it + 2 threads for health probes). Total capacity: ${engine_max} x ${engine_concurrency} = $(( 10#$engine_max * 10#$engine_concurrency )) requests at once."
    engine_warn_token_limit
    if (( ${#engine_security_opts[@]} )); then
      echo "Step 1B settings applied: service account ${engine_service_account:-unchanged}, ingress ${engine_ingress:-unchanged}, require IAM ${engine_require_iam:-unchanged}, secret bindings $([[ -n "$engine_update_secrets" ]] && echo updated || echo unchanged)."
    fi
    echo "Candidate staged at 0% traffic. Rollback snapshot: $adk_snapshot"
    echo 'Verify candidate owner-only capabilities, migrations and the intended live flow before promote.'
    ;;
  promote)
    test -n "${ADK_VERIFIED_REVISION:-}" || { echo 'Set ADK_VERIFIED_REVISION after checking the candidate.' >&2; exit 2; }
    [[ "$ADK_VERIFIED_REVISION" =~ ^[a-z][a-z0-9-]{0,62}$ ]] || exit 2
    # Make sure the spending cap is on before the candidate serves traffic (e.g. staged by another script).
    # Service-level --max: no new revision, traffic unchanged by this call.
    gcloud run services update "$adk_service" --project "$adk_project" --region "$adk_region" --max "$engine_max"
    echo "Service max instances set to ${engine_max} (service-level, no new revision)."
    gcloud run services update-traffic "$adk_service" --project "$adk_project" --region "$adk_region" \
      --to-revisions "$ADK_VERIFIED_REVISION=$((10#$adk_promote_percent))"
    echo "$ADK_VERIFIED_REVISION now serves ${adk_promote_percent}% of traffic (ADK_PROMOTE_PERCENT); the rest stays on the revisions serving before."
    ;;
  rollback)
    adk_traffic="$(python3 - "$adk_snapshot" "$adk_service" "$adk_project" "$adk_region" <<'PY'
import json,re,sys
with open(sys.argv[1]) as f:d=json.load(f)
if (d.get('service'),d.get('project'),d.get('region'))!=tuple(sys.argv[2:]):raise SystemExit('Snapshot target mismatch')
traffic=[(r.get('revisionName'),r.get('percent',0)) for r in d.get('traffic',[]) if r.get('percent',0)>0]
if not traffic or sum(n for _,n in traffic)!=100 or any(not isinstance(r,str) or not re.fullmatch('[a-z][a-z0-9-]{0,62}',r) or not isinstance(n,int) or not 0<n<=100 for r,n in traffic):raise SystemExit('Invalid rollback traffic')
print(','.join(r+'='+str(n) for r,n in traffic))
PY
)"
    gcloud run services update-traffic "$adk_service" --project "$adk_project" --region "$adk_region" --to-revisions "$adk_traffic"
    engine_check_rollback_concurrency "$adk_traffic"
    ;;
  create)
    # First service in a new region. deploy cannot do this: --no-traffic and "keep the current settings" both need
    # a service that already exists. The copy has the image, env, secret bindings and service account now serving.
    test "$adk_region" != "$adk_home_region" || { echo "create needs REGION other than ${adk_home_region}, e.g. asia-south1." >&2; exit 2; }
    # list, not describe: a failed read stops here instead of looking like "no such service" and overwriting it.
    adk_existing="$(gcloud run services list --project "$adk_project" --region "$adk_region" \
      --filter "metadata.name=$adk_service" --format='value(metadata.name)')"
    test -z "$adk_existing" || { echo "$adk_service already exists in $adk_region; use deploy." >&2; exit 2; }
    umask 077
    adk_copy="$(mktemp -d)"
    trap 'rm -rf "$adk_copy"' EXIT
    gcloud run services describe "$adk_service" --project "$adk_project" --region "$adk_home_region" --format=json > "$adk_copy/source.json"
    python3 - "$adk_copy/source.json" "$adk_copy/service.json" "$engine_max" <<'PY'
import json,sys
source,target,maximum=sys.argv[1:]
with open(source) as f:d=json.load(f)
status=d['status']
serving=[(t.get('revisionName'),t['percent']) for t in status.get('traffic',[]) if t.get('percent',0)>0]
if serving!=[(status.get('latestCreatedRevisionName'),100)]:
    raise SystemExit('The newest revision does not serve 100% of traffic, so its settings are not the live ones. Promote or replace it first.')
template=d['spec']['template']
annotations={k:v for k,v in (template.get('metadata',{}).get('annotations') or {}).items() if not k.startswith('run.googleapis.com/client-')}
ingress=(d['metadata'].get('annotations') or {}).get('run.googleapis.com/ingress','all')
# IAM is not copied: the new service starts closed and is opened as a separate, explicit step.
service={'apiVersion':'serving.knative.dev/v1','kind':'Service',
         'metadata':{'name':d['metadata']['name'],'namespace':d['metadata']['namespace'],
                     'annotations':{'run.googleapis.com/ingress':ingress,'run.googleapis.com/maxScale':maximum}},
         'spec':{'template':{'metadata':{'annotations':annotations},'spec':template['spec']},
                 'traffic':[{'percent':100,'latestRevision':True}]}}
with open(target,'w') as f:json.dump(service,f)
PY
    gcloud run services replace "$adk_copy/service.json" --project "$adk_project" --region "$adk_region"
    echo "$adk_service created in $adk_region from the revision serving in $adk_home_region (max instances ${engine_max}). $adk_home_region is unchanged."
    echo "It is closed: callers need roles/run.invoker until the owner opens it. The app still uses $adk_home_region."
    ;;
  *) echo 'Usage: deploy-adk.sh plan|deploy|promote|rollback|create' >&2; exit 2 ;;
esac
