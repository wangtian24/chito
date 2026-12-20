// Backlog: a read-only view of the local `bl` ticket database (SQLite).
// Point CHITO_BACKLOG_DB (or BL_DB) at it; default ~/.backlog/backlog.db (BL_HOME).
// Sessions are linked to tickets two ways: events carry the Claude Code
// session id that wrote them, and orchestrator workers start with the
// prompt "# Backlog ticket KEY: …".
import fs from 'node:fs';
import path from 'node:path';
import { HOME, scan } from './index.js';
import { costOf, mergeUsage } from './pricing.js';
import { ANSWER_ACTIVE } from './answers.js';

export const BACKLOG_DB = process.env.CHITO_BACKLOG_DB || process.env.BL_DB || path.join(process.env.BL_HOME || path.join(HOME, '.backlog'), 'backlog.db');

let DatabaseSync = null;
async function sqlite() {
  if (DatabaseSync) return DatabaseSync;
  // node:sqlite is still flagged experimental; keep its one-time warning out of the log.
  const emit = process.emitWarning;
  process.emitWarning = (w, ...rest) => (String(w).includes('SQLite') ? undefined : emit.call(process, w, ...rest));
  try { ({ DatabaseSync } = await import('node:sqlite')); } finally { process.emitWarning = emit; }
  return DatabaseSync;
}

