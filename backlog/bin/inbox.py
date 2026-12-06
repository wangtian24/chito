"""Bot inbox: messages to a bot, from the owner, another bot or an outside channel (CHITO-BOTS, design §4, §11).

- `bot ask NAME "…" [--from human|bot:<n>|channel:<id>] [--thread ID] [--ticket KEY] [--wait SECONDS]`: an inbox row
  for NAME, then a wake. Inside a bot session the sender is always that bot (--from is refused).
- `bot reply ID "…"`: the answer. It is stored on the row (reply, answered_at); for a bot sender it also becomes a row
  in the sender's inbox (hops+1, reply_to=ID, answered_by = that row) and wakes it.
- `bot inbox [NAME] [--unread] [--json]`: the rows to NAME (inside a bot session: your own; else every bot's).
- `bot wake NAME | --due`: hand the unread rows over (what ask starts in the background; the daemon runs --due).

Event wakes (CHITO-BOTS-15): finished work (wrap-ups) and team events (a milestone showcased, a ticket failed twice, a
human ticket unblocked) land as quiet FYI rows in the owning head's inbox. A quiet row never wakes a bot by itself; a bot
whose unread rows are all quiet gets one batched digest turn at most every `bot_wake_minutes` (60) while `bot_wakes`
is on (events_due; `bot wake --due` and the daemon run it). Rows that come in meanwhile wait for the next one, or ride
along with any earlier wake.

Delivery (wake): a process holding the bot's current session (a terminal, a chito background run) gets the rows as
`messages` rows, which bl's hook hands over on its next tool call or when its turn ends. Otherwise one headless
resume of the current session (a seeded start first if it has none) with every unread row in the prompt, under the
bot's one-run claim (bots.claim): while another run, a chat turn or a roll holds it, the rows wait; the wake that
holds the claim re-checks before letting go, and the daemon's `bot wake --due` picks up rows left behind.

Loop guard: hops counts bot-to-bot messages in a thread. A row from the owner or a channel has hops 0. A bot's ask
continues the hottest thread it is in (the rows its run was woken for, BL_INBOX; in a hook-fed session, the rows it was
handed in the last 15 minutes; and --thread, which can't lower it) with hops+1 (none: 1); a reply to a bot is the row's
hops+1. At most 2 bot-to-bot hops, and an ask must leave room for its answer: A asks B (1), B answers (2); B can't ask
C on A's behalf (C's answer would be a third hop), and A can't ask again in that thread until the owner writes in it
(their row resets it to 0). This guards noise, not money.
"""
import json
import os
import subprocess
import sys
import time

G = {}
BOTS = None   # the bots module, set by bind()


class _B:
    def __getattr__(self, k):
        return G[k]


B = _B()

SCHEMA = """
CREATE TABLE IF NOT EXISTS inbox(id INTEGER PRIMARY KEY, to_bot TEXT NOT NULL, from_actor TEXT NOT NULL,  -- human | bot:<name> | worker:<KEY> | channel:<id> | event
  thread INTEGER, hops INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL, ticket TEXT,
  created TEXT NOT NULL, read_at TEXT, answered_by INTEGER);
CREATE INDEX IF NOT EXISTS inbox_to ON inbox(to_bot, read_at);
CREATE INDEX IF NOT EXISTS inbox_thread ON inbox(thread);
"""
# Beyond the design's columns: reply_to (this row answers that one), reply + answered_at (the answer, whoever sent it;
# answered_by is the answer's row in a bot sender's inbox), via (resume | terminal) and msg (the messages row a
# terminal delivery was queued as). quiet=1: an FYI row (a worker's wrap-up, a team event) that never wakes the bot on
# its own; it rides along with the bot's next wake, or the batched event wake (events_due).
COLUMNS = {"reply_to": "INTEGER", "reply": "TEXT", "answered_at": "TEXT", "via": "TEXT", "msg": "INTEGER", "quiet": "INTEGER"}
MAX_HOPS = 2
TERMINAL_STALE_MINUTES = 10   # a row queued into a terminal that never took it: hand it over headless instead
TERMINAL_CONTEXT_MINUTES = 15  # a hook-fed session's asks continue the threads it was handed this recently
FAIL_BACKOFF_MINUTES = 10      # after a failed inbox turn, the daemon's wake --due leaves the bot alone this long
WAKE_JOB = {"proc": None, "last": 0.0}


