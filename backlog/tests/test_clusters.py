"""CHITO-42: ticket clusters. A root ticket with flat children, run as one session.
Run: python3 -m unittest backlog/tests/test_clusters.py"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

BIN = Path(__file__).parents[1] / "bin"
BL = str(BIN / "bl")


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.d = Path(self.tmp.name)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("BL_") and k != "CLAUDE_CODE_SESSION_ID"}
        self.env.update({"BL_HOME": str(self.d), "BL_AGENT": "test", "BL_SKIP_MERGE_GATE": "1"})   # no BL_DB: the scratch BL_HOME decides
        self.bl("project", "add", "P", "P", "--executor", "daemon", "--review", "self")
        self.bl("project", "start", "P")

    def run_bl(self, *a, env=None, stdin=None):
        return subprocess.run([sys.executable, BL, *a], env={**self.env, **(env or {})}, capture_output=True, text=True, input=stdin)

    def bl(self, *a, **kw):
        r = self.run_bl(*a, **kw)
        if r.returncode:
            self.fail(f"bl {' '.join(a)}: {r.stderr}")
        return r.stdout.strip()

    def refuse(self, *a, says="", **kw):
        r = self.run_bl(*a, **kw)
        self.assertNotEqual(r.returncode, 0, f"bl {' '.join(a)} should have been refused: {r.stdout}")
        self.assertIn(says, r.stderr)
        return r.stderr

    def add(self, title, *a):
        return self.bl("add", "P", title, *a)

    def show(self, k):
        return json.loads(self.bl("show", k, "--json"))

    def state(self, k):
        return self.show(k)["state"]

    def waits(self, k):
        return sorted(b["key"] for b in self.show(k)["blockers"])

    def ready(self):
        return [t["key"] for t in json.loads(self.bl("next", "P", "--json"))]

    def db(self):
        c = sqlite3.connect(self.d / "backlog.db"); c.row_factory = sqlite3.Row
        self.addCleanup(c.close)
        return c

    def edges(self):
        return sorted(tuple(r) for r in self.db().execute("SELECT ticket, blocker FROM deps"))

    def py(self, code):
        r = subprocess.run([sys.executable, "-c", f"""