function open() {
  if (!fs.existsSync(BACKLOG_DB)) return null;
  const db = new DatabaseSync(BACKLOG_DB, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 3000');
  return db;
}

const json = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
// Where the session list comes from: the index (scan) in the server, a mirror of it in the summary's worker thread
// (lib/backlog-worker.js, CHITO-23), which builds the board's big summary off the server's event loop.
let sessions = scan;
export function useSessions(fn) { sessions = fn; }
const PROMPT_RE = /^# Backlog ticket (\S+?):/m;

const hasCol = (db, t, c) => hasColumn(db, t, c);
function hasColumn(db, table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(r => r.name === col);
}

// Moved tickets (bl move-project): old key -> current key. Empty when nothing was ever moved.
function aliasMap(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ticket_aliases'").get()) return new Map();
  return new Map(db.prepare('SELECT old_key, new_key FROM ticket_aliases').all().map(r => [r.old_key, r.new_key]));
}

// The current key of a moved ticket, or null (chito redirects /projects/P/OLD to it).
export async function ticketAlias(key) {
  await sqlite();
  const db = open();
  if (!db) return null;
  try {
    const k = String(key || '').toUpperCase();
    if (db.prepare('SELECT 1 FROM tickets WHERE key = ?').get(k)) return null;
    const to = aliasMap(db).get(k);
    return to ? { key: to, project: db.prepare('SELECT project FROM tickets WHERE key = ?').get(to)?.project || null } : null;
  } finally { db.close(); }
}

// Ticket clusters (bl cluster): a child is worked by its root's session, so work on it counts as the root's.
const rootsOf = db => new Map(db.prepare("SELECT t.key, t.parent FROM tickets t JOIN tickets r ON r.key = t.parent WHERE coalesce(t.parent, '') != ''").all().map(r => [r.key, r.parent]));

// ticketKey -> Map(sessionId -> role)
function sessionLinks(db) {
  const links = new Map();
  const add = (key, id, role) => {
    if (!key || !id) return;
    let m = links.get(key);
    if (!m) { m = new Map(); links.set(key, m); }
    const prev = m.get(id);
    // 'worker' beats 'created' beats 'touched'
    const rank = { worker: 3, created: 2, touched: 1 };
    if (!prev || rank[role] > rank[prev]) m.set(id, role);
  };
  if (hasColumn(db, 'events', 'session_id')) {
    for (const e of db.prepare("SELECT ticket, kind, session_id FROM events WHERE ticket IS NOT NULL AND session_id IS NOT NULL").all()) {
      add(e.ticket, e.session_id, e.kind === 'created' ? 'created' : ['claim', 'state', 'comment'].includes(e.kind) ? 'worker' : 'touched');
    }
  }
  for (const s of sessions()) {
    const m = s.firstPrompt && s.firstPrompt.match(PROMPT_RE);
    if (m) add(m[1], s.id, 'worker');
  }
  for (const [from, to] of aliasMap(db)) {   // a worker prompt still names the key the ticket had then
    const m = links.get(from);
    if (m) { for (const [id, role] of m) add(to, id, role); links.delete(from); }
  }
  return links;
}

function sessionInfo(ids) {
  const by = new Map(sessions().map(s => [s.id, s]));
  return ids.map(id => {
    const s = by.get(id);
    return s ? { id, source: s.source || 'claude', title: s.title, lastTime: s.lastTime, startTime: s.startTime, agent: s.agent, prLinks: s.prLinks || [] } : { id, title: null, missing: true };
  });
}

export async function backlogSummary() {
  await sqlite();
  const db = open();
  if (!db) return { available: false, db: BACKLOG_DB };
  try {
    const projects = db.prepare('SELECT * FROM projects ORDER BY key').all().map(p => ({ ...p, meta: json(p.meta, {}) }));
    const tickets = db.prepare(`SELECT id, key, project, title, state, priority, estimate, labels, assignee, doc_slug, parent,
      locks, attempts, max_attempts, claimed_by, lease_until, result, meta, created, updated, started, finished,
      ${hasCol(db, 'tickets', 'milestone') ? 'milestone' : 'NULL AS milestone'} FROM tickets ORDER BY project, priority, id`).all()
      .map(t => ({ ...t, labels: json(t.labels, []), locks: json(t.locks, []), meta: json(t.meta, {}) }));
    const deps = db.prepare('SELECT ticket, blocker FROM deps').all();
    const settings = db.prepare('SELECT scope, key, value FROM settings').all().map(s => ({ ...s, value: json(s.value, s.value) }));
    const runs = db.prepare("SELECT * FROM runs WHERE status = 'running' OR ended > datetime('now', '-1 day') ORDER BY id DESC").all();
    for (const r of runs) {
      if (r.status === 'running') { try { process.kill(r.pid, 0); r.alive = true; } catch (e) { r.alive = e.code !== 'ESRCH'; } }
    }
    // Daemon status + the latest spawn (model, log) of every in-flight ticket.
    const dRun = db.prepare("SELECT * FROM runs WHERE kind = 'daemon' ORDER BY id DESC LIMIT 1").get();
    let daemon = null;
    if (dRun) {
      let alive = false;
      if (dRun.status === 'running') { try { process.kill(dRun.pid, 0); alive = true; } catch (e) { alive = e.code !== 'ESRCH'; } }
      const en = db.prepare("SELECT value FROM settings WHERE scope = 'global' AND key = 'daemon_enabled'").get();
      const today = new Date().toISOString().slice(0, 10) + 'T00:00:00Z';
      daemon = { pid: dRun.pid, alive, heartbeat: dRun.heartbeat, started: dRun.started, enabled: en ? json(en.value, true) !== false : true,
        runsToday: db.prepare("SELECT count(*) n FROM events WHERE kind = 'claim' AND actor LIKE 'daemon:%' AND at >= ? AND coalesce(json_extract(data, '$.lane'), '') != 'schedule'").get(today).n };   // schedule-lane runs are outside the daily cap (CHITO-41)
    }
    const activeUntil = value => value && value > new Date().toISOString().replace(/\.\d+Z$/, 'Z') ? value : null;
    let globalQuota = null;
    {
      const q = db.prepare("SELECT value FROM settings WHERE scope = 'global' AND key = 'quota_until'").get();
      globalQuota = activeUntil(q ? json(q.value, '') : '');
      const last = db.prepare("SELECT body, at, ticket FROM events WHERE kind = 'quota' ORDER BY id DESC LIMIT 1").get();
      const providers = Object.fromEntries(['codex', 'pi'].flatMap(name => {
        const row = settings.find(s => s.scope === 'global' && s.key === `worker_limit_${name}`);
        const until = activeUntil(row?.value);
        return until ? [[name, until]] : [];
      }));
      if (daemon) daemon.quota = { until: globalQuota, last: last || null, providers };
    }
    for (const p of projects) {
      const q = db.prepare("SELECT value FROM settings WHERE scope = ? AND key = 'quota_until'").get(`project:${p.key}`);
      const projectQuota = activeUntil(q ? json(q.value, '') : '');
      const until = projectQuota && projectQuota > (globalQuota || '') ? projectQuota : globalQuota;
      p.quota = until ? { until, scope: until === projectQuota ? 'project' : 'global' } : null;
    }
    const spawns = new Map(db.prepare(`SELECT e.ticket, e.data, e.at FROM events e JOIN tickets t ON t.key = e.ticket
      WHERE t.state = 'in_progress' AND e.kind = 'spawn' ORDER BY e.id`).all().map(e => [e.ticket, { ...json(e.data, {}), at: e.at }]));
    for (const t of tickets) if (spawns.has(t.key)) t.spawn = spawns.get(t.key);
    // The current run's start: the newest claim or spawn (as in longruns.py), so a session that claims a ticket a worker ran before starts at 0.
    const runStart = new Map(db.prepare(`SELECT e.ticket, MAX(e.id), e.at FROM events e JOIN tickets t ON t.key = e.ticket
      WHERE t.state = 'in_progress' AND t.claimed_by IS NOT NULL AND e.kind IN ('claim', 'spawn') GROUP BY e.ticket`).all().map(e => [e.ticket, e.at]));
    for (const t of tickets) if (runStart.has(t.key)) t.run_since = runStart.get(t.key);
    // When each ticket last changed state (created, claimed, or a state event); the board's Updated column shows it for open tickets.
    const changed = new Map(db.prepare(`SELECT ticket, MAX(at) at FROM events WHERE ticket IS NOT NULL AND kind IN ('created', 'claim', 'state') GROUP BY ticket`).all().map(e => [e.ticket, e.at]));
    for (const t of tickets) t.changed = changed.get(t.key) || null;
    const links = sessionLinks(db);
    const allIds = [...new Set([...links.values()].flatMap(m => [...m.keys()]))];
    const info = new Map(sessionInfo(allIds).map(s => [s.id, s]));
    for (const t of tickets) {
      const m = links.get(t.key);
      t.sessions = m ? [...m].map(([id, role]) => ({ ...info.get(id), role })).sort((a, b) => ((b.lastTime || '') > (a.lastTime || '') ? 1 : -1)) : [];
    }
    // Milestones (optional table).
    let milestones = [];
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'milestones'").get()) {
      milestones = db.prepare('SELECT * FROM milestones ORDER BY project, seq, id').all().map(m => ({ ...m, showcases: json(m.showcases, []) }));
    }
    // Who is executing each project right now: a live orchestrator (and the session that launched it),
    // the owning session, or the daemon queue.
    const allSessions = sessions();
    const byPrefix = owner => { const pre = owner.slice(3); return allSessions.find(s => s.id.startsWith(pre)); };
    for (const p of projects) {
      const ex = { kind: p.executor === 'daemon' ? 'daemon' : 'session', runs: [], owner: null };
      for (const r of runs.filter(r => r.project === p.key && r.status === 'running' && r.alive)) {
        const ev = db.prepare("SELECT data FROM events WHERE kind = 'run' AND project = ? AND body LIKE ? ORDER BY id DESC LIMIT 1").get(p.key, `run ${r.id} started%`);
        const sid = ev ? json(ev.data, {}).launcher_session : null;
        const s = sid && allSessions.find(x => x.id === sid);
        ex.runs.push({ id: r.id, pid: r.pid, started: r.started, heartbeat: r.heartbeat,
          session: s ? { id: s.id, title: s.title, lastTime: s.lastTime } : sid ? { id: sid, title: null } : null });
      }
      if (p.owner && p.owner.startsWith('cc:')) {
        const s = byPrefix(p.owner);
        ex.owner = { agent: p.owner, heartbeat: p.owner_heartbeat, session: s ? { id: s.id, title: s.title, lastTime: s.lastTime } : null };
      } else if (p.owner) ex.owner = { agent: p.owner, heartbeat: p.owner_heartbeat, session: null };
      ex.workers = tickets.filter(t => t.project === p.key && t.state === 'in_progress').map(t => ({ key: t.key, by: t.claimed_by }));
      p.execution = ex;
    }
    // Usage: a session linked (as worker) to exactly one ticket counts toward that ticket. Sessions shared by
    // several tickets (an orchestrator running subagents) and orchestrator sessions count toward the project.
    const metaById = new Map(allSessions.map(s => [s.id, s]));
    const roots = rootsOf(db);
    const sessTickets = new Map();
    for (const t of tickets) for (const s of t.sessions) if (s.role === 'worker') {
      if (!sessTickets.has(s.id)) sessTickets.set(s.id, new Set());
      sessTickets.get(s.id).add(roots.get(t.key) || t.key);   // a cluster is one unit of work: its root's session is dedicated to it
    }
    const sessUsage = id => { const m = metaById.get(id); return m ? mergeUsage(m.usage, m.subUsage) : {}; };
    for (const t of tickets) {
      t.prs = ticketPrs(t, id => sessTickets.get(id)?.size === 1);
      for (const s of t.sessions) { delete s.prLinks; s.own = ownSession(s, sessTickets.get(s.id)?.size); }
    }
    // A root's sessions, PRs and usage include its children's; a child has no usage of its own (it would count twice).
    const byRoot = new Map();
    for (const t of tickets) if (roots.has(t.key)) { const r = roots.get(t.key); if (!byRoot.has(r)) byRoot.set(r, []); byRoot.get(r).push(t); }
    for (const t of tickets) {
      const kids = byRoot.get(t.key) || [];
      t.prs = mergePrs(t, ...kids);
      const own = roots.has(t.key) ? [] : [...new Map([t, ...kids].flatMap(x => x.sessions).map(s => [`${s.id} ${s.role}`, s])).values()]
        .filter(s => s.role === 'worker' && sessTickets.get(s.id)?.size === 1);
      t.usage = own.length ? summarize(mergeUsage(...own.map(s => sessUsage(s.id)))) : null;
      if (t.usage) { t.usage.sessions = own.length; t.usage.ms = own.reduce((n, s) => n + (metaById.get(s.id)?.activeMs || 0), 0); }
    }
    const ORCH_RE = /^# Backlog orchestrator for (\S+?):/;
    const ovIds = new Set(), ovExec = new Set(), ovShared = new Set();   // the overall line on /projects
    for (const p of projects) {
      const ids = new Set();
      for (const t of tickets) if (t.project === p.key) for (const s of t.sessions) if (s.role === 'worker') ids.add(s.id);
      const orch = allSessions.filter(s => s.firstPrompt && (s.firstPrompt.match(ORCH_RE) || [])[1] === p.key);
      for (const s of orch) ids.add(s.id);
      const orchIds = new Set(orch.map(s => s.id));   // an orchestrator stays orchestration even if it touched one ticket
      const shared = [...ids].filter(id => orchIds.has(id) || (sessTickets.get(id)?.size || 0) !== 1);
      p.usage = ids.size ? summarize(mergeUsage(...[...ids].map(sessUsage))) : null;
      if (p.usage) p.usage.ms = [...ids].reduce((n, id) => n + (metaById.get(id)?.activeMs || 0), 0);
      const msOf = list => list.reduce((n, id) => n + (metaById.get(id)?.activeMs || 0), 0);
      p.sharedUsage = shared.length ? summarize(mergeUsage(...shared.map(sessUsage))) : null;
      if (p.sharedUsage) p.sharedUsage.ms = msOf(shared);
      // Execution: sessions dedicated to one ticket (the rest of the total).
      const exec = [...ids].filter(id => !orchIds.has(id) && sessTickets.get(id)?.size === 1);
      p.execUsage = exec.length ? summarize(mergeUsage(...exec.map(sessUsage))) : null;
      if (p.execUsage) p.execUsage.ms = msOf(exec);
      for (const id of ids) ovIds.add(id);
      for (const id of exec) ovExec.add(id);
      for (const id of shared) ovShared.add(id);
      p.orchSessions = orch.sort((a, b) => (b.lastTime || '') > (a.lastTime || '') ? 1 : -1).slice(0, 5)
        .map(s => ({ id: s.id, title: s.title, lastTime: s.lastTime, startTime: s.startTime }));
      if (p.execution) {
        p.execution.orchestrator = p.owner && p.owner.startsWith('orchs:') && p.orchSessions[0] ? p.orchSessions[0] : null;
      }
    }
    const usageOf = set => {
      if (!set.size) return null;
      const u = summarize([...set].reduce((acc, id) => mergeUsage(acc, sessUsage(id)), {}));   // no spread: a long history would pass the argument limit
      u.ms = [...set].reduce((n, id) => n + (metaById.get(id)?.activeMs || 0), 0);
      return u;
    };
    // A session in two projects' sets counts once overall; one that is execution in one project and orchestration in another counts as orchestration.
    for (const id of ovShared) ovExec.delete(id);
    const overall = { all: true, usage: usageOf(ovIds), execUsage: usageOf(ovExec), sharedUsage: usageOf(ovShared) };
    // The project area (bl memo / say / touching): live notes; touching only while its ticket is in flight.
    let notes = [];
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notes'").get()) {
      const since = new Date(Date.now() - 7 * 864e5).toISOString().replace(/\.\d+Z$/, 'Z');
      notes = db.prepare(`SELECT n.* FROM notes n LEFT JOIN tickets t ON t.key = n.ticket WHERE n.archived IS NULL AND
        (n.kind = 'memory' OR (n.kind = 'msg' AND n.created >= ?) OR (n.kind = 'touching' AND t.state = 'in_progress')) ORDER BY n.id DESC`).all(since);
      const touch = new Map(notes.filter(n => n.kind === 'touching').map(n => [n.ticket, n.body]));
      for (const t of tickets) if (touch.has(t.key)) t.touching = touch.get(t.key);
    }
    // Schedules (bl schedule): a cron + spec, each with its own run project; a run's report text stays out of this
    // summary (the board polls it) and comes with the ticket itself (/api/backlog/ticket/KEY).
    let schedules = [];
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schedules'").get()) {
      schedules = db.prepare('SELECT * FROM schedules ORDER BY name COLLATE NOCASE').all().map(s => ({ ...s, meta: json(s.meta, {}) }));
      const model = new Map(settings.filter(x => x.key === 'model' && x.scope.startsWith('project:')).map(x => [x.scope.slice(8), x.value]));
      for (const s of schedules) {
        const p = projects.find(x => x.key === s.key);
        s.repo = p?.repo || null; s.model = model.get(s.key) || null; s.status = p?.status || null;
      }
    }
    // Goal checker (bl goal, CHITO-18): the nudge budget over its rolling window, the same numbers as `bl goal status`.
    let goal = null;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'goal_checks'").get()) {
      const g = k => { const r = settings.find(x => x.scope === 'global' && x.key === k); return r ? r.value : undefined; };
      const hours = Number(g('goal_nudge_window_hours') ?? 48), rate = Number(g('goal_nudge_rate') ?? 0.2);
      const since = new Date(Date.now() - hours * 3600e3).toISOString().replace(/\.\d+Z$/, 'Z');
      const finished = db.prepare("SELECT count(*) n FROM tickets WHERE state = 'done' AND parent IS NULL AND finished >= ?").get(since).n;
      const nudges = db.prepare("SELECT count(*) n FROM goal_checks WHERE action IN ('nudged', 'nudge-pending') AND at >= ?").get(since).n;
      const ch = db.prepare("SELECT count(*) n, sum(verdict = 'unmet') f FROM goal_checks WHERE at >= ? AND mode <> 'baseline'").get(since);
      const allowed = Math.floor(rate * finished + 1e-9);
      goal = { mode: g('goal_check') ?? 'shadow', hours, rate, finished, nudges, allowed, left: Math.max(0, allowed - nudges), checks: ch.n, flagged: ch.f || 0 };
    }
    // How the owner's answers fared over 7 days (the same numbers as `bl answers`).
    const answers = { days: 7, sent: 0, retried: 0, queued: 0, handled: 0, parked: 0, returned: 0 };
    for (const r of db.prepare("SELECT json_extract(data, '$.what') w, count(*) n FROM events WHERE kind = 'answer' AND at >= ? GROUP BY w")
      .all(new Date(Date.now() - 7 * 864e5).toISOString().replace(/\.\d+Z$/, 'Z'))) if (r.w in answers) answers[r.w] = r.n;
    for (const t of tickets) {
      const o = t.meta.output;
      if (o && typeof o.md === 'string') { t.meta.output = { ...o, md: undefined, hasMd: true, mdHead: o.md.slice(0, 600) }; }
    }
    return { available: true, db: BACKLOG_DB, projects, tickets, deps, settings, runs, daemon, milestones, notes, schedules, goal, answers, overall, now: new Date().toISOString() };
  } finally { db.close(); }
}