def bind(g, bots_module):
    global G, BOTS
    G, BOTS = g, bots_module


def migrate(c):
    c.executescript(SCHEMA)
    B.migrate(c, "inbox", COLUMNS)


def row(c, iid):
    r = c.execute("SELECT * FROM inbox WHERE id=?", (iid,)).fetchone()
    if not r:
        B.die(f"no inbox message {iid} (bot inbox)")
    return r


def me_bot(c):
    """The bot this process runs as, or None: BL_BOT, else a Claude session that is one of a bot's sessions."""
    if os.environ.get("BL_BOT"):
        return BOTS.bot_row(c, os.environ["BL_BOT"])
    sid = os.environ.get("CLAUDE_CODE_SESSION_ID")
    if sid:
        r = c.execute("SELECT bot FROM bot_sessions WHERE session_id=? ORDER BY id DESC LIMIT 1", (sid,)).fetchone()
        if r:
            return BOTS.bot_row(c, r["bot"])
    return None


def sender(c, given):
    """Who is asking. A bot session is always itself; otherwise --from (default human)."""
    me = me_bot(c)
    if me:
        if given and given != f"bot:{me['name']}":
            B.die(f"you are bot {me['name']}: a bot can't send as {given}")
        return f"bot:{me['name']}"
    f = given or "human"
    if f == "human" or f.startswith("channel:") and len(f) > 8 or f.startswith("worker:") and len(f) > 7 or f == "event":
        return f
    if f.startswith("bot:"):
        BOTS.bot_row(c, f[4:])
        return f
    B.die("--from is human, bot:<name>, channel:<id>, worker:<KEY> or event")


def unread(c, name):
    return c.execute("SELECT * FROM inbox WHERE to_bot=? AND read_at IS NULL ORDER BY id", (name,)).fetchall()


def pending(c, name):
    """Unread rows not yet handed to anyone, plus terminal deliveries that the terminal never took (it closed)."""
    rows = []
    for r in unread(c, name):
        if r["msg"] is None:
            rows.append(r)
            continue
        m = c.execute("SELECT delivered FROM messages WHERE id=?", (r["msg"],)).fetchone()
        age = BOTS._age_days(r["created"])
        if (not m or m["delivered"] is None) and age is not None and age * 1440 > TERMINAL_STALE_MINUTES \
                and not BOTS.live_pids(BOTS.bot_row(c, name)["current_session"]):
            with B.tx(c):   # take it back only if the hook didn't deliver it meanwhile
                took = c.execute("UPDATE messages SET delivered=?, via='inbox-requeued' WHERE id=? AND delivered IS NULL",
                                 (B.now(), r["msg"])).rowcount or not m
                if took:
                    c.execute("UPDATE inbox SET msg=NULL, via=NULL WHERE id=? AND read_at IS NULL", (r["id"],))
            if took:
                rows.append(c.execute("SELECT * FROM inbox WHERE id=?", (r["id"],)).fetchone())
    return [r for r in rows if r["read_at"] is None and r["msg"] is None]


def wants_wake(rows):
    """Quiet (FYI) rows never wake a bot on their own: only with at least one other row."""
    return any(not r["quiet"] for r in rows)


def quoted(body):
    """The body as a quote, so text in it can't pose as a frame header."""
    return "\n".join("> " + ln for ln in body.splitlines()) or ">"


# ---------------------------------------------------------------- frames
def frame(r):
    """How a row reads in the bot's prompt or terminal."""
    who = r["from_actor"]
    if r["quiet"]:
        return (f"[bot inbox #{r['id']} from {who}" + (f", ticket {r['ticket']}" if r["ticket"] else "") + ", FYI]\n"
                f"{quoted(r['body'])}\n(No reply needed. Triage it: a failure gets a retry, a follow-up or a human ticket; "
                "a decision it settles goes in the team memo; otherwise just note it.)")
    if r["reply_to"]:
        return (f"[bot inbox #{r['id']}, thread {r['thread']}, hop {r['hops']}] {who} answers your #{r['reply_to']}:\n{quoted(r['body'])}\n"
                "(No reply needed: act on it if it settles something.)")
    head = f"[bot inbox #{r['id']} from {who}, thread {r['thread']}, hop {r['hops']}" + (f", ticket {r['ticket']}" if r["ticket"] else "") + "]"
    how = f"Answer with: bot reply {r['id']} \"<your answer>\" (the sender reads only that, conclusion first)."
    if who.startswith("bot:"):
        how += " Read before you ask: bl team status / bl show answer most questions without another bot."
    return f"{head}\n{quoted(r['body'])}\n{how}"


