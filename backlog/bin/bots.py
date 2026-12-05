"""Bots: an identity with a current session (CHITO-BOTS, design doc chito-teams-and-bots-design §3, §8, §11).

A bot is not a process. It is a row in `bots` (name, role cos|head, team, model, home dir, current session, status)
plus a chain of `bot_sessions` (one row per Claude session it has had, with the handoff note that ended it).
Its home is ~/.backlog/bots/<name>/, whose CLAUDE.md holds the standing bot rules; every session runs there.

- `bl bot add NAME --role cos|head [--team KEY]`, `bl bot ls`, `bl bot show NAME`, `bl bot set NAME field=value`
- `bl bot seed NAME`: the first prompt of a fresh session (rules, charter, numbers, team memo, last 1-2 handoffs,
  live `bl team status`; the CoS gets every team)
- `bl bot start NAME`: a fresh headless session (`claude --model sonnet -p <seed>` in the home dir); the previous
  session ends and the new one becomes current
- `bl bot open NAME`: exec `claude --resume <current>` in the home dir (starts one first if there is none)
- `bl bot handoff [NAME] -m TEXT|-`: inside a bot session, store the handoff note on the current session row

`backlog/bin/bot` is a thin entry: `bot X ...` = `bl bot X ...`. BL_CLAUDE_BIN overrides the claude binary (tests).
Imported by `bl`, which calls bind(globals()). Stdlib only.
"""
import json
import os
import re
import subprocess
import sys
import uuid
from pathlib import Path

G = {}  # bl's globals, set by bind()


class _B:
    def __getattr__(self, k):
        return G[k]


B = _B()

BOT_SCHEMA = """
CREATE TABLE IF NOT EXISTS bots(name TEXT PRIMARY KEY, role TEXT NOT NULL,      -- cos | head
  team TEXT REFERENCES teams(key), model TEXT NOT NULL DEFAULT 'sonnet', cwd TEXT NOT NULL,
  current_session TEXT, status TEXT NOT NULL DEFAULT 'asleep',      -- asleep | thinking | terminal
  roll_tokens INTEGER NOT NULL DEFAULT 120000, roll_days INTEGER NOT NULL DEFAULT 7,
  meta TEXT NOT NULL DEFAULT '{}', created TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS bot_sessions(id INTEGER PRIMARY KEY, bot TEXT NOT NULL, session_id TEXT NOT NULL,
  started TEXT, ended TEXT, handoff TEXT, tokens INTEGER);
CREATE INDEX IF NOT EXISTS bot_sessions_bot ON bot_sessions(bot, id);
CREATE INDEX IF NOT EXISTS bot_sessions_sid ON bot_sessions(session_id);
"""
ROLES = ("cos", "head")
NAME_RE = re.compile(r"^[a-z][a-z0-9-]{0,30}$")
SET_FIELDS = ("team", "model", "roll_tokens", "roll_days")
# What a bot session may run without asking: reading and filing in the backlog, its own handoff, and read-only gh.
# Nothing that edits, deploys or spends: no `bl run`/daemon (paid workers), no `bot start|open|set`, no git (diff/log
# --output writes files, fetch --upload-pack runs commands), and no Write/Edit. Bots plan, workers build.
ALLOWED_TOOLS = [f"Bash(bl {c}:*)" for c in ("show", "ls", "status", "area", "log", "graph", "team status", "team show",
                                              "team ls", "add", "comment", "memo", "say", "msg reply", "milestone ls",
                                              "milestone show")] + \
                ["Bash(bot handoff:*)", "Bash(bot ls:*)", "Bash(bot show:*)", "Bash(bot seed:*)", "Bash(git status:*)",
                 "Bash(gh pr view:*)", "Bash(gh pr list:*)", "Bash(gh pr checks:*)", "Bash(gh issue view:*)", "Bash(gh issue list:*)"]
DISALLOWED_TOOLS = ["Write", "Edit", "NotebookEdit", "Bash(bl run:*)", "Bash(bl daemon:*)", "Bash(bot start:*)", "Bash(bot open:*)",
                    "Bash(bot set:*)", "Bash(git push:*)", "Bash(git fetch:*)", "Bash(git commit:*)", "Bash(git branch:*)",
                    "Bash(gh pr create:*)", "Bash(gh pr merge:*)", "Bash(gh api:*)", "Bash(gh workflow:*)"]
START_TIMEOUT = 900


def bind(g):
    global G
    G = g


def migrate(c):
    """Additive and idempotent: called from bl's connect()."""
    c.executescript(BOT_SCHEMA)


