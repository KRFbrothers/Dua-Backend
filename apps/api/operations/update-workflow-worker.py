#!/usr/bin/env python3
"""Update the workflow worker VM over IAP, from the laptop (Windows) or Cloud Shell.

Default mode "copy": /opt/dua on the VM is a plain copy, not a git checkout. The script runs
git archive locally, uploads the tarball, extracts it to a staging dir, runs npm ci, swaps the
folders, restarts the service and checks the journal. It rolls back on failure.
Mode "git": the old flow, used when /opt/dua/.git exists. Stdlib only, no bash-only local commands.
"""
import argparse
import datetime
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile

PROJECT = "global-healer-m6shk"
ZONE = "us-central1-a"
INSTANCE = "dua-workflow-worker"
REPO_DIR = "/opt/dua"
API_DIR = REPO_DIR + "/apps/api"
ENV_FILE = "/etc/dua/workflow-worker.env"
SERVICE = "dua-workflow-worker"
REMOTE_TMP = "/tmp"
FLAGS = ("DUA_WORKFLOWS_ENABLED", "DUA_WORKFLOW_AUTOMATION_ENABLED")
NPM_CI = "npm ci --omit=dev --no-audit --no-fund"
REF_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,200}")
SHA_PATTERN = re.compile(r"[0-9a-f]{40}")
DEFAULT_REF = {"copy": "origin/main", "git": "main"}


class UpdateError(Exception):
    pass


def flag_checks():
    """Shell lines that check flag names in the env file, never print values."""
    return "\n".join(
        "if sudo grep -Eq '^" + name + "=(\"?1\"?)[[:space:]]*$' " + ENV_FILE + "; then\n"
        "  echo 'OK: " + name + "=1'\n"
        "else\n"
        "  echo 'WARNING: " + name + " is not 1 in " + ENV_FILE + "; the worker will not run scheduled jobs such as the morning brief.' >&2\n"
        "fi"
        for name in FLAGS
    )


def git_remote_script(ref):
    """Git mode, runs on the VM. Only checks flag names, never prints env values."""
    q = shlex.quote(ref)
    return f"""set -eu
if ! sudo git -C {REPO_DIR} rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo 'STOP: {REPO_DIR} is not a git checkout. Use --mode copy; nothing was changed.' >&2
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
sudo {NPM_CI}
{flag_checks()}
sudo systemctl restart {SERVICE}
echo "Rollback commit if needed: $before"
sudo systemctl status {SERVICE} --no-pager || true
"""


COPY_TEMPLATE = """set -u
TARBALL=@TARBALL@
STAGE=@STAGE@
BACKUP=@BACKUP@
FAILED=@FAILED@
SHA=@SHA@
SELF="$0"
trap 'rm -f "$TARBALL" "$SELF"' EXIT
echo "Deploying commit $SHA (copy mode)"
sudo rm -rf "$STAGE"
sudo mkdir -p "$STAGE" || exit 4
if ! sudo tar -xzf "$TARBALL" -C "$STAGE"; then
  echo "STOP: tar extract failed; /opt/dua was not touched." >&2
  sudo rm -rf "$STAGE"
  exit 4
fi
if ! sudo test -f "$STAGE/apps/api/package.json"; then
  echo "STOP: tarball has no apps/api/package.json; /opt/dua was not touched." >&2
  sudo rm -rf "$STAGE"
  exit 4
fi
if ! (cd "$STAGE/apps/api" && sudo @NPM_CI@); then
  echo "STOP: npm ci failed; /opt/dua was not touched." >&2
  sudo rm -rf "$STAGE"
  exit 5
fi
echo "$SHA" | sudo tee "$STAGE/.deployed_sha" >/dev/null
sudo chown -R --reference=@REPO_DIR@ "$STAGE"
rollback() {
  echo "ROLLBACK: $1" >&2
  sudo systemctl stop @SERVICE@ || true
  sudo rm -rf "$FAILED"
  if sudo test -d @REPO_DIR@; then sudo mv @REPO_DIR@ "$FAILED"; fi
  sudo mv "$BACKUP" @REPO_DIR@
  sudo systemctl restart @SERVICE@ || true
  sudo systemctl status @SERVICE@ --no-pager || true
  echo "Rolled back to $BACKUP. Failed copy kept at $FAILED." >&2
  exit 6
}
sudo mv @REPO_DIR@ "$BACKUP" || { echo "STOP: could not move @REPO_DIR@ aside; nothing changed." >&2; sudo rm -rf "$STAGE"; exit 7; }
sudo mv "$STAGE" @REPO_DIR@ || rollback "could not move staging into place"
since=$(date '+%Y-%m-%d %H:%M:%S')
sudo systemctl restart @SERVICE@ || rollback "systemctl restart failed"
ok=0
for i in $(seq 1 30); do
  if sudo systemctl is-active --quiet @SERVICE@ && sudo journalctl -u @SERVICE@ --since "$since" --no-pager 2>/dev/null | grep -q worker_registered; then
    ok=1
    break
  fi
  sleep 2
done
if [ "$ok" != 1 ]; then rollback "no worker_registered in journal within 60s or service not active"; fi
sleep 3
sudo systemctl is-active --quiet @SERVICE@ || rollback "service stopped right after worker_registered"
echo "OK: @SERVICE@ is active and worker_registered seen."
@FLAG_CHECKS@
sudo systemctl status @SERVICE@ --no-pager || true
echo "Deployed $SHA. Backup of the old code: $BACKUP"
echo "Manual undo: sudo systemctl stop @SERVICE@ && sudo mv @REPO_DIR@ @REPO_DIR@.undone && sudo mv $BACKUP @REPO_DIR@ && sudo systemctl restart @SERVICE@"
"""


