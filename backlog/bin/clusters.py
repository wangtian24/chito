"""bl cluster: a root ticket with flat child tickets, run as one session (CHITO-42).

A child is a ticket whose `parent` is set; its root is that parent. One level only, same project. The rules:
- Only the root is ready, claimed, briefed or counted against a cap. Its session owns every child (build_prompt).
- Only roots have dependencies. Grouping moves a ticket's outside edges to the root and drops the edges inside the
  cluster; each member keeps a record of its own edges in meta.cluster, so taking it out again can give them back.
- A child is todo (or backlog, like its root) until the root's session marks it done, cancels it or moves it out. The root
  can't be done while a child is open.
- Grouping never starts, stops or un-gates anything: running, parked, in-review, finished, human, showcase, deploy and
  schedule tickets can't be pulled in, and members must agree on state, review policy, executor and harness.

Imported by `bl`, which calls bind(globals()) so this module can use bl's helpers. Stdlib only.
"""
import json
import os
import sys
from pathlib import Path

G = {}  # bl's globals, set by bind()


class _B:
    def __getattr__(self, k):
        return G[k]


B = _B()

DEFAULTS = {"cluster_timeout_minutes": 480}   # a root's worker may run this long (or worker_timeout_minutes, if longer)


def bind(g):
    global G
    G = g


def migrate(c):
    c.execute("CREATE INDEX IF NOT EXISTS tickets_parent ON tickets(parent)")


# ---------------------------------------------------------------- reading
def children(c, root):
    return c.execute("SELECT * FROM tickets WHERE parent=? ORDER BY id", (root,)).fetchall()


def open_children(c, root):
    return [k for k in children(c, root) if k["state"] not in B.FINAL]


def root_key(t):
    """The ticket that stands for t in the graph and in the queue: its root, or itself."""
    return t["parent"] or t["key"]


def progress(c, root):
    """{done, total, open, children} of a root (canceled children don't count), or None for an ordinary ticket."""
    ks = children(c, root)
    if not ks:
        return None
    live = [k for k in ks if k["state"] != "canceled"]
    return {"done": sum(1 for k in live if k["state"] == "done"), "total": len(live),
            "open": [k["key"] for k in live if k["state"] != "done"], "children": [k["key"] for k in ks]}


def tag(c, root):
    p = progress(c, root)
    return f"cluster {p['done']}/{p['total']}" if p else ""


def _meta(t):
    return json.loads(t["meta"] or "{}")


def _save(c, key, meta):
    c.execute("UPDATE tickets SET meta=?, updated=? WHERE key=?", (json.dumps(meta), B.now(), key))


def timeout_minutes(c, t):
    """How long t's worker may run: a root gets cluster_timeout_minutes. Read live, so a ticket that becomes a root
    while it runs gets the longer limit too."""
    m = B.setting(c, "worker_timeout_minutes", t["project"])
    return max(m, B.setting(c, "cluster_timeout_minutes", t["project"])) if children(c, t["key"]) else m


def lock_blocked(c, rows):
    """Candidates held back by a lock that involves a child: a root holds (and needs) its open children's locks too.
    Locks between plain tickets are checked in READY_SQL."""
    kids = c.execute("SELECT k.parent, k.locks, r.state FROM tickets k JOIN tickets r ON r.key=k.parent "
                     "WHERE k.locks<>'[]' AND k.state NOT IN ('done','canceled')").fetchall()
    if not kids:
        return set()
    needs, held = {}, set()
    for k in kids:
        (held.update if k["state"] == "in_progress" else needs.setdefault(k["parent"], set()).update)(json.loads(k["locks"]))
    for r in c.execute("SELECT locks FROM tickets WHERE state='in_progress' AND locks<>'[]'").fetchall():
        held.update(json.loads(r["locks"]))
    return {t["key"] for t in rows if held & (needs.get(t["key"], set()) | set(json.loads(t["locks"] or "[]")))}


def in_order(rows):
    """Rows with each root directly followed by its children; a child whose root isn't listed keeps its place."""
    here = {r["key"] for r in rows}
    kids = {}
    for r in rows:
        if r["parent"] in here:
            kids.setdefault(r["parent"], []).append(r)
    return [x for r in rows if r["parent"] not in here for x in (r, *sorted(kids.get(r["key"], []), key=lambda k: k["id"]))]


def note(text):
    print(f"bl: {text}", file=sys.stderr)