def claude_bin():
    return os.environ.get("BL_CLAUDE_BIN") or "claude"


def bots_dir():
    return B.HOME / "bots"


def bot_row(c, name, required=True):
    r = c.execute("SELECT * FROM bots WHERE name=?", ((name or "").lower(),)).fetchone()
    if not r and required:
        B.die(f"no bot {name} (bot ls)")
    return r


def current_row(c, bot):
    return c.execute("SELECT * FROM bot_sessions WHERE bot=? AND session_id=? ORDER BY id DESC LIMIT 1",
                     (bot["name"], bot["current_session"])).fetchone() if bot["current_session"] else None


def resolve_self(c, name=None):
    """Which bot is asking: an explicit name, else BL_BOT (set on every session we launch), else the Claude session id
    (a chito background resume doesn't carry BL_BOT), else the home dir we are running in."""
    if name:
        return bot_row(c, name)
    if os.environ.get("BL_BOT"):
        return bot_row(c, os.environ["BL_BOT"])
    sid = os.environ.get("CLAUDE_CODE_SESSION_ID")
    if sid:
        r = c.execute("SELECT bot FROM bot_sessions WHERE session_id=? ORDER BY id DESC LIMIT 1", (sid,)).fetchone()
        if r:
            return bot_row(c, r["bot"])
    try:
        rel = Path.cwd().resolve().relative_to(bots_dir().resolve())
        if rel.parts:
            return bot_row(c, rel.parts[0])
    except (ValueError, OSError):
        pass
    B.die("which bot? run this inside a bot session, or name it: bot handoff NAME -m ...")


# ---------------------------------------------------------------- rules and seed
def _team(c, bot):
    return B.teams.team_row(c, bot["team"], required=False) if bot["team"] else None


def who(c, bot):
    if bot["role"] == "cos":
        return "the Chief of Staff (CoS): the owner's one entry point, above every team's head"
    t = _team(c, bot)
    return f"the head of team {bot['team']}" + (f" ({t['name']})" if t else "")


def duties(bot):
    if bot["role"] == "cos":
        return ["route what the owner asks to the right team (file it as a ticket on that team's desk, or tell its head)",
                "answer questions across teams from live status, not memory",
                "settle disputes between teams; keep company memory",
                "write the one morning brief; receive the owner's Slack work orders"]
    return ["turn what the owner wants into projects, milestones and tickets in your team",
            "triage failed tickets and stuck human tickets; prepare the owner's decisions with a short TL;DR and pictures",
            "report your team's numbers; keep the team memo"]


def rules(c, bot):
    t = _team(c, bot)
    desk = t["desk"] if t else None
    where = (f"in your team's projects (loose work goes on the desk {desk}: `bl add {desk} \"title\" -b \"...\"`)" if desk
             else "on the desk of the team that owns it (`bl team ls` lists teams and desks; `bl add DESK \"title\" -b \"...\"`)")
    status = f"`bl team status {bot['team']}`" if bot["team"] else "`bl team status KEY` for each team (`bl team ls`)"
    memo = f"`bl memo {desk} \"...\"`" if desk else "`bl memo DESK \"...\"` on the team it concerns"
    L = [f"# Bot {bot['name']}",
         f"You are **{bot['name']}**, {who(c, bot)}. You are a bot: an identity with a rolling session, run from chito's backlog "
         f"(`bot ls`, `bot show {bot['name']}`). Model: {bot['model']}.",
         "", "## Your job"] + [f"- {d}" for d in duties(bot)] + [
         "", "## Standing rules",
         "- You discuss, plan and file work. You never build: no code edits, no branches, no PRs. Work becomes tickets for workers, "
         f"filed {where}.",
         "- Never deploy, never spend money, never post or email anywhere outside chito and the Slack thread you were asked in. "
         "Anything like that becomes a ticket assigned to the human (`--assignee human`).",
         "- Answer briefly: the conclusion first, then a few bullets, then at most a few pointed questions.",
         f"- Read before you ask: {status}, `bl team show KEY`, `bl show TICKET`, `bl area PROJ`. Live state is always queried, never remembered.",
         f"- Durable facts and decisions go in the team memo: {memo}.",
         "- A message from the owner through chito arrives as `[chito message N, key ...]`: answer with `bl msg reply N \"...\"`.",
         "- When asked to hand off (your session got long), write what your next session needs (open threads, decisions, promises, "
         "who waits on what) with `bot handoff - <<'EOF'` ... `EOF`, then stop."]
    return "\n".join(L)


def write_home(c, bot):
    home = Path(bot["cwd"])
    home.mkdir(parents=True, exist_ok=True)
    (home / "CLAUDE.md").write_text(rules(c, bot) + "\n")
    return home


