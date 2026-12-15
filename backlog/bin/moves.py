"""bl move-project: move a ticket to another project, keeping the old key as an alias (CHITO-BOTS-6).

The ticket gets a new key in the target project (its next sequence number) and keeps its id, body, state, attempts,
result, events, comments and deps: every row that names the old key (deps both ways, parent, events, notes, messages,
milestone gate/showcase, schedules.last_ticket) is rewritten to the new one. ticket_aliases(old_key, new_key) makes the
old key keep working: bl resolves it in every argument that takes a ticket key (resolve_args, called from main) and in
bl's ticket() lookup; chito resolves it in /api/backlog/ticket/KEY and redirects /projects/P/OLD to the new key.

Imported by `bl`, which calls bind(globals()) so this module can use bl's helpers. Stdlib only.
"""
import os
import sqlite3
import sys

G = {}  # bl's globals, set by bind()


class _B:
    def __getattr__(self, k):
        return G[k]


B = _B()

ALIAS_SCHEMA = """
CREATE TABLE IF NOT EXISTS ticket_aliases(old_key TEXT PRIMARY KEY, new_key TEXT NOT NULL, at TEXT NOT NULL, actor TEXT);
CREATE INDEX IF NOT EXISTS ticket_aliases_new ON ticket_aliases(new_key);
"""
# Argument names that hold ticket keys (comma lists for after/blocks), and the commands where a name means something else.
KEY_ARGS = ("key", "keys", "ticket", "blocker", "target", "after", "blocks", "parent", "gate", "root")
NOT_A_TICKET = {("project", "key"), ("schedule", "key"), ("team", "key"), ("config", "key"), ("milestone", "target"),
                ("msg", "target"), ("move-project", "project")}


def bind(g):
    global G
    G = g


def migrate(c):
    """Additive and idempotent: called from bl's connect()."""
    c.executescript(ALIAS_SCHEMA)


def alias(c, key):
    """The current key of a moved ticket, or None. Aliases are kept one hop deep (move() repoints older ones)."""
    if not key:
        return None
    try:
        r = c.execute("SELECT new_key FROM ticket_aliases WHERE old_key=?", (key.upper(),)).fetchone()
    except sqlite3.OperationalError:   # no table yet: nothing was ever moved
        return None
    return r[0] if r else None


def resolve_args(a):
    """Rewrite moved ticket keys in the parsed arguments (and BL_TICKET) to their current keys, before the command runs."""
    cmd = getattr(a, "cmd", None)
    wanted = []
    for name in KEY_ARGS:
        v = getattr(a, name, None)
        if v and (cmd, name) not in NOT_A_TICKET and isinstance(v, (str, list)):
            wanted.append(name)
    env = (os.environ.get("BL_TICKET") or "").upper()
    fields = cmd in ("set", "milestone") and any(f.startswith(("parent=", "gate=")) for f in (getattr(a, "fields", None) or []))
    if (not wanted and not env and not fields) or not B.DB.exists():
        return
    try:
        c = sqlite3.connect(B.DB, timeout=30)
        rows = dict(c.execute("SELECT old_key, new_key FROM ticket_aliases").fetchall())
        live = {r[0] for r in c.execute(f"SELECT key FROM tickets WHERE key IN ({','.join('?' * len(rows))})", list(rows))} if rows else set()
        c.close()
    except sqlite3.Error:
        return
    if not rows:
        return

    def fix(k):
        u = k.strip().upper()
        if u in rows and u not in live:
            print(f"bl: {u} moved to {rows[u]}", file=sys.stderr)
            return rows[u]
        return k

    for name in wanted:
        v = getattr(a, name)
        if isinstance(v, list):
            setattr(a, name, [fix(x) for x in v])
        elif name in ("after", "blocks"):
            setattr(a, name, ",".join(fix(x) for x in v.split(",") if x.strip()))
        else:
            setattr(a, name, fix(v))
    if cmd in ("set", "milestone") and isinstance(getattr(a, "fields", None), list):
        a.fields = [f.split("=", 1)[0] + "=" + fix(f.split("=", 1)[1]) if f.split("=", 1)[0] in ("parent", "gate") and "=" in f else f
                    for f in a.fields]
    if env and env in rows and env not in live:
        os.environ["BL_TICKET"] = rows[env]


# ---------------------------------------------------------------- the move
def move(c, key, proj, milestone=None):
    with B.tx(c):   # the checks too: a claim or a grouping can't slip in between them and the move
        return _move(c, key, proj, milestone)


