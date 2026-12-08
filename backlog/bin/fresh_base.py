"""Where a new ticket worktree starts (MC-OPS-227).

A new worktree must start from the remote's default branch as it is right now, never from whatever the shared checkout
happens to have checked out (a stale local main, or someone's feature branch). So: fetch that branch from origin, with
retries (parallel spawns fetch the same repo at once and one can lose the ref-lock race, see MC-OPS-150), and start the
worktree's new branch from origin/<branch> without tracking it. The shared checkout's own branches and HEAD are never
moved or checked out.

Stdlib only; imported by bl.
"""
import random
import subprocess
import sys
import time

TRIES = 4


def git(repo, *args):
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True)


def fetch(repo, branch, tries=TRIES, sleep=time.sleep):
    """git fetch origin <branch>, retried with a jittered backoff. True when a fetch succeeded."""
    err = ""
    for i in range(tries):
        r = git(repo, "fetch", "-q", "origin", branch)
        if r.returncode == 0:
            return True
        err = r.stderr.strip()
        if i + 1 < tries:
            sleep(0.5 * 2 ** i + random.random() * 0.5)
    print(f"bl: git fetch origin {branch} failed {tries}x in {repo}: {err}", file=sys.stderr)
    return False


def default_branch(repo):
    """origin's default branch name (from refs/remotes/origin/HEAD), else main."""
    r = git(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")
    name = r.stdout.strip()
    return name.split("/", 1)[1] if r.returncode == 0 and "/" in name else "main"


def remote_ref(repo, branch):
    """'origin/<branch>' if that remote-tracking ref exists, else None."""
    r = git(repo, "rev-parse", "--verify", "-q", f"refs/remotes/origin/{branch}^{{commit}}")
    return f"origin/{branch}" if r.returncode == 0 else None


def start_point(repo, branch=None, sleep=time.sleep):
    """The ref a new worktree branch should start from: freshly fetched origin/<branch> (default branch when None).
    Falls back to the last fetched origin/<branch> if every fetch failed (a lost lock race usually means another
    process just updated it). None when the repo has no origin or no such remote branch: the caller decides."""
    if git(repo, "remote", "get-url", "origin").returncode:
        return None
    branch = branch or default_branch(repo)
    fetch(repo, branch, sleep=sleep)
    return remote_ref(repo, branch)