# ---------------------------------------------------------------- what may join
def why_not(c, t, root=False, running_ok=False):
    """Why ticket t can't be grouped (or, with root, can't be a root), or None. running_ok: a running root takes children."""
    k, m = t["key"], _meta(t)
    if t["parent"]:
        return f"{k} is already a child of {t['parent']}" + (" (clusters are one level only)" if root else "")
    if not root and children(c, k):
        return f"{k} is a cluster root itself: clusters are one level only (bl cluster dissolve {k} first)"
    if t["state"] in B.FINAL:
        return f"{k} is {t['state']}"
    if m.get("parked"):
        return f"{k} is parked with a finished PR; let it merge"
    if t["state"] == "in_progress" or t["claimed_by"]:
        if not running_ok:
            return f"{k} is in progress"
    elif m.get("staged"):
        return f"{k} has a staged branch; let it merge"
    if t["state"] == "in_review":
        return f"{k} is in review"
    if t["state"] == "failed":
        return f"{k} failed; bl reopen it first"
    if t["assignee"]:
        return f"{k} is assigned to {t['assignee']}"
    if m.get("showcase_for"):
        return f"{k} is the showcase ticket of {m['showcase_for']}"
    if m.get("schedule"):
        return f"{k} is a schedule run"
    if t["title"].lower().startswith("deploy"):
        return f"{k} is a deploy ticket"
    g = c.execute("SELECT key FROM milestones WHERE gate=? AND status NOT IN ('canceled','accepted')", (k,)).fetchone()
    if g:
        return f"{k} is the gate of milestone {g['key']}"
    return None


def _cycle(c, inside):
    """The edges that would close a loop if `inside` became one node: a member waits on X and X (perhaps through others)
    waits on a member. Returns a sentence, or None."""
    for m in sorted(inside):
        for (x,) in [tuple(r) for r in c.execute("SELECT blocker FROM deps WHERE ticket=?", (m,)).fetchall()]:
            if x in inside:
                continue
            via, todo = {x: None}, [x]
            while todo:
                n = todo.pop()
                for (b,) in [tuple(r) for r in c.execute("SELECT blocker FROM deps WHERE ticket=?", (n,)).fetchall()]:
                    if b in inside:
                        path = [n]
                        while via[path[-1]]:
                            path.append(via[path[-1]])
                        chain = " → ".join([m, *path[::-1], b])
                        return f"{m} waits on {x} and {n} waits on {b} ({chain})"
                    if b not in via:
                        via[b] = n; todo.append(b)
    return None


def _effective(c, t):
    p = B.project_row(c, t["project"])
    return {"review policy": B.review_policy(c, t), "executor": _meta(t).get("executor") or p["executor"] or "session",
            "harness": tuple(sorted({harness for harness, _ in B.model_candidates(c, t)}))}