def prompt(rows):
    n = len(rows)
    if rows and all(r["quiet"] for r in rows):   # an event wake: the batched digest
        return (f"Team digest: {n} event{'s' if n > 1 else ''} since your last wake (they are marked read now). "
                "Act on what needs it: retry or follow up on failures, file or triage tickets, prepare a human ticket "
                "(new: `bl add ... --assignee human`; existing: `bl set KEY assignee=human body=\"...\"`; the body leads with "
                "what to do first, at most 3 sentences) when the owner must act, put decisions in the "
                "team memo. No replies. If nothing needs doing, say so in one line and stop.\n\n"
                + "\n\n".join(frame(r) for r in rows))
    return ("You have " + (f"{n} new inbox messages" if n > 1 else "a new inbox message") + ".\n\n"
            + "\n\n".join(frame(r) for r in rows))


# ---------------------------------------------------------------- ask / reply
def thread_of(c, thread):
    """The row a continuation hangs on: the newest row of thread ID (ID may be any row in it); an owner's row in
    between resets the hop count."""
    t = row(c, thread)
    th = t["thread"] or t["id"]
    return c.execute("SELECT * FROM inbox WHERE thread=? ORDER BY id DESC LIMIT 1", (th,)).fetchone() or t


def _insert(c, to, frm, body, thread=None, hops=0, ticket=None, reply_to=None, quiet=False):
    """Inside the caller's transaction."""
    iid = c.execute("INSERT INTO inbox(to_bot,from_actor,thread,hops,body,ticket,created,reply_to,quiet) VALUES(?,?,?,?,?,?,?,?,?)",
                    (to, frm, thread, hops, body, ticket, B.now(), reply_to, 1 if quiet else None)).lastrowid
    if thread is None:
        c.execute("UPDATE inbox SET thread=id WHERE id=?", (iid,))
    B.event(c, "bot", body=f"inbox #{iid} to {to} from {frm}" + (f" (answers #{reply_to})" if reply_to else "") + f": {B._clip(body, 200)}")
    return iid


def insert(c, *a, **kw):
    with B.tx(c):
        return _insert(c, *a, **kw)


def context_rows(c, me, thread=None):
    """The rows a bot's ask continues: the ones its run was woken for (BL_INBOX), --thread, and, in a session the hook
    feeds (a terminal or a chito run, no BL_INBOX), what it was handed in the last TERMINAL_CONTEXT_MINUTES."""
    ids = []
    for x in (os.environ.get("BL_INBOX") or "").split(","):
        if x.strip().isdigit():
            ids.append(int(x))
    if not ids:
        ids += [r["id"] for r in c.execute("SELECT id FROM inbox WHERE to_bot=? AND via='terminal' AND read_at>=?",
                                           (me, B.later(-TERMINAL_CONTEXT_MINUTES))).fetchall()]
    # a woken-for row counts at its own hops (one owner question may fan out to several bots); --thread at its thread's
    # newest row (the owner writing in it resets it; a bot can't post owner rows)
    out = [(r, False) for r in (c.execute("SELECT * FROM inbox WHERE id=?", (i,)).fetchone() for i in ids) if r]
    if thread:
        out.append((thread_of(c, thread), True))
    return out


def ask(c, to, body, frm=None, thread=None, ticket=None):
    bot = BOTS.bot_row(c, to)
    frm = sender(c, frm)
    if frm == f"bot:{bot['name']}":
        B.die("a bot can't ask itself")
    parent = None
    hops = 0
    if frm.startswith("bot:"):
        # the hottest thread the bot is in decides: a bot can't lower its hops by naming another thread
        ctx = context_rows(c, frm[4:], thread)
        if ctx:
            parent = max(ctx, key=lambda x: (x[0]["hops"], x[1], x[0]["id"]))[0]
        hops = (parent["hops"] if parent else 0) + 1
        if hops > MAX_HOPS - 1:   # leave room for the answer: ask + answer = MAX_HOPS
            B.die(f"loop guard: thread {parent['thread']} is at {parent['hops']} bot-to-bot hops (an ask and its answer); "
                  "answer from what you have, or file a ticket / ask the owner, instead of asking another bot")
    elif thread:
        parent = thread_of(c, thread)
    return insert(c, bot["name"], frm, body, thread=(parent["thread"] if parent else None), hops=hops,
                  ticket=ticket or (parent["ticket"] if parent else None))


