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
- `bl bot roll NAME`: roll now (a headless resume asks for the handoff, then a fresh seeded session); `bl bot roll --due`
  rolls every bot whose transcript is over roll_tokens or older than roll_days and idle (the daemon runs it every few
  minutes); `bl bot roll --check` shows sizes, ages and why each bot is or isn't due

`backlog/bin/bot` is a thin entry: `bot X ...` = `bl bot X ...`. BL_CLAUDE_BIN overrides the claude binary (tests).
Imported by `bl`, which calls bind(globals()). Stdlib only.
"""
import calendar
import json
import os
import time
import re
import subprocess
import sys
import uuid
from pathlib import Path

import inbox  # inbox.py: bot ask / reply / inbox / wake (CHITO-BOTS-12)
import posts  # posts.py: bot post / outbox, the teams Slack channel (CHITO-BOTS-17)
import brief  # brief.py: the CoS morning brief (CHITO-BOTS-16)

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
                                              "team ls", "add", "set", "comment", "memo", "say", "msg reply", "milestone ls",
                                              "milestone show")] + \
                ["Bash(bot handoff:*)", "Bash(bot ls:*)", "Bash(bot show:*)", "Bash(bot seed:*)", "Bash(bot ask:*)", "Bash(bot reply:*)", "Bash(bot inbox:*)", "Bash(bot post:*)", "Bash(bot brief:*)",
                 "Bash(git status:*)",
                 "Bash(gh pr view:*)", "Bash(gh pr list:*)", "Bash(gh pr checks:*)", "Bash(gh issue view:*)", "Bash(gh issue list:*)"]
DISALLOWED_TOOLS = ["Write", "Edit", "NotebookEdit", "Bash(bl run:*)", "Bash(bl daemon:*)", "Bash(bot start:*)", "Bash(bot open:*)", "Bash(bot roll:*)", "Bash(bot chat:*)", "Bash(bot wake:*)",
                    "Bash(bot outbox:*)", "Bash(bot set:*)", "Bash(git push:*)", "Bash(git fetch:*)", "Bash(git commit:*)", "Bash(git branch:*)",
                    "Bash(gh pr create:*)", "Bash(gh pr merge:*)", "Bash(gh api:*)", "Bash(gh workflow:*)"]
# Every bot also operates (the owner, 2026-12-08 for the CoS, 2026-12-09 for all heads: "make sure they all have the
# full ability to access our production, basically to do their job", instead of filing a ticket for a worker to read
# prod): start/pause projects, let single tickets run (`bl go`), retry/cancel/approve, deploy and check production
# through chito's API, read prod read-only with `mc-prod` (SQL on a snapshot copy, logs, status), read code and logs,
# and look things up on the web. Still no code edits, no git writes, no PR create/merge: workers build.
# curl only to chito's own API and mapcouch.com (no bare curl: -o writes files, -d @file sends them out); no git (log/show
# --output writes files); `bl daemon` only status/pause/resume, and only for the CoS (not run/install, which start paid
# workers or launchd jobs).
OPERATOR_TOOLS = [f"Bash(bl {c}:*)" for c in ("project", "go", "reopen", "cancel", "approve", "release", "dep", "move-project",
                                              "milestone", "quota", "main", "goal", "schedule", "msg",
                                              "tldr", "handoff", "prompt", "output", "export")] + \
                 ["Bash(curl -s localhost:8791/:*)", "Bash(curl -s http://localhost:8791/:*)",
                  "Bash(curl -s -X POST -H 'x-chito: 1' 'http://localhost:8791/api/:*)",
                  "Bash(curl -s 'localhost:8791/:*)", "Bash(curl -sI https://mapcouch.com:*)", "Bash(curl -s https://mapcouch.com/:*)",
                  "Bash(mc-prod:*)",
                  "Bash(mem search:*)", "Bash(mem add:*)", "Bash(gh run list:*)", "Bash(gh run view:*)",
                  "Bash(gh pr diff:*)", "Bash(gh repo view:*)", "Bash(bot outbox:*)", "Bash(bot wake:*)",
                  "Read", "Grep", "Glob", "WebSearch", "WebFetch"]
COS_EXTRA_TOOLS = OPERATOR_TOOLS + [f"Bash(bl daemon {c}:*)" for c in ("status", "pause", "resume")]
HEAD_EXTRA_TOOLS = OPERATOR_TOOLS + ["Bash(bl daemon status:*)"]
# Removed from DISALLOWED for every bot (a deny beats any allow; in -p mode whatever isn't allowed is refused anyway,
# so `bl daemon run|install` and a head's daemon pause/resume stay out without a deny).
OPERATOR_ALLOWED_BACK = ("Bash(bl daemon:*)", "Bash(bot outbox:*)", "Bash(bot wake:*)")
BOT_SET_FIELDS = ("title", "body", "assignee", "priority")   # what `bl set` may change from a bot session (set_guard)
START_TIMEOUT = 900
ROLL_IDLE_MINUTES = 15     # a transcript written this recently is a session in use: don't roll it
ROLL_RETRY_MINUTES = 60    # after a failed roll, wait this long before the daemon tries the bot again
HANDOFF_PROMPT = ("Your session is long, so it is rolling over: a fresh session will continue from your handoff note. "
                  "Write it now with `bot handoff - <<'EOF'` ... `EOF`: open threads, decisions, promises, who waits on what, "
                  "anything your next session must know that live status (`bl team status`) won't show. Then reply 'done' and stop.")


def bind(g):
    global G
    G = g
    inbox.bind(g, sys.modules[__name__])
    posts.bind(g, sys.modules[__name__])
    brief.bind(g, sys.modules[__name__])


def migrate(c):
    """Additive and idempotent: called from bl's connect()."""
    c.executescript(BOT_SCHEMA)
    inbox.migrate(c)
    posts.migrate(c)
    brief.migrate(c)


