"""CHITO-36: `bl go --now` express lane: starts outside daemon/global caps and the quota pause, capped at daemon_express_max.
Run: python3 -m unittest backlog.tests.test_express (or discover backlog/tests)"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
BL = str(BIN / "bl")


class ExpressTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = Path(self.tmp.name)
        self.env = {**os.environ, "BL_HOME": str(d), "BL_DB": str(d / "t.db"), "BL_AGENT": "test"}
        for k in ("BL_TICKET", "BL_BOT", "CLAUDE_CODE_SESSION_ID"):
            self.env.pop(k, None)

    def bl(self, *a):
        r = subprocess.run([sys.executable, BL, *a], env=self.env, capture_output=True, text=True)
        if r.returncode:
            self.fail(f"bl {' '.join(a)}: {r.stderr}")
        return r.stdout

    def py(self, code):
        r = subprocess.run([sys.executable, "-c", f"""
import sys, json; sys.argv=['bl']; sys.path.insert(0, {str(BIN)!r})
import runpy; g = runpy.run_path({BL!r}, run_name='bl_mod')
c = g['connect']()
{code}
"""], env=self.env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def test_express_skips_caps_and_quota_but_not_its_own_cap(self):
        self.bl("project", "add", "P", "P", "--executor", "daemon")
        for i in range(5):
            self.bl("add", "P", f"t{i}")
        self.bl("project", "start", "P")
        self.bl("config", "global", "daemon_max_parallel", "1")
        self.bl("config", "global", "global_max_parallel", "1")
        claim = "t, why = g['claim'](c, {p}, {k}, agent={ag!r}, mode={m!r}); print(t and t['key'], why)"
        # the one normal slot is taken
        self.assertEqual(self.py(claim.format(p="'P'", k="'P-1'", ag="daemon:1:1", m="daemon")), "P-1 None")
        self.assertIn("cap reached", self.py(claim.format(p="'P'", k="'P-2'", ag="daemon:1:2", m="daemon")))
        # quota pause on top of it
        self.bl("config", "global", "quota_until", "2099-01-01T00:00:00Z")
        # an ordinary ticket: not express-ready
        self.assertEqual(self.py("print([t['key'] for t in g['express_ready'](c)])"), "[]")
        out = self.bl("go", "P-2", "P-3", "P-4", "--now")
        self.assertIn("P-2 go now [todo] (express", out)
        self.assertEqual(self.py("print([t['key'] for t in g['express_ready'](c)])"), "['P-2', 'P-3', 'P-4']")
        self.assertEqual(self.py(claim.format(p="None", k="None", ag="daemon:1:3", m="express")), "P-2 None")
        self.assertEqual(self.py(claim.format(p="None", k="None", ag="daemon:1:4", m="express")), "P-3 None")
        self.assertIn("express slots full (2)", self.py(claim.format(p="None", k="None", ag="daemon:1:5", m="express")))
        # express runs don't count against the normal caps; status shows them
        self.assertEqual(self.py("print(g['in_flight'](c), g['in_flight'](c, daemon_only=True), sorted(g['express_running'](c)))"),
                         "1 1 ['P-2', 'P-3']")
        st = self.bl("daemon", "status")
        self.assertIn("P-2", st); self.assertIn("EXPRESS", st); self.assertIn("express slots: 2/2", st)
        # a released express ticket that a normal claim later takes is no longer express
        self.bl("release", "P-3", "--force")
        self.bl("config", "global", "quota_until", "")
        self.bl("config", "global", "daemon_max_parallel", "5"); self.bl("config", "global", "global_max_parallel", "5")
        self.assertEqual(self.py(claim.format(p="'P'", k="'P-3'", ag="daemon:1:6", m="daemon")), "P-3 None")
        self.assertEqual(self.py("print(sorted(g['express_running'](c)))"), "['P-2']")
        # off switch
        self.bl("config", "global", "daemon_express_max", "0")
        self.assertIn("express lane off", self.py(claim.format(p="None", k="None", ag="daemon:1:7", m="express")))
        # --off clears now too
        self.bl("go", "P-4", "--off")
        self.assertNotIn('"now"', self.py("print(g['ticket'](c, 'P-4')['meta'])"))

    def test_go_tickets_first_in_normal_fill(self):
        # only checks the CLI json carries now
        self.bl("project", "add", "P", "P", "--executor", "daemon")
        self.bl("add", "P", "a")
        self.assertEqual(json.loads(self.bl("go", "P-1", "--now", "--json"))[0]["now"], True)


if __name__ == "__main__":
    unittest.main()