def handoffs(c, name, n=2):
    return c.execute("SELECT * FROM bot_sessions WHERE bot=? AND handoff IS NOT NULL AND handoff!='' ORDER BY id DESC LIMIT ?",
                     (name, n)).fetchall()


def _team_block(c, t, memo_limit, heading="##"):
    L = [f"{heading} Team {t['key']}: {t['name']}" + (f" · desk {t['desk']}" if t["desk"] else "")]
    if (t["charter"] or "").strip():
        L += ["Charter: " + t["charter"].strip()]
    if (t["numbers"] or "").strip():
        L += ["Numbers: " + t["numbers"].strip()]
    notes = B.area_notes(c, t["desk"], "memory", limit=memo_limit) if t["desk"] else []
    L.append(f"Team memo ({len(notes)} latest):" if notes else "Team memo: none yet.")
    L += [f"- #{n['id']} {n['created'][:10]}: {B._clip(n['body'], 400)}" for n in notes]
    live = B.teams.status_text(B.teams.status(c, t["key"])).splitlines()[1:]   # its heading and numbers are above
    L += ["", "Live status (`bl team status " + t["key"] + "`):"] + [ln for ln in live if not ln.startswith("Numbers: ")]
    return L


def seed(c, bot):
    L = [rules(c, bot), "", "# Where things stand (built by `bot seed` at " + B.now() + ")"]
    if bot["role"] == "cos":
        ts = c.execute("SELECT * FROM teams ORDER BY key").fetchall()
        L += ["", f"The company has {len(ts)} team(s): " + ", ".join(t["key"] for t in ts) + "." if ts else "No teams yet (bl team add).", ""]
        for t in ts:
            L += _team_block(c, t, memo_limit=10) + [""]
        heads = c.execute("SELECT name, team FROM bots WHERE role='head' ORDER BY team").fetchall()
        if heads:
            L += ["Heads: " + ", ".join(f"{h['name']} ({h['team']})" for h in heads), ""]
    else:
        t = _team(c, bot)
        L += [""] + (_team_block(c, t, memo_limit=40) if t else [f"(team {bot['team']} not found: bl team ls)"]) + [""]
    hs = handoffs(c, bot["name"])
    L.append("# Your last handoff notes (newest first)" if hs else "# Your last handoff notes: none (this is your first session)")
    for h in hs:
        L += ["", f"## Session {h['session_id'][:8]} ({(h['started'] or '')[:10]} to {(h['ended'] or 'now')[:10]})", h["handoff"].strip()]
    L += ["", "# Now",
          "This is the start of a fresh session. Reply in at most 5 lines: where things stand, and what needs the owner. "
          "Then wait for messages."]
    return "\n".join(L)


# ---------------------------------------------------------------- sessions
def session_flags(bot):
    return ["--model", bot["model"], "--allowedTools", ",".join(ALLOWED_TOOLS), "--disallowedTools", ",".join(DISALLOWED_TOOLS)]


def bot_env(bot):
    env = {k: v for k, v in os.environ.items() if not re.match(r"^(BL_TICKET|BL_PROJECT|CLAUDE_CODE_SESSION_ID|CLAUDECODE)$", k)}
    env.update(BL_BOT=bot["name"], BL_AGENT=f"bot:{bot['name']}")
    return env


