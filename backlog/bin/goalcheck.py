"""Goal checker (CHITO-18): after a worker says a ticket is done (and when a milestone is reached), one small Sonnet pass
compares the goal and its Done-when with what the worker reported and did. If the goal looks unfinished, the daemon
resumes the worker's own session once with a short push that names the unmet items.

- One row per check in goal_checks (kind ticket|milestone, target key, the finish it judged, p_unfinished, unmet items,
  reason, the threshold used, the action taken, and later the nudge's outcome). Every live check leaves a `comment`
  on the ticket (verdict + reason + action), so it shows on the board.
- Modes (setting goal_check, per project or global): off | shadow (check and log, never nudge) | on.
- Nudge rules: p_unfinished >= threshold; at most goal_nudge_max nudges per ticket (1 by default, 2 at most), so it never
  loops; evergreen / schedule / ops tickets only when it clearly failed (p >= 0.95); and a budget across all projects:
  nudges in the last goal_nudge_window_hours (48) <= goal_nudge_rate (0.2) x tickets finished in that window. Over the
  budget the check still runs and comments "skipped: budget". First come, first served.
- The threshold adapts per (project, kind): nudge outcomes (the resumed session ends with "RECHECK: fixed" = right,
  "RECHECK: nothing missing" = wrong) plus the prior goal_prior [right, wrong] give a precision estimate; low precision
  raises the threshold, high precision lowers it a little.
- The nudge: the ticket goes done -> in_progress (claimed by a daemon agent) and `claude --resume <the session that ran
  bl done> -p <push>` runs in its worktree. If that session ends without bl done / bl fail, the ticket goes back to done
  as it was (release_ticket calls restore()).
- `bl goal status|check KEY|milestone MKEY|baseline|ls`. Imported by bl, which calls bind(globals()). Stdlib only.
"""
import json
import os
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

G = {}  # bl's globals, set by bind()


class _B:
    def __getattr__(self, k):
        return G[k]


B = _B()

SCHEMA = """
CREATE TABLE IF NOT EXISTS goal_checks(
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL, project TEXT, finish TEXT, at TEXT NOT NULL,
  mode TEXT, model TEXT, p_unfinished REAL, verdict TEXT, unmet TEXT NOT NULL DEFAULT '[]', reason TEXT,
  threshold REAL, action TEXT, nudge_ticket TEXT, nudged_at TEXT, outcome TEXT, outcome_at TEXT, actor TEXT);
CREATE INDEX IF NOT EXISTS goal_checks_target ON goal_checks(kind, target);
CREATE INDEX IF NOT EXISTS goal_checks_at ON goal_checks(at);
"""

DEFAULTS = {
    "goal_check": "shadow",          # off | shadow (check + log, never nudge) | on (nudge above the threshold, within budget)
    "goal_check_model": "sonnet",
    "goal_check_since": "",          # set on the daemon's first pass: only tickets finished after it are checked automatically
    "goal_check_window_hours": 24,   # a finish older than this is not checked automatically (daemon down, backlog)
    "goal_nudge_threshold": 0.6,     # base p_unfinished needed to nudge; adapts per project and kind (baseline 2026-12-06: 0/60 at 0.75)
    "goal_nudge_max": 1,             # nudges per ticket (capped at 2)
    "goal_nudge_rate": 0.2,          # budget: nudges per finished ticket, across all projects ...
    "goal_nudge_window_hours": 48,   # ... over this rolling window
    "goal_prior": [2, 2],            # prior [right, wrong] nudge outcomes behind the adaptive threshold
}
NUDGED = ("nudged", "nudge-pending")
CLEAR_FAIL = 0.95
ACTOR = "goal-check"
PR_URL = re.compile(r"https://github\.com/([\w.-]+/[\w.-]+)/pull/(\d+)")
_backoff = {"until": 0.0}


def bind(g):
    global G
    G = g


def migrate(c):
    c.executescript(SCHEMA)


