"""Claude accounts (CHITO-ACCOUNTS): run backlog work under more than one Claude Code account on this laptop.

Each account is a Claude config dir (CLAUDE_CONFIG_DIR) with its own sign-in. The default account ("main") is ~/.claude;
another one (say "alt", ~/.claude-alt) shares everything with ~/.claude by symlink (projects/, settings, skills, plugins,
hooks, CLAUDE.md) except its sign-in, so transcripts land in one place and chito sees every session either way.

Settings (bl config):
  accounts          global  [{"name": "main", "dir": ""}, {"name": "alt", "dir": "~/.claude-alt"}]  ("" = ~/.claude)
  account           project "auto" (in order: the first account, top to bottom, that still has room) | an account name (that one first)
  account_fallback  project true: a named account at its limit falls back to the next one; false: wait for it
  account_quota     global  {name: until}, set when a run hits that account's usage limit

Every place bl starts `claude` calls apply(c, project, env): it picks the account and sets CLAUDE_CONFIG_DIR.
"""
import hashlib
import json
import os
import time
import urllib.request
import shutil
import subprocess
import sys
from pathlib import Path

G = {}


class _B:
    def __getattr__(self, k):
        return G[k]


B = _B()

DEFAULTS = {
    "accounts": [{"name": "main", "dir": ""}],
    "account": "auto",
    "account_fallback": True,
    "account_quota": {},
    "account_usage": {},          # global {name: {at, email, plan, tier, windows: {five_hour: {pct, resets_at}, ...}, error}}
    "account_usage_minutes": 5,   # the daemon refreshes account_usage this often (bl account usage), with 2+ accounts
    "workforce": {},              # global {provider: false} keeps it out of ticket work (codex, pi, claude:NAME); default in
    "provider_usage": {},         # global {"codex": snapshot}: other providers' usage, refreshed with account_usage
    "provider_stop_at": {},       # global {"codex": 90}: ticket work on it stops at this % of any window (leave 10% free)
    "claim_margin_pct": 5,        # no new ticket claims once every account is within this many points of its stop-at (CHITO-34); 0 = off
}
USAGE_FRESH_MINUTES = 15          # near_limit trusts a usage snapshot this old at most

USES_SCHEMA = """CREATE TABLE IF NOT EXISTS provider_uses(
  id INTEGER PRIMARY KEY, provider TEXT NOT NULL, purpose TEXT NOT NULL, who TEXT, detail TEXT, actor TEXT, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS provider_uses_p ON provider_uses(provider, at);"""
CODEX_USAGE_URL = os.environ.get("BL_CODEX_USAGE_URL") or "https://chatgpt.com/backend-api/wham/usage"

USAGE_URL = os.environ.get("BL_CLAUDE_USAGE_URL") or "https://api.anthropic.com/api/oauth/usage"
WINDOW_LABELS = {"five_hour": "5-hour", "seven_day": "Weekly", "seven_day_opus": "Weekly Opus",
                 "seven_day_sonnet": "Weekly Sonnet", "seven_day_oauth_apps": "Weekly apps"}

# What a second config dir shares with ~/.claude (symlinks). The sign-in (.credentials.json, keychain entry,
# .claude.json's oauthAccount) and per-process state stay separate.
SHARED = ["projects", "CLAUDE.md", "settings.json", "settings.local.json", "skills", "plugins", "hooks", "agents",
          "commands", "output-styles", "file-history", "history.jsonl", "local-mods", "dev-mods", "chrome", "todos",
          "plans", "ooo", "jobs"]
# What a new account's .claude.json copies from ~/.claude.json (MCP servers, trusted folders, onboarding done).
COPIED_KEYS = ["mcpServers", "projects", "hasCompletedOnboarding", "lastOnboardingVersion", "githubRepoPaths",
               "installMethod", "autoUpdates", "hasCompletedClaudeInChromeOnboarding", "claudeInChromeDefaultEnabled"]


def bind(g):
    global G
    G = g


def home_claude():
    return Path(os.environ.get("BL_CLAUDE_HOME") or Path.home() / ".claude")


def configured(c):
    accts = B.setting(c, "accounts") or DEFAULTS["accounts"]
    out, seen = [], set()
    for a in accts:
        if isinstance(a, dict) and a.get("name") and a["name"] not in seen:
            seen.add(a["name"])
            out.append({"name": a["name"], "dir": a.get("dir") or "", "stop_at": stop_at_of(a)})
    return out or list(DEFAULTS["accounts"])


def in_workforce(c, provider):
    """Whether bl may give ticket work to this provider (codex, pi, or claude:NAME). Review and hand use never asks."""
    return (B.setting(c, "workforce") or {}).get(provider, True) is not False