# ---------------------------------------------------------------- grouping (inside the caller's transaction)
def group(c, root, keys, made=False, fresh=False):
    """Make `keys` children of `root`. Validates everything first; dies (and so rolls back) on the first problem.
    fresh: they were just filed for this cluster (bl add --parent), so a setting nobody gave them is the root's."""
    r = B.ticket(c, root)
    root = r["key"]
    running = r["state"] == "in_progress"
    why = why_not(c, r, root=True, running_ok=True)
    if why:
        B.die(f"can't add to a cluster: {why}")
    ts = [B.ticket(c, k) for k in dict.fromkeys(k.upper() for k in keys)]
    ts = [t for t in ts if t["parent"] != root]
    if not ts:
        return []
    rs, rstate = _effective(c, r), "todo" if running else r["state"]
    for t in ts:
        k = t["key"]
        if k == root:
            B.die(f"{k} can't be its own child")
        if t["project"] != r["project"]:
            B.die(f"{k} is in {t['project']}, not {r['project']}: a cluster stays in one project")
        why = why_not(c, t)
        if why:
            B.die(f"can't group: {why}")
        if t["state"] != rstate:   # grouping must not start a backlog ticket, nor shelve a scheduled one
            B.die(f"can't group: {k} is {t['state']} and {root} is {rstate}; grouping doesn't change what is scheduled (bl move one of them first)")
        for what, v in _effective(c, t).items():
            if v != rs[what] and not (fresh and not _meta(t).get(what.split()[0])):
                B.die(f"can't group: {k} has {what} {v} and {root} has {rs[what]}; make them the same first")
        if running:
            ob = [b["key"] for b in B.open_blockers(c, k) if b["key"] != root and b["parent"] != root and b["key"] not in {x["key"] for x in ts}]
            if ob:
                B.die(f"can't add {k} to the running {root}: {k} still waits on {', '.join(ob)}")
            busy = _held_elsewhere(c, root) & set(json.loads(t["locks"]))
            if busy:
                B.die(f"can't add {k} to the running {root}: its lock {', '.join(sorted(busy))} is held by another running ticket")
    old = children(c, root)
    inside = {root, *(t["key"] for t in ts), *(k["key"] for k in old)}
    loop = _cycle(c, inside)
    if loop:
        B.die(f"can't group: it would create a cycle, {loop}")
    stones = {x["milestone"] for x in (r, *ts) if x["milestone"]}
    if len(stones) > 1:
        B.die(f"can't group: the tickets are in different milestones ({', '.join(sorted(stones))})")

    rm = _meta(r)
    stone = next(iter(stones), None)
    joining, outer = {t["key"] for t in ts}, {t["key"]: set() for t in ts}   # outer[k]: members k was recorded as waiting on
    for o in ([r] if rm.get("cluster") else []) + old:   # a ticket the members knew from outside is now inside
        m = rm if o["key"] == root else _meta(o)
        rec = m.get("cluster")
        if not rec:
            continue
        hit = {x: (B.moves.alias(c, x) or x) for x in rec["blockers"] + rec["dependents"]}
        rec["inner"] += [x for x in rec["blockers"] if hit[x] in joining]
        for x in rec["dependents"]:
            if hit[x] in joining: outer[hit[x]].add(o["key"])
        rec["blockers"] = [x for x in rec["blockers"] if hit[x] not in joining]
        rec["dependents"] = [x for x in rec["dependents"] if hit[x] not in joining]
        rec["joined_ms"] = stone
        if o["key"] != root:
            _save(c, o["key"], m)
    if rm.get("cluster"):   # an edge the root itself had to a joining ticket, not one a member brought
        known = {x for o in old for x in (_meta(B.ticket(c, o["key"])).get("cluster") or {}).get("inner", [])}
        rm["cluster"]["inner"] += [b["key"] for b in B.blockers(c, root) if b["key"] in joining and b["key"] not in known | set(rm["cluster"]["inner"])]
    for t in ([] if rm.get("cluster") else [r]) + ts:   # each member's own edges, before any of them moves
        bs = [b["key"] for b in B.blockers(c, t["key"])]
        ds = [d["key"] for d in B.dependents(c, t["key"])]
        m = rm if t["key"] == root else _meta(t)
        m.pop("cluster_left", None)
        rec = {"at": B.now(), "blockers": [b for b in bs if b not in inside], "dependents": [d for d in ds if d not in inside],
               "inner": [b for b in bs if b in inside and not (b == root and outer.get(t["key"]))] + sorted(outer.get(t["key"], ())),
               "milestone": t["milestone"], "joined_ms": stone, "priority": t["priority"]}
        if t["key"] == root:
            rec["made"], rec["go"] = made, bool(m.get("go"))
        else:
            rec["go"], rec["now"] = bool(m.pop("go", None)), bool(m.pop("now", None))   # the owner's order moves to the root
            if rec["go"]: rm["go"] = True
            if rec["now"]: rm["now"] = True
        m["cluster"] = rec
        if t["key"] != root:
            _save(c, t["key"], m)
    _save(c, root, rm)
    for t in ts:
        k = t["key"]
        for b in B.blockers(c, k):
            if b["key"] not in inside:
                c.execute("INSERT OR IGNORE INTO deps(ticket, blocker) VALUES(?,?)", (root, b["key"]))
        for d in B.dependents(c, k):
            if d["key"] not in inside:
                c.execute("INSERT OR IGNORE INTO deps(ticket, blocker) VALUES(?,?)", (d["key"], root))
        c.execute("DELETE FROM deps WHERE ticket=? OR blocker=?", (k, k))
        c.execute("UPDATE tickets SET parent=? WHERE key=?", (root, k))
        B.event(c, "cluster", k, body=f"joined cluster {root}; its dependencies moved there", data={"root": root})
    if running:
        unstage(c, root, f"{', '.join(t['key'] for t in ts)} joined the cluster")
    prio = min(x["priority"] for x in (r, *ts))
    if prio < r["priority"]:
        c.execute("UPDATE tickets SET priority=? WHERE key=?", (prio, root))
    if stones:
        B.assign_milestone(c, root, stones.pop())   # and its children, see assign_milestone
    B.event(c, "cluster", root, body=f"cluster: added {', '.join(t['key'] for t in ts)}", data={"added": [t["key"] for t in ts]})
    models = {t["key"]: B.model_for(c, t) for t in ts}
    off = [f"{k} ({v})" for k, v in models.items() if v != B.model_for(c, r)]
    if off:
        note(f"{root} runs the whole cluster on {B.model_for(c, r)}; set for another model: {', '.join(off)} (bl set {root} model=…)")
    return [t["key"] for t in ts]


def _held_elsewhere(c, root):
    """Locks held by running tickets other than root (with their open children's)."""
    rows = c.execute("SELECT t.locks FROM tickets t LEFT JOIN tickets r ON r.key=t.parent WHERE t.locks<>'[]' AND t.key<>:k AND coalesce(t.parent,'')<>:k "
                     "AND (t.state='in_progress' OR (r.state='in_progress' AND t.state NOT IN ('done','canceled')))", {"k": root}).fetchall()
    return {x for r in rows for x in json.loads(r["locks"])}


def unstage(c, root, why):
    """A staged root got more to do: its branch isn't the finished code any more, so nobody may start on it."""
    m = _meta(B.ticket(c, root))
    if not m.pop("staged", None):
        return
    _save(c, root, m)
    B.event(c, "stage", root, body=f"unstaged: {why}; stage it again once that code is written")
    for f in c.execute("SELECT t.key FROM deps d JOIN tickets t ON t.key=d.ticket WHERE d.blocker=? AND t.state='in_progress'", (root,)).fetchall():
        B.event(c, "comment", f["key"], body=f"{root} is no longer staged ({why}): its branch will change. Don't merge before it is done.")


