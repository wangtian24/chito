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

    def handoff(self, phase=None, packet=None):
        args = Namespace(key="P-1", phase=phase, packet="-" if packet else None, force=False)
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


if __name__ == "__main__":
    unittest.main()