def _ago(hours):
    return (datetime.now(timezone.utc) - timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%SZ")


def _clip(x, n):
    x = (x or "").strip()
    return x if len(x) <= n else x[:n - 1] + "…"


def _tail(path, n):
    try:
        with open(path, "rb") as f:
            f.seek(0, 2); size = f.tell(); f.seek(max(0, size - n))
            return f.read().decode("utf-8", "replace")
    except OSError:
        return ""


def _pr(repo, num):
    try:
        r = subprocess.run(["gh", "pr", "view", num, "-R", repo, "--json", "title,state,mergedAt,additions,deletions,changedFiles"],
                           capture_output=True, text=True, timeout=10)
        return json.loads(r.stdout) if r.returncode == 0 and r.stdout.strip() else None
    except Exception:
        return None


def _prs(texts, gh, limit=4):
    L, seen = [], set()
    for repo, num in PR_URL.findall(" ".join(t or "" for t in texts)):
        if (repo, num) in seen or len(seen) >= limit:
            continue
        seen.add((repo, num))
        i = (_pr(repo, num) if gh else None) or {}
        L.append(f"- PR https://github.com/{repo}/pull/{num}: {i.get('state', 'state not checked')} {i.get('title', '')}"
                 + (f" (+{i['additions']}/-{i['deletions']}, {i['changedFiles']} files)" if "additions" in i else ""))
    return L


def worker_finish(c, key):
    """The last '→ done' state event (who said done, when, which session), or None."""
    return c.execute("SELECT * FROM events WHERE ticket=? AND kind='state' AND body LIKE '%→ done%' ORDER BY id DESC LIMIT 1",
                     (key,)).fetchone()


def ticket_inputs(c, t, gh=True):
    meta = json.loads(t["meta"] or "{}")
    L = [f"# Ticket {t['key']} (project {t['project']}): {t['title']}", "", "## Spec (the goal and its Done when)",
         _clip(t["body"], 7000) or "(no body)", "", "## What the worker reported",
         "Result (bl done -m): " + (_clip(t["result"], 3000) or "(none)")]
    kids = B.clusters.children(c, t["key"])
    if kids:   # a cluster root: done means every child's Done when is met too
        per = max(900, 24000 // len(kids))
        L += ["", f"## Its {len(kids)} child tickets (one session did them all; the goal is met only if each child's Done when is)"]
        for k in kids:
            L += [f"### {k['key']} [{k['state']}] {k['title']}", _clip(k["body"], per) or "(no body)",
                  "Child result: " + (_clip(k["result"], 1200) or "(none)")]
            if k["state"] == "canceled":
                ev = c.execute("SELECT body FROM events WHERE ticket=? AND kind='state' ORDER BY id DESC LIMIT 1", (k["key"],)).fetchone()
                L.append(f"Not required: {ev['body'] if ev else 'canceled'}")
    if (meta.get("tldr") or {}).get("text"):
        L.append("TL;DR: " + _clip(meta["tldr"]["text"], 500))
    notes = c.execute("SELECT at, actor, body FROM events WHERE ticket=? AND kind IN ('comment','note') AND actor<>? "
                      "ORDER BY id DESC LIMIT 12", (t["key"], ACTOR)).fetchall()
    if notes:
        L += ["", "## Progress notes (newest first)"] + [f"- {n['at'][:16]} {n['actor']}: {_clip(n['body'], 400)}" for n in notes]
    prs = _prs([t["result"]] + [k["result"] for k in kids] + [n["body"] for n in notes], gh, limit=8 if kids else 4)
    if prs:
        L += ["", "## PRs named"] + prs
    sp = c.execute("SELECT data FROM events WHERE ticket=? AND kind='spawn' ORDER BY id DESC LIMIT 1", (t["key"],)).fetchone()
    log = json.loads(sp["data"]).get("log") if sp else None
    if log:
        tail = _tail(log, 2500).strip()
        if tail:
            L += ["", "## The worker session's final message (end of its log)", tail]
    return "\n".join(L)


def milestone_inputs(c, m, gh=True):
    tks = c.execute("SELECT * FROM tickets WHERE milestone=? ORDER BY id", (m["key"],)).fetchall()
    L = [f"# Milestone {m['key']} (project {m['project']}): {m['title']}", "", "## Milestone goal", _clip(m["body"], 4000) or "(no body)",
         "", f"Status: {m['status']}, reached {m['reached'] or '-'}. Showcases: {len(json.loads(m['showcases'] or '[]'))}.",
         "", f"## Its tickets ({len(tks)})"]
    per = max(300, min(1200, 12000 // max(1, len(tks))))
    for t in tks:
        L.append(f"- {t['key']} [{t['state']}] {t['title']}")
        if t["result"]:
            L.append("  Result: " + _clip(t["result"], per).replace("\n", " "))
    prs = _prs([t["result"] for t in tks], gh, limit=8)
    if prs:
        L += ["", "## PRs named"] + prs
    return "\n".join(L)


PROMPT = """You are a goal checker for a backlog of coding tickets worked by AI agents. An agent has just said the {what} below is
done. Decide whether its goal is really met, from the spec and the evidence only. Most finished tickets are fine: flag only
on concrete signs, such as a Done-when item that the report never addresses, work described as partial / TODO / follow-up
left inside the ticket's own scope, tests skipped or failing, a PR that is not merged when merging was required, "not
deployed" when the spec asked for it live, or a promised artifact (screenshot, report, link) that is missing. Things the
spec says a human does, or that it explicitly leaves for later, are not unmet. Don't penalize brevity or style.

Reply with one JSON object and nothing else (no code fence, don't use tools):
{{"p_unfinished": <0.0-1.0, your probability that the goal is NOT met>, "unmet": ["<the specific Done-when item or goal piece> - <the evidence>", ...], "reason": "<one sentence>"}}
"unmet" is empty when p_unfinished < 0.5. At most 4 items, each one line.

{inputs}
"""


def parse_reply(text):
    s, e = text.find("{"), text.rfind("}")
    if s < 0 or e <= s:
        raise ValueError(f"no JSON in the reply: {_clip(text, 200)}")
    d = json.loads(text[s:e + 1])
    p = float(d.get("p_unfinished"))
    if not 0 <= p <= 1:
        raise ValueError(f"p_unfinished out of range: {p}")
    unmet = [_clip(str(x), 300) for x in (d.get("unmet") or []) if str(x).strip()][:4]
    return {"p": round(p, 3), "unmet": unmet, "reason": _clip(str(d.get("reason") or ""), 400)}


# The check is one prompt in, one JSON object out, no tools ("don't use tools" in PROMPT). Without these flags each call
# carried ~40k tokens of harness (user settings' plugins and hooks, MCP servers, skills, tool schemas) for a ~2k prompt:
# ~46.7k -> ~5.5k tokens, $0.087 -> $0.010 a check; on 32 replayed checks the nudge decision matched the original 30/32,
# the same as re-running the old call (MC-COST-LAB-6, ~$54/wk).
LEAN_FLAGS = ["--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands"]


def ask_model(prompt, model, project=None, parse=None, account=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith("BL_") and k != "CLAUDE_CODE_SESSION_ID"}
    B.accounts.apply(B.connect(), project, env, account)
    # One call, never resumed: a 1h cache write (2x input) buys nothing over a 5m one (1.25x). MC-COST-LAB-2: -$29/wk.
    env["FORCE_PROMPT_CACHING_5M"] = "1"
    r = subprocess.run([os.environ.get("BL_CLAUDE_BIN") or "claude", "-p", prompt, "--model", model, *LEAN_FLAGS], cwd=str(Path.home()), env=env,
                       capture_output=True, text=True, timeout=300, stdin=subprocess.DEVNULL)
    if r.returncode != 0 or not r.stdout.strip():
        raise RuntimeError(f"exit {r.returncode}: {(r.stderr or r.stdout).strip()[:300]}")
    return (parse or parse_reply)(r.stdout)


# ---------------------------------------------------------------- the prior, the threshold, the budget
def outcomes(c, project, kind, days=30):
    rows = c.execute("SELECT outcome, count(*) n FROM goal_checks WHERE project=? AND kind=? AND outcome IS NOT NULL AND at>=? "
                     "GROUP BY outcome", (project, kind, _ago(24 * days))).fetchall()
    d = {r["outcome"]: r["n"] for r in rows}
    return d.get("right", 0), d.get("wrong", 0)


def threshold(c, project, kind):
    """(threshold, precision estimate, right, wrong): base threshold moved by this project's nudge outcomes + the prior."""
    base = float(B.setting(c, "goal_nudge_threshold", project))
    pr, pw = (B.setting(c, "goal_prior", project) or [2, 2])[:2]
    r, w = outcomes(c, project, kind)
    prec = (r + pr) / (r + w + pr + pw)
    adj = 0.1 if prec < 0.4 else -0.05 if prec > 0.75 else 0.0
    return round(min(0.95, max(0.55, base + adj)), 3), round(prec, 3), r, w


def budget(c):
    hours = float(B.setting(c, "goal_nudge_window_hours"))
    rate = float(B.setting(c, "goal_nudge_rate"))
    since = _ago(hours)
    fin = c.execute("SELECT count(*) FROM tickets WHERE state='done' AND parent IS NULL AND finished>=?", (since,)).fetchone()[0]
    nudges = c.execute(f"SELECT count(*) FROM goal_checks WHERE action IN {NUDGED} AND at>=?", (since,)).fetchone()[0]
    checks = c.execute("SELECT count(*) n, sum(verdict='unmet') f FROM goal_checks WHERE at>=? AND mode<>'baseline'", (since,)).fetchone()
    allowed = int(rate * fin + 1e-9)
    return {"window_hours": hours, "rate": rate, "finished": fin, "nudges": nudges, "allowed": allowed,
            "left": max(0, allowed - nudges), "checks": checks["n"], "flagged": checks["f"] or 0,
            "mode": B.setting(c, "goal_check")}


def budget_line(b):
    h = int(b["window_hours"]) if float(b["window_hours"]).is_integer() else b["window_hours"]
    return (f"Goal nudges ({h}h): {b['nudges']} / {b['allowed']} allowed ({b['rate']:g} per ticket, {b['finished']} finished); "
            f"checks {b['checks']}, flagged {b['flagged']}; mode {b['mode']}")


def resumable(c, key):
    """(session_id, cwd) of the session that said the ticket was done, if its transcript is still there; else (None, why)."""
    ev = worker_finish(c, key)
    if not ev or not ev["session_id"]:
        return None, "no session recorded on its finish"
    sp = c.execute("SELECT data FROM events WHERE ticket=? AND kind='spawn' ORDER BY id DESC LIMIT 1", (key,)).fetchone()
    d = json.loads(sp["data"]) if sp else {}
    cwd = d.get("cwd")
    if d.get("harness", "claude") != "claude":
        return None, f"its harness is {d.get('harness')}"
    if cwd and Path(cwd).is_dir():
        slug = re.sub(r"[^A-Za-z0-9]", "-", str(Path(cwd).resolve()))
        if (projects_dir() / slug / f"{ev['session_id']}.jsonl").exists():
            return (ev["session_id"], cwd), None
    return None, "its session transcript or worktree is gone"


def projects_dir():
    return Path(os.environ.get("BL_CLAUDE_PROJECTS") or Path.home() / ".claude" / "projects")


def decide(c, kind, project, p, nudge_key, mode, quiet_kind):
    """The action for a check: none | shadow | nudge-pending | skipped: <why>. Runs inside the write transaction."""
    thr = threshold(c, project, kind)[0]
    if p < thr:
        return "none", thr
    if mode != "on":
        return "shadow", thr
    if quiet_kind and p < CLEAR_FAIL:
        return "skipped: evergreen", thr
    if not nudge_key:
        return "skipped: no ticket", thr
    cap = max(0, min(2, int(B.setting(c, "goal_nudge_max", project))))
    n = c.execute(f"SELECT count(*) FROM goal_checks WHERE nudge_ticket=? AND action IN {NUDGED}", (nudge_key,)).fetchone()[0]
    if n >= cap:
        return "skipped: limit", thr
    if budget(c)["left"] <= 0:
        return "skipped: budget", thr
    got, why = resumable(c, nudge_key)
    if not got:
        return f"skipped: no session ({why})", thr
    return "nudge-pending", thr


def quiet(c, t):
    """Evergreen, schedule or ops tickets: nudged only when they clearly failed."""
    p = B.project_row(c, t["project"])
    labels = [x.lower() for x in json.loads(t["labels"] or "[]")]
    return bool(p["evergreen"]) or bool(json.loads(p["meta"] or "{}").get("schedule")) or "ops" in labels or t["project"].endswith("-OPS")


def record_outcome(c, key):
    """A nudged ticket finished again: was the nudge right (the session fixed something) or wrong (nothing was missing)?"""
    row = c.execute("SELECT * FROM goal_checks WHERE nudge_ticket=? AND action='nudged' AND outcome IS NULL ORDER BY id DESC LIMIT 1",
                    (key,)).fetchone()
    if not row:
        return
    res = (B.ticket(c, key)["result"] or "").lower()
    out = "wrong" if "recheck: nothing" in res else "right" if "recheck: fixed" in res else "unclear"
    c.execute("UPDATE goal_checks SET outcome=?, outcome_at=? WHERE id=?", (out, B.now(), row["id"]))


# ---------------------------------------------------------------- one check
def check(c, kind, key, by, mode=None, gh=True, comment=True, reply=None):
    """Run one check (blocking) and store it. kind ticket|milestone. mode None = the project's goal_check setting;
    'baseline' = shadow without a ticket comment. Returns the stored row as a dict."""
    if kind == "ticket":
        t = B.ticket(c, key)
        project, finish, nudge_key = t["project"], t["finished"], t["key"]
        inputs, what, quiet_kind = ticket_inputs(c, t, gh), "ticket", quiet(c, t)
        covered = None
    else:
        m = B.milestone(c, key)
        project, finish, what, quiet_kind = m["project"], m["reached"] or m["updated"], "milestone (a group of tickets)", False
        inputs = milestone_inputs(c, m, gh)
        last = c.execute("SELECT key FROM tickets WHERE milestone=? AND state='done' ORDER BY finished DESC LIMIT 1", (m["key"],)).fetchone()
        nudge_key = last["key"] if last else None
        # a ticket of this milestone already got its own recheck push: that push covers the gap, don't nudge another session
        covered = c.execute(f"SELECT g.target FROM goal_checks g JOIN tickets t ON t.key=g.target WHERE g.kind='ticket' AND "
                            f"t.milestone=? AND g.action IN {NUDGED} LIMIT 1", (m["key"],)).fetchone()
    mode = mode or str(B.setting(c, "goal_check", project))
    model = str(B.setting(c, "goal_check_model", project))
    verdict = None
    try:
        v = reply if reply is not None else ask_model(PROMPT.format(what=what, inputs=inputs), model)
    except Exception as e:
        q, _ = B.detect_quota(str(e))
        if q:
            raise
        v, verdict = {"p": None, "unmet": [], "reason": f"check failed: {_clip(str(e), 300)}"}, "error"
    if v.get("p") is None:
        verdict = "error"
    with B.tx(c):
        if kind == "ticket":
            record_outcome(c, key)
        if verdict == "error":
            action, thr = "none", None
        else:
            verdict = "unmet" if v["p"] >= 0.5 else "met"
            action, thr = decide(c, kind, project, v["p"], nudge_key, mode, quiet_kind) if mode != "baseline" else \
                ("shadow" if v["p"] >= threshold(c, project, kind)[0] else "none", threshold(c, project, kind)[0])
        if covered and action not in ("none", "shadow"):
            action = f"skipped: {covered['target']} was nudged"
        rid = c.execute("INSERT INTO goal_checks(kind,target,project,finish,at,mode,model,p_unfinished,verdict,unmet,reason,threshold,"
                        "action,nudge_ticket,actor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id",
                        (kind, key, project, finish, B.now(), mode, model, v["p"], verdict, json.dumps(v["unmet"]), v["reason"],
                         thr, action, nudge_key if action in NUDGED else None, by)).fetchone()[0]
        text = comment_text(kind, key, verdict, v, thr, action)
        if comment and mode != "baseline":
            if kind == "ticket":
                B.event(c, "comment", key, body=text, actor=ACTOR)
            else:
                B.event(c, "milestone", project=project, body=text, actor=ACTOR)
                if nudge_key and action != "none":
                    B.event(c, "comment", nudge_key, body=text, actor=ACTOR)
    return dict(c.execute("SELECT * FROM goal_checks WHERE id=?", (rid,)).fetchone())


def comment_text(kind, key, verdict, v, thr, action):
    if verdict == "error":
        return f"Goal check: {v['reason']}"
    head = f"Goal check{' of milestone ' + key if kind == 'milestone' else ''}: {'looks unfinished' if verdict == 'unmet' else 'goal met'} " \
           f"(p unfinished {v['p']:.2f}, nudge at {thr:.2f}). {v['reason']}"
    items = "".join(f"\n- {u}" for u in v["unmet"])
    act = {"none": "", "shadow": "\nAction: none (shadow mode: logged only).",
           "nudge-pending": "\nAction: nudging the worker session to recheck these items."}.get(action, f"\nAction: {action}.")
    return head + items + act


# ---------------------------------------------------------------- what the daemon checks, and the nudge
def due(c, limit=10):
    """(kind, key) pairs waiting for an automatic check: worker-finished done tickets and reached milestones, newest window only."""
    since = max(B.setting(c, "goal_check_since") or "", _ago(float(B.setting(c, "goal_check_window_hours"))))
    out = []
    for t in c.execute("SELECT t.* FROM tickets t WHERE t.state='done' AND t.finished>=? AND t.parent IS NULL AND coalesce(t.assignee,'')<>'human' AND NOT EXISTS "
                       "(SELECT 1 FROM goal_checks g WHERE g.kind='ticket' AND g.target=t.key AND g.finish=t.finished) ORDER BY t.finished",
                       (since,)).fetchall():
        ev = worker_finish(c, t["key"])
        if not ev or not ev["body"].startswith("in_progress → done") or B.setting(c, "goal_check", t["project"]) == "off":
            continue   # only what a worker itself called done (not a human approve / move)
        out.append(("ticket", t["key"]))
        if len(out) >= limit:
            return out
    for m in c.execute("SELECT m.* FROM milestones m WHERE m.status IN ('reached','showcased') AND m.reached>=? AND NOT EXISTS "
                       "(SELECT 1 FROM goal_checks g WHERE g.kind='milestone' AND g.target=m.key AND g.finish=m.reached) ORDER BY m.reached",
                       (since,)).fetchall():
        if B.setting(c, "goal_check", m["project"]) != "off":
            out.append(("milestone", m["key"]))
    return out[:limit]


def nudge_prompt(row, t):
    unmet = json.loads(row["unmet"] or "[]")
    what = f"milestone {row['target']} (its last ticket is {t['key']})" if row["kind"] == "milestone" else f"{t['key']}"
    items = "\n".join(f"- {u}" for u in unmet) or f"- {row['reason']}"
    return (f"Goal check: you marked {t['key']} done, and a quick independent check of {what} against its goal says it may be "
            f"unfinished (p {row['p_unfinished']:.2f}). Unmet, per the check:\n{items}\n\nWhy: {row['reason']}\n\n"
            f"Recheck just these items against the spec's Done when (`bl show {t['key']}`; `git status` in this worktree). "
            f"You hold the ticket again. If something is missing, finish it the usual way (branch, tests, PR, merge per the repo's "
            f"rules), then `bl done {t['key']} -m \"RECHECK: fixed: <what you fixed>. <the previous result>\"`. If it was all done "
            f"after all, change nothing and run `bl done {t['key']} -m \"RECHECK: nothing missing: <one line why>. <the previous result>\"`. "
            f"If it cannot be finished, `bl fail {t['key']} -m \"...\"`. This is the only recheck; don't ask for another.")


def nudge(c, row, ag, me):
    """Resume the finishing session of row.nudge_ticket with the push. Returns (Popen, logfile) or None."""
    key = row["nudge_ticket"]
    got, why = resumable(c, key)
    with B.tx(c):
        t = B.ticket(c, key)
        key = t["key"]   # a moved ticket: its current key
        expect = row["finish"] if row["kind"] == "ticket" else t["finished"]
        off = B.setting(c, "goal_check", t["project"]) != "on"
        if not got or off or t["state"] != "done" or t["finished"] != expect:
            act = (f"skipped: no session ({why})" if not got else "skipped: nudging is off now" if off
                   else "skipped: changed since the check")
            c.execute("UPDATE goal_checks SET action=? WHERE id=?", (act, row["id"]))
            B.event(c, "comment", key, body=f"Goal check nudge {act}.", actor=ACTOR)
            return None
        meta = json.loads(t["meta"] or "{}")
        meta["goal_nudge"] = {"check": row["id"], "agent": ag, "at": B.now(), "finished": t["finished"], "session": got[0]}
        c.execute("UPDATE tickets SET state='in_progress', claimed_by=?, lease_until=?, updated=?, meta=? WHERE key=?",
                  (ag, B.later(B.setting(c, "lease_minutes", t["project"])), B.now(), json.dumps(meta), key))
        c.execute("UPDATE goal_checks SET action='nudged', nudged_at=? WHERE id=?", (B.now(), row["id"]))
        B.event(c, "state", key, body=f"done → in_progress: goal check nudge (resuming session {got[0][:8]} to recheck)", actor=me)
    t = B.ticket(c, key)
    model = (B.model_for(c, t) if B.harness_for(c, t) == "claude" else None) or "opus"
    lf = None
    try:
        B.LOGS.mkdir(parents=True, exist_ok=True)
        lf = open(B.LOGS / f"{key}.goal{row['id']}.log", "w")
        env = B.worker_env()
        env.update({"BL_TICKET": key, "BL_PROJECT": t["project"], "BL_AGENT": ag, "BL_DB": str(B.DB), "BL_MODEL": str(model or ""), "BL_HARNESS": "claude",
                    "PATH": f"{Path(B.SELF).parent}:{os.environ.get('PATH', '')}"})
        # always claude: the session being resumed is a claude one (resumable() checked), whatever the project uses now
        B.accounts.apply(c, t["project"], env)
        cmd = ["claude", "--resume", got[0], *B.accounts.resume_flags(c), "-p", nudge_prompt(row, t), "--model", model,
               "--permission-mode", "bypassPermissions", "--append-system-prompt", B.worker_instruction(t, c)]
        pr = subprocess.Popen(cmd, cwd=got[1], env=env, stdout=lf, stderr=subprocess.STDOUT, start_new_session=True)
    except (ValueError, OSError) as e:
        if lf:
            lf.write(f"bl: recheck session could not start: {e}\n"); lf.close()
        with B.tx(c):
            restore(c, B.ticket(c, key), f"the recheck session could not start: {e}", me)
        return None
    with B.tx(c):
        B.event(c, "spawn", key, body=f"claude worker resumed session {got[0][:8]} in {got[1]} for a goal check recheck (model {model})",
                actor=ag, data={"cwd": got[1], "log": lf.name, "pid": pr.pid, "model": model, "harness": "claude",
                                "resumed": got[0], "goal_check": row["id"]})
    return pr, lf


def restore(c, t, reason, actor=None):
    """A nudged ticket whose recheck session ended without bl done / bl fail goes back to done as it was. True if handled."""
    meta = json.loads(t["meta"] or "{}")
    g = meta.get("goal_nudge") or {}
    if t["state"] != "in_progress" or not g.get("agent") or g.get("agent") != t["claimed_by"]:
        return False
    if B.agent_id() == g["agent"]:   # the recheck session itself releases or parks (e.g. its fix PR waits on red main):
        forget(c, t["key"])          # the normal path, so its new work isn't dropped
        return False
    if B.clusters.open_children(c, t["key"]):   # the recheck gave this cluster more to do: it is not done as it was
        forget(c, t["key"])
        return False
    meta.pop("goal_nudge")
    meta["goal_nudged"] = {**g, "ended": B.now(), "how": "restored"}
    c.execute("UPDATE tickets SET state='done', claimed_by=NULL, lease_until=NULL, finished=?, updated=?, meta=? WHERE key=?",
              (g.get("finished") or B.now(), B.now(), json.dumps(meta), t["key"]))
    c.execute("UPDATE goal_checks SET outcome='no answer', outcome_at=? WHERE id=? AND outcome IS NULL", (B.now(), g.get("check")))
    B.event(c, "state", t["key"], body=f"in_progress → done: the goal check recheck ended without a report ({reason}); "
                                      "the ticket is as it was", actor=actor or ACTOR)
    return True


def forget(c, key):
    """bl done / bl fail from the recheck session: the nudge is over (its outcome comes from the next check's record_outcome)."""
    t = B.ticket(c, key)
    meta = json.loads(t["meta"] or "{}")
    if "goal_nudge" in meta:
        meta["goal_nudged"] = {**meta.pop("goal_nudge"), "ended": B.now(), "how": "reported"}
        c.execute("UPDATE tickets SET meta=? WHERE key=?", (json.dumps(meta), t["key"]))


def reap_jobs(jobs):
    """Every daemon loop, ungated (a drain waits for these jobs): drop finished or timed-out check processes."""
    for k, (pr, t0) in list(jobs.items()):
        if pr.poll() is None:
            if time.monotonic() - t0 > 600:
                try: os.killpg(pr.pid, 15)
                except Exception: pr.kill()
                del jobs[k]; _backoff["until"] = time.monotonic() + 600
            continue
        if pr.returncode:
            _backoff["until"] = time.monotonic() + 1800   # usage limit or a crash: try again later
        del jobs[k]


def pending(c):
    """Nudges waiting for a worker slot: the daemon's fill loop keeps that many slots free for them."""
    try:
        return c.execute("SELECT count(*) FROM goal_checks WHERE action='nudge-pending'").fetchone()[0]
    except Exception:
        return 0


def daemon_tick(c, jobs, children, me, next_ag, cap):
    """One check at a time (a detached `bl goal check`), then any pending nudges while there is a free slot."""
    reap_jobs(jobs)
    if not B.setting(c, "goal_check_since"):
        with B.tx(c):
            c.execute("INSERT OR REPLACE INTO settings VALUES('global','goal_check_since',?)", (json.dumps(B.now()),))
    for row in c.execute("SELECT * FROM goal_checks WHERE action='nudge-pending' ORDER BY id").fetchall():
        if len(children) >= cap or row["nudge_ticket"] in children:
            break
        ag = next_ag()
        got = nudge(c, row, ag, me)
        if got:
            children[row["nudge_ticket"]] = (got[0], ag, time.monotonic(), got[1])
            B.notify(c, row["project"], f"goal check: nudged {row['nudge_ticket']} to recheck (check {row['id']}, p {row['p_unfinished']})")
    if jobs or time.monotonic() < _backoff["until"]:
        return
    try:
        todo = due(c, limit=1)
    except Exception as e:   # never take the daemon down over a goal check
        print(f"[{B.now()}] goal check scan failed: {e}", flush=True); return
    for kind, key in todo:
        B.LOGS.mkdir(parents=True, exist_ok=True)
        with open(B.LOGS / "goal-check.log", "a") as f:
            pr = subprocess.Popen([sys.executable, str(B.SELF), "goal", "milestone" if kind == "milestone" else "check", key, "--by", me],
                                  cwd=str(B.HOME), stdout=f, stderr=subprocess.STDOUT, start_new_session=True)
        jobs[f"{kind}:{key}"] = (pr, time.monotonic())


# ---------------------------------------------------------------- baseline and CLI
def followed_up(c, key, finished):
    """Proxy for 'the flag was right': reopened after its finish, or a later ticket names it (a fix / follow-up)."""
    if c.execute("SELECT 1 FROM events WHERE ticket=? AND kind='state' AND at>? AND body LIKE 'done →%' LIMIT 1", (key, finished)).fetchone():
        return "reopened"
    r = c.execute("SELECT key FROM tickets WHERE created>? AND key<>? AND (body LIKE ? OR title LIKE ?) LIMIT 1",
                  (finished, key, f"%{key}%", f"%{key}%")).fetchone()
    return f"follow-up {r['key']}" if r else None


def baseline(c, n, project, parallel, by, gh=True):
    q = ("SELECT t.* FROM tickets t WHERE t.state='done' AND coalesce(t.assignee,'')<>'human' AND t.finished IS NOT NULL"
         + (" AND t.project=?" if project else "") + " AND NOT EXISTS (SELECT 1 FROM goal_checks g WHERE g.kind='ticket' AND g.target=t.key "
         "AND g.finish=t.finished) ORDER BY t.finished DESC LIMIT ?")
    rows = [t for t in c.execute(q, ((project,) if project else ()) + (n * 3,)).fetchall()
            if (worker_finish(c, t["key"]) or {"body": ""})["body"].startswith("in_progress → done")][:n]
    model = str(B.setting(c, "goal_check_model"))

    prompts = [(t, PROMPT.format(what="ticket", inputs=ticket_inputs(c, t, gh))) for t in rows]   # sqlite stays on this thread

    def one(tp):
        try:
            return tp[0], ask_model(tp[1], model), None
        except Exception as e:
            return tp[0], None, str(e)
    with ThreadPoolExecutor(max_workers=max(1, parallel)) as ex:
        results = list(ex.map(one, prompts))
    for t, v, err in results:
        check(c, "ticket", t["key"], by, mode="baseline", gh=False, reply=v if v else {"p": None, "unmet": [], "reason": f"check failed: {err}"})
    return baseline_stats(c)


def baseline_stats(c):
    rows = c.execute("SELECT * FROM goal_checks WHERE mode='baseline' AND verdict<>'error' ORDER BY id").fetchall()
    n = len(rows)
    flagged = [r for r in rows if r["action"] == "shadow"]
    unmet = [r for r in rows if r["verdict"] == "unmet"]
    fu = {r["target"]: followed_up(c, r["target"], r["finish"]) for r in rows}
    fl_right = sum(1 for r in flagged if fu[r["target"]])
    ok_fu = sum(1 for r in rows if r["action"] != "shadow" and fu[r["target"]])
    return {"n": n, "errors": c.execute("SELECT count(*) FROM goal_checks WHERE mode='baseline' AND verdict='error'").fetchone()[0],
            "flagged": len(flagged), "flag_rate": round(len(flagged) / n, 3) if n else None,
            "unmet_verdicts": len(unmet), "mean_p": round(sum(r["p_unfinished"] for r in rows) / n, 3) if n else None,
            "flagged_followed_up": fl_right, "unflagged_followed_up": ok_fu,
            "flagged_items": [{"key": r["target"], "p": r["p_unfinished"], "reason": r["reason"], "followed_up": fu[r["target"]]} for r in flagged]}


def cmd_goal(a):
    c = B.connect()
    by = a.by or B.agent_id()
    if a.action == "status":
        b = budget(c)
        if a.json:
            print(json.dumps(b, indent=1)); return
        print(budget_line(b)); return
    if a.action == "ls":
        rows = c.execute("SELECT * FROM goal_checks" + (" WHERE target=? OR nudge_ticket=?" if a.key else "") + " ORDER BY id DESC LIMIT ?",
                         ((a.key.upper(), a.key.upper()) if a.key else ()) + (a.n,)).fetchall()
        if a.json:
            print(json.dumps([dict(r) for r in rows], indent=1)); return
        for r in rows:
            p = "-" if r["p_unfinished"] is None else f"{r['p_unfinished']:.2f}"
            print(f"{r['at'][:16]} {r['kind'][:4]} {r['target']:<16} {r['verdict'] or '-':<6} p={p} {r['mode']:<8} {r['action']}"
                  + (f" → {r['outcome']}" if r["outcome"] else "") + f"  {_clip(r['reason'], 90)}")
        return
    if a.action in ("check", "milestone"):
        if not a.key:
            B.die("which ticket / milestone?")
        try:
            row = check(c, "milestone" if a.action == "milestone" else "ticket", a.key.upper(), by,
                        mode="baseline" if a.shadow else None, gh=not a.no_gh)
        except Exception as e:
            B.die(f"goal check failed: {e}")
        print(json.dumps(row, indent=1) if a.json else f"{row['verdict']} p={row['p_unfinished']} → {row['action']}: {row['reason']}")
        return
    if a.action == "baseline":
        s = baseline(c, a.n, a.key.upper() if a.key else None, a.parallel, by, gh=not a.no_gh) if not a.stats else baseline_stats(c)
        with B.tx(c):
            c.execute("INSERT OR REPLACE INTO settings VALUES('global','goal_baseline',?)", (json.dumps({**s, "at": B.now()}),))
        print(json.dumps(s, indent=1))
        return
    B.die(f"unknown action {a.action}")


def add_parser(P):
    p = P("goal", cmd_goal, help="goal checker: status (nudge budget), check KEY, milestone MKEY, baseline, ls")
    p.add_argument("action", choices=["status", "check", "milestone", "baseline", "ls"]); p.add_argument("key", nargs="?")
    p.add_argument("--by"); p.add_argument("--shadow", action="store_true", help="check: log only, no comment, no nudge")
    p.add_argument("--no-gh", dest="no_gh", action="store_true"); p.add_argument("-n", type=int, default=25)
    p.add_argument("--parallel", type=int, default=4); p.add_argument("--stats", action="store_true", help="baseline: print stored stats only")