def _move(c, key, proj, milestone):
    t = B.ticket(c, key)
    p = B.project_row(c, proj)
    old, dest = t["key"], p["key"]
    if t["project"] == dest:
        B.die(f"{old} is already in {dest}")
    if t["state"] == "in_progress" or t["claimed_by"]:
        B.die(f"{old} is {t['state']}" + (f", claimed by {t['claimed_by']}" if t["claimed_by"] else "")
              + ": move it once the worker is done (or bl release it first)")
    if p["status"] == "archived":
        B.die(f"{dest} is archived (bl project resume {dest} first)")
    if t["parent"]:
        B.die(f"{old} is a child of cluster {t['parent']}: move {t['parent']} (its children follow), or take {old} out first "
              f"(bl cluster rm {old} --reason …)")
    meta = B.json.loads(t["meta"] or "{}")
    if meta.get("showcase_for"):
        B.die(f"{old} is the showcase ticket of {meta['showcase_for']}: it stays with its milestone")
    # Work tied to the key by name (worktree folder, bl/<key> branch, the resumed session, a briefing the daemon will
    # write back): moving would orphan it.
    busy = [w for w, on in (("parked with a PR (bl park)", meta.get("parked")), ("staged (bl stage)", meta.get("staged")),
                            ("being briefed", (meta.get("brief") or {}).get("pending"))) if on]
    if busy:
        B.die(f"{old} is {busy[0]}: move it once that is merged or cleared")
    m = B.milestone(c, milestone) if milestone else None
    if m and m["project"] != dest:
        B.die(f"{m['key']} belongs to {m['project']}, not {dest}")
    c.execute("PRAGMA defer_foreign_keys=ON")   # tickets.key is referenced by deps and parent: check at commit
    kids = B.clusters.children(c, old)
    new = _move_one(c, t, p, m)
    for k in kids:   # a cluster stays in one project: the children follow their root
        _move_one(c, k, p, m)
    return old, new


def _move_one(c, t, p, m):
    """Give one ticket its new key in project p, inside move()'s transaction."""
    old, dest = t["key"], p["key"]
    seq = c.execute("UPDATE projects SET next_seq=next_seq+1 WHERE key=? RETURNING next_seq-1", (dest,)).fetchone()[0]
    new = f"{dest}-{seq}"
    if c.execute("SELECT 1 FROM tickets WHERE key=?", (new,)).fetchone():
        B.die(f"{new} already exists (the project's sequence is behind): nothing moved")
    oldm = c.execute("SELECT * FROM milestones WHERE key=?", (t["milestone"],)).fetchone() if t["milestone"] else None
    if oldm and oldm["showcase_ticket"]:   # leaving its milestone: the showcase no longer waits on it
        c.execute("DELETE FROM deps WHERE ticket=? AND blocker=?", (oldm["showcase_ticket"], old))
    c.execute("UPDATE tickets SET key=?, project=?, milestone=NULL, updated=? WHERE key=?", (new, dest, B.now(), old))
    for sql in ("UPDATE deps SET ticket=? WHERE ticket=?", "UPDATE deps SET blocker=? WHERE blocker=?",
                "UPDATE tickets SET parent=? WHERE parent=?", "UPDATE notes SET ticket=? WHERE ticket=?",
                "UPDATE messages SET ticket=? WHERE ticket=?", "UPDATE milestones SET gate=? WHERE gate=?",
                "UPDATE schedules SET last_ticket=? WHERE last_ticket=?", "UPDATE inbox SET ticket=? WHERE ticket=?",
                "UPDATE ticket_aliases SET new_key=? WHERE new_key=?"):   # older aliases follow, one hop deep
        c.execute(sql, (new, old))
    c.execute("UPDATE events SET ticket=?, project=? WHERE ticket=?", (new, dest, old))
    c.execute("DELETE FROM ticket_aliases WHERE old_key=?", (new,))   # never alias a live key
    c.execute("INSERT OR REPLACE INTO ticket_aliases(old_key,new_key,at,actor) VALUES(?,?,?,?)", (old, new, B.now(), B.agent_id()))
    if m:
        B.assign_milestone(c, new, m["key"])
    if oldm:
        B.sync_showcase(c, oldm)
    if p["status"] == "done" and t["state"] in ("todo", "backlog", "failed", "in_review"):
        B.set_project_status(c, dest, "executing", f"ticket {new} moved in")
    B.event(c, "moved", new, dest, body=f"moved from {old} ({t['project']})" + (f", milestone {m['key']}" if m else ""),
            data={"from": old, "to": new})
    B.event(c, "moved", None, t["project"], body=f"{old} moved to {new} ({dest})", data={"from": old, "to": new})
    for r in c.execute("SELECT scope, value FROM settings WHERE key='main_health'").fetchall():   # the red-main fix ticket
        h = B.json.loads(r["value"] or "{}")
        if isinstance(h, dict) and h.get("ticket") == old:
            h["ticket"] = new
            c.execute("UPDATE settings SET value=? WHERE scope=? AND key='main_health'", (B.json.dumps(h), r["scope"]))
    if c.execute("SELECT 1 FROM deps WHERE ticket=? OR blocker=? UNION ALL SELECT 1 FROM tickets WHERE parent=?",
                 (old, old, old)).fetchone():
        B.die(f"move left references to {old}: nothing moved")
    return new


def cmd_move_project(a):
    c = B.connect()
    old, new = move(c, a.key, a.project, a.milestone)
    B.out(a, {"key": new, "from": old}, f"{old} -> {new}")


def add_parser(P):
    p = P("move-project", cmd_move_project,
          help="move a ticket to another project: new key there, same history, deps rewired, the old key still works")
    p.add_argument("key"); p.add_argument("project"); p.add_argument("--milestone", help="a milestone of the target project")
    return p
