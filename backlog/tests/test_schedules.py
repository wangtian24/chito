"""Schedules: cron math, firing, catch-up, overlap and run output. Run: python3 -m unittest discover backlog/tests"""
import json
import os
import runpy
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path


def utc(s):
    return datetime.strptime(s, "%Y-%m-%dT%H:%M").replace(tzinfo=timezone.utc)


class ScheduleTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        old = {k: os.environ.get(k) for k in ("BL_HOME", "BL_DB")}
        self.addCleanup(lambda: [os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v) for k, v in old.items()])
        os.environ["BL_HOME"] = self.tmp.name
        os.environ["BL_DB"] = str(Path(self.tmp.name) / "backlog.db")
        self.bl = runpy.run_path(str(Path(__file__).parents[1] / "bin" / "bl"))
        self.c = self.bl["connect"]()
        self.addCleanup(self.c.close)

    def add(self, cron="0 8,20 * * *", overlap="skip"):
        c, bl = self.c, self.bl
        c.execute("INSERT INTO projects(key,name,status,executor,evergreen,meta,created,updated) VALUES('P','P','executing','daemon',1,'{\"schedule\": true}','x','x')")
        c.execute("INSERT INTO schedules(key,name,cron,tz,body,overlap,next_at,created,updated) VALUES('P','Pulse',?,'America/Los_Angeles','spec',?,?,'x','x')",
                  (cron, overlap, "2026-12-05T16:00:00Z"))

    def test_cron_next(self):
        nx = lambda e, at, tz="America/Los_Angeles": self.bl["iso"](self.bl["cron_next"](e, tz, utc(at)))
        self.assertEqual(nx("0 8,20 * * *", "2026-12-05T07:59"), "2026-12-05T16:00:00Z")   # 8:00 PST
        self.assertEqual(nx("0 8,20 * * *", "2026-12-05T16:00"), "2026-12-06T04:00:00Z")   # 20:00 PST, strictly after
        self.assertEqual(nx("0 8 * * *", "2026-07-01T00:00"), "2026-07-01T15:00:00Z")      # PDT
        self.assertEqual(nx("*/15 * * * *", "2026-12-05T10:07", "UTC"), "2026-12-05T10:15:00Z")
        self.assertEqual(nx("0 9 * * 1-5", "2026-12-05T12:00", "UTC"), "2026-12-07T09:00:00Z")  # Sat → Mon
        self.assertEqual(nx("0 0 29 2 *", "2026-03-01T00:00", "UTC"), "2028-02-29T00:00:00Z")
        self.assertEqual(nx("@daily", "2026-12-05T10:00", "UTC"), "2026-12-06T00:00:00Z")
        self.assertEqual(nx("30 2 * * *", "2026-03-08T09:00"), "2026-03-08T10:00:00Z")      # 2:30 doesn't exist: runs at 3:00 PDT
        self.assertEqual(nx("30 2 * * *", "2026-03-08T10:00"), "2026-03-09T09:30:00Z")
        self.assertEqual(nx("*/30 * * * *", "2026-03-08T09:45"), "2026-03-08T10:00:00Z")    # no duplicate at the gap's end
        self.assertEqual(nx("*/30 * * * *", "2026-03-08T10:00"), "2026-03-08T10:30:00Z")
        self.assertEqual(nx("0 0 */2 * 1", "2026-12-05T12:00", "UTC"), "2026-12-07T00:00:00Z")  # */2 day = unrestricted: Mondays
        for bad in ("0 8 * *", "61 * * * *", "* * * * 9", "*/0 * * * *", "x * * * *"):
            with self.assertRaises(ValueError):
                self.bl["parse_cron"](bad)

    def test_tick_fires_once_and_advances(self):
        self.add()
        tick = lambda at: self.bl["schedule_tick"](self.c, "test", utc(at))
        self.assertEqual(tick("2026-12-05T15:59"), [])
        done = tick("2026-12-05T16:00")
        self.assertEqual(done, [("P", "fired P-1")])
        t = self.c.execute("SELECT * FROM tickets WHERE key='P-1'").fetchone()
        meta = json.loads(t["meta"])
        self.assertEqual((meta["schedule"], meta["run_at"], meta["trigger"], meta["review"]), ("P", "2026-12-05T16:00:00Z", "cron", "self"))
        self.assertEqual(t["title"], "Pulse · Dec 5, 8:00 AM")
        self.assertEqual(self.c.execute("SELECT next_at FROM schedules").fetchone()[0], "2026-12-06T04:00:00Z")
        # the next slot while P-1 is still open: skipped (overlap skip), next one scheduled
        self.assertIn("still open", tick("2026-12-06T04:00")[0][1])
        self.c.execute("UPDATE tickets SET state='done' WHERE key='P-1'")
        self.assertEqual(tick("2026-12-06T16:01"), [("P", "fired P-2")])

    def test_catch_up_and_overlap_queue(self):
        self.add(overlap="queue")
        # asleep for 3h past the slot: one late run; asleep 2 days: skipped
        self.assertEqual(self.bl["schedule_tick"](self.c, "t", utc("2026-12-05T19:00")), [("P", "fired P-1")])
        self.assertEqual(self.c.execute("SELECT next_at FROM schedules").fetchone()[0], "2026-12-06T04:00:00Z")
        self.c.execute("UPDATE schedules SET next_at='2026-12-06T04:00:00Z'")
        self.assertIn("missed by 7.0h", self.bl["schedule_tick"](self.c, "t", utc("2026-12-08T11:00"))[0][1])  # newest slot 12-07 20:00 PST
        self.assertEqual(self.c.execute("SELECT next_at FROM schedules").fetchone()[0], "2026-12-08T16:00:00Z")
        self.assertEqual(self.bl["schedule_tick"](self.c, "t", utc("2026-12-08T16:00")), [("P", "fired P-2")])  # P-1 open, queue

    def test_long_sleep_runs_the_newest_missed_slot(self):
        self.add()   # next_at 12-05 08:00 PST; asleep until 12-06 09:00 PST: the 12-06 08:00 slot runs (1h late)
        self.assertEqual(self.bl["schedule_tick"](self.c, "t", utc("2026-12-06T17:00")), [("P", "fired P-1")])
        self.assertEqual(json.loads(self.c.execute("SELECT meta FROM tickets WHERE key='P-1'").fetchone()[0])["run_at"], "2026-12-06T16:00:00Z")

    def test_project_not_executing_skips_without_reviving(self):
        self.add()
        self.c.execute("UPDATE projects SET status='archived' WHERE key='P'")
        self.assertIn("archived", self.bl["schedule_tick"](self.c, "t", utc("2026-12-05T16:00"))[0][1])
        self.assertEqual(self.c.execute("SELECT count(*) FROM tickets").fetchone()[0], 0)
        self.assertEqual(self.c.execute("SELECT status FROM projects").fetchone()[0], "archived")

    def test_tickets_filed_by_a_run_are_not_runs(self):
        self.add()
        self.c.execute("INSERT INTO tickets(key,project,title,state,created,updated) VALUES('P-9','P','follow-up','todo','x','x')")
        self.assertEqual(self.bl["schedule_tick"](self.c, "t", utc("2026-12-05T16:00")), [("P", "fired P-1")])

    def test_broken_schedule_switches_off(self):
        self.add(cron="nonsense")
        done = self.bl["schedule_tick"](self.c, "t", utc("2026-12-05T16:00"))
        self.assertTrue(done[0][1].startswith("error"))
        s = self.c.execute("SELECT enabled, meta FROM schedules").fetchone()
        self.assertEqual(s["enabled"], 0)
        self.assertIn("cron", json.loads(s["meta"])["error"])

    def test_prompt_carries_previous_output(self):
        self.add()
        bl = self.bl
        k1 = bl["fire_schedule"](self.c, self.c.execute("SELECT * FROM schedules").fetchone(), "manual")
        m = json.loads(self.c.execute("SELECT meta FROM tickets WHERE key=?", (k1,)).fetchone()[0])
        m["output"] = {"md": "# Last time\n42 users", "url": "https://arti.example/s/x"}
        self.c.execute("UPDATE tickets SET state='done', result='42 users', meta=? WHERE key=?", (json.dumps(m), k1))
        k2 = bl["fire_schedule"](self.c, self.c.execute("SELECT * FROM schedules").fetchone(), "cron", "2026-12-05T16:00:00Z")
        p = bl["build_prompt"](self.c, self.c.execute("SELECT * FROM tickets WHERE key=?", (k2,)).fetchone())
        self.assertIn("## Scheduled run", p)
        self.assertIn("42 users", p)
        self.assertIn("https://arti.example/s/x", p)
        self.assertIn(f"bl output {k2} --md", p)

    def test_check_skips_when_nothing_changed(self):
        """MC-COST-LAB-6: a pre-check exiting 10 skips the run (no ticket, next slot advances); exit 0 fires and the
        run's prompt shows what the check printed; any other exit (1 = a crash) or a timeout fails open and fires."""
        self.add(cron="20 * * * *")
        bl, c = self.bl, self.c
        def set_check(cmd):
            m = json.loads(c.execute("SELECT meta FROM schedules").fetchone()[0]); m["check"] = cmd
            c.execute("UPDATE schedules SET meta=?", (json.dumps(m),))
        def tick(at):
            checks = bl["due_schedule_checks"](c, utc(at))
            return bl["schedule_tick"](c, "test", utc(at), checks=checks)
        set_check("echo 'pending: []'; exit 10")
        done = tick("2026-12-05T16:00")
        self.assertEqual(len(done), 1)
        self.assertIn("its check found nothing to do (pending: [])", done[0][1])
        self.assertEqual(c.execute("SELECT count(*) FROM tickets").fetchone()[0], 0)
        self.assertEqual(c.execute("SELECT next_at FROM schedules").fetchone()[0], "2026-12-05T16:20:00Z")
        set_check("echo '1 new request: MC-5X34V3'")
        self.assertEqual(tick("2026-12-05T16:20"), [("P", "fired P-1")])
        t = c.execute("SELECT * FROM tickets WHERE key='P-1'").fetchone()
        self.assertIn("1 new request: MC-5X34V3", bl["build_prompt"](c, t))
        c.execute("UPDATE tickets SET state='done'")
        set_check("python3 -c 'raise SystemExit(1)'")
        self.assertEqual(tick("2026-12-05T17:20"), [("P", "fired P-2")])
        self.assertIn("exited 1", json.loads(c.execute("SELECT meta FROM tickets WHERE key='P-2'").fetchone()[0])["check_output"])
        # no checks passed (an old caller): fires as before
        c.execute("UPDATE tickets SET state='done'")
        set_check("exit 10")
        self.assertEqual(bl["schedule_tick"](c, "test", utc("2026-12-05T18:20")), [("P", "fired P-3")])

    def test_check_timeout_fails_open(self):
        self.add()
        bl = self.bl
        bl["run_schedule_check"].__globals__["SCHEDULE_CHECK_TIMEOUT"] = 1
        self.addCleanup(lambda: bl["run_schedule_check"].__globals__.__setitem__("SCHEDULE_CHECK_TIMEOUT", 60))
        self.c.execute("UPDATE schedules SET meta=?", (json.dumps({"check": "sleep 5; exit 10"}),))
        fire, note = bl["run_schedule_check"](self.c.execute("SELECT * FROM schedules").fetchone())
        self.assertTrue(fire)
        self.assertIn("timed out", note)


if __name__ == "__main__":
    unittest.main()