def reply(c, iid, body):
    me = me_bot(c)
    with B.tx(c):   # check, forward and mark in one transaction: two replies can't both go out
        r = row(c, iid)
        if me and me["name"] != r["to_bot"]:
            B.die(f"#{iid} was sent to {r['to_bot']}, not to you ({me['name']})")
        frm = r["from_actor"]
        if r["answered_at"]:
            if frm.startswith("bot:"):
                B.die(f"#{iid} is already answered (bot inbox {r['to_bot']})")
            # the owner or a channel: a later answer (after asking another bot) follows the first one
            c.execute("UPDATE inbox SET reply=reply || ?, answered_at=? WHERE id=?", ("\n\n" + body, B.now(), iid))
            return None
        new = None
        if frm.startswith("bot:"):
            if r["hops"] + 1 > MAX_HOPS:
                B.die(f"loop guard: thread {r['thread']} already went {r['hops']} bot-to-bot hops; your answer isn't sent "
                      "on. If the owner must know, file a ticket for them.")
            target = BOTS.bot_row(c, frm[4:], required=False)
            if target:
                new = _insert(c, target["name"], f"bot:{r['to_bot']}", body, thread=r["thread"], hops=r["hops"] + 1,
                              ticket=r["ticket"], reply_to=iid)
        c.execute("UPDATE inbox SET reply=?, answered_at=?, answered_by=?, read_at=coalesce(read_at, ?) WHERE id=?",
                  (body, B.now(), new, B.now(), iid))
    return new


# ---------------------------------------------------------------- wake
def spawn_wake(name):
    """`bl bot wake NAME`, detached, so ask returns at once (its log: logs/bot-wake.log)."""
    B.LOGS.mkdir(parents=True, exist_ok=True)
    env = {k: v for k, v in os.environ.items() if k not in ("BL_BOT", "BL_INBOX", "CLAUDE_CODE_SESSION_ID", "CLAUDECODE", "BL_TICKET")}
    with open(B.LOGS / "bot-wake.log", "a") as f:
        return subprocess.Popen([sys.executable, str(B.SELF), "bot", "wake", name], cwd=str(B.HOME), env=env,
                                stdout=f, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)


def to_terminal(c, bot, rows):
    """Queue the rows into the live session: bl's hook delivers them (msg_frame passes an inbox frame through as is)."""
    n = 0
    with B.tx(c):
        for r in rows:
            if not c.execute("SELECT 1 FROM inbox WHERE id=? AND msg IS NULL AND read_at IS NULL", (r["id"],)).fetchone():
                continue   # another wake queued or delivered it first
            n += 1
            mid = c.execute("INSERT INTO messages(session_id,dir,body,actor,created) VALUES(?,?,?,?,?)",
                            (bot["current_session"].lower(), "in", frame(r), f"inbox:{r['id']}", B.now())).lastrowid
            c.execute("UPDATE inbox SET via='terminal', msg=? WHERE id=?", (mid, r["id"]))
    return n


def delivered(c, m):
    """bl's deliver_msgs: a terminal took an inbox message: the row is read."""
    a = m["actor"] or ""
    if a.startswith("inbox:") and a[6:].isdigit():
        c.execute("UPDATE inbox SET read_at=coalesce(read_at, ?) WHERE id=?", (B.now(), int(a[6:])))


def backing_off(bot):
    f = json.loads(bot["meta"] or "{}").get("inbox_failed")
    age = BOTS._age_days(f) if f else None
    return age is not None and age * 1440 < FAIL_BACKOFF_MINUTES


