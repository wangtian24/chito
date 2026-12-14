"""Claude accounts (CHITO-ACCOUNTS): run backlog work under more than one Claude Code account on this laptop.

Each account is a Claude config dir (CLAUDE_CONFIG_DIR) with its own sign-in. The default account ("main") is ~/.claude;
another one (say "alt", ~/.claude-alt) shares everything with ~/.claude by symlink (projects/, settings, skills, plugins,
hooks, CLAUDE.md) except its sign-in, so transcripts land in one place and chito sees every session either way.

Settings (bl config):
  accounts          global  [{"name": "main", "dir": ""}, {"name": "alt", "dir": "~/.claude-alt"}]  ("" = ~/.claude)
  account           project "auto" (the first account not at its usage limit) | an account name (that one first)
  account_fallback  project true: a named account at its limit falls back to the next one; false: wait for it
  account_quota     global  {name: until}, set when a run hits that account's usage limit

Every place bl starts `claude` calls apply(c, project, env): it picks the account and sets CLAUDE_CONFIG_DIR.
"""
import json
import os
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
}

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
            out.append({"name": a["name"], "dir": a.get("dir") or ""})
    return out or list(DEFAULTS["accounts"])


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


def link_dir(target):
    """Make `target` a second config dir sharing ~/.claude by symlink. Idempotent; never touches a real file there."""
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
    for k in COPIED_KEYS:
        if k in base:
            cur[k] = base[k]
    cj.write_text(json.dumps(cur, indent=2))
    os.chmod(cj, 0o600)
    return made


def cmd_account(a):
    c = B.connect()
    act = a.action
    if act in ("ls", "status"):
        q = quotas(c)
        rows = []
        for i, acct in enumerate(configured(c), 1):
            st = auth_status(acct) if not getattr(a, "fast", False) else {}
            rows.append({"n": i, "name": acct["name"], "dir": dir_of(acct) or str(home_claude()),
                         "loggedIn": st.get("loggedIn"), "email": st.get("email"),
                         "loginExpiresAt": st.get("loginExpiresAt"), "limited_until": q.get(acct["name"])})
        projects = {r["scope"].split(":", 1)[1]: json.loads(r["value"])
                    for r in c.execute("SELECT scope, value FROM settings WHERE key='account' AND scope LIKE 'project:%'")}
        B.out(a, {"accounts": rows, "default": B.setting(c, "account") or "auto",
                  "fallback": bool(B.setting(c, "account_fallback")), "projects": projects},
              "\n".join(f"{r['n']}  {r['name']:8} {('signed in as ' + (r['email'] or '?')) if r['loggedIn'] else 'NOT signed in':40} "
                        f"{r['dir']}{'  LIMITED until ' + r['limited_until'] if r['limited_until'] else ''}" for r in rows)
              + f"\ndefault: {B.setting(c, 'account') or 'auto'}, fallback {'on' if B.setting(c, 'account_fallback') else 'off'}"
              + "".join(f"\n  {p}: {v}" for p, v in sorted(projects.items())))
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
            accts.append({"name": a.name, "dir": d})
            c.execute("INSERT OR REPLACE INTO settings VALUES('global','accounts',?)", (json.dumps(accts),))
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
        if a.name == accts[0]["name"] and not dir_of(accts[0]):
            B.die("the default account stays")
        with B.tx(c):
            c.execute("INSERT OR REPLACE INTO settings VALUES('global','accounts',?)",
                      (json.dumps([x for x in accts if x["name"] != a.name]),))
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
    p.add_argument("action", nargs="?", default="ls", choices=["ls", "status", "add", "link", "login", "rm", "use", "clear", "pick", "dir"])
    p.add_argument("name", nargs="?")
    p.add_argument("value", nargs="?")
    p.add_argument("--dir")
    p.add_argument("--email")
    p.add_argument("--fast", action="store_true", help="ls without asking claude for each sign-in")
    p.add_argument("--fallback", action="store_true")
    p.add_argument("--no-fallback", action="store_true")
    return p
