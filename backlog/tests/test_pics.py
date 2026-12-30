"""Screenshots on a finished ticket (CHITO-57): bl done --pic/--no-pics, bl pics, the one reminder, the prompt's rule."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BL = str(Path(__file__).parents[1] / "bin" / "bl")


class PicsTest(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory(); self.addCleanup(t.cleanup)
        self.d = Path(t.name)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("BL_")}
        self.env.update(BL_HOME=str(self.d / "home"), BL_AGENT="test", BL_SKIP_MERGE_GATE="1")
        self.a, self.b = self.d / "a.png", self.d / "b.png"
        self.a.write_bytes(b"A"); self.b.write_bytes(b"B")
        self.bl("project", "add", "P", "P"); self.bl("config", "project:P", "review", "self")
        self.bl("project", "start", "P")
        self.bl("add", "P", "one", "--state", "todo")

    def run_bl(self, *a):
        return subprocess.run([sys.executable, BL, *a], env=self.env, capture_output=True, text=True, timeout=60)

    def bl(self, *a):
        r = self.run_bl(*a)
        self.assertEqual(r.returncode, 0, (a, r.stdout, r.stderr))
        self.err = r.stderr
        return r.stdout

    def show(self, k="P-1"):
        return json.loads(self.bl("show", k, "--json"))

    def test_done_with_two_pictures(self):
        self.bl("claim", "P", "P-1")
        self.bl("done", "P-1", "-m", "x", "--pic", str(self.a), "--caption", "Before, local", "--pic", str(self.b), "--caption", "After, local")
        self.assertNotIn("Reminder", self.err)
        ps = self.show()["meta"]["pics"]
        self.assertEqual([p["caption"] for p in ps], ["Before, local", "After, local"])
        self.assertEqual((self.d / "home" / "showcase" / ps[1]["file"]).read_bytes(), b"B")

    def test_a_bad_picture_changes_nothing(self):
        self.bl("claim", "P", "P-1")
        for bad in (["--pic", str(self.a)], ["--pic", str(self.d / "no.png"), "--caption", "x"], ["--pic", BL, "--caption", "x"],
                    ["--pic", str(self.a), "--caption", "x", "--no-pics", "y"]):
            self.assertNotEqual(self.run_bl("done", "P-1", "-m", "x", *bad).returncode, 0)
        self.assertEqual(self.show()["state"], "in_progress")

    def test_reminder_does_not_block_and_pictures_can_follow(self):
        self.bl("claim", "P", "P-1")
        o = self.bl("done", "P-1", "-m", "x")
        self.assertEqual(o, "done\n"); self.assertEqual(self.err.count("Reminder"), 1)
        self.assertEqual(self.show()["state"], "done")
        self.bl("pics", "P-1", "--pic", str(self.a), "--caption", "one")
        self.bl("pics", "P-1", "--pic", str(self.a), "--caption", "two")
        ps = self.show()["meta"]["pics"]
        self.assertEqual(len({p["file"] for p in ps}), 2)
        # A source already in the showcase folder is copied too.
        inside = self.d / "home" / "showcase" / ps[0]["file"]
        self.bl("pics", "P-1", "--pic", str(inside), "--caption", "three")
        self.assertNotEqual(self.show()["meta"]["pics"][2]["file"], ps[0]["file"])
        self.bl("pics", "P-1", "--clear")
        self.assertNotIn("pics", self.show()["meta"])

    def test_nothing_visible(self):
        self.bl("claim", "P", "P-1")
        self.bl("done", "P-1", "-m", "x", "--no-pics", "refactor only"); self.assertNotIn("Reminder", self.err)
        self.assertEqual(self.show()["meta"]["no_pics"], "refactor only")

    def test_a_childs_pictures_go_on_the_root(self):
        self.bl("add", "P", "kid", "--parent", "P-1")
        self.assertIn("attach them on its root", self.bl("prompt", "P-1"))
        self.bl("claim", "P", "P-1")
        self.bl("done", "P-2", "-m", "x", "--pic", str(self.a), "--caption", "kid"); self.assertNotIn("Reminder", self.err)
        self.assertEqual([p["caption"] for p in self.show()["meta"]["pics"]], ["kid"])
        self.bl("done", "P-1", "-m", "x"); self.assertNotIn("Reminder", self.err)

    def test_prompt_carries_the_rule(self):
        o = self.bl("prompt", "P-1")
        self.assertIn("attach 1 to 4 screenshots", o); self.assertIn("--no-pics", o)


if __name__ == "__main__":
    unittest.main()
