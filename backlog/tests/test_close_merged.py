"""A PR merged outside chito closes its in-review ticket, so it stops waiting on the human.
Run: python3 -m unittest discover backlog/tests"""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BL = str(Path(__file__).parents[1] / "bin" / "bl")
PR = "https://github.com/o/r/pull/"
# a gh that knows three PRs: `gh pr view <num> -R o/r --json state -q .state`
GH = """#!/bin/sh
case "$3" in 1) echo MERGED;; 2) echo OPEN;; 3) exit 1;; esac
"""


class CloseMergedTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = Path(self.tmp.name)
        (d / "bin").mkdir()
        gh = d / "bin" / "gh"
        gh.write_text(GH)
        gh.chmod(0o755)
        self.env = {**os.environ, "BL_HOME": str(d), "BL_DB": str(d / "t.db"), "BL_AGENT": "test",
                    "PATH": f"{d / 'bin'}{os.pathsep}{os.environ['PATH']}"}
        for k in ("BL_TICKET", "BL_BOT", "CLAUDE_CODE_SESSION_ID", "BL_SKIP_MERGE_GATE"):
            self.env.pop(k, None)
        self.bl("project", "add", "P", "P", "--executor", "daemon")
        self.bl("project", "start", "P")

    def bl(self, *a):
        r = subprocess.run([sys.executable, BL, *a], env=self.env, capture_output=True, text=True)
        if r.returncode:
            self.fail(f"bl {' '.join(a)}: {r.stderr}")
        return r.stdout

    def in_review(self, title, result):
        key = self.bl("add", "P", title).split()[0]
        self.bl("claim", "P", key, "--force")
        self.bl("done", key, "-m", result)   # PR 2 is open, so the merge gate leaves it in review
        return key

    def state(self, key):
        return self.bl("show", key).split("state=")[1].split()[0]

    def test_only_a_ticket_whose_prs_all_merged_is_closed(self):
        merged = self.in_review("a", f"PR {PR}2")
        still_open = self.in_review("b", f"PR {PR}2")
        mixed = self.in_review("c", f"PR {PR}2, on top of {PR}1")
        unreadable = self.in_review("d", f"PR {PR}2")
        no_pr = self.in_review("e", f"see {PR}2")
        for key, result in ((merged, f"PR {PR}1"), (unreadable, f"PR {PR}3"), (no_pr, "no PR, by hand")):
            self.bl("set", key, f"result={result}")
        self.assertEqual({k: self.state(k) for k in (merged, still_open, mixed, unreadable, no_pr)},
                         dict.fromkeys((merged, still_open, mixed, unreadable, no_pr), "in_review"))
        self.assertEqual(self.bl("close-merged").split(), [merged])
        self.assertEqual(self.state(merged), "done")
        for k in (still_open, mixed, unreadable, no_pr):
            self.assertEqual(self.state(k), "in_review", k)


if __name__ == "__main__":
    unittest.main()
