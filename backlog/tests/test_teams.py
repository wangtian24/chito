"""Teams: create, assign, desk guard, live status, team memo in worker prompts, bl status grouping.
Run: python3 -m unittest discover backlog/tests"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BL = str(Path(__file__).parents[1] / "bin" / "bl")


class TeamsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.env = {**os.environ, "BL_HOME": self.tmp.name, "BL_DB": str(Path(self.tmp.name) / "t.db"), "BL_AGENT": "test"}
        self.env.pop("BL_TICKET", None)

    def bl(self, *args, ok=True, stdin=None):
        r = subprocess.run([sys.executable, BL, *args], env=self.env, capture_output=True, text=True, input=stdin)
        if ok and r.returncode:
            self.fail(f"bl {' '.join(args)} failed: {r.stderr}")
        return r if not ok else r.stdout

    def team(self):
        self.bl("team", "add", "GROWTH", "Growth", "--desk", "MC-GROWTH", "--numbers", "sign-ups per week", "--charter", "-",
                stdin="Get people and keep them.")
        self.bl("project", "add", "APP", "App", "--team", "growth")

    def test_create_and_assign(self):
        self.team()
        t = json.loads(self.bl("team", "show", "GROWTH", "--json"))
        self.assertEqual((t["name"], t["desk"], t["numbers"], t["charter"]), ("Growth", "MC-GROWTH", "sign-ups per week", "Get people and keep them."))
        self.assertEqual({p["key"]: p["desk"] for p in t["projects"]}, {"MC-GROWTH": 1, "APP": 0})
        desk = [p for p in json.loads(self.bl("project", "ls", "--json")) if p["key"] == "MC-GROWTH"][0]
        self.assertEqual((desk["evergreen"], desk["desk"], desk["team"], desk["status"]), (1, 1, "GROWTH", "executing"))
        # project set team=, unknown team, clearing
        self.bl("project", "add", "LONE")
        self.bl("project", "set", "LONE", "team=GROWTH")
        self.assertIn("LONE", [p["key"] for p in json.loads(self.bl("team", "show", "GROWTH", "--json"))["projects"]])
        self.assertNotEqual(self.bl("project", "set", "LONE", "team=NOPE", ok=False).returncode, 0)
        self.bl("project", "set", "LONE", "team=")
        ls = json.loads(self.bl("team", "ls", "--json"))
        self.assertEqual(ls["unowned"], ["LONE"])
        self.assertEqual(ls["teams"][0]["projects"], 2)
        self.assertNotEqual(self.bl("team", "add", "GROWTH", "Again", "--desk", "X", ok=False).returncode, 0)
        self.assertNotEqual(self.bl("team", "add", "OPS", "Ops", ok=False).returncode, 0)   # needs --desk
        self.bl("team", "set", "GROWTH", "name=Growth team", "numbers=-", stdin="return rate")
        t = json.loads(self.bl("team", "show", "GROWTH", "--json"))
        self.assertEqual((t["name"], t["numbers"]), ("Growth team", "return rate"))
        self.assertNotEqual(self.bl("team", "set", "GROWTH", "bogus=1", ok=False).returncode, 0)

    def test_desk_guard(self):
        self.team()
        for args in (("project", "done", "MC-GROWTH"), ("project", "archive", "MC-GROWTH"),
                     ("project", "set", "MC-GROWTH", "status=done"), ("project", "set", "MC-GROWTH", "status=archived"),
                     ("project", "set", "MC-GROWTH", "evergreen=0"), ("project", "set", "MC-GROWTH", "team=")):
            r = self.bl(*args, ok=False)
            self.assertNotEqual(r.returncode, 0, args)
            self.assertIn("desk", r.stderr)
        self.bl("project", "pause", "MC-GROWTH")   # pausing is fine
        # moving the desk frees the old one: it stays in the team and evergreen, and can now be archived
        self.bl("team", "set", "GROWTH", "desk=MC-GROWTH-2")
        old = [p for p in json.loads(self.bl("project", "ls", "--json")) if p["key"] == "MC-GROWTH"][0]
        self.assertEqual((old["desk"], old["team"], old["evergreen"]), (0, "GROWTH", 1))
        self.bl("project", "archive", "MC-GROWTH")
        self.assertEqual(json.loads(self.bl("team", "show", "GROWTH", "--json"))["desk"], "MC-GROWTH-2")
        # adopting a finished session project as a desk revives it as a queue (no orphaned orchestrator)
        self.bl("project", "add", "OLD"); self.bl("project", "archive", "OLD")
        self.bl("team", "add", "BIZ", "Business", "--desk", "OLD")
        old = [p for p in json.loads(self.bl("project", "ls", "--json")) if p["key"] == "OLD"][0]
        self.assertEqual((old["status"], old["executor"], old["desk"], old["team"]), ("executing", "daemon", 1, "BIZ"))
        # another team can't take a desk that belongs to someone else
        self.assertNotEqual(self.bl("team", "add", "OPS", "Ops", "--desk", "MC-GROWTH-2", ok=False).returncode, 0)

    def test_status(self):
        self.team()
        self.bl("milestone", "add", "APP", "First")   # adds its showcase ticket APP-1
        self.bl("add", "APP", "build it", "--milestone", "APP-M1")
        self.bl("add", "APP", "broken")
        self.bl("add", "APP", "shipped")
        self.bl("add", "MC-GROWTH", "decide price", "--assignee", "human")
        self.bl("add", "MC-GROWTH", "blocked human", "--assignee", "human", "--after", "APP-2")
        import sqlite3
        from datetime import datetime, timezone
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        with sqlite3.connect(self.env["BL_DB"]) as c:
            c.execute("UPDATE tickets SET state='in_progress', started=? WHERE key='APP-2'", (ts,))
            c.execute("UPDATE tickets SET state='failed', attempts=2, result='tests red' WHERE key='APP-3'")
            c.execute("UPDATE tickets SET state='done', finished=?, result='merged' WHERE key='APP-4'", (ts,))
            c.execute("INSERT INTO tickets(key,project,title,state,finished,result,created,updated) "
                      "VALUES('APP-9','APP','old','done','2020-01-01T00:00:00Z','old','x','x')")
        s = json.loads(self.bl("team", "status", "GROWTH", "--json"))
        self.assertEqual(s["numbers"], "sign-ups per week")
        self.assertEqual([p["key"] for p in s["projects"]], ["MC-GROWTH", "APP"])
        self.assertEqual({k: v for k, v in s["projects"][1]["counts"].items() if k != "todo"}, {"in_progress": 1, "failed": 1, "done": 2})
        self.assertEqual([m["key"] for m in s["milestones"]], ["APP-M1"])
        self.assertEqual([t["key"] for t in s["in_flight"]], ["APP-2"])
        self.assertEqual([t["key"] for t in s["failed"]], ["APP-3"])
        self.assertEqual([t["key"] for t in s["needs_human"]], ["MC-GROWTH-1"])
        self.assertEqual([t["key"] for t in s["done_24h"]], ["APP-4"])
        text = self.bl("team", "status", "GROWTH")
        for want in ("Numbers: sign-ups per week", "MC-GROWTH (desk)", "APP-M1", "APP-3 broken", "MC-GROWTH-1", "APP-4 shipped: merged"):
            self.assertIn(want, text)

    def test_prompt_includes_team_memo(self):
        self.team()
        self.bl("memo", "MC-GROWTH", "Credit every data source.")
        self.bl("memo", "APP", "App-only fact.")
        self.bl("add", "APP", "do x")
        self.bl("add", "MC-GROWTH", "loose")
        p = self.bl("prompt", "APP-1")
        self.assertIn("Credit every data source.", p)
        self.assertIn("Charter: Get people and keep them.", p)
        self.assertLess(p.index("## Project area: APP"), p.index("## Team GROWTH"))
        self.assertLess(p.index("## Team GROWTH"), p.index("## Protocol"))
        d = self.bl("prompt", "MC-GROWTH-1")   # the desk's memo is its own project area: shown once
        self.assertEqual(d.count("Credit every data source."), 1)
        self.bl("project", "add", "LONE"); self.bl("add", "LONE", "y")
        self.assertNotIn("## Team", self.bl("prompt", "LONE-1"))

    def test_prompt_memo_caps(self):
        """MC-COST-LAB-1: prompt_memo_limit / prompt_team_memo_limit / prompt_memo_clip trim worker prompts, not bl area."""
        self.team()
        for i in range(5):
            self.bl("memo", "MC-GROWTH", f"team fact {i} " + "x" * 80)
            self.bl("memo", "APP", f"app fact {i} " + "y" * 80)
        self.bl("add", "APP", "do x")
        full = self.bl("prompt", "APP-1")
        self.assertIn("app fact 0", full); self.assertIn("team fact 0", full)
        self.bl("config", "project:APP", "prompt_memo_limit", "2")
        self.bl("config", "project:APP", "prompt_team_memo_limit", "3")
        self.bl("config", "project:APP", "prompt_memo_clip", "40")
        p = self.bl("prompt", "APP-1")
        self.assertIn("app fact 4", p); self.assertIn("app fact 3", p); self.assertNotIn("app fact 2", p)
        self.assertIn("(3 older not shown", p)
        self.assertIn("team fact 2", p); self.assertNotIn("team fact 1", p)
        self.assertIn("(2 older not shown: `bl area MC-GROWTH`)", p)
        self.assertNotIn("y" * 40, p)
        self.assertLess(len(p), len(full))
        self.assertIn("app fact 0", self.bl("area", "APP"))   # bl area keeps the full list

    def test_session_start_skips_prompt_already_in_argv(self):
        self.team(); self.bl("add", "APP", "do x")
        env = {**self.env, "BL_TICKET": "APP-1"}
        run = lambda e, src: subprocess.run([sys.executable, BL, "hook", "session-start"], env=e, capture_output=True,
                                            text=True, input=json.dumps({"session_id": "s1", "source": src})).stdout
        self.assertIn("# Backlog ticket APP-1", run(env, "startup"))
        argv = {**env, "BL_PROMPT_IN_ARGV": "APP-1"}
        self.assertNotIn("# Backlog ticket APP-1", run(argv, "startup"))
        self.assertIn("# Backlog ticket APP-1", run(argv, "compact"))
        self.assertIn("# Backlog ticket APP-1", run(argv, "resume"))

    def test_status_groups_by_team(self):
        self.bl("project", "add", "ZED"); self.bl("project", "add", "AAA")
        self.assertNotIn("== ", self.bl("status"))   # no teams: unchanged
        self.team()
        out = self.bl("status")
        lines = [l for l in out.splitlines() if l.startswith("== ") or l.split(" ")[0] in ("MC-GROWTH", "APP", "AAA", "ZED")]
        self.assertEqual([l.split(" ")[0] if not l.startswith("==") else l for l in lines],
                         ["== Team GROWTH: Growth ==", "MC-GROWTH", "APP", "== No team (bl project set P team=KEY) ==", "AAA", "ZED"])
        js = json.loads(self.bl("status", "--json"))
        self.assertEqual([t["key"] for t in js["teams"]], ["GROWTH"])
        self.assertEqual({p["project"]: p["team"] for p in js["projects"]}["APP"], "GROWTH")

    def test_migration_is_idempotent(self):
        self.bl("init"); self.bl("init")
        import sqlite3
        c = sqlite3.connect(self.env["BL_DB"])
        cols = {r[1] for r in c.execute("PRAGMA table_info(projects)")}
        self.assertTrue({"team", "desk"} <= cols)
        self.assertTrue(c.execute("SELECT 1 FROM sqlite_master WHERE name='teams'").fetchone())


if __name__ == "__main__":
    unittest.main()