def wake(c, name, terminal_only=False, respect_backoff=False, events=False):
    """Hand bot NAME its unread rows. Returns how: 'terminal', 'resume', 'queued' (someone else holds it), 'failed',
    'backing off' or 'none'. terminal_only: only queue into an open session (bot ask's inline path, never a run).
    events: an event wake (events_due): FYI rows alone are enough, for one turn; it stamps meta.event_wake_at."""
    how = "none"
    while True:
        bot = BOTS.bot_row(c, name)
        rows = pending(c, name)
        if not (wants_wake(rows) or events and rows):
            return how
        if BOTS.live_pids(bot["current_session"]) and not BOTS.busy_claim(bot):
            to_terminal(c, bot, rows)
            if any(r["quiet"] for r in rows):   # FYI rows handed over: the digest window starts again
                with B.tx(c):
                    BOTS._set_meta(c, bot, event_wake_at=B.now())
            return "terminal"
        if terminal_only:
            return "none"
        if respect_backoff and backing_off(bot):
            return "backing off"
        if not BOTS.claim(c, bot):
            return "queued" if how == "none" else how
        try:
            while True:
                rows = pending(c, name)
                if not (wants_wake(rows) or events and rows):
                    break
                try:
                    ok = run(c, BOTS.bot_row(c, name), rows)
                except SystemExit:   # die() in a seeded start: said why on stderr
                    ok = False
                if not ok:
                    with B.tx(c):   # the rows go back to unread; the daemon retries after the back-off
                        c.executemany("UPDATE inbox SET read_at=NULL, via=NULL WHERE id=? AND answered_at IS NULL",
                                      [(r["id"],) for r in rows])
                        # a failed digest waits a whole window, not the 10-minute back-off (claude may be down for long)
                        BOTS._set_meta(c, bot, inbox_failed=B.now(),
                                       **({"event_wake_at": B.now()} if any(r["quiet"] for r in rows) else {}))
                    return "failed"
                how = "resume"
                with B.tx(c):
                    BOTS._set_meta(c, bot, inbox_failed=None,
                                   **({"event_wake_at": B.now()} if any(r["quiet"] for r in rows) else {}))
                events = False   # one digest per wake: FYI rows that came in during it wait for the next one
        finally:
            BOTS.unclaim(c, bot)
        # an ask that came in while we held the claim saw it taken and left its row: look again before going


def run(c, bot, rows):
    """One headless turn of the bot's current session with these rows (the caller holds the claim)."""
    name = bot["name"]
    if not bot["current_session"]:
        BOTS.start(c, bot, quiet=True, claimed=True, keep=True)
        BOTS.touch_claim(c, bot)
        bot = BOTS.bot_row(c, name)
    ids = [r["id"] for r in rows]
    t0 = B.now()
    with B.tx(c):
        c.executemany("UPDATE inbox SET read_at=?, via='resume' WHERE id=?", [(B.now(), i) for i in ids])
    home = BOTS.write_home(c, bot)
    cmd = [BOTS.claude_bin(), "--resume", bot["current_session"], *BOTS.session_flags(bot), "--output-format", "json", "-p", prompt(rows)]
    env = {**BOTS.bot_env(bot), "BL_INBOX": ",".join(map(str, ids))}
    try:
        r = subprocess.run(cmd, cwd=str(home), env=env, capture_output=True, text=True, timeout=BOTS.START_TIMEOUT)
    except (OSError, subprocess.TimeoutExpired) as e:
        print(f"bot {name}: inbox turn failed: {e}", file=sys.stderr)
        return False
    BOTS.touch_claim(c, bot)
    out = {}
    try:
        out = json.loads(r.stdout.strip().splitlines()[-1]) if r.stdout.strip() else {}
    except (ValueError, IndexError):
        pass
    if r.returncode or out.get("is_error"):
        print(f"bot {name}: inbox turn exited {r.returncode}: {(r.stderr or r.stdout or '').strip()[-600:]}", file=sys.stderr)
        return False
    text = (out.get("result") or "").strip()
    # One question, answered in words but not with `bot reply`: its reply is the turn's answer (a channel waits on it).
    # Not when the bot asked another bot this turn: it is waiting for that answer and replies when it comes back.
    asks = [i for i in ids if not row(c, i)["reply_to"] and not row(c, i)["quiet"]]
    delegated = c.execute("SELECT 1 FROM inbox WHERE from_actor=? AND created>=? LIMIT 1", (f"bot:{name}", t0)).fetchone()
    if len(asks) == 1 and text and not delegated and not row(c, asks[0])["answered_at"]:
        try:
            reply(c, asks[0], text)
        except SystemExit:   # the loop guard: keep the answer on the row, send it nowhere
            with B.tx(c):
                c.execute("UPDATE inbox SET reply=?, answered_at=? WHERE id=?", (text, B.now(), asks[0]))
        nxt = row(c, asks[0])["answered_by"]
        if nxt:
            spawn_wake(row(c, nxt)["to_bot"])
    return True