def _record(c, t, side, key, add=True):
    m = _meta(B.ticket(c, t["key"]))
    rec = m.get("cluster")
    if not rec or (key in rec[side]) == add:
        return
    rec[side] = rec[side] + [key] if add else [x for x in rec[side] if x != key]
    _save(c, t["key"], m)


def record_edge(c, t, b):
    """`t waits on b` was asked for and at least one is a child: the edge goes to its root, and the child keeps a record."""
    if root_key(t) == root_key(b):
        return _record(c, t, "inner", b["key"])
    if t["parent"]: _record(c, t, "blockers", b["key"])
    if b["parent"]: _record(c, b, "dependents", t["key"])


def forget_edge(c, t, b):
    """`bl dep rm` naming a child: drop it from the record. True when the root's edge must stay, as another member has it too."""
    if not (t["parent"] or b["parent"]):
        return False
    tr, br = root_key(t), root_key(b)
    if tr == br:
        _record(c, t, "inner", b["key"], add=False)
        return True
    if t["parent"]:
        for x in {b["key"], br}: _record(c, t, "blockers", x, add=False)
    if b["parent"]:
        for x in {t["key"], tr}: _record(c, b, "dependents", x, add=False)

    def owners(root, side, other):
        return [m["key"] for m in [B.ticket(c, root), *children(c, root)] for x in (_meta(m).get("cluster") or {}).get(side) or []
                if root_key(B.ticket(c, B.moves.alias(c, x) or x)) == other]
    still = (owners(tr, "blockers", br) if t["parent"] else []) + (owners(br, "dependents", tr) if b["parent"] else [])
    if still:
        note(f"{tr} still waits on {br}, for {', '.join(dict.fromkeys(still))}")
    return bool(still)


def set_go(c, root, on):
    """bl go / --off / a project pause on a root: an order for the whole cluster. Off also clears what its members brought."""
    for t in [B.ticket(c, root), *children(c, root)]:
        m = _meta(t)
        rec = m.get("cluster")
        if not rec or (on and t["key"] != root):
            continue
        rec["go"] = on
        if not on: rec["now"] = False
        _save(c, t["key"], m)


def _own_milestone(c, t, rec):
    """Out of the cluster: back to the milestone it had, unless the cluster was given another (or moved) meanwhile."""
    if rec and "joined_ms" in rec and t["milestone"] == rec["joined_ms"] != rec.get("milestone"):
        c.execute("UPDATE tickets SET milestone=? WHERE key=?", (rec.get("milestone"), t["key"]))