def log_use(c, provider, purpose, who=None, detail=None, actor=None):
    """Record one use of a provider (a worker run, a review, a project switched to it). Caller may hold a tx."""
    c.execute("INSERT INTO provider_uses(provider,purpose,who,detail,actor,at) VALUES(?,?,?,?,?,?)",
              (provider, purpose, who, (detail or "")[:300], actor or B.agent_id(), B.now()))


def migrate(c):
    c.executescript(USES_SCHEMA)


def provider_stop_at(c, provider):
    return stop_at_of({"stop_at": (B.setting(c, "provider_stop_at") or {}).get(provider, 100)})


def provider_limited_until(c, provider):
    """When a non-Claude provider's ticket work must wait: a window at its stop-at (or the plan's limit) until it resets."""
    snap = (B.setting(c, "provider_usage") or {}).get(provider) or {}
    cap = provider_stop_at(c, provider)
    full = [w["resets_at"] for w in (snap.get("windows") or {}).values() if w.get("pct", 0) >= cap and w.get("resets_at")]
    until = max(full) if full else None
    return until if until and until > B.now() else None


def recent_uses(c, provider, n=8):
    rows = c.execute("SELECT * FROM provider_uses WHERE provider=? ORDER BY id DESC LIMIT ?", (provider, n)).fetchall()
    day = c.execute("SELECT count(*) FROM provider_uses WHERE provider=? AND at>=?", (provider, B.later(-24 * 60))).fetchone()[0]
    return [dict(r) for r in rows], day


def stop_at_of(a):
    """The usage % at which bl stops sending work to this account (keep the rest for yourself); 100 = use it all."""
    try:
        v = int(a.get("stop_at") or 100)
    except (TypeError, ValueError):
        v = 100
    return max(10, min(100, v))


def save(c, accts):
    c.execute("INSERT OR REPLACE INTO settings VALUES('global','accounts',?)",
              (json.dumps([{k: v for k, v in a.items() if not (k == "stop_at" and v == 100)} for a in accts]),))


def find(c, name):
    """An account by name, or by its number in `bl account ls` (1-based)."""
    accts = configured(c)
    if str(name or "").isdigit() and 1 <= int(name) <= len(accts):
        return accts[int(name) - 1]
    return next((a for a in accts if a["name"] == name), None)


def default_name(c):
    """The account `cld` with no number opens: the global choice, or with auto the first one not at its limit."""
    return pick(c) or candidates(c)[0]


def dir_of(acct):
    """The account's config dir, or None for the default (~/.claude, no CLAUDE_CONFIG_DIR)."""
    d = (acct or {}).get("dir") or ""
    return str(Path(os.path.expanduser(d))) if d else None


def quotas(c):
    q = B.setting(c, "account_quota") or {}
    t = B.now()
    return {k: v for k, v in q.items() if v and v > t}


def candidates(c, project=None):
    """Account names in the order this project tries them."""
    names = [a["name"] for a in configured(c) if in_workforce(c, f"claude:{a['name']}")] or [configured(c)[0]["name"]]
    pref = B.setting(c, "account", project) or "auto"
    if pref == "auto" or pref not in names:
        return names
    if not B.setting(c, "account_fallback", project):
        return [pref]
    return [pref] + [n for n in names if n != pref]


def pick(c, project=None):
    """The account to run under now, or None when every candidate is at its usage limit."""
    q = quotas(c)
    return next((n for n in candidates(c, project) if n not in q), None)


def pick_any(c, project=None):
    """CHITO-36 (express runs): the project's account if it has quota, else any configured account with quota left,
    even where the project's account_fallback is off. None when every account is at its limit."""
    q = quotas(c)
    names = candidates(c, project) + [a["name"] for a in configured(c)]
    return next((n for n in names if n not in q), None)


def limited_until(c, project=None):
    """When every account this project may use is at its limit: the earliest reset. Else None."""
    q = quotas(c)
    # no project (the daemon's own gate, bots): pause only when every account is limited, whatever the default prefers
    cand = candidates(c, project) if project else [x["name"] for x in configured(c)]
    if cand and all(n in q for n in cand):
        return min(q[n] for n in cand)
    return None


