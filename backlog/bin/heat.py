"""Heat guard (CHITO-52): the daemon watches the laptop's memory, load and disk, and backs off when the machine runs hot.

Levels, from a sample every heat_check_seconds:
  ok    normal work.
  easy  the daemon starts at most heat_easy_parallel normal workers and no side jobs (briefings, TL;DRs, wrap-ups,
        goal checks, bot rolls, orchestrators). Running workers keep going.
  hot   nothing new starts in any lane. With heat_freeze, every daemon worker but the oldest is frozen (SIGSTOP on its
        process group: claude plus the tests it runs) until the machine is calm again, then thawed (SIGCONT).
        With heat_release_on_memory, while macOS reports critical memory pressure the newest worker is stopped and its
        ticket goes back to todo without using an attempt (one every RELEASE_GAP seconds), so macOS doesn't kill a
        random process instead. This Mac has no swap: when memory runs out, something gets killed.

Going up takes two samples in a row (critical memory: one). Coming down goes one level at a time, after
heat_calm_minutes in a row below the current level. Entering hot and recovering from it send one Slack DM
(heat_dm_user, with the bot token named by heat_dm_token from the environment or ~/.extra_secrets), else a
macOS notification. Easy alone sends nothing.

The level and the frozen pids live in the settings table (global heat_state), so a reload or a crash never leaves a
worker stopped: any frozen pid is thawed as soon as the level is no longer hot, and when the daemon exits.

Imported by `bl`, which calls bind(globals()). Stdlib only.
"""
import json
import os
import re
import shutil
import signal
import subprocess
import time
import urllib.request
from pathlib import Path

G = {}  # bl's globals, set by bind()


class _B:
    def __getattr__(self, k):
        return G[k]


B = _B()

DEFAULTS = {
    "heat_guard": True,             # watch memory, load and disk; back off when hot
    "heat_check_seconds": 30,
    "heat_calm_minutes": 5,         # this long below a level before stepping down one
    "heat_load_easy": 2.5,          # 5-minute load average per core
    "heat_load_hot": 5.0,
    "heat_mem_easy_free": 25,       # % of memory free (memory_pressure), and kernel pressure warn/critical
    "heat_mem_hot_free": 12,
    "heat_disk_easy_gb": 30,        # free space on the home volume
    "heat_disk_hot_gb": 10,
    "heat_easy_parallel": 2,        # normal daemon workers while easy
    "heat_freeze": True,            # hot: freeze all daemon workers but the oldest
    "heat_release_on_memory": True, # critical memory pressure: put the newest worker back in the queue
    "heat_dm": True,                # DM when it pauses and when it is back (else a macOS notification)
    "heat_dm_user": "",             # Slack user id to DM
    "heat_dm_token": "TSUKI_SLACK_BOT_USER_TOKEN",   # env var (or ~/.extra_secrets entry) holding the bot token
    "heat_state": {},               # managed by the daemon
}
LEVELS = ("ok", "easy", "hot")
RELEASE_GAP = 120                   # seconds between two memory releases
DM_GAP = 1800                       # a second "hot" DM within this is skipped (and so is its recovery DM)
TICK = {"last": 0.0, "up": 0}


def bind(g):
    global G
    G = g


def _run(args, timeout=5):
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:
        return ""


# ---------------------------------------------------------------- sampling
def sample():
    """What the machine looks like now. Missing values are None (another OS, a probe that failed)."""
    s = {"at": int(time.time()), "ncpu": os.cpu_count() or 1}
    try:
        s["load1"], s["load5"], _ = os.getloadavg()
    except OSError:
        s["load1"] = s["load5"] = None
    lvl = _run(["sysctl", "-n", "kern.memorystatus_vm_pressure_level"]).strip()
    s["pressure"] = int(lvl) if lvl.isdigit() else None          # 1 normal, 2 warn, 4 critical
    m = re.search(r"free percentage:\s*(\d+)%", _run(["memory_pressure", "-Q"]))
    s["mem_free"] = int(m.group(1)) if m else None
    sw = re.search(r"used = ([\d.]+)M", _run(["sysctl", "-n", "vm.swapusage"]))
    s["swap_mb"] = float(sw.group(1)) if sw else None
    try:
        s["disk_gb"] = round(shutil.disk_usage(Path.home()).free / 1e9, 1)
    except OSError:
        s["disk_gb"] = None
    return s


