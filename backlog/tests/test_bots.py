"""Bots: add/ls, the home CLAUDE.md, seed contents, start/open command lines (with a fake claude), handoff storage.
Run: python3 -m unittest discover backlog/tests"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
BL, BOT = str(BIN / "bl"), str(BIN / "bot")

FAKE_CLAUDE = r'''#!/usr/bin/env python3
import json, os, sys
a = sys.argv[1:]
with open(os.environ["FAKE_CLAUDE_LOG"], "a") as f:
    f.write(json.dumps({"argv": a, "cwd": os.getcwd(), "bl_bot": os.environ.get("BL_BOT"),
                        "bl_ticket": os.environ.get("BL_TICKET")}) + "\n")
if os.environ.get("FAKE_CLAUDE_FAIL"):
    print("boom", file=sys.stderr); sys.exit(3)
if "-p" in a:
    sid = a[a.index("--session-id") + 1] if "--session-id" in a else "no-sid"
    print(json.dumps({"type": "result", "session_id": sid, "result": "All quiet. Nothing waits on you.",
                      "usage": {"input_tokens": 1000, "output_tokens": 50, "cache_read_input_tokens": 200}}))
'''


class BotsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = Path(self.tmp.name)
        fake = d / "fake-claude"
        fake.write_text(FAKE_CLAUDE)
        fake.chmod(0o755)
        self.log = d / "claude.log"
        self.env = {**os.environ, "BL_HOME": str(d), "BL_DB": str(d / "t.db"), "BL_AGENT": "test",
                    "BL_CLAUDE_BIN": str(fake), "FAKE_CLAUDE_LOG": str(self.log)}
        for k in ("BL_TICKET", "BL_BOT", "CLAUDE_CODE_SESSION_ID"):
            self.env.pop(k, None)

    def run_(self, exe, *args, ok=True, stdin=None, env=None, cwd=None):
        r = subprocess.run([sys.executable, exe, *args], env={**self.env, **(env or {})}, capture_output=True, text=True,
                           input=stdin, cwd=cwd)
        if ok and r.returncode:
            self.fail(f"{exe} {' '.join(args)} failed: {r.stderr}")
        return r if not ok else r.stdout

    def bl(self, *a, **kw):
        return self.run_(BL, *a, **kw)

    def bot(self, *a, **kw):
        return self.run_(BOT, *a, **kw)

    def calls(self):
        return [json.loads(l) for l in self.log.read_text().splitlines()] if self.log.exists() else []

    def setup_team(self):
        self.bl("team", "add", "GROWTH", "Growth", "--desk", "MC-GROWTH", "--numbers", "sign-ups per week", "--charter", "-",
                stdin="Get people and keep them.")
        self.bl("memo", "MC-GROWTH", "Posting needs a human ticket.")
        self.bl("add", "MC-GROWTH", "Write the launch post")
        self.bl("team", "add", "OPS", "Ops", "--desk", "MC-OPS", "--numbers", "5xx rate")

    def test_add_ls_home(self):
        self.setup_team()
        self.assertEqual(self.bot("add", "cos", "--role", "cos").strip(), "cos")
        self.bot("add", "growth", "--role", "head", "--team", "growth")
        for args in (("add", "cos2", "--role", "cos"), ("add", "g2", "--role", "head", "--team", "GROWTH"),
                     ("add", "x", "--role", "head"), ("add", "y", "--role", "head", "--team", "NOPE"),
                     ("add", "Bad Name", "--role", "cos"), ("add", "growth", "--role", "head", "--team", "OPS")):
            self.assertNotEqual(self.bot(*args, ok=False).returncode, 0, args)
        rows = json.loads(self.bot("ls", "--json"))
        self.assertEqual([(r["name"], r["role"], r["team"], r["model"], r["status"]) for r in rows],
                         [("cos", "cos", None, "sonnet", "asleep"), ("growth", "head", "GROWTH", "sonnet", "asleep")])
        home = Path(self.tmp.name) / "bots" / "growth"
        self.assertEqual(rows[1]["cwd"], str(home))
        md = (home / "CLAUDE.md").read_text()
        for s in ("head of team GROWTH (Growth)", "Never deploy, never spend money", "Answer briefly", "bl add MC-GROWTH",
                  "bl team status GROWTH", "bl memo MC-GROWTH", "bot handoff"):
            self.assertIn(s, md)
        self.assertIn("Chief of Staff", (Path(self.tmp.name) / "bots" / "cos" / "CLAUDE.md").read_text())
        # bl bot and the bot entry are the same command
        self.assertEqual(self.bl("bot", "ls"), self.bot("ls"))
        self.bot("set", "growth", "model=opus", "roll_tokens=5000")
        g = json.loads(self.bot("show", "growth", "--json"))
        self.assertEqual((g["model"], g["roll_tokens"]), ("opus", 5000))
        self.assertNotEqual(self.bot("set", "growth", "team=", ok=False).returncode, 0)
        self.assertNotEqual(self.bot("set", "growth", "model=", ok=False).returncode, 0)
        self.bot("add", "ops", "--role", "head", "--team", "OPS")
        self.assertNotEqual(self.bot("set", "ops", "team=GROWTH", ok=False).returncode, 0)   # one head per team
        self.bot("set", "ops", "team=OPS")

    def test_seed(self):
        self.setup_team()
        self.bot("add", "cos", "--role", "cos")
        self.bot("add", "growth", "--role", "head", "--team", "GROWTH")
        s = self.bot("seed", "growth")
        for want in ("You are **growth**", "Never deploy", "Charter: Get people and keep them.", "Numbers: sign-ups per week",
                     "Posting needs a human ticket.", "# Team GROWTH: Growth", "MC-GROWTH (desk)",
                     "Your last handoff notes: none", "start of a fresh session"):
            self.assertIn(want, s)
        self.assertNotIn("Team OPS", s)
        cos = self.bot("seed", "cos")
        for want in ("Chief of Staff", "# Team GROWTH: Growth", "# Team OPS: Ops", "Numbers: 5xx rate", "Heads: growth (GROWTH)"):
            self.assertIn(want, cos)

    def test_seed_bounded(self):
        """A busy day stays small: the CoS seed lists 5 recently-done titles per team (no results), a head 10 with results;
        failed tickets keep their result; bl team status still shows everything."""
        import sqlite3
        self.setup_team()
        self.bot("add", "cos", "--role", "cos")
        self.bot("add", "growth", "--role", "head", "--team", "GROWTH")
        for i in range(40):
            self.bl("add", "MC-GROWTH", f"Done thing {i:02d}")
        self.bl("add", "MC-GROWTH", "Broken thing")
        db = sqlite3.connect(self.env["BL_DB"])
        db.execute("UPDATE tickets SET state='done', finished=strftime('%Y-%m-%dT%H:%M:%SZ','now','-' || id || ' minutes'), "
                   "result='R' || substr(title, -2) || ' ' || printf('%.200c', 'x') WHERE title LIKE 'Done thing%'")
        db.execute("UPDATE tickets SET state='failed', result='FAILWHY' WHERE title='Broken thing'")
        db.commit(); db.close()
        cos = self.bot("seed", "cos")
        self.assertLess(len(cos), 8000)
        self.assertEqual(cos.count("Done thing"), 5)
        self.assertIn("Done thing 00", cos)                 # newest first
        self.assertNotIn("R00 x", cos)                      # titles only
        self.assertIn("+35 more done in the last 24 h: `bl team status GROWTH`", cos)
        self.assertIn("FAILWHY", cos)                       # failed kept in full
        head = self.bot("seed", "growth")
        self.assertEqual(head.count("Done thing"), 10)
        self.assertIn("R00 x", head)
        self.assertIn("+30 more", head)
        self.assertEqual(self.bl("team", "status", "GROWTH").count("Done thing"), 40)

    def test_start_open_handoff(self):
        self.setup_team()
        self.bot("add", "growth", "--role", "head", "--team", "GROWTH")
        home = str(Path(self.tmp.name) / "bots" / "growth")
        # open with no session starts one first, then execs claude --resume in the home dir
        self.bot("open", "growth", env={"BL_TICKET": "MC-GROWTH-1"})
        start, resume = self.calls()
        a = start["argv"]
        self.assertEqual(a[0], "--session-id")
        sid1 = a[1]
        self.assertEqual(a[a.index("--model") + 1], "sonnet")
        allowed = a[a.index("--allowedTools") + 1].split(",")
        self.assertIn("Bash(bl add:*)", allowed)
        self.assertIn("Bash(bot handoff:*)", allowed)
        self.assertIn("Bash(bl set:*)", allowed)   # heads prepare human tickets; bots.set_guard narrows the fields
        for bad in ("Bash(bl:*)", "Bash(bot:*)", "Bash(bl run:*)", "Bash(bot start:*)", "Bash(git diff:*)", "Bash(git fetch:*)"):
            self.assertNotIn(bad, allowed)
        self.assertIn("Edit", a[a.index("--disallowedTools") + 1])
        self.assertEqual(a[a.index("--output-format") + 1], "json")
        self.assertIn("# Team GROWTH: Growth", a[a.index("-p") + 1])
        self.assertEqual((start["cwd"], start["bl_bot"], start["bl_ticket"]), (os.path.realpath(home), "growth", None))
        self.assertEqual(resume["argv"][:2], ["--resume", sid1])
        self.assertEqual(resume["argv"][resume["argv"].index("--model") + 1], "sonnet")
        self.assertEqual((resume["cwd"], resume["bl_bot"]), (os.path.realpath(home), "growth"))
        g = json.loads(self.bot("show", "growth", "--json"))
        self.assertEqual((g["current_session"], g["status"]), (sid1, "asleep"))
        self.assertEqual([(s["session_id"], s["ended"], s["tokens"]) for s in g["sessions"]], [(sid1, None, None)])
        dry = json.loads(self.bot("open", "growth", "--dry-run"))
        self.assertEqual((dry["cmd"][1:3], dry["cwd"]), (["--resume", sid1], home))

        # handoff from inside the session: by BL_BOT, by Claude session id, by cwd, and by name; stdin or -m
        self.bot("handoff", "-", stdin="Open: launch post.\nPromised: numbers by Friday.\n", env={"BL_BOT": "growth"})
        self.assertEqual(json.loads(self.bot("show", "growth", "--json"))["sessions"][0]["handoff"],
                         "Open: launch post.\nPromised: numbers by Friday.")
        self.bot("handoff", "-m", "note 2", env={"CLAUDE_CODE_SESSION_ID": sid1})
        self.bot("handoff", "-m", "note 3", cwd=home)
        self.assertEqual(json.loads(self.bot("show", "growth", "--json"))["sessions"][0]["handoff"], "note 3")
        self.assertNotEqual(self.bot("handoff", "-m", "x", ok=False, cwd=self.tmp.name).returncode, 0)   # which bot?
        self.assertNotEqual(self.bot("handoff", "growth", "-m", " ", ok=False).returncode, 0)            # empty note

        # start: a fresh session; the old one ends and its handoff seeds the new one
        sid2 = self.bot("start", "growth").splitlines()[0]
        self.assertNotEqual(sid2, sid1)
        self.assertIn("note 3", self.calls()[-1]["argv"][-1])
        g = json.loads(self.bot("show", "growth", "--json"))
        self.assertEqual(g["current_session"], sid2)
        self.assertEqual([(s["session_id"], bool(s["ended"])) for s in g["sessions"]], [(sid2, False), (sid1, True)])
        self.bot("handoff", "growth", "-m", "second")
        # an older session still open hands off onto its own row, not the new current one
        self.bot("handoff", "-m", "late note from session 1", env={"CLAUDE_CODE_SESSION_ID": sid1})
        g = json.loads(self.bot("show", "growth", "--json"))
        self.assertEqual([s["handoff"] for s in g["sessions"]], ["second", "late note from session 1"])
        seed = self.bot("seed", "growth")
        self.assertLess(seed.index("second"), seed.index("late note"))   # newest first, last two
        # a failing claude leaves the bot as it was
        r = self.bot("start", "growth", ok=False, env={"FAKE_CLAUDE_FAIL": "1"})
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("boom", r.stderr)
        g = json.loads(self.bot("show", "growth", "--json"))
        self.assertEqual((g["current_session"], g["status"], len(g["sessions"])), (sid2, "asleep", 2))
        # one headless run per bot: a fresh 'thinking' claim refuses a second start
        import sqlite3
        db = sqlite3.connect(self.env["BL_DB"])
        db.execute("UPDATE bots SET status='thinking', updated=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE name='growth'"); db.commit()
        r = self.bot("start", "growth", ok=False)
        self.assertIn("already thinking", r.stderr)
        db.execute("UPDATE bots SET updated='2000-01-01T00:00:00Z' WHERE name='growth'"); db.commit(); db.close()
        self.bot("start", "growth")   # a stale claim expires

    def test_bot_set_guard(self):
        """A bot may prepare a ticket for the owner (title/body/priority, assignee human), nothing else (CHITO-BOTS-21)."""
        self.setup_team()
        self.bot("add", "growth", "--role", "head", "--team", "GROWTH")
        as_bot = {"BL_BOT": "growth"}
        self.bl("set", "MC-GROWTH-1", "assignee=human", "body=Pick the post's channel first.", "priority=1", env=as_bot)
        t = json.loads(self.bl("show", "MC-GROWTH-1", "--json"))
        self.assertEqual((t["assignee"], t["body"], t["priority"]), ("human", "Pick the post's channel first.", 1))
        for bad in ("result=done", "max_attempts=9", "assignee=alice", "assignee=", "review=self", "meta.x=1", "labels=a", "milestone=M1"):
            r = self.bl("set", "MC-GROWTH-1", "title=sneaky", bad, ok=False, env=as_bot)
            self.assertNotEqual(r.returncode, 0, bad)
            self.assertIn("a bot may only set", r.stderr)
        self.assertEqual(json.loads(self.bl("show", "MC-GROWTH-1", "--json"))["assignee"], "human")
        self.assertEqual(json.loads(self.bl("show", "MC-GROWTH-1", "--json"))["title"], "Write the launch post")
        self.bl("set", "MC-GROWTH-1", "max_attempts=5")   # a human or worker is not limited
        self.assertIn("bl set KEY assignee=human", (Path(self.tmp.name) / "bots" / "growth" / "CLAUDE.md").read_text())

    def test_chat(self):
        """bot chat (chito's chat pane): starts a session when there is none, then one resumed turn with the bot's flags."""
        self.setup_team()
        self.bot("add", "cos", "--role", "cos")
        home = os.path.realpath(str(Path(self.tmp.name) / "bots" / "cos"))
        out = self.bot("chat", "cos", "-", stdin="What waits on me?\n")
        self.assertIn("All quiet", out)
        start, turn = self.calls()
        self.assertEqual(start["argv"][0], "--session-id")
        sid = start["argv"][1]
        a = turn["argv"]
        self.assertEqual(a[:2], ["--resume", sid])
        self.assertEqual(a[a.index("-p") + 1], "What waits on me?")
        self.assertIn("Bash(bot chat:*)", a[a.index("--disallowedTools") + 1])
        self.assertNotIn("Bash(bl:*)", a[a.index("--allowedTools") + 1].split(","))
        self.assertEqual((turn["cwd"], turn["bl_bot"]), (home, "cos"))
        g = json.loads(self.bot("show", "cos", "--json"))
        self.assertEqual((g["current_session"], g["status"], len(g["sessions"])), (sid, "asleep", 1))
        # a second message resumes the same session, no new start
        self.bot("chat", "cos", "-m", "And Growth?")
        self.assertEqual(self.calls()[-1]["argv"][:2], ["--resume", sid])
        self.assertEqual(len(json.loads(self.bot("show", "cos", "--json"))["sessions"]), 1)
        # refused while thinking; a failing turn leaves it asleep; empty messages refused
        import sqlite3
        db = sqlite3.connect(self.env["BL_DB"])
        db.execute("UPDATE bots SET status='thinking', updated=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE name='cos'"); db.commit()
        self.assertIn("thinking", self.bot("chat", "cos", "-m", "hi", ok=False).stderr)
        db.execute("UPDATE bots SET status='asleep'"); db.commit(); db.close()
        r = self.bot("chat", "cos", "-m", "hi", ok=False, env={"FAKE_CLAUDE_FAIL": "1"})
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(json.loads(self.bot("show", "cos", "--json"))["status"], "asleep")
        self.assertNotEqual(self.bot("chat", "cos", "-m", "  ", ok=False).returncode, 0)


if __name__ == "__main__":
    unittest.main()
