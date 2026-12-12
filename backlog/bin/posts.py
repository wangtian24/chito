"""Bot posts (CHITO-BOTS-17): `bot post "…" [--thread TS]` from inside a bot session puts a short update in the teams
Slack channel (#mapcouch-teams), as "*Growth head:* …". `--to CHANNEL` puts it in another channel instead (a team's own,
e.g. the Growth daily in #mapcouch-growth): up to TO_MAX_LINES lines, no threads. bots.py imports this module and dispatches `post` and `outbox`.

The post is a row in bot_posts (an outbox); chito sends it (lib/teams-channel.js: right away when `bot post` pokes
POST /api/bots/posts/flush, else on its next channel check) and records the Slack ts on the row with
`bot outbox ID --ts TS` (or --error). Replies in a post's thread go to that bot's inbox (bot ask --from
channel:slack:<thread ts>) and its answer is posted back in the thread, by chito.

Guards against noise: at most `bot_posts_per_day` (4) posts per bot in any 24 hours, at most MAX_LINES lines and
MAX_CHARS characters (link to chito/arti for detail), and --thread only on a thread a bot post started.
"""
import json
import os
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

G = {}
BOTS = None


class _B:
    def __getattr__(self, k):
        return G[k]


B = _B()

SCHEMA = """
CREATE TABLE IF NOT EXISTS bot_posts(id INTEGER PRIMARY KEY, bot TEXT NOT NULL, label TEXT NOT NULL, text TEXT NOT NULL,
  thread_ts TEXT,                -- --thread: a reply in the thread of an earlier bot post
  created TEXT NOT NULL, posted_at TEXT, ts TEXT, channel TEXT, error TEXT);
CREATE INDEX IF NOT EXISTS bot_posts_bot ON bot_posts(bot, created);
CREATE INDEX IF NOT EXISTS bot_posts_ts ON bot_posts(ts);
"""
MAX_LINES = 8
MAX_CHARS = 1200
# --to CHANNEL: a post in another channel (a team's own channel, e.g. the Growth daily in #mapcouch-growth). Longer, and
# no thread follow-up there (replies only come back from the teams channel).
TO_MAX_LINES = 20
TO_MAX_CHARS = 3000
FLUSH_WAIT = 12   # seconds `bot post` waits for chito to send it before saying it is queued


def bind(g, bots_mod):
    global G, BOTS
    G = g
    BOTS = bots_mod


def migrate(c):
    c.executescript(SCHEMA)
    if "target" not in [r[1] for r in c.execute("PRAGMA table_info(bot_posts)")]:
        c.execute("ALTER TABLE bot_posts ADD COLUMN target TEXT")   # --to: the channel asked for (NULL = teams channel)


def label(c, bot):
    if bot["role"] == "cos":
        return "Chief of Staff"
    t = BOTS._team(c, bot)
    return f"{(t['name'] if t else None) or bot['team'] or bot['name']} head"


def per_day(c):
    try:
        return max(0, int(B.setting(c, "bot_posts_per_day")))
    except (TypeError, ValueError):
        return 4