def start(c, bot, quiet=False):
    """A fresh headless session seeded with `bot seed`. The previous session ends; the new one becomes current."""
    with B.tx(c):   # claim the bot atomically: one headless run per bot at a time (a stale claim expires)
        n = c.execute("UPDATE bots SET status='thinking', updated=? WHERE name=? AND (status!='thinking' OR updated<=?)",
                      (B.now(), bot["name"], B.later(-START_TIMEOUT // 60 - 1))).rowcount
    if not n:
        B.die(f"bot {bot['name']} is already thinking (one headless run per bot at a time)")
    done = False
    try:
        home = write_home(c, bot)
        sid = str(uuid.uuid4())
        cmd = [claude_bin(), "--session-id", sid, *session_flags(bot), "--output-format", "json", "-p", seed(c, bot)]
        try:
            r = subprocess.run(cmd, cwd=str(home), env=bot_env(bot), capture_output=True, text=True, timeout=START_TIMEOUT)
        except (OSError, subprocess.TimeoutExpired) as e:
            B.die(f"bot {bot['name']}: could not start {cmd[0]}: {e}")
        sid = _record(c, bot, cmd, r, sid, quiet)
        done = True
    finally:
        if not done:   # failure, Ctrl-C or kill: the bot is as it was
            with B.tx(c):
                c.execute("UPDATE bots SET status='asleep', updated=? WHERE name=?", (B.now(), bot["name"]))
    return sid


def _record(c, bot, cmd, r, sid, quiet=False):
    out = {}
    try:
        out = json.loads(r.stdout.strip().splitlines()[-1]) if r.stdout.strip() else {}
    except (ValueError, IndexError):
        pass
    sid = out.get("session_id") or sid
    if r.returncode or out.get("is_error"):
        B.die(f"bot {bot['name']}: {cmd[0]} exited {r.returncode}: {(r.stderr or r.stdout or '').strip()[-600:]}")
    t = B.now()
    with B.tx(c):
        c.execute("UPDATE bot_sessions SET ended=? WHERE bot=? AND ended IS NULL", (t, bot["name"]))
        # tokens stays empty here: the usage of a -p run is summed over its API calls, not the context size (rolling reads the transcript)
        c.execute("INSERT INTO bot_sessions(bot,session_id,started) VALUES(?,?,?)", (bot["name"], sid, t))
        c.execute("UPDATE bots SET current_session=?, status='asleep', updated=? WHERE name=?", (sid, t, bot["name"]))
        B.event(c, "bot", body=f"bot {bot['name']}: new session {sid[:8]}" + (f" (after {bot['current_session'][:8]})" if bot["current_session"] else ""))
    print(sid, file=sys.stderr if quiet else sys.stdout)
    if out.get("result"):
        print(out["result"].strip(), file=sys.stderr if quiet else sys.stdout)
    return sid


def open_cmd(bot):
    return [claude_bin(), "--resume", bot["current_session"], *session_flags(bot)]


# ---------------------------------------------------------------- CLI: bl bot ... (and the `bot` entry)
def _ls(c):
    rows = c.execute("""SELECT b.*, (SELECT count(*) FROM bot_sessions s WHERE s.bot=b.name) sessions,
                        (SELECT max(started) FROM bot_sessions s WHERE s.bot=b.name AND s.session_id=b.current_session) since
                        FROM bots b ORDER BY (b.role!='cos'), b.team, b.name""").fetchall()
    return [dict(r) for r in rows]


def cmd_bot(a):
    c = B.connect()
    act, name = a.action, (a.name or "").lower()
    if act in ("add", "seed", "start", "open", "show", "set") and not name:
        B.die(f"usage: bot {act} NAME ...")
    if act == "add":
        if not NAME_RE.match(name):
            B.die("a bot name is lowercase letters, digits and dashes (e.g. cos, growth)")
        if bot_row(c, name, required=False):
            B.die(f"bot {name} exists (bot show {name})")
        if not a.role:
            B.die("bot add NAME --role cos|head [--team KEY]")
        team = B.teams.check_team(c, a.team) if a.team else None
        if a.role == "head" and not team:
            B.die("a head bot needs --team KEY")
        if a.role == "cos" and c.execute("SELECT 1 FROM bots WHERE role='cos'").fetchone():
            B.die("there is already a Chief of Staff (bot ls)")
        if team and c.execute("SELECT 1 FROM bots WHERE role='head' AND team=?", (team,)).fetchone():
            B.die(f"team {team} already has a head (bot ls)")
        cwd = str(bots_dir() / name)
        with B.tx(c):
            c.execute("INSERT INTO bots(name,role,team,model,cwd,created,updated) VALUES(?,?,?,?,?,?,?)",
                      (name, a.role, team, a.model or "sonnet", cwd, B.now(), B.now()))
            B.event(c, "bot", project=(B.teams.team_row(c, team)["desk"] if team else None), body=f"bot {name} added ({a.role}" + (f", team {team})" if team else ")"))
        write_home(c, bot_row(c, name))
        print(name)
    elif act == "ls":
        rows = _ls(c)
        B.out(a, rows, "\n".join(f"{r['name']:12} {r['role']:5} {r['team'] or '-':10} {r['status']:9} "
                                 f"{(r['current_session'] or '-')[:8]:9} {r['sessions']:3} sessions  {r['cwd']}" for r in rows)
              or "(no bots: bot add cos --role cos)")
    elif act == "show":
        b = bot_row(c, name)
        ss = c.execute("SELECT * FROM bot_sessions WHERE bot=? ORDER BY id DESC", (name,)).fetchall()
        if a.json:
            print(json.dumps({**dict(b), "sessions": [dict(s) for s in ss]}, indent=1)); return
        L = [f"# Bot {b['name']}: {b['role']}" + (f", team {b['team']}" if b["team"] else ""),
             f"Model {b['model']} · status {b['status']} · home {b['cwd']}", f"Current session: {b['current_session'] or '- (bot start ' + name + ')'}",
             "", "## Sessions (newest first)"]
        for s in ss:
            L.append(f"- {s['session_id']} {(s['started'] or '')[:16]} → {(s['ended'] or 'current')[:16]}"
                     + (f" · {s['tokens']} tokens" if s["tokens"] else "") + (" · handoff:" if s["handoff"] else ""))
            if s["handoff"]:
                L += ["  " + ln for ln in s["handoff"].strip().splitlines()]
        print("\n".join(L if ss else L + ["(none)"]))
    elif act == "set":
        b = bot_row(c, name)
        if not a.fields or any("=" not in f for f in a.fields):
            B.die("usage: bot set NAME field=value ... (fields: " + ", ".join(SET_FIELDS) + ")")
        with B.tx(c):
            for kv in a.fields:
                k, v = kv.split("=", 1)
                if k not in SET_FIELDS:
                    B.die(f"unknown bot field {k} ({', '.join(SET_FIELDS)})")
                if k == "team":
                    v = B.teams.check_team(c, v)
                    if b["role"] == "head" and not v:
                        B.die("a head bot needs a team")
                    if b["role"] == "head" and c.execute("SELECT 1 FROM bots WHERE role='head' AND team=? AND name!=?", (v, name)).fetchone():
                        B.die(f"team {v} already has a head (bot ls)")
                if k == "model" and not v.strip():
                    B.die("model can't be empty (e.g. sonnet)")
                if k in ("roll_tokens", "roll_days"):
                    if not v.isdigit():
                        B.die(f"{k} is a number")
                    v = int(v)
                c.execute(f"UPDATE bots SET {k}=?, updated=? WHERE name=?", (v, B.now(), name))
        write_home(c, bot_row(c, name))
        print("ok")
    elif act == "seed":
        print(seed(c, bot_row(c, name)))
    elif act == "start":
        start(c, bot_row(c, name))
    elif act == "open":
        b = bot_row(c, name)
        if not b["current_session"]:
            print(f"bot {name}: no session yet, starting one (headless, a minute or two)...", file=sys.stderr)
            start(c, b, quiet=True)
            b = bot_row(c, name)
        home = write_home(c, b)
        cmd = open_cmd(b)
        if a.dry_run:
            print(json.dumps({"cwd": str(home), "cmd": cmd}))
            return
        c.close()
        os.chdir(home)
        os.execvpe(cmd[0], cmd, bot_env(b))
    elif act == "handoff":
        if name == "-":   # bot handoff - <<'EOF'
            name, a.message = "", "-"
        b = resolve_self(c, name or None)
        if a.message is None and sys.stdin.isatty():
            B.die("usage: bot handoff [NAME] -m \"...\" (or - and the note on stdin)")
        text = sys.stdin.read() if a.message in (None, "-") else a.message
        if not (text or "").strip():
            B.die("bot handoff: the note is empty (bot handoff -m \"...\" or - for stdin)")
        me = os.environ.get("CLAUDE_CODE_SESSION_ID") if not name else None   # an older session still open hands off its own row
        row = (c.execute("SELECT * FROM bot_sessions WHERE bot=? AND session_id=? ORDER BY id DESC LIMIT 1", (b["name"], me)).fetchone()
               if me else None) or current_row(c, b)
        if not row:
            B.die(f"bot {b['name']} has no current session (bot start {b['name']})")
        with B.tx(c):
            c.execute("UPDATE bot_sessions SET handoff=? WHERE id=?", (text.strip(), row["id"]))
            B.event(c, "bot", body=f"bot {b['name']}: handoff note for session {row['session_id'][:8]} ({len(text.strip())} chars)")
        print(f"handoff stored on {b['name']} session {row['session_id'][:8]}")


def add_parser(P):
    p = P("bot", cmd_bot, help="bots: the CoS and team heads, each an identity with a rolling session (also: the `bot` command)")
    p.add_argument("action", choices=["add", "ls", "show", "set", "seed", "start", "open", "handoff"])
    p.add_argument("name", nargs="?", help="bot name (handoff: optional inside a bot session)")
    p.add_argument("fields", nargs="*", help="set: field=value")
    p.add_argument("--role", choices=ROLES); p.add_argument("--team"); p.add_argument("--model", help="add: default sonnet")
    p.add_argument("-m", "--message", help="handoff: the note, or - for stdin (the default)")
    p.add_argument("--dry-run", dest="dry_run", action="store_true", help="open: print the command and cwd instead of running it")
    return p