def wake_minutes(c):
    try:
        return max(1.0, float(B.setting(c, "bot_wake_minutes")))
    except (TypeError, ValueError):
        return 60.0


def wakes_on(c):
    v = B.setting(c, "bot_wakes")
    return (v.strip().lower() if isinstance(v, str) else v) not in (False, 0, "off", "false", "0", "no", "", None)


def events_due(c):
    """Bots owed an event wake: event wakes on, unread FYI rows nobody took, and no event wake in the last
    bot_wake_minutes (meta.event_wake_at: any wake that hands FYI rows over, or a failed one, restarts it). A bot with a non-quiet unread row is woken anyway (wake_due) and takes its
    FYI rows along."""
    if not wakes_on(c):
        return []
    mins = wake_minutes(c)
    out = []
    for r in c.execute("SELECT DISTINCT b.* FROM inbox i JOIN bots b ON b.name=i.to_bot "
                       "WHERE i.read_at IS NULL AND i.quiet=1 AND i.msg IS NULL ORDER BY b.name").fetchall():
        if backing_off(r) or BOTS.busy_claim(r):   # the daemon would only start a wake that waits
            continue
        last = json.loads(r["meta"] or "{}").get("event_wake_at")
        age = BOTS._age_days(last) if last else None
        if age is None or age * 1440 >= mins:
            out.append(r["name"])
    return out


def wake_due(c):
    """Every bot with rows nobody took, then every bot owed an event wake: one by one (the daemon's `bot wake --due`)."""
    done = {}
    asked = [n for (n,) in c.execute("SELECT DISTINCT i.to_bot FROM inbox i JOIN bots b ON b.name=i.to_bot "
                                       "WHERE i.read_at IS NULL AND i.quiet IS NULL ORDER BY i.to_bot").fetchall()]
    for name, events in [(n, False) for n in asked] + [(n, True) for n in events_due(c) if n not in asked]:
        if BOTS.bot_row(c, name, required=False):
            try:
                done[name] = wake(c, name, respect_backoff=True, events=events) + (" (events)" if events else "")
            except SystemExit:
                done[name] = "failed"
    return done


def daemon_tick(c, every_minutes=1):
    """bl daemon (through bots.daemon_tick): a detached `bl bot wake --due` when rows wait, one at a time."""
    j = WAKE_JOB
    if j["proc"] is not None:
        if j["proc"].poll() is None:
            return
        j["proc"] = None
    if time.monotonic() - j["last"] < every_minutes * 60:
        return
    j["last"] = time.monotonic()
    try:
        if not c.execute("SELECT 1 FROM inbox i JOIN bots b ON b.name=i.to_bot WHERE i.read_at IS NULL AND i.quiet IS NULL LIMIT 1").fetchone() \
                and not events_due(c):
            return
        B.LOGS.mkdir(parents=True, exist_ok=True)
        with open(B.LOGS / "bot-wake.log", "a") as f:
            j["proc"] = subprocess.Popen([sys.executable, str(B.SELF), "bot", "wake", "--due"], cwd=str(B.HOME),
                                         stdout=f, stderr=subprocess.STDOUT, start_new_session=True)
    except Exception as e:   # never take the daemon down over a wake
        print(f"[{B.now()}] bot wake check failed: {e}", flush=True)


# ---------------------------------------------------------------- wrap-ups: finished work goes to the owning head
WRAP_BODY_CHARS = 1200


def head_of(c, project):
    """The head bot of the team that owns PROJECT, or None (unowned project, or a team without a head)."""
    return c.execute("SELECT b.name FROM projects p JOIN bots b ON b.role='head' AND b.team=p.team WHERE p.key=?",
                     (project,)).fetchone()


def _wrap(c, project, frm, body, ticket=None):
    """Inside the caller's transaction. A quiet row in the owning head's inbox (no wake). Never breaks the caller:
    the ticket or report transition it reports on matters more than the note."""
    try:
        h = head_of(c, project)
        if h:
            return _insert(c, h["name"], frm, body, ticket=ticket, quiet=True)
    except Exception as e:   # noqa: BLE001
        print(f"(wrap-up to the team head skipped: {e})", file=sys.stderr)
    return None


