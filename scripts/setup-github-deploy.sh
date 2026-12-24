#!/usr/bin/env bash
# One-time setup for the GitHub "Deploy" workflow (.github/workflows/deploy.yml). Run it once in Google
# Cloud Shell as the project owner: `bash scripts/setup-github-deploy.sh`. Safe to run again.
#
# It creates a keyless sign-in path for GitHub Actions (Workload Identity Federation) and one deployer
# service account. No key file is created, downloaded or printed. Only a workflow run of this repository
# (by id, not just by name), from main, in the "production" environment, can use the deployer.
#
# Deployer roles (least that the two deploy scripts need, no IAM-admin role):
#   roles/run.admin                          deploy revisions, move traffic, --allow-unauthenticated on dua-api
#   roles/cloudbuild.builds.editor           gcloud builds submit
#   roles/viewer                             read services/revisions and stream build logs (no secret values)
#   roles/secretmanager.viewer               list secret names and versions (never their values)
#   roles/serviceusage.serviceUsageConsumer  call the APIs above for this project
#   roles/iam.serviceAccountUser             only on the runtime/build service accounts it deploys as
#   roles/storage.objectAdmin                only on the *_cloudbuild source buckets
set -euo pipefail

project="${PROJECT_ID:-global-healer-m6shk}"
repo="KRFbrothers/Dua-Backend"
repo_id="1457489863"           # GitHub repository id: a renamed or re-created repo with the same name gets no access
pool="github"
provider="dua-backend"
deployer_name="dua-deployer"
region="us-central1"

