"""A bot session started under another Claude account (CHITO-28): detection in the wake, chat and roll paths, the
meta.account_error record, and bot_account_switch ask | allow | fresh (fake claude).
Run: python3 -m unittest discover backlog/tests"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
BL, BOT = str(BIN / "bl"), str(BIN / "bot")

# Resuming FAKE_OLD_SID fails the way claude does for another account's session, unless --allow-account-switch.
FAKE_CLAUDE = r'''#!/usr/bin/env python3
import json, os, sys
a = sys.argv[1:]
with open(os.environ["FAKE_CLAUDE_LOG"], "a") as f:
    f.write(json.dumps({"argv": a, "bl_inbox": os.environ.get("BL_INBOX", "")}) + "\n")
if "--resume" in a and a[a.index("--resume") + 1] == os.environ.get("FAKE_OLD_SID") and "--allow-account-switch" not in a:
    sid = a[a.index("--resume") + 1]
    print("Failed to resume session: This session was started with old@example.com, and this run would send its history "
          "using new@example.com. To continue where it started, run claude auth login with that account, then resume it. "
          "To continue on the current sign-in, add --allow-account-switch (same session) or --fork-session (a copy). "
          f"If you can't change the command, run claude --resume {sid} in a terminal.", file=sys.stderr)
    sys.exit(1)
if "-p" in a:
    sid = a[a.index("--session-id") + 1] if "--session-id" in a else a[a.index("--resume") + 1]
    print(json.dumps({"type": "result", "session_id": sid, "result": "Answer in words."}))
'''


class AccountSwitchTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = self.d = Path(self.tmp.name)
        fake = d / "fake-claude"
        fake.write_text(FAKE_CLAUDE)
        fake.chmod(0o755)
        self.log = d / "claude.log"
        self.env = {**os.environ, "BL_HOME": str(d), "BL_DB": str(d / "t.db"), "BL_AGENT": "test",
                    "BL_CLAUDE_BIN": str(fake), "FAKE_CLAUDE_LOG": str(self.log)}
        for k in ("BL_TICKET", "BL_BOT", "BL_INBOX", "CLAUDE_CODE_SESSION_ID", "CLAUDECODE"):
            self.env.pop(k, None)
        self.bl("team", "add", "GROWTH", "Growth", "--desk", "MC-GROWTH")
        self.bot("add", "growth", "--role", "head", "--team", "GROWTH")
        self.old = self.bot("start", "growth").split()[0]
        self.env["FAKE_OLD_SID"] = self.old   # from here on, the current session belongs to "another account"
        self.log.unlink()

    def run_(self, exe, *args, ok=True):
        r = subprocess.run([sys.executable, exe, *args], env=self.env, capture_output=True, text=True)
        if ok and r.returncode:
            self.fail(f"{exe} {' '.join(args)} failed: {r.stderr}")
        return r.stdout if ok else r

    def bl(self, *a, **kw):
        return self.run_(BL, *a, **kw)

    def bot(self, *a, **kw):
        return self.run_(BOT, *a, **kw)

    def row(self):
        c = sqlite3.connect(self.d / "t.db")
        c.row_factory = sqlite3.Row
        b = c.execute("SELECT * FROM bots WHERE name='growth'").fetchone()
        return b, json.loads(b["meta"] or "{}")

    def calls(self):
        return [json.loads(l)["argv"] for l in self.log.read_text().splitlines()] if self.log.exists() else []

    def inbox(self):
        return json.loads(self.bot("inbox", "growth", "--json"))

    def ask(self):
        self.bot("ask", "growth", "Run the daily", "--no-wake")
        return self.bot("wake", "growth").strip()

    def test_ask_records_it_and_leaves_the_row_unread(self):
        self.assertIn("failed", self.ask())
        b, m = self.row()
        self.assertEqual(b["current_session"], self.old)            # nothing picked silently
        self.assertEqual(b["status"], "asleep")
        e = m["account_error"]
        self.assertEqual((e["session"], e["mode"]), (self.old, "ask"))
        self.assertIn("another Claude account", e["text"])
        self.assertIn("bot_account_switch", e["text"])
        self.assertEqual([r["read_at"] for r in self.inbox()], [None])  # re-delivered by the next wake
        self.assertEqual(len(self.calls()), 1)
        # the owner picks allow: the next wake (back-off aside) delivers the row and clears the error
        self.bl("config", "global", "bot_account_switch", "allow")
        self.assertEqual(self.bot("wake", "growth").strip().split()[-1], "resume")
        b, m = self.row()
        self.assertNotIn("account_error", m)
        self.assertIsNotNone(self.inbox()[0]["read_at"])

    def test_allow_resumes_the_same_session_with_the_flag(self):
        self.bl("config", "global", "bot_account_switch", "allow")
        self.assertIn("resume", self.ask())
        argv = self.calls()
        self.assertEqual(len(argv), 2)
        self.assertNotIn("--allow-account-switch", argv[0])
        self.assertIn("--allow-account-switch", argv[1])
        self.assertEqual(argv[1][argv[1].index("--resume") + 1], self.old)
        b, m = self.row()
        self.assertEqual(b["current_session"], self.old)
        self.assertNotIn("account_error", m)
        self.assertEqual((m["account_switched"]["mode"], m["account_switched"]["from"]), ("allow", self.old))
        r = self.inbox()[0]
        self.assertIsNotNone(r["read_at"])
        self.assertEqual(r["reply"], "Answer in words.")
        # the next turn passes the flag at once instead of failing first
        self.log.unlink()
        self.assertIn("resume", self.ask())
        argv = self.calls()
        self.assertEqual(len(argv), 1)
        self.assertIn("--allow-account-switch", argv[0])

    def test_fresh_starts_a_seeded_session_and_runs_the_turn_there(self):
        self.bl("config", "global", "bot_account_switch", "fresh")
        self.assertIn("resume", self.ask())
        argv = self.calls()
        self.assertEqual(len(argv), 3)                    # failed resume, seeded start, the turn on the new session
        self.assertIn("--session-id", argv[1])
        b, m = self.row()
        self.assertNotEqual(b["current_session"], self.old)
        self.assertEqual(argv[2][argv[2].index("--resume") + 1], b["current_session"])
        self.assertEqual(argv[2][-1].count("Run the daily"), 1)
        self.assertEqual((m["account_switched"]["mode"], m["account_switched"]["to"]), ("fresh", b["current_session"]))
        self.assertNotIn("account_error", m)
        c = sqlite3.connect(self.d / "t.db")
        ended = c.execute("SELECT ended FROM bot_sessions WHERE session_id=?", (self.old,)).fetchone()[0]
        self.assertIsNotNone(ended)
        self.assertEqual(self.inbox()[0]["reply"], "Answer in words.")

    def test_chat_says_what_to_decide(self):
        r = self.bot("chat", "growth", "-m", "hello", ok=False)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("another Claude account", r.stderr)
        self.assertIn("bot_account_switch", r.stderr)
        self.assertIn("account_error", self.row()[1])
        self.bl("config", "global", "bot_account_switch", "allow")
        self.assertIn("Answer in words.", self.bot("chat", "growth", "-m", "hello"))

    def test_roll_under_fresh_skips_the_handoff_turn(self):
        self.bl("config", "global", "bot_account_switch", "fresh")
        out = self.bot("roll", "growth", "--force")
        self.assertIn("rolled", out)
        argv = self.calls()
        self.assertEqual(len(argv), 2)                    # the failed handoff turn, then the seeded start
        self.assertIn("--session-id", argv[1])
        b, m = self.row()
        self.assertNotEqual(b["current_session"], self.old)
        self.assertNotIn("account_error", m)

    def test_roll_under_ask_fails_and_records_it(self):
        r = self.bot("roll", "growth", "--force", ok=False)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("another Claude account", r.stderr)
        b, m = self.row()
        self.assertEqual(b["current_session"], self.old)
        self.assertIn("account_error", m)


if __name__ == "__main__":
    unittest.main()
