"""Long runs (CHITO-47): workers may run for hours (worker_timeout_minutes), so a run past long_run_minutes is made visible.

Nothing here stops or changes a worker. The daemon's tick puts one quiet FYI row in the owning team head's inbox the first
time a run is over the threshold (ticket, run time, last activity), so the bot can look whether it is working or hung.
It rides along with the bot's next digest; nothing goes to Slack or to the owner.

A run starts at the ticket's newest claim or spawn event: a resumed or retried ticket is a new run, a daemon reload
(which re-adopts its workers) is not. The `long_run` event that records the note carries that start event's id, so
it survives restarts and each run gets one note. The board marks the same runs (public/backlog.js runTag).

Imported by `bl`, which calls bind(globals()) so this module can use bl's helpers. Stdlib only.
"""
import json
import time
from pathlib import Path

G = {}  # bl's globals, set by bind()


class _B:
    def __getattr__(self, k):
        return G[k]


B = _B()

DEFAULTS = {"long_run_minutes": 120}   # a run past this is marked on the board and noted once to the team's head; 0 = off
TICK_SECONDS = 60
TICK = {"last": None}


def bind(g):
    global G
    G = g


def threshold(c, project=None):
    try:
        return max(0.0, float(B.setting(c, "long_run_minutes", project) or 0))
    except (TypeError, ValueError):
        return float(DEFAULTS["long_run_minutes"])


def run_of(c, key):
    """The start event of the ticket's current run (id, kind, data, at), or None when it was never claimed."""
    return c.execute("SELECT id, kind, data, at FROM events WHERE ticket=? AND kind IN ('claim','spawn') ORDER BY id DESC LIMIT 1",
                     (key,)).fetchone()


def minutes_since(at):
    return max(0.0, (time.time() - B.parse_iso(at).timestamp()) / 60)


def span(minutes):
    m = int(minutes)
    return f"{m // 60}h {m % 60}m" if m >= 60 else f"{m}m"


def info(c, t):
    """{"run_minutes", "long"} of an in-progress ticket, for bl daemon status; None without a claim."""
    r = run_of(c, t["key"]) if t["claimed_by"] else None
    if not r:
        return None
    mins, limit = minutes_since(r["at"]), threshold(c, t["project"])
    return {"run_minutes": int(mins), "long": bool(limit) and mins >= limit}


def _transcript_time(c, sid):
    """When the session (or one of its subagents) last wrote to its transcript, as a unix time, or None."""
    homes = {B.accounts.home_claude().resolve()}
    homes |= {Path(d).resolve() for d in (B.accounts.dir_of(a) for a in B.accounts.configured(c)) if d}
    times = []
    for h in homes:
        for f in [*h.glob(f"projects/*/{sid}.jsonl"), *h.glob(f"projects/*/{sid}/subagents/**/*.jsonl")]:
            try:
                times.append(f.stat().st_mtime)
            except OSError:
                pass
    return max(times, default=None)


def last_activity(c, t, run):
    """One line on when the worker last did something: its transcript (another harness: its log), and its last note."""
    d = json.loads(run["data"] or "{}")
    ev = c.execute("SELECT session_id FROM events WHERE ticket=? AND actor=? AND session_id IS NOT NULL AND id>=? ORDER BY id DESC LIMIT 1",
                   (t["key"], t["claimed_by"], run["id"])).fetchone()
    sid = (ev["session_id"] if ev else None) or d.get("session") or d.get("resumed")
    at = None
    if d.get("harness") not in (None, "claude"):
        try:
            at = Path(d["log"]).stat().st_mtime
        except (KeyError, OSError):
            pass
    elif sid:
        at = _transcript_time(c, sid)
    out = f"its session last wrote {span(max(0, time.time() - at) / 60)} ago" if at else "unknown (no transcript found)"
    note = c.execute("SELECT body, at FROM events WHERE ticket=? AND kind='comment' AND actor=? AND id>? ORDER BY id DESC LIMIT 1",
                     (t["key"], t["claimed_by"], run["id"])).fetchone()
    return out + (f"; last note {span(minutes_since(note['at']))} ago: {B._clip(note['body'], 200)}" if note else "; no progress notes in this run")


def due(c):
    """[(ticket, run, minutes)]: runs over their project's threshold that have no note yet."""
    out = []
    for t in c.execute("SELECT * FROM tickets WHERE state='in_progress' AND claimed_by IS NOT NULL ORDER BY id").fetchall():
        limit, run = threshold(c, t["project"]), run_of(c, t["key"])
        if limit and run and minutes_since(run["at"]) >= limit and not noted(c, t["key"], run["id"]):
            out.append((t, run, minutes_since(run["at"])))
    return out


def noted(c, key, run_id):
    return c.execute("SELECT 1 FROM events WHERE ticket=? AND kind='long_run' AND json_extract(data,'$.run')=?", (key, run_id)).fetchone()


def check(c, actor=None):
    """Write the due notes. Returns the ticket keys noted. A project without a team head gets none."""
    keys = []
    for t, run, mins in due(c):
        head = B.bots.inbox.head_of(c, t["project"])
        if not head:
            continue
        limit = (f" It is stopped at {span(B.clusters.timeout_minutes(c, t))}." if t["claimed_by"].startswith(("daemon:", "orch:")) else "")
        body = (f"Long run: {t['key']} has been running for {span(mins)}: {t['title']}\n"
                f"Last activity: {last_activity(c, t, run)}\n"
                f"(Running long is fine.{limit} Only check that it is working, not hung: bl show {t['key']}. "
                "Don't stop it for being long. This is the only note about this run.)")
        with B.tx(c):
            cur = B.ticket(c, t["key"])
            now_run = run_of(c, t["key"])
            if cur["state"] != "in_progress" or now_run["id"] != run["id"] or noted(c, t["key"], run["id"]):
                continue   # it finished, restarted or was noted while we looked
            B.bots.inbox._insert(c, head["name"], "event", body, ticket=t["key"], quiet=True)
            B.event(c, "long_run", t["key"], body=f"running for {span(mins)}; noted to {head['name']}", actor=actor,
                    data={"run": run["id"], "minutes": int(mins), "bot": head["name"]})
        keys.append(t["key"])
    return keys


def daemon_tick(c, me):
    """Once a minute, also while the daemon is paused (its workers keep running). Never takes the daemon down."""
    if TICK["last"] is not None and time.monotonic() - TICK["last"] < TICK_SECONDS:
        return
    TICK["last"] = time.monotonic()
    try:
        for k in check(c, me):
            print(f"[{B.now()}] long run: {k} noted to its team head", flush=True)
    except Exception as e:   # noqa: BLE001
        print(f"[{B.now()}] long-run check failed: {e}", flush=True)
