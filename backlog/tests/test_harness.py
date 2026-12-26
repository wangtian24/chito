import json
import re
import os
import runpy
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path


class HarnessTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        old = {k: os.environ.get(k) for k in ("BL_HOME", "BL_DB")}
        self.addCleanup(lambda: [os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
                                 for k, v in old.items()])
        os.environ["BL_HOME"] = self.tmp.name
        os.environ["BL_DB"] = str(Path(self.tmp.name) / "backlog.db")
        self.bl = runpy.run_path(str(Path(__file__).parents[1] / "bin" / "bl"))
        self.c = self.bl["connect"]()
        self.addCleanup(self.c.close)
        for key in ("A", "B"):
            self.c.execute("INSERT INTO projects(key,name,status,executor,created,updated) VALUES(?,?,'executing','daemon','x','x')", (key, key))
            self.c.execute("INSERT INTO tickets(key,project,title,state,created,updated) VALUES(?,?,'task','todo','x','x')", (key + "-1", key))

    def test_command_selection_and_model_defaults(self):
        t = self.c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone()
        model = self.bl["model_for"](self.c, t)
        self.assertEqual(model, "opus")
        self.assertEqual(self.bl["worker_command"](self.c, t, model, "prompt")[:2], ["claude", "-p"])

        self.c.execute("INSERT INTO settings VALUES('project:A','harness','\"codex\"')")
        self.assertIsNone(self.bl["model_for"](self.c, t))
        self.assertEqual(self.bl["worker_command"](self.c, t, None, "prompt")[:2],
                         ["codex", "exec"])
        self.assertNotIn("--sandbox", self.bl["worker_command"](self.c, t, None, "prompt"))

        self.c.execute("INSERT INTO settings VALUES('global','model','\"gpt-6.1-sol\"')")
        self.assertEqual(self.bl["model_for"](self.c, t), "gpt-6.1-sol")
        self.c.execute("DELETE FROM settings WHERE scope='global' AND key='model'")

        self.c.execute("UPDATE settings SET value='\"pi\"' WHERE scope='project:A' AND key='harness'")
        self.c.execute("INSERT INTO settings VALUES('project:A','model',?)", (json.dumps("together/moonshotai/Kimi-K3"),))
        model = self.bl["model_for"](self.c, t)
        cmd = self.bl["worker_command"](self.c, t, model, "prompt")
        self.assertEqual(cmd[1:7], ["--print", "--approve", "--provider", "together", "--model", model])

    def test_lean_worker_profile(self):
        # No superpowers install here, so no plugin swap (that's test_superpowers_without_its_hook).
        env = patch.dict(os.environ, {"HOME": self.tmp.name})
        env.start(); self.addCleanup(env.stop)
        t = self.c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone()
        full = self.bl["worker_command"](self.c, t, "opus", "prompt")
        self.assertNotIn("--disallowedTools", full)
        self.c.execute("UPDATE tickets SET labels=? WHERE key='A-1'", (json.dumps(["lean"]),))
        self.c.execute("INSERT INTO settings VALUES('label:lean','worker_profile','\"lean\"')")
        t = self.c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone()
        cmd = self.bl["worker_command"](self.c, t, "opus", "prompt")
        self.assertEqual(cmd[:len(full)], full)   # same prefix; the profile only appends flags
        tools = cmd[cmd.index("--disallowedTools") + 1].split(",")
        self.assertIn("Workflow", tools)
        for used in ("Bash", "Read", "Edit", "Write", "Agent", "Task", "Skill", "ToolSearch", "Monitor", "ScheduleWakeup", "TaskStop"):
            self.assertNotIn(used, tools)
        off = json.loads(cmd[cmd.index("--settings") + 1])["skillOverrides"]
        self.assertEqual(off["anthropic-skills:pdf"], "off")
        for used in ("backlog-worker", "pr-description", "codex-review", "tsuki-client", "wrapup", "mapcouch-local-deploy",
                     "superpowers:systematic-debugging", "dataviz", "map-study"):
            self.assertNotIn(used, off)
        denied = [d["serverName"] for d in json.loads(cmd[cmd.index("--settings") + 1])["deniedMcpServers"]]
        self.assertEqual(denied, ["claude.ai Claude Docs"])
        self.c.execute("INSERT INTO settings VALUES('project:B','harness','\"codex\"')")
        b = self.c.execute("SELECT * FROM tickets WHERE key='B-1'").fetchone()
        self.c.execute("INSERT INTO settings VALUES('global','worker_profile','\"lean\"')")
        self.assertNotIn("--disallowedTools", self.bl["worker_command"](self.c, b, None, "prompt"))

    def test_superpowers_without_its_hook(self):
        # MC-COST-LAB-43: workers turn the installed superpowers plugin off and load a hookless copy of its skills.
        cfg = Path(self.tmp.name) / "cfg"
        src = cfg / "plugins" / "cache" / "superpowers" / "7.0.2"
        (src / "skills" / "systematic-debugging").mkdir(parents=True)
        (src / "hooks").mkdir()
        (src / ".claude-plugin").mkdir()
        (src / ".claude-plugin" / "plugin.json").write_text('{"name": "superpowers"}')
        (cfg / "plugins" / "installed_plugins.json").write_text(json.dumps(
            {"plugins": {"superpowers@claude-plugins-official": [{"installPath": str(src)}]}}))
        t = self.c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone()
        with patch.dict(os.environ, {"HOME": self.tmp.name}):
            cmd = self.bl["worker_command"](self.c, t, "opus", "prompt", str(cfg))
            quiet = Path(cmd[cmd.index("--plugin-dir") + 1])
            self.assertEqual(quiet, Path(self.tmp.name) / "plugins" / "cfg" / "superpowers")
            self.assertEqual(json.loads(cmd[cmd.index("--settings") + 1]),
                             {"enabledPlugins": {"superpowers@claude-plugins-official": False}})
            self.assertEqual(os.readlink(quiet / "skills"), str(src / "skills"))
            self.assertFalse((quiet / "hooks").exists())
            self.assertEqual(json.loads((quiet / ".claude-plugin" / "plugin.json").read_text())["name"], "superpowers")
            # A plugin update moves the install path; the link follows on the next spawn.
            new = src.parent / "7.1.0"
            src.rename(new)
            (cfg / "plugins" / "installed_plugins.json").write_text(json.dumps(
                {"plugins": {"superpowers@claude-plugins-official": [{"installPath": str(new)}]}}))
            self.bl["worker_command"](self.c, t, "opus", "prompt", str(cfg))
            self.assertEqual(os.readlink(quiet / "skills"), str(new / "skills"))
            # Lean merges into the same --settings (one flag).
            self.c.execute("INSERT INTO settings VALUES('global','worker_profile','\"lean\"')")
            cmd = self.bl["worker_command"](self.c, t, "opus", "prompt", str(cfg))
            self.assertEqual(cmd.count("--settings"), 1)
            st = json.loads(cmd[cmd.index("--settings") + 1])
            self.assertIn("skillOverrides", st)
            self.assertEqual(st["enabledPlugins"], {"superpowers@claude-plugins-official": False})
        with patch.dict(os.environ, {"HOME": self.tmp.name}):
            self.c.execute("DELETE FROM settings WHERE key='worker_profile'")
            cmd = self.bl["worker_command"](self.c, t, "opus", "prompt", str(Path(self.tmp.name) / "none"))
            self.assertNotIn("--plugin-dir", cmd)   # not installed: nothing to swap
            self.assertNotIn("--settings", cmd)

    def test_small_tool_output_lines(self):
        lines = self.bl["SMALL_TOOL_OUTPUT_LINES"]
        self.assertTrue(lines.startswith("Keep tool output small;") and lines.endswith("and Read each one once."))
        t = self.c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone()
        plain = self.bl["worker_command"](self.c, t, "opus", "prompt")
        self.assertNotIn("Keep tool output small", plain[plain.index("--append-system-prompt") + 1])
        self.assertEqual(self.bl["worker_instruction"](t, self.c), self.bl["worker_instruction"]())
        self.c.execute("INSERT INTO settings VALUES('label:small-output','worker_tool_output','\"small\"')")
        self.assertNotIn(lines, self.bl["worker_instruction"](t, self.c))   # unlabeled ticket: unchanged
        self.c.execute("UPDATE tickets SET labels=? WHERE key='A-1'", (json.dumps(["small-output"]),))
        t = self.c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone()
        cmd = self.bl["worker_command"](self.c, t, "opus", "prompt")
        ins = cmd[cmd.index("--append-system-prompt") + 1]
        self.assertEqual(ins, self.bl["worker_instruction"]() + "\n" + lines)   # appended at the end: shared prefix kept
        self.c.execute("INSERT INTO settings VALUES('project:B','harness','\"codex\"')")
        self.c.execute("UPDATE tickets SET labels=? WHERE key='B-1'", (json.dumps(["small-output"]),))
        b = self.c.execute("SELECT * FROM tickets WHERE key='B-1'").fetchone()
        self.assertIn(lines, self.bl["worker_command"](self.c, b, None, "prompt")[-1])

    @patch("shutil.which", side_effect=lambda name: name)
    def test_worker_list_works_across_lanes_and_returns_to_primary(self, _which):
        worker_list = [{"harness": "claude", "model": "claude-opus-5-5"},
                       {"harness": "codex", "model": "gpt-6.2-sol"}]
        self.c.execute("INSERT INTO settings VALUES('global','worker_models',?)", (json.dumps(worker_list),))
        self.c.execute("UPDATE tickets SET meta=? WHERE key='A-1'", (json.dumps({"model": "sonnet", "now": True}),))
        ticket = self.bl["ticket"](self.c, "A-1")
        self.assertEqual(self.bl["configured_worker"](self.c, ticket), ("claude", "claude-opus-5-5"))

        limited = self.bl["later"](30)
        self.c.execute("INSERT INTO settings VALUES('global','account_quota',?)", (json.dumps({"main": limited}),))
        for lane in ("daemon", "schedule", "express", "session"):
            self.assertIsNone(self.bl["worker_hold"](self.c, ticket, lane))
            self.assertEqual(self.bl["worker_choice"](self.c, ticket, lane), ("codex", "gpt-6.2-sol"))
        self.assertEqual(self.bl["claim"](self.c, "A", "A-1", "test-agent", mode="daemon")[0]["key"], "A-1")

        self.bl["note_quota"](self.c, "A-1", "status 429 too many requests", "test", harness="codex")
        self.assertIsNone(self.bl["worker_choice"](self.c, ticket, "express"))
        self.c.execute("DELETE FROM settings WHERE key='account_quota'")
        self.assertEqual(self.bl["configured_worker"](self.c, ticket), ("claude", "claude-opus-5-5"))
        self.c.execute("INSERT INTO settings VALUES('global','quota_until',?)", (json.dumps(limited),))
        self.assertEqual(self.bl["worker_hold"](self.c, ticket, "daemon"), f"usage limit until {limited}")
        self.assertEqual(self.bl["worker_hold"](self.c, ticket, "schedule"), f"usage limit until {limited}")
        self.assertIsNone(self.bl["worker_hold"](self.c, ticket, "express"))

    def test_quota_is_project_scoped(self):
        self.bl["note_quota"](self.c, "A-1", "status 429 too many requests", "test")
        self.assertIsNotNone(self.bl["quota_until"](self.c, "A"))
        self.assertIsNone(self.bl["quota_until"](self.c, "B"))
        self.assertEqual([t["key"] for t in self.bl["ready"](self.c, mode="daemon")], ["B-1"])
        self.bl["note_quota"](self.c, None, "status 429 too many requests", "test", project="B")
        self.assertIsNone(self.bl["quota_until"](self.c))

    def test_pi_worker_reports_to_backlog(self):
        fake = Path(self.tmp.name) / "pi"
        fake.write_text('#!/bin/sh\nbl done "$BL_TICKET" -m "fake worker complete" --final\n')
        fake.chmod(0o755)
        self.c.execute("INSERT INTO settings VALUES('project:A','harness','\"pi\"')")
        self.c.execute("INSERT INTO settings VALUES('project:A','model',?)", (json.dumps("together/moonshotai/Kimi-K3"),))
        self.c.execute("UPDATE tickets SET state='in_progress', claimed_by='test-agent', attempts=1 WHERE key='A-1'")
        t = self.c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone()
        with patch.dict(os.environ, {"PATH": self.tmp.name + ":" + os.environ["PATH"], "BL_DAEMON": "1"}):
            proc, log = self.bl["spawn_worker"](self.c, t, "test-agent", "test")
            self.assertEqual(proc.wait(timeout=10), 0)
            log.close()
        self.assertEqual(self.c.execute("SELECT state FROM tickets WHERE key='A-1'").fetchone()[0], "done")
        spawn = self.c.execute("SELECT data FROM events WHERE ticket='A-1' AND kind='spawn'").fetchone()
        self.assertEqual(json.loads(spawn[0])["harness"], "pi")

    def test_session_messages_reach_hooks_once_with_key(self):
        import io, contextlib
        from types import SimpleNamespace as NS
        sid = "11111111-2222-3333-4444-555555555555"
        def run(**kw):
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf), patch.dict(os.environ, {"CLAUDE_CODE_SESSION_ID": "", "BL_TICKET": ""}):
                self.bl["cmd_msg"](NS(json=False, ticket=None, limit=50, **kw))
        run(action="send", target=sid, text=["use", "red"])
        def hook(ev):
            buf = io.StringIO()
            with patch("sys.stdin", io.StringIO(json.dumps({"session_id": sid}))), contextlib.redirect_stdout(buf):
                self.bl["cmd_hook"](NS(event=ev))
            return buf.getvalue()
        key = self.bl["msg_key"](sid)
        self.assertIn(key, hook("session-start"))
        first = json.loads(hook("beat"))["hookSpecificOutput"]["additionalContext"]
        self.assertIn("use red", first); self.assertIn(f"key {key}", first); self.assertIn("bl msg reply 1", first)
        self.assertEqual(hook("beat").strip(), "")          # delivered once
        run(action="send", target=sid, text=["sub"])
        buf = io.StringIO()
        with patch("sys.stdin", io.StringIO(json.dumps({"session_id": sid, "agent_id": "x"}))), contextlib.redirect_stdout(buf):
            self.bl["cmd_hook"](NS(event="beat"))
        self.assertEqual(buf.getvalue().strip(), "")       # a subagent's tool call doesn't take it
        self.assertNotEqual(key, self.bl["msg_key"]("99999999-2222-3333-4444-555555555555"))
        self.assertEqual(json.loads(hook("stop"))["decision"], "block")  # the main thread still gets it  # a stopping session still gets it
        run(action="reply", target="1", text=["done"])
        rows = self.c.execute("SELECT dir, reply_to, body FROM messages ORDER BY id").fetchall()
        self.assertEqual([tuple(r) for r in rows][-1], ("out", 1, "done"))