def near_limit(c, project=None):
    """CHITO-34: whether to hold new claims because every account this project may use is close to its limit (a
    window within claim_margin_pct points of the account's stop-at, in a fresh usage snapshot). Runs started this
    close to a limit are mostly cut off by it and come back as lost runs. Returns a short reason, or None."""
    margin = B.setting(c, "claim_margin_pct", project) or 0
    if margin <= 0:
        return None
    snaps, accts = B.setting(c, "account_usage") or {}, {a["name"]: a for a in configured(c)}
    q, oldest = quotas(c), B.later(-USAGE_FRESH_MINUTES)
    why = []
    for n in candidates(c, project) if project else list(accts):
        if n in q:
            continue   # already at its limit: quota_until's job
        sn = snaps.get(n) or {}
        stop = accts.get(n, {}).get("stop_at", 100)
        hot = [w for w in (sn.get("windows") or {}).values() if w.get("pct", 0) >= stop - margin]
        if not hot or (sn.get("at") or "") < oldest:
            return None   # this account has room (or we don't know): claims go ahead
        why.append(f"{n} " + ", ".join("%s %.0f%%" % (w.get("label", "?"), w["pct"]) for w in hot))
    return "; ".join(why) or None


def apply(c, project, env, name=None):
    """Point env at the chosen account (CLAUDE_CONFIG_DIR). Returns the account name (falls back to the first
    candidate when all are limited, so a forced run still has one)."""
    name = name or pick(c, project) or candidates(c, project)[0]
    d = dir_of(find(c, name))
    if d:
        env["CLAUDE_CONFIG_DIR"] = d
    else:
        env.pop("CLAUDE_CONFIG_DIR", None)
    env["BL_ACCOUNT"] = name
    return name


def multi(c):
    return len(configured(c)) > 1


def note(c, name, until, why="", actor=None, key=None, project=None):
    """Record that `name` hit its usage limit until `until`. Caller holds a transaction."""
    q = B.setting(c, "account_quota") or {}
    if until > (q.get(name) or ""):
        q[name] = until
        c.execute("INSERT OR REPLACE INTO settings VALUES('global','account_quota',?)", (json.dumps(q),))
    nxt = pick(c, project)
    B.event(c, "quota", key, project=project, actor=actor,
            body=f"account {name} at its usage limit until {until}"
                 + (f"; next runs use {nxt}" if nxt else "; no other account free, claims wait") + (f": {why}" if why else ""),
            data={"until": until, "account": name, "next": nxt})


def clear(c, name=None):
    q = B.setting(c, "account_quota") or {}
    if name:
        q.pop(name, None)
    else:
        q = {}
    c.execute("INSERT OR REPLACE INTO settings VALUES('global','account_quota',?)", (json.dumps(q),))


def resume_flags(c):
    """Extra flags for `claude --resume -p`: with more than one account, a session may have started under the other."""
    return ["--allow-account-switch"] if multi(c) else []


def auth_status(acct, timeout=20):
    env = {k: v for k, v in os.environ.items() if k not in ("CLAUDE_CODE_SESSION_ID",)}
    d = dir_of(acct)
    if d:
        env["CLAUDE_CONFIG_DIR"] = d
    else:
        env.pop("CLAUDE_CONFIG_DIR", None)
    try:
        r = subprocess.run([os.environ.get("BL_CLAUDE_BIN") or "claude", "auth", "status"], env=env,
                           capture_output=True, text=True, timeout=timeout)
        return json.loads(r.stdout)
    except Exception as e:
        return {"loggedIn": False, "error": str(e)[:200]}


def link_dir(target, keys=None):
    """Make `target` a second config dir sharing ~/.claude by symlink. Idempotent; never touches a real file there.
    keys: which ~/.claude.json keys to copy into its .claude.json (default COPIED_KEYS; the daemon's resync passes
    just mcpServers, so per-folder state the account built up stays)."""
    src = home_claude()
    target = Path(os.path.expanduser(str(target)))
    if target.resolve() == src.resolve():
        raise ValueError(f"{target} is ~/.claude itself")
    target.mkdir(parents=True, exist_ok=True)
    made = []
    for n in SHARED:
        s, t = src / n, target / n
        if not s.exists() and n in ("projects", "todos", "plans"):
            s.mkdir(parents=True, exist_ok=True)
        if not s.exists() or t.is_symlink() or t.exists():
            continue
        t.symlink_to(s)
        made.append(n)
    cj = target / ".claude.json"
    home_json = src.parent / ".claude.json" if src == Path.home() / ".claude" else src / ".claude.json"
    try:
        base = json.loads(home_json.read_text())
    except Exception:
        base = {}
    try:
        cur = json.loads(cj.read_text()) if cj.exists() else {}
    except Exception:
        cur = {}
    changed = False
    for k in (COPIED_KEYS if keys is None else keys):
        if k in base and cur.get(k) != base[k]:
            cur[k] = base[k]
            changed = True
    if changed or not cj.exists():
        cj.write_text(json.dumps(cur, indent=2))
        os.chmod(cj, 0o600)
    return made