def judge(s, cfg):
    """(level, reasons) for one sample. cfg: the heat_* settings."""
    hot, easy = [], []
    per = s["load5"] / s["ncpu"] if s.get("load5") is not None else None
    if s.get("pressure") == 4:
        hot.append("memory critical")
    elif s.get("pressure") == 2:
        easy.append("memory pressure")
    mf = s.get("mem_free")
    if mf is not None:
        (hot if mf < cfg["heat_mem_hot_free"] else easy if mf < cfg["heat_mem_easy_free"] else []).append(f"memory {mf}% free")
    if per is not None:
        (hot if per >= cfg["heat_load_hot"] else easy if per >= cfg["heat_load_easy"] else []).append(f"load {per:.1f}/core")
    dg = s.get("disk_gb")
    if dg is not None:
        (hot if dg < cfg["heat_disk_hot_gb"] else easy if dg < cfg["heat_disk_easy_gb"] else []).append(f"disk {dg:.0f} GB free")
    if hot:
        return "hot", hot + easy
    return ("easy", easy) if easy else ("ok", [])


def step(st, raw, reasons, s, cfg, now):
    """Next state from the stored one and this sample's raw level: up after two samples (critical memory: at once),
    down one level after heat_calm_minutes below. Pure; returns (state, changed_from or None)."""
    st = {"level": "ok", "since": now, "reasons": [], "frozen": {}, "calm_since": None, "up_count": 0, **(st or {})}
    cur, r = LEVELS.index(st["level"]), LEVELS.index(raw)
    prev = st["level"]
    if r > cur:
        st["up_count"] = st.get("up_count", 0) + 1
        st["calm_since"] = None
        if st["up_count"] >= 2 or "memory critical" in reasons:
            st.update(level=raw, since=now, reasons=reasons, up_count=0)
    elif r < cur:
        st["up_count"] = 0
        st["calm_since"] = st.get("calm_since") or now
        if now - st["calm_since"] >= 60 * cfg["heat_calm_minutes"]:
            st.update(level=LEVELS[cur - 1], since=now, reasons=reasons, calm_since=None)
    else:
        st.update(up_count=0, calm_since=None, reasons=reasons)
    st["sample"] = {k: s.get(k) for k in ("load1", "load5", "ncpu", "pressure", "mem_free", "swap_mb", "disk_gb")}
    return st, (prev if st["level"] != prev else None)


# ---------------------------------------------------------------- state
def cfg_of(c):
    return {k: B.setting(c, k) for k in DEFAULTS}


def state(c):
    return B.setting(c, "heat_state") or {}


def level(c):
    """The current level: what spawning() and the slot cap go by. Off: always ok."""
    if not B.setting(c, "heat_guard"):
        return "ok"
    return state(c).get("level", "ok")


def save(c, st):
    with B.tx(c):
        c.execute("INSERT OR REPLACE INTO settings VALUES('global','heat_state',?)", (json.dumps(st),))


def memory_critical(c):
    """A worker that dies now was most likely killed by macOS for memory: don't count it as a failed attempt."""
    st = state(c)
    return (bool(B.setting(c, "heat_guard")) and st.get("level") == "hot"
            and ("memory critical" in st.get("reasons", []) or (st.get("sample") or {}).get("pressure") == 4))


def frozen(c, pid):
    """Is this worker frozen by the heat guard? (collect_children skips its time limit)"""
    return str(pid) in (state(c).get("frozen") or {})


# ---------------------------------------------------------------- acting
def _signal(pid, sig):
    try:
        os.killpg(pid, sig)
        return True
    except (ProcessLookupError, PermissionError):
        try:
            os.kill(pid, sig)
            return True
        except Exception:
            return False


def thaw_all(st):
    for pid in list((st.get("frozen") or {}).keys()):
        _signal(int(pid), signal.SIGCONT)
    st["frozen"] = {}


def hogs(n=3):
    """The biggest CPU users by command name, e.g. 'node ×13 1020% 6.1 GB'."""
    agg = {}
    for line in _run(["ps", "-Aco", "pcpu=,rss=,comm="]).splitlines():
        p = line.split(None, 2)
        if len(p) < 3:
            continue
        try:
            cpu, rss = float(p[0]), int(p[1])
        except ValueError:
            continue
        a = agg.setdefault(p[2].strip(), [0, 0.0, 0])
        a[0] += 1; a[1] += cpu; a[2] += rss
    top = sorted(agg.items(), key=lambda kv: -kv[1][1])[:n]
    return [f"{name}{' ×' + str(k) if k > 1 else ''} {cpu:.0f}% {rss / 1048576:.1f} GB" for name, (k, cpu, rss) in top]


