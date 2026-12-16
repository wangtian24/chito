"""Project health (CHITO-49): dormant, waiting on you, waiting on time, stuck on failure, paused; and no label while
anything runs or is ready. Run: python3 -m unittest discover backlog/tests"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
BL = str(BIN / "bl")


class DormantTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = Path(self.tmp.name)
        self.env = {**os.environ, "BL_HOME": str(d), "BL_DB": str(d / "t.db"), "BL_AGENT": "test"}
        for k in ("BL_TICKET", "BL_BOT", "CLAUDE_CODE_SESSION_ID"):
            self.env.pop(k, None)
        self.bl("project", "add", "P", "P", "--executor", "daemon")
        self.bl("project", "start", "P")

    def bl(self, *a, ok=True):
        r = subprocess.run([sys.executable, BL, *a], env=self.env, capture_output=True, text=True)
        if ok and r.returncode:
            self.fail(f"bl {' '.join(a)}: {r.stderr}")
        return r.stdout

    def add(self, title, *a):
        return json.loads(self.bl("add", "P", title, "--json", *a))["key"]

    def sql(self, q, *a):
        with sqlite3.connect(self.env["BL_DB"]) as c:
            c.execute(q, a)

    def health(self, key="P"):
        return json.loads(self.bl("health", key, "--all", "--json"))[0]

    def done(self, title):
        k = self.add(title)
        self.sql("UPDATE tickets SET state='done' WHERE key=?", k)
        return k

    def map_assets_shape(self):
        """MC-MAP-ASSETS on 2026-12-16: done work, two showcases (todo) blocked on backlog tickets, two more in backlog."""
        for i in range(3):
            self.done(f"done {i}")
        b20 = self.add("Region town flavours", "--state", "backlog")
        b21 = self.add("Icons survey", "--state", "backlog")
        s3 = self.add("Showcase: M3", "--after", b20)
        s4 = self.add("Showcase: M4", "--after", b21)
        b27 = self.add("Rivers", "--state", "backlog")
        b28 = self.add("Mountain pictures", "--state", "backlog")
        return b20, b21, s3, s4, b27, b28

    def test_map_assets_shape_is_dormant(self):
        b20, b21, s3, s4, b27, b28 = self.map_assets_shape()
        h = self.health()
        self.assertEqual(h["label"], "dormant")
        self.assertEqual(h["title"], "Dormant")
        parked = {x["key"]: x["unblocks"] for x in h["parked"]}
        self.assertEqual(parked, {b20: [s3], b21: [s4], b27: [], b28: []})
        self.assertIn(f"move {b20} to todo to unblock {s3}", h["why"])
        # bl status prints the same label, and its json carries it
        self.assertIn("DORMANT: every unfinished chain ends in backlog", self.bl("status"))
        self.assertEqual(json.loads(self.bl("status", "--json"))["projects"][0]["health"]["label"], "dormant")
        # moving one parked ticket to todo wakes it up
        self.bl("move", b28, "todo")
        self.assertIsNone(self.health()["label"])

    def test_backlog_behind_backlog_points_at_the_chain_end(self):
        root = self.add("root", "--state", "backlog")
        mid = self.add("mid", "--state", "backlog", "--after", root)
        top = self.add("top", "--after", mid)
        h = self.health()
        self.assertEqual(h["label"], "dormant")
        self.assertEqual([(x["key"], x["unblocks"]) for x in h["parked"]], [(root, sorted([mid, top], key=lambda k: int(k.split("-")[1])))])

    def test_running_or_ready_is_not_flagged(self):
        self.map_assets_shape()
        k = self.add("plain todo")                       # ready
        self.assertIsNone(self.health()["label"])
        self.sql("UPDATE tickets SET state='in_progress', claimed_by='daemon:x' WHERE key=?", k)
        self.assertIsNone(self.health()["label"])

    def test_evergreen_and_finished_projects_are_not_dormant(self):
        self.bl("project", "add", "E", "E", "--executor", "daemon", "--evergreen")
        self.bl("project", "start", "E")
        self.bl("add", "E", "idea", "--state", "backlog")
        self.assertIsNone(self.health("E")["label"])
        self.done("only done")
        self.assertIsNone(self.health()["label"])

    def test_waiting_on_you(self):
        self.map_assets_shape()
        h = self.add("Decide the look", "--assignee", "human")
        dep = self.add("Build the look", "--after", h)
        r = self.health()
        self.assertEqual(r["label"], "waiting_you")
        self.assertEqual(r["title"], "Waiting on you")
        self.assertEqual([(x["key"], x["unblocks"]) for x in r["you"]], [(h, [dep])])
        self.assertEqual(len(r["parked"]), 4)            # still listed, so the board can offer the moves

    def test_in_review_is_waiting_on_you(self):
        k = self.add("Review me")
        self.sql("UPDATE tickets SET state='in_review' WHERE key=?", k)
        self.assertEqual(self.health()["label"], "waiting_you")

    def test_waiting_on_time(self):
        gate = self.add("Gate: pilot week elapsed", "--assignee", "human")
        read = self.add("Readout", "--after", gate)
        self.sql("UPDATE tickets SET meta=? WHERE key=?",
                 json.dumps({"handoff": {"phase": "parked", "park": {"until": "2099-01-01T00:00:00Z", "why": "a week"}}}), gate)
        r = self.health()
        self.assertEqual(r["label"], "waiting_time")
        self.assertEqual([(x["key"], x["unblocks"]) for x in r["time"]], [(gate, [read])])
        self.sql("UPDATE tickets SET meta=? WHERE key=?",       # the date passed: it's the owner's again
                 json.dumps({"handoff": {"phase": "parked", "park": {"until": "2020-01-01T00:00:00Z"}}}), gate)
        self.assertEqual(self.health()["label"], "waiting_you")

    def test_stuck_on_failure_wins(self):
        self.map_assets_shape()
        self.add("Ask", "--assignee", "human")
        f = self.add("Broke")
        dep = self.add("After broke", "--after", f)
        self.sql("UPDATE tickets SET state='failed' WHERE key=?", f)
        r = self.health()
        self.assertEqual(r["label"], "stuck_failure")
        self.assertEqual([(x["key"], x["unblocks"]) for x in r["failed"]], [(f, [dep])])
        self.assertIn("STUCK ON FAILURE", self.bl("status"))

    def test_paused(self):
        self.add("work")
        self.bl("project", "pause", "P")
        r = self.health()
        self.assertEqual((r["label"], r["title"]), ("paused", "Paused"))
        # bl health without --all lists only labelled projects
        self.assertEqual([x["project"] for x in json.loads(self.bl("health", "--json"))], ["P"])

    def test_blocker_in_a_paused_project_needs_you(self):
        self.bl("project", "add", "Q", "Q", "--executor", "daemon")
        self.bl("add", "Q", "bank account")
        self.bl("project", "start", "Q")
        self.bl("project", "pause", "Q")
        self.add("books", "--after", "Q-1")
        r = self.health()
        self.assertEqual(r["label"], "waiting_you")
        self.assertEqual(r["you"][0]["key"], "Q-1")

    def test_backlog_blocker_in_a_paused_project_needs_you(self):
        self.bl("project", "add", "Q", "Q", "--executor", "daemon")
        self.bl("add", "Q", "idea", "--state", "backlog")
        self.bl("project", "start", "Q")
        self.bl("project", "pause", "Q")
        self.add("after idea", "--after", "Q-1")
        r = self.health()
        self.assertEqual(r["label"], "waiting_you")      # a Move to todo alone wouldn't run it: Q must be resumed
        self.assertEqual(r["parked"], [])

    def test_long_chain_is_linear_and_the_hint_is_clipped(self):
        root = self.add("root", "--state", "backlog")
        prev = root
        for i in range(40):
            prev = self.add(f"step {i}", "--after", prev)
        r = self.health()
        self.assertEqual(r["label"], "dormant")
        self.assertEqual(len(r["parked"]), 1)
        self.assertEqual(len(r["parked"][0]["unblocks"]), 40)
        self.assertIn("(+35 more)", r["why"])


if __name__ == "__main__":
    unittest.main()