function summarize(usage) {
  const c = costOf(usage);
  return { input: c.input, output: c.output, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite, turns: c.msgs,
    tokens: c.input + c.output + c.cacheRead + c.cacheWrite, cost: Math.round(c.cost * 100) / 100, unpriced: c.unpriced, models: c.models };
}

// A ticket's own session: its worker, linked to this ticket alone, and not an orchestrator's.
function ownSession(s, ticketCount) {
  return s.role === 'worker' && ticketCount === 1 && !/^# Backlog orchestrator for /.test(s.title || '');
}

// PRs for a ticket: links found in its worker sessions, plus any PR URL in its result.
const PR_RE = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;
function ticketPrs(t, dedicated = () => true) {
  const out = new Map();
  for (const s of t.sessions || []) if (s.role === 'worker' && dedicated(s.id)) for (const pr of s.prLinks || []) out.set(pr.url, { url: pr.url, repo: pr.repo, number: pr.number });
  for (const m of String(t.result || '').matchAll(PR_RE)) { const url = m[0]; if (!out.has(url)) out.set(url, { url, repo: m[1], number: Number(m[2]) }); }
  return [...out.values()];
}

const mergePrs = (...ts) => [...new Map(ts.flatMap(t => t.prs || []).map(p => [p.url, p])).values()];