def _token(name):
    if os.environ.get(name):
        return os.environ[name]
    try:
        for line in (Path.home() / ".extra_secrets").read_text().splitlines():
            m = re.match(rf"\s*(?:export\s+)?{re.escape(name)}=['\"]?([^'\"\s]+)", line)
            if m:
                return m.group(1)
    except OSError:
        pass
    return ""


def tell(c, msg):
    """One DM to the owner; a macOS notification when Slack is off or fails."""
    print(f"[{B.now()}] heat: {msg}", flush=True)
    user, tok = B.setting(c, "heat_dm_user"), _token(B.setting(c, "heat_dm_token") or "")
    if B.setting(c, "heat_dm") and user and tok:
        try:
            req = urllib.request.Request("https://slack.com/api/chat.postMessage", method="POST",
                                         data=json.dumps({"channel": user, "text": msg, "unfurl_links": False}).encode(),
                                         headers={"authorization": f"Bearer {tok}", "content-type": "application/json; charset=utf-8"})
            with urllib.request.urlopen(req, timeout=15) as r:
                if json.loads(r.read()).get("ok"):
                    return
        except Exception as e:
            print(f"[{B.now()}] heat: Slack DM failed: {e}", flush=True)
    script = 'on run argv\ndisplay notification (item 1 of argv) with title "Backlog: heat guard"\nend run'
    subprocess.Popen(["osascript", "-e", script, msg[:200]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _workers(children):
    """Daemon workers, oldest first: [(key, Popen, t0)]."""
    return sorted(((k, v[0], v[2]) for k, v in children.items()), key=lambda x: x[2])


def daemon_tick(c, children, me, force=False):
    """Sample, move the level, freeze/thaw/release workers, tell the owner. children: key -> (Popen, agent, t0, logfile)."""
    nowm = time.monotonic()
    if not force and nowm - TICK["last"] < (B.setting(c, "heat_check_seconds") or 30):
        return None
    TICK["last"] = nowm
    st = state(c)
    now = int(time.time())
    if not B.setting(c, "heat_guard"):
        if st.get("frozen") or st.get("level", "ok") != "ok":
            st.update(level="ok", since=now, reasons=[])
            _shift_and_thaw(st, children, now, thaw=True)
            save(c, st)
        return None
    cfg = cfg_of(c)
    s = sample()
    raw, reasons = judge(s, cfg)
    st, was = step(st, raw, reasons, s, cfg, now)
    try:
        return _act(c, st, was, s, cfg, children, me, now)
    finally:
        save(c, st)   # frozen pids are recorded even when acting fails halfway


def _shift_and_thaw(st, children, now, thaw):
    """Frozen time doesn't count toward a worker's time limit: move its start forward by the time since the last tick.
    thaw: SIGCONT everything frozen."""
    fz = st.get("frozen") or {}
    for k, v in list(children.items()):
        f = fz.get(str(v[0].pid))
        if f:
            children[k] = (v[0], v[1], v[2] + max(0, now - f["at"]), v[3])
            f["at"] = now
    if thaw and fz:
        print(f"[{B.now()}] heat: thawed {', '.join(f['key'] for f in fz.values())}", flush=True)
        thaw_all(st)


def _act(c, st, was, s, cfg, children, me, now):
    lvl = st["level"]
    if was is not None:
        with B.tx(c):
            B.event(c, "heat", body=f"{was} → {lvl}: {', '.join(st['reasons']) or 'calm'}", actor=me, data={"from": was, "to": lvl, **st["sample"]})
    st.setdefault("frozen", {})
    # thaw anything frozen once the level is no longer hot (also after a reload or crash); while hot, keep the clock fair
    _shift_and_thaw(st, children, now, thaw=lvl != "hot")
    ws = [w for w in _workers(children) if w[1].poll() is None]
    # freeze all but the oldest live worker; the one left running is never a frozen one
    if lvl == "hot" and cfg["heat_freeze"] and ws:
        k0, p0, _ = ws[0]
        if st["frozen"].pop(str(p0.pid), None):
            _signal(p0.pid, signal.SIGCONT)
            print(f"[{B.now()}] heat: {k0} is now the oldest worker: thawed it", flush=True)
        for k, pr, _t0 in ws[1:]:
            if str(pr.pid) not in st["frozen"] and _signal(pr.pid, signal.SIGSTOP):
                st["frozen"][str(pr.pid)] = {"key": k, "at": now}
        save(c, st)
    # release on critical memory: the newest running worker, one per RELEASE_GAP
    released = None
    if (lvl == "hot" and cfg["heat_release_on_memory"] and s.get("pressure") == 4 and len(ws) > 1
            and now - (st.get("released_at") or 0) >= RELEASE_GAP):
        k, pr, _t0 = ws[-1]
        _signal(pr.pid, signal.SIGCONT)
        _signal(pr.pid, signal.SIGTERM)
        st["frozen"].pop(str(pr.pid), None)
        with B.tx(c):
            t = B.ticket(c, k)
            if t and t["state"] == "in_progress" and t["claimed_by"] == children[k][1]:
                B.release_ticket(c, t, "heat guard: machine out of memory; back in the queue", count_failure=False, actor=me)
        st["released_at"] = now
        released = k
    # tell the owner: entering hot, a release, recovering from a hot they were told about
    if was is not None and lvl == "hot" and now - (st.get("dm_at") or 0) >= DM_GAP:
        st["dm_at"], st["dm_hot"] = now, True
        froze = [v["key"] for v in st["frozen"].values()]
        tell(c, f":fire: Laptop is running hot ({', '.join(st['reasons'])}). Backlog daemon paused: nothing new starts"
                + (f"; froze {', '.join(froze)}" if froze else "") + (f"; kept {ws[0][0]} going" if ws else "")
                + f".\nTop: {'; '.join(hogs())}\nI'll resume after {cfg['heat_calm_minutes']} calm minutes.")
    if released:
        tell(c, f":warning: Memory critical: stopped {released} and put it back in the queue (no attempt used).")
    if was == "hot" and st.get("dm_hot"):
        st["dm_hot"] = False
        mins = max(1, (now - (st.get("dm_at") or now)) // 60)
        tell(c, f":white_check_mark: Calm again after ~{mins} min ({', '.join(st['reasons']) or 'all normal'}). "
                f"Daemon back in {'easy mode (fewer workers) for now' if lvl == 'easy' else 'full swing'}.")
    return st


def on_exit(c):
    """The daemon is stopping: never leave a worker frozen."""
    st = state(c)
    if st.get("frozen"):
        thaw_all(st)
        save(c, st)


def summary(c):
    """For bl daemon status / chito: {level, since, reasons, frozen, sample, guard}."""
    st = state(c)
    return {"guard": bool(B.setting(c, "heat_guard")), "level": level(c), "since": st.get("since"),
            "reasons": st.get("reasons", []), "frozen": [v["key"] for v in (st.get("frozen") or {}).values()],
            "sample": st.get("sample")}


def cmd(c, a):
    """bl heat: the machine now, the level the daemon is at, and the thresholds."""
    s = sample()
    cfg = cfg_of(c)
    raw, reasons = judge(s, cfg)
    out = {**summary(c), "now": {"level": raw, "reasons": reasons, **s}, "hogs": hogs(5),
           "settings": {k: v for k, v in cfg.items() if k != "heat_state"}}
    if a.json:
        print(json.dumps(out, indent=1)); return
    sm = out
    per = f"{s['load5'] / s['ncpu']:.1f}" if s.get("load5") is not None else "?"
    print(f"heat guard {'on' if sm['guard'] else 'OFF'} · daemon at {sm['level'].upper()}"
          + (f" ({', '.join(sm['reasons'])})" if sm["reasons"] else "")
          + (f" · frozen: {', '.join(sm['frozen'])}" if sm["frozen"] else ""))
    print(f"now: {raw}{' (' + ', '.join(reasons) + ')' if reasons else ''} · load {per}/core over 5 min ({s['ncpu']} cores) · "
          f"memory {s.get('mem_free')}% free, pressure {({1: 'normal', 2: 'warn', 4: 'critical'}).get(s.get('pressure'), '?')}, "
          f"swap {s.get('swap_mb')} MB · disk {s.get('disk_gb')} GB free")
    print("top: " + "; ".join(out["hogs"]))
    print(f"easy at load {cfg['heat_load_easy']}/core, memory <{cfg['heat_mem_easy_free']}% or pressure warn, disk <{cfg['heat_disk_easy_gb']} GB"
          f" → {cfg['heat_easy_parallel']} workers, no side jobs")
    print(f"hot  at load {cfg['heat_load_hot']}/core, memory <{cfg['heat_mem_hot_free']}% or pressure critical, disk <{cfg['heat_disk_hot_gb']} GB"
          f" → nothing new{', freeze all but the oldest' if cfg['heat_freeze'] else ''}"
          f"{', release the newest on critical memory' if cfg['heat_release_on_memory'] else ''}")
    print(f"DM: {'to ' + cfg['heat_dm_user'] if cfg['heat_dm'] and cfg['heat_dm_user'] else 'macOS notification'} · "
          f"bl config global heat_guard false to turn it off")