[[ "$project" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] || { echo "PROJECT_ID must be a Google Cloud project ID." >&2; exit 1; }
command -v gcloud >/dev/null || { echo "Run this in Google Cloud Shell (gcloud missing)." >&2; exit 1; }

number="$(gcloud projects describe "$project" --format='value(projectNumber)')"
deployer="${deployer_name}@${project}.iam.gserviceaccount.com"
subject="repo:${repo}:environment:production"
principal="principal://iam.googleapis.com/projects/${number}/locations/global/workloadIdentityPools/${pool}/subject/${subject}"

echo "Enabling IAM, IAM Credentials and Security Token Service APIs..."
gcloud services enable iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com --project "$project" --quiet

if ! gcloud iam workload-identity-pools describe "$pool" --project "$project" --location global >/dev/null 2>&1; then
  gcloud iam workload-identity-pools create "$pool" --project "$project" --location global \
    --display-name "GitHub Actions" --quiet
fi
condition="assertion.repository_id=='${repo_id}' && assertion.ref=='refs/heads/main' && assertion.environment=='production'"
mapping="google.subject=assertion.sub,attribute.repository_id=assertion.repository_id,attribute.ref=assertion.ref"
if gcloud iam workload-identity-pools providers describe "$provider" --project "$project" --location global \
     --workload-identity-pool "$pool" >/dev/null 2>&1; then
  gcloud iam workload-identity-pools providers update-oidc "$provider" --project "$project" --location global \
    --workload-identity-pool "$pool" --attribute-mapping "$mapping" --attribute-condition "$condition" --quiet
else
  gcloud iam workload-identity-pools providers create-oidc "$provider" --project "$project" --location global \
    --workload-identity-pool "$pool" --display-name "Dua-Backend deploy" \
    --issuer-uri "https://token.actions.githubusercontent.com" \
    --attribute-mapping "$mapping" --attribute-condition "$condition" --quiet
fi

if ! gcloud iam service-accounts describe "$deployer" --project "$project" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$deployer_name" --project "$project" \
    --display-name "GitHub Deploy workflow (Dua-Backend)" --quiet
fi
gcloud iam service-accounts add-iam-policy-binding "$deployer" --project "$project" \
  --role roles/iam.workloadIdentityUser --member "$principal" --quiet --format=none

for role in roles/run.admin roles/cloudbuild.builds.editor roles/viewer roles/secretmanager.viewer \
            roles/serviceusage.serviceUsageConsumer; do
  gcloud projects add-iam-policy-binding "$project" --member "serviceAccount:${deployer}" --role "$role" \
    --condition=None --quiet --format=none
done

# Dedicated least-privilege runtime service account for dua-ai-engine (never rely on the Compute Engine default SA).
default_compute_sa="${number}-compute@developer.gserviceaccount.com"
engine_sa_default_name="dua-engine"
engine_service_json="$(gcloud run services describe dua-ai-engine --project "$project" --region "$region" \
  --format=json 2>/dev/null || true)"
engine_runtime=""
engine_secrets=""
if [[ -n "$engine_service_json" ]]; then
  engine_runtime="$(printf '%s' "$engine_service_json" | python3 -c '
import json, sys
d = json.load(sys.stdin)
print(((d.get("spec") or {}).get("template") or {}).get("spec", {}).get("serviceAccountName") or "")
')"
  engine_secrets="$(printf '%s' "$engine_service_json" | python3 -c '
import json, sys
d = json.load(sys.stdin)
names = set()
for c in (((d.get("spec") or {}).get("template") or {}).get("spec") or {}).get("containers") or []:
    for e in c.get("env") or []:
        ref = (e.get("valueFrom") or {}).get("secretKeyRef") or {}
        if ref.get("name"):
            names.add(ref["name"])
for name in sorted(names):
    print(name)
')"
fi

if [[ -n "$engine_runtime" && "$engine_runtime" != "$default_compute_sa" ]]; then
  engine_sa="$engine_runtime"
else
  engine_sa="${engine_sa_default_name}@${project}.iam.gserviceaccount.com"
fi

if [[ "$engine_sa" == *"@${project}.iam.gserviceaccount.com" ]]; then
  engine_sa_name="${engine_sa%%@*}"
  if ! gcloud iam service-accounts describe "$engine_sa" --project "$project" >/dev/null 2>&1; then
    gcloud iam service-accounts create "$engine_sa_name" --project "$project" \
      --display-name "Dua AI engine runtime (dua-ai-engine)" --quiet
  fi
fi

# Least-privilege runtime roles for dua-ai-engine: Vertex AI inference and per-secret access only.
gcloud projects add-iam-policy-binding "$project" --member "serviceAccount:${engine_sa}" \
  --role roles/aiplatform.user --condition=None --quiet --format=none
while IFS= read -r secret_name; do
  [[ -n "$secret_name" ]] || continue
  gcloud secrets add-iam-policy-binding "$secret_name" --project "$project" \
    --member "serviceAccount:${engine_sa}" --role roles/secretmanager.secretAccessor --quiet --format=none
done <<< "$engine_secrets"

# actAs only on the dedicated runtime/build accounts the scripts deploy or build as.
act_as=("$engine_sa" "dua-api@${project}.iam.gserviceaccount.com"
        "dua-api-build@${project}.iam.gserviceaccount.com")
for account in $(printf '%s\n' "${act_as[@]}" | sort -u); do
  if gcloud iam service-accounts describe "$account" --project "$project" >/dev/null 2>&1; then
    gcloud iam service-accounts add-iam-policy-binding "$account" --project "$project" \
      --role roles/iam.serviceAccountUser --member "serviceAccount:${deployer}" --quiet --format=none
  else
    echo "Skipped missing service account $account (deploy once from Cloud Shell to create it, then run this again)."
  fi
done

buckets="$(gcloud storage buckets list --project "$project" --format='value(name)' | grep '_cloudbuild$' || true)"
[[ -n "$buckets" ]] || echo "No *_cloudbuild bucket yet: deploy once from Cloud Shell, then run this again."
for bucket in $buckets; do
  gcloud storage buckets add-iam-policy-binding "gs://${bucket}" --member "serviceAccount:${deployer}" \
    --role roles/storage.objectAdmin --quiet --format=none
done

engine_image="$(gcloud run services describe dua-ai-engine --project "$project" --region "$region" \
  --format='value(spec.template.spec.containers[0].image)' 2>/dev/null || true)"
engine_image="${engine_image%%@*}"
engine_image="${engine_image%:*}"

cat <<EOF

Done. In GitHub: ${repo} > Settings > Secrets and variables > Actions > Variables, add (none is a secret):
  GCP_PROJECT_ID          ${project}
  GCP_WIF_PROVIDER        projects/${number}/locations/global/workloadIdentityPools/${pool}/providers/${provider}
  GCP_DEPLOY_SA           ${deployer}
  ENGINE_IMAGE            ${engine_image:-<us-central1-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE, no tag>}
  ENGINE_SERVICE_ACCOUNT  ${engine_sa}
Then Actions > Deploy > Run workflow with service=engine, action=plan to check the sign-in (read-only).
EOF
