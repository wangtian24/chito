"""bl move-project: new key in the target project, history kept, deps rewired both ways, old key as an alias.
Run: python3 -m unittest discover backlog/tests"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BL = str(Path(__file__).parents[1] / "bin" / "bl")


class MoveProjectTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = str(Path(self.tmp.name) / "t.db")
        self.env = {**os.environ, "BL_HOME": self.tmp.name, "BL_DB": self.db, "BL_AGENT": "test"}
        self.env.pop("BL_TICKET", None)
        for p in ("OLD", "NEW"):
            self.bl("project", "add", p, p)
            self.bl("project", "start", p)

    def bl(self, *args, ok=True, stdin=None, env=None):
        r = subprocess.run([sys.executable, BL, *args], env={**self.env, **(env or {})}, capture_output=True, text=True, input=stdin)
        if ok and r.returncode:
            self.fail(f"bl {' '.join(args)} failed: {r.stderr}")
        return r if not ok else r.stdout.strip()

    def show(self, key):
        return json.loads(self.bl("show", key, "--json"))

    def test_move_keeps_history_and_rewires_deps_both_ways(self):
        self.bl("add", "OLD", "upstream")                       # OLD-1
        self.bl("add", "OLD", "mover", "--after", "OLD-1", "-b", "the body")   # OLD-2
        self.bl("add", "OLD", "downstream", "--after", "OLD-2")  # OLD-3
        self.bl("add", "OLD", "child", "--parent", "OLD-2")      # OLD-4
        self.bl("comment", "OLD-2", "a note before the move")
        self.bl("add", "NEW", "already here")                    # NEW-1
        self.assertEqual(self.bl("move-project", "OLD-2", "NEW"), "OLD-2 -> NEW-2")
        t = self.show("NEW-2")
        self.assertEqual((t["key"], t["project"], t["title"], t["body"], t["state"]), ("NEW-2", "NEW", "mover", "the body", "todo"))
        self.assertEqual([b["key"] for b in t["blockers"]], ["OLD-1"])        # what it waits on
        self.assertEqual([d["key"] for d in t["dependents"]], ["OLD-3"])      # what waits on it
        self.assertEqual([b["key"] for b in self.show("OLD-3")["blockers"]], ["NEW-2"])
        self.assertEqual([d["key"] for d in self.show("OLD-1")["dependents"]], ["NEW-2"])
        self.assertEqual(self.show("OLD-4")["parent"], "NEW-2")
        kinds = [e["kind"] for e in t["events"]]
        self.assertEqual(kinds[0], "created")
        self.assertIn("comment", kinds)
        self.assertEqual(kinds[-1], "moved")
        self.assertTrue(all(e["project"] == "NEW" for e in t["events"]))
        self.assertIn("OLD-2 moved to NEW-2", self.bl("log", "OLD"))
        c = sqlite3.connect(self.db)
        self.assertEqual(c.execute("SELECT count(*) FROM deps WHERE ticket='OLD-2' OR blocker='OLD-2'").fetchone()[0], 0)
        self.assertEqual(c.execute("SELECT new_key FROM ticket_aliases WHERE old_key='OLD-2'").fetchone()[0], "NEW-2")
        self.assertEqual(c.execute("PRAGMA foreign_key_check").fetchall(), [])
        # the ready set follows the rewired deps: NEW-2 waits on OLD-1
        self.assertNotIn("NEW-2", self.bl("ls", "NEW", "--ready"))
        self.bl("move", "OLD-1", "done")
        self.assertIn("NEW-2", self.bl("ls", "NEW", "--ready"))

    def test_old_key_alias_in_show_set_comment_done_and_dep(self):
        self.bl("add", "OLD", "mover")       # OLD-1
        self.bl("add", "OLD", "later")       # OLD-2
        self.bl("move-project", "OLD-1", "NEW")
        self.assertEqual(self.show("old-1")["key"], "NEW-1")
        self.bl("set", "OLD-1", "priority=0", "title=renamed")
        self.bl("comment", "OLD-1", "via", "the", "old", "key")
        self.bl("dep", "add", "OLD-2", "OLD-1")
        self.bl("add", "NEW", "after it", "--after", "OLD-1")   # NEW-2
        t = self.show("NEW-1")
        self.assertEqual((t["priority"], t["title"]), (0, "renamed"))
        self.assertIn("via the old key", [e["body"] for e in t["events"] if e["kind"] == "comment"])
        self.assertEqual(sorted(d["key"] for d in t["dependents"]), ["NEW-2", "OLD-2"])
        self.bl("claim", "NEW", "OLD-1")
        self.bl("done", "OLD-1", "-m", "finished via the old key", "--final", "--force-merge")
        t = self.show("NEW-1")
        self.assertEqual((t["state"], t["result"]), ("done", "finished via the old key"))
        # BL_TICKET with the old key (a worker env from before the move) resolves too
        self.bl("say", "NEW", "heads-up", env={"BL_TICKET": "OLD-1"})
        c = sqlite3.connect(self.db)
        self.assertEqual(c.execute("SELECT ticket FROM notes WHERE body='heads-up'").fetchone()[0], "NEW-1")

    def test_refused_while_claimed_or_in_progress(self):
        self.bl("add", "OLD", "busy")
        self.bl("claim", "OLD", "OLD-1")
        r = self.bl("move-project", "OLD-1", "NEW", ok=False)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("in_progress", r.stderr)
        self.assertEqual(self.show("OLD-1")["project"], "OLD")
        self.bl("release", "OLD-1", "--reason", "test")
        self.assertEqual(self.bl("move-project", "OLD-1", "NEW"), "OLD-1 -> NEW-1")
        # other refusals: same project, unknown project, nothing changes
        self.assertNotEqual(self.bl("move-project", "NEW-1", "NEW", ok=False).returncode, 0)
        self.assertNotEqual(self.bl("move-project", "NEW-1", "NOPE", ok=False).returncode, 0)
        self.assertEqual([p["next_seq"] for p in json.loads(self.bl("project", "ls", "--json")) if p["key"] == "NEW"], [2])

    def test_refused_while_parked_and_field_values_resolve(self):
        self.bl("add", "OLD", "parked one")    # OLD-1
        self.bl("add", "OLD", "other")         # OLD-2
        self.bl("claim", "OLD", "OLD-1")
        self.bl("park", "OLD-1", "--pr", "https://example.invalid/pr/1", "--force")
        r = self.bl("move-project", "OLD-1", "NEW", ok=False)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("parked", r.stderr)
        # field=value keys: bl set KEY parent=OLD resolves the alias too
        self.bl("move-project", "OLD-2", "NEW")
        self.bl("add", "NEW", "kid")           # NEW-2
        self.bl("set", "NEW-2", "parent=OLD-2")
        self.assertEqual(self.show("NEW-2")["parent"], "NEW-1")
        self.bl("add", "OLD", "other")         # OLD-3
        # an unrelated dangling reference elsewhere doesn't block a move
        c = sqlite3.connect(self.db)
        c.execute("INSERT INTO deps(ticket, blocker) VALUES('OLD-3', 'GONE-9')"); c.commit()
        self.assertEqual(self.bl("move-project", "OLD-3", "NEW"), "OLD-3 -> NEW-3")

    def test_main_health_fix_ticket_follows(self):
        self.bl("add", "OLD", "fix main")
        c = sqlite3.connect(self.db)
        c.execute("INSERT INTO settings VALUES('repo:/r', 'main_health', ?)", (json.dumps({"state": "red", "ticket": "OLD-1"}),)); c.commit()
        self.bl("move-project", "OLD-1", "NEW")
        self.assertEqual(json.loads(c.execute("SELECT value FROM settings WHERE key='main_health'").fetchone()[0])["ticket"], "NEW-1")

    def test_milestone_and_chained_moves(self):
        self.bl("milestone", "add", "NEW", "First")      # NEW-M1 (its showcase ticket is NEW-1)
        self.bl("milestone", "add", "OLD", "Old one")    # OLD-M1 (showcase OLD-1)
        mover = self.bl("add", "OLD", "mover", "--milestone", "OLD-M1")   # OLD-2
        showcase = self.show("OLD-M1".replace("M1", "1"))
        self.assertIn(mover, [b["key"] for b in showcase["blockers"]])
        self.assertNotEqual(self.bl("move-project", mover, "NEW", "--milestone", "OLD-M1", ok=False).returncode, 0)
        self.assertNotEqual(self.bl("move-project", "OLD-1", "NEW", ok=False).returncode, 0)   # a showcase stays put
        self.assertEqual(self.bl("move-project", mover, "NEW", "--milestone", "NEW-M1"), "OLD-2 -> NEW-2")
        self.assertEqual(self.show("NEW-2")["milestone"], "NEW-M1")
        self.assertNotIn("NEW-2", [b["key"] for b in self.show("OLD-1")["blockers"]])   # the old showcase let go of it
        # moving again: the first alias follows (one hop), and moving back gives a fresh key, never a reused one
        self.bl("project", "add", "THIRD", "Third")
        self.bl("move-project", "OLD-2", "THIRD")
        self.assertEqual(self.show("OLD-2")["key"], "THIRD-1")
        self.assertEqual(self.show("NEW-2")["key"], "THIRD-1")
        self.assertEqual(self.show("THIRD-1")["milestone"], None)
        self.bl("move-project", "THIRD-1", "OLD")
        self.assertEqual(self.show("OLD-2")["key"], "OLD-3")
        c = sqlite3.connect(self.db)
        self.assertEqual(dict(c.execute("SELECT old_key, new_key FROM ticket_aliases").fetchall()),
                         {"OLD-2": "OLD-3", "NEW-2": "OLD-3", "THIRD-1": "OLD-3"})


if __name__ == "__main__":
    unittest.main()