def ticket_finished(c, key, state):
    """bl done / fail / resolve / move: ticket KEY reached done or failed. Called inside their transaction."""
    if state not in ("done", "failed"):
        return None
    t = c.execute("SELECT key, project, title, attempts, max_attempts, assignee, result FROM tickets WHERE key=?", (key,)).fetchone()
    if not t:
        return None
    head = f"{t['key']} {state}" + (f" (attempt {t['attempts']})" if state == "failed" and t["attempts"] else "") \
        + (" · human ticket" if t["assignee"] == "human" else "") + f": {t['title']}"
    res = (t["result"] or "").strip()
    body = head + (f"\nResult: {B._clip(res, WRAP_BODY_CHARS)}" if res else "") + f"\n(bl show {t['key']})"
    rid = _wrap(c, t["project"], f"worker:{t['key']}", body, ticket=t["key"])
    if state == "done":
        try:
            human_unblocked(c, t["key"])
        except Exception as e:   # noqa: BLE001 (never break the transition)
            print(f"(unblocked-human event skipped: {e})", file=sys.stderr)
    return rid


def human_unblocked(c, key):
    """KEY just got done: every human ticket it was the last open blocker of now waits on the owner."""
    for t in c.execute("SELECT t.key, t.project, t.title FROM deps d JOIN tickets t ON t.key=d.ticket "
                       "WHERE d.blocker=? AND t.assignee='human' AND t.state='todo' AND NOT EXISTS ("
                       "SELECT 1 FROM deps d2 JOIN tickets b ON b.key=d2.blocker WHERE d2.ticket=t.key "
                       "AND b.state NOT IN ('done','canceled'))", (key,)).fetchall():
        if c.execute("SELECT 1 FROM inbox WHERE from_actor='event' AND ticket=? AND body LIKE 'Human ticket %' AND read_at IS NULL",
                     (t["key"],)).fetchone():
            continue   # already said and not read yet (a blocker done, reopened, done again)
        _wrap(c, t["project"], "event", f"Human ticket {t['key']} is unblocked and waits on the owner: {t['title']}\n"
              f"(Make sure it says what to do first in at most 3 sentences; bl show {t['key']})", ticket=t["key"])


def ticket_retrying(c, key, attempts):
    """release_ticket: an attempt failed and the ticket went back to todo. From the second failure on: an FYI."""
    if attempts < 2:
        return None
    t = c.execute("SELECT key, project, title FROM tickets WHERE key=?", (key,)).fetchone()
    if not t:
        return None
    return _wrap(c, t["project"], "event", f"{t['key']} failed {attempts} times and goes back to todo: {t['title']}\n"
                 f"(bl show {t['key']}: let it retry, split it, or make it a human ticket)", ticket=t["key"])


def milestone_showcased(c, m):
    """refresh_milestones: milestone M reached showcased (it now waits on the owner's accept)."""
    return _wrap(c, m["project"], "event", f"Milestone {m['key']} is showcased and waits on the owner's accept: {m['title']}\n"
                 f"(bl milestone show {m['key']}; nudge the owner only if something blocks on it)")


def report_stored(c, project, tldr):
    """bl project report: a project's wrap-up report was stored. Called inside its transaction."""
    body = f"Project {project} wrap-up report: {B._clip((tldr or '').strip(), WRAP_BODY_CHARS)}\n(bl area {project}; the full report is on its chito project page)"
    return _wrap(c, project, f"worker:{project}", body)


# ---------------------------------------------------------------- CLI
def _text(a):
    t = " ".join(a.fields or [])
    if t in ("", "-") and (a.message in (None, "-")):
        t = sys.stdin.read() if not sys.stdin.isatty() else ""
    elif a.message not in (None, "-"):
        t = a.message
    return t.strip()


def _line(r):
    state = "answered" if r["answered_at"] else ("read" if r["read_at"] else ("queued in terminal" if r["via"] == "terminal" else "unread"))
    s = (f"#{r['id']:<4} {r['created'][:16]} {r['to_bot']:10} ← {r['from_actor']:16} thread {r['thread']} hop {r['hops']} "
         f"[{state}]" + (" FYI" if r["quiet"] else "") + (f" answers #{r['reply_to']}" if r["reply_to"] else "") + f"\n      {B._clip(r['body'], 300)}")
    if r["reply"]:
        s += f"\n      ↳ {B._clip(r['reply'], 300)}"
    return s


