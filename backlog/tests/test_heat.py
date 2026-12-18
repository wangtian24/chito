"""Heat guard (CHITO-52): levels with hysteresis, spawning gated by level, workers frozen/thawed/released on real processes.
Run: python3 -m unittest discover backlog/tests"""
import importlib.util as u
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from importlib.machinery import SourceFileLoader
from pathlib import Path
from unittest import mock

BL = str(Path(__file__).resolve().parents[1] / "bin" / "bl")


def load_bl(db):
    os.environ["BL_DB"] = db
    os.environ["BL_HOME"] = str(Path(db).parent)
    sys.path.insert(0, BL.rsplit("/", 1)[0])
    s = u.spec_from_loader("bl_heat_test", SourceFileLoader("bl_heat_test", BL))
    m = u.module_from_spec(s)
    s.loader.exec_module(m)
    return m


def proc_state(pid):
    return subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()


class HeatTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.m = load_bl(str(Path(cls.tmp.name) / "b.db"))
        cls.h = cls.m.heat
        cls.cfg = {k: v for k, v in cls.h.DEFAULTS.items()}

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def S(self, **kw):
        return {"ncpu": 10, "load1": 5.0, "load5": 5.0, "pressure": 1, "mem_free": 60, "swap_mb": 0, "disk_gb": 300, **kw}

    # ---- judge
    def test_judge_levels(self):
        j = lambda **kw: self.h.judge(self.S(**kw), self.cfg)
        self.assertEqual(j()[0], "ok")
        self.assertEqual(j(load5=30)[0], "easy")
        self.assertEqual(j(load5=60), ("hot", ["load 6.0/core"]))
        self.assertEqual(j(pressure=2)[0], "easy")
        self.assertEqual(j(pressure=4)[0], "hot")
        self.assertEqual(j(mem_free=20)[0], "easy")
        self.assertEqual(j(mem_free=5)[0], "hot")
        self.assertEqual(j(disk_gb=5)[0], "hot")
        lvl, why = j(pressure=4, load5=30)
        self.assertEqual(lvl, "hot")
        self.assertIn("memory critical", why)
        self.assertIn("load 3.0/core", why)
        self.assertEqual(j(load5=None, pressure=None, mem_free=None, disk_gb=None), ("ok", []))

    # ---- step: up after two samples, critical memory at once, down one level after calm minutes
    def test_step_hysteresis(self):
        st, cfg, s = {}, self.cfg, self.S()
        st, was = self.h.step(st, "hot", ["load 6.0/core"], s, cfg, 0)
        self.assertEqual((st["level"], was), ("ok", None))            # one blip is not enough
        st, was = self.h.step(st, "hot", ["load 6.0/core"], s, cfg, 30)
        self.assertEqual((st["level"], was), ("hot", "ok"))
        st, was = self.h.step(st, "ok", [], s, cfg, 60)
        self.assertEqual(st["level"], "hot")                          # calm starts counting
        st, was = self.h.step(st, "ok", [], s, cfg, 60 + 299)
        self.assertEqual(st["level"], "hot")
        st, was = self.h.step(st, "ok", [], s, cfg, 60 + 300)
        self.assertEqual((st["level"], was), ("easy", "hot"))         # one level at a time
        st, was = self.h.step(st, "easy", ["load 3.0/core"], s, cfg, 400)
        self.assertEqual(st["level"], "easy")
        self.assertIsNone(st["calm_since"])                           # a hot-ish sample resets the calm clock
        st, _ = self.h.step(st, "ok", [], s, cfg, 500)
        st, was = self.h.step(st, "ok", [], s, cfg, 800)
        self.assertEqual((st["level"], was), ("ok", "easy"))

    def test_step_memory_critical_at_once(self):
        st, was = self.h.step({}, "hot", ["memory critical"], self.S(pressure=4), self.cfg, 0)
        self.assertEqual((st["level"], was), ("hot", "ok"))

    def test_step_interrupted_rise_resets(self):
        st, _ = self.h.step({}, "hot", ["x"], self.S(), self.cfg, 0)
        st, _ = self.h.step(st, "ok", [], self.S(), self.cfg, 30)
        st, _ = self.h.step(st, "hot", ["x"], self.S(), self.cfg, 60)
        self.assertEqual(st["level"], "ok")

    # ---- spawning and the daemon tick on real processes
    def setlevel(self, c, level, **extra):
        self.h.save(c, {"level": level, "since": 0, "reasons": ["test"], "frozen": {}, **extra})

    def test_spawning_follows_level(self):
        m, c = self.m, self.m.connect()
        self.setlevel(c, "ok")
        self.assertTrue(m.spawning(c)) ; self.assertTrue(m.spawning(c, workers=True))
        self.setlevel(c, "easy")
        self.assertFalse(m.spawning(c)); self.assertTrue(m.spawning(c, workers=True))
        self.setlevel(c, "hot")
        self.assertFalse(m.spawning(c)); self.assertFalse(m.spawning(c, workers=True))
        with m.tx(c):
            c.execute("INSERT OR REPLACE INTO settings VALUES('global','heat_guard','false')")
        self.assertTrue(m.spawning(c, workers=True))
        with m.tx(c):
            c.execute("DELETE FROM settings WHERE key='heat_guard'")
        self.setlevel(c, "ok")

    @staticmethod
    def reap(p):
        try:
            os.kill(p.pid, signal.SIGCONT); p.kill()
        except ProcessLookupError:
            pass
        p.wait()

    def kids(self, n):
        out = {}
        for i in range(n):
            p = subprocess.Popen(["sleep", "60"], start_new_session=True)
            self.addCleanup(self.reap, p)
            out[f"APP-{i + 1}"] = (p, f"daemon:1:{i + 1}", time.monotonic() - 100 + i, open(os.devnull))
        return out

    def tick(self, c, children, raw, s):
        with mock.patch.object(self.h, "sample", return_value=s), mock.patch.object(self.h, "tell") as tell:
            self.h.daemon_tick(c, children, "daemon:1", force=True)
        return tell

    def test_freeze_keeps_oldest_then_thaws(self):
        c = self.m.connect()
        self.setlevel(c, "ok")
        ch = self.kids(3)
        hot = self.S(load5=80, load1=80)
        self.tick(c, ch, "hot", hot)
        tell = self.tick(c, ch, "hot", hot)                          # second hot sample: hot
        self.assertEqual(self.h.level(c), "hot")
        self.assertEqual(tell.call_count, 1)
        self.assertIn(":fire:", tell.call_args[0][1])
        st = self.h.state(c)
        self.assertEqual(sorted(v["key"] for v in st["frozen"].values()), ["APP-2", "APP-3"])
        self.assertNotIn("T", proc_state(ch["APP-1"][0].pid))
        self.assertIn("T", proc_state(ch["APP-2"][0].pid))
        self.assertIn("T", proc_state(ch["APP-3"][0].pid))
        # calm for heat_calm_minutes → easy: everything thawed, and the recovery DM goes out
        calm = self.S()
        st["calm_since"] = int(time.time()) - 3600
        self.h.save(c, st)
        t0 = ch["APP-2"][2]
        tell = self.tick(c, ch, "ok", calm)
        self.assertEqual(self.h.level(c), "easy")
        self.assertEqual(self.h.state(c)["frozen"], {})
        for k in ch:
            self.assertNotIn("T", proc_state(ch[k][0].pid))
        self.assertIn(":white_check_mark:", tell.call_args[0][1])
        self.assertGreaterEqual(ch["APP-2"][2], t0)                    # time limit clock moved by the frozen time
        self.setlevel(c, "ok")

    def test_oldest_finishing_thaws_the_next(self):
        c = self.m.connect()
        ch = self.kids(3)
        self.setlevel(c, "hot")
        hot = self.S(load5=80, load1=80)
        self.tick(c, ch, "hot", hot)
        self.assertIn("T", proc_state(ch["APP-2"][0].pid))
        self.reap(ch["APP-1"][0])                                     # the oldest finishes
        self.tick(c, ch, "hot", hot)
        self.assertNotIn("T", proc_state(ch["APP-2"][0].pid))         # the next oldest runs
        self.assertIn("T", proc_state(ch["APP-3"][0].pid))
        self.assertEqual([v["key"] for v in self.h.state(c)["frozen"].values()], ["APP-3"])
        self.h.on_exit(c); self.setlevel(c, "ok")

    def test_frozen_time_does_not_count_toward_the_time_limit(self):
        c = self.m.connect()
        ch = self.kids(2)
        p = ch["APP-2"][0]
        self.setlevel(c, "hot", frozen={str(p.pid): {"key": "APP-2", "at": int(time.time()) - 600}})
        t0 = ch["APP-2"][2]
        self.assertTrue(self.h.frozen(c, p.pid))
        self.tick(c, ch, "hot", self.S(load5=80, load1=80))
        self.assertGreaterEqual(ch["APP-2"][2] - t0, 599)             # shifted while still frozen, not only at thaw
        self.h.on_exit(c); self.setlevel(c, "ok")

    def test_memory_critical_only_on_critical(self):
        c = self.m.connect()
        self.setlevel(c, "hot", reasons=["load 6.0/core", "memory 20% free"], sample={"pressure": 2})
        self.assertFalse(self.h.memory_critical(c))
        self.setlevel(c, "hot", reasons=["memory critical"], sample={"pressure": 4})
        self.assertTrue(self.h.memory_critical(c))
        self.setlevel(c, "ok")

    def test_on_exit_thaws(self):
        c = self.m.connect()
        ch = self.kids(2)
        p = ch["APP-2"][0]
        os.killpg(p.pid, signal.SIGSTOP)
        self.setlevel(c, "hot", frozen={str(p.pid): {"key": "APP-2", "at": 0}})
        self.h.on_exit(c)
        self.assertNotIn("T", proc_state(p.pid))
        self.assertEqual(self.h.state(c)["frozen"], {})
        self.setlevel(c, "ok")

    def test_memory_critical_releases_newest_without_attempt(self):
        m, c = self.m, self.m.connect()
        subprocess.run([sys.executable, BL, "project", "add", "APP", "App"], env=os.environ, capture_output=True)
        for i in (1, 2):
            subprocess.run([sys.executable, BL, "add", "APP", f"T{i}"], env=os.environ, capture_output=True, check=True)
        ch = self.kids(2)
        with m.tx(c):
            for k, (_p, ag, *_r) in ch.items():
                c.execute("UPDATE tickets SET state='in_progress', claimed_by=?, attempts=1 WHERE key=?", (ag, k))
        self.setlevel(c, "ok")
        tell = self.tick(c, ch, "hot", self.S(pressure=4))
        self.assertEqual(self.h.level(c), "hot")
        t = m.ticket(c, "APP-2")
        self.assertEqual((t["state"], t["attempts"]), ("todo", 0))
        self.assertEqual(m.ticket(c, "APP-1")["state"], "in_progress")
        ch["APP-2"][0].wait(5)
        self.assertTrue(any(":warning:" in call[0][1] for call in tell.call_args_list))
        self.assertTrue(self.h.memory_critical(c))
        self.setlevel(c, "ok")


if __name__ == "__main__":
    unittest.main()