def _since(hours=24):
    return (datetime.now(timezone.utc) - timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%SZ")


def used(c, name):
    """Posts this bot made (or has queued) in the last 24 hours; failed sends and the morning brief (brief.py) don't count."""
    return c.execute("SELECT count(*) FROM bot_posts WHERE bot=? AND created>=? AND error IS NULL "
                     "AND id NOT IN (SELECT post FROM briefs WHERE post IS NOT NULL)",
                     (name, _since())).fetchone()[0]


def check(c, name, text, thread, target=None):
    if not text:
        B.die('usage: bot post "short update" [--thread TS] [--to CHANNEL]  (from inside a bot session)')
    if target and thread is not None:
        B.die("bot post: --to and --thread don't go together (threads are followed in the teams channel only)")
    lines = [ln for ln in text.splitlines()]
    ml, mc = (TO_MAX_LINES, TO_MAX_CHARS) if target else (MAX_LINES, MAX_CHARS)
    if len(lines) > ml or len(text) > mc:
        B.die(f"bot post: keep it short (at most {ml} lines and {mc} characters; this is {len(lines)} lines, "
              f"{len(text)} characters). Put the detail in a ticket, memo or arti page and link it.")
    if thread is not None and not c.execute("SELECT 1 FROM bot_posts WHERE ts=? AND thread_ts IS NULL", (thread,)).fetchone():
        B.die(f"bot post --thread {thread}: not the thread of a bot post (only a top-level bot post's ts); "
              "an answer to someone in a thread goes with `bot reply ID`")
    cap, n = per_day(c), used(c, name)
    if n >= cap:
        B.die(f"bot post: {name} already posted {n} time(s) in the last 24 hours (bot_posts_per_day = {cap}). "
              "Save it for the next brief, or put it in the team memo.")


def _insert(c, bot, text, thread=None, lbl=None, target=None):
    """Queue a post inside the caller's transaction, unchecked (the morning brief, brief.py, has its own limits)."""
    pid = c.execute("INSERT INTO bot_posts(bot,label,text,thread_ts,created,target) VALUES(?,?,?,?,?,?)",
                    (bot["name"], lbl or label(c, bot), text, thread, B.now(), target)).lastrowid
    B.event(c, "bot", body=f"bot {bot['name']}: post #{pid} queued for Slack" + (f" (thread {thread})" if thread else "")
            + (f" (to #{target})" if target else ""))
    return pid


def norm_target(t):
    t = (t or "").strip().lstrip("#")
    return t or None


def queue(c, bot, text, thread=None, target=None):
    with B.tx(c):   # the check inside the write lock: posts run in parallel can't pass the limit together
        check(c, bot["name"], text, thread, target)
        return _insert(c, bot, text, thread, target=target)


def poke():
    """Ask chito to send queued posts now. Best effort: when chito is down, its next channel check sends them."""
    url = (os.environ.get("CHITO_URL") or "http://localhost:8791").rstrip("/") + "/api/bots/posts/flush"
    try:
        req = urllib.request.Request(url, data=b"{}", method="POST", headers={"x-chito": "1", "content-type": "application/json"})
        with urllib.request.urlopen(req, timeout=FLUSH_WAIT) as r:
            return r.status == 200
    except Exception:
        return False


def row(c, pid):
    return c.execute("SELECT * FROM bot_posts WHERE id=?", (pid,)).fetchone()


def _line(r):
    st = f"posted ts {r['ts']}" if r["ts"] else (f"failed: {r['error']}" if r["error"] else "queued")
    return (f"#{r['id']:<4} {r['created'][:16]} {r['bot']:10} [{st}]" + (f" in thread {r['thread_ts']}" if r["thread_ts"] else "")
            + f"\n      {B._clip(r['text'], 300)}")


def _text(a):
    t = " ".join([x for x in [a.name] + list(a.fields or []) if x])
    if t in ("", "-"):
        t = sys.stdin.read() if not sys.stdin.isatty() else ""
    return t.strip()


def cmd(c, a):
    if a.action == "post":
        bot = BOTS.resolve_self(c, None)   # BL_BOT, the bot's session, or its home dir; never a name argument
        thread = str(a.thread) if a.thread is not None else None
        target = norm_target(getattr(a, "to", None))
        pid = queue(c, bot, _text(a), thread, target)
        poked = poke()
        r = row(c, pid)
        if poked:
            t0 = time.monotonic()
            while not (r["ts"] or r["error"]) and time.monotonic() - t0 < 3:
                time.sleep(0.3)
                r = row(c, pid)
        left = per_day(c) - used(c, bot["name"])
        if r["ts"]:
            msg = (f"posted to Slack as {r['label']} (post #{pid}, ts {r['ts']}" + (f", #{target}" if target else "") + f"); {left} post(s) left today."
                   + ("" if target else " Replies in its thread come to your inbox."))
        elif r["error"]:
            msg = f"post #{pid} failed: {r['error']}"
        else:
            msg = f"post #{pid} queued; chito sends it on its next channel check. {left} post(s) left today."
        B.out(a, {"id": pid, "ts": r["ts"], "error": r["error"], "left": left}, msg)
        if r["error"]:
            sys.exit(1)
    elif a.action == "outbox":
        if a.name and (a.ts or a.error):   # chito records a send: bot outbox ID --ts TS [--channel C] | --error E
            try:
                pid = int(a.name)
            except ValueError:
                B.die("usage: bot outbox ID --ts TS | --error TEXT")
            if not row(c, pid):
                B.die(f"no bot post #{pid}")
            with B.tx(c):
                if a.ts:
                    c.execute("UPDATE bot_posts SET ts=?, channel=?, posted_at=?, error=NULL WHERE id=?", (a.ts, a.channel, B.now(), pid))
                else:
                    c.execute("UPDATE bot_posts SET error=? WHERE id=? AND ts IS NULL", (a.error[:500], pid))
            B.out(a, dict(row(c, pid)), "ok")
            return
        q, args = "SELECT * FROM bot_posts", []
        if a.pending:
            q += " WHERE ts IS NULL AND error IS NULL"
        elif a.name:
            q += " WHERE bot=?"
            args.append(a.name.lower())
        rows = c.execute(q + " ORDER BY id " + ("ASC" if a.pending else "DESC LIMIT 50"), args).fetchall()
        B.out(a, [dict(r) for r in rows], "\n".join(_line(r) for r in rows) or "(no bot posts)")


def add_args(p):
    p.add_argument("--ts", help="outbox ID: the Slack ts it was posted as (chito)")
    p.add_argument("--channel", help="outbox ID --ts: the Slack channel id (chito)")
    p.add_argument("--error", help="outbox ID: why sending failed (chito)")
    p.add_argument("--to", help="post: another Slack channel (name or id), e.g. mapcouch-growth; default the teams channel")
    p.add_argument("--pending", action="store_true", help="outbox: queued posts chito has not sent yet")
