"""Project health (CHITO-49): why an executing project with unfinished tickets has nothing going on.

One rule, used by `bl status`, `bl health` (chito's Projects tab reads it) and the Chief of Staff's triage (via bl status):

- **dormant**: executing, not evergreen, has unfinished tickets, nothing running, ready or waiting on a time, and every
  unfinished chain ends in a backlog ticket (parked). Nothing happens until someone moves a ticket to todo.
- **waiting_you**: some chain ends in a ticket for the owner (assigned to a human, in review, or a handoff awaiting).
- **waiting_time**: some chain ends in a time gate (a handoff parked until a date, a ticket parked on main, a schedule).
- **stuck_failure**: a failed ticket is open (it blocks its dependents and won't retry by itself).
- **paused**: the project is paused with unfinished tickets.

When several apply the first in this order wins: stuck_failure, waiting_you, waiting_time, dormant. A project with
anything running or ready (or quota-paused ready work) gets no label. Each result also lists the parked (backlog)
chain ends with what they unblock (the board offers "Move KEY to todo" for them on dormant projects).

Imported by `bl`, which calls bind(globals()). Stdlib only.
"""
import json

G = {}


class _B:
    def __getattr__(self, k):
        return G[k]


B = _B()

LABELS = {"dormant": "Dormant", "waiting_you": "Waiting on you", "waiting_time": "Waiting on time",
          "stuck_failure": "Stuck on failure", "paused": "Paused"}
ORDER = ("stuck_failure", "waiting_you", "waiting_time", "dormant")
OPEN = ("backlog", "todo", "in_progress", "in_review", "failed")


def bind(g):
    global G
    G = g


def _meta(t):
    try:
        return json.loads(t["meta"] or "{}")
    except (TypeError, ValueError):
        return {}


def _open_blockers(c, key):
    return c.execute("SELECT b.* FROM deps d JOIN tickets b ON b.key=d.blocker WHERE d.ticket=? "
                     "AND b.state NOT IN ('done','canceled') ORDER BY b.id", (key,)).fetchall()


def end_kind(c, t):
    """What a chain end (an open ticket with no open blockers) waits on: failure | you | time | parked | moving."""
    st, m = t["state"], _meta(t)
    h = m.get("handoff") or {}
    if st == "failed":
        return "failure"
    if st == "in_progress":
        return "moving"
    if st == "backlog":
        return "parked"
    how = B.answers.in_hand(t) if st == "todo" else None
    if how == "parked":
        return "time"
    if how == "answer":
        return "moving"           # chito has the owner's answer in hand
    if st == "in_review" or t["assignee"] or h.get("phase") == "awaiting":
        return "you"
    if m.get("parked"):
        return "time"             # a PR parked until main is green: it resumes by itself
    return "moving"               # a plain todo: ready, or held by quota/locks that clear by themselves


def _kind_in(c, e, key):
    """end_kind, but a todo or backlog ticket in another project that isn't executing won't move by itself (nor after a
    Move to todo): someone must resume that project."""
    k = end_kind(c, e)
    if k in ("moving", "parked") and e["state"] in ("todo", "backlog") and e["project"] != key:
        r = c.execute("SELECT status FROM projects WHERE key=?", (e["project"],)).fetchone()
        if r and r["status"] != "executing":
            return "you"
    return k


def ends(c, t, memo=None, path=None):
    """The chain ends below an open ticket: open tickets with no open blockers (itself when it has none).
    memo (key -> ends) makes a whole project linear; path breaks cycles."""
    memo = {} if memo is None else memo
    path = set() if path is None else path
    k = t["key"]
    if k in memo:
        return memo[k]
    if k in path:
        return []
    path.add(k)
    bs = _open_blockers(c, k)
    out, have = [], set()
    for e in ([t] if not bs else [e for b in bs for e in ends(c, b, memo, path)]):
        if e["key"] not in have:
            have.add(e["key"]); out.append(e)
    path.discard(k)
    memo[k] = out
    return out