import sys, json; sys.argv=['bl']; sys.path.insert(0, {str(BIN)!r})
import runpy; g = runpy.run_path({BL!r}, run_name='bl_mod')
c = g['connect']()
{code}
"""], env=self.env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()


class ModelTest(Base):
    def test_grouping_moves_outside_edges_to_the_root(self):
        for t in ("up", "a", "b"): self.add(t)                       # P-1..3
        self.bl("dep", "add", "P-2", "P-1"); self.bl("dep", "add", "P-3", "P-2")
        self.add("checkpoint", "--after", "P-2,P-3", "--assignee", "human")   # P-4
        self.add("Deploy P", "--after", "P-3")                       # P-5
        out = self.bl("cluster", "create", "P-2", "P-3", "--title", "goal", "-b", "the goal")
        self.assertIn("P-6 [todo] goal  (cluster 0/2)", out)
        self.assertEqual(self.edges(), [("P-4", "P-6"), ("P-5", "P-6"), ("P-6", "P-1")])   # the inner edge is gone
        self.assertEqual(self.show("P-2")["parent"], "P-6")
        self.assertEqual(self.ready(), ["P-1"])
        # dep add on a child goes to the root, with a message; inside the cluster it adds nothing
        self.add("late")                                             # P-7
        r = self.run_bl("dep", "add", "P-3", "P-7")
        self.assertIn("P-6 waits on P-7", r.stderr)
        self.assertEqual(self.waits("P-6"), ["P-1", "P-7"]); self.assertEqual(self.waits("P-3"), [])
        self.assertIn("no edge is added", self.run_bl("dep", "add", "P-3", "P-2").stderr)
        self.add("after a child", "--after", "P-3")                  # P-8
        self.assertEqual(self.waits("P-8"), ["P-6"])
        self.refuse("dep", "add", "P-7", "P-3", says="cycle")

    def test_nesting_and_cycles_are_refused_naming_the_edge(self):
        self.add("a"); self.add("x", "--after", "P-1"); self.add("b", "--after", "P-2"); self.add("c")
        err = self.refuse("cluster", "create", "P-1", "P-3", "--title", "g", says="cycle")
        self.assertIn("P-3 waits on P-2 and P-2 waits on P-1", err)
        self.assertEqual(len(json.loads(self.bl("ls", "P", "--json"))), 4)   # the new root was rolled back
        self.bl("cluster", "create", "P-1", "P-2", "--root", "P-1")
        self.refuse("cluster", "create", "P-1", "--root", "P-4", says="one level only")
        self.refuse("cluster", "create", "P-4", "--root", "P-2", says="one level only")
        self.refuse("add", "P", "n", "--parent", "P-2", says="one level only")
        self.refuse("set", "P-1", "parent=P-4", says="one level only")
        self.refuse("set", "P-4", "parent=P-2", says="one level only")
        self.bl("project", "add", "Q", "Q", "--executor", "daemon"); self.bl("add", "Q", "q")
        self.refuse("cluster", "add", "P-1", "Q-1", says="stays in one project")

    def test_what_can_not_be_pulled_in(self):
        self.add("root")                                             # P-1
        k = self.add("running"); self.bl("claim", "P", k, "--force")
        self.refuse("cluster", "add", "P-1", k, says="in progress")
        k = self.add("parked"); self.bl("claim", "P", k, "--force"); self.bl("park", k, "--pr", "https://github.com/o/r/pull/1")
        self.refuse("cluster", "add", "P-1", k, says="parked")
        k = self.add("human", "--assignee", "human"); self.refuse("cluster", "add", "P-1", k, says="assigned to human")
        k = self.add("Deploy it"); self.refuse("cluster", "add", "P-1", k, says="deploy ticket")
        k = self.add("later", "--state", "backlog"); self.refuse("cluster", "add", "P-1", k, says="doesn't change what is scheduled")
        k = self.add("gated", "--review", "ask"); self.refuse("cluster", "add", "P-1", k, says="review policy ask")
        k = self.add("over"); self.bl("cancel", k); self.refuse("cluster", "add", "P-1", k, says="is canceled")
        self.bl("milestone", "add", "P", "M")
        st = self.db().execute("SELECT showcase_ticket FROM milestones").fetchone()[0]
        self.refuse("cluster", "add", "P-1", st, says="showcase")
        self.assertIsNone(self.show("P-1")["cluster"])
        # a whole backlog cluster is fine, and it is scheduled as one
        a = self.add("b1", "--state", "backlog"); b = self.add("b2", "--state", "backlog")
        self.bl("cluster", "create", a, b, "--root", a)
        self.assertEqual(self.bl("add", "P", "b3", "--parent", a), f"P-{int(b[2:]) + 1}")
        self.refuse("move", b, "todo", says="in backlog")
        self.bl("move", a, "todo")
        self.assertEqual(self.state(b), "todo")

    def test_dissolve_and_rm_give_edges_back(self):
        for t in ("up1", "up2", "a", "b", "c"): self.add(t)          # P-1..5
        self.bl("dep", "add", "P-3", "P-1"); self.bl("dep", "add", "P-4", "P-2"); self.bl("dep", "add", "P-4", "P-3")
        self.add("down a", "--after", "P-3"); self.add("down c", "--after", "P-5")   # P-6, P-7
        before = self.edges()
        self.bl("cluster", "create", "P-3", "P-4", "P-5", "--title", "g")   # P-8
        self.refuse("cluster", "rm", "P-5", says="needs --reason")
        self.bl("cluster", "rm", "P-5", "--reason", "unrelated")
        self.assertEqual(self.waits("P-7"), ["P-5"])                 # only c brought it in
        self.assertEqual(self.waits("P-6"), ["P-8"]); self.assertEqual(self.waits("P-8"), ["P-1", "P-2"])
        self.add("since", "--after", "P-8"); self.add("new up"); self.bl("dep", "add", "P-8", "P-10")
        self.bl("cluster", "dissolve", "P-8", "--reason", "no")
        self.assertEqual(self.state("P-8"), "canceled")              # it was only a wrapper
        self.assertTrue(set(before) <= set(self.edges()))
        # edges the root gained later belong to every child
        self.assertEqual(set(self.edges()) - set(before), {("P-9", "P-3"), ("P-9", "P-4"), ("P-3", "P-10"), ("P-4", "P-10")})
        self.assertIsNone(self.show("P-3")["parent"])
        # an existing ticket as root survives, with its own edges
        self.bl("cluster", "create", "P-3", "P-5", "--root", "P-3")
        self.assertEqual(self.waits("P-7"), ["P-3"])
        self.bl("set", "P-5", "parent=")
        self.assertEqual((self.waits("P-7"), self.state("P-3")), (["P-5"], "todo"))

    def test_taking_out_a_child_keeps_its_inner_order(self):
        self.add("a"); self.add("b", "--after", "P-1"); self.add("c", "--after", "P-2")
        self.bl("cluster", "create", "P-1", "P-2", "P-3", "--title", "g")
        self.bl("cluster", "rm", "P-3", "--reason", "later")
        self.assertEqual(self.edges(), [("P-3", "P-4")])             # c still follows the work that stayed
        self.bl("cluster", "rm", "P-1", "--reason", "first")
        self.assertEqual(self.edges(), [("P-3", "P-4"), ("P-4", "P-1")])

    def test_dry_run_changes_nothing(self):
        self.add("a"); self.add("b")
        self.assertIn("dry run", self.bl("cluster", "create", "P-1", "P-2", "--title", "g", "--dry-run"))
        self.assertEqual(len(json.loads(self.bl("ls", "P", "--all", "--json"))), 2)

    def test_cancel_reopen_go_move_project_and_milestones(self):
        self.bl("milestone", "add", "P", "M1"); self.bl("milestone", "add", "P", "M2")
        show = [r[0] for r in self.db().execute("SELECT showcase_ticket FROM milestones ORDER BY id")]
        a, b, d = self.add("a", "--milestone", "P-M1"), self.add("b"), self.add("d", "--milestone", "P-M2")
        self.refuse("cluster", "create", a, d, "--title", "g", says="different milestones")
        self.bl("cluster", "create", a, b, "--title", "g")
        root = self.show(a)["parent"]
        self.assertEqual([self.show(k)["milestone"] for k in (a, b, root)], ["P-M1"] * 3)
        self.assertEqual(self.waits(show[0]), [root])                # the showcase waits on the root alone
        # go on a child acts on the root
        self.bl("project", "pause", "P")
        self.assertIn(f"{root} go", self.bl("go", b))
        self.assertTrue(self.show(root)["meta"]["go"]); self.assertNotIn("go", self.show(b)["meta"])
        self.bl("project", "resume", "P")
        # cancel takes the open children along; reopen brings back those, and only those
        self.bl("cancel", b, "--reason", "not needed")
        self.assertEqual(self.state(root), "todo")
        self.bl("cancel", root); self.assertEqual(self.state(a), "canceled")
        self.bl("reopen", root)
        self.assertEqual([self.state(k) for k in (root, a, b)], ["todo", "todo", "canceled"])
        # reopening a child of a finished cluster brings the root back
        self.bl("claim", "P", root, "--force"); self.bl("done", a, "-m", "did a"); self.bl("done", root, "-m", "all")
        self.bl("reopen", b)
        self.assertEqual([self.state(k) for k in (root, a, b)], ["todo", "done", "todo"])
        # move-project: the children follow the root; a child can't go alone
        self.bl("project", "add", "Q", "Q", "--executor", "daemon")
        self.refuse("move-project", a, "Q", says="its children follow")
        self.assertEqual(self.bl("move-project", root, "Q"), f"{root} -> Q-1")
        self.assertEqual(sorted(k["key"] for k in self.show("Q-1")["cluster"]["children"]), ["Q-2", "Q-3"])
        self.assertEqual(self.show(a)["key"], "Q-2")                 # old keys still work
        self.assertEqual(self.db().execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_views_and_child_only_commands(self):
        self.add("a"); self.add("b"); self.add("after", "--after", "P-2")
        self.bl("cluster", "create", "P-1", "P-2", "--title", "goal")
        ls = self.bl("ls", "P").splitlines()
        i = next(n for n, l in enumerate(ls) if l.startswith("P-4"))
        self.assertIn("(cluster 0/2)", ls[i]); self.assertTrue(ls[i + 1].startswith("  └ P-1") and ls[i + 2].startswith("  └ P-2"))
        self.assertIn("child of:  cluster P-4", self.bl("show", "P-1"))
        g = self.bl("graph", "P")
        self.assertIn("wave 1:\n  P-4", g); self.assertIn("wave 2:\n  P-3", g); self.assertNotIn("wave 3", g)
        m = self.bl("graph", "P", "--mermaid"); self.assertNotIn("P_1[", m); self.assertIn("P_4 --> P_3", m)
        self.assertIn("clusters: P-4 0/2 [todo]", self.bl("status"))
        self.refuse("claim", "P", "P-1", says="claim P-4"); self.refuse("claim", "P", "P-1", "--force", says="claim P-4")
        for cmd in (["release", "P-1"], ["fail", "P-1", "-m", "x"], ["park", "P-1"], ["stage", "P-1", "--branch", "b"]):
            self.refuse(*cmd, says="child of cluster P-4")
        self.refuse("move", "P-1", "in_progress", says="no run of its own")
        self.refuse("set", "P-1", "assignee=human", says="child of cluster")
        self.refuse("set", "P-4", "assignee=human", says="cluster root")


class RunTest(Base):
    def claim(self, n=1, mode="daemon"):
        return self.py(f"t, why = g['claim'](c, None, None, agent='daemon:1:{n}', mode={mode!r}); print(t and t['key'], why)")

    def cluster(self):
        self.add("a", "-b", "spec of a. Done when: A works"); self.add("b", "-b", "spec of b. Done when: B works")
        self.bl("cluster", "create", "P-1", "P-2", "--title", "goal", "-b", "the goal")   # P-3
        return {"BL_AGENT": "daemon:1:1", "BL_TICKET": "P-3"}

    def test_only_the_root_runs_and_takes_one_slot(self):
        self.cluster()
        self.assertEqual(self.ready(), ["P-3"])
        self.assertEqual(self.claim(1), "P-3 None")
        self.assertEqual(self.claim(2), "None nothing ready")
        self.assertEqual(self.py("print(g['in_flight'](c), g['daemon_info'](c)['workers'])"), "1 1")
        self.assertEqual(self.py("print([t['key'] for t in g['human_ready'](c)])"), "[]")

    def test_root_waits_for_its_children_and_the_session_keeps_progress(self):
        me = self.cluster(); self.claim(1)
        self.refuse("done", "P-3", "-m", "x", env=me, says="open children: P-1, P-2")
        self.refuse("approve", "P-3", says="open children"); self.refuse("done", "P-3", "--force", "-m", "x", says="open children")
        self.refuse("done", "P-1", "-m", "x", says="held by daemon:1:1")   # only the root's session
        self.refuse("done", "P-1", env=me, says="its own short result")
        self.assertIn("P-3 1/2; open: P-2", self.bl("done", "P-1", "-m", "did a", env=me))
        # work found on the way becomes a child of the running root
        self.assertEqual(self.bl("add", "P", "found", "--parent", "P-3", env=me), "P-4")
        # the run is lost: the children keep their state, the root goes back with them
        self.bl("release", "P-3", "--reason", "usage limit", env=me)
        self.assertEqual([self.state(k) for k in ("P-1", "P-2", "P-3", "P-4")], ["done", "todo", "todo", "todo"])
        self.assertEqual(self.claim(2), "P-3 None")
        resume = self.py("print(g['resume_prompt'](g['ticket'](c, 'P-3'), 'usage limit', c))")
        self.assertIn("(1/3 children done)", resume); self.assertIn("Result: did a", resume)
        self.assertIn("spec of b", resume); self.assertNotIn("spec of a", resume)
        me["BL_AGENT"] = "daemon:1:2"
        self.bl("done", "P-2", "-m", "did b", env=me)
        self.bl("cluster", "rm", "P-4", "--reason", "unrelated after all", env=me)
        self.assertEqual(self.bl("done", "P-3", "-m", "all of it", env=me), "done")
        self.assertEqual(self.ready(), ["P-4"])

    def test_prompt_carries_every_child(self):
        self.cluster(); self.bl("comment", "P-2", "owner: sharper please")
        p = self.bl("prompt", "P-3")
        for s in ("You orchestrate it", "subagents", "one PR or", "spec of a. Done when: A works", "spec of b", "owner: sharper please", "--parent P-3"):
            self.assertIn(s, p)
        self.assertIn("P-1 [todo] a", self.bl("prompt", "P-3", "--compact"))
        self.assertIn("bl prompt P-3", self.bl("prompt", "P-1"))
        # the goal checker judges the root against the children's specs
        gi = self.py("print(g['goalcheck'].ticket_inputs(c, g['ticket'](c, 'P-3'), gh=False))")
        self.assertIn("Done when: A works", gi); self.assertIn("Done when: B works", gi)

    def test_pr_in_a_childs_result_must_be_merged(self):
        me = self.cluster(); self.claim(1); me["BL_SKIP_MERGE_GATE"] = ""
        bin_ = self.d / "bin"; bin_.mkdir(); (bin_ / "gh").write_text("#!/bin/sh\necho ${GH_STATE:-OPEN}\n"); (bin_ / "gh").chmod(0o755)
        me["PATH"] = f"{bin_}:{os.environ['PATH']}"
        self.bl("done", "P-1", "-m", "a https://github.com/o/r/pull/7", env=me); self.bl("done", "P-2", "-m", "b", env=me)
        self.assertIn("in_review (needs you: not merged: o/r#7", self.bl("done", "P-3", "-m", "all", env=me))
        self.bl("approve", "P-3", env={**me, "GH_STATE": "MERGED"})
        self.assertEqual(self.state("P-3"), "done")

    def test_timeout_and_locks(self):
        self.add("solo", "--lock", "gpu"); self.add("a", "--lock", "gpu"); self.add("b")
        self.bl("cluster", "create", "P-2", "P-3", "--title", "g")   # P-4
        self.assertEqual(self.py("print([g['clusters'].timeout_minutes(c, g['ticket'](c, k)) for k in ('P-1', 'P-4')])"), "[120, 480]")
        self.assertEqual(self.claim(1), "P-1 None")
        self.assertEqual(self.claim(2), "None nothing ready")        # the root needs its child's lock
        self.bl("done", "P-1", "--force", "-m", "x"); self.assertEqual(self.claim(3), "P-4 None")
        self.add("solo2", "--lock", "gpu"); self.assertEqual(self.claim(4), "None nothing ready")

    def test_running_root_takes_only_startable_work(self):
        me = self.cluster(); self.claim(1)
        self.add("up"); self.add("blocked", "--after", "P-4"); self.add("free")
        self.refuse("cluster", "add", "P-3", "P-5", says="still waits on P-4")
        self.bl("cluster", "add", "P-3", "P-6")
        self.refuse("cluster", "rm", "P-6", "--reason", "x", says="pass --force")
        self.refuse("cluster", "dissolve", "P-3", "--reason", "x", says="is running")
        self.refuse("stage", "P-3", "--branch", "b", env=me, says="open children")

    def test_legacy_parent_and_plain_tickets_behave_as_before(self):
        self.add("a"); self.add("b", "--after", "P-1")
        self.assertEqual(self.ready(), ["P-1"]); self.claim(1)
        p = self.bl("prompt", "P-1")
        self.assertNotIn("luster", p); self.assertIn("Don't widen your own scope", p)
        self.assertEqual(self.bl("done", "P-1", "--force", "-m", "x"), "done"); self.assertEqual(self.ready(), ["P-2"])
        self.assertEqual(self.py("print(g['resume_prompt'](g['ticket'](c, 'P-2'), 'x', c) == g['resume_prompt'](g['ticket'](c, 'P-2'), 'x'))"), "True")


class ReviewTest(Base):
    """What the review found: each case let work start early, stranded it, or refused the advertised command."""
    def meta(self, k): return self.show(k)["meta"]

    def test_growing_a_cluster_keeps_every_edge(self):
        a, b, x = self.add("a"), self.add("b", "--after", "P-1"), self.add("c", "--after", "P-2")
        r = self.bl("cluster", "create", a, b, "--title", "R").split()[0].strip(":")
        r = self.show(a)["parent"]
        self.bl("cluster", "add", r, x)
        self.assertEqual(self.edges(), [])
        self.bl("cluster", "dissolve", r, "--reason", "x")
        self.assertEqual(self.edges(), [(b, a), (x, b)])
        self.assertEqual(self.ready(), [a])
        # The root's own edge to a ticket that joins later.
        k, r2 = self.add("k"), self.add("r2", "--after", "P-5")
        kid = self.add("kid", "--parent", r2)
        self.bl("cluster", "add", r2, k)
        self.bl("cluster", "rm", k, "--reason", "x")
        self.assertEqual(self.waits(r2), [k])
        self.assertEqual(self.show(kid)["parent"], r2)

    def test_a_new_child_takes_the_roots_settings(self):
        r = self.add("r", "--review", "pr", "--executor", "session")
        self.assertEqual(self.show(self.add("k", "--parent", r))["parent"], r)
        self.refuse("add", "P", "k2", "--parent", r, "--review", "ask", says="review policy")
        self.refuse("cluster", "add", r, self.add("other"), says="review policy")

    def test_a_child_filed_with_a_milestone_gates_it(self):
        m = json.loads(self.bl("milestone", "add", "P", "M", "--json"))["key"]
        w, r = self.add("w", "--milestone", m), self.add("r")
        k = self.add("k", "--parent", r, "--milestone", m)
        show = self.db().execute("SELECT showcase_ticket FROM milestones").fetchone()[0]
        self.assertEqual(self.show(r)["milestone"], m)
        self.assertEqual(self.waits(show), [w, r])
        self.bl("cluster", "rm", k, "--reason", "x")
        self.assertEqual(self.waits(show), [w, k])   # the milestone came with the child and leaves with it
        self.assertIsNone(self.show(r)["milestone"])

    def test_edges_named_on_a_child_come_back_with_it(self):
        r = self.add("r"); k = self.add("k", "--parent", r); x = self.add("x")
        gate = self.add("gate", "--after", k)
        self.bl("dep", "add", k, x)
        self.assertEqual(self.edges(), [(r, x), (gate, r)])
        self.bl("cluster", "rm", k, "--reason", "x")
        self.assertEqual(self.waits(k), [x])
        self.assertEqual(self.waits(gate), [k])
        # dep rm on a child lets go only of that child's share.
        a, b, y = self.add("a"), self.add("b"), self.add("y")
        r2 = self.add("r2"); self.bl("cluster", "add", r2, a, b)
        self.bl("dep", "add", a, y); self.bl("dep", "add", b, y)
        self.bl("dep", "rm", a, y)
        self.assertEqual(self.waits(r2), [y])
        self.bl("dep", "rm", b, y)
        self.assertEqual(self.waits(r2), [])

    def test_a_child_leaves_with_the_clusters_current_milestone(self):
        m = json.loads(self.bl("milestone", "add", "P", "M", "--json"))["key"]
        a, b, x = self.add("a", "--milestone", m), self.add("b", "--milestone", m), self.add("c")
        self.bl("cluster", "add", a, b, x)
        self.bl("cluster", "rm", x, "--reason", "x")
        self.assertIsNone(self.show(x)["milestone"])
        self.bl("project", "add", "Q", "Q")
        self.bl("move-project", a, "Q")
        self.bl("cluster", "rm", b, "--reason", "x")   # its old key
        self.assertEqual((self.show(b)["project"], self.show(b)["milestone"]), ("Q", None))
        c1, c2 = self.add("c1"), self.add("c2")
        self.bl("cluster", "create", c1, c2, "--title", "R")
        r = self.show(c1)["parent"]
        self.bl("set", r, f"milestone={m}")
        self.bl("cluster", "dissolve", r, "--reason", "x")
        self.assertEqual([self.show(k)["milestone"] for k in (c1, c2)], [m, m])

    def test_go_follows_the_order_it_came_with(self):
        a, b, x = self.add("a"), self.add("b"), self.add("c")
        self.bl("go", a)
        self.bl("cluster", "create", a, b, x, "--title", "R"); r = self.show(a)["parent"]
        self.assertTrue(self.meta(r)["go"])
        self.bl("cluster", "rm", a, "--reason", "x")
        self.assertTrue(self.meta(a)["go"])
        self.assertNotIn("go", self.meta(r))
        self.bl("cluster", "add", r, a)
        self.bl("project", "pause", "P")
        self.bl("cluster", "dissolve", r, "--reason", "x")
        self.assertEqual([k for k in (a, b, x) if self.meta(k).get("go")], [])
        # An order for the whole cluster reaches every ticket when it is dissolved.
        self.bl("cluster", "create", a, b, "--title", "R2"); r = self.show(a)["parent"]
        self.bl("go", b)
        self.bl("cluster", "dissolve", r, "--reason", "x")
        self.assertEqual([bool(self.meta(k).get("go")) for k in (a, b, x)], [True, True, False])

    def test_running_root_guards_locks_and_staging(self):
        t, r, k, n = self.add("t", "--lock", "main"), self.add("r"), self.add("k", "--lock", "main"), self.add("n")
        f = self.add("follower", "--after", r)
        for x in (t, r): self.bl("claim", "P", x, "--force")
        self.refuse("cluster", "add", r, k, says="lock main")
        self.bl("stage", r, "--branch", "b")
        self.assertIn("staged", self.meta(r))
        self.bl("cluster", "add", r, n)
        self.assertNotIn("staged", self.meta(r))
        self.assertEqual(self.waits(f), [r])

    def test_an_emptied_wrapper_is_canceled(self):
        a, b = self.add("a"), self.add("b")
        self.bl("cluster", "create", a, b, "--title", "R"); r = self.show(a)["parent"]
        self.bl("cluster", "rm", a, b, "--reason", "x")
        self.assertEqual(self.state(r), "canceled")
        self.assertEqual(self.ready(), [a, b])
        self.bl("cluster", "create", a, b, "--title", "R2"); r = self.show(a)["parent"]
        for k in (a, b): self.bl("cancel", k, "--reason", "x")
        self.assertEqual(self.state(r), "canceled")
        self.bl("reopen", a)
        self.assertEqual((self.state(r), self.state(b)), ("todo", "canceled"))

    def test_goal_recheck_that_added_a_child_does_not_restore_done(self):
        r = self.add("r"); self.add("k", "--parent", r)
        c = self.db()
        c.execute("UPDATE tickets SET state='in_progress', claimed_by='w', lease_until='2099-01-01T00:00:00Z', meta=json_set(meta,'$.goal_nudge',json('{\"agent\":\"w\"}')) WHERE key=?", (r,)); c.commit()
        out = self.py(f"import goalcheck\nwith g['tx'](c): print(goalcheck.restore(c, g['ticket'](c, {r!r}), 'x'))")
        self.assertEqual(out, "False")
        self.assertEqual(self.state(r), "in_progress")

    def test_move_project_checks_inside_its_transaction(self):
        a, b = self.add("a"), self.add("b"); self.bl("project", "add", "Q", "Q")
        # A grouping that commits just before the move takes the write lock.
        r = self.py(f"""