if __name__ == "__main__":
    unittest.main()


class TldrAndRepoScopeTest(HarnessTest):
    def test_tldr_rule(self):
        ok = self.bl["tldr_problem"]
        self.assertIsNone(ok("Approve PR #12. It adds grid references."))
        self.assertIsNotNone(ok("One. Two. Three. Four."))
        self.assertIsNone(ok("Pick a price:\n- Pro $24.99/yr\n- Founder $49.99\n- Free tier stays"))
        self.assertIsNotNone(ok("\n".join(f"- item {i}" for i in range(8))))
        self.assertIsNotNone(ok(""))

    def test_done_and_fail_store_tldr(self):
        os.environ.pop("BL_AGENT", None)
        self.c.execute("UPDATE tickets SET state='in_progress' WHERE key='A-1'")
        self.c.commit()
        ns = lambda **kw: type("A", (), {"key": "A-1", "message": "long result", "tldr": None, "force": True, "final": True, **kw})()
        self.bl["cmd_fail"](ns(tldr="Build broke on Safari. Retry after the fix."))
        meta = json.loads(self.c.execute("SELECT meta FROM tickets WHERE key='A-1'").fetchone()["meta"])
        self.assertEqual(meta["tldr"]["text"], "Build broke on Safari. Retry after the fix.")
        with self.assertRaises(SystemExit):
            self.bl["cmd_fail"](ns(tldr="One. Two. Three. Four."))

    def test_repo_scope_setting(self):
        self.c.execute("UPDATE projects SET repo='/r/map' WHERE key='A'")
        self.c.execute("INSERT INTO settings VALUES('repo:/r/map','review','\"self\"')")
        self.assertEqual(self.bl["setting"](self.c, "review", "A"), "self")
        self.c.execute("INSERT INTO settings VALUES('project:A','review','\"pr\"')")
        self.assertEqual(self.bl["setting"](self.c, "review", "A"), "pr")
        self.assertNotEqual(self.bl["setting"](self.c, "review", "B"), "self")

    def test_tldr_edge_shapes(self):
        ok = self.bl["tldr_problem"]
        self.assertIsNotNone(ok("A. B. C. D. E. F.\n- ok"))
        self.assertIsNone(ok(["first", "second"]))
        self.assertIsNotNone(ok(None))

    def test_tldr_backfill_retries_once(self):
        self.c.execute("UPDATE tickets SET assignee='human', result='r' WHERE key='A-1'")
        upd = self.c.execute("SELECT updated FROM tickets WHERE key='A-1'").fetchone()["updated"]
        meta = {"tldr_try": {"updated": upd, "tries": 1, "error": "too long"}}
        self.c.execute("UPDATE tickets SET meta=? WHERE key='A-1'", (json.dumps(meta),))
        self.assertIn("A-1", [t["key"] for t, _ in self.bl["waiting_without_tldr"](self.c)])
        t = self.c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone()
        self.assertIn("rejected (too long)", self.bl["tldr_prompt"](t, None))
        meta["tldr_try"]["tries"] = 2
        self.c.execute("UPDATE tickets SET meta=? WHERE key='A-1'", (json.dumps(meta),))
        self.assertNotIn("A-1", [t["key"] for t, _ in self.bl["waiting_without_tldr"](self.c)])

    def _gh(self, state):
        from types import SimpleNamespace
        return patch("subprocess.run", return_value=SimpleNamespace(returncode=0, stdout=state + "\n"))

    def _state(self):
        return self.c.execute("SELECT state FROM tickets WHERE key='A-1'").fetchone()["state"]

    def test_done_waits_for_pr_merge(self):
        from argparse import Namespace
        url = "PR https://github.com/o/r/pull/7 open"
        self.c.execute("UPDATE tickets SET state='in_review', result=? WHERE key='A-1'", (url,))
        approve = Namespace(key="A-1", state="done", reset=False, reason="from chito", force_merge=False)
        with self._gh("OPEN"), self.assertRaises(SystemExit):
            self.bl["cmd_move"](approve)
        self.assertEqual(self._state(), "in_review")
        with self._gh("OPEN"):   # worker's bl done on an in_review ticket stays with the human
            self.bl["cmd_done"](Namespace(key="A-1", message=None, tldr=None, force=False, final=True, force_merge=False))
        self.assertEqual(self._state(), "in_review")
        with self._gh("MERGED"):
            self.bl["cmd_move"](approve)
        self.assertEqual(self._state(), "done")

    def test_done_without_pr_or_forced(self):
        from argparse import Namespace
        self.c.execute("UPDATE tickets SET state='in_review', result='no PR, a doc' WHERE key='A-1'")
        self.bl["cmd_move"](Namespace(key="A-1", state="done", reset=False, reason=None, force_merge=False))
        self.assertEqual(self._state(), "done")
        self.c.execute("UPDATE tickets SET state='in_review', result='https://github.com/o/r/pull/8' WHERE key='A-1'")
        with self._gh("CLOSED"):
            self.bl["cmd_move"](Namespace(key="A-1", state="done", reset=False, reason=None, force_merge=True))
        self.assertEqual(self._state(), "done")

    def test_prompt_shows_project_now(self):
        c = self.c
        c.execute("INSERT INTO tickets(key,project,title,state,created,updated,started) VALUES('A-2','A','sibling work','in_progress','x','x','x')")
        c.execute("INSERT INTO tickets(key,project,title,state,result,created,updated,finished) VALUES('A-3','A','landed','done','PR #9 merged\nmore','x','x','y')")
        c.execute("INSERT INTO tickets(key,project,title,state,created,updated,started) VALUES('B-2','B','other project','in_progress','x','x','x')")
        t = c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone()
        p = self.bl["build_prompt"](c, t)
        self.assertIn("## Project area: A", p)
        self.assertIn("- A-2 sibling work", p)
        self.assertIn("- A-3 landed: PR #9 merged", p)
        self.assertNotIn("B-2", p)
        self.assertNotIn("more", p.split("## Project area: A")[1].split("## Protocol")[0])

    def test_project_area_notes(self):
        c, bl = self.c, self.bl
        c.execute("INSERT INTO tickets(key,project,title,state,created,updated,started) VALUES('A-2','A','sibling','in_progress','x','x','x')")
        ns = lambda **k: type("A", (), k)
        bl["add_note"](ns(target="A-2", text=["render.js", "drawRiver"]), "touching")
        bl["add_note"](ns(target="A-2", text=["render.js only"]), "touching")
        bl["add_note"](ns(target="A", text=["Generate groups are land, terrain, type"]), "memory")
        bl["add_note"](ns(target="A-2", text=["renamed GROUPS.roads"]), "msg")
        bl["add_note"](ns(target="B", text=["other project fact"]), "memory")
        p = bl["build_prompt"](c, c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone())
        self.assertIn("Generate groups are land, terrain, type", p)
        self.assertIn("renamed GROUPS.roads", p)
        self.assertIn("- A-2 sibling · touching: render.js only", p)
        self.assertNotIn("drawRiver", p)
        self.assertNotIn("other project fact", p)
        c.execute("UPDATE tickets SET state='done' WHERE key='A-2'")
        self.assertEqual(bl["touching_of"](c, "A"), {})
        mid = c.execute("SELECT id FROM notes WHERE kind='memory' AND project='A'").fetchone()[0]
        bl["cmd_forget"](ns(id=mid))
        p = bl["build_prompt"](c, c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone())
        self.assertNotIn("Generate groups", p)
        wi = bl["worker_instruction"](c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone())
        self.assertIn("bl area $BL_PROJECT", wi)
        # one text for every ticket, so the cached system-prompt prefix is shared across workers (MC-COST-LAB-2)
        self.assertNotIn("A-1", wi)
        self.assertEqual(wi, bl["worker_instruction"](c.execute("SELECT * FROM tickets WHERE key='A-2'").fetchone()))
        self.assertIn("bl area A", p)   # the per-ticket prompt still names the project

    def test_stop_project_work_releases_held_tickets(self):
        c, bl = self.c, self.bl
        c.execute("UPDATE tickets SET state='in_progress', claimed_by='orchs:A:1', attempts=1 WHERE key='A-1'")
        c.execute("INSERT INTO tickets(key,project,title,state,claimed_by,attempts,created,updated) VALUES('A-2','A','w','in_progress','daemon:9:1',1,'x','x')")
        c.execute("INSERT INTO tickets(key,project,title,state,claimed_by,created,updated) VALUES('A-3','A','me','in_progress','cc:abcd','x','x')")
        with patch.dict(bl["stop_project_work"].__globals__, project_processes=lambda *a, **k: []):
            n, rel = bl["stop_project_work"](c, "A", "switched", orchestrators_only=True)
            self.assertEqual(rel, ["A-1"])
            n, rel = bl["stop_project_work"](c, "A", "paused")
            self.assertEqual(rel, ["A-2"])
        st = dict(c.execute("SELECT key, state FROM tickets WHERE project='A'").fetchall())
        self.assertEqual(st, {"A-1": "todo", "A-2": "todo", "A-3": "in_progress"})
        self.assertEqual(c.execute("SELECT attempts FROM tickets WHERE key='A-2'").fetchone()[0], 0)

    def test_red_main_banner_and_guard(self):
        c, bl = self.c, self.bl
        c.execute("UPDATE projects SET repo='/tmp/r' WHERE key='A'")
        repo = str(Path("/tmp/r").resolve())
        h = {"state": "red", "red_sha": "a" * 40, "green_sha": "b" * 40, "suites": "e2e:ux", "ticket": "A-9", "since": "x"}
        c.execute("INSERT INTO settings VALUES(?,?,?)", (f"repo:{repo}", "main_health", json.dumps(h)))
        p = bl["build_prompt"](c, c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone())
        self.assertIn("MAIN IS RED", p)
        self.assertIn("git rebase bbbbbbbbb", p)
        g = bl["pre_tool_guard"]
        with patch.dict(os.environ, {"BL_TICKET": "A-1"}):
            self.assertTrue(g(c, {"tool_name": "Bash", "tool_input": {"command": "gh pr merge 3 --squash"}}))
            self.assertTrue(g(c, {"tool_name": "Bash", "tool_input": {"command": "git pull --rebase origin main"}}))
            self.assertIsNone(g(c, {"tool_name": "Bash", "tool_input": {"command": "git rebase bbbbbbb"}}))
            self.assertIsNone(g(c, {"tool_name": "Bash", "tool_input": {"command": "npm test"}}))
        with patch.dict(os.environ, {"BL_TICKET": "A-9"}):
            self.assertIsNone(g(c, {"tool_name": "Bash", "tool_input": {"command": "gh pr merge 3"}}))
        c.execute("UPDATE settings SET value=? WHERE key='main_health'", (json.dumps({"state": "green", "green_sha": "c"}),))
        with patch.dict(os.environ, {"BL_TICKET": "A-1"}):
            self.assertIsNone(g(c, {"tool_name": "Bash", "tool_input": {"command": "gh pr merge 3"}}))

    def test_reclaim_resumes_previous_session(self):
        c, bl = self.c, self.bl
        wt = Path(self.tmp.name) / "wt"; wt.mkdir()
        home = Path(self.tmp.name) / "home"
        slug = re.sub(r"[^A-Za-z0-9]", "-", str(wt.resolve()))
        (home / ".claude" / "projects" / slug).mkdir(parents=True)
        (home / ".claude" / "projects" / slug / "sid-1.jsonl").write_text("{}")
        ins = "INSERT INTO events(ticket,project,kind,actor,body,at,session_id) VALUES('A-1','A',?,?,?,?,?)"
        c.execute(ins, ("claim", "daemon:1:1", "claimed", "1", None))
        c.execute(ins, ("note", "daemon:1:1", "touching x", "2", "sid-1"))
        c.execute(ins, ("state", "user:me", "in_progress → todo: project paused", "3", None))
        c.execute(ins, ("claim", "daemon:1:2", "claimed", "4", None))
        t = c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone()
        with patch.dict(os.environ, {"HOME": str(home)}):
            sid, why = bl["previous_session"](c, t, str(wt))
            self.assertEqual(sid, "sid-1")
            self.assertIn("project paused", why)
            (home / ".claude" / "projects" / slug / "sid-1.jsonl").unlink()
            self.assertEqual(bl["previous_session"](c, t, str(wt)), (None, None))
        self.assertIn("resuming backlog ticket A-1", bl["resume_prompt"](t, why))

    def test_speculation_ready_done_and_unstage(self):
        c, bl = self.c, self.bl
        c.execute("INSERT INTO tickets(key,project,title,state,created,updated) VALUES('A-2','A','follower','todo','x','x')")
        c.execute("INSERT INTO deps(ticket,blocker) VALUES('A-2','A-1')")
        c.execute("UPDATE tickets SET state='in_progress', claimed_by='w1', meta=? WHERE key='A-1'",
                  (json.dumps({"staged": {"branch": "feat-a"}}),))
        keys = lambda: [t["key"] for t in bl["ready"](c, "A")]
        self.assertEqual(keys(), [])                       # speculate off: a staged blocker still blocks
        c.execute("INSERT INTO settings VALUES('project:A','speculate','true')")
        self.assertEqual(keys(), ["A-2"])                  # speculate on: the follower may start
        c.execute("UPDATE tickets SET title='Deploy A to production' WHERE key='A-2'")
        self.assertEqual(keys(), [])                       # deploys never start speculatively
        c.execute("UPDATE tickets SET title='follower', meta=? WHERE key='A-2'", (json.dumps({"speculate": False}),))
        self.assertEqual(keys(), [])                       # nor tickets that opt out
        c.execute("UPDATE tickets SET meta='{}' WHERE key='A-2'")
        self.assertEqual(bl["speculative_bases"](c, "A-2"), [("A-1", "feat-a", None)])
        self.assertIn("blocked by unfinished A-1", bl["blockers_unfinished_reason"](c, "A-2"))
        with patch.dict(os.environ, {"BL_TICKET": "A-2"}):
            self.assertTrue(bl["pre_tool_guard"](c, {"tool_name": "Bash", "tool_input": {"command": "gh pr merge 5"}}))
        c.execute("UPDATE tickets SET state='in_progress', claimed_by='w2' WHERE key='A-2'")
        bl["release_ticket"](c, c.execute("SELECT * FROM tickets WHERE key='A-1'").fetchone(), "tests failed")
        self.assertNotIn("staged", json.loads(c.execute("SELECT meta FROM tickets WHERE key='A-1'").fetchone()[0]))
        self.assertTrue(c.execute("SELECT 1 FROM events WHERE ticket='A-2' AND body LIKE '%went back%'").fetchone())
        c.execute("UPDATE tickets SET state='done' WHERE key='A-1'")
        self.assertIsNone(bl["blockers_unfinished_reason"](c, "A-2"))

    def test_stacked_pr_on_blocker_waiting_for_human_merge(self):
        from argparse import Namespace
        c, bl = self.c, self.bl
        c.execute("INSERT INTO settings VALUES('project:A','speculate','true')")
        c.execute("INSERT INTO settings VALUES('project:A','review','\"pr\"')")
        c.execute("INSERT INTO tickets(key,project,title,state,created,updated) VALUES('A-2','A','follower','todo','x','x')")
        c.execute("INSERT INTO deps(ticket,blocker) VALUES('A-2','A-1')")
        c.execute("UPDATE tickets SET state='in_review', meta=? WHERE key='A-1'", (json.dumps({"staged": {"branch": "feat-a"}}),))
        self.assertEqual([t["key"] for t in bl["ready"](c, "A")], ["A-2"])
        self.assertEqual(bl["speculative_bases"](c, "A-2"), [("A-1", "feat-a", None)])
        c.execute("UPDATE tickets SET state='in_progress', claimed_by='w2' WHERE key='A-2'")
        done = lambda final=False: bl["cmd_done"](Namespace(key="A-2", message=None, tldr=None, force=False, final=final, force_merge=False))
        with patch.dict(os.environ, {"BL_AGENT": "w2"}):
            with self.assertRaises(SystemExit):
                done(final=True)                               # merging on an unmerged blocker is still refused
            done()
        self.assertEqual(c.execute("SELECT state FROM tickets WHERE key='A-2'").fetchone()[0], "in_review")
        with self.assertRaises(SystemExit):
            done()                                             # approving the stacked PR waits for the blocker
        c.execute("UPDATE tickets SET meta='{}' WHERE key='A-1'")
        c.execute("UPDATE tickets SET state='in_progress', claimed_by='w2' WHERE key='A-2'")
        with patch.dict(os.environ, {"BL_AGENT": "w2"}), self.assertRaises(SystemExit):
            done()                                             # an unstaged blocker gives no branch to stack on

    def test_park_waits_for_blockers_then_resumes(self):
        c, bl = self.c, self.bl
        c.execute("INSERT INTO tickets(key,project,title,state,created,updated) VALUES('A-2','A','follower','in_progress','x','x')")
        c.execute("UPDATE tickets SET claimed_by='w2' WHERE key='A-2'")
        c.execute("INSERT INTO deps(ticket,blocker) VALUES('A-2','A-1')")
        c.execute("UPDATE tickets SET state='in_progress', claimed_by='w1' WHERE key='A-1'")
        ns = lambda **k: type("A", (), {"force": False, "until": None, "pr": "https://x/pr/2", **k})
        with patch.dict(os.environ, {"BL_AGENT": "w2"}):
            bl["cmd_park"](ns(key="A-2"))
        t2 = c.execute("SELECT * FROM tickets WHERE key='A-2'").fetchone()
        self.assertEqual(t2["state"], "todo")
        self.assertEqual(bl["park_waiting"](c, t2), "blockers")
        c.execute("UPDATE tickets SET meta=json_set(meta,'$.staged',json('{\"branch\":\"f\"}')) WHERE key='A-2'")
        bl["cmd_park"].__globals__["release_ticket"](c, c.execute("SELECT * FROM tickets WHERE key='A-2'").fetchone(), "parked: x", keep_staged=True)
        self.assertIn("staged", json.loads(c.execute("SELECT meta FROM tickets WHERE key='A-2'").fetchone()[0]))
        self.assertNotIn("A-2", [t["key"] for t in bl["ready"](c, "A")])
        c.execute("INSERT INTO settings VALUES('project:A','speculate','true')")
        c.execute("UPDATE tickets SET meta=? WHERE key='A-1'", (json.dumps({"staged": {"branch": "b"}}),))
        self.assertNotIn("A-2", [t["key"] for t in bl["ready"](c, "A")])   # parked: speculation doesn't wake it
        c.execute("UPDATE tickets SET state='done' WHERE key='A-1'")
        self.assertIn("A-2", [t["key"] for t in bl["ready"](c, "A")])
        self.assertIn("rebase your branch onto origin/main", bl["resume_prompt"](t2, "in_progress → todo: parked: PR ready"))

    def test_project_cap_unlimited_by_default(self):
        self.assertIsNone(self.bl["project_cap"](self.c, "A"))
        self.c.execute("INSERT INTO settings VALUES('project:A','max_parallel','2')")
        self.assertEqual(self.bl["project_cap"](self.c, "A"), 2)
        self.c.execute("UPDATE settings SET value='0' WHERE scope='project:A' AND key='max_parallel'")
        self.assertIsNone(self.bl["project_cap"](self.c, "A"))

    def test_report_hide_until_shown_or_a_new_report(self):
        from types import SimpleNamespace
        meta = lambda: json.loads(self.c.execute("SELECT meta FROM projects WHERE key='A'").fetchone()[0] or "{}")
        args = lambda **kw: SimpleNamespace(**{"key": "A", "prompt": False, "set": None, "request": False, "hide": False, "unhide": False,
                                               "generate": False, "json": False, "by": "test", **kw})
        self.bl["cmd_report"](args(hide=True))
        self.assertTrue(meta()["wrapup"]["hidden"])
        self.bl["cmd_report"](args(unhide=True))
        self.assertNotIn("hidden", meta().get("wrapup") or {})
        self.c.execute("UPDATE tickets SET state='done', finished='2026-12-01T00:00:00Z' WHERE key='A-1'")
        store = lambda: self.bl["store_report"](self.c, "A", "## TL;DR\nnew", "test")
        store()
        self.bl["cmd_report"](args(hide=True))
        store()   # a Regenerate of the same finish stays hidden
        self.assertTrue(meta()["wrapup"]["hidden"])
        self.bl["set_wrapup"](self.c, "A", hidden="2026-12-01T12:00:00Z")   # hidden before the next wave finished
        self.c.execute("INSERT INTO tickets(key,project,title,state,finished,created,updated) VALUES('A-2','A','wave 2','done','2026-12-02T00:00:00Z','x','x')")
        store()   # a report for a new finish shows again
        self.assertNotIn("hidden", meta().get("wrapup") or {})
        self.c.execute("INSERT INTO tickets(key,project,title,state,finished,created,updated) VALUES('A-3','A','wave 3','done','2026-12-03T00:00:00Z','x','x')")
        self.bl["cmd_report"](args(hide=True))   # × on the "Writing…" row of this new finish
        store()
        self.assertTrue(meta()["wrapup"]["hidden"])

    def test_report_seen_until_a_new_finish(self):
        from types import SimpleNamespace
        meta = lambda: json.loads(self.c.execute("SELECT meta FROM projects WHERE key='A'").fetchone()[0] or "{}")
        args = lambda **kw: SimpleNamespace(**{"key": "A", "prompt": False, "set": None, "request": False, "hide": False, "unhide": False,
                                               "seen": False, "generate": False, "json": False, "by": "test", **kw})
        self.c.execute("UPDATE tickets SET state='done', finished='2026-12-01T00:00:00Z' WHERE key='A-1'")
        store = lambda: self.bl["store_report"](self.c, "A", "## TL;DR\nr", "test")
        store()
        self.assertNotIn("seen_at", meta()["report"])
        self.bl["cmd_report"](args(seen=True))
        seen = meta()["report"]["seen_at"]
        self.assertTrue(seen)
        store()   # Regenerate, same finish: still seen
        self.assertEqual(meta()["report"]["seen_at"], seen)
        self.c.execute("INSERT INTO tickets(key,project,title,state,finished,created,updated) VALUES('A-2','A','wave 2','done','2026-12-02T00:00:00Z','x','x')")
        store()   # new tickets done since: unseen again
        self.assertNotIn("seen_at", meta()["report"])

    def test_evergreen_gets_no_automatic_wrapup(self):
        self.c.execute("UPDATE projects SET status='done' WHERE key='A'")
        self.c.execute("UPDATE tickets SET state='done', finished=? WHERE key='A-1'", (self.bl["now"](),))
        due = lambda: [p["key"] for p in self.bl["wrapup_due"](self.c)]
        self.assertIn("A", due())
        self.c.execute("UPDATE projects SET evergreen=1 WHERE key='A'")
        self.assertNotIn("A", due())
        self.bl["set_wrapup"](self.c, "A", requested=self.bl["now"]())
        self.assertIn("A", due())   # Write report on request still works