def claude_bin():
    return os.environ.get("BL_CLAUDE_BIN") or "claude"


def bots_dir():
    return B.HOME / "bots"


def bot_row(c, name, required=True):
    r = c.execute("SELECT * FROM bots WHERE name=?", ((name or "").lower(),)).fetchone()
    if not r and required:
        B.die(f"no bot {name} (bot ls)")
    return r


def set_guard(c, fields):
    """`bl set` from a bot session may only prepare a ticket: title, body, priority, and assignee=human. Never unassign
    (that would hand a human ticket to the daemon's workers); state, results, attempts, executor, review and meta stay
    with workers and the owner. No-op outside a bot session."""
    if not inbox.me_bot(c):
        return
    for kv in fields:
        k, _, v = kv.partition("=")
        if k not in BOT_SET_FIELDS:
            B.die(f"a bot may only set {', '.join(BOT_SET_FIELDS)} (not {k})")
        if k == "assignee" and v != "human":
            B.die("a bot may only set assignee=human")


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


PROD_DUTY = ("read production yourself, never file a ticket just to look something up: `mc-prod sql \"SELECT ...\"` "
             "(a read-only copy of the prod database, at most 15 minutes old; `--fresh` for a new copy, `--limit N`), "
             "`mc-prod schema [TABLE]`, `mc-prod logs --since 1h --grep TEXT`, `mc-prod status`. Leave the owner's own "
             "activity out of numbers. One command per call, no pipes. Only work that changes something goes to a worker.")


