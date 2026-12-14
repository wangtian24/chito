"""Morning brief (CHITO-BOTS-16): after the 8 AM PT pulse run (or 8:30 with none, 10:00 if it is still going) the
daemon's check puts one brief request in the CoS's inbox, once a day; the CoS writes it with `bot brief`, which stores
it (one per PT day) and queues one Slack post outside the bot_posts_per_day limit (fake claude, BL_BRIEF_NOW).
Run: python3 -m unittest discover backlog/tests"""
import json
import sqlite3
import unittest

import test_bots_heads as H
from test_bots_inbox import FAKE_CLAUDE

FAKE_BRIEF = FAKE_CLAUDE + r'''
if ids and os.environ.get("FAKE_BRIEF") and bot == "cos":
    subprocess.run(BOTCMD + ["brief", os.environ["FAKE_BRIEF"]], check=False)
'''
BRIEF = "*TL;DR*\n- Sign-ups up 20%\n*Teams*\n- Growth: 41/wk · blog live · nothing\n*Decisions waiting on you*\n- none"

# 2026-12-05 in Los Angeles is UTC-8: 8:00 PT = 16:00Z
def AT(hm, day="2026-12-05"):
    from datetime import datetime, timedelta
    t = datetime.strptime(f"{day}T{hm}", "%Y-%m-%dT%H:%M") + timedelta(hours=8)
    return t.strftime("%Y-%m-%dT%H:%M:00Z")