# ---------------------------------------------------------------- taking out, dissolving (inside the caller's transaction)
def ungroup(c, root, keys, reason, whole=False):
    """Make `keys` ordinary tickets again, with the edges they had that still make sense; returns notes on edges skipped.
    An edge the root gained after the grouping belongs to the whole cluster: it stays on the root, and when the cluster is
    dissolved every child gets it too."""
    leaving, notes = set(keys), []
    members = [B.ticket(c, root)] + children(c, root)
    inside = {m["key"] for m in members}
    recs = {m["key"]: _meta(m).get("cluster") for m in members}

    def now_at(k):
        """Where an edge to recorded key k points today: a moved ticket's new key, a grouped ticket's root."""
        if k in leaving:
            return k
        t = c.execute("SELECT * FROM tickets WHERE key=?", (B.moves.alias(c, k) or k,)).fetchone()
        return None if not t else t["key"] if t["key"] in leaving else root_key(t)

    def at(rec, side):
        return {x for x in (now_at(k) for k in (rec or {}).get(side) or []) if x}

    def edge(t, b, silent=False):
        if t == b or c.execute("SELECT 1 FROM deps WHERE ticket=? AND blocker=?", (t, b)).fetchone():
            return
        if B.would_cycle(c, t, b):
            notes.append(f"skipped {t} waits on {b}: it would create a cycle"); return
        c.execute("INSERT INTO deps(ticket, blocker) VALUES(?,?)", (t, b))
        B.event(c, "dep", t, body=f"waits on {b}")

    cur = {"blockers": {b["key"] for b in B.blockers(c, root)}, "dependents": {d["key"] for d in B.dependents(c, root)}}
    owned = {side: set().union(*(at(rec, side) for rec in recs.values())) for side in cur}
    kept = {side: set().union(set(), *(at(recs[k], side) for k in inside - leaving)) for side in cur}
    c.executemany("UPDATE tickets SET parent=NULL WHERE key=?", [(k,) for k in leaving])
    # The root lets go of the edges only the leaving tickets brought in, before they go back where they came from.
    for side, sql in (("blockers", "DELETE FROM deps WHERE ticket=? AND blocker=?"), ("dependents", "DELETE FROM deps WHERE blocker=? AND ticket=?")):
        for x in (cur[side] & owned[side]) - kept[side]:
            if any(x in at(recs[k], side) for k in leaving):
                c.execute(sql, (root, x))
    for k in sorted(leaving):
        rec = recs[k]
        share = {s: (cur[s] - owned[s] if rec else cur[s]) if whole else set() for s in cur}
        for b in sorted((at(rec, "blockers") & cur["blockers"]) | share["blockers"]):
            edge(k, b)
        for d in sorted((at(rec, "dependents") & cur["dependents"]) | share["dependents"]):
            edge(d, k)
    for k in sorted(inside):   # edges inside the cluster, where one end is now outside
        for b in sorted(at(recs[k], "inner")):
            t = k if k in leaving else root
            if t == b or (t not in leaving and b not in leaving):
                continue
            bt, tt = B.ticket(c, b), B.ticket(c, t)
            if tt["state"] == "in_progress" and bt["state"] not in B.SATISFIED:
                notes.append(f"skipped {t} waits on {b}: {t} is running"); continue
            edge(t, b)
    rm = _meta(B.ticket(c, root))
    for k in leaving:
        t, rec = B.ticket(c, k), recs[k]
        m = _meta(t)
        m.pop("cluster", None); m.pop("canceled_with", None)
        for f in ("go", "now"):   # an order given to this ticket goes back with it, unless it was called off meanwhile
            if rm.get(f) and ((rec or {}).get(f) or whole and f == "go" and (recs[root] or {}).get("go")): m[f] = True
        m["cluster_left"] = {"root": root, "at": B.now(), "reason": reason}
        _save(c, k, m)
        _own_milestone(c, t, rec)
        B.event(c, "cluster", k, body=f"left cluster {root}: {reason}", data={"root": root})
    B.event(c, "cluster", root, body=f"cluster: {'dissolved' if whole else 'moved out ' + ', '.join(sorted(leaving))}: {reason}",
            data={"removed": sorted(leaving)})
    for f in ("go", "now"):   # the order that came with a leaving ticket leaves with it
        if rm.get(f) and recs[root] and not any((recs[k] or {}).get(f) for k in inside - leaving) and any((recs[k] or {}).get(f) for k in leaving):
            rm.pop(f); _save(c, root, rm)
            B.event(c, "go", root, body=f"{f} flag left with {', '.join(sorted(leaving))}")
    if not children(c, root):
        r = B.ticket(c, root)
        m = _meta(r)
        rec = m.pop("cluster", None) or {}
        _save(c, root, m)
        _own_milestone(c, r, rec)
        if rec.get("priority") is not None:
            c.execute("UPDATE tickets SET priority=? WHERE key=?", (rec["priority"], root))
        if whole and rec.get("made"):   # the root was only a wrapper for the group: nothing is left to do in it
            c.execute("DELETE FROM deps WHERE ticket=? OR blocker=?", (root, root))
            c.execute("UPDATE tickets SET state='canceled', finished=?, updated=? WHERE key=?", (B.now(), B.now(), root))
            B.event(c, "state", root, body=f"{r['state']} → canceled: cluster dissolved ({reason})")
    B.refresh_milestones(c, members[0]["project"])
    return notes


# ---------------------------------------------------------------- the ordinary commands, on a member of a cluster
def done_gate(c, t):
    """Die when t is a root with open children. Called inside the transaction of every way to finish a ticket."""
    ks = open_children(c, t["key"])
    if ks:
        B.die(f"{t['key']} is a cluster with open children: {', '.join(k['key'] for k in ks)}. For each: finish it (bl done KEY -m \"…\"), "
              f"cancel it (bl cancel KEY --reason \"…\") or move it out (bl cluster rm KEY --reason \"…\")")


def results(c, root):
    """The done children's results: a PR linked in one must be merged before the root is done."""
    return [k["result"] for k in children(c, root) if k["state"] == "done" and k["result"]]


def done_child(c, a, t):
    """`bl done CHILD`: the root's session records one finished piece. No review or merge gate here; the root has both."""
    root = B.ticket(c, t["parent"])
    if t["state"] in B.FINAL:
        B.die(f"{t['key']} is already {t['state']}")
    if not a.force and (root["state"] != "in_progress" or root["claimed_by"] != B.agent_id()):
        B.die(f"{t['key']} is a child of cluster {root['key']}, which is " + (f"held by {root['claimed_by']}, not {B.agent_id()}"
              if root["state"] == "in_progress" else root["state"]) + ": its root's session marks it done (pass --force)")
    if not (a.message or "").strip():
        B.die(f"give {t['key']} its own short result: bl done {t['key']} -m \"what changed, how verified\"")
    c.execute("UPDATE tickets SET state='done', result=?, started=coalesce(started, ?), finished=?, updated=? WHERE key=?",
              (a.message, root["started"], B.now(), B.now(), t["key"]))
    B.event(c, "state", t["key"], body=f"{t['state']} → done (in cluster {root['key']}): {a.message}")
    p = progress(c, root["key"])
    return f"done ({root['key']} {p['done']}/{p['total']}" + (f"; open: {', '.join(p['open'])})" if p["open"] else f"; all children done: finish with bl done {root['key']})")