export function showcaseFile(rel) {
  const home = process.env.BL_HOME || path.join(HOME, '.backlog');
  const base = fs.realpathSync(path.join(home, 'showcase'));
  const full = path.resolve(base, rel);
  if (!full.startsWith(base + path.sep) || !fs.existsSync(full)) return null;
  const real = fs.realpathSync(full);
  return real.startsWith(base + path.sep) ? real : null;
}

export async function backlogTicket(key) {
  await sqlite();
  const db = open();
  if (!db) return null;
  try {
    let t = db.prepare('SELECT * FROM tickets WHERE key = ?').get(key);
    if (!t) {   // a moved ticket's old key
      key = aliasMap(db).get(key);
      t = key && db.prepare('SELECT * FROM tickets WHERE key = ?').get(key);
    }
    if (!t) return null;
    t.labels = json(t.labels, []); t.locks = json(t.locks, []); t.meta = json(t.meta, {});
    t.blockers = db.prepare('SELECT b.key, b.title, b.state, b.result FROM deps d JOIN tickets b ON b.key = d.blocker WHERE d.ticket = ? ORDER BY b.id').all(key);
    t.dependents = db.prepare('SELECT x.key, x.title, x.state FROM deps d JOIN tickets x ON x.key = d.ticket WHERE d.blocker = ? ORDER BY x.id').all(key);
    t.events = db.prepare('SELECT * FROM events WHERE ticket = ? ORDER BY id').all(key).map(e => ({ ...e, data: json(e.data, {}) }));
    const all = sessionLinks(db), roots = rootsOf(db);
    const m = all.get(key);
    const info = new Map(sessionInfo(m ? [...m.keys()] : []).map(s => [s.id, s]));
    t.sessions = m ? [...m].map(([id, role]) => ({ ...info.get(id), role })) : [];
    const count = new Map();   // session -> the tickets (clusters count as one) it works
    for (const [k, sm] of all) for (const [id, role] of sm) if (role === 'worker') { if (!count.has(id)) count.set(id, new Set()); count.get(id).add(roots.get(k) || k); }
    t.prs = ticketPrs(t, id => count.get(id)?.size === 1);
    for (const s of t.sessions) { delete s.prLinks; s.own = ownSession(s, count.get(s.id)?.size); }
    // Its cluster: the root it belongs to, or the children it runs.
    const rk = roots.get(key);
    t.root = rk ? db.prepare('SELECT key, project, title, state FROM tickets WHERE key = ?').get(rk) : null;
    t.kids = rk ? [] : db.prepare('SELECT key, project, title, state, result FROM tickets WHERE parent = ? ORDER BY id').all(key);
    t.prs = mergePrs(t, ...t.kids.map(k => ({ prs: ticketPrs(k) })));
    return t;
  } finally { db.close(); }
}

