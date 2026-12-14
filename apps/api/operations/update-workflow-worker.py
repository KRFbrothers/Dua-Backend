#!/usr/bin/env python3
"""Run in authenticated Cloud Shell; update the workflow worker VM to a commit or ref over IAP."""
import argparse
import os
import re
import shlex
import subprocess
import sys

PROJECT = "global-healer-m6shk"
ZONE = "us-central1-a"
INSTANCE = "dua-workflow-worker"
REPO_DIR = "/opt/dua"
API_DIR = REPO_DIR + "/apps/api"
ENV_FILE = "/etc/dua/workflow-worker.env"
SERVICE = "dua-workflow-worker"
FLAGS = ("DUA_WORKFLOWS_ENABLED", "DUA_WORKFLOW_AUTOMATION_ENABLED")
REF_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,200}")


class UpdateError(Exception):
    pass


def remote_script(ref):
    """Shell that runs on the VM. Only checks flag names, never prints env values."""
    q = shlex.quote(ref)
    flag_checks = "\n".join(
        "if sudo grep -Eq '^" + name + "=(\"?1\"?)[[:space:]]*$' " + ENV_FILE + "; then\n"
        "  echo 'OK: " + name + "=1'\n"
        "else\n"
        "  echo 'WARNING: " + name + " is not 1 in " + ENV_FILE + "; the worker will not run scheduled jobs such as the morning brief.' >&2\n"
        "fi"
        for name in FLAGS
    )
    return f"""set -eu
if ! sudo git -C {REPO_DIR} rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo 'STOP: {REPO_DIR} is not a git checkout. This script only updates a git checkout; nothing was changed.' >&2
  exit 2
fi
before=$(sudo git -C {REPO_DIR} rev-parse HEAD)
echo "Current commit: $before"
sudo git -C {REPO_DIR} fetch --tags --prune origin
target={q}
if sudo git -C {REPO_DIR} rev-parse --verify --quiet "refs/remotes/origin/$target^{{commit}}" >/dev/null; then
  target="origin/$target"
elif ! sudo git -C {REPO_DIR} rev-parse --verify --quiet "$target^{{commit}}" >/dev/null; then
  echo "STOP: ref {ref} was not found after fetch; nothing was changed." >&2
  exit 3
fi
sudo git -C {REPO_DIR} checkout --detach "$target"
after=$(sudo git -C {REPO_DIR} rev-parse HEAD)
echo "Checked out commit: $after"
cd {API_DIR}
sudo npm ci --omit=dev --no-audit --no-fund
{flag_checks}
sudo systemctl restart {SERVICE}
echo "Rollback commit if needed: $before"
sudo systemctl status {SERVICE} --no-pager || true
"""


def ssh_args(command):
    return ["gcloud", "compute", "ssh", INSTANCE, "--zone=" + ZONE,
            "--tunnel-through-iap", "--project=" + PROJECT, "--quiet",
            "--command=" + command]


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Update the dua-workflow-worker VM to a commit or ref (default: main).")
    parser.add_argument("ref", nargs="?", default="main",
                        help="Branch, tag or commit to check out (default: main).")
    parser.add_argument("--dry-run", action="store_true",
                        help="Print the commands without running them.")
    args = parser.parse_args(argv)
    if not REF_PATTERN.fullmatch(args.ref) or ".." in args.ref:
        print("Ref must be a plain branch, tag or commit name.", file=sys.stderr)
        return 1
    command = "bash -c " + shlex.quote(remote_script(args.ref))
    if args.dry_run:
        print("[DRY RUN] Would run:")
        print(shlex.join(ssh_args(command)))
        print("[DRY RUN] Remote script on " + INSTANCE + ":")
        print(remote_script(args.ref))
        return 0
    if os.uname().nodename.split(".")[0] == INSTANCE:
        print("Run this from Cloud Shell, not inside the worker SSH session.", file=sys.stderr)
        return 1
    result = subprocess.run(ssh_args(command))
    if result.returncode:
        print("Worker update did not complete (exit " + str(result.returncode) + "). "
              "Check the output above; do not print the environment file.", file=sys.stderr)
        return result.returncode
    print("Worker update finished. Confirm the service is active in the status above.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
