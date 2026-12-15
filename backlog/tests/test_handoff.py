import io
import json
import os
import runpy
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path
from unittest.mock import patch

PACKET = {"tldr": "Pick one.", "summary": "s", "body": "b", "asks": [{"q": "A or B?", "options": ["A", "B"]}]}


class HandoffTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        old = {k: os.environ.get(k) for k in ("BL_HOME", "BL_DB")}
        self.addCleanup(lambda: [os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
                                 for k, v in old.items()])
        os.environ["BL_HOME"] = self.tmp.name
        os.environ["BL_DB"] = str(Path(self.tmp.name) / "backlog.db")
        self.bl = runpy.run_path(str(Path(__file__).parents[1] / "bin" / "bl"))
        c = self.bl["connect"]()
        c.execute("INSERT INTO projects(key,name,status,created,updated) VALUES('P','P','executing','x','x')")
        c.execute("INSERT INTO tickets(key,project,title,state,assignee,created,updated) VALUES('P-1','P','decide','todo','human','x','x')")
        c.commit(); c.close()
        self.bl["notify_human"].__globals__["notify_human"] = lambda *a: None

    def handoff(self, phase=None, packet=None, force=False, until=None, message=None):
        args = Namespace(key="P-1", phase=phase, packet="-" if packet else None, force=force, until=until, message=message)
        with patch("sys.stdin", io.StringIO(json.dumps(packet or {}))), patch("sys.stdout", io.StringIO()):
            self.bl["cmd_handoff"](args)

    def test_answered_asks_cannot_go_back_to_the_human_unchanged(self):
        self.handoff(packet=PACKET)
        self.handoff(phase="discussing")          # the human answered on the board
        with self.assertRaises(SystemExit):
            self.handoff(phase="awaiting")        # would show them the asks they just answered
        self.handoff(packet={**PACKET, "asks": [{"q": "Follow-up?", "kind": "text"}]})
        c = self.bl["connect"]()
        h = json.loads(c.execute("SELECT meta FROM tickets WHERE key='P-1'").fetchone()["meta"])["handoff"]
        self.assertEqual(h["phase"], "awaiting")
        self.assertEqual(h["packet"]["asks"][0]["q"], "Follow-up?")
        self.handoff(phase="discussing")
        self.handoff(packet=PACKET)
        self.handoff(phase="awaiting")            # no answer since the new packet: allowed

    def meta(self):
        c = self.bl["connect"]()
        return json.loads(c.execute("SELECT meta FROM tickets WHERE key='P-1'").fetchone()["meta"])

    def put(self, **d):
        c = self.bl["connect"]()
        with self.bl["tx"](c):
            return self.bl["answers"].put(c, "P-1", d)

    def waiting(self):
        c = self.bl["connect"]()
        w, h = self.bl["answers"].split(c.execute("SELECT key,title,state,meta FROM tickets").fetchall())
        return [x["key"] for x in w], [x["in_hand"] for x in h]

    def test_an_answered_packet_never_comes_back_unchanged(self):
        self.handoff(packet=PACKET)
        self.handoff(phase="discussing")
        with self.assertRaises(SystemExit):
            self.handoff(packet=PACKET)                    # the very same packet again
        with self.assertRaises(SystemExit):
            self.handoff(phase="awaiting", force=True)     # force is no way around it (CHITO-43)

    def test_parking(self):
        self.handoff(packet=PACKET)
        for bad in (None, "2020-01-01T00:00Z", "soon"):
            with self.assertRaises(SystemExit):
                self.handoff(phase="parked", until=bad)
        self.handoff(phase="parked", until="2999-01-01T00:00Z", message="the schedule closes it")
        self.assertEqual(self.waiting(), ([], ["parked"]))
        self.assertEqual(self.meta()["handoff"]["park"]["until"], "2999-01-01T00:00:00Z")
        self.handoff(packet={**PACKET, "tldr": "Something new."})
        self.assertEqual(self.waiting(), (["P-1"], []))
        self.assertNotIn("park", self.meta()["handoff"])

    def test_answer_steps_counts_and_the_newest_answer_wins(self):
        self.handoff(packet=PACKET)
        c = self.bl["connect"]()
        self.bl["set_tldr"](c, "P-1", "Your answers did not get through: the session stopped without acting.", "chito")
        self.put(answer={"id": "a1", "state": "running", "text": "A"}, phase="discussing", what="sent")
        self.assertEqual(self.meta()["tldr"]["text"], PACKET["tldr"])
        self.assertEqual(self.waiting(), ([], ["answer"]))
        self.put(answer={"id": "a2", "state": "running", "text": "B"}, phase="discussing", what="sent")
        self.assertTrue(self.put(expect="a1", answer={"id": "a1", "state": "returned"}, what="returned")["superseded"])
        self.put(expect="a2", answer={"id": "a2", "state": "returned"}, what="returned", phase="awaiting", back={"kind": "failed", "why": "it crashed", "text": "B"})
        h = self.meta()["handoff"]
        self.assertEqual((h["answers"], h["back"]["why"], h["answer"]["text"]), ({"sent": 2, "returned": 1}, "it crashed", "B"))
        self.assertEqual(self.waiting(), (["P-1"], []))
        s = self.bl["answers"].stats(c)
        self.assertEqual((s["sent"], s["returned"], s["in_hand"]), (2, 1, []))


if __name__ == "__main__":
    unittest.main()
