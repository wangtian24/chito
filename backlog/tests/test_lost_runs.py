"""CHITO-34: a run lost to a usage limit, a dead worker or an expired lease is picked up again in its earlier
session (claude --resume) in the same worktree; without one, the fresh worker gets the branch state; claims hold
when every account is near its limit; a project pause is recorded as a pause, not a worker exit."""
import json
import os
import re
import runpy
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch


class LostRunsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        keep = ("BL_HOME", "BL_DB", "HOME", "BL_CLAUDE_HOME", "CLAUDE_CODE_SESSION_ID", "BL_SESSION_ID")
        old = {k: os.environ.get(k) for k in keep}
        self.addCleanup(lambda: [os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v) for k, v in old.items()])
        for k in ("BL_CLAUDE_HOME", "CLAUDE_CODE_SESSION_ID", "BL_SESSION_ID"):
            os.environ.pop(k, None)
        os.environ["BL_HOME"] = self.tmp.name
        os.environ["BL_DB"] = str(Path(self.tmp.name) / "backlog.db")
        self.home = Path(self.tmp.name) / "home"
        os.environ["HOME"] = str(self.home)
        self.bl = runpy.run_path(str(Path(__file__).parents[1] / "bin" / "bl"))
        self.c = self.bl["connect"]()
        self.addCleanup(self.c.close)
        self.c.execute("INSERT INTO projects(key,name,status,executor,created,updated) VALUES('A','A','executing','daemon','x','x')")
        self.c.execute("INSERT INTO tickets(key,project,title,state,created,updated) VALUES('A-1','A','task','todo','x','x')")
        self.c.execute("INSERT OR REPLACE INTO settings VALUES('global','daemon_enabled','true')")
        self.wt = Path(self.tmp.name) / "wt"
        self.wt.mkdir()
        self.slug = re.sub(r"[^A-Za-z0-9]", "-", str(self.wt.resolve()))

    # ---- helpers
    def t(self):
        return self.c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone()

    def transcript(self, sid):
        d = self.home / ".claude" / "projects" / self.slug
        d.mkdir(parents=True, exist_ok=True)
        (d / f"{sid}.jsonl").write_text("{}")

    def claim(self, agent):
        t, why = self.bl["claim"](self.c, "A", "A-1", agent=agent, mode="daemon")
        self.assertIsNotNone(t, why)
        return t

    def worker_writes(self, agent, sid):
        """The worker's session writes a progress note (bl comment), tagged with its session id."""
        with patch.dict(os.environ, {"CLAUDE_CODE_SESSION_ID": sid}):
            with self.bl["tx"](self.c):
                self.bl["event"](self.c, "comment", "A-1", body="progress: half done", actor=agent)

    def spawn(self, agent):
        """spawn_worker with Popen stubbed: returns (argv, spawn event data)."""
        seen = {}

        class P:
            pid = 4242
            def __init__(self, cmd, **kw): seen["cmd"], seen["cwd"] = cmd, kw.get("cwd")
        g = self.bl["spawn_worker"].__globals__
        sp = type("sp", (), {"Popen": P, "STDOUT": subprocess.STDOUT, "run": staticmethod(subprocess.run)})   # git still runs
        with patch.dict(g, worktree_for=lambda c, t: str(self.wt), subprocess=sp):
            got = self.bl["spawn_worker"](self.c, self.t(), agent, "daemon:1")
        self.assertIsNotNone(got)
        got[1].close()
        data = json.loads(self.c.execute("SELECT data FROM events WHERE kind='spawn' ORDER BY id DESC LIMIT 1").fetchone()[0])
        self.assertEqual(seen["cwd"], str(self.wt))
        return seen["cmd"], data

    def lose(self, cause, agent):
        """Interrupt the running attempt the way the daemon does for each cause."""
        bl, c = self.bl, self.c
        with bl["tx"](c):
            if cause == "quota":
                bl["release_ticket"](c, self.t(), "usage limit; retry after 2026-12-12T22:50:00Z", count_failure=False, actor="daemon:1")
            elif cause == "worker exited":
                bl["release_ticket"](c, self.t(), "worker exited (143) without reporting", count_failure=True, actor="daemon:1")
            elif cause == "lease expired":
                c.execute("UPDATE tickets SET lease_until='2000-01-01T00:00:00Z' WHERE key='A-1'")
                bl["reap"](c)
        self.assertEqual(self.t()["state"], "todo")

    # ---- each cause resumes the earlier session in the same worktree
    def test_each_cause_resumes_the_earlier_session(self):
        for i, cause in enumerate(["quota", "worker exited", "lease expired"]):
            with self.subTest(cause=cause):
                sid = f"sess-{i}"
                self.transcript(sid)
                self.claim(f"daemon:1:{10 * i + 1}")
                self.worker_writes(f"daemon:1:{10 * i + 1}", sid)
                self.lose(cause, f"daemon:1:{10 * i + 1}")
                self.claim(f"daemon:1:{10 * i + 2}")
                cmd, data = self.spawn(f"daemon:1:{10 * i + 2}")
                self.assertEqual(cmd[:3], ["claude", "--resume", sid])
                self.assertEqual(data["resumed"], sid)
                prompt = cmd[cmd.index("-p") + 1]
                self.assertIn("resuming backlog ticket A-1", prompt)
                self.assertIn({"quota": "usage limit", "worker exited": "worker exited", "lease expired": "lease expired"}[cause], prompt)
                # the resumed run finishes, so the next cause starts from a clean slate
                with self.bl["tx"](self.c):
                    self.bl["release_ticket"](self.c, self.t(), "released", actor=f"daemon:1:{10 * i + 2}")
                    self.c.execute("INSERT INTO events(ticket,project,kind,actor,body,at) VALUES('A-1','A','state','x','in_progress → done: ok','z')")

    def test_resumed_run_cut_off_before_writing_keeps_its_session(self):
        """MC-SKI-166: run 1 wrote events (sess-a), run 2 resumed sess-a and hit the usage limit before writing
        anything; run 3 must resume sess-a again, not start over."""
        self.transcript("sess-a")
        self.claim("daemon:1:1"); self.worker_writes("daemon:1:1", "sess-a"); self.lose("worker exited", "daemon:1:1")
        self.claim("daemon:1:2")
        cmd, data = self.spawn("daemon:1:2")
        self.assertEqual(data["resumed"], "sess-a")
        self.lose("quota", "daemon:1:2")          # no event of its own: the usage limit came first
        self.claim("daemon:1:3")
        cmd, data = self.spawn("daemon:1:3")
        self.assertEqual(cmd[:3], ["claude", "--resume", "sess-a"])
        self.assertIn("usage limit", cmd[cmd.index("-p") + 1])   # told about the latest interruption

    def test_instant_death_in_between_still_resumes_the_real_run(self):
        """A run that died within seconds (no session, no events) sits between the real run and now."""
        self.transcript("sess-b")
        self.claim("daemon:1:1"); self.worker_writes("daemon:1:1", "sess-b"); self.lose("quota", "daemon:1:1")
        self.claim("daemon:1:2")
        with self.bl["tx"](self.c):   # a spawn that resumed nothing (older bl), then died at once
            self.bl["event"](self.c, "spawn", "A-1", body="claude worker started", actor="daemon:1:2", data={"resumed": None})
        self.lose("quota", "daemon:1:2")
        self.claim("daemon:1:3")
        self.assertEqual(self.bl["previous_session"](self.c, self.t(), str(self.wt))[0], "sess-b")

    def test_no_resume_after_done_or_without_transcript(self):
        self.claim("daemon:1:1"); self.worker_writes("daemon:1:1", "sess-c"); self.lose("quota", "daemon:1:1")
        self.claim("daemon:1:2")
        self.assertEqual(self.bl["previous_session"](self.c, self.t(), str(self.wt)), (None, None))   # no transcript
        self.transcript("sess-c")
        self.assertEqual(self.bl["previous_session"](self.c, self.t(), str(self.wt))[0], "sess-c")
        alt = Path(self.tmp.name) / "alt"   # a transcript kept only in another account's config dir counts too
        (alt / "projects" / self.slug).mkdir(parents=True)
        (self.home / ".claude" / "projects" / self.slug / "sess-c.jsonl").rename(alt / "projects" / self.slug / "sess-c.jsonl")
        self.c.execute("INSERT OR REPLACE INTO settings VALUES('global','accounts',?)",
                       (json.dumps([{"name": "main", "dir": ""}, {"name": "alt", "dir": str(alt)}]),))
        self.assertEqual(self.bl["previous_session"](self.c, self.t(), str(self.wt))[0], "sess-c")

    def test_finished_reopened_interactive_and_missing_transcripts(self):
        bl, c = self.bl, self.c
        ins = "INSERT INTO events(ticket,project,kind,actor,body,data,at,session_id) VALUES('A-1','A',?,?,?,?,'t',?)"
        self.transcript("old"); self.transcript("nudge"); self.transcript("mine")
        # a worker finished the ticket, a human reopened it: start fresh, don't resume the finished session
        c.execute(ins, ("claim", "daemon:1:1", "claimed", "{}", None))
        c.execute(ins, ("comment", "daemon:1:1", "x", "{}", "old"))
        c.execute(ins, ("state", "daemon:1:1", "in_progress → done: merged", "{}", None))
        c.execute(ins, ("state", "user:me", "done → todo: not right", "{}", None))
        c.execute(ins, ("claim", "daemon:1:2", "claimed", "{}", None))
        self.assertEqual(bl["previous_session"](c, self.t(), str(self.wt)), (None, None))
        # a goal-check nudge (done → in_progress, no claim) cut off by a usage limit: resume the nudged session
        c.execute(ins, ("state", "daemon:1:2", "in_progress → done: ok", "{}", None))
        c.execute(ins, ("state", "goal", "done → in_progress: goal check nudge", "{}", None))
        c.execute(ins, ("spawn", "daemon:1:2", "resumed", json.dumps({"resumed": "nudge"}), None))
        c.execute(ins, ("state", "daemon:1", "in_progress → todo: usage limit; retry after x", "{}", None))
        c.execute(ins, ("claim", "daemon:1:3", "claimed", "{}", None))
        self.assertEqual(bl["previous_session"](c, self.t(), str(self.wt))[0], "nudge")
        # an interactive session's attempt is never resumed headlessly; a run whose transcript never got
        # written is skipped for the attempt before it
        c.execute(ins, ("comment", "daemon:1:3", "x", "{}", "mine"))
        c.execute(ins, ("state", "daemon:1", "in_progress → todo: worker exited (1) without reporting", "{}", None))
        c.execute(ins, ("claim", "cc:abcd", "claimed", "{}", None))
        c.execute(ins, ("comment", "cc:abcd", "x", "{}", "human-session"))
        self.transcript("human-session")
        c.execute(ins, ("state", "cc:abcd", "in_progress → todo: released", "{}", None))
        c.execute(ins, ("claim", "daemon:1:4", "claimed", "{}", None))
        c.execute(ins, ("spawn", "daemon:1:4", "started", json.dumps({"session": "never-written"}), None))
        c.execute(ins, ("state", "daemon:1", "in_progress → todo: usage limit; retry after y", "{}", None))
        c.execute(ins, ("claim", "daemon:1:5", "claimed", "{}", None))
        sid, why = bl["previous_session"](c, self.t(), str(self.wt))
        self.assertEqual(sid, "mine")
        self.assertIn("retry after y", why)

    def test_interactive_claims_ignore_the_near_limit_gate(self):
        c, bl = self.c, self.bl
        now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        c.execute("INSERT OR REPLACE INTO settings VALUES('global','account_usage',?)",
                  (json.dumps({"main": {"at": now, "windows": {"five_hour": {"label": "5-hour", "pct": 99}}}}),))
        self.assertIsNotNone(bl["accounts"].near_limit(c, "A"))
        c.execute("UPDATE projects SET executor='session' WHERE key='A'")
        t, why = bl["claim"](c, "A", "A-1", agent="cc:me")
        self.assertIsNotNone(t, why)

    # ---- no session to resume: the fresh worker gets the branch state
    def test_fresh_start_gets_branch_state(self):
        g = lambda *a: subprocess.run(["git", *a], cwd=self.wt, check=True, capture_output=True)
        g("init", "-q", "-b", "main"); g("config", "user.email", "t@t"); g("config", "user.name", "t")
        (self.wt / "a.txt").write_text("a"); g("add", "."); g("commit", "-qm", "base")
        g("update-ref", "refs/remotes/origin/main", "HEAD")
        g("checkout", "-qb", "bl/a-1")
        (self.wt / "b.txt").write_text("b"); g("add", "."); g("commit", "-qm", "half of the feature")
        (self.wt / "c.txt").write_text("c")
        self.claim("daemon:1:1"); self.lose("worker exited", "daemon:1:1")   # never wrote a session event
        self.claim("daemon:1:2")
        cmd, data = self.spawn("daemon:1:2")
        self.assertNotIn("--resume", cmd)
        self.assertTrue(data["continued"])
        p = cmd[cmd.index("-p") + 1]
        self.assertIn("Earlier attempts on this ticket", p)
        self.assertIn("branch `bl/a-1`", p)
        self.assertIn("half of the feature", p)
        self.assertIn("?? c.txt", p)
        body = self.c.execute("SELECT body FROM events WHERE kind='spawn' ORDER BY id DESC LIMIT 1").fetchone()[0]
        self.assertIn("continuing from the earlier attempt", body)

    def test_first_attempt_has_no_earlier_section(self):
        self.claim("daemon:1:1")
        cmd, data = self.spawn("daemon:1:1")
        self.assertNotIn("Earlier attempts", cmd[cmd.index("-p") + 1])
        self.assertFalse(data["continued"])
        self.assertIsNone(data["resumed"])
        self.assertEqual(cmd[1:3], ["--session-id", data["session"]])   # its session id is known up front

    def test_silent_run_is_resumed_by_its_session_id(self):
        """A fresh run that never ran bl (timed out, or cut off) still gets resumed: bl chose its --session-id."""
        self.claim("daemon:1:1")
        cmd, data = self.spawn("daemon:1:1")
        self.transcript(data["session"])
        self.lose("worker exited", "daemon:1:1")
        self.claim("daemon:1:2")
        cmd2, data2 = self.spawn("daemon:1:2")
        self.assertEqual(cmd2[:3], ["claude", "--resume", data["session"]])
        self.assertNotIn("--session-id", cmd2)
        self.assertEqual(data2["session"], data["session"])

    def test_codex_attempt_in_between_is_skipped(self):
        """MC-COST-LAB-17: a Claude run did work, then a codex attempt ran (and was lost); the next Claude run resumes
        the Claude session, not a cold start. A ticket finished by the Claude run is never resumed."""
        self.claim("daemon:1:1")
        cmd, data = self.spawn("daemon:1:1")
        self.transcript(data["session"])
        self.lose("quota", "daemon:1:1")
        self.claim("daemon:1:2")
        with self.bl["tx"](self.c):
            self.bl["event"](self.c, "spawn", "A-1", body="codex worker started", actor="daemon:1:2",
                             data={"harness": "codex", "resumed": None, "session": "codex-thread"})
        self.transcript("codex-thread")   # even a same-named transcript must not make a codex attempt resumable
        self.lose("worker exited", "daemon:1:2")
        self.claim("daemon:1:3")
        sid, why = self.bl["previous_session"](self.c, self.t(), str(self.wt))
        self.assertEqual(sid, data["session"])
        self.assertIn("worker exited", why)
        cmd3, _ = self.spawn("daemon:1:3")
        self.assertEqual(cmd3[:3], ["claude", "--resume", data["session"]])

    # ---- claims hold when every account is near its limit
    def test_claims_hold_near_the_limit(self):
        c, bl = self.c, self.bl
        fresh = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        stale = (datetime.now(timezone.utc) - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
        c.execute("INSERT OR REPLACE INTO settings VALUES('global','accounts',?)",
                  (json.dumps([{"name": "m", "dir": ""}, {"name": "p", "dir": "", "stop_at": 50}]),))
        def usage(m_pct, p_pct, at=fresh):
            w = lambda pct: {"windows": {"five_hour": {"label": "5-hour", "pct": pct, "resets_at": "2099-01-01T00:00:00Z"}}, "at": at}
            c.execute("INSERT OR REPLACE INTO settings VALUES('global','account_usage',?)", (json.dumps({"m": w(m_pct), "p": w(p_pct)}),))
        usage(96, 30)                       # p still has room under its 50% stop-at
        self.assertIsNone(bl["accounts"].near_limit(c, "A"))
        usage(96, 46)                       # both within 5 points of their stop-at
        self.assertIn("m 5-hour 96%", bl["accounts"].near_limit(c, "A"))
        t, why = bl["claim"](c, "A", "A-1", agent="daemon:1:1", mode="daemon")
        self.assertIsNone(t)
        self.assertIn("usage near its limit", why)
        t, why = bl["claim"](c, "A", "A-1", agent="daemon:1:1", force=True, mode="daemon")   # bl go still runs
        self.assertIsNotNone(t)
        usage(96, 46, at=stale)             # an old snapshot proves nothing
        self.assertIsNone(bl["accounts"].near_limit(c, "A"))
        usage(96, 46)
        c.execute("INSERT OR REPLACE INTO settings VALUES('global','claim_margin_pct','0')")   # off
        self.assertIsNone(bl["accounts"].near_limit(c, "A"))

    # ---- a project pause is a pause, not a worker exit
    def test_pause_releases_before_killing(self):
        c, bl = self.c, self.bl
        self.claim("daemon:9:1")
        states = []
        g = bl["stop_project_work"].__globals__
        with patch.dict(g, project_processes=lambda *a, **k: [4242], alive=lambda p: True,
                        kill_pids=lambda pids: states.append(self.t()["state"])):
            n, rel = bl["stop_project_work"](c, "A", "project paused")
        self.assertEqual(rel, ["A-1"])
        self.assertEqual(states, ["todo"])   # the ticket was already released when the worker died


if __name__ == "__main__":
    unittest.main()
