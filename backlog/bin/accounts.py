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
}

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
    names = [a["name"] for a in configured(c)]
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


def limited_until(c, project=None):
    """When every account this project may use is at its limit: the earliest reset. Else None."""
    q = quotas(c)
    # no project (the daemon's own gate, bots): pause only when every account is limited, whatever the default prefers
    cand = candidates(c, project) if project else [x["name"] for x in configured(c)]
    if cand and all(n in q for n in cand):
        return min(q[n] for n in cand)
    return None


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
    with B.tx(c):
        c.execute("INSERT OR REPLACE INTO settings VALUES('global','account_usage',?)", (json.dumps(snaps),))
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
    emails = [r["email"] for r in rows if r["email"]]
    for r in rows:
        r["duplicate_of"] = next((x["name"] for x in rows if x is not r and r["email"] and x["email"] == r["email"]), None)
    return {"accounts": rows, "default": gpref, "fallback": bool(B.setting(c, "account_fallback")), "next": nxt,
            "usage_minutes": B.setting(c, "account_usage_minutes"), "logins": len(set(emails))}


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
    if act == "pick":
        # for chito and scripts: which account a project's next claude run uses, and its env
        name = pick(c, a.name) or candidates(c, a.name)[0]
        acct = find(c, name)
        B.out(a, {"name": name, "dir": dir_of(acct), "limited_until": limited_until(c, a.name),
                  "resume_flags": resume_flags(c)}, f"{name} {dir_of(acct) or ''}".strip())
        return
    B.die(f"unknown account action {act}")


def add_parser(P):
    p = P("account", cmd_account)
    p.add_argument("action", nargs="?", default="ls", choices=["ls", "status", "add", "link", "login", "rm", "use", "clear", "pick", "dir", "usage", "details", "order", "stop-at"])
    p.add_argument("name", nargs="?")
    p.add_argument("value", nargs="?")
    p.add_argument("more", nargs="*", help="order: the rest of the names")
    p.add_argument("--dir")
    p.add_argument("--email")
    p.add_argument("--fast", action="store_true", help="ls without asking claude for each sign-in")
    p.add_argument("--quiet", action="store_true", help="usage: refresh and store, print nothing (the daemon)")
    p.add_argument("--fallback", action="store_true")
    p.add_argument("--no-fallback", action="store_true")
    return p
