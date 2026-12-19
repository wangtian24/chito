"""CHITO-53: no slot (daemon, express, schedule, session) claims a ticket whose handoff waits on the owner; the daemon
used to resume such a ticket every ~12 s (MC-SKI-302: 463 spawns) because its handoff was on an unassigned ticket.
Run: python3 -m unittest backlog.tests.test_handoff_hold (or discover backlog/tests)"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
BL = str(BIN / "bl")
PACKET = {"tldr": "Pick one.", "summary": "s", "body": "b", "asks": [{"q": "A or B?", "options": ["A", "B"]}]}


class HandoffHoldTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = Path(self.tmp.name)
        self.env = {**os.environ, "BL_HOME": str(d), "BL_DB": str(d / "t.db"), "BL_AGENT": "test"}
        for k in ("BL_TICKET", "BL_BOT", "CLAUDE_CODE_SESSION_ID"):
            self.env.pop(k, None)
        self.bl("project", "add", "P", "P", "--executor", "daemon")
        self.bl("add", "P", "build the page")
        self.bl("project", "start", "P")
        self.bl("project", "add", "Q", "Q")                  # a session-run project: `bl claim` from a session
        self.bl("add", "Q", "interactive")
        self.bl("project", "start", "Q")
        self.bl("config", "global", "notify_human_cmd", "/usr/bin/true")

    def bl(self, *a, stdin=None):
        r = subprocess.run([sys.executable, BL, *a], env=self.env, capture_output=True, text=True, input=stdin)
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

    def set_handoff(self, h):
        self.py(f"""
for k in ('P-1', 'Q-1'):
    m = json.loads(g['ticket'](c, k)['meta']); m['handoff'] = {h!r}
    c.execute("UPDATE tickets SET meta=?, assignee=NULL WHERE key=?", (json.dumps(m), k))
c.commit()""")

    def claims(self):
        """What each slot gets: daemon (P), express (go --now), session (Q), and what `bl ready P` lists."""
        return self.py("""
out = []
for mode, key in (("daemon", None), ("express", None), ("session", None)):
    t, why = g['claim'](c, {'daemon': 'P', 'express': None, 'session': 'Q'}[mode], key, agent='daemon:1:' + mode, mode=mode)
    out.append(t and t['key'])
    if t: g['release_ticket'](c, t, 'test', count_failure=False); c.commit()
print(out, [t['key'] for t in g['ready'](c, 'P')])""")

    def test_awaiting_handoff_is_claimed_by_no_slot(self):
        self.bl("go", "P-1", "--now")
        self.assertEqual(self.claims(), "['P-1', 'P-1', 'Q-1'] ['P-1']")   # no handoff: every slot takes it
        # the MC-SKI-302 shape: a handoff awaiting the owner on an unassigned go --now ticket
        self.set_handoff({"phase": "awaiting", "packet": PACKET, "ready_at": "2026-12-19T00:00:07Z", "answered_at": ""})
        self.assertEqual(self.claims(), "[None, None, None] []")
        self.assertEqual(self.py("print([t['key'] for t in g['express_ready'](c)])"), "[]")
        self.assertIn("awaits the owner", self.py("print(g['handoff_hold'](g['ticket'](c, 'P-1')))"))
        # a forced claim of the key still works (the human's explicit call)
        self.assertEqual(self.py("t, why = g['claim'](c, 'P', 'P-1', agent='me', force=True); print(t and t['key'])"), "P-1")

    def test_parked_and_answer_in_hand_hold_until_done(self):
        self.bl("go", "P-1", "--now")
        self.set_handoff({"phase": "parked", "park": {"until": "2099-01-01T00:00:00Z", "why": "time gate"}})
        self.assertEqual(self.claims(), "[None, None, None] []")
        self.set_handoff({"phase": "parked", "park": {"until": "2000-01-01T00:00:00Z", "why": "past"}})
        self.assertEqual(self.claims(), "['P-1', 'P-1', 'Q-1'] ['P-1']")
        self.set_handoff({"phase": "discussing", "answer": {"id": "a1", "state": "running"}})
        self.assertEqual(self.claims(), "[None, None, None] []")      # chito is resuming the session with the answer
        self.set_handoff({"phase": "discussing", "answer": {"id": "a1", "state": "handled"}})
        self.assertEqual(self.claims(), "['P-1', 'P-1', 'Q-1'] ['P-1']")

    def test_packet_on_an_unassigned_ticket_hands_it_to_the_owner(self):
        self.bl("handoff", "P-1", "--packet", "-", "--force", stdin=json.dumps(PACKET))
        self.assertEqual(self.py("print(g['ticket'](c, 'P-1')['assignee'])"), "human")
        self.assertEqual(self.claims(), "[None, None, 'Q-1'] []")     # Q-1 has no handoff

    def test_back_to_agents_withdraws_the_ask_and_chito_returns_to_the_owner(self):
        self.bl("handoff", "P-1", "--packet", "-", "--force", stdin=json.dumps(PACKET))
        self.bl("set", "P-1", "assignee=")                            # chito: Assignee -> Agents
        h = json.loads(self.py("print(g['ticket'](c, 'P-1')['meta'])"))["handoff"]
        self.assertEqual((h["phase"], h["withdrawn"]["from"]), ("withdrawn", "awaiting"))
        self.assertEqual(self.claims(), "['P-1', None, 'Q-1'] ['P-1']")   # daemon slot takes it again (no go --now here)
        # a parked unassigned ticket that chito brings back to the owner becomes theirs (not held unseen)
        self.set_handoff({"phase": "parked", "park": {"until": "2000-01-01T00:00:00Z"}, "answer": {"id": "a1", "state": "parked"}})
        self.py("""
with g['tx'](c):
    print(g['answers'].put(c, 'P-1', {'expect': 'a1', 'from': 'parked', 'phase': 'awaiting', 'back': {'kind': 'date', 'why': 'w'}}))""")
        self.assertEqual(self.py("print(g['ticket'](c, 'P-1')['assignee'])"), "human")

    def test_malformed_handoff_does_not_break_the_scan(self):
        self.bl("go", "P-1", "--now")
        self.bl("set", "P-1", "meta.handoff=legacy")
        self.bl("set", "Q-1", "meta.handoff=[1]")
        self.assertEqual(self.claims(), "['P-1', 'P-1', 'Q-1'] ['P-1']")

    def test_cluster_tickets_take_no_packet(self):
        self.bl("add", "P", "child", "--parent", "P-1")
        for k in ("P-1", "P-2"):
            r = subprocess.run([sys.executable, BL, "handoff", k, "--packet", "-", "--force"], env=self.env,
                               capture_output=True, text=True, input=json.dumps(PACKET))
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("--blocks P-1", r.stderr)


if __name__ == "__main__":
    unittest.main()
