"""Usage-limit detection (CHITO-27): Claude's "hit your 5-hour limit · resets 4:50am (America/Los_Angeles)" and its
variants pause claims until the reset; instant non-zero exits across 3 tickets pause too, even with no known message.
Run: python3 -m unittest discover backlog/tests"""
import runpy
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
sys.path.insert(0, str(BIN))
sys.argv = ["bl"]
G = runpy.run_path(str(BIN / "bl"), run_name="bl_mod")


def reset(text, now):
    m = G["RESET_RE"].search(text)
    return G["reset_at"](m, now) if m else None


class QuotaTest(unittest.TestCase):
    LINE = "You've hit your 5-hour limit · resets 4:50am (America/Los_Angeles)"

    def test_detects_limit_variants(self):
        for text in (self.LINE,
                     "You've hit your weekly limit · resets Dec 15, 5pm (America/Los_Angeles)",
                     "You've hit your Opus limit · resets 9am (America/Los_Angeles)",
                     "You've hit your limit",
                     "Claude AI usage limit reached|1765540200"):
            self.assertTrue(G["detect_quota"](text)[0], text)
        for text in ("worker exited (1)", "all good", "the rate limit config"):
            self.assertFalse(G["detect_quota"](text)[0], text)

    def test_exact_line_gives_a_reset_time(self):
        hit, until = G["detect_quota"]("some output\n" + self.LINE + "\n")
        self.assertTrue(hit)
        self.assertRegex(until, r"^\d{4}-\d\d-\d\dT\d\d:50:00Z$")

    def test_reset_uses_the_named_time_zone(self):
        now = datetime(2026, 12, 12, 10, 30, tzinfo=timezone.utc)   # 02:30 in Los Angeles (PST, UTC-8)
        self.assertEqual(reset(self.LINE, now), "2026-12-12T12:50:00Z")      # 4:50am PST today
        late = datetime(2026, 12, 12, 13, 0, tzinfo=timezone.utc)   # 05:00 PST: 4:50am already passed → tomorrow
        self.assertEqual(reset(self.LINE, late), "2026-12-13T12:50:00Z")
        self.assertEqual(reset("hit your Opus limit · resets 9am (America/Los_Angeles)", now), "2026-12-12T17:00:00Z")
        self.assertEqual(reset("hit your weekly limit · resets Dec 15, 5pm (America/Los_Angeles)", now),
                         "2026-12-16T01:00:00Z")
        self.assertEqual(reset("weekly limit · resets Jan 2, 5pm (America/Los_Angeles)", now), "2027-01-03T01:00:00Z")
        # a dated reset already past (laptop slept) stays past, not next year
        self.assertEqual(reset("resets Dec 10, 5pm (America/Los_Angeles)", now), "2026-12-11T01:00:00Z")
        self.assertRegex(reset("resets 4:50am (Not/AZone)", now), r"T\d\d:50:00Z$")   # unknown zone: local time

    def test_fast_failures_across_three_tickets_trigger_a_pause(self):
        ff = G["fast_fail"]
        G["FAST_FAILS"].clear()
        self.assertIsNone(ff("P-1", 1, 3))
        self.assertIsNone(ff("P-1", 1, 3))            # same ticket's retry: still one ticket
        self.assertIsNone(ff("P-2", 1, 4))
        self.assertIn("3 tickets in a row", ff("P-3", 1, 2))
        self.assertEqual(G["FAST_FAILS"], {})
        # a slow failure or a clean exit breaks the streak
        ff("P-4", 1, 2); ff("P-5", 1, 2)
        self.assertIsNone(ff("P-6", 1, 60))
        self.assertIsNone(ff("P-7", 1, 2))
        self.assertIsNone(ff("P-8", 0, 2))
        self.assertIsNone(ff("P-9", 1, 2))
        self.assertIsNone(ff("P-10", -1, 2))           # adopted worker, exit code unknown
        self.assertIsNone(ff("P-11", 1, 12, slack=5))  # seen at the next poll: still counts as instant
        self.assertEqual(G["FAST_FAILS"], {None: {"P-11"}})

    def test_one_instant_failure_while_probing_repauses(self):
        G["FAST_FAILS"].clear()
        G["PROBING"]["on"] = True
        try:
            self.assertIn("probe", G["fast_fail"]("P-1", 1, 3))
        finally:
            G["PROBING"]["on"] = False


if __name__ == "__main__":
    unittest.main()