def resync(c):
    """Keep every extra account sharing ~/.claude: link anything new there (skills, CLAUDE.md, agents, ...) and copy
    the MCP server list. Runs with each usage refresh (the daemon, every account_usage_minutes)."""
    out = {}
    for a in configured(c):
        if dir_of(a) and Path(dir_of(a)).is_dir():
            try:
                made = link_dir(dir_of(a), keys=["mcpServers"])
                if made:
                    out[a["name"]] = made
            except OSError:
                pass
    return out


# ---------------------------------------------------------------- usage (the numbers Claude's /usage shows)
# Read-only: the account's own OAuth access token, as Claude Code stored it (macOS keychain "Claude Code-credentials",
# suffixed with the first 8 hex of sha256(config dir) for a non-default dir; else <dir>/.credentials.json), sent only to
# Anthropic's usage endpoint. Tokens are never printed or stored. An expired token is not refreshed here (that would
# rotate the refresh token under Claude Code): the account shows "token expired" until Claude itself next runs on it.
def cred_service(acct):
    d = dir_of(acct)
    return "Claude Code-credentials" + (f"-{hashlib.sha256(d.encode()).hexdigest()[:8]}" if d else "")


def read_oauth(acct):
    """(oauth dict or {}, where it came from). Keychain first, then the dir's .credentials.json."""
    found = []
    if sys.platform == "darwin" and not os.environ.get("BL_NO_KEYCHAIN"):
        try:
            r = subprocess.run(["security", "find-generic-password", "-s", cred_service(acct), "-w"],
                               capture_output=True, text=True, timeout=10)
            if r.returncode == 0:
                found.append(((json.loads(r.stdout).get("claudeAiOauth") or {}), f"keychain: {cred_service(acct)}"))
        except Exception:
            pass
    f = Path(dir_of(acct) or home_claude()) / ".credentials.json"
    try:
        found.append(((json.loads(f.read_text()).get("claudeAiOauth") or {}), str(f)))
    except Exception:
        pass
    now_ms = time.time() * 1000
    live = [x for x in found if x[0].get("accessToken") and (x[0].get("expiresAt") or 0) > now_ms]
    if live:
        return max(live, key=lambda x: x[0].get("expiresAt") or 0)
    return found[0] if found else ({}, None)


