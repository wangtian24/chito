"""Rolling bot sessions (design §3): transcript size and age thresholds, the idle guard, the handoff turn and the chain.
A fake claude stands in for the real one; transcripts live in a scratch BL_CLAUDE_PROJECTS dir.
Run: python3 -m unittest discover backlog/tests"""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
BL, BOT = str(BIN / "bl"), str(BIN / "bot")

# -p with --resume is the handoff turn: like a good bot it runs `bot handoff` (unless FAKE_NO_HANDOFF); -p with
# --session-id is a fresh start, which writes a small transcript the way claude would.
FAKE_CLAUDE = r'''#!/usr/bin/env python3
import json, os, subprocess, sys
a = sys.argv[1:]
with open(os.environ["FAKE_CLAUDE_LOG"], "a") as f:
    f.write(json.dumps({"argv": a, "cwd": os.getcwd(), "bl_bot": os.environ.get("BL_BOT")}) + "\n")
if os.environ.get("FAKE_CLAUDE_FAIL"):
    print("boom", file=sys.stderr); sys.exit(3)
if "--resume" in a:
    sid = a[a.index("--resume") + 1]
    if not os.environ.get("FAKE_NO_HANDOFF"):
        subprocess.run([sys.executable, os.environ["FAKE_BOT"], "handoff", "-m", "Open: launch post waits on the owner."],
                       env={**os.environ, "CLAUDE_CODE_SESSION_ID": sid}, check=True, capture_output=True)
    print(json.dumps({"type": "result", "session_id": sid, "result": "I promised the owner a draft by Monday."}))
else:
    sid = a[a.index("--session-id") + 1]
    d = os.path.join(os.environ["BL_CLAUDE_PROJECTS"], "-fake-home")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, sid + ".jsonl"), "w") as f:
        f.write(json.dumps({"type": "assistant", "message": {"usage": {"input_tokens": 9, "cache_creation_input_tokens": 3000, "output_tokens": 40}}}) + "\n")
    print(json.dumps({"type": "result", "session_id": sid, "result": "All quiet."}))
'''


class RollTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = self.d = Path(self.tmp.name)
        fake = d / "fake-claude"
        fake.write_text(FAKE_CLAUDE)
        fake.chmod(0o755)
        self.log = d / "claude.log"
        self.projects = d / "projects"
        self.env = {**os.environ, "BL_HOME": str(d), "BL_DB": str(d / "t.db"), "BL_AGENT": "test", "BL_CLAUDE_BIN": str(fake),
                    "FAKE_CLAUDE_LOG": str(self.log), "FAKE_BOT": BOT, "BL_CLAUDE_PROJECTS": str(self.projects)}
        for k in ("BL_TICKET", "BL_BOT", "CLAUDE_CODE_SESSION_ID"):
            self.env.pop(k, None)
        self.bl("team", "add", "GROWTH", "Growth", "--desk", "MC-GROWTH")
        self.bot("add", "growth", "--role", "head", "--team", "GROWTH")
        self.bot("start", "growth")
        self.sid = self.show()["current_session"]
        self.age_transcript(self.sid)

    def run_(self, exe, *args, ok=True, env=None):
        r = subprocess.run([sys.executable, exe, *args], env={**self.env, **(env or {})}, capture_output=True, text=True)
        if ok and r.returncode:
            self.fail(f"{exe} {' '.join(args)} failed: {r.stderr}")
        return r if not ok else r.stdout

    def bl(self, *a, **kw):
        return self.run_(BL, *a, **kw)

    def bot(self, *a, **kw):
        return self.run_(BOT, *a, **kw)

    def show(self):
        return json.loads(self.bot("show", "growth", "--json"))

    def check(self):
        return {s["name"]: s for s in json.loads(self.bot("roll", "--check", "--json"))}["growth"]

    def transcript(self, sid):
        return self.projects / "-fake-home" / f"{sid}.jsonl"

    def age_transcript(self, sid, minutes=60):
        t = time.time() - minutes * 60
        os.utime(self.transcript(sid), (t, t))

    def grow(self, sid, tokens):
        with open(self.transcript(sid), "a") as f:
            f.write(json.dumps({"type": "user", "message": {"content": "hi"}}) + "\n")
            f.write(json.dumps({"type": "assistant", "message": {"usage": {"input_tokens": 5, "cache_read_input_tokens": tokens - 105,
                                                                           "output_tokens": 100}}}) + "\n")
        self.age_transcript(sid)

    def sql(self, q, *p):
        import sqlite3
        db = sqlite3.connect(self.d / "t.db")
        db.execute(q, p)
        db.commit()
        db.close()

    def test_threshold_tokens(self):
        s = self.check()
        self.assertEqual(s["tokens"], 3049)   # the last assistant turn's usage: the context it carries
        self.assertFalse(s["due"])
        self.assertEqual(s["over"], [])
        self.grow(self.sid, 130000)           # default roll_tokens 120000
        s = self.check()
        self.assertEqual(s["tokens"], 130000)
        self.assertTrue(s["due"], s)
        self.bot("set", "growth", "roll_tokens=200000")
        self.assertFalse(self.check()["due"])
        # no usage anywhere: estimate bytes/4
        self.transcript(self.sid).write_text("x" * 4000 + "\n")
        self.age_transcript(self.sid)
        self.assertEqual(self.check()["tokens"], 1000)

    def test_threshold_days(self):
        self.assertFalse(self.check()["due"])
        self.sql("UPDATE bot_sessions SET started='2020-01-01T00:00:00Z' WHERE session_id=?", self.sid)
        s = self.check()
        self.assertTrue(s["due"], s)
        self.assertTrue(any("days" in o for o in s["over"]))

    def test_idle_guard(self):
        self.grow(self.sid, 130000)
        self.assertTrue(self.check()["due"])
        # a recently written transcript: someone is talking to it
        os.utime(self.transcript(self.sid))
        s = self.check()
        self.assertFalse(s["due"])
        self.assertTrue(any("transcript written" in b for b in s["busy"]))
        self.assertIn("busy", self.bot("roll", "growth", ok=False).stderr)
        self.age_transcript(self.sid)
        # thinking (a headless run in flight)
        self.sql("UPDATE bots SET status='thinking', updated=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE name='growth'")
        self.assertFalse(self.check()["due"])
        self.bot("roll", "--due")
        self.assertEqual(self.show()["current_session"], self.sid)
        self.assertIn("thinking", self.bot("open", "growth", "--dry-run", ok=False).stderr)   # no terminal on a session mid-run
        # a claim left by a killed run expires: the bot is idle again
        self.sql("UPDATE bots SET updated='2020-01-01T00:00:00Z' WHERE name='growth'")
        self.assertTrue(self.check()["due"])
        self.sql("UPDATE bots SET status='asleep' WHERE name='growth'")
        # a live process on the session (a terminal `claude --resume <sid>`)
        p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", "--resume", self.sid])
        self.addCleanup(p.kill)
        s = self.check()
        self.assertFalse(s["due"])
        self.assertTrue(any(f"live process {p.pid}" in b for b in s["busy"]), s)
        self.assertIn("live process", self.bot("roll", "growth", "--force", ok=False).stderr)   # --force doesn't override a live one
        self.bot("roll", "--due")
        self.assertEqual(self.show()["current_session"], self.sid)
        self.assertFalse(any("--resume" in c["argv"] for c in self.calls()))
        p.kill(); p.wait()
        self.assertTrue(self.check()["due"])

    def calls(self):
        return [json.loads(l) for l in self.log.read_text().splitlines()]

    def test_roll_due_chain(self):
        self.grow(self.sid, 130000)
        n0 = len(self.calls())
        out = self.bot("roll", "--due")
        self.assertIn("rolled", out)
        b = self.show()
        new = b["current_session"]
        self.assertNotEqual(new, self.sid)
        self.assertEqual(b["status"], "asleep")
        chain = {s["session_id"]: s for s in b["sessions"]}
        self.assertEqual(len(chain), 2)
        old = chain[self.sid]
        self.assertEqual(old["handoff"], "Open: launch post waits on the owner.")   # written by the bot itself
        self.assertEqual(old["tokens"], 130000)
        self.assertIsNotNone(old["ended"])
        self.assertIsNone(chain[new]["ended"])
        # the handoff turn resumed the old session in the bot's home; then a fresh start whose seed carries the note
        resume, start = self.calls()[n0:]
        self.assertEqual(resume["argv"][resume["argv"].index("--resume") + 1], self.sid)
        self.assertIn("bot handoff", resume["argv"][-1])
        self.assertTrue(resume["cwd"].endswith("bots/growth"))
        self.assertEqual(resume["bl_bot"], "growth")
        self.assertIn("--disallowedTools", resume["argv"])
        self.assertEqual(start["argv"][start["argv"].index("--session-id") + 1], new)
        self.assertIn("Open: launch post waits on the owner.", start["argv"][-1])
        # the new session is small and young: nothing more to do
        self.age_transcript(new)
        self.assertFalse(self.check()["due"])
        self.bot("roll", "--due")
        self.assertEqual(len(self.calls()), n0 + 2)
        # forced roll: no threshold needed; the chain grows and keeps both notes
        self.assertIn("rolled", self.bot("roll", "growth"))
        b = self.show()
        self.assertEqual(len(b["sessions"]), 3)
        self.assertEqual(b["sessions"][-1]["session_id"], self.sid)
        self.assertIn("Open: launch post", self.bot("seed", "growth"))

    def test_handoff_fallback_and_failure(self):
        # the bot answers but never runs `bot handoff`: its reply becomes the note
        self.bot("roll", "growth", env={"FAKE_NO_HANDOFF": "1"})
        old = [s for s in self.show()["sessions"] if s["session_id"] == self.sid][0]
        self.assertIn("I promised the owner a draft by Monday.", old["handoff"])
        # claude fails: nothing moves, the bot is asleep again and backs off before the daemon tries again
        sid = self.show()["current_session"]
        self.grow(sid, 130000)
        r = self.bot("roll", "--due", env={"FAKE_CLAUDE_FAIL": "1"})
        b = self.show()
        self.assertEqual(b["current_session"], sid)
        self.assertEqual(b["status"], "asleep")
        self.assertIn("roll_failed", json.loads(b["meta"]))
        s = self.check()
        self.assertTrue(s["backoff"])
        self.assertFalse(s["due"])
        self.assertIn("rolled", self.bot("roll", "growth"))   # a forced roll ignores the back-off
        self.assertNotIn("roll_failed", json.loads(self.show()["meta"]))

    def test_no_session(self):
        self.bot("add", "cos", "--role", "cos")
        self.assertIn("no session", self.bot("roll", "cos", ok=False).stderr)
        self.assertIn("no session", self.bot("roll", "--check"))


if __name__ == "__main__":
    unittest.main()