// Ticket keys as they appear in prose: a project key (MC-STYLE, CHITO) then a number.
const KEY_TEXT_RE = /\b[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*-\d+\b/g;
const ROLE_RANK = { worker: 4, created: 3, touched: 2, mentioned: 1 };
const ROLE_ORDER = { worker: 0, mentioned: 1, touched: 2, created: 3 };

// The tickets a session is linked to, most reliable link first:
//   worker: the session claimed the ticket, or its first prompt is a worker prompt "# Backlog ticket KEY: …";
//   touched / created: bl recorded this session id on the ticket's other events, or on its creation;
//   mentioned: a known ticket key in the session's title, first prompt, directory or branch.
// Listed workers first, then the tickets it names, then ones it touched, then ones it filed.
export async function sessionTickets(meta) {
  if (!meta) return [];
  await sqlite();
  const db = open();
  if (!db) return [];
  try {
    const roles = new Map();
    const add = (key, role) => { if (key && (!roles.has(key) || ROLE_RANK[role] > ROLE_RANK[roles.get(key)])) roles.set(key, role); };
    if (hasColumn(db, 'events', 'session_id')) {
      for (const e of db.prepare('SELECT ticket, kind FROM events WHERE session_id = ? AND ticket IS NOT NULL').all(meta.id)) {
        add(e.ticket, e.kind === 'created' ? 'created' : e.kind === 'claim' ? 'worker' : 'touched');
      }
    }
    const pm = meta.firstPrompt && meta.firstPrompt.match(PROMPT_RE);
    if (pm) add(pm[1], 'worker');
    const text = [meta.customTitle, meta.aiTitle, meta.title, meta.firstPrompt, meta.cwd && path.basename(meta.cwd), meta.gitBranch].filter(Boolean).join('\n');
    for (const m of text.toUpperCase().matchAll(KEY_TEXT_RE)) add(m[0], 'mentioned');
    if (!roles.size) return [];
    for (const [from, to] of aliasMap(db)) if (roles.has(from)) { add(to, roles.get(from)); roles.delete(from); }
    const keys = [...roles.keys()];
    const rows = db.prepare(`SELECT key, project, title, state FROM tickets WHERE key IN (${keys.map(() => '?').join(',')})`).all(...keys);
    return rows.map(r => ({ ...r, role: roles.get(r.key) }))
      .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || keys.indexOf(a.key) - keys.indexOf(b.key));
  } finally { db.close(); }
}