def fetch_usage(token, timeout=12):
    req = urllib.request.Request(USAGE_URL, headers={"Authorization": f"Bearer {token}", "anthropic-beta": "oauth-2025-04-20",
                                                    "User-Agent": "claude-cli (bl account usage)"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


def windows_of(raw):
    out = {}
    for k, v in (raw or {}).items():
        if isinstance(v, dict) and v.get("utilization") is not None and (k in WINDOW_LABELS or k.startswith(("five_", "seven_"))):
            out[k] = {"label": WINDOW_LABELS.get(k, k.replace("_", " ")), "pct": float(v.get("utilization_precise", v["utilization"])),
                      "resets_at": v.get("resets_at")}
    return out


def iso(ts):
    """Normalize Anthropic's 2026-12-14T11:59:59.86+00:00 to bl's 2026-12-14T11:59:59Z."""
    if not ts:
        return None
    from datetime import datetime, timezone
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return None


def usage_one(acct):
    st = auth_status(acct)
    o, src = read_oauth(acct)
    snap = {"at": B.now(), "email": st.get("email"), "loggedIn": bool(st.get("loggedIn")), "loginExpiresAt": st.get("loginExpiresAt"),
            "plan": o.get("subscriptionType"), "tier": o.get("rateLimitTier"), "cred": src,
            "tokenExpiresAt": iso(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(o["expiresAt"] / 1000))) if o.get("expiresAt") else None,
            "windows": {}, "error": None}
    if not o.get("accessToken") or (o.get("expiresAt") or 0) <= time.time() * 1000:
        snap["error"] = "token expired or not readable; it refreshes the next time Claude runs on this account" if src else "no sign-in token found"
        return snap
    try:
        snap["windows"] = windows_of(fetch_usage(o["accessToken"]))
    except Exception as e:
        snap["error"] = f"usage request failed: {getattr(e, 'code', '') or type(e).__name__}"
    return snap


def codex_home():
    return Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")


def codex_usage():
    """Codex (ChatGPT sign-in): login, plan and the 5-hour / weekly windows Codex's /status shows. Read-only; the
    token in ~/.codex/auth.json is sent only to ChatGPT's usage endpoint and never printed or stored."""
    snap = {"at": B.now(), "installed": bool(shutil.which(os.environ.get("BL_CODEX_BIN") or "codex")), "home": str(codex_home()),
            "windows": {}, "error": None}
    try:
        r = subprocess.run([os.environ.get("BL_CODEX_BIN") or "codex", "login", "status"], capture_output=True, text=True, timeout=15)
        snap["login"] = (r.stdout or r.stderr).strip().splitlines()[0][:120] if (r.stdout or r.stderr).strip() else None
        snap["loggedIn"] = r.returncode == 0
    except Exception as e:
        snap["loggedIn"], snap["login"] = False, str(e)[:120]
    try:
        auth = json.loads((codex_home() / "auth.json").read_text())
    except Exception:
        snap["error"] = "no ~/.codex/auth.json"
        return snap
    snap["auth_mode"] = auth.get("auth_mode")
    tok = auth.get("tokens") or {}
    if not tok.get("access_token"):
        snap["error"] = "signed in with an API key: no plan windows to show" if auth.get("OPENAI_API_KEY") else "no sign-in token"
        return snap
    req = urllib.request.Request(CODEX_USAGE_URL, headers={"Authorization": f"Bearer {tok['access_token']}",
                                                          "ChatGPT-Account-Id": tok.get("account_id") or "",
                                                          "User-Agent": "codex_cli_rs", "originator": "codex_cli_rs"})
    try:
        with urllib.request.urlopen(req, timeout=12) as r:
            d = json.loads(r.read())
    except Exception as e:
        snap["error"] = f"usage request failed: {getattr(e, 'code', '') or type(e).__name__}"
        return snap
    from datetime import datetime, timezone
    rl = d.get("rate_limit") or {}
    for k, label in (("primary_window", None), ("secondary_window", None)):
        w = rl.get(k)
        if not isinstance(w, dict) or w.get("used_percent") is None:
            continue
        secs = w.get("limit_window_seconds") or 0
        key = "five_hour" if secs and secs <= 6 * 3600 else "seven_day" if secs >= 6 * 86400 else k
        snap["windows"][key] = {"label": {"five_hour": "5-hour", "seven_day": "Weekly"}.get(key, k), "pct": float(w["used_percent"]),
                                "resets_at": datetime.fromtimestamp(w["reset_at"], timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if w.get("reset_at") else None}
    snap.update(email=d.get("email"), plan=d.get("plan_type"), limit_reached=bool(rl.get("limit_reached")),
                models={m: {"available": v.get("available"), "available_at": iso(v.get("available_at"))}
                        for m, v in (d.get("model_usage") or {}).items() if isinstance(v, dict)})
    return snap


def refresh_usage(c):
    """Fetch every account's usage, store it (account_usage), and keep account_quota in step: a window at 100% marks
    the account limited until that window resets; all windows clear (under 98%) lifts a recorded limit early."""
    accts = configured(c)
    resync(c)
    snaps = {a["name"]: usage_one(a) for a in accts}
    stop = {a["name"]: a["stop_at"] for a in accts}
    # accounts signed in to the same login share one quota: lend numbers to a sibling whose token isn't readable
    for n, sn in snaps.items():
        if not sn["windows"] and sn.get("email"):
            sib = next((m for m, x in snaps.items() if m != n and x.get("email") == sn["email"] and x["windows"]), None)
            if sib:
                sn["windows"], sn["via"] = snaps[sib]["windows"], sib
    cx = codex_usage()
    with B.tx(c):
        c.execute("INSERT OR REPLACE INTO settings VALUES('global','account_usage',?)", (json.dumps(snaps),))
        c.execute("INSERT OR REPLACE INTO settings VALUES('global','provider_usage',?)", (json.dumps({"codex": cx}),))
        q = quotas(c)
        for n, sn in snaps.items():
            cap = stop.get(n, 100)
            full = [w for w in sn["windows"].values() if w["pct"] >= cap and iso(w["resets_at"])]
            if full:
                until = max(iso(w["resets_at"]) for w in full)
                if q.get(n) != until:
                    note(c, n, until, (f"usage at its stop-at {cap}% (" if cap < 100 else "usage at 100% (")
                         + ", ".join(w["label"] for w in full) + ")", actor="bl:usage")
            elif sn["windows"] and n in q and all(w["pct"] < min(cap - 2, 98) for w in sn["windows"].values()):
                clear(c, n)
                room = ", ".join("%s %.0f%%" % (w["label"], w["pct"]) for w in sn["windows"].values())
                B.event(c, "quota", body=f"account {n} has room again ({room}); limit lifted", actor="bl:usage")
    return snaps


def details(c, snaps=None):
    """Everything the Providers page shows, per account (no secrets)."""
    snaps = snaps if snaps is not None else (B.setting(c, "account_usage") or {})
    q = quotas(c)
    proj = {}
    for r in c.execute("SELECT scope, value FROM settings WHERE key='account' AND scope LIKE 'project:%'"):
        proj.setdefault(json.loads(r["value"]), []).append(r["scope"].split(":", 1)[1])
    gpref = B.setting(c, "account") or "auto"
    nxt = pick(c)
    rows = []
    for i, a in enumerate(configured(c), 1):
        d = Path(dir_of(a) or home_claude())
        shared = {n: ("linked" if (d / n).is_symlink() else "own" if (d / n).exists() else "missing")
                  for n in SHARED if (home_claude() / n).exists()} if dir_of(a) else {}
        sn = snaps.get(a["name"]) or {}
        rows.append({"n": i, "name": a["name"], "dir": str(d), "default_dir": not dir_of(a), "cld": f"cld {i}", "stop_at": a["stop_at"],
                     "cred": sn.get("cred") or cred_service(a), "email": sn.get("email"), "loggedIn": sn.get("loggedIn"),
                     "loginExpiresAt": sn.get("loginExpiresAt"), "plan": sn.get("plan"), "tier": sn.get("tier"),
                     "tokenExpiresAt": sn.get("tokenExpiresAt"), "windows": sn.get("windows") or {}, "via": sn.get("via"),
                     "usage_at": sn.get("at"), "usage_error": sn.get("error"), "limited_until": q.get(a["name"]),
                     "projects": sorted(proj.get(a["name"], [])), "is_default": gpref == a["name"], "next": nxt == a["name"],
                     "shared": shared})
    for r in rows:
        r["workforce"] = in_workforce(c, f"claude:{r['name']}")
        r["uses"], r["uses_day"] = recent_uses(c, f"claude:{r['name']}")
    cx = dict((B.setting(c, "provider_usage") or {}).get("codex") or {})
    cx["workforce"] = in_workforce(c, "codex")
    cx["stop_at"] = provider_stop_at(c, "codex")
    cx["limited_until"] = provider_limited_until(c, "codex")
    cx["uses"], cx["uses_day"] = recent_uses(c, "codex")
    cx["projects"] = sorted(r["scope"].split(":", 1)[1] for r in c.execute(
        "SELECT scope FROM settings WHERE key='harness' AND value='\"codex\"' AND scope LIKE 'project:%'"))
    emails = [r["email"] for r in rows if r["email"]]
    for r in rows:
        r["duplicate_of"] = next((x["name"] for x in rows if x is not r and r["email"] and x["email"] == r["email"]), None)
    return {"accounts": rows, "default": gpref, "fallback": bool(B.setting(c, "account_fallback")), "next": nxt,
            "usage_minutes": B.setting(c, "account_usage_minutes"), "logins": len(set(emails)), "codex": cx}


def cmd_account(a):
    c = B.connect()
    act = a.action
    a.names = [x for x in [a.name, a.value, *(getattr(a, "more", None) or [])] if x]
    if act in ("ls", "status"):
        q = quotas(c)
        rows = []
        for i, acct in enumerate(configured(c), 1):
            st = auth_status(acct) if not getattr(a, "fast", False) else {}
            rows.append({"n": i, "name": acct["name"], "dir": dir_of(acct) or str(home_claude()), "checked": bool(st),
                         "loggedIn": st.get("loggedIn"), "email": st.get("email"),
                         "loginExpiresAt": st.get("loginExpiresAt"), "limited_until": q.get(acct["name"])})
        projects = {r["scope"].split(":", 1)[1]: json.loads(r["value"])
                    for r in c.execute("SELECT scope, value FROM settings WHERE key='account' AND scope LIKE 'project:%'")}
        B.out(a, {"accounts": rows, "default": B.setting(c, "account") or "auto",
                  "fallback": bool(B.setting(c, "account_fallback")), "projects": projects},
              "\n".join(f"{r['n']}  {r['name']:8} {('signed in as ' + (r['email'] or '?')) if r['loggedIn'] else 'NOT signed in' if r['checked'] else '':40} "
                        f"{r['dir']}{'  LIMITED until ' + r['limited_until'] if r['limited_until'] else ''}" for r in rows)
              + f"\ndefault: {B.setting(c, 'account') or 'auto'}, fallback {'on' if B.setting(c, 'account_fallback') else 'off'}"
              + "".join(f"\n  {p}: {v}" for p, v in sorted(projects.items())))
        return
    if act == "order":
        # bl account order mapcouch personal: Auto uses accounts in this order, each until it is full (or at its
        # stop-at), then the next. Names left out keep their place after the named ones. Also renumbers cld N.
        want = [find(c, x) for x in (a.names or [])]
        if not want or None in want:
            B.die("bl account order NAME [NAME...] (names or numbers from bl account ls)")
        accts = configured(c)
        first = list(dict.fromkeys(x["name"] for x in want))
        new = [next(x for x in accts if x["name"] == n) for n in first] + [x for x in accts if x["name"] not in first]
        with B.tx(c):
            save(c, new)
            B.event(c, "quota", body="account order: " + " → ".join(x["name"] for x in new))
        print(" → ".join(f"{i} {x['name']}" for i, x in enumerate(new, 1)))
        return
    if act == "stop-at":
        # bl account stop-at personal 80: stop sending work to personal once any usage window reaches 80%
        acct = find(c, a.name or "")
        if not acct or not str(a.value or "").isdigit():
            B.die("bl account stop-at NAME PERCENT (100 = use it all)")
        accts = configured(c)
        for x in accts:
            if x["name"] == acct["name"]:
                x["stop_at"] = stop_at_of({"stop_at": a.value})
        with B.tx(c):
            save(c, accts)
        print(f"{acct['name']}: work stops at {stop_at_of({'stop_at': a.value})}% of any usage window")
        return
    if act == "usage":
        snaps = refresh_usage(c)
        if getattr(a, "quiet", False):
            return
        if getattr(a, "json", False):
            B.out(a, details(c, snaps), "")
            return
        for n, sn in snaps.items():
            w = "  ".join(f"{x['label']} {x['pct']:.0f}% (resets {x['resets_at'][:16] if x['resets_at'] else '?'})" for x in sn["windows"].values())
            print(f"{n:10} {sn.get('email') or '?':28} {w or sn.get('error') or 'no usage reported'}{'  [via ' + sn['via'] + ']' if sn.get('via') else ''}")
        return
    if act == "details":
        B.out(a, details(c), json.dumps(details(c), indent=1))
        return
    if act == "add":
        if not a.name or a.name == "auto":
            B.die("bl account add NAME [--dir DIR]")
        accts = configured(c)
        if any(x["name"] == a.name for x in accts):
            B.die(f"account {a.name} already exists")
        d = a.dir or f"~/.claude-{a.name}"
        made = link_dir(d)
        with B.tx(c):
            accts.append({"name": a.name, "dir": d, "stop_at": 100})
            save(c, accts)
        print(f"added account {a.name} ({d}); shared with ~/.claude: {', '.join(made) or 'already linked'}")
        print(f"sign it in once:  bl account login {a.name}")
        return
    if act == "link":
        acct = find(c, a.name) if a.name else None
        if not acct or not dir_of(acct):
            B.die("bl account link NAME (an added, non-default account)")
        print(f"linked: {', '.join(link_dir(dir_of(acct))) or 'nothing new'}")
        return
    if act == "login":
        acct = find(c, a.name or "")
        if not acct:
            B.die(f"no account {a.name} (bl account ls)")
        if dir_of(acct):
            link_dir(dir_of(acct))   # in case it was added by hand: share ~/.claude first
        env = dict(os.environ)
        if dir_of(acct):
            env["CLAUDE_CONFIG_DIR"] = dir_of(acct)
        else:
            env.pop("CLAUDE_CONFIG_DIR", None)
        cmd = [os.environ.get("BL_CLAUDE_BIN") or "claude", "auth", "login"] + (["--email", a.email] if a.email else [])
        os.execvpe(cmd[0], cmd, env)
    if act == "dir":
        # for cld: the config dir of account NAME|N (empty line = ~/.claude); no name = the default; exit 3 = no such account
        acct = find(c, a.name) if a.name else find(c, default_name(c))
        if not acct:
            sys.exit(3)
        print(dir_of(acct) or "")
        print(acct["name"], file=sys.stderr)
        return
    if act == "rm":
        accts = configured(c)
        a.name = (find(c, a.name) or {}).get("name", a.name)
        if len(accts) < 2:
            B.die("the last account stays (add another first)")
        with B.tx(c):
            save(c, [x for x in accts if x["name"] != a.name])
            clear(c, a.name)
        print(f"removed {a.name} (its config dir is left on disk)")
        return
    if act == "use":
        # bl account use PROJECT|global NAME|auto [--no-fallback]
        if not a.name or not a.value:
            B.die("bl account use PROJECT|global NAME|auto")
        if a.value != "auto":
            if not find(c, a.value):
                B.die(f"no account {a.value} (bl account ls)")
            a.value = find(c, a.value)["name"]
        scope = "global" if a.name == "global" else f"project:{B.project_row(c, a.name)['key']}"
        with B.tx(c):
            c.execute("INSERT OR REPLACE INTO settings VALUES(?,?,?)", (scope, "account", json.dumps(a.value)))
            if a.no_fallback or a.fallback:
                c.execute("INSERT OR REPLACE INTO settings VALUES(?,?,?)", (scope, "account_fallback", json.dumps(bool(a.fallback))))
        print("ok")
        return
    if act == "clear":
        with B.tx(c):
            clear(c, a.name)
            B.event(c, "quota", body=f"account limit cleared: {a.name or 'all'}")
        print("ok")
        return
    if act == "limited":
        # bl account limited NAME < claude's message: it hit its usage limit (chito's own runs, CHITO-43); then as pick --any
        acct = find(c, a.name or "")
        if not acct:
            B.die(f"no account {a.name} (bl account ls)")
        with B.tx(c):
            B.note_quota(c, None, sys.stdin.read()[-4000:], B.agent_id(), account=acct["name"])
        act, a.name, a.any = "pick", None, True
    if act == "pick":
        # for chito and scripts: which account a project's next claude run uses, and its env
        name = (pick_any(c, a.name) if a.any else pick(c, a.name)) or candidates(c, a.name)[0]
        acct = find(c, name)
        B.out(a, {"name": name, "dir": dir_of(acct), "limited_until": limited_until(c, a.name),
                  "resume_flags": resume_flags(c)}, f"{name} {dir_of(acct) or ''}".strip())
        return
    B.die(f"unknown account action {act}")


def cmd_provider(a):
    """bl provider log PROVIDER PURPOSE [--who X] [--detail Y]   record a use (the codex-review skill calls this)
       bl provider workforce PROVIDER on|off                       let bl give it ticket work, or not
       bl provider uses [PROVIDER]                                 recent uses"""
    c = B.connect()
    if a.action == "log":
        if not a.provider or not a.purpose:
            B.die("bl provider log PROVIDER PURPOSE [--who X] [--detail Y]")
        with B.tx(c):
            log_use(c, a.provider, a.purpose, a.who, a.detail)
            if a.purpose != "workforce":   # a review or other hand use: say so in the log, where people look
                B.event(c, "provider", body=f"{a.provider} used for {a.purpose}" + (f" by {a.who}" if a.who else "") + (f": {a.detail}" if a.detail else ""))
        return
    if a.action == "workforce":
        if not a.provider or a.purpose not in ("on", "off"):
            B.die("bl provider workforce PROVIDER on|off")
        with B.tx(c):
            w = B.setting(c, "workforce") or {}
            w[a.provider] = a.purpose == "on"
            c.execute("INSERT OR REPLACE INTO settings VALUES('global','workforce',?)", (json.dumps(w),))
            B.event(c, "provider", body=f"{a.provider} {'joins' if a.purpose == 'on' else 'leaves'} the workforce")
        print("ok")
        return
    if a.action == "stop-at":
        # bl provider stop-at codex 90: ticket work on codex waits once any window reaches 90% (10% left for you)
        if not a.provider or not str(a.purpose or "").isdigit():
            B.die("bl provider stop-at PROVIDER PERCENT (100 = use it all)")
        with B.tx(c):
            m = B.setting(c, "provider_stop_at") or {}
            m[a.provider] = stop_at_of({"stop_at": a.purpose})
            c.execute("INSERT OR REPLACE INTO settings VALUES('global','provider_stop_at',?)", (json.dumps(m),))
        print(f"{a.provider}: ticket work stops at {m[a.provider]}% of any usage window")
        return
    if a.action == "uses":
        q = "SELECT * FROM provider_uses" + (" WHERE provider=?" if a.provider else "") + " ORDER BY id DESC LIMIT 30"
        rows = [dict(r) for r in c.execute(q, (a.provider,) if a.provider else ())]
        B.out(a, rows, "\n".join(f"{r['at']}  {r['provider']:16} {r['purpose']:10} {r['who'] or '':24} {r['detail'] or ''}" for r in rows))
        return


def add_parser(P):
    p = P("provider", cmd_provider)
    p.add_argument("action", choices=["log", "workforce", "uses", "stop-at"])
    p.add_argument("provider", nargs="?")
    p.add_argument("purpose", nargs="?")
    p.add_argument("--who")
    p.add_argument("--detail")
    _account_parser(P)


def _account_parser(P):
    p = P("account", cmd_account)
    p.add_argument("action", nargs="?", default="ls", choices=["ls", "status", "add", "link", "login", "rm", "use", "clear", "pick", "dir", "usage", "details", "order", "stop-at", "limited"])
    p.add_argument("name", nargs="?")
    p.add_argument("value", nargs="?")
    p.add_argument("more", nargs="*", help="order: the rest of the names")
    p.add_argument("--dir")
    p.add_argument("--email")
    p.add_argument("--fast", action="store_true", help="ls without asking claude for each sign-in")
    p.add_argument("--quiet", action="store_true", help="usage: refresh and store, print nothing (the daemon)")
    p.add_argument("--any", action="store_true", help="pick: any account with quota left, whatever the default prefers")
    p.add_argument("--fallback", action="store_true")
    p.add_argument("--no-fallback", action="store_true")
    return p
