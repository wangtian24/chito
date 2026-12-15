"""Teams: the level above projects (CHITO-BOTS, design doc chito-teams-and-bots-design §1, §2, §8).

A team has a key, a name, a charter, its numbers (in words), an optional repo and a desk: its evergreen home project,
which can't be marked done or archived. Every project may belong to one team (projects.team; NULL = unowned).
Team memo = the `bl memo` notes on the desk project; worker prompts of every project in the team include it.

Imported by `bl`, which calls bind(globals()) so this module can use bl's helpers (connect, tx, event, ...)
without growing the 3,700-line script. Stdlib only.
"""
import json
import sys
from datetime import datetime, timedelta, timezone

G = {}  # bl's globals, set by bind()


class _B:
    def __getattr__(self, k):
        return G[k]


B = _B()

TEAM_SCHEMA = """
CREATE TABLE IF NOT EXISTS teams(key TEXT PRIMARY KEY, name TEXT NOT NULL, charter TEXT NOT NULL DEFAULT '',
  numbers TEXT NOT NULL DEFAULT '',          -- the team's numbers, in words (how MC-PULSE measures them)
  desk TEXT REFERENCES projects(key), repo TEXT, meta TEXT NOT NULL DEFAULT '{}', created TEXT, updated TEXT);
"""
TEAM_FIELDS = ("name", "charter", "numbers", "desk", "repo")
OPEN = ("todo", "in_progress", "in_review", "failed", "backlog")


def bind(g):
    """Keep a live reference to bl's globals (names defined after the import are looked up at call time)."""
    global G
    G = g


def migrate(c):
    """Additive and idempotent: called from bl's connect()."""
    c.executescript(TEAM_SCHEMA)
    B.migrate(c, "projects", {"team": "TEXT", "desk": "INTEGER NOT NULL DEFAULT 0"})


def _now():
    return B.now()


def team_row(c, key, required=True):
    r = c.execute("SELECT * FROM teams WHERE key=?", ((key or "").upper(),)).fetchone()
    if not r and required:
        B.die(f"no team {key} (bl team ls)")
    return r


def _text(v):
    return sys.stdin.read().strip() if v == "-" else (v or "")


# ---------------------------------------------------------------- guards and hooks used by bl
def desk_guard(p, new_status):
    """A desk is evergreen: it can't be marked done or archived."""
    if p["desk"] and new_status in ("done", "archived"):
        B.die(f"{p['key']} is a team desk: it is evergreen and can't be {new_status} "
              f"(move the desk first: bl team set {p['team'] or 'TEAM'} desk=OTHER)")


def check_team(c, key):
    """Validate a team key for projects.team; '' clears it."""
    if key in ("", None):
        return None
    return team_row(c, key)["key"]


def make_desk(c, team_key, proj_key, repo=None, name=None):
    """Mark (or create) proj_key as the desk of team_key. Caller holds the transaction."""
    proj_key = proj_key.upper()
    p = c.execute("SELECT * FROM projects WHERE key=?", (proj_key,)).fetchone()
    if not p:
        c.execute("INSERT INTO projects(key,name,repo,status,executor,evergreen,desk,team,created,updated) "
                  "VALUES(?,?,?,'executing','daemon',1,1,?,?,?)", (proj_key, f"{name or team_key} desk", repo, team_key, _now(), _now()))
        B.event(c, "created", project=proj_key, body=f"project {proj_key} (desk of team {team_key})")
    else:
        if p["team"] and p["team"] != team_key and p["desk"]:
            B.die(f"{proj_key} is already the desk of team {p['team']}")
        revive = p["status"] in ("done", "archived")   # a revived desk runs as a queue, so no orchestrator is orphaned
        c.execute("UPDATE projects SET desk=1, evergreen=1, team=?, status=?, executor=?, updated=? WHERE key=?",
                  (team_key, "executing" if revive else p["status"], "daemon" if revive else p["executor"], _now(), proj_key))
        moved = f" (moved from team {p['team']})" if p["team"] and p["team"] != team_key else ""
        B.event(c, "project", project=proj_key, body=f"desk of team {team_key}{moved}")
    old = c.execute("SELECT desk FROM teams WHERE key=?", (team_key,)).fetchone()
    if old and old["desk"] and old["desk"] != proj_key:
        c.execute("UPDATE projects SET desk=0, updated=? WHERE key=?", (_now(), old["desk"]))  # stays in the team, stays evergreen
    return proj_key