// Messages sent to a session from chito and the session's replies (`bl msg`), oldest first.
export async function sessionMessages(id) {
  await sqlite();
  const db = open();
  if (!db) return [];
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get()) return [];
    return db.prepare('SELECT id, dir, reply_to, ticket, body, created, delivered, via FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT 100')
      .all(String(id).toLowerCase()).reverse().map(r => ({ ...r }));
  } finally { db.close(); }
}

// Unread inbox rows per bot (the inbox table arrives with bot ask, M3): Map(name -> count); empty before that.
export async function inboxUnread() {
  await sqlite();
  const db = open();
  if (!db) return new Map();
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inbox'").get()) return new Map();
    return new Map(db.prepare('SELECT to_bot, count(*) n FROM inbox WHERE read_at IS NULL GROUP BY to_bot').all().map(r => [r.to_bot, r.n]));
  } finally { db.close(); }
}

// One inbox row's answer (bot ask, polled by Slack routing and GET /api/bots/inbox/ID): { id, to, from, answer|null,
// answered_at } or null when there is no such row. A second answer to a channel row is appended to `answer`.
export async function inboxAnswer(id) {
  await sqlite();
  const db = open();
  if (!db) return null;
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inbox'").get()) return null;
    const r = db.prepare('SELECT id, to_bot, from_actor, thread, reply, answered_at FROM inbox WHERE id = ?').get(Number(id));
    return r ? { id: r.id, to: r.to_bot, from: r.from_actor, thread: r.thread, answer: r.answered_at ? r.reply : null, answered_at: r.answered_at || null } : null;
  } finally { db.close(); }
}

