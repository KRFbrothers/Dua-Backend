#!/usr/bin/env bash
# PAID, run by the owner: score plain chat (dua-api POST /api/chat) on apps/ai-engine/evals/chat-v1.json.
#
#   bash scripts/chat-eval.sh                    # Google Cloud Shell, signed in as the project owner
#   bash scripts/chat-eval.sh old/report.json    # also compare with an earlier score
#
# It reads the GEMINI_* settings the live dua-api uses (read-only) and gives the Gemini key straight from Secret
# Manager to one Node process: the key is never printed, saved or passed as an argument. The chat code of this
# checkout runs here in Cloud Shell, so nothing is deployed, saved to the database or added to the daily limit.
# When Gemini's limits cut a run short, run the same command again: it finishes the newest unfinished run of the same
# model and asks only the questions without an answer.
# One run is one model call per question (up to three when Gemini is busy), billed to the Gemini key.
set -euo pipefail

project="${PROJECT_ID:-global-healer-m6shk}"
region="us-central1"
baseline="${1:-}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cases="$root/apps/ai-engine/evals/chat-v1.json"

fail() { echo "$1" >&2; exit 1; }
[[ "$project" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] || fail "PROJECT_ID must be a Google Cloud project ID."
[[ -z "$baseline" || -f "$baseline" ]] || fail "No such baseline report: $baseline"
command -v gcloud >/dev/null || fail "Run this in Google Cloud Shell (gcloud missing)."
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null ||
  fail "Node 24 is needed. In Cloud Shell run: nvm install 24"

# Prints NAME<TAB>value or NAME<TAB>secret<TAB>secret-name<TAB>version for each GEMINI_* setting of the live service.
settings="$(gcloud run services describe dua-api --project "$project" --region "$region" --format=json | python3 -c '
import json, sys
spec = json.load(sys.stdin)["spec"]["template"]["spec"]
for item in spec["containers"][0].get("env", []):
    if not item["name"].startswith("GEMINI_"):
        continue
    ref = (item.get("valueFrom") or {}).get("secretKeyRef")
    print("\t".join([item["name"], "secret", ref["name"], ref["key"]] if ref else [item["name"], "plain", item.get("value", "")]))
')"
while IFS=$'\t' read -r name kind value version; do
  [[ -n "$name" ]] || continue
  if [[ "$kind" == secret ]]; then
    value="$(gcloud secrets versions access "$version" --secret "$value" --project "$project")"
  fi
  export "$name=$value"
done <<< "$settings"
[[ -n "${GEMINI_API_KEY:-}" && -n "${GEMINI_MODEL:-}" ]] || fail "dua-api has no GEMINI_API_KEY or GEMINI_MODEL."

base="${DUA_EVAL_DIR:-$HOME/dua-chat-eval}"
# Prints "<folder><TAB><questions left>": the newest run without a report and with the same model, else a new folder.
plan="$(python3 - "$cases" "$base" "$GEMINI_MODEL" "node-$(date -u +%Y%m%dT%H%M%SZ)" <<'PY'
import json, pathlib, sys
cases, base, model, new = sys.argv[1:]
ids = {c["id"] for c in json.load(open(cases, encoding="utf-8"))["cases"]}
for run in sorted(pathlib.Path(base).glob("node-*"), reverse=True)[:1]:
    try:
        same = json.loads((run / "run.json").read_text())["model"] == model
        done = {json.loads(line)["id"] for line in (run / "responses.jsonl").read_text(encoding="utf-8").splitlines() if line}
    except (OSError, ValueError, KeyError):
        continue
    if same and done and not (run / "report.json").exists():
        print(run, len(ids - done), sep="\t")
        break
else:
    print(pathlib.Path(base) / new, len(ids), sep="\t")
PY
)"
out="${plan%$'\t'*}"
count="${plan##*$'\t'}"
if [[ -d "$out" ]]; then echo "Finishing the earlier run in $out"; fi
if (( count > 0 )); then
  echo "This asks $GEMINI_MODEL $count questions and is billed to your Gemini key."
  read -r -p "Type yes to start: " answer
  [[ "$answer" == yes ]] || fail "Stopped. No model call was made."
fi

mkdir -p "$out"
(cd "$root/apps/api" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent)
status=0
(cd "$root/apps/api" && node scripts/collect-chat-eval.mjs --cases "$cases" --output "$out/responses.jsonl") |
  tee "$out/run.json" || status=$?
unset GEMINI_API_KEY
(( status == 0 )) || fail "Some questions got no answer, so there is no fair score yet. The answers so far are kept: run the same command again later. Gemini daily limits reset at midnight Pacific time. Details: $out/run.json"

# evaluate exits 1 when any question fails: that is a score, not an error.
compare=()
if [[ -n "$baseline" ]]; then compare=(--baseline "$(realpath "$baseline")"); fi
(cd "$root/apps/ai-engine" && python3 adk_cli.py evaluate --cases "$cases" --responses "$out/responses.jsonl" \
  --output "$out/report.json" --summary "$out/score.md" "${compare[@]}" >/dev/null) || status=$?
(( status <= 1 )) || fail "Scoring failed. The answers are kept in $out/responses.jsonl"
echo
cat "$out/score.md"
echo "Saved in $out"
