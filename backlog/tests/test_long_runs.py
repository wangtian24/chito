"""Long runs (CHITO-47): a run past long_run_minutes puts ONE quiet FYI row in the owning head's inbox, whatever restarts in
between; a resumed ticket is a new run; nothing about the ticket or its worker changes.
Run: python3 -m unittest discover backlog/tests"""
import json
import sqlite3
import time
import unittest
from pathlib import Path

import test_bots_heads as H
from test_bots_inbox import BL

# One check in a fresh process, as a (re)started daemon would do it.
CHECK = """import sys, json, importlib.util as u
from importlib.machinery import SourceFileLoader as L
sys.path.insert(0, sys.argv[1].rsplit('/', 1)[0])
s = u.spec_from_loader('bl', L('bl', sys.argv[1])); m = u.module_from_spec(s); s.loader.exec_module(m)
print(json.dumps(m.longruns.check(m.connect(), 'daemon:1')))"""
AG = "daemon:1:1"
SID = "11111111-2222-3333-4444-555555555555"


class LongRunsTest(unittest.TestCase):
    run_ = H.HeadsTest.run_
    bl = H.HeadsTest.bl
    bot = H.HeadsTest.bot
    rows = H.HeadsTest.rows
    calls = H.HeadsTest.calls

    def setUp(self):
        H.HeadsTest.setUp(self)
        self.home = self.d / "claude-home"
        self.env.update(BL_CLAUDE_HOME=str(self.home))
        script = self.d / "check.py"
        script.write_text(CHECK)
        self.script = str(script)
        self.bl("config", "global", "accounts", '[{"name": "main", "dir": ""}]')
        self.bl("add", "APP", "Slow suites")

    def check(self):
        return json.loads(self.run_(self.script, BL))

    def sql(self, q, *a):
        with sqlite3.connect(self.env["BL_DB"]) as c:
            c.row_factory = sqlite3.Row
            return c.execute(q, a).fetchall()

    def start(self, key="APP-1", minutes=0, kind="spawn", agent=AG, **data):
        self.sql("UPDATE tickets SET state='in_progress', claimed_by=?, attempts=attempts+1 WHERE key=?", agent, key)
        self.sql("INSERT INTO events(ticket,project,kind,actor,body,data,at) VALUES(?,?,?,?,'',?,strftime('%Y-%m-%dT%H:%M:%SZ','now',?))",
                 key, key.rsplit("-", 1)[0], kind, agent, json.dumps({"harness": "claude", "session": SID, **data}), f"-{minutes} minutes")

    def test_one_note_per_run(self):
        self.start(minutes=119)
        self.assertEqual(self.check(), [])
        self.sql("UPDATE events SET at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-125 minutes') WHERE kind='spawn'")
        before = dict(self.sql("SELECT * FROM tickets WHERE key='APP-1'")[0])
        self.assertEqual(self.check(), ["APP-1"])
        for _ in range(3):                       # later ticks and daemon restarts
            self.assertEqual(self.check(), [])
        rows = self.rows()
        self.assertEqual([(r["to_bot"], r["from_actor"], r["ticket"], r["quiet"]) for r in rows], [("growth", "event", "APP-1", 1)])
        self.assertIn("APP-1 has been running for 2h 5m: Slow suites", rows[0]["body"])
        self.assertEqual(dict(self.sql("SELECT * FROM tickets WHERE key='APP-1'")[0]), before)   # the run is untouched
        self.assertEqual(self.calls(), [])       # quiet: nobody is woken by it
        self.assertEqual(self.sql("SELECT count(*) n FROM bot_posts")[0]["n"], 0)

    def test_still_one_after_it_was_read(self):
        self.start(minutes=130)
        self.check()
        self.sql("UPDATE inbox SET read_at='2026-01-01T00:00:00Z'")
        self.assertEqual(self.check(), [])

    def test_a_resumed_ticket_is_a_new_run(self):
        self.start(minutes=300)
        self.assertEqual(self.check(), ["APP-1"])
        self.start(minutes=10, resumed=SID)
        self.assertEqual(self.check(), [])       # its own clock
        self.sql("UPDATE events SET at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-121 minutes') WHERE id=(SELECT max(id) FROM events WHERE kind='spawn')")
        self.assertEqual(self.check(), ["APP-1"])
        self.assertEqual(self.check(), [])
        self.assertEqual(len(self.rows()), 2)

    def test_a_new_claim_does_not_inherit_the_old_spawn(self):
        self.start(minutes=300)
        self.start(minutes=1, kind="claim", agent="cc:abcd1234")
        self.assertEqual(self.check(), [])

    def test_threshold_setting(self):
        self.start(minutes=200)
        self.bl("config", "APP", "long_run_minutes", "240")
        self.assertEqual(self.check(), [])
        self.bl("config", "APP", "long_run_minutes", "0")      # off
        self.assertEqual(self.check(), [])
        self.bl("config", "APP", "long_run_minutes", "180")
        self.assertEqual(self.check(), ["APP-1"])

    def test_finished_or_headless_gets_none(self):
        self.start(minutes=200)
        self.sql("UPDATE tickets SET state='done' WHERE key='APP-1'")
        self.bl("add", "LONE", "Orphan")
        self.start("LONE-1", minutes=200)
        self.assertEqual(self.check(), [])
        self.assertEqual(self.rows(), [])

    def test_last_activity(self):
        t = self.home / "projects" / "-work" / f"{SID}.jsonl"
        sub = t.parent / SID / "subagents" / "agent-1.jsonl"
        sub.parent.mkdir(parents=True)
        t.write_text("{}\n")
        sub.write_text("{}\n")
        import os
        os.utime(t, (time.time() - 3000,) * 2)
        os.utime(sub, (time.time() - 420,) * 2)   # a busy subagent counts as activity
        self.start(minutes=150)
        self.sql("INSERT INTO events(ticket,project,kind,actor,body,at) VALUES('APP-1','APP','comment',?,'suites 3/5 green',strftime('%Y-%m-%dT%H:%M:%SZ','now','-30 minutes'))", AG)
        self.check()
        body = self.rows()[0]["body"]
        self.assertIn("its session last wrote 7m ago; last note 30m ago: suites 3/5 green", body)
        self.assertIn("It is stopped at 2h 0m.", body)   # the scratch default; 8h on the owner's machine

    def test_daemon_status_shows_run_time(self):
        self.start(minutes=125)
        self.assertIn("running 2h 5m LONG", self.bl("daemon", "status"))
        r = json.loads(self.bl("daemon", "status", "--json"))["in_progress"][0]
        self.assertEqual((r["run_minutes"], r["long"]), (125, True))


if __name__ == "__main__":
    unittest.main()