import moves, subprocess, contextlib
tx = g['tx']
@contextlib.contextmanager
def late(c):
    subprocess.run([sys.executable, {BL!r}, 'cluster', 'create', '{a}', '{b}', '--title', 'R'], check=True, capture_output=True)
    with tx(c): yield
g['tx'] = late; moves.bind(g)
try: moves.move(c, '{a}', 'Q')
except SystemExit: print('refused')
""")
        self.assertIn("refused", r)
        self.assertEqual(self.show(a)["project"], "P")


class DaemonTest(Base):
    """A real `bl daemon run` with a stand-in worker: the root runs once, its children never."""
    def test_daemon_runs_the_root_once(self):
        self.add("a"); self.add("b"); self.add("after", "--after", "P-2")
        self.bl("cluster", "create", "P-1", "P-2", "--title", "goal")   # P-4
        log = self.d / "runs.txt"
        w = self.d / "worker.sh"
        # first run: finishes one child, then dies without reporting; second run: finishes the rest
        w.write_text(f"""#!/bin/bash
echo "$BL_TICKET" >> {log}
if [ "$BL_TICKET" = P-4 ]; then
  if [ "$(grep -c P-4 {log})" = 1 ]; then bl done P-1 -m "did a"; exit 0; fi
  bl show P-1 | grep -q 'state=done' && bl done P-2 -m "did b"
fi
bl done "$BL_TICKET" -m "done by worker"
""")
        w.chmod(0o755)
        for k, v in (("worker_cmd", json.dumps(f"bash {w}")), ("poll_seconds", "1"), ("goal_check", "off"), ("bot_rolls", "false"),
                     ("tldr_backfill", "false"), ("wrapup_reports", "false"), ("brief_humans", "false"), ("account_usage_minutes", "0")):
            self.bl("config", "global", k, v)
        d = subprocess.Popen([sys.executable, BL, "daemon", "run"], env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            end = time.time() + 120
            while time.time() < end and self.state("P-3") != "done":
                time.sleep(1)
        finally:
            d.terminate(); d.wait(30)
        self.assertEqual(log.read_text().split(), ["P-4", "P-4", "P-3"])
        self.assertEqual([self.state(k) for k in ("P-1", "P-2", "P-4", "P-3")], ["done"] * 4)
        claims = [r[0] for r in self.db().execute("SELECT ticket FROM events WHERE kind IN ('claim','spawn') GROUP BY ticket ORDER BY ticket")]
        self.assertEqual(claims, ["P-3", "P-4"])


if __name__ == "__main__":
    unittest.main()