def memo_lines(c, project_key):
    """Team memo for a worker prompt: the desk's memory notes, when the project is in a team and isn't the desk itself."""
    p = c.execute("SELECT team FROM projects WHERE key=?", (project_key,)).fetchone()
    if not p or not p["team"]:
        return []
    t = team_row(c, p["team"], required=False)
    if not t:
        return []
    L = [f"## Team {t['key']} ({t['name']})" + (f" · desk {t['desk']}" if t["desk"] else "")]
    if (t["charter"] or "").strip():
        L.append("Charter: " + t["charter"].strip())
    if not t["desk"] or t["desk"] == project_key:   # the desk's own memory is already the project area above
        return L + [""]
    notes = B.area_notes(c, t["desk"], "memory", limit=int(B.setting(c, "prompt_team_memo_limit", project_key)))
    clip = int(B.setting(c, "prompt_memo_clip", project_key))
    older = c.execute("SELECT count(*) FROM notes WHERE project=? AND kind='memory' AND archived IS NULL",
                      (t["desk"],)).fetchone()[0] - len(notes)
    if notes or older > 0:
        L.append(f"Team memo (facts and decisions for every project in the team; add with `bl memo {t['desk']} \"...\"`):")
        L += [f"- #{n['id']} {n['created'][:10]}: {B._clip(n['body'], clip)}" for n in notes]
        if older > 0:
            L.append(f"- ({older} older not shown: `bl area {t['desk']}`)")
    else:
        L.append(f"Team memo: none yet (add with `bl memo {t['desk']} \"...\"`).")
    return L + [""]


def team_order(c):
    """Projects grouped for bl status: [(team row or None, [project rows])], desk first, unowned last."""
    teams = c.execute("SELECT * FROM teams ORDER BY key").fetchall()
    projs = c.execute("SELECT * FROM projects WHERE status!='archived' ORDER BY desk DESC, key").fetchall()
    known = {t["key"] for t in teams}
    out = [(t, [p for p in projs if p["team"] == t["key"]]) for t in teams]
    out.append((None, [p for p in projs if p["team"] not in known]))
    return [(t, ps) for t, ps in out if ps or t is not None]


# ---------------------------------------------------------------- live snapshot
def status(c, key):
    t = team_row(c, key)
    day_ago = (datetime.now(timezone.utc) - timedelta(hours=24)).strftime("%Y-%m-%dT%H:%M:%SZ")
    projs = c.execute("SELECT * FROM projects WHERE team=? ORDER BY desk DESC, (status='archived'), key", (t["key"],)).fetchall()
    keys = [p["key"] for p in projs]
    q = ",".join("?" * len(keys)) or "NULL"
    res = {"team": t["key"], "name": t["name"], "charter": t["charter"], "numbers": t["numbers"], "desk": t["desk"],
           "repo": t["repo"], "projects": [], "milestones": [], "in_flight": [], "failed": [], "needs_human": [], "done_24h": []}
    for p in projs:
        cnt = {r["state"]: r["n"] for r in c.execute("SELECT state, count(*) n FROM tickets WHERE project=? GROUP BY state", (p["key"],))}
        res["projects"].append({"key": p["key"], "name": p["name"], "status": p["status"], "desk": bool(p["desk"]),
                                "executor": p["executor"], "counts": cnt})
    for m in c.execute(f"SELECT * FROM milestones WHERE project IN ({q}) AND status IN ('planned','active','reached','showcased') "
                       "ORDER BY project, seq", keys).fetchall():
        w = B.ms_work(c, m)
        res["milestones"].append({"key": m["key"], "title": m["title"], "status": m["status"], "due": m["due"],
                                  "done": sum(1 for x in w if x["state"] == "done"), "total": len(w)})
    tk = lambda r: {"key": r["key"], "title": r["title"], "state": r["state"], "project": r["project"]}
    res["in_flight"] = [dict(tk(r), claimed_by=r["claimed_by"], started=r["started"]) for r in c.execute(
        f"SELECT * FROM tickets WHERE project IN ({q}) AND state IN ('in_progress','in_review') ORDER BY started", keys)]
    res["failed"] = [dict(tk(r), attempts=r["attempts"], result=B._clip((r["result"] or ""), 300)) for r in c.execute(
        f"SELECT * FROM tickets WHERE project IN ({q}) AND state='failed' ORDER BY updated DESC", keys)]
    waiting, hand = B.answers.split(c.execute(
        f"""SELECT * FROM tickets t WHERE project IN ({q}) AND state='todo' AND assignee='human' AND NOT EXISTS
            (SELECT 1 FROM deps d JOIN tickets b ON b.key=d.blocker WHERE d.ticket=t.key AND b.state NOT IN ('done','canceled'))
            ORDER BY priority, id""", keys).fetchall())
    res["needs_human"], res["in_hand"] = [tk(r) for r in waiting], [dict(tk(r), in_hand=r["in_hand"]) for r in hand]
    res["done_24h"] = [dict(tk(r), finished=r["finished"], result=B._clip(((r["result"] or "").splitlines() or [""])[0], 200))
                       for r in c.execute(f"SELECT * FROM tickets WHERE project IN ({q}) AND state='done' AND parent IS NULL AND finished>=? "
                                          "ORDER BY finished DESC", (*keys, day_ago))]
    return res