def move_check(c, t, state):
    """Rules for bl move / reopen / cancel / approve on a cluster member, before the change."""
    if t["parent"] and state not in ("todo", "done", "canceled"):
        B.die(f"{t['key']} is a child of cluster {t['parent']} and has no run of its own: a child is todo, done or canceled "
              f"(move {t['parent']}, or take it out with bl cluster rm)")
    if t["parent"] and state == "todo" and B.ticket(c, t["parent"])["state"] == "backlog":
        B.die(f"its cluster {t['parent']} is in backlog: move that to todo")
    if state in ("done", "in_review"):
        done_gate(c, t)


def moved(c, t, state, reason):
    """After a member changed state: a root carries its children along, a reopened child brings its finished root back."""
    key = t["key"]
    why = f": {reason}" if reason else ""
    if t["parent"]:
        root = B.ticket(c, t["parent"])
        if t["state"] in B.FINAL and state not in B.FINAL:
            m = _meta(t)
            if m.pop("canceled_with", None):
                _save(c, key, m)
            if root["state"] in B.FINAL + ("in_review", "failed"):
                c.execute("UPDATE tickets SET state='todo', attempts=0, finished=NULL, claimed_by=NULL, lease_until=NULL, updated=? WHERE key=?",
                          (B.now(), root["key"]))
                B.event(c, "state", root["key"], body=f"{root['state']} → todo: its child {key} was reopened{why}")
            elif root["state"] == "in_progress":
                unstage(c, root["key"], f"its child {key} was reopened")
        elif state == "canceled" and root["state"] in ("todo", "backlog") and (_meta(root).get("cluster") or {}).get("made") \
                and all(k["state"] == "canceled" for k in children(c, root["key"])):
            c.execute("UPDATE tickets SET state='canceled', finished=?, updated=? WHERE key=?", (B.now(), B.now(), root["key"]))
            B.event(c, "state", root["key"], body=f"{root['state']} → canceled: every child of this cluster is canceled")
        return
    for k in children(c, key):
        m, new = _meta(k), None
        if state == "canceled" and k["state"] not in B.FINAL:
            new = "canceled"; m["canceled_with"] = key
        elif state in ("todo", "backlog") and k["state"] in ("todo", "backlog") and k["state"] != state:
            new = state
        elif state in ("todo", "backlog") and m.pop("canceled_with", None):
            new = state
        if new:
            _save(c, k["key"], m)
            c.execute("UPDATE tickets SET state=?, finished=? WHERE key=?", (new, B.now() if new in B.FINAL else None, k["key"]))
            B.event(c, "state", k["key"], body=f"{k['state']} → {new} with its cluster {key}{why}")


def set_check(t, k, v, has_kids):
    """bl set on a member: fields that only make sense on the ticket that runs."""
    if t["parent"] and k in ("assignee", "executor", "harness", "review", "milestone", "meta.executor", "meta.harness", "meta.review") and v:
        B.die(f"{t['key']} is a child of cluster {t['parent']}: set {k} on {t['parent']}, or take it out first (bl cluster rm {t['key']} --reason …)")
    if has_kids and k == "assignee" and v:
        B.die(f"{t['key']} is a cluster root, run by one worker session: it can't be assigned to {v} (file a separate ticket for that step)")


def set_parent(c, t, v):
    """bl set KEY parent=ROOT (or parent= to take it out)."""
    if v:
        if t["parent"] and t["parent"] != v.upper():
            B.die(f"{t['key']} is already a child of {t['parent']}: take it out first (bl cluster rm {t['key']} --reason …)")
        group(c, v, [t["key"]])
    elif t["parent"]:
        take_out(c, [t["key"]], "parent cleared", force=False)


def take_out(c, keys, reason, force):
    by_root, notes = {}, []
    for k in dict.fromkeys(x.upper() for x in keys):
        t = B.ticket(c, k)
        if not t["parent"]:
            B.die(f"{t['key']} isn't in a cluster")
        if t["state"] in B.FINAL:
            B.die(f"{t['key']} is {t['state']}: it stays as part of the cluster's record")
        by_root.setdefault(t["parent"], []).append(t["key"])
    for root, ks in by_root.items():
        r = B.ticket(c, root)
        if r["state"] == "in_progress" and r["claimed_by"] != B.agent_id() and not force:
            B.die(f"{root} is running ({r['claimed_by']}) and may be working on {', '.join(ks)}: pass --force to take it out anyway")
        # The last one out of a root that was only a wrapper: the root goes too, or the daemon would run an empty ticket.
        empty = (_meta(r).get("cluster") or {}).get("made") and r["state"] != "in_progress" and {k["key"] for k in children(c, root)} == set(ks)
        notes += ungroup(c, root, ks, reason, whole=bool(empty))
    return notes


