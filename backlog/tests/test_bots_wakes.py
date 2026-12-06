"""Event wakes (CHITO-BOTS-15): team events (milestone showcased, ticket failed twice, human ticket unblocked) land as
quiet FYI rows in the owning head's inbox next to wrap-ups; a head whose unread rows are all quiet gets one batched
digest turn at most every bot_wake_minutes, and bot_wakes=false turns that off (fake claude).
Run: python3 -m unittest discover backlog/tests"""
import json
import sqlite3
import unittest

import test_bots_heads as H


class WakesTest(unittest.TestCase):
    setUp = H.HeadsTest.setUp
    run_ = H.HeadsTest.run_
    bl = H.HeadsTest.bl
    bot = H.HeadsTest.bot
    rows = H.HeadsTest.rows
    calls = H.HeadsTest.calls
    finish = H.HeadsTest.finish

    def turns(self):
        return [c for c in self.calls() if c["bl_inbox"]]

    def prompt_of(self, turn):
        return turn["argv"][turn["argv"].index("-p") + 1]

    def age_last_wake(self, minutes):
        with sqlite3.connect(self.env["BL_DB"]) as c:
            m = json.loads(c.execute("SELECT meta FROM bots WHERE name='growth'").fetchone()[0] or "{}")
            self.assertIn("event_wake_at", m)
            c.execute("UPDATE bots SET meta=json_set(meta, '$.event_wake_at', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)) "
                      "WHERE name='growth'", (f"-{minutes} minutes",))

    def test_batched_at_most_once_per_window(self):
        for t in ("Blog post", "Share card"):
            self.bl("add", "APP", t)
        self.finish("APP-1")
        self.finish("APP-2")
        self.assertIn("growth: resume (events)", self.bot("wake", "--due"))
        turns = self.turns()
        self.assertEqual(len(turns), 1)                 # both rows in one turn
        self.assertEqual(turns[0]["bl_inbox"], "1,2")
        p = self.prompt_of(turns[0])
        self.assertIn("Team digest: 2 events", p)
        self.assertIn("[bot inbox #1 from worker:APP-1, ticket APP-1, FYI]", p)
        self.assertIn("--assignee human", p)
        self.assertIn("bl set KEY assignee=human", p)   # an existing ticket can be prepared too (CHITO-BOTS-21)
        argv = turns[0]["argv"]
        self.assertIn("Bash(bl set:*)", argv[argv.index("--allowedTools") + 1].split(","))
        self.assertTrue(all(r["read_at"] and r["reply"] is None for r in self.rows("growth")))

        self.bl("add", "APP", "Pricing page")           # APP-3: within the hour, it waits
        self.finish("APP-3")
        self.assertIn("(nothing waiting)", self.bot("wake", "--due"))
        self.assertEqual(len(self.turns()), 1)
        self.age_last_wake(59)
        self.assertIn("(nothing waiting)", self.bot("wake", "--due"))
        self.age_last_wake(61)
        self.assertIn("growth: resume (events)", self.bot("wake", "--due"))
        self.assertEqual([t["bl_inbox"] for t in self.turns()], ["1,2", "3"])
        self.assertIn("Team digest: 1 event since", self.prompt_of(self.turns()[1]))

    def test_window_setting(self):
        self.bl("config", "global", "bot_wake_minutes", "5")
        self.bl("add", "APP", "A")
        self.bl("add", "APP", "B")
        self.finish("APP-1")
        self.bot("wake", "--due")
        self.finish("APP-2")
        self.age_last_wake(6)
        self.assertIn("growth: resume (events)", self.bot("wake", "--due"))
        self.assertEqual(len(self.turns()), 2)

    def test_off_switch(self):
        self.bl("config", "global", "bot_wakes", "false")
        self.bl("add", "APP", "Blog post")
        self.finish("APP-1")
        self.assertIn("(nothing waiting)", self.bot("wake", "--due"))
        self.assertEqual(self.calls(), [])
        self.bot("ask", "growth", "How are sign-ups?", "--no-wake")   # a real ask still wakes it, FYI rides along
        self.assertIn("growth: resume", self.bot("wake", "--due"))
        self.assertEqual(self.turns()[0]["bl_inbox"], "1,2")
        self.bl("config", "global", "bot_wakes", "true")
        self.bl("add", "APP", "Share card")
        self.finish("APP-2")
        self.assertIn("(nothing waiting)", self.bot("wake", "--due"))   # the ask's wake took FYI rows: window restarted
        self.age_last_wake(61)
        self.assertIn("growth: resume (events)", self.bot("wake", "--due"))

    def test_failed_digest_waits_a_window(self):
        self.bl("add", "APP", "Blog post")
        self.finish("APP-1")
        r = self.run_(H.BOT, "wake", "--due", ok=False, env={"FAKE_FAIL": "1"})
        self.assertIn("growth: failed (events)", r.stdout)
        self.assertIsNone(self.rows("growth")[0]["read_at"])   # back to unread
        with sqlite3.connect(self.env["BL_DB"]) as c:   # past the 10-minute failure back-off
            c.execute("UPDATE bots SET meta=json_set(meta, '$.inbox_failed', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-11 minutes')) WHERE name='growth'")
        self.assertIn("(nothing waiting)", self.bot("wake", "--due"))   # still inside the hour
        self.age_last_wake(61)
        self.assertIn("growth: resume (events)", self.bot("wake", "--due"))

    def test_events_land_as_fyi_rows(self):
        self.bl("config", "global", "bot_wakes", "false")
        # ticket failed twice (max 3 attempts: back to todo after the second)
        self.bl("add", "APP", "Flaky")                  # APP-1
        self.bl("set", "APP-1", "max_attempts=3")
        self.finish("APP-1", how="fail", msg="flake")   # first failure: nothing
        self.finish("APP-1", how="fail", msg="flake again")
        # human ticket unblocked when its last blocker is done
        self.bl("add", "APP", "Build it")               # APP-2
        self.bl("add", "APP", "Other blocker")          # APP-3
        self.bl("add", "APP", "Approve the copy", "--assignee", "human", "--after", "APP-2,APP-3")  # APP-4
        self.finish("APP-2")                            # APP-3 still open: not yet
        self.assertFalse([r for r in self.rows("growth") if r["ticket"] == "APP-4"])
        self.finish("APP-3")
        self.bl("move", "APP-3", "todo")                # reopened and done again: said once while unread
        self.finish("APP-3")
        # milestone showcased
        self.bl("milestone", "add", "APP", "Launch")    # APP-M1 + its showcase ticket APP-5
        self.bl("add", "APP", "Launch work", "--milestone", "APP-M1")   # APP-6
        self.finish("APP-6")
        self.bl("milestone", "showcase", "APP-M1", "--kind", "link", "--url", "http://x", "--note", "shown")
        self.finish("APP-5", msg="shown")
        ev = [(r["ticket"], r["body"].splitlines()[0]) for r in self.rows("growth") if r["from_actor"] == "event"]
        self.assertEqual(ev, [
            ("APP-1", "APP-1 failed 2 times and goes back to todo: Flaky"),
            ("APP-4", "Human ticket APP-4 is unblocked and waits on the owner: Approve the copy"),
            (None, "Milestone APP-M1 is showcased and waits on the owner's accept: Launch"),
        ])
        self.assertTrue(all(r["quiet"] == 1 for r in self.rows("growth")))
        self.assertEqual(self.calls(), [])


if __name__ == "__main__":
    unittest.main()