def copy_remote_script(sha, stamp, tarball):
    values = {
        "@TARBALL@": shlex.quote(tarball),
        "@STAGE@": shlex.quote(REPO_DIR + ".new-" + stamp),
        "@BACKUP@": shlex.quote(REPO_DIR + ".bak-" + stamp),
        "@FAILED@": shlex.quote(REPO_DIR + ".failed-" + stamp),
        "@SHA@": shlex.quote(sha),
        "@NPM_CI@": NPM_CI,
        "@FLAG_CHECKS@": flag_checks(),
        "@REPO_DIR@": REPO_DIR,
        "@SERVICE@": SERVICE,
    }
    text = COPY_TEMPLATE
    for key, value in values.items():
        text = text.replace(key, value)
    return text


def gcloud_base():
    return [shutil.which("gcloud") or "gcloud"]


def gcloud_flags():
    return ["--zone=" + ZONE, "--tunnel-through-iap", "--project=" + PROJECT, "--quiet"]


def ssh_args(command):
    return gcloud_base() + ["compute", "ssh", INSTANCE] + gcloud_flags() + ["--command=" + command]


def scp_args(local_names, remote_dir):
    return gcloud_base() + ["compute", "scp"] + list(local_names) + [INSTANCE + ":" + remote_dir + "/"] + gcloud_flags()


class Runner:
    def __init__(self, dry_run):
        self.dry_run = dry_run

    def show(self, args, cwd=None):
        where = " (in " + cwd + ")" if cwd else ""
        print("[DRY RUN] " + shlex.join(args) + where)

    def run(self, args, cwd=None, capture=False):
        if self.dry_run:
            self.show(args, cwd)
            return None
        return subprocess.run(args, cwd=cwd, capture_output=capture, text=True)


def repo_root():
    here = os.path.dirname(os.path.abspath(__file__))
    out = subprocess.run(["git", "-C", here, "rev-parse", "--show-toplevel"],
                         capture_output=True, text=True)
    if out.returncode:
        raise UpdateError("Run this from a clone of Dua-Backend (git rev-parse failed).")
    return out.stdout.strip()


def detect_mode(runner):
    """Returns 'git' if /opt/dua/.git exists on the VM, else 'copy'."""
    cmd = ssh_args("test -d " + REPO_DIR + "/.git")
    if runner.dry_run:
        runner.show(cmd)
        print("[DRY RUN] Mode auto-detect cannot run here; showing copy mode. Use --mode git to preview git mode.")
        return "copy"
    result = subprocess.run(cmd)
    if result.returncode == 0:
        return "git"
    if result.returncode == 1:
        return "copy"
    raise UpdateError("Could not reach the VM to detect the mode (exit " + str(result.returncode) + "). Nothing was changed.")


def build_tarball(runner, root, ref, workdir, fetch):
    """git archive of ref into workdir. Returns (sha, tarball filename)."""
    if fetch:
        runner.run(["git", "-C", root, "fetch", "--quiet", "origin"])
    rev = ["git", "-C", root, "rev-parse", "--verify", "--quiet", ref + "^{commit}"]
    if runner.dry_run:
        runner.show(rev)
        sha = "<sha-of-" + ref + ">"
        short = "<sha12>"
    else:
        result = subprocess.run(rev, capture_output=True, text=True)
        sha = result.stdout.strip()
        if result.returncode or not SHA_PATTERN.fullmatch(sha):
            raise UpdateError("Ref " + ref + " not found locally. Nothing was changed.")
        short = sha[:12]
        print("Ref " + ref + " -> commit " + sha)
        subprocess.run(["git", "-C", root, "log", "-1", "--oneline", sha])
    name = "dua-" + short + ".tar.gz"
    runner.run(["git", "-C", root, "archive", "--format=tar.gz", "-o", os.path.join(workdir, name), sha if not runner.dry_run else ref])
    return sha, name


