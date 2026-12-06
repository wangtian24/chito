"""Team heads: a finished ticket (done / failed / resolved / moved) or a stored wrap-up report lands as a quiet FYI row in
the owning team's head's inbox; quiet rows don't wake the bot but ride along with its next wake (fake claude).
Run: python3 -m unittest discover backlog/tests"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from test_bots_inbox import BL, BOT, FAKE_CLAUDE


class HeadsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = self.d = Path(self.tmp.name)
        fake = d / "fake-claude"
        fake.write_text(FAKE_CLAUDE)
        fake.chmod(0o755)
        self.log = d / "claude.log"
        self.env = {**os.environ, "BL_HOME": str(d), "BL_DB": str(d / "t.db"), "BL_AGENT": "test",
                    "BL_CLAUDE_BIN": str(fake), "FAKE_CLAUDE_LOG": str(self.log), "FAKE_BOT_BIN": BOT,
                    "BL_SKIP_MERGE_GATE": "1"}
        for k in ("BL_TICKET", "BL_BOT", "BL_INBOX", "CLAUDE_CODE_SESSION_ID"):
            self.env.pop(k, None)
        self.bl("team", "add", "GROWTH", "Growth", "--desk", "MC-GROWTH")
        self.bl("team", "add", "OPS", "Ops", "--desk", "MC-OPS")
        self.bl("project", "add", "APP", "App", "--team", "growth")
        self.bl("project", "add", "LONE")   # unowned
        self.bot("add", "cos", "--role", "cos")
        self.bot("add", "growth", "--role", "head", "--team", "GROWTH")

    def run_(self, exe, *args, ok=True, env=None):
        r = subprocess.run([sys.executable, exe, *args], env={**self.env, **(env or {})}, capture_output=True, text=True)
        if ok and r.returncode:
            self.fail(f"{exe} {' '.join(args)} failed: {r.stderr}")
        return r if not ok else r.stdout

    def bl(self, *a, **kw):
        return self.run_(BL, *a, **kw)

    def bot(self, *a, **kw):
        return self.run_(BOT, *a, **kw)

    def rows(self, name=None):
        return json.loads(self.bot("inbox", *([name] if name else []), "--json"))

    def calls(self):
        return [json.loads(l) for l in self.log.read_text().splitlines()] if self.log.exists() else []

    def finish(self, key, how="done", msg="merged PR #1"):
        import sqlite3   # a worker's claim, without making the project executable
        with sqlite3.connect(self.env["BL_DB"]) as c:
            c.execute("UPDATE tickets SET state='in_progress', claimed_by='test', attempts=attempts+1 WHERE key=?", (key,))
        if how == "done":
            self.bl("done", key, "-m", msg, "--final")
        else:
            self.bl("fail", key, "-m", msg)

    def test_finished_ticket_lands_in_its_heads_inbox(self):
        self.bl("add", "APP", "Blog post")       # APP-1
        self.bl("add", "MC-GROWTH", "Share card")  # MC-GROWTH-1, on the desk
        self.bl("add", "LONE", "Orphan")           # unowned: nobody's inbox
        self.bl("add", "MC-OPS", "Fix deploy")     # OPS has no head: nobody's inbox
        self.finish("APP-1", msg="Post live, PR #7 merged")
        self.finish("MC-GROWTH-1")
        self.finish("LONE-1")
        self.finish("MC-OPS-1")
        rows = self.rows()
        self.assertEqual([(r["to_bot"], r["from_actor"], r["ticket"], r["quiet"]) for r in rows],
                         [("growth", "worker:APP-1", "APP-1", 1), ("growth", "worker:MC-GROWTH-1", "MC-GROWTH-1", 1)])
        self.assertIn("APP-1 done: Blog post", rows[0]["body"])
        self.assertIn("Post live, PR #7 merged", rows[0]["body"])
        self.assertIsNone(rows[0]["read_at"])
        self.assertIn("FYI", self.bot("inbox", "growth"))
        self.assertEqual(self.calls(), [])   # no wake

    def test_failures_resolves_moves_and_reports(self):
        self.bl("add", "APP", "Flaky")   # APP-1, max attempts 2 by default? set 1 to fail for good on the first try
        self.bl("set", "APP-1", "max_attempts=1")
        self.finish("APP-1", how="fail", msg="tests red")
        self.bl("add", "APP", "Retry me")   # APP-2: first failure goes back to todo, not a wrap-up
        self.bl("set", "APP-2", "max_attempts=3")
        self.finish("APP-2", how="fail", msg="flake")
        self.bl("add", "APP", "Pick a price", "--assignee", "human")   # APP-3
        self.bl("resolve", "APP-3", "-m", "$5/month")
        self.bl("add", "APP", "Moved")   # APP-4
        self.bl("move", "APP-4", "canceled")   # not finished work: no row
        self.bl("move", "APP-4", "done")
        r = subprocess.run([sys.executable, BL, "project", "report", "APP", "--set", "-"], env=self.env, text=True,
                           capture_output=True, input="# APP\n\n## TL;DR\nThe blog shipped and sign-ups rose.\n")
        self.assertEqual(r.returncode, 0, r.stderr)
        rows = self.rows("growth")
        got = [(r["from_actor"], r["body"].splitlines()[0]) for r in rows]
        self.assertEqual([g[0] for g in got], ["worker:APP-1", "worker:APP-3", "worker:APP-4", "worker:APP"])
        self.assertTrue(got[0][1].startswith("APP-1 failed (attempt 1): Flaky"))
        self.assertIn("human ticket", got[1][1])
        self.assertIn("$5/month", rows[1]["body"])
        self.assertIn("The blog shipped and sign-ups rose.", rows[3]["body"])
        self.assertTrue(all(r["quiet"] == 1 for r in rows))

    def test_quiet_rows_dont_wake_but_ride_along(self):
        self.bl("config", "global", "bot_wakes", "false")   # no hourly digest here (test_bots_wakes covers it)
        self.bl("add", "APP", "Blog post")
        self.finish("APP-1")
        self.assertIn("(nothing waiting)", self.bot("wake", "--due"))
        self.assertIn("growth: none", self.bot("wake", "growth"))   # an explicit wake with FYIs only: no run either
        self.assertEqual(self.calls(), [])
        self.bot("ask", "growth", "How are sign-ups?", "--no-wake")
        self.assertIn("growth: resume", self.bot("wake", "--due"))
        turn = [c for c in self.calls() if c["bl_inbox"]][0]
        self.assertEqual(turn["bl_inbox"], "1,2")
        p = turn["argv"][turn["argv"].index("-p") + 1]
        self.assertIn("[bot inbox #1 from worker:APP-1, ticket APP-1, FYI]", p)
        self.assertIn("No reply needed", p)
        self.assertIn('bot reply 2 "<your answer>"', p)
        rows = {r["id"]: r for r in self.rows("growth")}
        self.assertTrue(rows[1]["read_at"])
        self.assertIsNone(rows[1]["reply"])                       # the FYI row isn't answered
        self.assertEqual(rows[2]["reply"], "Answer in words.")    # the one question still is

    def test_head_claude_md(self):
        md = (self.d / "bots" / "growth" / "CLAUDE.md").read_text()
        self.assertIn("Wrap-ups:", md)
        self.assertIn("--assignee human", md)
        self.assertIn('bl memo MC-GROWTH "..."', md)
        self.assertNotIn("Wrap-ups:", (self.d / "bots" / "cos" / "CLAUDE.md").read_text())


if __name__ == "__main__":
    unittest.main()