// The bot a session belongs to (bots, bot_sessions), or null: { name, current } (current = it is the bot's current session).
export async function botOfSession(id) {
  await sqlite();
  const db = open();
  if (!db) return null;
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bot_sessions'").get()) return null;
    const sid = String(id).toLowerCase();
    const r = db.prepare('SELECT bot FROM bot_sessions WHERE lower(session_id) = ? UNION SELECT name FROM bots WHERE lower(current_session) = ? LIMIT 1').get(sid, sid);
    if (!r) return null;
    const b = db.prepare('SELECT current_session FROM bots WHERE name = ?').get(r.bot);
    return { name: r.bot, current: !!b && String(b.current_session || '').toLowerCase() === sid };
  } finally { db.close(); }
}

// Tickets for the sidebar search: an exact key first, then key prefixes, then tickets whose key and title hold every term.
export async function searchTickets(q, limit = 8) {
  const terms = String(q || '').toLowerCase().split(/\s+/).filter(t => t && !(t.startsWith('p:') && t.length > 2));
  if (!terms.length || terms.join(' ').length < 2) return [];
  await sqlite();
  const db = open();
  if (!db) return [];
  try {
    const rows = db.prepare('SELECT key, project, title, state, updated FROM tickets').all();
    const whole = terms.join(' ');
    const open_ = s => !['done', 'canceled'].includes(s);
    const scored = [];
    for (const r of rows) {
      const key = r.key.toLowerCase(), title = (r.title || '').toLowerCase();
      let score;
      if (key === whole) score = 100;
      else if (terms.length === 1 && key.startsWith(whole) && /\d/.test(whole)) score = 50;
      else if (terms.every(t => key.includes(t) || title.includes(t))) score = terms.some(t => title.includes(t)) ? 10 : 5;
      else continue;
      scored.push([score, r]);
    }
    scored.sort((a, b) => b[0] - a[0] || (open_(b[1].state) - open_(a[1].state)) || String(b[1].updated || '').localeCompare(String(a[1].updated || '')));
    return scored.slice(0, limit).map(([score, r]) => ({ key: r.key, project: r.project, title: r.title, state: r.state, exact: score === 100 }));
  } finally { db.close(); }
}