def status_text(s, done_limit=None, done_results=True):
    """done_limit caps 'Done in the last 24 h' (newest first, '+N more' after); done_results=False lists titles only.
    Bot seeds use both to stay small (the CoS sees every team); `bl team status` shows everything."""
    done = s["done_24h"] if done_limit is None else s["done_24h"][:done_limit]
    L = [f"# Team {s['team']}: {s['name']}" + (f" · desk {s['desk']}" if s["desk"] else "")]
    if s["numbers"]:
        L.append(f"Numbers: {s['numbers']}")
    L.append("Projects:")
    for p in s["projects"]:
        cnt = p["counts"]
        L.append(f"- {p['key']}{' (desk)' if p['desk'] else ''} [{p['status']}] {p['name']}: {cnt.get('done', 0)}/{sum(cnt.values())} done"
                 + "".join(f" {k}={v}" for k, v in cnt.items() if k != "done" and v))
    if not s["projects"]:
        L.append("- (none: bl project set P team=" + s["team"] + ")")
    sections = [("Milestones", s["milestones"], lambda m: f"{m['key']} {m['title']} [{m['status']}, {m['done']}/{m['total']} done"
                 + (f", due {m['due']}" if m["due"] else "") + "]"),
                ("In flight", s["in_flight"], lambda t: f"{t['key']} [{t['state']}] {t['title']}"),
                ("Failed", s["failed"], lambda t: f"{t['key']} {t['title']} (attempts {t['attempts']}): {t['result']}"),
                ("Waiting on a human (unblocked)", s["needs_human"], lambda t: f"{t['key']} {t['title']}"),
                ("Done in the last 24 h", done, lambda t: f"{t['key']} {t['title']}" + (f": {t['result']}" if done_results else ""))]
    for title, rows, fmt in sections:
        L.append(f"{title}: none" if not rows else f"{title}:")
        L += [f"- {fmt(r)}" for r in rows]
    if len(done) < len(s["done_24h"]):
        L.append(f"- (+{len(s['done_24h']) - len(done)} more done in the last 24 h: `bl team status {s['team']}`)")
    return "\n".join(L)


