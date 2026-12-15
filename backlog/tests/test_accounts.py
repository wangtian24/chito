"""Claude accounts (accounts.py): pick per project, fall back when one is at its usage limit, pause only when all are,
link a second config dir to ~/.claude, and cld picks the right CLAUDE_CONFIG_DIR.
Run: python3 -m unittest discover backlog/tests"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"


class AccountsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = Path(self.tmp.name)
        self.home = d / "claude-home"
        (self.home / "projects").mkdir(parents=True)
        (self.home / "skills").mkdir()
        (self.home / "settings.json").write_text("{}")
        (self.home / ".claude.json").write_text(json.dumps({"mcpServers": {"x": {}}, "oauthAccount": {"emailAddress": "a@b"}}))
        (self.home / ".credentials.json").write_text("secret")
        self.alt = d / "alt"
        self.env = {**os.environ, "BL_HOME": str(d), "BL_DB": str(d / "t.db"), "BL_AGENT": "test",
                    "BL_CLAUDE_HOME": str(self.home), "BL_CLAUDE_BIN": "false"}
        self.env.pop("CLAUDE_CONFIG_DIR", None)
        self.bl("init")
        self.bl("project", "add", "P")

    def tearDown(self):
        self.tmp.cleanup()

    def bl(self, *a, ok=True):
        r = subprocess.run([sys.executable, str(BIN / "bl"), *a], env=self.env, capture_output=True, text=True)
        if ok:
            self.assertEqual(r.returncode, 0, r.stderr)
        return r

    def py(self, code):
        """Run code with bl's globals (G) and a connection (c) on the test DB; returns its printed JSON."""
        src = ("import runpy, sys, json; sys.argv=['bl']; G = runpy.run_path(%r, run_name='bl_mod'); c = G['connect']()\n" % str(BIN / "bl")) + code
        r = subprocess.run([sys.executable, "-c", src], env=self.env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout.strip().splitlines()[-1])

    def add_alt(self):
        r = self.bl("account", "add", "alt", "--dir", str(self.alt))
        self.assertIn("added account alt", r.stdout)

    def test_add_links_shared_dirs_but_not_the_sign_in(self):
        self.add_alt()
        self.assertTrue((self.alt / "projects").is_symlink())
        self.assertEqual((self.alt / "projects").resolve(), (self.home / "projects").resolve())
        self.assertTrue((self.alt / "skills").is_symlink())
        self.assertFalse((self.alt / ".credentials.json").exists())
        cj = json.loads((self.alt / ".claude.json").read_text())
        self.assertIn("mcpServers", cj)
        self.assertNotIn("oauthAccount", cj)

    def test_pick_and_fallback(self):
        self.add_alt()
        A = "A = G['accounts']\n"
        self.assertEqual(self.py(A + "print(json.dumps(A.pick(c, 'P')))"), "main")
        self.bl("account", "use", "P", "alt")
        self.assertEqual(self.py(A + "print(json.dumps(A.pick(c, 'P')))"), "alt")
        # alt at its limit: P falls back to main, no pause
        out = self.py(A + "G['note_quota'](c, None, \"You've hit your 5-hour limit\", 'test', project='P', account='alt')\n"
                      "print(json.dumps([A.pick(c, 'P'), G['quota_until'](c, 'P'), G['quota_until'](c)]))")
        self.assertEqual(out, ["main", None, None])
        # alt only: P waits
        self.bl("account", "use", "P", "2", "--no-fallback")
        out = self.py(A + "print(json.dumps([A.pick(c, 'P'), bool(G['quota_until'](c, 'P')), G['quota_until'](c)]))")
        self.assertEqual(out, [None, True, None])
        # both at their limits: everything waits
        out = self.py(A + "G['note_quota'](c, None, 'usage limit reached', 'test', account='main')\n"
                      "print(json.dumps([bool(G['quota_until'](c)), G['claim'](c, 'P', mode='daemon')[0]]))")
        self.assertEqual(out, [True, None])
        self.bl("account", "clear")
        self.assertIsNone(self.py("print(json.dumps(G['quota_until'](c)))"))

    def test_adopted_worker_keeps_its_account(self):
        """A daemon reload re-adopts running workers: a usage limit one of them hits later marks its account (runs
        fall back to the other one), not its whole project (2026-12-14: MC-MAP-ASSETS paused while personal was free)."""
        self.add_alt()
        log = Path(self.tmp.name) / "w.log"
        log.write_text("You've hit your 5-hour limit · resets 9:50pm (America/Los_Angeles)\n")
        out = self.py(
            "import subprocess, os\n"
            "c.execute(\"INSERT INTO tickets(key, project, title, state, claimed_by, attempts, meta, labels, created, updated) "
            "VALUES('P-1','P','work','in_progress','daemon:999999:x',1,'{}','[]',?,?)\", (G['now'](), G['now']()))\n"
            "w = subprocess.Popen(['sleep', '0.3'])\n"
            "G['event'](c, 'spawn', 'P-1', body='started', actor='daemon:999999:x', "
            "data={'pid': w.pid, 'log': %r, 'account': 'main'})\n"
            "c.commit()\n"
            "ch = G['adopt_workers'](c, 'daemon:%%d:y' %% os.getpid())\n"
            "acct = ch['P-1'][0].bl_account\n"
            "w.wait(); ch['P-1'][0].returncode = 1\n"
            "G['collect_children'](c, ch, 'test')\n"
            "print(json.dumps([acct, G['accounts'].pick(c, 'P'), G['quota_until'](c, 'P'), G['ticket'](c, 'P-1')['state']]))" % str(log))
        self.assertEqual(out, ["main", "alt", None, "todo"])

    def test_apply_sets_config_dir_and_resume_flag(self):
        out = self.py("e = {'CLAUDE_CONFIG_DIR': 'x'}; n = G['accounts'].apply(c, 'P', e)\n"
                      "print(json.dumps([n, e.get('CLAUDE_CONFIG_DIR'), G['accounts'].resume_flags(c)]))")
        self.assertEqual(out, ["main", None, []])
        self.add_alt()
        self.bl("account", "use", "P", "alt")
        out = self.py("e = {}; n = G['accounts'].apply(c, 'P', e)\n"
                      "print(json.dumps([n, e.get('CLAUDE_CONFIG_DIR'), G['accounts'].resume_flags(c)]))")
        self.assertEqual(out, ["alt", str(self.alt), ["--allow-account-switch"]])

    def test_usage_marks_and_lifts_limits(self):
        self.add_alt()
        import time
        exp = int(time.time() * 1000) + 3600_000
        (self.alt / ".credentials.json").write_text(json.dumps({"claudeAiOauth": {"accessToken": "sk-ant-oat-SECRETVALUE", "expiresAt": exp,
                                                                                 "subscriptionType": "max", "rateLimitTier": "t5"}}))
        usage = Path(self.tmp.name) / "usage.json"
        self.env.update({"BL_NO_KEYCHAIN": "1", "BL_CLAUDE_USAGE_URL": usage.as_uri()})
        usage.write_text(json.dumps({"five_hour": None, "seven_day": {"utilization": 100.0, "utilization_precise": 100.0,
                                                                      "resets_at": "2099-01-01T11:59:59.8+00:00"}}))
        d = json.loads(self.bl("account", "usage", "--json").stdout)
        alt = next(a for a in d["accounts"] if a["name"] == "alt")
        self.assertEqual(alt["windows"]["seven_day"]["pct"], 100.0)
        self.assertEqual(alt["limited_until"], "2099-01-01T11:59:59Z")
        self.assertEqual(alt["plan"], "max")
        self.assertEqual(alt["cld"], "cld 2")
        self.assertNotIn("SECRETVALUE", json.dumps(d))                      # the token never leaves read_oauth
        main = next(a for a in d["accounts"] if a["name"] == "main")
        self.assertTrue(main["usage_error"])                         # no readable token for main in this test
        self.assertEqual(d["next"], "main")
        # room again: the recorded limit lifts
        usage.write_text(json.dumps({"seven_day": {"utilization": 12.0, "resets_at": "2099-01-01T11:59:59+00:00"}}))
        d = json.loads(self.bl("account", "usage", "--json").stdout)
        self.assertIsNone(next(a for a in d["accounts"] if a["name"] == "alt")["limited_until"])
        # stored: details reads it back without a request
        d = json.loads(self.bl("account", "details", "--json").stdout)
        self.assertEqual(next(a for a in d["accounts"] if a["name"] == "alt")["windows"]["seven_day"]["pct"], 12.0)

    def test_order_stop_at_and_resync(self):
        self.add_alt()
        self.assertIn("1 alt", self.bl("account", "order", "alt", "main").stdout)
        self.assertEqual(self.py("print(json.dumps(G['accounts'].pick(c, 'P')))"), "alt")
        self.bl("account", "stop-at", "alt", "80")
        import time
        (self.alt / ".credentials.json").write_text(json.dumps({"claudeAiOauth": {"accessToken": "x", "expiresAt": int(time.time() * 1000) + 3600_000}}))
        usage = Path(self.tmp.name) / "usage.json"
        self.env.update({"BL_NO_KEYCHAIN": "1", "BL_CLAUDE_USAGE_URL": usage.as_uri()})
        usage.write_text(json.dumps({"five_hour": {"utilization": 81.0, "resets_at": "2099-01-01T05:00:00+00:00"}}))
        d = json.loads(self.bl("account", "usage", "--json").stdout)
        alt = d["accounts"][0]
        self.assertEqual((alt["name"], alt["stop_at"], alt["limited_until"]), ("alt", 80, "2099-01-01T05:00:00Z"))
        self.assertEqual(d["next"], "main")          # alt kept its last 20% for you: work goes to main
        usage.write_text(json.dumps({"five_hour": {"utilization": 70.0, "resets_at": "2099-01-01T05:00:00+00:00"}}))
        d = json.loads(self.bl("account", "usage", "--json").stdout)
        self.assertEqual(d["next"], "alt")
        # something new in ~/.claude (agents/) and a new MCP server reach the account on the next refresh
        (self.home / "agents").mkdir()
        (self.home / ".claude.json").write_text(json.dumps({"mcpServers": {"x": {}, "y": {}}}))
        self.bl("account", "usage", "--quiet")
        self.assertTrue((self.alt / "agents").is_symlink())
        self.assertEqual(sorted(json.loads((self.alt / ".claude.json").read_text())["mcpServers"]), ["x", "y"])

    def test_codex_workforce_stop_at_and_uses(self):
        cx = Path(self.tmp.name) / "codex"
        cx.mkdir()
        (cx / "auth.json").write_text(json.dumps({"auth_mode": "chatgpt", "tokens": {"access_token": "SECRETCODEX", "account_id": "a"}}))
        usage = Path(self.tmp.name) / "cxusage.json"
        usage.write_text(json.dumps({"email": "me@x", "plan_type": "plus", "rate_limit": {
            "primary_window": {"used_percent": 91, "limit_window_seconds": 18000, "reset_at": 4070908800},
            "secondary_window": {"used_percent": 20, "limit_window_seconds": 604800, "reset_at": 4071081600}}}))
        self.env.update({"CODEX_HOME": str(cx), "BL_CODEX_USAGE_URL": usage.as_uri(), "BL_CODEX_BIN": "true",
                         "BL_NO_KEYCHAIN": "1", "BL_CLAUDE_USAGE_URL": usage.as_uri()})
        self.bl("config", "P", "harness", "codex")                      # assigning it is logged
        self.bl("provider", "stop-at", "codex", "90")
        d = json.loads(self.bl("account", "usage", "--json").stdout)
        self.assertNotIn("SECRETCODEX", json.dumps(d))
        self.assertEqual(d["codex"]["windows"]["five_hour"]["pct"], 91.0)
        self.assertEqual(d["codex"]["plan"], "plus")
        self.assertEqual(d["codex"]["limited_until"], "2099-01-01T00:00:00Z")   # 91% >= its 90%: ticket work waits
        self.assertEqual(d["codex"]["projects"], ["P"])
        self.assertTrue(self.py("print(json.dumps(bool(G['quota_until'](c, 'P'))))"))
        self.bl("provider", "log", "codex", "review", "--who", "sess-1", "--detail", "gpt, repo, ok")
        uses = json.loads(self.bl("provider", "uses", "codex", "--json").stdout)
        self.assertEqual([u["purpose"] for u in uses], ["review", "assigned"])
        # out of the workforce: it can't be assigned to a project or ticket
        self.bl("provider", "workforce", "codex", "off")
        r = self.bl("config", "P", "harness", "codex", ok=False)
        self.assertIn("not in the workforce", r.stderr)

    def test_rm_default_when_another_exists(self):
        self.add_alt()
        self.bl("account", "rm", "main")
        out = self.py("print(json.dumps([a['name'] for a in G['accounts'].configured(c)]))")
        self.assertEqual(out, ["alt"])
        r = self.bl("account", "rm", "alt", ok=False)
        self.assertNotEqual(r.returncode, 0)

    def test_cld(self):
        self.add_alt()
        bindir = Path(self.tmp.name) / "bin"
        bindir.mkdir()
        fake = bindir / "claude"
        fake.write_text('#!/bin/sh\necho "dir=${CLAUDE_CONFIG_DIR:-default} args=$*"\n')
        fake.chmod(0o755)
        blw = bindir / "bl"
        blw.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{BIN / "bl"}" "$@"\n')
        blw.chmod(0o755)
        env = {**self.env, "BL": str(blw), "CLD_CLAUDE_BIN": str(fake)}

        def cld(*a):
            return subprocess.run([str(BIN / "cld"), *a], env=env, capture_output=True, text=True)
        self.assertEqual(cld().stdout.strip(), "dir=default args=")
        self.assertEqual(cld("2", "-c").stdout.strip(), f"dir={self.alt} args=-c")
        self.assertEqual(cld("alt").stdout.strip(), f"dir={self.alt} args=")
        self.assertEqual(cld("1").stdout.strip(), "dir=default args=")
        self.assertEqual(cld("fix the bug").stdout.strip(), "dir=default args=fix the bug")   # not an account: a prompt
        self.assertNotEqual(cld("7").returncode, 0)
        self.bl("account", "use", "global", "alt")
        self.assertEqual(cld().stdout.strip(), f"dir={self.alt} args=")


if __name__ == "__main__":
    unittest.main()