// Title, project and state for a batch of ticket keys (the deployment timeline's chips).
export async function ticketInfo(keys) {
  const out = new Map();
  if (!keys.length) return out;
  await sqlite();
  const db = open();
  if (!db) return out;
  try {
    const aliases = aliasMap(db), cur = keys.map(k => aliases.get(k) || k);   // moved tickets answer to their old keys
    const q = db.prepare(`SELECT key, project, state, title FROM tickets WHERE key IN (${cur.map(() => '?').join(',')})`);
    const by = new Map(q.all(...cur).map(r => [r.key, r]));
    keys.forEach((k, i) => { const r = by.get(cur[i]); if (r) out.set(k, { key: r.key, project: r.project, state: r.state, title: r.title }); });
    return out;
  } finally { db.close(); }
}

// Every project key, for linking ticket keys in bot text (public/linkify.js): MC-GROWTH-5 links, UTF-8 doesn't.
export async function projectKeys() {
  await sqlite();
  const db = open();
  if (!db) return [];
  try { return db.prepare('SELECT key FROM projects').all().map(r => r.key); } finally { db.close(); }
}

// ---- the owner's answers (lib/answers.js, CHITO-43) ----
// What happened on a ticket since the answer went out: the ticket as it is now, its open blockers, and what the
// sessions working on the answer did themselves (a comment on it, its state, tickets filed).
export async function answerFacts(key, sessionIds = [], since = 0) {
  await sqlite();
  const db = open();
  if (!db) return null;
  try {
    const t = db.prepare('SELECT key, project, title, body, state, assignee, meta FROM tickets WHERE key = ?').get(aliasMap(db).get(key) || key);
    if (!t) return null;
    t.meta = json(t.meta, {});
    const maxId = db.prepare('SELECT max(id) AS m FROM events').get().m || 0;
    const ids = new Set(sessionIds.filter(Boolean)), actors = new Set([...ids].map(id => `cc:${id.slice(0, 8)}`));
    const events = db.prepare('SELECT ticket, kind, actor, body, session_id FROM events WHERE id > ? ORDER BY id').all(since ?? maxId);
    const own = events.filter(e => ids.has(e.session_id) || actors.has(e.actor));
    const last = events.filter(e => e.ticket === t.key && e.kind === 'state').at(-1);
    return {
      maxId, ticket: t,
      blockers: db.prepare("SELECT b.key FROM deps d JOIN tickets b ON b.key = d.blocker WHERE d.ticket = ? AND b.state NOT IN ('done', 'canceled') ORDER BY b.id").all(t.key).map(r => r.key),
      commented: own.some(e => e.kind === 'comment' && e.ticket === t.key),
      filed: [...new Set(own.filter(e => e.kind === 'created' && e.ticket).map(e => e.ticket))],
      closedByOwner: t.state === 'done' && last?.actor === 'chito',   // the board's Mark done, not the session
    };
  } finally { db.close(); }
}

// Answers chito still has in hand, and parked tickets: what a restarted chito picks up again.
export async function openAnswers() {
  await sqlite();
  const db = open();
  if (!db) return { pending: [], parked: [] };
  try {
    const rows = db.prepare("SELECT key, meta FROM tickets WHERE state <> 'canceled' AND meta LIKE '%\"handoff\"%'").all()
      .map(r => ({ key: r.key, h: json(r.meta, {}).handoff || {} }));
    const open_ = db.prepare("SELECT count(*) n FROM deps d JOIN tickets b ON b.key = d.blocker WHERE d.ticket = ? AND b.state NOT IN ('done', 'canceled')");
    const final = db.prepare("SELECT state IN ('done', 'canceled') f FROM tickets WHERE key = ?");
    return {
      pending: rows.filter(r => ANSWER_ACTIVE.includes(r.h.answer?.state)).map(r => ({ ...r.h.answer, key: r.key })),
      parked: rows.filter(r => r.h.phase === 'parked' && !final.get(r.key).f)
        .map(r => ({ key: r.key, ...r.h.park, answer: r.h.answer || null, blocked: open_.get(r.key).n > 0 })),
    };
  } finally { db.close(); }
}