# ---------------------------------------------------------------- prompts
def _earlier(c, k):
    p = B.project_row(c, k["project"])
    if not p["repo"]:
        return None
    repo = Path(p["repo"]).expanduser()
    wt = repo.parent / f"{repo.name}-wt" / k["key"]
    return f"Earlier work on it: worktree {wt} (branch bl/{k['key'].lower()}); look there before starting over." if wt.exists() else None


def state_lines(c, root):
    return [f"- {k['key']} [{k['state']}] {k['title']}" + (f": {B._clip(k['result'], 300)}" if k["state"] == "done" and k["result"] else "")
            for k in children(c, root)]


def child_specs(c, root, only_open=False):
    """Every child in full: spec (with its Done when), notes, and the result of a finished one."""
    L = []
    for k in children(c, root):
        L.append(f"### {k['key']} [{k['state']}] {k['title']}")
        if k["state"] in B.FINAL:
            L += [f"Result: {k['result'] or '(none)'}", ""]
            if only_open or k["state"] == "canceled":
                continue
        L += [(k["body"] or "(no body: the title is the spec)").strip(), ""]
        rec = _meta(k).get("cluster") or {}
        if rec.get("inner"):
            L += [f"Order hint: before the grouping it waited on {', '.join(rec['inner'])}.", ""]
        if k["doc_slug"]:
            L += [f"Design doc: {k['doc_slug']}", ""]
        notes = c.execute("SELECT at, actor, body FROM events WHERE ticket=? AND kind='comment' ORDER BY id DESC LIMIT 6", (k["key"],)).fetchall()
        if notes:
            L += ["Notes (newest first):"] + [f"- {n['at']} {n['actor']}: {n['body']}" for n in notes] + [""]
        old = _earlier(c, k) if k["state"] not in B.FINAL else None
        if old:
            L += [old, ""]
    return L


def how_to(t, n):
    k, p = t["key"], t["project"]
    return [f"{k} is the root of a cluster: a mini project of {n} child ticket{'s' if n != 1 else ''} that this one session owns. "
            "The daemon runs only the root, so nobody else will pick up a child.",
            "- **You orchestrate it.** Choose the order, whether to use subagents or do it all yourself, and whether it is one PR or "
            "several. Fewer, fuller PRs are the aim; split when the parts are safer apart.",
            f"- Mark each child as you finish it, with its own short result: `bl done CHILD -m \"what changed, PR, how verified\"`. That "
            f"record is what a resumed session keeps. A child may be marked before its PR merges; {k} itself is done only once every PR is merged.",
            f"- Work you discover that matters to this cluster becomes a new child, finished in this session: `bl add {p} \"title\" -b \"spec, "
            f"Done when\" --parent {k}`. Only unrelated work becomes a separate ticket (`bl add {p} \"title\" -b …`).",
            "- A child you won't do: `bl cancel CHILD --reason \"…\"`, or `bl cluster rm CHILD --reason \"…\"` to make it an ordinary ticket again.",
            f"- Others may add children while you run. `bl cluster show {k}` lists them; `bl done {k}` refuses while one is open.", ""]


def prompt_lines(c, t, compact=False):
    n = len(children(c, t["key"]))
    if not n:
        return []
    if compact:
        return [f"## Cluster: {tag(c, t['key'])[8:]} children done", *how_to(t, n), *state_lines(c, t["key"]), "",
                "Their specs: `bl show CHILD`.", ""]
    return [f"## Cluster: the {n} child ticket{'s' if n != 1 else ''} you own ({tag(c, t['key'])[8:]} done)", *how_to(t, n), *child_specs(c, t["key"])]


def resume_lines(c, t):
    """For a resumed root: what is done, and the open children in full (some may be new since the session last ran)."""
    if not children(c, t["key"]):
        return ""
    return "\n\n" + "\n".join([f"## Cluster progress ({tag(c, t['key'])[8:]} children done)", *how_to(t, len(children(c, t["key"]))),
                               "Finished children stay finished; don't redo them.", "", *child_specs(c, t["key"], only_open=True)]).rstrip()


# ---------------------------------------------------------------- CLI
def _dict(c, root):
    r = B.ticket(c, root)
    return {"root": r["key"], "title": r["title"], "state": r["state"], "project": r["project"], **(progress(c, root) or {}),
            "children": [{"key": k["key"], "title": k["title"], "state": k["state"], "result": k["result"]} for k in children(c, root)]}


def _text(c, root):
    r = B.ticket(c, root)
    L = [f"{r['key']} [{r['state']}] {r['title']}  ({tag(c, root) or 'no children'})"]
    bs = [b["key"] for b in B.open_blockers(c, root)]
    if bs: L.append("  waits on: " + ", ".join(bs))
    ds = [d["key"] for d in B.dependents(c, root) if d["state"] not in B.FINAL]
    if ds: L.append("  blocks:   " + ", ".join(ds))
    return "\n".join(L + ["  " + x for x in state_lines(c, root)])