def cmd(c, a):
    act = a.action
    if act == "ask":
        name = (a.name or "").lower()
        body = _text(a)
        if not name or not body:
            B.die('usage: bot ask NAME "message" [--from human|bot:<n>|channel:<id>] [--thread ID] [--wait SECONDS]')
        if a.wait is not None and me_bot(c):
            B.die("a bot doesn't --wait: the answer comes to your inbox and wakes you")
        if a.thread is not None and not str(a.thread).isdigit():
            B.die("bot ask --thread: an inbox id")
        iid = ask(c, name, body, frm=a.sender, thread=int(a.thread) if a.thread is not None else None, ticket=a.ticket)
        bot = BOTS.bot_row(c, name)
        if a.no_wake:
            how = "queued (no wake)"
        elif BOTS.live_pids(bot["current_session"]) and not BOTS.busy_claim(bot) \
                and wake(c, name, terminal_only=True) == "terminal":   # quick: only queues into the open session
            how = "delivered to its open session"
        else:
            spawn_wake(name)
            how = ("queued: it is thinking and gets this when that run ends" if BOTS.busy_claim(bot)
                   else "waking it (headless)")
        if a.wait is None:
            B.out(a, {"id": iid, "to": name, "how": how}, f"inbox #{iid} to {name}: {how}")
            return
        deadline = time.monotonic() + max(0, a.wait)
        while True:
            r = row(c, iid)
            if r["answered_at"]:
                B.out(a, {"id": iid, "to": name, "reply": r["reply"]}, r["reply"])
                return
            if time.monotonic() >= deadline:
                B.out(a, {"id": iid, "to": name, "reply": None, "timeout": True}, f"inbox #{iid}: no answer yet ({name}); bot inbox {name}")
                sys.exit(2)
            time.sleep(0.5)
    elif act == "reply":
        try:
            iid = int(a.name)
        except (TypeError, ValueError):
            B.die('usage: bot reply ID "answer"')
        body = _text(a)
        if not body:
            B.die("bot reply: the answer is empty")
        new = reply(c, iid, body)
        if new:
            to = row(c, new)["to_bot"]
            spawn_wake(to)
            B.out(a, {"id": iid, "answered_by": new, "to": to}, f"answered #{iid}; sent to {to} as #{new}")
        else:
            B.out(a, {"id": iid, "answered_by": None}, f"answered #{iid}")
    elif act == "inbox":
        name = (a.name or "").lower() or None
        me = me_bot(c)
        if not name and me:
            name = me["name"]
        if name:
            BOTS.bot_row(c, name)
        q, args = "SELECT * FROM inbox", []
        w = []
        if name:
            w.append("to_bot=?"); args.append(name)
        if a.unread:
            w.append("read_at IS NULL")
        if w:
            q += " WHERE " + " AND ".join(w)
        rows = [dict(r) for r in c.execute(q + " ORDER BY id DESC LIMIT 100", args).fetchall()][::-1]
        B.out(a, rows, "\n".join(_line(r) for r in rows) or "(inbox empty)")
    elif act == "wake":
        if a.due:
            done = wake_due(c)
            B.out(a, done, "\n".join(f"{k}: {v}" for k, v in done.items()) or "(nothing waiting)")
            return
        if not a.name:
            B.die("usage: bot wake NAME | bot wake --due")
        how = wake(c, a.name.lower())
        print(f"bot {a.name}: {how}")


def add_args(p):
    p.add_argument("--from", dest="sender", help="ask: human (default) | bot:<name> | channel:<id> (a bot session is always itself)")
    p.add_argument("--thread", help="ask: continue the thread of this inbox id (hops count on); post: the Slack ts of a bot post's thread")
    p.add_argument("--ticket", help="ask: the ticket this is about")
    p.add_argument("--wait", type=float, help="ask: block up to SECONDS for the answer and print it (exit 2 on timeout)")
    p.add_argument("--no-wake", dest="no_wake", action="store_true", help="ask: only queue it (bot wake NAME later)")
    p.add_argument("--unread", action="store_true", help="inbox: unread rows only")