def _schedule_waits(c, key):
    try:
        r = c.execute("SELECT next_at FROM schedules WHERE key=? AND enabled=1", (key,)).fetchone()
    except Exception:
        return None
    return r["next_at"] if r and r["next_at"] else None


def health(c, p, ready_rows=None):
    """{project, label, title, why, parked: [{key,title,unblocks}], you, time, failed} or label None (nothing to flag)."""
    key = p["key"]
    res = {"project": key, "label": None, "title": None, "why": "", "parked": [], "you": [], "time": [], "failed": []}
    rows = c.execute("SELECT * FROM tickets WHERE project=? AND parent IS NULL AND state IN ('backlog','todo','in_progress','in_review','failed') "
                     "ORDER BY id", (key,)).fetchall()
    if not rows:
        return res
    if p["status"] == "paused":
        return dict(res, label="paused", title=LABELS["paused"], why=f"paused with {len(rows)} unfinished tickets")
    if p["status"] != "executing":
        return res
    if any(t["state"] == "in_progress" for t in rows) or (ready_rows if ready_rows is not None else B.ready(c, key, include_paused=True)):
        return res
    found = {}      # chain end key -> (kind, row, set of open tickets it holds up)
    memo = {}
    for t in rows:
        for e in ends(c, t, memo):
            k = found.setdefault(e["key"], [_kind_in(c, e, key), e, set()])
            if t["key"] != e["key"]:
                k[2].add(t["key"])
    kinds = {v[0] for v in found.values()}
    if "moving" in kinds:
        return res
    for v in found.values():
        kind, e, held = v
        item = {"key": e["key"], "title": e["title"], "state": e["state"], "project": e["project"], "unblocks": sorted(held, key=_num)}
        {"parked": res["parked"], "you": res["you"], "time": res["time"], "failure": res["failed"]}[kind].append(item)
    sched = _schedule_waits(c, key)
    if sched:
        res["time"].append({"key": key, "title": "schedule", "state": "schedule", "project": key, "unblocks": [], "at": sched})
    if res["failed"]:
        label = "stuck_failure"
        why = "failed: " + ", ".join(x["key"] for x in res["failed"]) + " (retry, fix or cancel)"
    elif res["you"]:
        label = "waiting_you"
        why = "waits on you: " + ", ".join(x["key"] for x in res["you"])
    elif res["time"]:
        label = "waiting_time"
        why = "waits on a date: " + ", ".join(x["key"] + (f" (next run {x['at']})" if x.get("at") else "") for x in res["time"])
    elif res["parked"] and not p["evergreen"]:
        label = "dormant"
        why = "every unfinished chain ends in backlog: " + "; ".join(move_hint(x) for x in res["parked"])
    else:
        return dict(res, parked=res["parked"])
    return dict(res, label=label, title=LABELS[label], why=why)


def _num(k):
    try:
        return (k.rsplit("-", 1)[0], int(k.rsplit("-", 1)[1]))
    except (IndexError, ValueError):
        return (k, 0)


def move_hint(x, most=5):
    u = x["unblocks"]
    return f"move {x['key']} to todo" + (f" to unblock {', '.join(u[:most])}{f' (+{len(u) - most} more)' if len(u) > most else ''}" if u else "")


def all_health(c, keys=None):
    ps = c.execute("SELECT * FROM projects ORDER BY key").fetchall()
    return [health(c, p) for p in ps if keys is None or p["key"] in keys]


def cmd_health(a):
    c = B.connect()
    keys = [k.upper() for k in (a.project or [])] or None
    rows = all_health(c, keys)
    if not a.all:
        rows = [r for r in rows if r["label"]]
    if a.json:
        print(json.dumps(rows, indent=1, default=str))
        return
    for r in rows:
        print(f"{r['project']}: {r['title'] or '-'}{' · ' + r['why'] if r['why'] else ''}")