class BriefTest(unittest.TestCase):
    run_ = H.HeadsTest.run_
    bl = H.HeadsTest.bl
    bot = H.HeadsTest.bot
    rows = H.HeadsTest.rows
    calls = H.HeadsTest.calls

    def setUp(self):
        H.HeadsTest.setUp(self)
        (self.d / "fake-claude").write_text(FAKE_BRIEF)
        self.env["CHITO_URL"] = "http://127.0.0.1:9"   # bot post's poke: no chito here
        self.bl("schedule", "add", "MC-PULSE", "Pulse", "--cron", "0 8,20 * * *", "--tz", "America/Los_Angeles", "-b", "Measure.")

    def at(self, hm):
        self.env["BL_BRIEF_NOW"] = AT(hm)

    def check(self, hm):
        self.at(hm)
        return json.loads(self.bot("brief", "--check", "--json"))

    def pulse_run(self, state, run_at, md="# Mapcouch pulse\nTL;DR: sign-ups 41/wk, up 20%."):
        self.bl("schedule", "run", "MC-PULSE")
        with sqlite3.connect(self.env["BL_DB"]) as c:
            key = c.execute("SELECT key FROM tickets WHERE project='MC-PULSE' ORDER BY id DESC LIMIT 1").fetchone()[0]
            c.execute("UPDATE tickets SET state=?, meta=json_set(json_set(meta,'$.run_at',?),'$.output',json(?)) WHERE key=?",
                      (state, run_at, json.dumps({"md": md}), key))
        return key

    def test_when_it_is_due(self):
        self.assertIn("waits for 08:00", self.check("07:59")["why"])
        s = self.check("08:10")
        self.assertFalse(s["due"]); self.assertIn("MC-PULSE run (or 30 min)", s["why"])
        s = self.check("08:31")
        self.assertTrue(s["due"]); self.assertIn("no MC-PULSE run since 08:00", s["why"])
        key = self.pulse_run("in_progress", AT("08:00"))
        s = self.check("08:31")
        self.assertFalse(s["due"]); self.assertEqual(s["pulse"], key); self.assertIn("waits for pulse", s["why"])
        s = self.check("10:01")
        self.assertTrue(s["due"]); self.assertIn("still in_progress after 121 min", s["why"])
        with sqlite3.connect(self.env["BL_DB"]) as c:
            c.execute("UPDATE tickets SET state='done' WHERE key=?", (key,))
        s = self.check("08:20")
        self.assertTrue(s["due"]); self.assertIn(f"pulse {key} is done", s["why"])
        self.assertIn("too late", self.check("20:01")["why"])
        self.bl("config", "global", "bot_brief", "false")
        self.assertIn("off", self.check("08:31")["why"])

    def test_yesterdays_pulse_is_not_todays(self):
        self.pulse_run("done", AT("08:00", "2026-12-04"))
        s = self.check("08:10")
        self.assertFalse(s["due"]); self.assertIsNone(s["pulse"])

    def test_wake_once_then_brief_posts_once(self):
        key = self.pulse_run("done", AT("08:00"))
        self.at("08:20")
        self.assertIn("woke the CoS", self.bot("brief", "--due", "--no-wake"))
        self.assertIn("not due: already briefed for 2026-12-05", self.bot("brief", "--due", "--no-wake"))
        r = self.rows("cos")
        self.assertEqual(len(r), 1)
        self.assertEqual((r[0]["from_actor"], r[0]["ticket"], r[0]["quiet"]), ("event", key, None))
        for want in ("Morning brief for 2026-12-05", "bl team status", "GROWTH (Growth, head growth)", "OPS (Ops, no head)",
                     "bot ask NAME", "bot brief -", "TL;DR: sign-ups 41/wk", f"bl show {key}"):
            self.assertIn(want, r[0]["body"])
        # the inbox wake runs the CoS; its turn writes the brief
        self.env["FAKE_BRIEF"] = BRIEF
        self.assertIn("cos: resume", self.bot("wake", "--due"))
        b = json.loads(self.bot("brief", "show", "--json"))
        self.assertEqual((b["day"], b["bot"], b["body"], b["pulse"]), ("2026-12-05", "cos", BRIEF, key))
        posts = json.loads(self.bot("outbox", "--json"))
        self.assertEqual([(p["id"], p["label"], p["text"]) for p in posts], [(b["post"], "Chief of Staff, morning brief", BRIEF)])
        # again the same day: chito's copy changes, Slack doesn't get a second post
        out = self.bot("brief", "Updated brief", env={"BL_BOT": "cos"})
        self.assertIn("not posted again", out)
        self.assertEqual(json.loads(self.bot("brief", "show", "--json"))["body"], "Updated brief")
        self.assertEqual(len(json.loads(self.bot("outbox", "--json"))), 1)
        # the brief doesn't use up the CoS's bot_posts_per_day
        self.bl("config", "global", "bot_posts_per_day", "1")
        self.assertIn("queued", self.bot("post", "One more thing", env={"BL_BOT": "cos"}))

    def test_brief_guards(self):
        r = self.bot("brief", "Mine", env={"BL_BOT": "growth"}, ok=False)
        self.assertIn("only the Chief of Staff", r.stderr)
        r = self.bot("brief", "\n".join(f"line {i}" for i in range(33)), env={"BL_BOT": "cos"}, ok=False)
        self.assertIn("keep it to 32 non-blank lines", r.stderr)
        r = self.bot("brief", "--now", env={"BL_BOT": "cos"}, ok=False)
        self.assertIn("daemon's or the owner's", r.stderr)
        self.assertIn("(no brief yet)", self.bot("brief", "show"))

    def test_by_hand(self):
        self.at("07:00")   # before the slot: --now wakes it anyway, once
        self.assertIn("woke the CoS", self.bot("brief", "--now", "--no-wake"))
        r = self.bot("brief", "--now", "--no-wake", ok=False)
        self.assertIn("already briefed", r.stderr)
        self.assertIn("woke the CoS", self.bot("brief", "--now", "--no-wake", "--force"))
        self.assertEqual(len(self.rows("cos")), 2)

    def test_late_brief_and_stale_pulse(self):
        old = self.pulse_run("done", AT("08:00", "2026-12-04"))
        today = self.pulse_run("failed", AT("08:00"))
        self.at("08:20")
        self.bot("brief", "--due", "--no-wake")
        body = self.rows("cos")[0]["body"]
        self.assertIn(f"Today's pulse {today} is failed; this is the last report, from 2026-12-04", body)
        self.assertIn(f"bl show {old}", body)
        self.at("00:10")   # the turn ran past midnight: the brief is the 5th's, kept for chito, not posted
        self.env["BL_BRIEF_NOW"] = AT("00:10", "2026-12-06")
        self.assertIn("too late for Slack", self.bot("brief", "Late one", env={"BL_BOT": "cos"}))
        b = json.loads(self.bot("brief", "show", "--json"))
        self.assertEqual((b["day"], b["post"]), ("2026-12-05", None))
        self.assertEqual(json.loads(self.bot("outbox", "--json")), [])
        self.env["BL_BRIEF_NOW"] = AT("08:31", "2026-12-06")   # the 6th still gets its own brief
        self.assertTrue(json.loads(self.bot("brief", "--check", "--json"))["due"])

    def test_old_pulse_left_out(self):
        # a paused pulse: its last report is days old, so the brief must not quote its numbers (MC-COST-LAB-23)
        old = self.pulse_run("done", AT("08:00", "2026-12-01"))
        self.at("08:31")
        self.bot("brief", "--due", "--no-wake")
        body = self.rows("cos")[0]["body"]
        self.assertNotIn(old, body)
        self.assertNotIn("sign-ups 41/wk", body)
        self.assertIn("No current pulse report; use the numbers in team status", body)

    def test_cos_rules_and_tools(self):
        home = (self.d / "bots" / "cos" / "CLAUDE.md").read_text()
        self.assertIn("bot brief - <<'EOF'", home)
        self.assertNotIn("bot brief", (self.d / "bots" / "growth" / "CLAUDE.md").read_text())
        self.at("08:31")
        self.bot("brief", "--due", "--no-wake")
        self.bot("wake", "--due")
        argv = [c for c in self.calls() if c["bl_inbox"]][0]["argv"]
        self.assertIn("Bash(bot brief:*)", " ".join(argv))


if __name__ == "__main__":
    unittest.main()
