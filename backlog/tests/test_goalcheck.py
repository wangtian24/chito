"""Goal checker (CHITO-18): verdict comments, shadow mode, the nudge budget, the per-ticket limit, the daemon's recheck
push to the finishing session, and the restore when a recheck ends without a report. A fake `claude` stands in for Sonnet
(p 0.9 when the ticket body says UNMET-DEMO, else 0.1) and for the resumed worker session.
Run: python3 -m unittest discover backlog/tests"""
import json
import os
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
BL = str(BIN / "bl")
FAKE = r'''#!/usr/bin/env python3
import json, os, subprocess, sys
args = sys.argv[1:]
with open(os.environ["FAKE_LOG"], "a") as f:
    f.write(json.dumps(args) + "\n")
prompt = args[args.index("-p") + 1]
if "--resume" in args:
    if os.environ.get("FAKE_RECHECK", "fix") == "fix":
        subprocess.run(["bl", "done", os.environ["BL_TICKET"], "-m", "RECHECK: fixed: added the demo test. Merged."], check=True)
    sys.exit(0)
p = 0.9 if "UNMET-DEMO" in prompt else 0.1
print(json.dumps({"p_unfinished": p, "unmet": ["Done when: a demo test - the report names no test"] if p >= 0.5 else [],
                  "reason": "demo verdict"}))
'''


class GoalCheckTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = Path(self.tmp.name)
        self.db = str(d / "t.db")
        (d / "fakebin").mkdir()
        fake = d / "fakebin" / "claude"
        fake.write_text(FAKE); fake.chmod(0o755)
        self.projects = d / "claude-projects"
        self.wt = d / "wt"; self.wt.mkdir()
        self.env = {**os.environ, "BL_HOME": self.tmp.name, "BL_DB": self.db, "BL_AGENT": "test", "FAKE_LOG": str(d / "calls.log"),
                    "BL_CLAUDE_PROJECTS": str(self.projects), "PATH": f"{d / 'fakebin'}:{BIN}:{os.environ['PATH']}"}
        for k in ("BL_TICKET", "CLAUDE_CODE_SESSION_ID", "BL_IN_ORCH", "BL_DAEMON"):
            self.env.pop(k, None)
        self.bl("project", "add", "P", "P")
        self.bl("project", "start", "P")
        for k, v in (("tldr_backfill", "false"), ("wrapup_reports", "false"), ("brief_humans", "false"), ("poll_seconds", "1"), ("review", '"self"'),
                     ("goal_check_since", '"2000-01-01T00:00:00Z"')):
            self.bl("config", "global", k, v)

    def bl(self, *args, ok=True, env=None):
        r = subprocess.run([sys.executable, BL, *args], env={**self.env, **(env or {})}, capture_output=True, text=True)
        if ok and r.returncode:
            self.fail(f"bl {' '.join(args)} failed: {r.stderr}")
        return r.stdout.strip()

    def finish(self, title, body, sid="sess-1"):
        """A ticket a worker (session sid, worktree self.wt) claimed and called done, with its transcript on disk."""
        key = self.bl("add", "P", title, "-b", body).split()[0]
        self.bl("claim", "P", key, env={"BL_AGENT": "daemon:1:1"})
        c = sqlite3.connect(self.db)
        c.execute("INSERT INTO events(ticket,project,kind,actor,body,data,at) VALUES(?, 'P', 'spawn', 'daemon:1:1', 'started', ?, ?)",
                  (key, json.dumps({"cwd": str(self.wt), "log": str(Path(self.tmp.name) / f"{key}.log"), "harness": "claude"}),
                   "2026-01-01T00:00:00Z"))
        c.commit(); c.close()
        Path(self.tmp.name, f"{key}.log").write_text("All done. Merged the PR.\n")
        slug = "".join(ch if ch.isalnum() else "-" for ch in str(self.wt.resolve()))
        (self.projects / slug).mkdir(parents=True, exist_ok=True)
        (self.projects / slug / f"{sid}.jsonl").write_text("{}\n")
        self.bl("done", key, "-m", "Merged. Everything works.", "--final",
                env={"BL_AGENT": "daemon:1:1", "CLAUDE_CODE_SESSION_ID": sid})
        return key

    def checks(self, key):
        return json.loads(self.bl("goal", "ls", key, "--json"))

    def comments(self, key):
        return [e["body"] for e in json.loads(self.bl("show", key, "--json"))["events"] if e["kind"] == "comment"]

    def test_shadow_logs_verdict_and_never_nudges(self):
        k = self.finish("flagged", "Goal: x. Done when: UNMET-DEMO a demo test.")
        out = self.bl("goal", "check", k)
        self.assertTrue(out.startswith("unmet p=0.9 → shadow"), out)
        self.assertIn("Action: none (shadow mode", self.comments(k)[-1])
        ok = self.finish("clean", "Goal: y. Done when: it works.", sid="sess-2")
        self.assertTrue(self.bl("goal", "check", ok).startswith("met p=0.1 → none"))
        self.assertIn("goal met", self.comments(ok)[-1])

    def test_budget_zero_comments_but_does_not_nudge(self):
        self.bl("config", "global", "goal_check", "on")
        self.bl("config", "global", "goal_nudge_rate", "0")
        k = self.finish("flagged", "Done when: UNMET-DEMO a demo test.")
        self.assertIn("→ skipped: budget", self.bl("goal", "check", k))
        self.assertIn("Action: skipped: budget.", self.comments(k)[-1])
        self.assertEqual(json.loads(self.bl("show", k, "--json"))["state"], "done")
        self.assertIn("0 / 0 allowed (0 per ticket, 1 finished)", self.bl("goal", "status"))

    def test_evergreen_needs_clear_failure(self):
        self.bl("config", "global", "goal_check", "on")
        self.bl("config", "global", "goal_nudge_rate", "1")
        c = sqlite3.connect(self.db); c.execute("UPDATE projects SET evergreen=1 WHERE key='P'"); c.commit(); c.close()
        k = self.finish("ops run", "Done when: UNMET-DEMO.")
        self.assertIn("→ skipped: evergreen", self.bl("goal", "check", k))   # p 0.9 < 0.95

    def run_daemon(self, until, timeout=40, env=None):
        pr = subprocess.Popen([sys.executable, BL, "daemon", "run"], env={**self.env, **(env or {})}, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, text=True, start_new_session=True)
        try:
            t0 = time.time()
            while time.time() - t0 < timeout:
                if until():
                    return
                time.sleep(0.5)
            raise AssertionError("daemon did not get there in time")
        finally:
            os.killpg(pr.pid, signal.SIGTERM)
            out = pr.communicate(timeout=20)[0]
            if sys.exc_info()[0]:   # failing: show what the daemon did
                print(out[-3000:], sqlite3.connect(self.db).execute("SELECT kind, target, action, outcome FROM goal_checks").fetchall())

    def test_daemon_nudges_once_then_limit_and_clean_ticket_gets_none(self):
        self.bl("config", "global", "goal_check", "on")
        self.bl("config", "global", "goal_nudge_rate", "1")
        bad = self.finish("flagged", "Done when: UNMET-DEMO a demo test.")
        good = self.finish("clean", "Done when: it works.", sid="sess-2")
        # first check -> nudge -> resumed session says RECHECK: fixed -> second check records the outcome, limit reached
        self.run_daemon(lambda: len(self.checks(bad)) >= 2 and len(self.checks(good)) >= 1)
        first, second = sorted(self.checks(bad), key=lambda r: r["id"])
        self.assertEqual((first["action"], first["outcome"]), ("nudged", "right"))
        self.assertEqual(second["action"], "skipped: limit")
        self.assertEqual(self.checks(good)[0]["action"], "none")
        calls = [json.loads(l) for l in Path(self.env["FAKE_LOG"]).read_text().splitlines()]
        resumes = [a for a in calls if "--resume" in a]
        self.assertEqual(len(resumes), 1)
        self.assertEqual(resumes[0][resumes[0].index("--resume") + 1], "sess-1")
        push = resumes[0][resumes[0].index("-p") + 1]
        self.assertIn("Done when: a demo test", push)
        t = json.loads(self.bl("show", bad, "--json"))
        self.assertEqual(t["state"], "done")
        self.assertTrue(t["result"].startswith("RECHECK: fixed"))
        bodies = [e["body"] for e in t["events"]]
        self.assertTrue(any("goal check nudge (resuming session sess-1" in b for b in bodies))
        self.assertTrue(any("nudging the worker session to recheck" in b for b in bodies))
        self.assertTrue(any("Action: skipped: limit." in b for b in bodies))

    def test_recheck_without_report_goes_back_to_done(self):
        self.bl("config", "global", "goal_check", "on")
        self.bl("config", "global", "goal_nudge_rate", "1")
        bad = self.finish("flagged", "Done when: UNMET-DEMO a demo test.")
        self.run_daemon(lambda: any(r["outcome"] == "no answer" for r in self.checks(bad)), env={"FAKE_RECHECK": "silent"})
        t = json.loads(self.bl("show", bad, "--json"))
        self.assertEqual((t["state"], t["result"]), ("done", "Merged. Everything works."))
        self.assertTrue(any("recheck ended without a report" in e["body"] for e in t["events"]))
        self.assertEqual(len(self.checks(bad)), 1)   # restored to its old finish: not checked again

    def test_recheck_session_own_release_takes_the_normal_path(self):
        k = self.finish("flagged", "Done when: UNMET-DEMO.")
        c = sqlite3.connect(self.db)
        meta = json.dumps({"goal_nudge": {"check": 1, "agent": "daemon:9:9", "finished": "2026-01-01T00:00:00Z"}})
        for key in (k, self.finish("other", "Done when: UNMET-DEMO.", sid="sess-2")):
            c.execute("UPDATE tickets SET state='in_progress', claimed_by='daemon:9:9', lease_until='2099-01-01T00:00:00Z', meta=? WHERE key=?", (meta, key))
        c.commit(); c.close()
        self.bl("release", k, "--reason", "fix PR waits on red main", env={"BL_AGENT": "daemon:9:9"})
        t = json.loads(self.bl("show", k, "--json"))
        self.assertEqual(t["state"], "todo")                 # its own release: not put back to done
        self.assertNotIn("goal_nudge", t["meta"])
        self.bl("release", "P-2", "--force")                  # anyone else (daemon, reaper): back to done as it was
        other = json.loads(self.bl("show", "P-2", "--json"))
        self.assertEqual((other["state"], other["finished"]), ("done", "2026-01-01T00:00:00Z"))

    def test_milestone_check_does_not_nudge_when_its_ticket_was_nudged(self):
        self.bl("config", "global", "goal_check", "on")
        self.bl("config", "global", "goal_nudge_rate", "1")
        self.bl("milestone", "add", "P", "M", "-b", "UNMET-DEMO milestone goal", "--showcase", "none")
        k = self.finish("flagged", "Done when: UNMET-DEMO.")
        c = sqlite3.connect(self.db); c.execute("UPDATE tickets SET milestone='P-M1' WHERE key=?", (k,)); c.commit(); c.close()
        self.assertIn("→ nudge-pending", self.bl("goal", "check", k))
        self.assertIn(f"→ skipped: {k} was nudged", self.bl("goal", "milestone", "P-M1"))


if __name__ == "__main__":
    unittest.main()