def duties(bot):
    if bot["role"] == "cos":
        return ["route what the owner asks to the right team (file it as a ticket on that team's desk, or tell its head)",
                "operate chito for the owner: when they say start, run, resume, pause, retry, cancel or approve, do it "
                "yourself, never send them to press a button. `bl go KEY...` runs single tickets now even in a paused "
                "project (the rest stays paused); `bl project resume|pause KEY` for whole projects; `bl reopen KEY` to "
                "retry a failed one; `bl daemon status|resume`. Pausing a project also clears go on its tickets. "
                "Say what you started and what it will cost (how many tickets).",
                "operate production through chito: deploy status `curl -s localhost:8791/api/deploy`, deploy "
                "`curl -s -X POST -H 'x-chito: 1' 'http://localhost:8791/api/deploy/run?target=main'` (only when the owner "
                "asks, or to ship a fix they ordered), its log `curl -s 'localhost:8791/api/deploy/log?id=ID'`, health "
                "`curl -sI https://mapcouch.com`. A broken deploy or an incident becomes an MC-OPS ticket with `bl go`.",
                PROD_DUTY,
                "answer questions across teams from live status, not memory; general questions too (read code with "
                "Read/Grep, search memory with `mem search`, look things up with WebSearch/WebFetch)",
                "settle disputes between teams; keep company memory",
                "write the one morning brief; receive the owner's Slack work orders"]
    return ["manage your team: turn what the owner wants into projects, milestones and tickets in your team's projects "
            "(never in another team's: ask its head, or the CoS)",
            "operate your team's work yourself, never send the owner to press a button: `bl go KEY...` runs single "
            "tickets now even in a paused project; `bl project resume|pause KEY`; `bl reopen KEY` to retry a failed one; "
            "`bl cancel`, `bl approve`. Say what you started and what it will cost (how many tickets).",
            PROD_DUTY,
            "check production through chito: deploy status `curl -s localhost:8791/api/deploy`, health "
            "`curl -sI https://mapcouch.com`; deploy (`curl -s -X POST -H 'x-chito: 1' "
            "'http://localhost:8791/api/deploy/run?target=main'`) only when the owner asks or your team owns the fix.",
            "look things up yourself: code with Read/Grep, memory with `mem search`, the web with WebSearch/WebFetch",
            "triage failed tickets and stuck human tickets; prepare the owner's decisions with a short TL;DR and pictures",
            "prepare human tickets: when work needs the owner (a decision, an account, money, a post), file it with "
            "`--assignee human` and a body that leads with what to do or decide, in at most 3 sentences, plus links; "
            "an existing ticket: `bl set KEY assignee=human body=\"...\"` (bots may set only title, body, priority, assignee)",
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
         "- Never spend money, never post or email anywhere outside chito and the Slack thread you were asked in; deploy only "
         "through chito as your job says. Anything else like that becomes a ticket assigned to the human (`--assignee human`).",
         "- Answer briefly: the conclusion first, then a few bullets, then at most a few pointed questions.",
         f"- Read before you ask: {status}, `bl team show KEY`, `bl show TICKET`, `bl area PROJ`. Live state is always queried, never remembered.",
         f"- Durable facts and decisions go in the team memo: {memo}.",
         "- A message from the owner through chito arrives as `[chito message N, key ...]`: answer with `bl msg reply N \"...\"`.",
         "- A message in your inbox (another bot, a channel) arrives as `[bot inbox #N from ...]`: answer with `bot reply N \"...\"`. "
         "To ask another bot (`bot ls`), read first, then `bot ask NAME \"...\"`: its answer comes to your inbox and wakes you, "
         "so end your turn instead of waiting, and answer your asker with `bot reply` once it comes. A bot-to-bot thread stops after 2 hops.",
         "- Slack: `bot post \"...\"` puts a short update in the teams channel (#mapcouch-teams) under your title. Only for "
         + ("what the owner must see today and can't wait for the brief" if bot["role"] == "cos" else
            "a milestone reached, a decision needed from the owner, or your weekly summary")
         + ": at most 8 lines, at most a few posts a day, detail behind chito/arti links. A reply in its thread comes to your "
         "inbox (from channel:slack:...): answer with `bot reply N`, which chito posts back in that thread. Nowhere else.",
         ] + ([
         "- The morning brief: after the 8 AM pulse an `[bot inbox #N from event]` row asks for it. Read every team's status, "
         "ask a head only when you need an answer, then send it with `bot brief - <<'EOF'` ... `EOF` (TL;DR in 3 lines, one "
         "line per team, the decisions waiting on the owner). It shows in chito and posts to Slack once; don't `bot post` it."
         ] if bot["role"] == "cos" else []) + ([
         f"- Wrap-ups: when a ticket in your team finishes (done or failed) or a project's wrap-up report is stored, a "
         "`[bot inbox #N from worker:KEY, FYI]` row lands in your inbox; so do team events (`from event`: a milestone "
         "showcased, a ticket failed twice, a human ticket unblocked, a run past 2 hours). They don't wake you one by one: they come with your "
         "next wake, or as one team digest at most once an hour. "
         "No reply: triage it (a failure: read `bl show KEY`, then file a retry, a follow-up or a human ticket; a decision "
         f"it settles: the team memo {memo})."] if bot["role"] == "head" else []) + [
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


SEED_DONE = {"cos": (5, False), "head": (10, True)}   # recently-done per team in a seed: (cap, with result text)


def _team_block(c, t, memo_limit, heading="##", done=(None, True)):
    L = [f"{heading} Team {t['key']}: {t['name']}" + (f" · desk {t['desk']}" if t["desk"] else "")]
    if (t["charter"] or "").strip():
        L += ["Charter: " + t["charter"].strip()]
    if (t["numbers"] or "").strip():
        L += ["Numbers: " + t["numbers"].strip()]
    notes = B.area_notes(c, t["desk"], "memory", limit=memo_limit) if t["desk"] else []
    L.append(f"Team memo ({len(notes)} latest):" if notes else "Team memo: none yet.")
    L += [f"- #{n['id']} {n['created'][:10]}: {B._clip(n['body'], 400)}" for n in notes]
    live = B.teams.status_text(B.teams.status(c, t["key"]), *done).splitlines()[1:]   # its heading and numbers are above
    L += ["", "Live status (`bl team status " + t["key"] + "`):"] + [ln for ln in live if not ln.startswith("Numbers: ")]
    return L


def seed(c, bot):
    L = [rules(c, bot), "", "# Where things stand (built by `bot seed` at " + B.now() + ")"]
    if bot["role"] == "cos":
        ts = c.execute("SELECT * FROM teams ORDER BY key").fetchall()
        L += ["", f"The company has {len(ts)} team(s): " + ", ".join(t["key"] for t in ts) + "." if ts else "No teams yet (bl team add).", ""]
        for t in ts:
            L += _team_block(c, t, memo_limit=10, done=SEED_DONE["cos"]) + [""]
        heads = c.execute("SELECT name, team FROM bots WHERE role='head' ORDER BY team").fetchall()
        if heads:
            L += ["Heads: " + ", ".join(f"{h['name']} ({h['team']})" for h in heads), ""]
    else:
        t = _team(c, bot)
        L += [""] + (_team_block(c, t, memo_limit=40, done=SEED_DONE["head"]) if t else [f"(team {bot['team']} not found: bl team ls)"]) + [""]
    hs = handoffs(c, bot["name"])
    L.append("# Your last handoff notes (newest first)" if hs else "# Your last handoff notes: none (this is your first session)")
    for h in hs:
        L += ["", f"## Session {h['session_id'][:8]} ({(h['started'] or '')[:10]} to {(h['ended'] or 'now')[:10]})", h["handoff"].strip()]
    L += ["", "# Now",
          "This is the start of a fresh session. Reply in at most 5 lines: where things stand, and what needs the owner. "
          "Then wait for messages."]
    return "\n".join(L)


# ---------------------------------------------------------------- sessions
def tool_lists(bot):
    extra = COS_EXTRA_TOOLS if bot["role"] == "cos" else HEAD_EXTRA_TOOLS
    return ALLOWED_TOOLS + extra, [t for t in DISALLOWED_TOOLS if t not in OPERATOR_ALLOWED_BACK]


def session_flags(bot):
    allowed, disallowed = tool_lists(bot)
    return ["--model", bot["model"], "--allowedTools", ",".join(allowed), "--disallowedTools", ",".join(disallowed)]


# A session started under another Claude account (the laptop signed in to a different one since) refuses a plain
# `claude --resume` (CHITO-28). bot_account_switch says what to do, owner's choice: ask (default: record it on the bot,
# the Org card shows it, inbox rows stay unread for the daemon's next wake) | allow (resume the same session with
# --allow-account-switch: its history is sent under the current account) | fresh (a fresh session seeded from the
# handoff notes on the current account; the old history stays with the old account).
ACCOUNT_RE = re.compile(r"was started with .{0,200}?this run would send its history using|--allow-account-switch \(same session\)", re.S)
ACCOUNT_MODES = ("ask", "allow", "fresh")


def account_mode(c):
    explicit = c.execute("SELECT 1 FROM settings WHERE scope='global' AND key='bot_account_switch'").fetchone()
    if not explicit and B.accounts.multi(c):   # several accounts set up here (bl account): switching between them is expected
        return "allow"
    v = str(B.setting(c, "bot_account_switch") or "ask").strip().lower()
    return v if v in ACCOUNT_MODES else "ask"


def account_error(r):
    return bool(r.returncode or _out(r).get("is_error")) and bool(ACCOUNT_RE.search((r.stderr or "") + (r.stdout or "")))


def account_note(sid, mode):
    return (f"session {sid[:8]} was started under another Claude account and can't resume on this one. "
            + {"ask": "Decide: `bl config global bot_account_switch allow` (same session, history sent under this account) "
                      "or `fresh` (new session from the handoff notes); unread messages are delivered on the next wake.",
               "allow": "Retrying with --allow-account-switch.",
               "fresh": "Starting a fresh seeded session on this account."}[mode])


def _out(r):
    try:
        return json.loads(r.stdout.strip().splitlines()[-1]) if (r.stdout or "").strip() else {}
    except (ValueError, IndexError):
        return {}


def run_resume(c, bot, prompt, env=None, fresh=True):
    """One headless `claude --resume <current> -p PROMPT` in the bot's home; the caller holds the claim. A session from
    another Claude account is recorded on the bot (meta.account_error) and handled per bot_account_switch; fresh=False
    (the roll's handoff turn) leaves a fresh start to the caller. Returns (r, out, bot): bot is the row the turn ran on
    (a new current session after a fresh start). OSError/TimeoutExpired propagate; a failed seeded start dies."""
    home = write_home(c, bot)

    def go(b, extra=()):
        cmd = [claude_bin(), "--resume", b["current_session"], *extra, *session_flags(b), "--output-format", "json", "-p", prompt]
        r = subprocess.run(cmd, cwd=str(home), env={**bot_env(b), **(env or {})}, capture_output=True, text=True, timeout=START_TIMEOUT)
        return r, _out(r)

    sid, mode = bot["current_session"], account_mode(c)
    switched = json.loads(bot_row(c, bot["name"])["meta"] or "{}").get("account_switched") or {}
    if mode == "allow" and switched.get("mode") == "allow" and switched.get("to") == sid:
        r, out = go(bot, ("--allow-account-switch",))   # already switched once: don't fail first on every turn
    else:
        r, out = go(bot)
    if account_error(r) and "--allow-account-switch" not in r.args:
        with B.tx(c):
            _set_meta(c, bot, account_error={"at": B.now(), "session": sid, "mode": mode, "text": account_note(sid, mode)})
            B.event(c, "bot", body=f"bot {bot['name']}: session {sid[:8]} was started under another Claude account ({mode})")
        if mode == "allow":
            touch_claim(c, bot)
            r, out = go(bot, ("--allow-account-switch",))
        elif mode == "fresh" and fresh:
            touch_claim(c, bot)
            start(c, bot_row(c, bot["name"]), quiet=True, claimed=True, keep=True)
            touch_claim(c, bot)
            bot = bot_row(c, bot["name"])
            r, out = go(bot)
        else:
            return r, out, bot
        if not (r.returncode or out.get("is_error")):
            with B.tx(c):
                _set_meta(c, bot, account_error=None, account_switched={"at": B.now(), "mode": mode, "from": sid, "to": bot["current_session"]})
    elif not (r.returncode or out.get("is_error")) and "account_error" in json.loads(bot_row(c, bot["name"])["meta"] or "{}"):
        with B.tx(c):   # resumed fine (signed back in to that account, or the owner continued it in a terminal)
            _set_meta(c, bot, account_error=None)
    return r, out, bot


def bot_env(bot):
    env = {k: v for k, v in os.environ.items() if not re.match(r"^(BL_TICKET|BL_PROJECT|CLAUDE_CODE_SESSION_ID|CLAUDECODE)$", k)}
    env.update(BL_BOT=bot["name"], BL_AGENT=f"bot:{bot['name']}")
    B.accounts.apply(B.connect(), None, env)   # which Claude account (CLAUDE_CONFIG_DIR): the global `account` choice
    return env


def busy_claim(bot):
    """A live claim: thinking, and not older than a run can last (a killed run's claim expires the same way claim() sees it)."""
    return bot["status"] == "thinking" and (bot["updated"] or "") > B.later(-START_TIMEOUT // 60 - 1)


def touch_claim(c, bot):
    with B.tx(c):
        c.execute("UPDATE bots SET updated=? WHERE name=? AND status='thinking'", (B.now(), bot["name"]))


def claim(c, bot):
    """Atomically mark the bot thinking: one headless run per bot at a time (a stale claim expires). False if taken."""
    with B.tx(c):
        return c.execute("UPDATE bots SET status='thinking', updated=? WHERE name=? AND (status!='thinking' OR updated<=?)",
                         (B.now(), bot["name"], B.later(-START_TIMEOUT // 60 - 1))).rowcount > 0


def unclaim(c, bot):
    with B.tx(c):
        c.execute("UPDATE bots SET status='asleep', updated=? WHERE name=? AND status='thinking'", (B.now(), bot["name"]))


def start(c, bot, quiet=False, claimed=False, keep=False):
    """A fresh headless session seeded with `bot seed`. The previous session ends; the new one becomes current."""
    if not claimed and not claim(c, bot):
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
        sid = _record(c, bot, cmd, r, sid, quiet, keep)
        done = True
    finally:
        if not done:   # failure, Ctrl-C or kill: the bot is as it was
            unclaim(c, bot)
    return sid


def _record(c, bot, cmd, r, sid, quiet=False, keep=False):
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
        # keep: the caller goes on with another turn under the same claim (bot chat), so the bot stays thinking
        c.execute("UPDATE bots SET current_session=?, status=?, updated=? WHERE name=?", (sid, "thinking" if keep else "asleep", t, bot["name"]))
        B.event(c, "bot", body=f"bot {bot['name']}: new session {sid[:8]}" + (f" (after {bot['current_session'][:8]})" if bot["current_session"] else ""))
    print(sid, file=sys.stderr if quiet else sys.stdout)
    if out.get("result"):
        print(out["result"].strip(), file=sys.stderr if quiet else sys.stdout)
    return sid


def chat(c, bot, text):
    """One headless turn in the bot's current session (chito's chat pane): claims the bot for the run, starts a seeded
    session first if it has none, resumes with the bot's own flags in its home, and prints the reply. Refuses while a
    run or a roll holds the bot, or while a process (a terminal) holds the session: chito queues to those instead."""
    name = bot["name"]
    if busy_claim(bot):
        B.die(f"bot {name} is thinking (a headless run or a roll is in flight); try again in a minute")
    pids = live_pids(bot["current_session"])
    if pids:
        B.die(f"bot {name}: session {bot['current_session'][:8]} is open in another process (pid {pids[0]}); send it there")
    if not claim(c, bot):
        B.die(f"bot {name} is already thinking (one headless run per bot at a time)")
    try:
        if not bot["current_session"]:
            print(f"bot {name}: no session yet, starting one (a minute or two)...", file=sys.stderr, flush=True)
            start(c, bot, quiet=True, claimed=True, keep=True)   # the claim carries over to the turn
            touch_claim(c, bot)
        bot = bot_row(c, name)
        try:
            r, out, bot = run_resume(c, bot, text)
        except (OSError, subprocess.TimeoutExpired) as e:
            B.die(f"bot {name}: could not run {claude_bin()}: {e}")
        if r.returncode or out.get("is_error"):
            if account_error(r):
                B.die(f"bot {name}: {account_note(bot['current_session'], account_mode(c))}")
            B.die(f"bot {name}: {claude_bin()} exited {r.returncode}: {(r.stderr or r.stdout or '').strip()[-600:]}")
        print((out.get("result") or "").strip())
        return out
    finally:
        unclaim(c, bot)
        if inbox.wants_wake(inbox.pending(c, name)):   # rows that came in during this turn waited on the claim: hand them over now
            inbox.spawn_wake(name)


def open_cmd(bot):
    return [claude_bin(), "--resume", bot["current_session"], *session_flags(bot)]


# ---------------------------------------------------------------- rolling (design §3)
def projects_dir():
    return Path(os.environ.get("BL_CLAUDE_PROJECTS") or Path.home() / ".claude" / "projects")


def transcript(sid):
    """The session's transcript: ~/.claude/projects/<slug of its cwd>/<sid>.jsonl (found by name, whatever the slug)."""
    if not sid:
        return None
    hits = sorted(projects_dir().glob(f"*/{sid}.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
    return hits[0] if hits else None


def transcript_tokens(path):
    """The session's context size: the usage of its last assistant turn (input + cache + output tokens, which is what
    the next turn carries; after an auto-compaction it drops), else bytes/4 when no turn reports usage."""
    if not path:
        return None
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - 8_000_000))
            lines = f.read().splitlines()
    except OSError:
        return None
    for ln in reversed(lines):
        if b'"usage"' not in ln:
            continue
        try:
            u = (json.loads(ln).get("message") or {}).get("usage")
        except ValueError:
            continue
        if isinstance(u, dict):
            n = sum(int(u.get(k) or 0) for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"))
            if n:
                return n
    return size // 4


def live_pids(sid):
    """Processes holding the session: a terminal `claude --resume <sid>`, a chito background send, a `bot open`."""
    if not sid:
        return []
    try:
        out = subprocess.run(["ps", "-axo", "pid=,args="], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.TimeoutExpired):
        return []
    me = {os.getpid(), os.getppid()}
    return [int(ln.split(None, 1)[0]) for ln in out.splitlines()
            if sid in ln and ln.strip() and int(ln.split(None, 1)[0]) not in me]


def _age_days(ts):
    try:
        return (time.time() - calendar.timegm(time.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S"))) / 86400   # bl times are UTC
    except (TypeError, ValueError):
        return None


def roll_state(c, bot):
    """Where a bot's current session stands: tokens, age, idle, and whether it is due (over a threshold and idle)."""
    sid = bot["current_session"]
    row = current_row(c, bot)
    path = transcript(sid)
    tokens = transcript_tokens(path)
    age = _age_days(row["started"]) if row else None
    busy = []
    if busy_claim(bot) or bot["status"] == "terminal":
        busy.append(bot["status"])
    pids = live_pids(sid)
    if pids:
        busy.append("live process " + ",".join(map(str, pids[:3])))
    if path:
        quiet = (time.time() - path.stat().st_mtime) / 60
        if quiet < ROLL_IDLE_MINUTES:
            busy.append(f"transcript written {int(quiet)} min ago")
    over = []
    if tokens is not None and tokens >= bot["roll_tokens"]:
        over.append(f"{tokens} tokens >= {bot['roll_tokens']}")
    if age is not None and age >= bot["roll_days"]:
        over.append(f"{age:.1f} days >= {bot['roll_days']}")
    failed = json.loads(bot["meta"] or "{}").get("roll_failed")
    backoff = bool(failed and _age_days(failed) is not None and _age_days(failed) * 1440 < ROLL_RETRY_MINUTES)
    return {"name": bot["name"], "session": sid, "transcript": str(path) if path else None, "tokens": tokens,
            "age_days": round(age, 2) if age is not None else None, "over": over, "busy": busy, "backoff": backoff,
            "due": bool(sid and over and not busy and not backoff)}


def _set_meta(c, bot, **kv):
    m = json.loads(bot_row(c, bot["name"])["meta"] or "{}")
    m.update(kv)
    m = {k: v for k, v in m.items() if v is not None}
    c.execute("UPDATE bots SET meta=?, updated=? WHERE name=?", (json.dumps(m), B.now(), bot["name"]))


def roll(c, bot, why="forced", force=False):
    """Hand off and continue: a headless resume of the current session asks for `bot handoff`, then a fresh seeded
    session (whose seed carries that note) becomes current; the old one stays in the chain, ended, with its size."""
    name = bot["name"]
    sid = bot["current_session"]
    if not sid:
        B.die(f"bot {name} has no session to roll (bot start {name})")
    st = roll_state(c, bot)
    held = [b for b in st["busy"] if not b.startswith("transcript")] if force else st["busy"]
    if held:
        B.die(f"bot {name} is busy ({'; '.join(held)}): not rolling" + ("" if force else " (--force ignores a recently written transcript)"))
    if not claim(c, bot):
        B.die(f"bot {name} is already thinking (one headless run per bot at a time)")
    ok = False
    try:
        try:
            r, out, _ = run_resume(c, bot, HANDOFF_PROMPT, fresh=False)
        except (OSError, subprocess.TimeoutExpired) as e:
            B.die(f"bot {name}: handoff turn failed: {e}")
        # another account's session under bot_account_switch=fresh: no handoff turn (it can't run here); roll on anyway
        skip = account_error(r) and account_mode(c) == "fresh"
        if (r.returncode or out.get("is_error")) and not skip:
            if account_error(r):
                B.die(f"bot {name}: {account_note(sid, account_mode(c))}")
            B.die(f"bot {name}: handoff turn exited {r.returncode}: {(r.stderr or r.stdout or '').strip()[-600:]}")
        old = c.execute("SELECT * FROM bot_sessions WHERE bot=? AND session_id=? ORDER BY id DESC LIMIT 1", (name, sid)).fetchone()
        with B.tx(c):
            if old and not skip and not (old["handoff"] or "").strip():   # it didn't run `bot handoff`: keep what it said instead
                note = (out.get("result") or "").strip() or "(no handoff note was written)"
                c.execute("UPDATE bot_sessions SET handoff=? WHERE id=?", ("(from the handoff turn's reply) " + note, old["id"]))
            if old:
                c.execute("UPDATE bot_sessions SET tokens=? WHERE id=?", (transcript_tokens(transcript(sid)) or st["tokens"], old["id"]))
            B.event(c, "bot", body=f"bot {name}: rolling session {sid[:8]} ({why})")
        pids = live_pids(sid)
        if pids:   # someone opened the session during the handoff turn: keep it current, roll another time
            B.die(f"bot {name}: session {sid[:8]} was opened during the handoff (pid {pids[0]}); not rolling now")
        touch_claim(c, bot)   # the handoff turn may have used most of the claim's lifetime; the start gets a full one
        new = start(c, bot_row(c, name), quiet=True, claimed=True)
        with B.tx(c):
            _set_meta(c, bot, roll_failed=None, roll_error=None, last_roll=B.now(),
                      **({"account_error": None, "account_switched": {"at": B.now(), "mode": "fresh", "from": sid, "to": new}} if skip else {}))
        ok = True
        print(f"bot {name}: rolled {sid[:8]} → {new[:8]} ({why})")
        return new
    finally:
        if not ok:
            unclaim(c, bot)
            with B.tx(c):
                _set_meta(c, bot, roll_failed=B.now())


def roll_due(c, only_check=False):
    """Every bot that is over a threshold and idle; roll them one by one (the daemon runs `bot roll --due`)."""
    states = [roll_state(c, b) for b in c.execute("SELECT * FROM bots ORDER BY name").fetchall()]
    if only_check:
        return states
    for s in states:
        if s["due"]:
            try:
                roll(c, bot_row(c, s["name"]), why="; ".join(s["over"]))
            except SystemExit:   # die() already said why; go on with the next bot
                pass
    return states


ROLL_JOB = {"proc": None, "t0": 0.0, "last": 0.0}


def daemon_tick(c, me, every_minutes):
    """bl daemon: every few minutes, a detached `bl bot roll --due` (one at a time) if any bot exists."""
    brief.daemon_tick(c)   # the morning brief: an inbox row for the CoS when it is due; the inbox wake below runs it
    inbox.daemon_tick(c)
    j = ROLL_JOB
    if j["proc"] is not None:
        if j["proc"].poll() is None:
            return
        j["proc"] = None
    if time.monotonic() - j["last"] < every_minutes * 60:
        return
    j["last"] = time.monotonic()
    try:
        if not c.execute("SELECT 1 FROM bots WHERE current_session IS NOT NULL LIMIT 1").fetchone():
            return
        B.LOGS.mkdir(parents=True, exist_ok=True)
        with open(B.LOGS / "bot-roll.log", "a") as f:
            j["proc"] = subprocess.Popen([sys.executable, str(B.SELF), "bot", "roll", "--due"], cwd=str(B.HOME),
                                         stdout=f, stderr=subprocess.STDOUT, start_new_session=True)
    except Exception as e:   # never take the daemon down over a roll
        print(f"[{B.now()}] bot roll check failed: {e}", flush=True)


# ---------------------------------------------------------------- CLI: bl bot ... (and the `bot` entry)
def _ls(c):
    rows = c.execute("""SELECT b.*, (SELECT count(*) FROM bot_sessions s WHERE s.bot=b.name) sessions,
                        (SELECT max(started) FROM bot_sessions s WHERE s.bot=b.name AND s.session_id=b.current_session) since
                        FROM bots b ORDER BY (b.role!='cos'), b.team, b.name""").fetchall()
    return [dict(r) for r in rows]


def cmd_bot(a):
    c = B.connect()
    act, name = a.action, (a.name or "").lower()
    if act in ("add", "seed", "start", "open", "show", "set", "chat") and not name:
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
        if busy_claim(b):   # a headless run (a start, or a roll mid-handoff) owns the session right now
            B.die(f"bot {name} is thinking (a headless run or a roll is in flight); try again in a minute")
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
    elif act == "roll":
        if a.check or a.due:
            states = roll_due(c, only_check=a.check)
            if a.check:
                B.out(a, states, "\n".join(
                    f"{s['name']:12} {'DUE' if s['due'] else '-':4} {s['tokens'] if s['tokens'] is not None else '?':>8} tokens "
                    f"{s['age_days'] if s['age_days'] is not None else '?':>6} days  "
                    + "; ".join(s["over"] + [f"busy: {b}" for b in s["busy"]] + (["backing off after a failed roll"] if s["backoff"] else [])
                                + ([] if s["session"] else ["no session"])) for s in states) or "(no bots)")
            return
        if not name:
            B.die("usage: bot roll NAME [--force] | bot roll --due | bot roll --check")
        roll(c, bot_row(c, name), why="bot roll " + name, force=a.force)
    elif act == "chat":
        b = bot_row(c, name)
        text = sys.stdin.read() if a.message in (None, "-") else a.message
        if not (text or "").strip():
            B.die("usage: bot chat NAME -m \"...\" (or - and the message on stdin)")
        chat(c, b, text.strip())
    elif act in ("ask", "reply", "inbox", "wake"):
        inbox.cmd(c, a)
    elif act in ("post", "outbox"):
        posts.cmd(c, a)
    elif act == "brief":
        brief.cmd(c, a)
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
    p.add_argument("action", choices=["add", "ls", "show", "set", "seed", "start", "open", "chat", "handoff", "roll",
                                         "ask", "reply", "inbox", "wake", "post", "outbox", "brief"])
    p.add_argument("name", nargs="?", help="bot name (handoff: optional inside a bot session; reply: the inbox id)")
    p.add_argument("fields", nargs="*", help="set: field=value; ask/reply: the message")
    p.add_argument("--role", choices=ROLES); p.add_argument("--team"); p.add_argument("--model", help="add: default sonnet")
    p.add_argument("-m", "--message", help="handoff: the note; chat: the message (- or none: stdin)")
    p.add_argument("--due", action="store_true", help="roll: every bot over roll_tokens/roll_days and idle; wake: every bot with unread inbox rows (the daemon runs both)")
    p.add_argument("--check", action="store_true", help="roll: show each bot's size, age and whether it is due; roll nothing")
    p.add_argument("--force", action="store_true", help="roll NAME: even if its transcript was written in the last few minutes")
    inbox.add_args(p)
    posts.add_args(p)
    brief.add_args(p)
    p.add_argument("--dry-run", dest="dry_run", action="store_true", help="open: print the command and cwd instead of running it")
    return p
