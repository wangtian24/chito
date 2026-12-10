"""`bl go`: a ticket runs from a paused project (the owner's direct order); the CoS bot may operate, heads may not.
Run: python3 -m unittest discover backlog/tests"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
BL = str(BIN / "bl")
sys.path.insert(0, str(BIN))


class GoTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = Path(self.tmp.name)
        self.env = {**os.environ, "BL_HOME": str(d), "BL_DB": str(d / "t.db"), "BL_AGENT": "test"}
        for k in ("BL_TICKET", "BL_BOT", "CLAUDE_CODE_SESSION_ID"):
            self.env.pop(k, None)

    def bl(self, *a, ok=True):
        r = subprocess.run([sys.executable, BL, *a], env=self.env, capture_output=True, text=True)
        if ok and r.returncode:
            self.fail(f"bl {' '.join(a)}: {r.stderr}")
        return r

    def test_go_runs_one_ticket_of_a_paused_project(self):
        self.bl("project", "add", "P", "P", "--executor", "daemon")
        self.bl("add", "P", "first")
        self.bl("add", "P", "second")
        self.bl("project", "start", "P")
        self.bl("project", "pause", "P")
        daemon = {**self.env, "BL_AGENT": "daemon:w1"}
        claim = lambda: subprocess.run([sys.executable, BL, "claim", "P", "--json"], env=daemon, capture_output=True, text=True)
        # paused: the daemon's ready list is empty
        out = subprocess.run([sys.executable, "-c", f"""
import sys; sys.argv=['bl']; sys.path.insert(0, {str(BIN)!r})
import runpy; g = runpy.run_path({BL!r}, run_name='bl_mod')
c = g['connect'](); print([t['key'] for t in g['ready'](c, None, 'daemon:w1', None, 'daemon')])
"""], env=self.env, capture_output=True, text=True)
        self.assertEqual(out.stdout.strip(), "[]", out.stderr)
        r = self.bl("go", "P-2").stdout
        self.assertIn("P-2 go [todo] (project paused: runs anyway)", r)
        out = subprocess.run([sys.executable, "-c", f"""
import sys; sys.argv=['bl']; sys.path.insert(0, {str(BIN)!r})
import runpy; g = runpy.run_path({BL!r}, run_name='bl_mod')
c = g['connect'](); print([t['key'] for t in g['ready'](c, None, 'daemon:w1', None, 'daemon')])
"""], env=self.env, capture_output=True, text=True)
        self.assertEqual(out.stdout.strip(), "['P-2']", out.stderr)   # only the go ticket; P-1 stays paused
        # the daemon's real path: claim picks the go ticket
        r = subprocess.run([sys.executable, "-c", f"""
import sys; sys.argv=['bl']; sys.path.insert(0, {str(BIN)!r})
import runpy; g = runpy.run_path({BL!r}, run_name='bl_mod')
c = g['connect'](); t, why = g['claim'](c, 'P', None, agent='daemon:w1', mode='daemon'); print(t and t['key'], why)
"""], env=self.env, capture_output=True, text=True)
        self.assertEqual(r.stdout.strip(), "P-2 None", r.stderr)
        self.bl("release", "P-2", "--force")
        # pausing again clears go: nothing runs
        self.assertIn("go cleared on P-2", self.bl("project", "pause", "P").stdout)
        out = subprocess.run([sys.executable, "-c", f"""
import sys; sys.argv=['bl']; sys.path.insert(0, {str(BIN)!r})
import runpy; g = runpy.run_path({BL!r}, run_name='bl_mod')
c = g['connect'](); print([t['key'] for t in g['ready'](c, None, 'daemon:w1', None, 'daemon')])
"""], env=self.env, capture_output=True, text=True)
        self.assertEqual(out.stdout.strip(), "[]", out.stderr)
        self.assertIn("no go", self.bl("go", "P-2", "--off").stdout)

    def test_go_warns_for_session_projects(self):
        self.bl("project", "add", "S", "S", "--executor", "session")
        self.bl("add", "S", "one")
        self.bl("project", "start", "S")
        self.bl("project", "pause", "S")
        self.assertIn("go only works for daemon tickets", self.bl("go", "S-1").stdout)

    def test_every_bot_operates(self):
        import bots
        cos_a, cos_d = bots.tool_lists({"role": "cos"})
        head_a, head_d = bots.tool_lists({"role": "head"})
        for a, d in ((cos_a, cos_d), (head_a, head_d)):
            for t in ("Bash(bl go:*)", "Bash(bl project:*)", "Bash(bl reopen:*)", "Bash(curl -s localhost:8791/:*)",
                      "Bash(mc-prod:*)", "WebSearch", "Read", "Bash(bl daemon status:*)"):
                self.assertIn(t, a)
            self.assertNotIn("Bash(curl:*)", a)
            self.assertNotIn("Bash(git log:*)", a)
            self.assertNotIn("Bash(ssh:*)", a)
            self.assertNotIn("Bash(bl daemon:*)", d)   # a deny would beat the narrower allows
            self.assertNotIn("Bash(bl daemon:*)", a)
            for t in ("Write", "Edit", "Bash(git push:*)", "Bash(gh pr merge:*)"):
                self.assertIn(t, d)   # bots still never build
        self.assertIn("Bash(bl daemon pause:*)", cos_a)
        self.assertNotIn("Bash(bl daemon pause:*)", head_a)   # the whole daemon is the CoS's to pause
        self.assertIn("mc-prod sql", "\n".join(bots.duties({"role": "head"})))
        self.assertIn("mc-prod sql", "\n".join(bots.duties({"role": "cos"})))

if __name__ == "__main__":
    unittest.main()