def run_copy(args, runner, root):
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")
    workdir = tempfile.mkdtemp(prefix="dua-worker-") if not args.dry_run else os.path.join(tempfile.gettempdir(), "dua-worker-<random>")
    try:
        sha, tar_name = build_tarball(runner, root, args.ref, workdir, not args.no_fetch)
        remote_tar = REMOTE_TMP + "/" + tar_name
        script_name = "dua-deploy-" + stamp + ".sh"
        script_text = copy_remote_script(sha, stamp, remote_tar)
        if args.dry_run:
            print("[DRY RUN] Write " + os.path.join(workdir, script_name) + " with this content:")
            print(script_text)
        else:
            with open(os.path.join(workdir, script_name), "w", newline="\n") as handle:
                handle.write(script_text)
        names = [tar_name, script_name]
        result = runner.run(scp_args(names, REMOTE_TMP), cwd=workdir)
        if result is not None and result.returncode:
            raise UpdateError("scp failed (exit " + str(result.returncode) + "). Nothing changed on the VM.")
        result = runner.run(ssh_args("bash " + REMOTE_TMP + "/" + script_name))
        if result is not None and result.returncode:
            raise UpdateError("Remote deploy failed (exit " + str(result.returncode) + "). 4/5/7 = stopped before swap, nothing changed. 6 = rolled back to the backup. Read the output above.")
        if not args.dry_run:
            print("Worker updated to " + sha + ". Old code is in " + REPO_DIR + ".bak-" + stamp + ".")
    finally:
        if not args.dry_run:
            shutil.rmtree(workdir, ignore_errors=True)


def run_git(args, runner):
    script = git_remote_script(args.ref)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")
    workdir = tempfile.mkdtemp(prefix="dua-worker-") if not args.dry_run else os.path.join(tempfile.gettempdir(), "dua-worker-<random>")
    script_name = "dua-deploy-" + stamp + ".sh"
    script_text = script + "rm -f \"$0\"\n"
    try:
        if args.dry_run:
            print("[DRY RUN] Write " + os.path.join(workdir, script_name) + " with this content:")
            print(script_text)
        else:
            with open(os.path.join(workdir, script_name), "w", newline="\n") as handle:
                handle.write(script_text)
        result = runner.run(scp_args([script_name], REMOTE_TMP), cwd=workdir)
        if result is not None and result.returncode:
            raise UpdateError("scp failed (exit " + str(result.returncode) + "). Nothing changed on the VM.")
        result = runner.run(ssh_args("bash " + REMOTE_TMP + "/" + script_name))
        if result is not None and result.returncode:
            raise UpdateError("Worker update did not complete (exit " + str(result.returncode) + ").")
        if not args.dry_run:
            print("Worker update finished. Confirm the service is active in the status above.")
    finally:
        if not args.dry_run:
            shutil.rmtree(workdir, ignore_errors=True)


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Update the dua-workflow-worker VM. Copy mode (default for a non-git /opt/dua) "
                    "ships git archive of a ref; git mode checks out a ref in /opt/dua.")
    parser.add_argument("ref", nargs="?", default=None,
                        help="Ref to deploy. Default origin/main in copy mode, main in git mode.")
    parser.add_argument("--mode", choices=("auto", "copy", "git"), default="auto",
                        help="auto asks the VM whether /opt/dua/.git exists (default).")
    parser.add_argument("--dry-run", action="store_true",
                        help="Print every command without running anything (no git fetch, no gcloud).")
    parser.add_argument("--no-fetch", action="store_true",
                        help="Copy mode: skip git fetch origin before resolving the ref.")
    args = parser.parse_args(argv)
    if socket.gethostname().split(".")[0] == INSTANCE:
        print("Run this from the laptop or Cloud Shell, not inside the worker SSH session.", file=sys.stderr)
        return 1
    runner = Runner(args.dry_run)
    try:
        mode = detect_mode(runner) if args.mode == "auto" else args.mode
        if args.ref is None:
            args.ref = DEFAULT_REF[mode]
        if not REF_PATTERN.fullmatch(args.ref) or ".." in args.ref:
            raise UpdateError("Ref must be a plain branch, tag or commit name.")
        print("Mode: " + mode + ", ref: " + args.ref)
        if mode == "copy":
            run_copy(args, runner, repo_root())
        else:
            run_git(args, runner)
    except UpdateError as err:
        print(str(err), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
