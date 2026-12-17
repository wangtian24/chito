"""The morning brief (CHITO-BOTS-16, design §5, §7): one brief for the owner each morning, from the Chief of Staff.

When: after the 8 AM PT MC-PULSE run finishes, or at 8:30 when there is no run for that slot, or at 10:00 when the
run is still going (brief_* settings below). The daemon (bots.daemon_tick → daemon_tick here) checks once a minute;
the first check that finds it due puts one inbox row (from 'event', not quiet) in the CoS's inbox with the brief
instructions and the pulse's TL;DR, and the inbox's own wake (`bot wake --due`) runs the turn: into an open terminal,
else a headless resume. At most one wake per day (meta.brief_day on the CoS); a missed morning (laptop asleep) still
briefs later the same day, up to brief_until.

The CoS reads every team's `bl team status`, asks a head only when it needs an answer (`bot ask NAME … --wait`, the
inbox's hop rules apply), and writes the brief with `bot brief - <<'EOF'`: stored in `briefs` (one per PT day; chito
shows the latest at the top of Overview and on the Org page) and posted once to the teams Slack channel through the
bot_posts outbox (posts.py; chito sends it as tsuki). The brief has its own size limit (BRIEF_LINES / BRIEF_CHARS) and
doesn't count against bot_posts_per_day.

- `bot brief - | "…"`        (CoS session only) store today's brief and post it; again the same day: updates chito's copy only
- `bot brief show [--json]`  the latest brief
- `bot brief --check`        is it due now, and why (BL_BRIEF_NOW=ISO pretends another time, for tests)
- `bot brief --due`          wake the CoS if due (what the daemon does)
- `bot brief --now`          wake the CoS for a brief now, due or not (by hand; once a day unless --force)
"""
import json
import os
import sys
import time
from datetime import datetime, timedelta, timezone

G = {}
BOTS = None


class _B:
    def __getattr__(self, k):
        return G[k]


B = _B()

SCHEMA = """
CREATE TABLE IF NOT EXISTS briefs(id INTEGER PRIMARY KEY, day TEXT NOT NULL, bot TEXT NOT NULL, body TEXT NOT NULL,
  pulse TEXT,                    -- the pulse run ticket it was written after, if any
  post INTEGER,                  -- its bot_posts row (the Slack post)
  created TEXT NOT NULL, updated TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS briefs_day ON briefs(day);
"""
DEFAULTS = {
    "bot_brief": True,                    # the daemon wakes the CoS for the morning brief
    "brief_tz": "America/Los_Angeles",
    "brief_at": "08:00",                  # the pulse slot the brief follows
    "brief_pulse": "MC-PULSE",            # the schedule whose run it waits for
    "brief_wait_minutes": 30,             # no run for the slot: brief this long after brief_at
    "brief_max_wait_minutes": 120,        # a run still going this long after brief_at: brief without it
    "brief_until": "20:00",               # a missed morning still briefs later the same day, until this time
    "brief_pulse_max_age_hours": 48,      # an older pulse report is left out of the brief (a paused pulse's old numbers)
}
BRIEF_LINES = 32                          # lines with words on them (blank lines between sections are free)
BRIEF_CHARS = 3000                        # as written: links are added when it is shown (public/linkify.js)
PULSE_CHARS = 2500
TICK = {"last": 0.0}


def bind(g, bots_mod):
    global G, BOTS
    G = g
    BOTS = bots_mod


def migrate(c):
    c.executescript(SCHEMA)


def setting(c, k):
    v = B.setting(c, k)
    return DEFAULTS[k] if v is None else v


def on(c):
    v = setting(c, "bot_brief")
    return (v.strip().lower() if isinstance(v, str) else v) not in (False, 0, "off", "false", "0", "no", "")


