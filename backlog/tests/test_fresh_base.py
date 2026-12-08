"""New ticket worktrees start from freshly fetched origin/main, never the shared checkout's HEAD (MC-OPS-227)."""
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
sys.path.insert(0, str(BIN))
import fresh_base  # noqa: E402


def git(cwd, *args):
    r = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True,
                       env={**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
                            "GIT_COMMITTER_EMAIL": "t@t"})
    assert r.returncode == 0, r.stderr
    return r.stdout.strip()


def commit(cwd, msg):
    git(cwd, "commit", "-q", "--allow-empty", "-m", msg)
    return git(cwd, "rev-parse", "HEAD")


class FreshBaseTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.origin = root / "origin.git"
        git(root, "init", "-q", "--bare", "-b", "main", str(self.origin))
        self.pusher = root / "pusher"
        git(root, "clone", "-q", str(self.origin), str(self.pusher))
        git(self.pusher, "checkout", "-q", "-b", "main")
        self.old = commit(self.pusher, "old")
        git(self.pusher, "push", "-q", "origin", "main")
        # the shared checkout: cloned at 'old', then left on someone's feature branch
        self.repo = root / "repo"
        git(root, "clone", "-q", str(self.origin), str(self.repo))
        git(self.repo, "checkout", "-q", "-b", "fix/someones-branch")
        self.feature = commit(self.repo, "feature work")
        # origin/main moves on; the shared checkout hasn't fetched it
        self.new = commit(self.pusher, "new")
        git(self.pusher, "push", "-q", "origin", "main")

        old_env = {k: os.environ.get(k) for k in ("BL_HOME", "BL_DB")}
        self.addCleanup(lambda: [os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
                                 for k, v in old_env.items()])
        os.environ["BL_HOME"] = str(root / "bl")
        os.environ["BL_DB"] = str(root / "bl" / "backlog.db")
        (root / "bl").mkdir()
        self.bl = runpy.run_path(str(BIN / "bl"))
        self.c = self.bl["connect"]()
        self.addCleanup(self.c.close)
        self.c.execute("INSERT INTO projects(key,name,status,executor,repo,created,updated) "
                       "VALUES('P','P','executing','daemon',?,'x','x')", (str(self.repo),))
        for k in ("P-1", "P-2", "P-3"):
            self.c.execute("INSERT INTO tickets(key,project,title,state,created,updated) VALUES(?,'P','t','todo','x','x')", (k,))

    def ticket(self, key):
        return self.c.execute("SELECT * FROM tickets WHERE key=?", (key,)).fetchone()

    def test_new_worktree_starts_at_fresh_origin_main(self):
        wt = self.bl["worktree_for"](self.c, self.ticket("P-1"))
        self.assertEqual(git(wt, "rev-parse", "HEAD"), self.new)
        self.assertEqual(git(wt, "branch", "--show-current"), "bl/p-1")
        # no upstream: a bare `git push` can't go to main
        r = subprocess.run(["git", "-C", wt, "rev-parse", "--abbrev-ref", "@{u}"], capture_output=True, text=True)
        self.assertNotEqual(r.returncode, 0)
        # the shared checkout stays as it was
        self.assertEqual(git(self.repo, "branch", "--show-current"), "fix/someones-branch")
        self.assertEqual(git(self.repo, "rev-parse", "HEAD"), self.feature)
        self.assertEqual(git(self.repo, "rev-parse", "main"), self.old)

    def test_two_spawns_at_once_both_start_at_origin_main(self):
        self.c.commit()
        procs = [subprocess.Popen([sys.executable, str(BIN / "bl"), "worktree", k], stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, text=True) for k in ("P-2", "P-3")]
        outs = [p.communicate(timeout=60) for p in procs]
        self.assertEqual([p.returncode for p in procs], [0, 0], outs)
        for wt in (o[0].strip() for o in outs):
            self.assertEqual(git(wt, "rev-parse", "HEAD"), self.new)

    def test_existing_worktree_is_kept(self):
        wt = self.bl["worktree_for"](self.c, self.ticket("P-1"))
        mine = commit(wt, "my work")
        self.assertEqual(self.bl["worktree_for"](self.c, self.ticket("P-1")), wt)
        self.assertEqual(git(wt, "rev-parse", "HEAD"), mine)

    def test_fetch_retries_then_falls_back_to_last_fetched(self):
        git(self.repo, "remote", "set-url", "origin", str(Path(self.tmp.name) / "gone.git"))
        sleeps = []
        self.assertEqual(fresh_base.start_point(self.repo, sleep=sleeps.append), "refs/remotes/origin/main")
        self.assertEqual(len(sleeps), fresh_base.TRIES - 1)
        self.assertEqual(git(self.repo, "rev-parse", "origin/main"), self.old)

    def test_a_local_branch_named_origin_main_does_not_win(self):
        git(self.repo, "branch", "origin/main", self.feature)
        wt = self.bl["worktree_for"](self.c, self.ticket("P-1"))
        self.assertEqual(git(wt, "rev-parse", "HEAD"), self.new)

    def test_no_origin_means_no_start_point(self):
        git(self.repo, "remote", "remove", "origin")
        self.assertIsNone(fresh_base.start_point(self.repo))


if __name__ == "__main__":
    unittest.main()
