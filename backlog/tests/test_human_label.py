"""A ticket labeled `human` is assigned to the human, so the daemon never claims it (MC-OPS-346).
Run: python3 -m unittest discover backlog/tests"""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
BL = str(BIN / "bl")


class HumanLabelTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = Path(self.tmp.name)
        self.env = {**os.environ, "BL_HOME": str(d), "BL_DB": str(d / "t.db"), "BL_AGENT": "test"}
        for k in ("BL_TICKET", "BL_BOT", "CLAUDE_CODE_SESSION_ID"):
            self.env.pop(k, None)
        self.bl("project", "add", "P", "P", "--executor", "daemon")
        self.bl("project", "start", "P")

    def bl(self, *a, env=None):
        r = subprocess.run([sys.executable, BL, *a], env=env or self.env, capture_output=True, text=True)
        if r.returncode:
            self.fail(f"bl {' '.join(a)}: {r.stderr}")
        return r.stdout

    def assignee(self, key):
        return self.bl("show", key).split("assignee=")[1].split()[0]

    def claim(self):
        """The daemon's own claim path."""
        r = subprocess.run([sys.executable, "-c", f"""
import sys; sys.argv=['bl']; sys.path.insert(0, {str(BIN)!r})
import runpy; g = runpy.run_path({BL!r}, run_name='bl_mod')
c = g['connect'](); t, why = g['claim'](c, 'P', None, agent='daemon:w1', mode='daemon'); print(t and t['key'])
"""], env=self.env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def test_add_with_human_label_assigns_the_human(self):
        # the daemon path: a worker (BL_AGENT daemon:...) files the ticket with -l human and no --assignee
        self.bl("add", "P", "authorize the MCP servers", "-l", "ops,human", env={**self.env, "BL_AGENT": "daemon:w9"})
        self.assertEqual(self.assignee("P-1"), "human")
        self.assertEqual(self.claim(), "None")

    def test_explicit_assignee_wins(self):
        self.bl("add", "P", "x", "-l", "human", "--assignee", "someone")
        self.assertEqual(self.assignee("P-1"), "someone")

    def test_set_labels_human_assigns_the_human(self):
        self.bl("add", "P", "plain")
        self.bl("set", "P-1", "labels=human")
        self.assertEqual(self.assignee("P-1"), "human")
        self.assertEqual(self.claim(), "None")

    def test_cluster_child_keeps_no_assignee(self):
        # a cluster child may not have an assignee (clusters.set_check); the label alone stays
        self.bl("add", "P", "root")
        self.bl("add", "P", "child", "--parent", "P-1", "-l", "human")
        self.assertEqual(self.assignee("P-2"), "None")
        self.bl("set", "P-2", "labels=human,ops")
        self.assertEqual(self.assignee("P-2"), "None")

    def test_unlabeled_ticket_is_still_claimed(self):
        self.bl("add", "P", "plain", "-l", "ops")
        self.assertEqual(self.assignee("P-1"), "None")
        self.assertEqual(self.claim(), "P-1")


if __name__ == "__main__":
    unittest.main()