def _now():
    t = os.environ.get("BL_BRIEF_NOW")
    if t:
        return datetime.strptime(t[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
    return datetime.now(timezone.utc)


def _hm(s, dflt):
    try:
        h, m = (int(x) for x in str(s).split(":"))
        return h, m
    except ValueError:
        return dflt


def _minutes(c, k):
    try:
        return float(setting(c, k))
    except (TypeError, ValueError):
        return float(DEFAULTS[k])


def cos(c):
    return c.execute("SELECT * FROM bots WHERE role='cos' ORDER BY name LIMIT 1").fetchone()


def pulse_run(c, since_utc):
    """The newest run of the pulse schedule fired at or after since_utc (the brief slot, minus a few minutes)."""
    return c.execute("SELECT * FROM tickets WHERE project=? AND json_extract(meta,'$.schedule') IS NOT NULL "
                     "AND json_extract(meta,'$.run_at')>=? ORDER BY id DESC LIMIT 1",
                     (str(setting(c, "brief_pulse")).upper(), B.iso(since_utc))).fetchone()


def latest_pulse(c):
    """The newest finished pulse run with a report."""
    return c.execute("SELECT * FROM tickets WHERE project=? AND state='done' AND json_extract(meta,'$.output.md') IS NOT NULL "
                     "ORDER BY id DESC LIMIT 1", (str(setting(c, "brief_pulse")).upper(),)).fetchone()


def state(c, at=None):
    """Where today's brief stands: {due, why, day, local, pulse}."""
    at = at or _now()
    z = B._tz(str(setting(c, "brief_tz")))
    local = at.astimezone(z)
    day = local.strftime("%Y-%m-%d")
    h, m = _hm(setting(c, "brief_at"), (8, 0))
    start = local.replace(hour=h, minute=m, second=0, microsecond=0)
    uh, um = _hm(setting(c, "brief_until"), (20, 0))
    until = local.replace(hour=uh, minute=um, second=0, microsecond=0)
    s = {"due": False, "day": day, "local": local.strftime("%H:%M"), "pulse": None}
    b = cos(c)
    if not on(c):
        return {**s, "why": "off (bot_brief = false)"}
    if not b:
        return {**s, "why": "no Chief of Staff (bot add cos --role cos)"}
    if json.loads(b["meta"] or "{}").get("brief_day") == day or c.execute("SELECT 1 FROM briefs WHERE day=?", (day,)).fetchone():
        return {**s, "why": f"already briefed for {day}"}
    if local < start:
        return {**s, "why": f"waits for {start.strftime('%H:%M')} ({setting(c, 'brief_tz')})"}
    if local >= until:
        return {**s, "why": f"too late for today's brief (after {until.strftime('%H:%M')})"}
    run = pulse_run(c, start - timedelta(minutes=5))
    waited = (local - start).total_seconds() / 60
    if run:
        s["pulse"] = run["key"]
        if run["state"] not in B.OPEN_RUN:
            return {**s, "due": True, "why": f"pulse {run['key']} is {run['state']}"}
        if waited >= _minutes(c, "brief_max_wait_minutes"):
            return {**s, "due": True, "why": f"pulse {run['key']} still {run['state']} after {int(waited)} min"}
        return {**s, "why": f"waits for pulse {run['key']} ({run['state']})"}
    if waited >= _minutes(c, "brief_wait_minutes"):
        return {**s, "due": True, "why": f"no {setting(c, 'brief_pulse')} run since {start.strftime('%H:%M')}"}
    return {**s, "why": f"waits for the {start.strftime('%H:%M')} {setting(c, 'brief_pulse')} run (or {int(_minutes(c, 'brief_wait_minutes'))} min)"}


def _age_hours(p):
    """How old a pulse run is, in hours, at the brief's time (its run_at, else when it last changed)."""
    t = json.loads(p["meta"] or "{}").get("run_at") or p["updated"] or ""
    try:
        return (_now() - datetime.strptime(t[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)).total_seconds() / 3600
    except ValueError:
        return 0.0


def _clip_lines(text, n):
    text = (text or "").strip()
    return text if len(text) <= n else text[:n].rsplit("\n", 1)[0] + "\n…"


def prompt(c, s):
    """The inbox row the CoS wakes to: what to read, when to ask, the shape of the brief, and the pulse's top."""
    teams = c.execute("SELECT t.key, t.name, (SELECT name FROM bots WHERE role='head' AND team=t.key) head "
                      "FROM teams t ORDER BY t.key").fetchall()
    tl = ", ".join(f"{t['key']} ({t['name']}" + (f", head {t['head']})" if t["head"] else ", no head)") for t in teams) or "(no teams)"
    p = c.execute("SELECT * FROM tickets WHERE key=?", (s["pulse"],)).fetchone() if s.get("pulse") else None
    today = p
    if not p or p["state"] != "done":
        p = latest_pulse(c) or p
    md = json.loads(p["meta"] or "{}").get("output", {}).get("md") if p else None
    stale = ""
    if p and (not today or p["key"] != today["key"]):
        stale = ((f"Today's pulse {today['key']} is {today['state']}" if today else "There is no pulse run today")
                 + f"; this is the last report, from {(json.loads(p['meta'] or '{}').get('run_at') or p['updated'] or '')[:10]}: "
                 "say its numbers are not today's. ")
    if p and stale and _age_hours(p) > _minutes(c, "brief_pulse_max_age_hours"):
        pulse = "No current pulse report; use the numbers in team status and don't mention the pulse."
    elif p and md:
        pulse = stale + f"Pulse {p['key']} ({p['title']}, {p['state']}); full report: `bl show {p['key']}`. Its top:\n{_clip_lines(md, PULSE_CHARS)}"
    elif p:
        pulse = f"Pulse {p['key']} ({p['title']}) is {p['state']} with no report yet; say the numbers are from the last known status."
    else:
        pulse = "No pulse run found; use the numbers in team status."
    return (f"Morning brief for {s['day']} (it is {s['local']} {setting(c, 'brief_tz')}; {s['why']}). Write the owner's one brief "
            "for today: they read it first thing, on chito's Overview and in Slack.\n"
            f"1. Read every team's live status: `bl team status KEY` for {tl}. Read; don't wake anyone for what status shows.\n"
            "2. Ask a head only if the brief needs an answer you can't read (a decision they owe, a blocker with no ticket): "
            "`bot ask NAME \"…\" --wait 300`, one short question, at most one per head. Usually none.\n"
            "3. Write it and send it with `bot brief - <<'EOF'` … `EOF` (Slack-style Markdown, at most "
            f"{BRIEF_LINES} non-blank lines and {BRIEF_CHARS} characters), in exactly these sections, a blank line between them:\n"
            "*TL;DR*\n- (3 bullets at most: what moved, what is at risk, what you need from the owner)\n\n"
            "*Growth* · <its number and trend>\n- Moved: <what moved, in a few words>\n"
            "- Waiting on you: <KEY what>, <KEY what> (or: nothing)\n\n"
            "(the same 3-line block for every team)\n\n"
            "*Decisions waiting on you*\n1. KEY: <the decision> → <the one thing to do: reply A/B, approve, set X>\n"
            "2. … (one per line, most urgent first; or: none)\n"
            "Links are added for you: write every ticket key in full (MC-GROWTH-27, never '-27' or 'MC-GROWTH-52/-27'), the "
            "pulse by its run's key, and PRs and arti pages as their full https URL (shown by name; arti as https://arti.voltcouch.com/s/<slug>?v=full); no <url|text> or [text](url). "
            "`bot brief` stores it (chito shows it at the top of Overview and on the Org page) and posts it to the teams "
            "Slack channel; don't `bot post` it too. Plain words, no preamble. Then reply 'done'.\n\n"
            + pulse)


def wake(c, anytime=False, again=False, spawn=True):
    """Put the brief request in the CoS's inbox and wake it: when due, or (anytime: by hand) whatever the clock says, but
    still once a day unless again. Returns (inbox id, state); (None, state) when it isn't due."""
    s = state(c)
    b = cos(c)
    if not b:
        return None, s
    with B.tx(c):   # the check and the mark in one transaction: the daemon and a --now can't both wake it
        b = BOTS.bot_row(c, b["name"], required=False)
        s = state(c)
        if not b or not (s["due"] or anytime and (again or not s["why"].startswith("already briefed"))):
            return None, s
        iid = BOTS.inbox._insert(c, b["name"], "event", prompt(c, s), ticket=s.get("pulse"))
        BOTS._set_meta(c, b, brief_day=s["day"], brief_wake_at=B.now(), brief_pulse=s.get("pulse"))
        B.event(c, "bot", body=f"morning brief: woke {b['name']} for {s['day']} ({s['why']}), inbox #{iid}")
    if spawn:
        BOTS.inbox.spawn_wake(b["name"])
    return iid, s


def daemon_tick(c, every_seconds=60):
    """bl daemon (through bots.daemon_tick): once a minute, the brief request when it is due. The inbox's own wake
    (`bot wake --due`, next in the same tick) runs the turn."""
    if time.monotonic() - TICK["last"] < every_seconds:
        return
    TICK["last"] = time.monotonic()
    try:
        if state(c)["due"]:
            iid, s = wake(c, spawn=False)
            if iid:
                print(f"[{B.now()}] morning brief: CoS inbox #{iid} ({s['why']})", flush=True)
    except (Exception, SystemExit) as e:   # never take the daemon down over the brief (die() raises SystemExit)
        print(f"[{B.now()}] morning brief check failed: {e}", flush=True)


def latest(c):
    r = c.execute("SELECT b.*, p.ts post_ts, p.channel post_channel, p.error post_error, p.posted_at FROM briefs b "
                  "LEFT JOIN bot_posts p ON p.id=b.post ORDER BY b.day DESC, b.id DESC LIMIT 1").fetchone()
    return dict(r) if r else None


def write(c, bot, text):
    """Store today's brief (one per PT day) and, the first time that day, queue its Slack post."""
    if bot["role"] != "cos":
        B.die("bot brief: only the Chief of Staff writes the morning brief (a head reports through the CoS)")
    if not text:
        B.die("usage: bot brief - <<'EOF' … EOF   (from the Chief of Staff's session)")
    lines = [x for x in text.splitlines() if x.strip()]
    if len(lines) > BRIEF_LINES or len(text) > BRIEF_CHARS:
        B.die(f"bot brief: keep it to {BRIEF_LINES} non-blank lines and {BRIEF_CHARS} characters (this is {len(lines)} lines, "
              f"{len(text)} characters): TL;DR 3 lines, 3 lines per team, the decisions. Detail goes in tickets.")
    s = state(c)
    meta = json.loads(bot["meta"] or "{}")
    with B.tx(c):
        # the day it was woken for, while that day has no brief (a turn that ran past midnight); else today
        woke = meta.get("brief_day")
        day = woke if woke and woke < s["day"] and not c.execute("SELECT 1 FROM briefs WHERE day=?", (woke,)).fetchone() else s["day"]
        old = c.execute("SELECT * FROM briefs WHERE day=?", (day,)).fetchone()
        if old:
            c.execute("UPDATE briefs SET body=?, updated=? WHERE id=?", (text, B.now(), old["id"]))
            B.event(c, "bot", body=f"morning brief {day} updated by {bot['name']}")
            return old["id"], None
        # a late brief (yesterday's) is kept for chito but not posted: Slack gets only today's
        pid = BOTS.posts._insert(c, bot, text, lbl="Chief of Staff, morning brief") if day == s["day"] else None
        bid = c.execute("INSERT INTO briefs(day,bot,body,pulse,post,created,updated) VALUES(?,?,?,?,?,?,?)",
                        (day, bot["name"], text, s.get("pulse") or meta.get("brief_pulse"), pid, B.now(), B.now())).lastrowid
        BOTS._set_meta(c, bot, brief_day=max(day, woke or day))
        B.event(c, "bot", body=f"morning brief {day} by {bot['name']} (brief #{bid}, " + (f"post #{pid})" if pid else "late: not posted)"))
    return bid, (pid if pid else (None if day == s["day"] else False))


def _show(r):
    if not r:
        return "(no brief yet)"
    st = (f"posted ts {r['post_ts']}" if r.get("post_ts") else f"post failed: {r['post_error']}" if r.get("post_error")
          else "post queued" if r.get("post") else "not posted")
    return f"# Morning brief {r['day']} by {r['bot']} ({st})\n\n{r['body']}"


def cmd(c, a):
    if a.check:
        s = state(c)
        B.out(a, s, f"{'DUE' if s['due'] else 'not due'}: {s['why']} ({s['day']} {s['local']})")
        return
    if a.due or a.now:
        if BOTS.inbox.me_bot(c):
            B.die("bot brief --due/--now is the daemon's or the owner's, not a bot's")
        if not cos(c):
            B.die("no Chief of Staff (bot add cos --role cos)")
        iid, s = wake(c, anytime=a.now, again=a.force, spawn=not a.no_wake)
        if a.now and not iid:
            B.die(f"bot brief --now: {s['why']} (--force to brief again)")
        B.out(a, {"inbox": iid, **s}, f"woke the CoS: inbox #{iid} ({s['why']})" if iid else f"not due: {s['why']}")
        return
    words = [x for x in [a.name] + list(a.fields or []) if x]
    if words == ["show"] or not words and sys.stdin.isatty():
        r = latest(c)
        B.out(a, r, _show(r))
        return
    text = " ".join(words)
    if text in ("", "-"):
        text = sys.stdin.read() if not sys.stdin.isatty() else ""
    bot = BOTS.resolve_self(c, None)
    bid, pid = write(c, bot, text.strip())
    if pid is None:
        B.out(a, {"id": bid, "post": None}, f"brief #{bid} updated in chito (Slack already has today's brief; not posted again)")
        return
    if pid is False:
        B.out(a, {"id": bid, "post": None}, f"brief #{bid} stored in chito for the day it was asked for; too late for Slack, not posted")
        return
    BOTS.posts.poke()
    p = BOTS.posts.row(c, pid)
    B.out(a, {"id": bid, "post": pid, "ts": p["ts"]},
          f"brief #{bid} stored (chito Overview and Org page); Slack post #{pid} " + (f"posted, ts {p['ts']}" if p["ts"] else "queued"))


def add_args(p):
    p.add_argument("--now", action="store_true", help="brief: wake the CoS for the morning brief now (by hand)")