def cmd_cluster(a):
    c = B.connect()
    if a.action == "ls":
        proj = B.project_row(c, a.keys[0])["key"] if a.keys else None
        rows = c.execute("SELECT * FROM tickets r WHERE EXISTS (SELECT 1 FROM tickets k WHERE k.parent=r.key)"
                         + (" AND project=?" if proj else "") + ("" if a.all else " AND state NOT IN ('done','canceled')") + " ORDER BY project, id",
                         (proj,) if proj else ()).fetchall()
        B.out(a, [_dict(c, r["key"]) for r in rows], "\n".join(_text(c, r["key"]) for r in rows) or "(no clusters)")
        return
    if not a.keys:
        B.die(f"usage: bl cluster {a.action} KEY …")
    if a.action == "show":
        t = B.ticket(c, a.keys[0])
        B.out(a, _dict(c, root_key(t)), _text(c, root_key(t)))
        return
    if a.action in ("rm", "dissolve") and not (a.reason or "").strip():
        B.die(f"bl cluster {a.action} needs --reason \"why\"")
    if a.action == "dissolve":   # a finished child goes back to being a ticket of its own: its PR must be merged (outside the lock)
        bad = B.unmerged_prs(*results(c, B.ticket(c, a.keys[0])["key"])) if not os.environ.get("BL_SKIP_MERGE_GATE") else []
        if bad and not a.force:
            B.die(f"a finished child's PR is not merged: {', '.join(bad)} (merge it first, or pass --force)")
    notes = []
    with B.tx(c):
        if a.action == "create":
            if bool(a.root) == bool(a.title):
                B.die("bl cluster create KEY KEY … (--title \"goal\" [-b body] for a new root | --root KEY for an existing one)")
            if a.root:
                root = B.ticket(c, a.root)["key"]
                if B.ticket(c, root)["state"] == "in_progress":
                    B.die(f"{root} is in progress (to hand a running session more work: bl cluster add {root} KEY)")
            else:
                first = B.ticket(c, a.keys[0])
                body = sys.stdin.read() if a.body == "-" else (a.body or "")
                root = B.new_ticket(c, first["project"], a.title, body, state=first["state"], priority=first["priority"],
                                    meta={x: _meta(first)[x] for x in ("review", "executor", "harness") if _meta(first).get(x)})
            got = group(c, root, [k for k in a.keys if k.upper() != root], made=not a.root)
            if not got:
                B.die("nothing to group")
        elif a.action == "add":
            root = B.ticket(c, a.keys[0])["key"]
            if not group(c, root, a.keys[1:]):
                B.die(f"nothing to add to {root}")
        elif a.action == "rm":
            root = root_key(B.ticket(c, a.keys[0]))
            notes = take_out(c, a.keys, a.reason, a.force)
        else:
            r = B.ticket(c, a.keys[0]); root = r["key"]
            if not children(c, root):
                B.die(f"{root} isn't a cluster root")
            if r["state"] == "in_progress":
                B.die(f"{root} is running: let it finish, or bl release it first")
            if r["state"] in B.FINAL:
                B.die(f"{root} is {r['state']}: nothing to dissolve")
            ks = [k["key"] for k in children(c, root)]
            notes = ungroup(c, root, ks, a.reason, whole=True)
        for n in notes:
            note(n)
        text = _text(c, root) if a.action != "dissolve" else f"dissolved {root} [{B.ticket(c, root)['state']}]; ordinary tickets again: {', '.join(ks)}"
        B.out(a, {**_dict(c, root), "notes": notes, "dry_run": a.dry_run}, text + ("\n(dry run: nothing changed)" if a.dry_run else ""))
        if a.dry_run:
            sys.stdout.flush()
            raise SystemExit(0)   # rolls the transaction back


def add_parser(P):
    p = P("cluster", cmd_cluster, help="a root ticket with flat child tickets, run as one session: create, add, rm, dissolve, show, ls")
    p.add_argument("action", choices=["create", "add", "rm", "dissolve", "show", "ls"])
    p.add_argument("keys", nargs="*", help="create: the children; add: ROOT then children; rm: children; dissolve/show: ROOT; ls: [PROJ]")
    p.add_argument("--root", help="create: make this existing ticket the root"); p.add_argument("--title", help="create: file a new root with this title")
    p.add_argument("-b", "--body", help="create: the new root's goal (- for stdin)"); p.add_argument("--reason", help="rm, dissolve: why")
    p.add_argument("--dry-run", dest="dry_run", action="store_true", help="check it and show the result, change nothing")
    p.add_argument("--force", action="store_true"); p.add_argument("--all", action="store_true", help="ls: finished clusters too")
    return p
