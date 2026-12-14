"""CHITO-41: schedule runs start at once in the schedule lane, outside daemon_max_parallel/global_max_parallel, the
project cap and daemon_max_runs_per_day; they wait (todo, no attempt used) only for quota; lane=normal opts out.
Run: python3 -m unittest backlog.tests.test_schedule_lane (or discover backlog/tests)"""
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
BL = str(BIN / "bl")
CLAIM = "t, why = g['claim'](c, {p}, {k}, agent={ag!r}, mode={m!r}); print(t and t['key'], why)"


class ScheduleLaneTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = Path(self.tmp.name)
        self.env = {**os.environ, "BL_HOME": str(d), "BL_DB": str(d / "t.db"), "BL_AGENT": "test"}
        for k in ("BL_TICKET", "BL_BOT", "CLAUDE_CODE_SESSION_ID"):
            self.env.pop(k, None)
        # normal work fills every slot and the daily cap is hit
        self.bl("project", "add", "P", "P", "--executor", "daemon")
        for i in range(3):
            self.bl("add", "P", f"t{i}")
        self.bl("project", "start", "P")
        self.bl("config", "global", "daemon_max_parallel", "1")
        self.bl("config", "global", "global_max_parallel", "1")
        self.assertEqual(self.claim("'P'", "'P-1'", "daemon:1:1", "daemon"), "P-1 None")
        self.bl("config", "global", "daemon_max_runs_per_day", "1")
        self.bl("schedule", "add", "SU", "Support", "--cron", "20 * * * *", "--tz", "UTC", "-b", "spec")

    def bl(self, *a):
        r = subprocess.run([sys.executable, BL, *a], env=self.env, capture_output=True, text=True)
        if r.returncode:
            self.fail(f"bl {' '.join(a)}: {r.stderr}")
        return r.stdout

    def py(self, code):
        r = subprocess.run([sys.executable, "-c", f"""
import sys, json; sys.argv=['bl']; sys.path.insert(0, {str(BIN)!r})
import runpy; g = runpy.run_path({BL!r}, run_name='bl_mod')
c = g['connect']()
{code}
"""], env=self.env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def claim(self, p, k, ag, m):
        return self.py(CLAIM.format(p=p, k=k, ag=ag, m=m))

    def attempts(self, key):
        return self.py(f"t = g['ticket'](c, {key!r}); print(t['state'], t['attempts'])")

    def test_due_run_starts_while_slots_full_and_daily_cap_hit(self):
        self.assertIn("cap reached", self.claim("'P'", "'P-2'", "daemon:1:2", "daemon"))
        self.bl("schedule", "run", "SU")
        # a normal daemon claim would not take it (caps), the lane does
        self.assertIn("reached", self.claim("'SU'", "'SU-1'", "daemon:1:3", "daemon"))
        self.assertEqual(self.py("print([t['key'] for t in g['schedule_ready'](c)])"), "['SU-1']")
        self.assertEqual(self.claim("None", "None", "daemon:1:4", "schedule"), "SU-1 None")
        log = self.bl("log", "SU")
        self.assertIn("claimed by daemon:1:4 in the schedule lane", log)
        # not counted against the normal caps or the daily cap; status marks it
        self.assertEqual(self.py("print(g['in_flight'](c), g['daemon_runs_today'](c), g['schedule_running'](c))"), "1 1 ['SU-1']")
        st = self.bl("daemon", "status")
        self.assertIn("SCHEDULED", st); self.assertIn("schedule lane: 1/3", st); self.assertIn("+ 1 scheduled", st)
        d = json.loads(self.bl("daemon", "status", "--json"))
        self.assertEqual((d["scheduled"], d["schedule_max"]), (["SU-1"], 3))

    def test_lane_cap(self):
        self.bl("schedule", "set", "SU", "overlap=queue")
        self.bl("config", "global", "daemon_schedule_max", "1")
        self.bl("schedule", "run", "SU"); self.bl("schedule", "run", "SU")
        self.assertEqual(self.claim("None", "None", "daemon:1:2", "schedule"), "SU-1 None")
        self.assertIn("schedule lane full (1)", self.claim("None", "None", "daemon:1:3", "schedule"))
        self.assertEqual(self.attempts("SU-2"), "todo 0")
        # 0 = lane off: schedule runs go back to normal slots
        self.bl("config", "global", "daemon_schedule_max", "0")
        self.assertIn("schedule lane off", self.claim("None", "None", "daemon:1:4", "schedule"))

    def test_waits_for_quota_then_starts(self):
        self.bl("schedule", "run", "SU")
        self.bl("config", "global", "quota_until", "2099-01-01T00:00:00Z")
        out = self.claim("None", "None", "daemon:1:2", "schedule")
        self.assertIn("waiting for quota", out)
        self.assertEqual(self.attempts("SU-1"), "todo 0")       # queued: not skipped, failed, or an attempt used
        self.assertIn("waiting: SU-1", self.bl("daemon", "status"))
        self.bl("config", "global", "quota_until", "")
        self.assertEqual(self.claim("None", "None", "daemon:1:3", "schedule"), "SU-1 None")
        self.assertEqual(self.attempts("SU-1"), "in_progress 1")

    def test_all_accounts_limited_waits(self):
        self.bl("schedule", "run", "SU")
        # every Claude account at its limit: pick_any finds none
        out = self.py("g['accounts'].pick_any = lambda c, p=None: None\n" + CLAIM.format(p="None", k="None", ag="daemon:1:2", m="schedule"))
        self.assertIn("every Claude account is at its usage limit", out)
        self.assertEqual(self.attempts("SU-1"), "todo 0")

    def test_opt_out_waits_for_a_normal_slot(self):
        self.bl("schedule", "set", "SU", "lane=normal")
        self.assertIn("lane normal", self.bl("schedule", "show", "SU"))
        self.bl("schedule", "run", "SU")
        self.assertEqual(self.py("print([t['key'] for t in g['schedule_ready'](c)])"), "[]")
        self.assertIn("nothing ready", self.claim("None", "None", "daemon:1:2", "schedule"))
        self.assertIn("reached", self.claim("'SU'", "'SU-1'", "daemon:1:3", "daemon"))
        # a normal slot frees and the daily cap allows it: it runs as a normal ticket
        self.bl("release", "P-1", "--force")
        self.bl("config", "global", "daemon_max_runs_per_day", "60")
        self.assertEqual(self.claim("'SU'", "'SU-1'", "daemon:1:4", "daemon"), "SU-1 None")
        self.assertEqual(self.py("print(g['schedule_running'](c), g['in_flight'](c))"), "[] 1")
        self.bl("schedule", "set", "SU", "lane=schedule")
        self.assertIn("lane schedule", self.bl("schedule", "show", "SU"))


    def test_daemon_starts_run_within_a_tick_and_across_a_quota_pause(self):
        """The real daemon loop: P-2 takes the one normal slot (daily cap then hit), a schedule run starts within a tick;
        during a quota pause the next run stays todo, and it starts once the pause ends."""
        self.bl("release", "P-1", "--force")   # let the daemon itself fill the normal slot
        self.bl("config", "global", "daemon_max_runs_per_day", "60")
        for k, v in (("tldr_backfill", "false"), ("wrapup_reports", "false"), ("brief_humans", "false"), ("poll_seconds", "1"),
                     ("worker_cmd", json.dumps(["sleep", "120"]))):
            self.bl("config", "global", k, v)
        self.bl("schedule", "set", "SU", "overlap=queue")
        pr = subprocess.Popen([sys.executable, BL, "daemon", "run"], env=self.env, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, text=True, start_new_session=True)
        def wait(cond, timeout=30):
            t0 = time.time()
            while time.time() - t0 < timeout:
                if cond():
                    return time.time() - t0
                time.sleep(0.3)
            raise AssertionError("daemon did not get there in time")
        state = lambda k: self.attempts(k).split()[0]
        try:
            wait(lambda: self.py("print(g['in_flight'](c))") == "1")
            self.bl("config", "global", "daemon_max_runs_per_day", "1")   # normal slot full and daily cap hit
            self.bl("schedule", "run", "SU")
            took = wait(lambda: state("SU-1") == "in_progress")
            self.assertLess(took, 5)                                     # poll_seconds 1: within a tick or two
            self.assertIn("in the schedule lane", self.bl("log", "SU"))
            self.bl("config", "global", "quota_until", "2099-01-01T00:00:00Z")
            self.bl("schedule", "run", "SU")
            time.sleep(3)
            self.assertEqual(self.attempts("SU-2"), "todo 0")             # queued for quota, no attempt used
            self.bl("config", "global", "quota_until", "")
            wait(lambda: state("SU-2") == "in_progress")
            self.assertEqual(self.py("print(sorted(g['schedule_running'](c)))"), "['SU-1', 'SU-2']")
        finally:
            os.killpg(pr.pid, signal.SIGTERM)
            out = pr.communicate(timeout=20)[0]
            if sys.exc_info()[0]:
                print(out[-3000:])


if __name__ == "__main__":
    unittest.main()