# ---------------------------------------------------------------- CLI: bl team add|ls|show|set|status
def cmd_team(a):
    c = B.connect()
    act = a.action
    if act != "ls" and not a.key:
        B.die(f"usage: bl team {act} KEY ...")
    key = (a.key or "").upper()
    if act == "add":
        if team_row(c, key, required=False):
            B.die(f"team {key} exists (bl team set {key} field=value)")
        if not a.desk:
            B.die("bl team add KEY \"Name\" --desk PROJ: every team has a desk project")
        repo = B.os.path.expanduser(a.repo) if a.repo else None
        with B.tx(c):
            c.execute("INSERT INTO teams(key,name,charter,numbers,repo,created,updated) VALUES(?,?,?,?,?,?,?)",
                      (key, a.name or key, _text(a.charter), _text(a.numbers), repo, _now(), _now()))
            desk = make_desk(c, key, a.desk, repo, a.name)
            c.execute("UPDATE teams SET desk=? WHERE key=?", (desk, key))
            B.event(c, "team", project=desk, body=f"team {key} created (desk {desk})")
        print(key)
    elif act == "ls":
        rows = c.execute("""SELECT t.*, (SELECT count(*) FROM projects p WHERE p.team=t.key AND p.status!='archived') projects
                            FROM teams t ORDER BY key""").fetchall()
        unowned = c.execute("SELECT key FROM projects WHERE status NOT IN ('archived','done') AND (team IS NULL OR team NOT IN "
                            "(SELECT key FROM teams)) ORDER BY key").fetchall()
        B.out(a, {"teams": [dict(r) for r in rows], "unowned": [r["key"] for r in unowned]},
              "\n".join([f"{r['key']:12} desk {r['desk'] or '-':14} {r['projects']:3} projects  {r['name']}" for r in rows]
                        or ["(no teams: bl team add KEY \"Name\" --desk PROJ)"])
              + (f"\nunowned: {', '.join(r['key'] for r in unowned)}" if unowned else ""))
    elif act == "show":
        t = team_row(c, key)
        projs = c.execute("SELECT key, name, status, desk FROM projects WHERE team=? ORDER BY desk DESC, key", (key,)).fetchall()
        memo = B.area_notes(c, t["desk"], "memory", limit=60) if t["desk"] else []
        if a.json:
            print(json.dumps({**dict(t), "projects": [dict(p) for p in projs], "memo": [dict(n) for n in memo]}, indent=1)); return
        L = [f"# Team {t['key']}: {t['name']}", f"Desk: {t['desk'] or '-'}" + (f" · repo: {t['repo']}" if t["repo"] else "")]
        if t["numbers"]:
            L.append(f"Numbers: {t['numbers']}")
        if t["charter"]:
            L += ["", "## Charter", t["charter"]]
        L += ["", "## Projects"] + [f"- {p['key']}{' (desk)' if p['desk'] else ''} [{p['status']}] {p['name']}" for p in projs]
        L += ["", f"## Team memo (bl memo {t['desk']} \"...\")"] + ([f"- #{n['id']} {n['created'][:10]}: {n['body']}" for n in memo] or ["(none)"])
        print("\n".join(L))
    elif act == "set":
        t = team_row(c, key)
        fields = ([a.name] if a.name else []) + (a.fields or [])
        if not fields or any("=" not in f for f in fields):
            B.die("usage: bl team set KEY field=value ... (fields: " + ", ".join(TEAM_FIELDS) + "; charter=- / numbers=- read stdin)")
        with B.tx(c):
            for kv in fields:
                k, v = kv.split("=", 1)
                if k not in TEAM_FIELDS:
                    B.die(f"unknown team field {k} ({', '.join(TEAM_FIELDS)})")
                if k in ("charter", "numbers"):
                    v = _text(v)
                if k == "name" and not v:
                    B.die("a team needs a name")
                if k == "desk":
                    if not v:
                        B.die("every team has a desk")
                    v = make_desk(c, key, v, t["repo"], t["name"])
                if k == "repo" and v:
                    v = B.os.path.expanduser(v)
                c.execute(f"UPDATE teams SET {k}=?, updated=? WHERE key=?", (v if v != "" or k in ("charter", "numbers") else None, _now(), key))
                B.event(c, "team", project=t["desk"], body=f"team {key}: {k}=" + (v[:200] if isinstance(v, str) else str(v)))
        print("ok")
    elif act == "status":
        s = status(c, key)
        print(json.dumps(s, indent=1, default=str) if a.json else status_text(s))


def add_parser(P):
    p = P("team", cmd_team, help="teams: the level above projects (desk, charter, numbers, memo, live status)")
    p.add_argument("action", choices=["add", "ls", "show", "set", "status"]); p.add_argument("key", nargs="?")
    p.add_argument("name", nargs="?"); p.add_argument("fields", nargs="*")
    p.add_argument("--desk", help="add: the team's desk project (created if missing); evergreen, can't be done or archived")
    p.add_argument("--repo"); p.add_argument("--charter", help="text, or - for stdin"); p.add_argument("--numbers", help="the team's numbers in words, or - for stdin")
    return p
