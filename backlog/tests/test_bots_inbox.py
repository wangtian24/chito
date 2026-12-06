"""Bot inbox: bot ask / reply / inbox / wake, the hop guard, the one-run queue and terminal delivery (fake claude).
Run: python3 -m unittest discover backlog/tests"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
BL, BOT = str(BIN / "bl"), str(BIN / "bot")

# A fake claude. Every call is logged. A -p run prints a result; in an inbox turn (BL_INBOX set) it can act as the bot:
# FAKE_REPLY_<BOT>=text runs `bot reply <first id> text`; FAKE_ASK_<BOT>=name:text runs `bot ask name text`.
FAKE_CLAUDE = r'''#!/usr/bin/env python3
import json, os, subprocess, sys
a = sys.argv[1:]
bot, ids = os.environ.get("BL_BOT", ""), os.environ.get("BL_INBOX", "")
with open(os.environ["FAKE_CLAUDE_LOG"], "a") as f:
    f.write(json.dumps({"argv": a, "bl_bot": bot, "bl_inbox": ids, "cwd": os.getcwd()}) + "\n")
BOTCMD = [sys.executable, os.environ["FAKE_BOT_BIN"]]
if ids and os.environ.get("FAKE_REPLY_" + bot.upper()):
    subprocess.run(BOTCMD + ["reply", ids.split(",")[0], os.environ["FAKE_REPLY_" + bot.upper()]], check=False)
if ids and os.environ.get("FAKE_ASK_" + bot.upper()):
    to, text = os.environ["FAKE_ASK_" + bot.upper()].split(":", 1)
    r = subprocess.run(BOTCMD + ["ask", to, text], capture_output=True, text=True)
    open(os.environ["FAKE_CLAUDE_LOG"] + ".ask", "a").write(json.dumps({"rc": r.returncode, "err": r.stderr}) + "\n")
if "--resume" in a and os.environ.get("FAKE_FAIL"):
    print("boom", file=sys.stderr); sys.exit(3)
if "-p" in a:
    sid = a[a.index("--session-id") + 1] if "--session-id" in a else a[a.index("--resume") + 1]
    print(json.dumps({"type": "result", "session_id": sid, "result": os.environ.get("FAKE_RESULT", "Answer in words.")}))
'''


class InboxTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = self.d = Path(self.tmp.name)
        fake = d / "fake-claude"
        fake.write_text(FAKE_CLAUDE)
        fake.chmod(0o755)
        self.log = d / "claude.log"
        self.env = {**os.environ, "BL_HOME": str(d), "BL_DB": str(d / "t.db"), "BL_AGENT": "test",
                    "BL_CLAUDE_BIN": str(fake), "FAKE_CLAUDE_LOG": str(self.log), "FAKE_BOT_BIN": BOT}
        for k in ("BL_TICKET", "BL_BOT", "BL_INBOX", "CLAUDE_CODE_SESSION_ID"):
            self.env.pop(k, None)
        self.bl("team", "add", "GROWTH", "Growth", "--desk", "MC-GROWTH")
        self.bl("team", "add", "OPS", "Ops", "--desk", "MC-OPS")
        self.bot("add", "cos", "--role", "cos")
        self.bot("add", "growth", "--role", "head", "--team", "GROWTH")
        self.bot("add", "ops", "--role", "head", "--team", "OPS")

    def run_(self, exe, *args, ok=True, stdin=None, env=None):
        r = subprocess.run([sys.executable, exe, *args], env={**self.env, **(env or {})}, capture_output=True, text=True, input=stdin)
        if ok and r.returncode:
            self.fail(f"{exe} {' '.join(args)} failed: {r.stderr}")
        return r if not ok else r.stdout

    def bl(self, *a, **kw):
        return self.run_(BL, *a, **kw)

    def bot(self, *a, **kw):
        return self.run_(BOT, *a, **kw)

    def db(self):
        c = sqlite3.connect(self.d / "t.db")
        c.row_factory = sqlite3.Row
        return c

    def rows(self, name=None):
        return json.loads(self.bot("inbox", *([name] if name else []), "--json"))

    def calls(self):
        return [json.loads(l) for l in self.log.read_text().splitlines()] if self.log.exists() else []

    def until(self, pred, secs=20):
        t = time.time() + secs
        while time.time() < t:
            v = pred()
            if v:
                return v
            time.sleep(0.2)
        self.fail("timed out waiting")

    def test_ask_wakes_headless_and_turn_answer_becomes_reply(self):
        out = json.loads(self.bot("ask", "growth", "How are sign-ups?", "--no-wake", "--json"))
        self.assertEqual(out["id"], 1)
        r = self.rows("growth")[0]
        self.assertEqual((r["from_actor"], r["thread"], r["hops"], r["read_at"]), ("human", 1, 0, None))
        self.assertEqual(len(json.loads(self.bot("inbox", "--unread", "--json"))), 1)
        self.assertIn("growth: resume", self.bot("wake", "growth"))
        calls = self.calls()
        self.assertIn("--session-id", calls[0]["argv"])   # no session yet: a seeded start first
        turn = calls[1]
        self.assertIn("--resume", turn["argv"])
        self.assertEqual((turn["bl_bot"], turn["bl_inbox"]), ("growth", "1"))
        p = turn["argv"][turn["argv"].index("-p") + 1]
        self.assertIn("[bot inbox #1 from human, thread 1, hop 0]", p)
        self.assertIn('bot reply 1 "<your answer>"', p)
        self.assertIn("Bash(bot reply:*)", turn["argv"][turn["argv"].index("--allowedTools") + 1])
        r = self.rows("growth")[0]
        self.assertTrue(r["read_at"])
        self.assertEqual(r["reply"], "Answer in words.")   # one question answered only in words: that is the reply
        self.assertEqual(json.loads(self.bot("inbox", "--unread", "--json")), [])
        self.assertIn("growth: none", self.bot("wake", "growth"))   # nothing left: no further run
        self.assertEqual(len(self.calls()), 2)

    def test_wait_returns_bot_reply_for_a_channel(self):
        out = self.bot("ask", "cos", "What shipped today?", "--from", "channel:C123", "--wait", "30",
                       env={"FAKE_REPLY_COS": "Inbox and asks shipped."})
        self.assertEqual(out.strip(), "Inbox and asks shipped.")
        r = self.rows("cos")[0]
        self.assertEqual((r["from_actor"], r["reply"], r["answered_by"]), ("channel:C123", "Inbox and asks shipped.", None))
        r = self.run_(BOT, "ask", "cos", "hello", "--no-wake", "--wait", "0.5", ok=False)
        self.assertEqual(r.returncode, 2)
        self.assertIn("no answer yet", r.stdout)

    def test_bot_to_bot_reply_goes_to_sender_inbox_and_wakes_it(self):
        env = {"FAKE_REPLY_OPS": "Main is green."}
        self.bot("ask", "ops", "Is main green?", "--from", "bot:growth", env=env)
        a = self.until(lambda: next((r for r in self.rows("growth") if r["read_at"]), None))
        q = self.rows("ops")[0]
        self.assertEqual((q["from_actor"], q["hops"], q["reply"], q["answered_by"]), ("bot:growth", 1, "Main is green.", a["id"]))
        self.assertEqual((a["from_actor"], a["reply_to"], a["thread"], a["hops"], a["body"]), ("bot:ops", q["id"], q["thread"], 2, "Main is green."))
        woke = self.until(lambda: [c for c in self.calls() if c["bl_bot"] == "growth" and c["bl_inbox"]])
        p = woke[0]["argv"][woke[0]["argv"].index("-p") + 1]
        self.assertIn(f"bot:ops answers your #{q['id']}", p)
        self.assertIsNone(self.rows("growth")[0]["reply"])   # an answer isn't auto-answered back

    def test_loop_guard(self):
        self.bot("ask", "ops", "Is main green?", "--from", "bot:growth", "--no-wake")
        self.bot("reply", "1", "Yes.", "--no-wake")   # (--no-wake is ignored by reply) ops answers: row 2, hop 2
        a = self.rows("growth")[0]
        self.assertEqual((a["hops"], a["reply_to"]), (2, 1))
        r = self.bot("ask", "ops", "And now?", "--from", "bot:growth", "--thread", "1", "--no-wake", ok=False)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("loop guard", r.stderr)
        r = self.bot("reply", str(a["id"]), "Thanks", ok=False)   # replying to the answer would be hop 3
        self.assertIn("loop guard", r.stderr)
        self.bot("reply", "1", "again", ok=False)   # already answered
        # the owner in between resets the thread: then a bot may go 2 hops again
        self.bot("ask", "growth", "Ask ops again please", "--thread", "1", "--no-wake")
        out = json.loads(self.bot("ask", "ops", "And now?", "--from", "bot:growth", "--thread", "1", "--no-wake", "--json"))
        self.assertEqual(self.rows("ops")[-1]["hops"], 1)
        self.assertEqual(self.rows("ops")[-1]["thread"], 1)
        # inside a bot session: always itself, never --from human
        r = self.bot("ask", "ops", "x", "--from", "human", ok=False, env={"BL_BOT": "growth"})
        self.assertIn("can't send as human", r.stderr)
        # a run woken for a bot's ask (hop 1) can't ask a third bot: that bot's answer would be hop 3
        r = self.bot("ask", "cos", "y", "--no-wake", ok=False, env={"BL_BOT": "ops", "BL_INBOX": str(out["id"])})
        self.assertIn("loop guard", r.stderr)
        # ... and naming an owner's thread doesn't lower it
        own = json.loads(self.bot("ask", "ops", "owner q", "--no-wake", "--json"))["id"]
        r = self.bot("ask", "cos", "y", "--thread", str(own), "--no-wake", ok=False, env={"BL_BOT": "ops", "BL_INBOX": str(out["id"])})
        self.assertIn("loop guard", r.stderr)
        # a run woken for an owner's question may ask several bots (each hop 1, in the owner's thread)
        for to in ("cos", "growth"):
            self.bot("ask", to, "fan out", "--no-wake", env={"BL_BOT": "ops", "BL_INBOX": str(own)})
            y = self.rows(to)[-1]
            self.assertEqual((y["from_actor"], y["thread"], y["hops"]), ("bot:ops", own, 1))
        # a hook-fed session (no BL_INBOX) that was just handed a hop-2 answer can't start a fresh ask either
        with self.db() as c:
            c.execute("UPDATE inbox SET via='terminal', read_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?", (a["id"],))
        r = self.bot("ask", "ops", "fresh", "--no-wake", ok=False, env={"BL_BOT": "growth"})
        self.assertIn("loop guard", r.stderr)
        self.bot("ask", "ops", "fresh", "--no-wake", env={"BL_BOT": "cos"})   # another bot isn't affected
        self.assertNotEqual(self.bot("ask", "growth", "self", "--no-wake", ok=False, env={"BL_BOT": "growth"}).returncode, 0)
        r = self.bot("ask", "growth", "w", "--wait", "1", ok=False, env={"BL_BOT": "cos"})
        self.assertIn("doesn't --wait", r.stderr)

    def test_bot_ask_from_inside_a_turn_is_guarded(self):
        # growth's run (woken by a bot:ops ask, hop 1) tries to ask cos: refused, so it answers ops from what it has
        self.bot("ask", "growth", "plan?", "--from", "bot:ops", "--no-wake")
        self.bot("wake", "growth", env={"FAKE_ASK_GROWTH": "cos:what does the CoS think?"})
        asks = [json.loads(l) for l in Path(str(self.log) + ".ask").read_text().splitlines()]
        self.assertNotEqual(asks[0]["rc"], 0)
        self.assertIn("loop guard", asks[0]["err"])
        self.assertEqual(self.rows("cos"), [])
        q = self.rows("growth")[0]
        self.assertEqual(q["reply"], "Answer in words.")   # not delegated: its words are the answer, sent back to ops
        self.assertEqual(self.rows("ops")[0]["hops"], 2)

    def test_failed_turn_puts_rows_back_and_backs_off(self):
        self.bot("ask", "growth", "hello", "--no-wake")
        self.assertIn("growth: failed", self.bot("wake", "growth", env={"FAKE_FAIL": "1"}))
        r = self.rows("growth")[0]
        self.assertEqual((r["read_at"], r["via"], r["answered_at"]), (None, None, None))
        self.assertEqual(json.loads(self.bot("ls", "--json"))[1]["status"], "asleep")   # claim released
        self.assertIn("backing off", self.bot("wake", "--due"))   # the daemon's path waits
        self.assertIn("growth: resume", self.bot("wake", "growth"))   # an explicit wake (or a new ask) tries now
        self.assertEqual(self.rows("growth")[0]["reply"], "Answer in words.")
        self.assertNotIn("inbox_failed", json.loads(self.bot("show", "growth", "--json"))["meta"])

    def test_delegating_turn_is_not_auto_answered_and_later_replies_follow(self):
        # ops's turn asks growth: its words ("I asked growth, will answer") are not taken as the answer to #1
        self.bot("ask", "ops", "What is growth's desk?", "--from", "channel:C1", "--no-wake")
        self.bot("wake", "ops", env={"FAKE_ASK_OPS": "growth:your desk key?"})
        r = self.rows("ops")[0]
        self.assertTrue(r["read_at"])
        self.assertIsNone(r["answered_at"])
        g = self.rows("growth")[0]
        self.assertEqual((g["from_actor"], g["thread"], g["hops"]), ("bot:ops", 1, 1))
        # when the answer comes back, ops answers #1; a second answer to the owner/channel follows the first
        self.bot("reply", "1", "G-DESK", env={"BL_BOT": "ops"})
        self.bot("reply", "1", "(and it is empty)", env={"BL_BOT": "ops"})
        self.assertEqual(self.rows("ops")[0]["reply"], "G-DESK\n\n(and it is empty)")
        r = self.bot("reply", "1", "not mine", ok=False, env={"BL_BOT": "growth"})
        self.assertIn("not to you", r.stderr)

    def test_one_run_per_bot_rows_queue(self):
        with self.db() as c:   # a run (chat, roll or another wake) holds growth
            c.execute("UPDATE bots SET status='thinking', updated=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE name='growth'")
        out = json.loads(self.bot("ask", "growth", "first", "--json"))
        self.assertIn("queued", out["how"])
        self.bot("ask", "growth", "second", "--no-wake")
        self.assertIn("growth: queued", self.bot("wake", "growth"))
        time.sleep(1)   # the detached wake from the first ask found it taken too
        self.assertEqual(self.calls(), [])
        self.assertEqual([r["read_at"] for r in self.rows("growth")], [None, None])
        with self.db() as c:
            c.execute("UPDATE bots SET status='asleep' WHERE name='growth'")
        self.assertIn("growth: resume", self.bot("wake", "--due"))
        turns = [c for c in self.calls() if "--resume" in c["argv"]]
        self.assertEqual(len(turns), 1)   # both rows in one turn
        self.assertEqual(turns[0]["bl_inbox"], "1,2")
        p = turns[0]["argv"][turns[0]["argv"].index("-p") + 1]
        self.assertIn("2 new inbox messages", p)
        self.assertIn("first", p); self.assertIn("second", p)
        self.assertTrue(all(r["read_at"] for r in self.rows("growth")))
        self.assertEqual(self.bot("ls", "--json").count('"thinking"'), 0)   # claim released

    def test_live_terminal_gets_it_through_the_hook(self):
        sid = "11111111-2222-3333-4444-555555555555"
        with self.db() as c:
            c.execute("UPDATE bots SET current_session=? WHERE name='ops'", (sid,))
        holder = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)", sid])
        self.addCleanup(holder.wait); self.addCleanup(holder.kill)
        out = json.loads(self.bot("ask", "ops", "Deploy status?", "--json"))
        self.assertEqual(out["how"], "delivered to its open session")
        r = self.rows("ops")[0]
        self.assertEqual((r["via"], r["read_at"]), ("terminal", None))
        hook = self.run_(BL, "hook", "beat", stdin=json.dumps({"session_id": sid}))
        ctx = json.loads(hook)["hookSpecificOutput"]["additionalContext"]
        self.assertIn("[bot inbox #1 from human", ctx)
        self.assertIn("bot reply 1", ctx)
        self.assertNotIn("chito message", ctx)   # never framed as the owner's keyed message
        self.assertTrue(self.rows("ops")[0]["read_at"])
        self.assertEqual(self.calls(), [])   # no headless run


if __name__ == "__main__":
    unittest.main()
