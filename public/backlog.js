// Backlog view: a main page with Overview and Projects tabs (swim lanes by project), a project page (dependency graph + table), and a ticket drawer.
// Reads /api/backlog (the local `bl` SQLite database). Read-only.
import { marked } from '/vendor/marked.js';
import DOMPurify from '/vendor/purify.js';
// `t` is a ticket everywhere in this file, so the translator is tr / trp.
import { t as tr, tp as trp, lang, LOCALE } from '/i18n.js';
import { WORKER_MODELS, OPUS_SOL } from '/worker-models.js';
import { renderStatsTab } from '/stats.js';
import { briefSection } from '/brief.js';
import { artiUrl } from '/arti-url.js';
import { mountProviders } from '/providers.js';
import { setTeamsKit, parseTeamsPath, renderTeamsRoute, teamGroups, groupHead, syncTeamsNav, refreshTeams, teamIcon, teamHue } from '/teams.js';

const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const md = text => { const d = el('div', 'md'); d.innerHTML = DOMPurify.sanitize(marked.parse(text || '')); return d; };
const store = {
  get(k, d) { try { const v = localStorage.getItem('chito.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('chito.' + k, JSON.stringify(v)); } catch { } },
};

export const STATES = ['backlog', 'todo', 'in_progress', 'in_review', 'failed', 'done', 'canceled'];
const LABEL = { backlog: tr('Backlog'), todo: tr('Todo'), in_progress: tr('In progress'), in_review: tr('In review'), failed: tr('Failed'), done: tr('Done'), canceled: tr('Canceled') };
const FINAL = new Set(['done', 'canceled']);
const ICON = {
  backlog: '<circle cx="12" cy="12" r="8" stroke-dasharray="3 3"/>',
  todo: '<circle cx="12" cy="12" r="8"/>',
  in_progress: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor" stroke="none"/>',
  in_review: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 1 1-8 8h8z" fill="currentColor" stroke="none"/>',
  done: '<circle cx="12" cy="12" r="9" fill="currentColor" stroke="none"/><path d="M8 12.5l2.7 2.7L16 9.8" stroke="var(--color-sheet)" stroke-width="2.4"/>',
  failed: '<circle cx="12" cy="12" r="9" fill="currentColor" stroke="none"/><path d="M9 9l6 6M15 9l-6 6" stroke="var(--color-sheet)" stroke-width="2.4"/>',
  canceled: '<circle cx="12" cy="12" r="8"/><path d="M8 16L16 8"/>',
};
const SCREEN_ICON = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="12" rx="1.5"/><path d="M9 20h6M12 16.5V20"/></svg>';
const TERM_ICON = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h12a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3h-6l-4.5 3.5V17H6a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3z"/><path d="M7.5 9l2.5 2-2.5 2M12.5 13.5h4"/></svg>';
const SESSION_ICON = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 6.5h14a2 2 0 0 1 2 2V15a2 2 0 0 1-2 2h-6l-4 3.5V17H5a2 2 0 0 1-2-2V8.5a2 2 0 0 1 2-2z"/></svg>';

let ctx = null;          // { openSession, toast, fmtRel, fmtRelAgo, fmtDateTime, getPr }
const bl = { data: null, byKey: new Map(), blockers: new Map(), dependents: new Map(), depth: new Map(), order: new Map(), error: null, timer: null, ticket: null, ticketKey: null };
// View settings are per page and remembered per browser, each under its own key so nothing leaks between pages:
// the project page defaults to All tickets sorted by last updated (newest first); the Projects tab to every lane
// expanded and Open; Overview's list is fixed (collapsed, open tickets) and reads none of them.
const CLOSED_OPTS = ['none', 'recent', 'all', 'finished'];
const VIEW_KEYS = { project: ['blProjClosed', 'all'], lanes: ['blLanesClosed', 'none'] };
const savedClosed = pg => { const [k, d] = VIEW_KEYS[pg]; const v = store.get(k, d); return CLOSED_OPTS.includes(v) ? v : d; };
const savedSort = () => { const v = store.get('blProjSort', null); return v && typeof v.col === 'string' && (v.dir === 1 || v.dir === -1) ? v : { col: 'updated', dir: -1 }; };
// Lanes start collapsed: what's remembered is the lanes opened by hand (a new key; the old blLanesCollapsed is dropped).
const savedExpanded = () => { const v = store.get('blLanesExpanded', []); return new Set(Array.isArray(v) ? v : []); };
const expanded = savedExpanded();
const savedCollapsed = () => ({ has: k => !expanded.has(k), add: k => expanded.delete(k), delete: k => expanded.add(k) });
const ui = { page: 'lanes', closedBy: { project: savedClosed('project'), lanes: savedClosed('lanes') }, q: '', sort: savedSort(), milestone: null,
  collapsed: savedCollapsed(), look: store.get('blLook', false) === true,
  get closed() { return this.closedBy[this.page] || 'none'; } };
// The "past N hours" window of the Open | Past N h | All toggle (remembered per browser, default 6).
const RECENT_HOURS = [0, 1, 2, 3, 6, 12, 24];
ui.recentHours = RECENT_HOURS.includes(store.get('blRecentHours', 6)) ? store.get('blRecentHours', 6) : 6;
function setClosed(v) { if (!VIEW_KEYS[ui.page]) return; ui.closedBy[ui.page] = v; store.set(VIEW_KEYS[ui.page][0], v); }
const saveCollapsed = () => store.set('blLanesExpanded', [...expanded]);
// How the Projects tab and Overview's Open projects order their projects; in progress first unless picked otherwise
// (each remembered per browser on its own).
// recent: the last run or finish of any ticket, then the newest ticket added, then the project's own last update
const PROJ_SORTS = [['recent', tr('Recent activity')], ['active', tr('In progress first')], ['latest', tr('Latest update')], ['waiting', tr('Waiting on you')], ['name', tr('Name')]];
const savedProjSort = (k, dflt = 'active') => (PROJ_SORTS.some(([v]) => v === store.get(k)) ? store.get(k) : dflt);
ui.projSort = savedProjSort('blLaneSort');
ui.openSort = savedProjSort('blOpenSort2', 'recent');   // a new key: the Overview's cards start on Recent activity
const maxOf = (tks, f) => { let m = ''; for (const t of tks) for (const v of f(t)) if ((v || '') > m) m = v; return m; };
const lastExec = tks => maxOf(tks, t => [t.spawn?.at, t.started, t.finished]);
// How the running worker began (CHITO-34): resumed its interrupted session, started fresh from the earlier attempt's
// notes and branch, or started. [short tag or '', hover text].
const runHow = (t, since) => {
  const when = since ? ctx.fmtDateTime(since) : '';
  const n = t.attempts > 1 ? ` · ${tr('attempt {n}', { n: t.attempts })}` : '';
  if (t.spawn?.resumed) return [tr('resumed'), tr('Resumed its interrupted session {when}', { when }) + n];
  if (t.spawn?.continued) return [tr('continued'), tr("Started {when} from the earlier attempt's notes and branch", { when }) + n];
  return ['', since ? tr('Started {when}', { when }) + n : ''];
};
// The current run (CHITO-47): when it began, how long it has been going, and whether that is past long_run_minutes
// (default 2 h, 0 = off). Being long is only shown: the worker is left alone until its time limit.
const runSince = t => t.run_since || t.spawn?.at || t.started;
const runMins = t => Math.max(0, Math.floor((Date.now() - new Date(runSince(t))) / 6e4));
const isLongRun = t => { const lim = Number(setting(t.project, 'long_run_minutes', 120)); return lim > 0 && !!t.claimed_by && !!runSince(t) && runMins(t) >= lim; };
const fmtMins = m => (m < 60 ? tr('{n}m', { n: m }) : tr('{h}h {m}m', { h: Math.floor(m / 60), m: m % 60 }));
function runTag(t, cls = '') {
  const s = el('span', `num ${cls}`, runSince(t) ? fmtMins(runMins(t)) : '');
  s.title = runHow(t, runSince(t))[1];
  if (isLongRun(t)) {
    s.classList.add('bl-long');
    const last = workerSession(t)?.lastTime;
    s.title = [tr('Long run: past {limit}. It keeps going; check that it is working, not hung', { limit: fmtMins(Number(setting(t.project, 'long_run_minutes', 120))) }),
      last ? tr('Session last active {ago}', { ago: ctx.fmtRelAgo(last) }) : '', s.title].filter(Boolean).join('\n');
    s.append(el('span', 'sr-only', ` ${tr('long run')}`));
  }
  return s;
}
const lastAdded = tks => maxOf(tks, t => [t.created]);
function lastActivity(p, tks) {
  let m = p.updated || p.created || '';
  for (const t of tks) if ((t.updated || '') > m) m = t.updated;
  return m;
}
function sortProjects(projects, all, how = ui.projSort) {
  const by = new Map(projects.map(p => [p.key, all.filter(t => t.project === p.key)]));
  const latest = p => lastActivity(p, by.get(p.key));
  const count = (p, f) => by.get(p.key).filter(f).length;
  const cmp = {
    latest: (a, b) => latest(b).localeCompare(latest(a)),
    waiting: (a, b) => count(b, needsYou) - count(a, needsYou) || latest(b).localeCompare(latest(a)),
    // running tickets first, then executing projects, then the latest update
    active: (a, b) => count(b, t => t.state === 'in_progress') - count(a, t => t.state === 'in_progress')
      || (b.status === 'executing') - (a.status === 'executing') || latest(b).localeCompare(latest(a)),
    name: (a, b) => (a.name || a.key).localeCompare(b.name || b.key),
    recent: (a, b) => lastExec(by.get(b.key)).localeCompare(lastExec(by.get(a.key))) || lastAdded(by.get(b.key)).localeCompare(lastAdded(by.get(a.key)))
      || latest(b).localeCompare(latest(a)),
  }[how] || (() => 0);
  return [...projects].sort(cmp);
}
function projSortControl(field = 'projSort', key = 'blLaneSort') {
  const wrap = el('label', 'bl-proj-sort');
  wrap.append(el('span', 'bl-cap', tr('Sort')));
  const s = el('select'); s.setAttribute('aria-label', tr('Sort projects'));
  for (const [k, label] of PROJ_SORTS) { const o = el('option', null, label); o.value = k; if (ui[field] === k) o.selected = true; s.append(o); }
  s.addEventListener('change', () => { ui[field] = s.value; store.set(key, s.value); renderBacklog(); });
  wrap.append(s);
  return wrap;
}
// What a collapsed lane lists under its project row: tickets in flight, ones finished in the Open | + N h window,
// ones that need you, failed ones. All on by default.
const ROW_KINDS = ['flight', 'done', 'you', 'failed'];
const savedRows = () => { const v = store.get('blLanesRows', ROW_KINDS); return new Set(Array.isArray(v) ? v.filter(k => ROW_KINDS.includes(k)) : ROW_KINDS); };
ui.rows = savedRows();
const saveRows = () => store.set('blLanesRows', [...ui.rows]);
try { for (const k of ['blCollapsed', 'blLanesCollapsed', 'blClosed2', 'blSort']) localStorage.removeItem('chito.' + k); } catch { }
ui.refresh = store.get('blRefresh', 60);
ui.clusters = new Set([].concat(store.get('blClusters', []) || []));   // roots whose children are shown
ui.finSort = { col: 'finished', dir: -1 };

export function statePill(st) {
  const s = el('span', `bl-pill bl-${st}`);
  s.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[st] || ICON.todo}</svg>`;
  s.append(LABEL[st] || st);
  return s;
}
export const stateIcon = st => { const s = el('span', `bl-ico bl-${st}`); s.title = LABEL[st] || st; s.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[st] || ICON.todo}</svg>`; return s; };

// A row of facts separated by space, not punctuation.
const factRow = (cls, ...parts) => { const m = el('span', `bl-meta${cls ? ' ' + cls : ''}`); for (const x of parts.filter(v => v != null && v !== '')) m.append(typeof x === 'string' ? el('span', null, x) : x); return m; };

// ---------- data ----------
function index(d) {
  bl.byKey = new Map(d.tickets.map(t => [t.key, t]));
  // Ticket clusters (bl cluster): a root runs its children in one session, so every list, count and graph below shows
  // only the root; its children hang under it (bl.kids) and stay reachable by key.
  bl.kids = new Map();
  for (const t of d.tickets) {
    const r = t.parent && bl.byKey.get(t.parent);
    if (!r) continue;
    t.root = r.key;
    if (!bl.kids.has(r.key)) bl.kids.set(r.key, []);
    bl.kids.get(r.key).push(t);
  }
  for (const list of bl.kids.values()) list.sort((a, b) => a.id - b.id);
  d.every = d.tickets;
  d.tickets = d.tickets.filter(t => !t.root);
  bl.blockers = new Map(); bl.dependents = new Map();
  for (const t of d.tickets) { bl.blockers.set(t.key, []); bl.dependents.set(t.key, []); }
  for (const e of d.deps) {
    if (bl.blockers.has(e.ticket)) bl.blockers.get(e.ticket).push(e.blocker);
    if (bl.dependents.has(e.blocker)) bl.dependents.get(e.blocker).push(e.ticket);
  }
  // Direct links only, for display: a blocker reached through another of the ticket's blockers is
  // left out (A waits on B and C, and C waits on B: A shows only C). Same for the tickets it blocks.
  const reach = (edges) => {
    const memo = new Map();
    const of = (k, seen = new Set()) => {
      if (memo.has(k)) return memo.get(k);
      if (seen.has(k)) return new Set(); seen.add(k);
      const r = new Set();
      for (const n of edges.get(k) || []) { r.add(n); for (const x of of(n, seen)) r.add(x); }
      memo.set(k, r); return r;
    };
    return of;
  };
  const anc = reach(bl.blockers), desc = reach(bl.dependents);
  const direct = (list, far) => list.filter(b => !list.some(c => c !== b && far(c).has(b)));
  bl.directBlockers = new Map(); bl.directDependents = new Map();
  for (const t of d.tickets) {
    bl.directBlockers.set(t.key, direct(bl.blockers.get(t.key), anc));
    bl.directDependents.set(t.key, direct(bl.dependents.get(t.key), desc));
  }
  // Depth = longest chain of blockers inside the graph; order = topological, then priority, then id.
  bl.depth = new Map();
  const visit = (k, seen = new Set()) => {
    if (bl.depth.has(k)) return bl.depth.get(k);
    if (seen.has(k)) return 0; seen.add(k);
    const bs = (bl.blockers.get(k) || []).filter(b => bl.byKey.has(b));
    const d = bs.length ? 1 + Math.max(...bs.map(b => visit(b, seen))) : 0;
    bl.depth.set(k, d); return d;
  };
  d.tickets.forEach(t => visit(t.key));
  // Tree view of the DAG: each ticket hangs under its deepest in-project blocker (ties: earliest).
  // Other blockers still show as chips. Order = depth-first walk of that tree.
  const topo = (a, b) => bl.depth.get(a.key) - bl.depth.get(b.key) || a.priority - b.priority || a.id - b.id;
  bl.treeParent = new Map();
  bl.children = new Map();
  for (const t of d.tickets) {
    const cands = (bl.blockers.get(t.key) || []).map(k => bl.byKey.get(k)).filter(b => b && b.project === t.project);
    cands.sort((a, b) => bl.depth.get(b.key) - bl.depth.get(a.key) || a.id - b.id);
    const par = cands[0]?.key || null;
    bl.treeParent.set(t.key, par);
    if (par) { if (!bl.children.has(par)) bl.children.set(par, []); bl.children.get(par).push(t); }
  }
  for (const list of bl.children.values()) list.sort(topo);
  const order = [];
  const seen = new Set();
  const walk = t => { if (seen.has(t.key)) return; seen.add(t.key); order.push(t); for (const c of bl.children.get(t.key) || []) walk(c); };
  const byProj = [...d.tickets].sort((a, b) => a.project.localeCompare(b.project) || topo(a, b));
  for (const t of byProj) if (!bl.treeParent.get(t.key)) walk(t);
  for (const t of byProj) walk(t);
  bl.order = new Map(order.map((t, i) => [t.key, i]));
  bl.milestones = new Map((d.milestones || []).map(m => [m.key, m]));
}

// ---- clusters: a root's chip ("3/5", opens its children) and the list it opens ----
const kidsOf = t => bl.kids?.get(t.key) || [];
function clusterCount(kids) { const live = kids.filter(k => k.state !== 'canceled'); return { done: live.filter(k => k.state === 'done').length, total: live.length }; }
const kidHay = t => kidsOf(t).map(k => `${k.key} ${k.title}`).join(' ');
// Open when you opened it, or while a search finds one of its children rather than the root itself.
const clusterOpen = (t, q = ui.q) => ui.clusters.has(t.key) || (!!q.trim() && kidsOf(t).some(k => { const h = `${k.key} ${k.title}`.toLowerCase(); return q.toLowerCase().split(/\s+/).filter(Boolean).every(w => h.includes(w)); }));
function clusterChip(t, q = ui.q) {
  const kids = kidsOf(t);
  if (!kids.length) return null;
  const { done, total } = clusterCount(kids), open = clusterOpen(t, q);
  const b = el('button', `bl-cl${open ? ' open' : ''}`); b.type = 'button';
  b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';
  b.append(el('span', 'num', `${done}/${total}`));
  b.setAttribute('aria-expanded', String(open));
  b.title = tr('Cluster: one session runs these {total} tickets, {done} done. Click to show or hide them.', { done, total });
  b.setAttribute('aria-label', b.title);
  b.addEventListener('click', e => {
    e.preventDefault(); e.stopPropagation();
    if (ui.clusters.has(t.key)) ui.clusters.delete(t.key); else ui.clusters.add(t.key);
    store.set('blClusters', [...ui.clusters]); renderBacklog();
  });
  return b;
}
// The same progress as plain text, for places that are themselves one small link (graph boxes, factory slots).
function clusterTag(t) {
  const kids = kidsOf(t);
  if (!kids.length) return null;
  const { done, total } = clusterCount(kids);
  const s = el('span', 'num bl-cl-tag', `${done}/${total}`); s.title = tr('Cluster: {done} of {total} tickets done', { done, total });
  return s;
}
function kidRow(k) {
  const a = linkTo(el('a', `bl-kid bl-${k.state}${openKey() === k.key ? ' sel' : ''}`), openPath(k));
  const n = el('span', 'num', k.key.slice(k.project.length + 1)); n.title = k.key;
  const ttl = el('span', 'bl-kid-title', k.title); ttl.title = k.title;
  a.append(stateIcon(k.state), n, ttl);
  return a;
}
// The open list under a root's row or card; null while it is closed.
function kidList(t, q = ui.q) {
  if (!kidsOf(t).length || !clusterOpen(t, q)) return null;
  const box = el('div', 'bl-kids');
  for (const k of kidsOf(t)) box.append(kidRow(k));
  return box;
}

const isBlocked = t => t.state === 'todo' && (bl.blockers.get(t.key) || []).some(b => !FINAL.has(bl.byKey.get(b)?.state ?? 'done'));
const isReady = t => t.state === 'todo' && !t.root && !isBlocked(t) && t.assignee !== 'human';
// An approved review is the agent's to merge; if it is still unmerged two hours later, it is back on the human's plate.
const approvedRecently = t => !!t.meta?.approved?.at && Date.now() - new Date(t.meta.approved.at).getTime() < 2 * 3600e3;
// You answered the handoff and its session is acting on it ("discussing"): not on your plate until the phase changes
// (the session closes it, asks again, or chito brings it back when the run did nothing). Two hours without a change
// and it counts as yours again, so a session that went quiet mid-discussion can't hide it.
// While chito has the answer in hand (sent, queued for a usage limit, being checked or tried again: lib/answers.js) there
// is no such clock: it always ends in closed, parked, a new question, or handed back with what failed.
const ANSWER_ACTIVE = ['sending', 'running', 'delivered', 'checking', 'queued'];
const answerInHand = t => (ANSWER_ACTIVE.includes(t.meta?.handoff?.answer?.state) ? t.meta.handoff.answer : null);
const handling = t => t.state === 'todo' && t.assignee === 'human' && !isBlocked(t) && t.meta?.handoff?.phase === 'discussing'
  && !!(answerInHand(t) || Date.now() - new Date(t.meta.handoff.answered_at || t.meta.handoff.updated || 0).getTime() < 2 * 3600e3);
// Answered and open on purpose (a time gate): off your plate until its date.
const parked = t => t.state === 'todo' && t.assignee === 'human' && t.meta?.handoff?.phase === 'parked' && new Date(t.meta.handoff.park?.until || 0).getTime() > Date.now();
const backOf = t => (t.state === 'todo' && t.meta?.handoff?.phase === 'awaiting' ? t.meta.handoff.back || null : null);   // answered, and yours again: why
const needsYou = t => t.state === 'failed' || (t.state === 'in_review' && !approvedRecently(t)) || (t.state === 'todo' && t.assignee === 'human' && !isBlocked(t) && !handling(t) && !parked(t));

// One request at a time, shared by every caller. The server answers 304 when nothing changed since the last
// answer (ETag), and then the board keeps the data it has. After a change of yours, fresh: true waits out a request
// already on its way (it may predate the change) and asks again.
let backlogLoading = null, backlogEtag = null;
export async function loadBacklog({ fresh = false } = {}) {
  if (fresh && backlogLoading) await backlogLoading;
  if (!backlogLoading) backlogLoading = (async () => {
    const hp = fetch('/api/backlog/health', { cache: 'no-store' }).then(r => (r.ok ? r.json() : null)).catch(() => null);   // CHITO-49
    try {
      const r = await fetch('/api/backlog', { cache: 'no-store', headers: backlogEtag && bl.data ? { 'if-none-match': backlogEtag } : {} });
      const h = await hp; if (Array.isArray(h)) bl.health = new Map(h.map(x => [x.project, x]));
      if (r.status === 304 && bl.data) { bl.error = null; return; }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      backlogEtag = r.headers.get('etag');
      bl.error = null;
      bl.data = d;
      if (d.available) index(d);
    } catch (e) { bl.error = e.message; }
    finally { backlogLoading = null; updateCount(); }
  })();
  return backlogLoading;
}
// The data the board last loaded (Schedules reads it rather than fetching its own copy).
export const backlogData = () => bl.data;
export const backlogError = () => bl.error;

function updateCount() {
  const n = bl.data?.available ? bl.data.tickets.filter(t => t.state === 'in_progress' || needsYou(t)).length : 0;
  const c = $('#bl-count'); if (c) c.textContent = n ? String(n) : '';
}

function setting(project, key, def) {
  const s = bl.data.settings;
  const pick = scope => s.find(x => x.scope === scope && x.key === key);
  const repo = project && bl.data.projects.find(p => p.key === project)?.repo;   // as bl resolves it: project, repo, global
  return (pick(`project:${project}`) || (repo && pick(`repo:${repo}`)) || pick('global'))?.value ?? def;
}

const liveRun = project => (bl.data.runs || []).find(r => r.project === project && r.status === 'running' && r.alive);

// ---------- routing ----------
export function parseBacklogPath(pathname) {
  // The Factory page (/factory, /factory/workers, /factory/stats) is drawn here too: its Workers and Stats tabs read the board.
  const f = pathname.match(/^\/factory(?:\/(workers|stats))?\/?$/);
  if (f) return { project: null, ticket: null, factory: f[1] || 'providers' };
  // /projects is the board's home; /backlog is the old name, still accepted (the server redirects it too).
  const m = pathname.match(/^\/(?:projects|backlog)(?:\/([^/]+))?(?:\/([^/]+))?\/?$/);
  if (!m) { const tp = parseTeamsPath(pathname); return tp ? { project: null, ticket: null, teams: tp } : null; }   // /teams, /teams/KEY
  return { project: m[1] ? decodeURIComponent(m[1]) : null, ticket: m[2] ? decodeURIComponent(m[2]) : null };
}

function go(path) {
  // Off the Projects pages (the panel open over Deployment), a link inside the panel goes through the app's router.
  if ($('#backlog')?.hidden && ctx.navigate) { ctx.navigate(path); return; }
  if (location.pathname + location.search !== path) history.pushState({}, '', path);
  renderBacklog();
}
// The panel over another page (Deployment): ?ticket=KEY opens it, its absence closes it.
export async function syncTicketPanel() {
  const key = (queryTicket() || '').toUpperCase() || null;
  if (key && !bl.data) await loadBacklog();
  if (!$('#backlog')?.hidden) return;   // the Projects pages manage their own panel
  renderDrawer(key);
}

function linkTo(a, path) {
  a.href = path;
  a.addEventListener('click', e => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault(); e.stopPropagation(); go(path);
  });
  return a;
}
const projPath = p => `/projects/${encodeURIComponent(p)}`;
const ticketPath = t => `/projects/${encodeURIComponent(t.project)}/${encodeURIComponent(t.key)}`;
// A ticket always opens in the side panel over the page you're on: ?ticket=KEY on any Projects page, or the
// /projects/P/KEY form when you're already on project P (and on a P/KEY page, swapping the key). Nothing moves.
const inPlacePath = t => { const u = new URL(location.href); u.searchParams.set('ticket', t.key); return u.pathname + u.search; };
function openPath(t) {
  const r = parseBacklogPath(location.pathname) || {};
  if (r.project && r.project.toUpperCase() === t.project) {
    const u = new URL(location.href); u.searchParams.delete('ticket');
    return ticketPath(t) + u.search;
  }
  return inPlacePath(t);
}
const queryTicket = () => new URLSearchParams(location.search).get('ticket');
// The ticket whose panel the URL opens (/projects/P/KEY or ?ticket=KEY).
const openKey = () => ((parseBacklogPath(location.pathname) || {}).ticket || queryTicket() || '').toUpperCase() || null;

function sessionLink(s, label) {
  const a = el('a', 'bl-sess');
  a.href = `/s/${s.id}`;
  a.title = `${s.title || s.id}${s.role ? ` (${ROLE[s.role] || s.role})` : ''}`;
  a.innerHTML = SESSION_ICON;
  if (label) a.append(el('span', null, label));
  a.addEventListener('click', e => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault(); e.stopPropagation(); ctx.openSession(s.id);
  });
  return a;
}

// A click anywhere outside the usage pop-up closes it for good, even if that click redraws the page first.
document.addEventListener('pointerdown', e => { if (!e.target.closest?.('.bl-usage-pop, .bl-usage-info')) ui.usagePopOpen = false; }, true);
// PR states arrived (app.js loadPrs): redraw just the project's usage line, whose PRs-shipped count depends on them.
export function refreshUsageLine() {
  const cur = $('.bl-usage-top');
  const key = cur?.dataset.project, all = cur?.dataset.all === '1';
  const p = all ? bl.data?.overall : key && bl.data?.projects?.find(x => x.key === key);
  if (!p) return;
  const nu = usageLine(p, all ? bl.data.tickets : bl.data.tickets.filter(t => t.project === key));
  if (nu) cur.replaceWith(nu);
}

// ---------- render ----------
export function renderBacklog() {
  const root = $('#backlog-inner');
  if (!root) return;
  // Re-rendering empties the page for a moment, which would reset the scroll; keep it so opening a panel never moves the page.
  const scroller = $('#backlog'), y = scroller ? scroller.scrollTop : 0;
  try { renderBacklogInner(root); } finally { if (scroller) scroller.scrollTop = y; }
}
function renderBacklogInner(root) {
  bl.rowOrder = []; bl.needsOrder = [];   // what ← → step through; the lists rendered below fill them
  const route = parseBacklogPath(location.pathname) || {};
  if (ctx) ctx.chatHadFocus = !!document.activeElement?.matches?.('.org-chat-in');   // the Org page puts it back (org.js focusChat)
  root.textContent = '';
  root.classList.remove('org-wide');   // the Org page's wide split view (public/org.js)
  syncTeamsNav();
  if (bl.error) { root.append(el('div', 'board-status', tr('Could not load the backlog: {error}', { error: bl.error }))); return; }
  // The Org page reads only the bots (/api/bots), so it draws without waiting for the board's summary (CHITO-23).
  if (route.teams?.org && (!bl.data || bl.data.available)) {
    ui.page = 'teams';
    renderTeamsRoute(root, route.teams);
    renderDrawer(queryTicket() ? queryTicket().toUpperCase() : null);
    return;
  }
  // The Factory page (its Providers tab reads /api/providers, not the board) draws its own loading state.
  if (route.factory) { ui.page = 'factory'; renderFactoryPage(root, route.factory); renderDrawer(queryTicket() ? queryTicket().toUpperCase() : null); return; }
  if (!bl.data) {
    root.append(el('div', 'prs-empty', tr('Loading…')));
    // The panel needs only its own ticket (a small request), so it opens without waiting for the whole board.
    const k = route.ticket || queryTicket();
    if (k) renderDrawer(k.toUpperCase());
    return;
  }
  if (!bl.data.available) {
    const s = el('div', 'board-status');
    s.append(tr('No backlog database found at '), el('code', null, bl.data.db), tr('. Create one with '), el('code', null, 'bl init'), tr(', or set '), el('code', null, 'CHITO_BACKLOG_DB'), tr('.'));
    root.append(head(tr('Projects'), ''), s);
    return;
  }
  if (route.teams) {   // /teams and /teams/KEY (public/teams.js)
    ui.page = 'teams';
    renderTeamsRoute(root, route.teams);
    renderDrawer(queryTicket() ? queryTicket().toUpperCase() : null);
    return;
  }
  const project = route.project && bl.data.projects.find(p => p.key === route.project.toUpperCase());
  ui.page = route.project ? 'project' : currentTab() === 'overview' ? 'overview' : 'lanes';
  if (route.project && !project) { root.append(head(tr('Projects'), ''), el('div', 'prs-empty', tr('No project {key}.', { key: route.project }))); }
  else if (project) { document.title = `${project.key} · ${tr('Projects')} · chito`; renderProject(root, project); }
  else { document.title = `${tr('Projects')} · chito`; renderLanes(root); }
  const inPlace = queryTicket();
  renderDrawer(route.ticket ? route.ticket.toUpperCase() : inPlace ? inPlace.toUpperCase() : null);
}

// How many of a project's tickets may run at once. Unlimited = no cap of its own; the global cap still holds.
const PAR_STEPS = [0, 1, 2, 3, 4, 6, 8];
function parallelControl(p) {
  const cur = Number(setting(p.key, 'max_parallel', 0)) || 0;
  const w = el('label', 'bl-par'); w.title = tr('How many of this project\'s tickets run at once. Unlimited: only the overall cap ({n}) applies.', { n: setting(null, 'global_max_parallel', 6) });
  w.append(el('span', null, tr('parallel')));
  const s = el('select');
  for (const v of PAR_STEPS.includes(cur) ? PAR_STEPS : [...PAR_STEPS, cur].sort((a, b) => a - b)) { const o = el('option', null, v ? String(v) : tr('unlimited')); o.value = String(v); if (v === cur) o.selected = true; s.append(o); }
  s.addEventListener('change', () => act('project-parallel', p.key, s.value));
  w.append(s);
  return w;
}
function head(title, sub, extra) {
  const h = el('div', 'board-head');
  const left = el('div');
  left.append(el('h1', null, title));
  if (sub) { const p = el('p'); if (typeof sub === 'string') p.textContent = sub; else p.append(...sub); left.append(p); }
  h.append(left);
  if (extra) h.append(extra);
  return h;
}

// Project typeahead inside a search field: typing lists the projects whose key or name match; ↑↓ and Enter (or a
// click) pick one, which filters the page to it and shows as a chip in the field (× or Backspace on an empty field clears it).
ui.taIdx = 0; ui.taOpen = false;
function projectTypeahead(box, inp, projects, current, pick, clearText) {
  box.classList.add('bl-ta-box');
  const choose = key => { clearText(); ui.taOpen = false; ui.taIdx = 0; pick(key); const n = $(`#${inp.id}`); n?.focus(); };
  if (current) {
    const p = projects.find(x => x.key === current);
    const chip = el('span', 'bl-ta-chip');
    chip.append(el('span', 'num', current));
    if (p?.name) chip.title = p.name;
    const x = el('button', 'bl-ta-x'); x.type = 'button'; x.title = tr('All projects'); x.setAttribute('aria-label', tr('All projects'));
    x.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    x.addEventListener('click', e => { e.preventDefault(); choose(null); });
    chip.append(x);
    box.append(chip);
    box.classList.add('has-chip');
    requestAnimationFrame(() => box.style.setProperty('--chip-w', `${chip.offsetWidth}px`));
  }
  const q = inp.value.trim().toLowerCase();
  const hits = !q ? [] : projects.filter(p => p.key !== current && `${p.key} ${p.name || ''}`.toLowerCase().includes(q))
    .sort((a, b) => (b.key.toLowerCase().startsWith(q) - a.key.toLowerCase().startsWith(q)) || a.key.localeCompare(b.key)).slice(0, 8);
  const list = el('div', 'bl-ta'); list.setAttribute('role', 'listbox');
  list.hidden = !(hits.length && ui.taOpen);
  ui.taIdx = Math.min(ui.taIdx, Math.max(0, hits.length - 1));
  hits.forEach((p, i) => {
    const o = el('div', `bl-ta-opt${i === ui.taIdx ? ' on' : ''}`); o.setAttribute('role', 'option');
    o.append(el('span', 'num', p.key), el('span', 'bl-ta-name', p.name || ''));
    o.addEventListener('mousedown', e => { e.preventDefault(); choose(p.key); });
    list.append(o);
  });
  if (hits.length) list.prepend(el('div', 'bl-ta-cap', tr('Filter to project')));
  box.append(list);
  inp.addEventListener('blur', () => { list.hidden = true; });
  inp.addEventListener('focus', () => { if (hits.length && ui.taOpen) list.hidden = false; });
  inp.addEventListener('keydown', e => {
    const open = !list.hidden && hits.length;
    if (e.key === 'Backspace' && current && !inp.value) { e.preventDefault(); choose(null); return; }
    if (!open) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      ui.taIdx = (ui.taIdx + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length;
      list.querySelectorAll('.bl-ta-opt').forEach((o, i) => o.classList.toggle('on', i === ui.taIdx));
    } else if (e.key === 'Enter') { e.preventDefault(); choose(hits[ui.taIdx].key); }
    else if (e.key === 'Escape') { e.preventDefault(); ui.taOpen = false; list.hidden = true; }
  });
}
// The Projects tab's project filter lives in the URL (?project=KEY), so Back and a reload keep it.
const laneProject = () => (new URLSearchParams(location.search).get('project') || '').toUpperCase() || null;
function setLaneProject(key) {
  const u = new URL(location.href);
  if (key) u.searchParams.set('project', key); else u.searchParams.delete('project');
  history.pushState(history.state, '', u.pathname + u.search + u.hash);
  renderBacklog();
}

function controls(withSearch = true, withFinished = true, suggest = null) {
  const row = el('div', 'board-controls');
  if (withSearch) {
    const box = el('div', 'search board-search');
    box.innerHTML = '<svg viewBox="0 0 24 24" class="search-icon"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';
    const inp = el('input'); inp.type = 'search'; inp.placeholder = suggest ? tr('Search project, key, title or label') : tr('Search key, title or label'); inp.id = 'blq'; inp.value = ui.q; inp.autocomplete = 'off'; inp.spellcheck = false;
    inp.addEventListener('input', () => { ui.q = inp.value; ui.taIdx = 0; ui.taOpen = true; const pos = inp.selectionStart; renderBacklog(); const n = $('#blq'); n.focus(); n.setSelectionRange(pos, pos); });
    if (suggest) projectTypeahead(box, inp, suggest.projects, suggest.current, suggest.pick, () => { ui.q = ''; });
    inp.addEventListener('keydown', e => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); if (inp.value) { ui.q = ''; renderBacklog(); } else inp.blur(); } });
    box.append(inp);
    if (suggest) box.append(...box.querySelectorAll('.bl-ta'));   // the list after the field
    row.append(box);
  }
  const seg = el('div', 'seg'); seg.setAttribute('role', 'radiogroup');
  for (const [v, label, tip] of [['none', tr('Open|tickets'), tr('Open tickets only')], ['recent', null, tr('Open, plus tickets done or canceled in this many past hours')], ['all', tr('All'), tr('Every ticket, however old')], ...(withFinished ? [['finished', tr('Finished'), tr('Only tickets finished (done, canceled or failed) in the last 7 days, across all projects, newest first')]] : [])]) {
    if (v === 'recent') { seg.append(recentPicker(tip)); continue; }
    const b = el('button', null, label); b.setAttribute('aria-checked', String(ui.closed === v)); b.title = tip;
    b.addEventListener('click', () => { setClosed(v); renderBacklog(); });
    seg.append(b);
  }
  const cap = el('span', 'bl-cap', tr('Tickets')); row.append(cap, seg);
  return row;
}

// The middle segment: a dropdown of hours. Picking one (or opening it and leaving) switches to that view.
function recentPicker(tip) {
  const sel = el('select', 'seg-select'); sel.title = tip;
  sel.setAttribute('aria-checked', String(ui.closed === 'recent'));
  for (const h of RECENT_HOURS) { const o = el('option', null, tr('+ {n}h', { n: h })); o.value = String(h); sel.append(o); }
  sel.value = String(ui.recentHours);
  sel.addEventListener('change', () => { ui.recentHours = Number(sel.value); store.set('blRecentHours', ui.recentHours); setClosed('recent'); renderBacklog(); });
  sel.addEventListener('blur', () => { if (ui.closed !== 'recent') { setClosed('recent'); renderBacklog(); } });
  return sel;
}

// Closed tickets: shown by the Open / + N h / All toggle; a search also digs up older ones (the newest few).
// Finished: only tickets that ended (done, canceled, failed) in the last 7 days, newest first.
const DAY_MS = 864e5, WEEK_MS = 7 * DAY_MS, SEARCH_OLD_CAP = 30;
const ENDED = new Set(['done', 'canceled', 'failed']);
const closedAt = t => new Date(t.finished || t.updated || 0).getTime();
// The Updated column's moment: when an ended ticket finished; for an open one, its last state change (else its last edit).
const shownAt = t => (ENDED.has(t.state) ? t.finished : t.changed) || t.updated || '';
// Exact relative time: '12m ago', '1h 20m ago'; from 2 h on, the Pacific clock time ('14:35 PT', 'Nov 12, 14:35 PT', 'Nov 12 2025, 14:35 PT').
// In Chinese: '12分钟前', '1小时20分钟前', '14:35 PT', '11月12日 14:35 PT', '2025年11月12日 14:35 PT'.
const PT_PARTS = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: lang === 'zh' ? 'numeric' : 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const ptParts = d => Object.fromEntries(PT_PARTS.formatToParts(d).map(p => [p.type, p.value]));
export function fmtAgo(iso, now = new Date()) {
  if (!iso) return '';
  const d = new Date(iso);
  const min = Math.floor((now - d) / 60000);
  if (min < 1) return tr('just now');
  if (min < 60) return tr('{n}m ago', { n: min });
  if (min < 120) return min === 60 ? tr('{n}h ago', { n: 1 }) : tr('{h}h {m}m ago', { h: 1, m: min - 60 });
  const p = ptParts(d), n = ptParts(now);
  const clock = `${p.hour}:${p.minute} PT`;
  if (p.year === n.year && p.month === n.month && p.day === n.day) return clock;
  if (lang === 'zh') return `${p.year === n.year ? '' : p.year + '年'}${p.month}月${p.day}日 ${clock}`;
  return `${p.month} ${p.day}${p.year === n.year ? '' : ' ' + p.year}, ${clock}`;
}
const closedRecently = t => Date.now() - closedAt(t) < ui.recentHours * 36e5;
const showsClosed = () => ui.closed !== 'none' || !!ui.q.trim();
const finishedMode = () => ui.closed === 'finished';
function visibleTickets(list) {
  if (finishedMode()) return list.filter(t => ENDED.has(t.state) && Date.now() - closedAt(t) < WEEK_MS).sort((a, b) => closedAt(b) - closedAt(a));
  const out = [], old = [];
  for (const t of list) {
    if (!FINAL.has(t.state) || ui.closed === 'all' || (ui.closed === 'recent' && closedRecently(t))) out.push(t);
    else if (ui.q.trim() && matches(t)) old.push(t);
  }
  old.sort((a, b) => closedAt(b) - closedAt(a));
  return out.concat(old.slice(0, SEARCH_OLD_CAP));
}
const matches = t => {
  if (!ui.q.trim()) return true;
  const hay = `${t.key} ${t.title} ${kidHay(t)} ${(t.labels || []).join(' ')} ${t.assignee || ''} ${t.claimed_by || ''}`.toLowerCase();
  return ui.q.toLowerCase().split(/\s+/).filter(Boolean).every(w => hay.includes(w));
};

const REFRESH = [[0, tr('Off')], [60, tr('{n}m', { n: 1 })], [300, tr('{n}m', { n: 5 })], [600, tr('{n}m', { n: 10 })], [1800, tr('{n}m', { n: 30 })], [3600, tr('{n}h', { n: 1 })]];
function refreshSelect() {
  const wrap = el('label', 'bl-sel bl-refresh'); wrap.title = tr('Auto-refresh this page');
  wrap.append(el('span', null, tr('Auto-refresh')));
  const s = el('select');
  for (const [v, t] of REFRESH) { const o = el('option', null, t); o.value = String(v); if (v === ui.refresh) o.selected = true; s.append(o); }
  s.addEventListener('change', () => { ui.refresh = Number(s.value); store.set('blRefresh', ui.refresh); startBacklogPolling(); ctx.toast(ui.refresh ? tr('Refreshing every {every}', { every: REFRESH.find(r => r[0] === ui.refresh)[1] }) : tr('Auto-refresh off')); });
  wrap.append(s);
  return wrap;
}
function headRight(extra) {
  const r = el('div', 'bl-head-right');
  if (extra) r.append(extra);
  r.append(refreshSelect(), refreshBtn());
  return r;
}
function refreshBtn() {
  const b = el('button', 'btn'); b.title = tr('Reload from the database');
  b.innerHTML = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.9-3.9M4 5v4h4M4 13a8 8 0 0 0 14.9 3.9M20 19v-4h-4"/></svg>';
  b.append(el('span', null, tr('Refresh')));
  b.addEventListener('click', async () => { await loadBacklog({ fresh: true }); renderBacklog(); ctx.toast(tr('Up to date')); });
  return b;
}

function progress(tks) {
  const total = tks.filter(t => t.state !== 'canceled').length;
  const done = tks.filter(t => t.state === 'done').length;
  const bar = el('div', 'bl-progress'); bar.title = tr('{done} of {total} done', { done, total });
  for (const st of ['done', 'in_review', 'in_progress', 'failed', 'todo', 'backlog']) {
    const n = tks.filter(t => t.state === st).length;
    if (!n || !total) continue;
    const seg = el('i', `bl-${st}`); seg.style.flexGrow = String(n); bar.append(seg);
  }
  const wrap = el('div', 'bl-prog-wrap');
  wrap.append(bar, el('span', 'num', `${done}/${total}`));
  return wrap;
}

function runBadge(project) {
  const r = liveRun(project.key);
  if (!r) return null;
  const s = el('span', 'bl-run'); s.title = tr('Orchestrator pid {pid}, started {started}, last heartbeat {ago}', { pid: r.pid, started: ctx.fmtDateTime(r.started), ago: ctx.fmtRelAgo(r.heartbeat) });
  s.append(el('span', 'live-dot busy'), tr('Running'));
  return s;
}

// ---- controls (each one runs an allowlisted `bl` command on the server) ----
async function act(action, key, value) {
  let ok = false;
  try {
    const r = await fetch('/api/backlog/action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-chito': '1' }, body: JSON.stringify({ action, key, value }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    ctx.toast(j.out ? `${key ? key + ': ' : ''}${j.out.split('\n')[0]}` : tr('Done'));
    ok = true;
  } catch (e) { ctx.toast(tr('Failed: {error}', { error: e.message })); }
  refreshTeams();   // memo, ownership: the team data may have changed too
  await loadBacklog({ fresh: true });
  if (bl.ticketKey) bl.ticket = null;
  renderBacklog();
  return ok;
}

function actBtn(label, action, key, value, { confirm = false, confirmText = null, primary = false, title } = {}) {
  const b = el('button', `btn${primary ? ' primary' : ''} bl-act`, label);
  b.type = 'button'; if (title) b.title = title;
  let armed = null;
  b.addEventListener('click', e => {
    e.preventDefault(); e.stopPropagation();
    if (confirm && !armed) {
      const was = [...b.childNodes];   // restored as they were, so an icon button gets its icon back
      b.textContent = confirmText || tr('Confirm {action}?', { action: lang === 'zh' ? label : label.toLowerCase() }); b.classList.add('armed');
      armed = setTimeout(() => { armed = null; b.replaceChildren(...was); b.classList.remove('armed'); }, 3000);
      return;
    }
    clearTimeout(armed); b.disabled = true; act(action, key, value);
  });
  return b;
}

// Words that come from the database as codes; anything not listed shows as stored.
const ROLE = { worker: tr('worker'), created: tr('created'), touched: tr('touched') };
const EVENT = { cluster: tr('cluster'), created: tr('created'), state: tr('state'), claim: tr('claim'), comment: tr('comment'), edit: tr('edit'), dep: tr('dep'), spawn: tr('spawn'), handoff: tr('handoff'), brief: tr('brief'), run: tr('run'), quota: tr('quota'), answer: tr('answer'), milestone: tr('milestone'), project: tr('project'), daemon: tr('daemon'), orchestrator: tr('orchestrator') };
const SESS_KIND = { 'Handoff session': tr('Handoff session'), Briefing: tr('Briefing'), 'Worker session': tr('Worker session'), 'Orchestrator session': tr('Orchestrator session') };
const PRIO = [tr('Urgent'), tr('High'), tr('Normal'), tr('Low'), tr('None')];
const PROJECT_STATUSES = ['planning', 'executing', 'paused', 'done'];
const PSTATE = { planning: tr('Planning'), executing: tr('Executing'), paused: tr('Paused'), done: tr('Done'), archived: tr('Archived'), active: tr('Executing') };
function projState(p) {
  const orphan = isOrphan(p);
  const s = el('span', `bl-pstate ps-${p.status}${orphan ? ' orphan' : ''}`, orphan ? tr('Orphaned') : PSTATE[p.status] || p.status);
  s.title = orphan ? tr('Executing, but its owner ({owner}) stopped responding. Resume it with /backlog-run, or let the daemon adopt it.', { owner: p.owner }) : tr('Project is {status}', { status: PSTATE[p.status] || p.status });
  return s;
}
function isOrphan(p) {
  if (p.status !== 'executing' || p.executor !== 'session' || !p.owner || p.owner === 'daemon') return false;
  if ((bl.data.runs || []).some(r => r.project === p.key && r.status === 'running' && r.alive)) return false;
  const lease = setting(p.key, 'lease_minutes', 30);
  return !p.owner_heartbeat || Date.now() - new Date(p.owner_heartbeat).getTime() > lease * 60e3;
}
const MODES = {
  session: { short: tr('Manual'), title: tr('Manual (SO): you start /backlog-run in a session and it orchestrates until done') },
  auto: { short: tr('Auto'), title: tr('Auto (DSO): the daemon starts a Claude session or bl run coordinator for ready tickets') },
  daemon: { short: tr('Simple'), title: tr('Simple (DQ): the daemon runs one worker per ready ticket, with no orchestrator session') },
};
const CEDAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l4.5 6h-2.5l4 5h-2.5l4 5.5H4.5l4-5.5H6l4-5H7.5z" fill="currentColor"/><path d="M12 19v3" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
function evergreenIcon() {
  const s = el('span', 'bl-ever'); s.innerHTML = CEDAR; s.title = tr('Evergreen: this project never finishes; new tickets keep flowing'); s.setAttribute('role', 'img'); s.setAttribute('aria-label', tr('Evergreen'));
  return s;
}
// Project page: click the name to rename it; Enter or leaving the field saves, Escape cancels.
function nameEditor(p) {
  const t = el('button', 'bl-name-edit', p.name); t.title = tr('Click to rename');
  t.addEventListener('click', () => {
    const inp = el('input', 'bl-name-input'); inp.value = p.name; inp.maxLength = 120; const fit = () => { inp.size = Math.max(12, inp.value.length + 2); }; fit(); inp.addEventListener('input', fit); inp.setAttribute('aria-label', tr('Project name'));
    let done = false;
    const finish = save => {
      if (done) return; done = true;
      const v = inp.value.replace(/\s+/g, ' ').trim();
      if (save && v && v !== p.name) { t.textContent = v; act('project-name', p.key, v); }
      inp.replaceWith(t);
    };
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') finish(true); else if (e.key === 'Escape') finish(false); });
    inp.addEventListener('blur', () => finish(true));
    t.replaceWith(inp); inp.focus(); inp.select();
  });
  return t;
}
// Project page: a tree beside the title, filled when evergreen, hollow when not; click to switch.
function evergreenToggle(p) {
  const on = !!p.evergreen;
  const b = el('button', `bl-ever-toggle${on ? ' on' : ''}`);
  b.innerHTML = on ? CEDAR : CEDAR.replaceAll('fill="currentColor"', 'fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"');
  b.setAttribute('aria-pressed', String(on));
  b.setAttribute('aria-label', tr('Evergreen'));
  b.title = on ? tr('Evergreen: this project never finishes; new tickets keep flowing in. Click to make it a normal project.') : tr('Not evergreen: the project finishes when its tickets are done. Click to make it evergreen.');
  b.addEventListener('click', () => act('project-evergreen', p.key, !on));
  return b;
}
// Lane header chips: the status only when it is news (not Executing), the mode once, evergreen as an icon.
function laneBadges(p) {
  const out = [];
  out.push(execBadge(p));   // the mode chip first, so chips line up across rows; the status word follows it
  if (p.status !== 'executing' || isOrphan(p)) out.push(projState(p));
  if (p.evergreen) out.push(evergreenIcon());
  return out;
}
function execBadge(p) {
  const m = MODES[p.executor] || MODES.session;
  const s = el('span', 'bl-mode', m.short);
  s.title = m.title;
  return s;
}
function workerChoice(harness, model) {
  const legacy = { opus: 'claude:opus', sonnet: 'claude:sonnet', haiku: 'claude:haiku' };
  if (harness === 'claude' && legacy[model]) return legacy[model];
  return WORKER_MODELS.find(choice => choice.harness === harness && choice.model === model)?.id;
}
function workerPicker(key, action, harness, model, projectDefault = false, models = []) {
  const wrap = el('label', 'bl-sel'); wrap.append(el('span', null, 'Model'));
  const select = el('select');
  select.setAttribute('aria-label', projectDefault ? 'Ticket model and harness' : 'Project model and harness');
  if (projectDefault) {
    const opt = el('option', null, 'Project default'); opt.value = ''; select.append(opt);
  } else {
    for (const [id, label] of [['inherit', 'Inherit model list'], ['opus-sol', 'Opus 5.6 → Sol']]) {
      const opt = el('option', null, label); opt.value = id; select.append(opt);
    }
  }
  for (const group of ['Claude Code', 'Pi', 'Codex']) {
    const options = el('optgroup'); options.label = group;
    for (const choice of WORKER_MODELS.filter(choice => choice.group === group)) {
      const opt = el('option', null, `${group} · ${choice.label}`); opt.value = choice.id; options.append(opt);
    }
    select.append(options);
  }
  const preset = models.length === OPUS_SOL.length && models.every((entry, i) =>
    entry.harness === OPUS_SOL[i].harness && entry.model === OPUS_SOL[i].model);
  const current = preset ? 'opus-sol' : models.length ? undefined
    : projectDefault && !harness && !model ? '' : workerChoice(harness, model);
  if (current === undefined) {
    const opt = el('option', null, models.length ? models.map(entry => entry.model).join(' → ') : `Current: ${harness || 'project'} / ${model || 'default'}`);
    opt.value = '__current'; opt.disabled = true; select.prepend(opt);
    select.value = '__current';
  } else select.value = current;
  select.title = 'Changes apply to newly started workers';
  select.addEventListener('change', () => act(action, key, select.value));
  wrap.append(select);
  return wrap;
}
// Which Claude account runs this project (bl account use): shown once there are two or more accounts.
function accountPicker(p) {
  const accts = (setting(p.key, 'accounts', []) || []).map(a => a.name).filter(Boolean);
  if (accts.length < 2) return null;
  const pref = setting(p.key, 'account', 'auto'), fb = setting(p.key, 'account_fallback', true) !== false;
  const limited = setting(p.key, 'account_quota', {}) || {};
  const nowIso = new Date().toISOString();
  const lim = n => limited[n] && limited[n] > nowIso ? ` (${tr('limited')})` : '';
  const wrap = el('label', 'bl-sel'); wrap.append(el('span', null, tr('Account')));
  const select = el('select'); select.setAttribute('aria-label', tr('Claude account'));
  const add = (v, label) => { const o = el('option', null, label); o.value = v; select.append(o); };
  add('auto', tr('In order: {list}', { list: accts.join(' → ') }));
  for (const n of accts) { add(n, `${n}${lim(n)}, ${accts.length > 2 ? tr('then any other') : tr('then the other')}`); add(`${n}!`, `${n}${lim(n)} ${tr('only')}`); }
  select.value = pref === 'auto' || !accts.includes(pref) ? 'auto' : fb ? pref : `${pref}!`;
  select.title = tr('Applies to newly started workers; an account at its usage limit is skipped unless set to only');
  select.addEventListener('change', () => act('project-account', p.key, select.value));
  wrap.append(select);
  return wrap;
}
// Pause stops the project's running sessions at once (bl project pause), so it asks first: the first click
// arms it and says how many sessions will stop; a second click within 3 s pauses.
function pauseBtn(p, label = tr('Pause')) {
  const n = (bl.data.tickets || []).filter(t => t.project === p.key && t.state === 'in_progress').length;
  return actBtn(label, 'project-pause', p.key, null, { confirm: true,
    confirmText: n ? trp(n, 'Stop {n} running session?', 'Stop {n} running sessions?') : tr('Pause? Nothing is running'),
    title: tr('Stops everything in this project now (orchestrators, workers, their dev servers); in-flight tickets go back to todo, and their sessions resume when it runs again') });
}
function lifecycleButtons(p) {   // Start / Pause / Resume, for the project lanes
  const box = el('div', 'bl-ctl');
  if (p.status === 'planning') box.append(actBtn(tr('Start'), 'project-start', p.key, null, { primary: true, title: tr('Move to executing so its executor picks up ready tickets') }));
  if (p.status === 'executing') box.append(pauseBtn(p));
  if (p.status === 'paused') box.append(actBtn(tr('Resume'), 'project-resume', p.key, null, { primary: true }));
  return box;
}
// Run icon by the project title: ⏸ pauses an executing project (asks first), ▶ resumes a paused one or starts one
// in planning. The rest of the lifecycle (back to planning, orchestration, model, archive) is on the Details tab.
const ICON_PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5v14M15 5v14"/></svg>';
const ICON_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="fill" d="M8 5l11 7-11 7z"/></svg>';
function runIcon(p) {
  let b, icon, label;
  if (p.status === 'executing') { b = pauseBtn(p, ''); icon = ICON_PAUSE; label = tr('Pause'); }
  else if (p.status === 'paused') { b = actBtn('', 'project-resume', p.key, null, { title: tr('Resume') }); icon = ICON_PLAY; label = tr('Resume'); }
  else if (p.status === 'planning') { b = actBtn('', 'project-start', p.key, null, { title: tr('Start') + ': ' + tr('Move to executing so its executor picks up ready tickets') }); icon = ICON_PLAY; label = tr('Start'); }
  else return null;
  b.className = 'bl-run-icon bl-act';
  b.innerHTML = icon; b.setAttribute('aria-label', label);
  return b;
}
function projectSetup(p) {
  const box = el('div', 'bl-ctl bl-proj-setup');
  {
    if (p.status !== 'planning') box.append(actBtn(tr('Back to planning'), 'project-plan', p.key));
    const seg = el('div', 'seg bl-seg'); seg.title = tr('Orchestration: who runs this project');
    for (const ex of ['session', 'daemon']) {   // Auto (daemon-started orchestrator sessions) is retired: Manual or Simple only
      const b = el('button', null, MODES[ex].short); b.title = MODES[ex].title; b.setAttribute('aria-checked', String(p.executor === ex));
      b.addEventListener('click', () => { if (p.executor !== ex) act('project-executor', p.key, ex); });
      seg.append(b);
    }
    const lab = el('span', 'bl-cap', tr('Orchestration')); box.append(lab, seg);
    const harness = setting(p.key, 'harness', 'claude');
    box.append(workerPicker(p.key, 'project-worker', harness, setting(p.key, 'model', harness === 'claude' ? 'opus' : ''), false, setting(p.key, 'worker_models', [])));
    const ap = accountPicker(p);
    if (ap) box.append(ap);
  }
  if (p.status !== 'archived') { const a = actBtn(tr('Archive'), 'project-archive', p.key, null, { confirm: true }); a.classList.add('bl-archive'); box.append(a); }
  return box;
}


// A cog by daemon facts: opens Settings → Daemon (app.js handles [data-settings]); a plain link for new tabs.
function daemonCog() {
  const a = el('a', 'bl-cog');
  a.href = '/settings/daemon';
  a.dataset.settings = 'daemon';
  a.title = tr('Daemon settings');
  a.setAttribute('aria-label', tr('Daemon settings'));
  a.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
  // Open the panel over the page as it is (no reload); modifier clicks still open the link in a new tab.
  a.addEventListener('click', e => {
    e.stopPropagation();
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    document.dispatchEvent(new CustomEvent('chito:settings', { detail: 'daemon' }));
  });
  return a;
}

// The daemon as part of the page's summary line: a dot, its state, what it's doing, and Pause/Resume as a link.
// Heartbeat and the parallel cap are in the tooltip. A usage-limit pause still gets its own notice (daemonQuota).
function daemonInline() {
  const d = bl.data.daemon;
  const cap = setting(null, 'global_max_parallel', 6);
  const wrap = el('span', 'bl-daemon-inline');
  const dot = el('span', 'live-dot' + (d?.alive && d.enabled ? ' busy' : ''));
  const state = !d || !d.alive ? tr('Daemon not running') : d.enabled ? tr('Daemon running') : tr('Daemon paused');
  const label = el('span', `bl-daemon-state${!d?.alive ? ' off' : d.enabled ? '' : ' paused'}`, state);
  const workers = bl.data.tickets.filter(x => x.state === 'in_progress' && (x.claimed_by || '').startsWith('daemon:')).length;
  const runs = d?.runsToday ?? 0;
  wrap.title = [tr('up to {n} at once', { n: cap }), d?.heartbeat ? tr('heartbeat {ago}', { ago: ctx.fmtRelAgo(d.heartbeat) }) : null].filter(Boolean).join(' · ');
  wrap.append(dot, label);
  if (d?.alive) wrap.append(el('span', 'bl-daemon-fact', [workers ? trp(workers, '{n} queue worker', '{n} queue workers') : null, trp(runs, '{n} run today', '{n} runs today')].filter(Boolean).join(', ')));
  if (d?.alive) {
    const b = actBtn(d.enabled ? tr('Pause') : tr('Resume'), d.enabled ? 'daemon-pause' : 'daemon-resume', null, null,
      { title: d.enabled ? tr('Workers already running finish; nothing new starts') : tr('Resume daemon') });
    b.classList.add('bl-daemon-link'); wrap.append(b);
  } else { const hint = el('span', 'bl-daemon-hint'); hint.append(tr('Start it with '), el('code', null, 'bl daemon install')); wrap.append(hint); }
  wrap.append(daemonCog());
  return wrap;
}
function daemonQuota() {
  const d = bl.data.daemon;
  const providers = Object.entries(d?.quota?.providers || {});
  if (!d?.quota?.until && !providers.length) return null;
  const q = el('div', 'bl-quota');
  q.append(el('b', null, tr('Usage limit hit.')));
  if (d.quota.until) q.append(tr(' Nothing new starts until {until}; the tickets that hit it went back to todo without using an attempt.', { until: ctx.fmtDateTime(d.quota.until) }));
  for (const [name, until] of providers) q.append(` ${name} · ${ctx.fmtDateTime(until)}.`);
  if (d.quota.last?.ticket) q.append(tr(' Last: {key}.', { key: d.quota.last.ticket }));
  q.append(actBtn(tr('Retry now'), 'quota-clear', null, null, { title: tr('Clear the pause; the next claims try again') }));
  return q;
}

// One line on the Overview: the goal checker's nudge budget (bl goal status shows the same numbers).
function goalNudgeLine() {
  const g = bl.data.goal;
  if (!g || g.mode === 'off') return null;
  const line = el('div', 'bl-goal-line');
  line.title = tr('After a worker says a ticket is done, a Sonnet check compares it with the goal; when it looks unfinished, the worker session gets one push to recheck. The budget caps nudges per finished ticket over the window.');
  line.append(el('b', null, tr('Goal nudges ({h}h):', { h: g.hours })),
    tr(' {n} / {allowed} allowed ({rate} per ticket, {finished} finished)', { n: g.nudges, allowed: g.allowed, rate: g.rate, finished: g.finished }),
    el('span', 'bl-goal-fact', tr('checks {n}, flagged {f}', { n: g.checks, f: g.flagged })),
    el('span', 'bl-goal-fact', g.mode === 'on' ? tr('nudging on') : tr('shadow mode: logged only')));
  return line;
}

function executorOf(t) {
  const c = t.claimed_by || '';
  if (c.startsWith('daemon:')) return [tr('Queue worker'), 'ex-queue'];
  if (c.startsWith('orchs:')) return [tr('Auto orchestrator'), 'ex-orch'];
  if (c.startsWith('orch:')) return ['bl run', 'ex-orch'];
  if (c.startsWith('cc:')) return [tr('Session'), 'ex-session'];
  if (c === 'chito') return ['chito', ''];
  return [c || '', ''];
}
function workerSession(t) {
  const ws = (t.sessions || []).filter(s => !s.missing);
  return ws.find(s => s.role === 'worker') || ws[0] || null;
}
function inFlight(tks) {
  const rows = tks.filter(t => t.state === 'in_progress').sort((a, b) => (a.started || '') < (b.started || '') ? -1 : 1);
  const wrap = el('div', 'bl-flight');
  if (!rows.length) { wrap.append(el('div', 'bl-flight-empty', tr('Nothing running right now.'))); return wrap; }
  for (const t of rows) {
    const r = linkTo(el('a', 'bl-flight-row'), openPath(t));
    const [ex, cls] = executorOf(t);
    const since = runSince(t);
    const sess = workerSession(t);
    const ttl = el('span', 'bl-flight-title', t.title);
    const cl = clusterChip(t); if (cl) ttl.append(' ', cl);
    if (t.touching) { ttl.append(el('span', 'bl-flight-touch', tr('touching: {what}', { what: t.touching }))); }
    r.append(stateIcon('in_progress'), el('span', 'num bl-flight-key', t.key), ttl,
      el('span', 'bl-flight-model', [t.spawn?.model, runHow(t, since)[0]].filter(Boolean).join(' · ')),
      runTag(t, 'bl-flight-since'));
    r.title = `${ex}${t.claimed_by ? ` (${t.claimed_by})` : ''}`;
    if (sess) { const a = sessionLink(sess, tr('Session')); a.classList.add('bl-flight-sess'); r.append(a); }
    else r.append(el('span', 'bl-flight-sess none', tr('no session yet')));
    wrap.append(r);
    const kl = kidList(t); if (kl) wrap.append(kl);
  }
  return wrap;
}

// ---- who is executing a project ----
// The orchestrator session is where general instructions for a project go, so its link is a button, not a footnote.
function orchLink(s, compact, last = false) {
  const a = sessionLink(s, compact ? (last ? tr('Last orchestrator') : tr('Orchestrator')) : (last ? tr('Open the last orchestrator session') : tr('Open the orchestrator session')));
  a.classList.add('btn', 'bl-orch-link');
  a.title = tr('{title}: give the orchestrator general instructions for this project here', { title: s.title || s.id });
  return a;
}
// Standing instructions: every orchestrator run and every worker prompt in this project gets them, and a running
// orchestrator re-reads them each round (bl instructions KEY).
function instructionsBox(p) {
  const box = el('details', 'bl-instr');
  const sum = el('summary', null, tr('Standing instructions'));
  sum.append(el('span', 'bl-instr-hint', p.instructions ? tr(' every orchestrator and worker in this project follows these') : tr(' none yet: guidance every orchestrator and worker here should follow')));
  const ta = el('textarea'); ta.value = p.instructions || ''; ta.rows = 4; ta.placeholder = tr('For example: deploy only at milestones. Always add a unit test. Leave the billing code alone.');
  ta.addEventListener('keydown', e => e.stopPropagation());
  const save = el('button', 'btn primary', tr('Save')); save.type = 'button';
  save.addEventListener('click', () => { save.disabled = true; act('project-instructions', p.key, ta.value); });
  const row = el('div', 'bl-instr-row'); row.append(save, el('span', 'bl-instr-hint', tr('A running orchestrator picks changes up at its next round.')));
  box.append(sum, ta, row);
  return box;
}
// The project area (bl area KEY): memory every worker follows, recent messages between workers. Each worker prompt
// includes it, with what every in-flight ticket is touching.
function projectArea(p) {
  const notes = (bl.data.notes || []).filter(n => n.project === p.key);
  const mem = notes.filter(n => n.kind === 'memory'), msgs = notes.filter(n => n.kind === 'msg');
  const box = el('details', 'bl-instr bl-area');
  const sum = el('summary', null, tr('Project area'));
  sum.append(el('span', 'bl-instr-hint', tr(' memory and messages every worker in this project sees (bl area {key})', { key: p.key })));
  box.append(sum);
  const list = (title, rows, forget) => {
    box.append(el('div', 'bl-area-h', title));
    if (!rows.length) { box.append(el('div', 'bl-area-empty', forget ? tr('No project memory yet.') : tr('No messages in the last 7 days.'))); return; }
    const ul = el('ul', 'bl-area-list');
    for (const n of rows) {
      const li = el('li');
      li.append(el('span', 'bl-area-body', n.body));
      const who = n.ticket || n.actor || '';
      li.append(el('span', 'num bl-area-meta', `${who ? who + ' · ' : ''}${ctx.fmtRel(n.created)}`));
      if (forget) li.append(actBtn(tr('Forget'), 'note-forget', String(n.id), null, { confirm: true, title: tr('Retire this note; workers stop seeing it') }));
      ul.append(li);
    }
    box.append(ul);
  };
  list(tr('Memory'), mem, true);
  list(tr('Messages'), msgs, false);
  const ta = el('textarea'); ta.rows = 2; ta.placeholder = tr('A fact or decision every worker here should follow, e.g. Generate groups are land, terrain, type.');
  ta.addEventListener('keydown', e => e.stopPropagation());
  const add = el('button', 'btn primary', tr('Add to memory')); add.type = 'button';
  add.addEventListener('click', () => { if (!ta.value.trim()) return; add.disabled = true; act('project-memo', p.key, ta.value); });
  const row = el('div', 'bl-instr-row'); row.append(add);
  box.append(ta, row);
  return box;
}
function execLine(p, compact) {
  const ex = p.execution || {};
  const box = el('div', 'bl-execline');
  if (p.status !== 'executing') return null;
  if (p.quota?.until) {
    box.classList.add('warn');
    box.append(el('span', null, tr('Usage limit: new work paused until {until}', { until: ctx.fmtDateTime(p.quota.until) })));
  }
  if (p.executor === 'auto') {
    const d = bl.data.daemon;
    const o = ex.orchestrator;
    if (o) {
      const row = el('span', 'bl-execrun');
      row.append(el('span', 'live-dot busy'), el('span', null, tr('Orchestrator running')), orchLink(o, compact));
      box.append(row);
    } else {
      box.append(el('span', null, !d?.alive ? tr('Daemon not running') : !d.enabled ? tr('Daemon paused') : d.quota?.until ? tr('Waiting for the usage limit to reset') : compact ? tr('Idle') : tr('Idle; the daemon starts an orchestrator when tickets are ready')));
      if (!d?.alive || !d?.enabled || d?.quota?.until) box.classList.add('warn');
      const last = (p.orchSessions || [])[0];
      if (last) box.append(orchLink(last, compact, true));
    }
    return box;
  }
  if (p.executor === 'daemon') {
    const d = bl.data.daemon;
    const n = (ex.workers || []).length;
    const down = !d?.alive || !d?.enabled;
    // On the project page In flight already lists the running work and the daemon's settings are in the side panel,
    // so the line shows only when something is wrong (daemon down or paused, usage limit).
    if (!compact && !down) return p.quota?.until ? box : null;
    box.append(el('span', null, !d?.alive ? tr('Daemon not running') : !d.enabled ? tr('Daemon paused') : n ? tr('{n} working', { n }) : tr('Idle')));
    if (down) box.classList.add('warn');
    return box;
  }
  if (ex.runs?.length) {
    for (const r of ex.runs) {
      const row = el('span', 'bl-execrun');
      row.append(el('span', 'live-dot busy'), el('span', null, tr('Orchestrator pid {pid}', { pid: r.pid })));
      if (r.session) row.append(orchLink(r.session, compact)); else row.append(el('span', null, tr('launching its session')));
      row.title = tr('bl run started {started}; heartbeat {ago}', { started: ctx.fmtDateTime(r.started), ago: ctx.fmtRelAgo(r.heartbeat) });
      box.append(row);
    }
    return box;
  }
  if (ex.owner?.session) {
    const row = el('span', 'bl-execrun');
    row.append(el('span', 'live-dot' + (isOrphan(p) ? '' : ' busy')), el('span', null, isOrphan(p) ? tr('Owner session went quiet') : tr('Run by session')),
      orchLink(ex.owner.session, compact));
    box.append(row);
    if (isOrphan(p)) box.classList.add('warn');
    return box;
  }
  const ready = bl.data.tickets.filter(t => t.project === p.key && isReady(t)).length;
  if (!ready) return null;
  box.classList.add('warn');
  box.append(el('span', null, tr('{n} ready, no orchestrator running', { n: ready })));
  const hint = el('code', null, `/backlog-run ${p.key}`); hint.title = tr('Run it from a Claude Code session, or switch the executor to Daemon');
  box.append(hint);
  return box;
}

// ---- usage (nominal cost from transcripts) ----
const fmtTok = n => n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n || 0);
const fmtCost = u => u ? `$${u.cost < 10 ? u.cost.toFixed(2) : Math.round(u.cost)}${u.unpriced ? '+' : ''}` : '';
// Active time across a ticket's sessions: 24m, 1h 5m.
const fmtSpent = ms => { const m = Math.round((ms || 0) / 60e3); return m < 1 ? '<1m' : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`; };
const fmtTimeCost = u => u ? (u.ms != null ? `${fmtSpent(u.ms)} | ${fmtCost(u)}` : fmtCost(u)) : '';
function usageTitle(u) {
  if (!u) return '';
  return `${tr('Nominal list-price cost (not billed on a subscription)')}\n${tr('{n} model turns', { n: u.turns })} · ${(u.models || []).join(', ')}\n` +
    tr('input {input} · output {output} · cache read {cacheRead} · cache write {cacheWrite}', { input: fmtTok(u.input), output: fmtTok(u.output), cacheRead: fmtTok(u.cacheRead), cacheWrite: fmtTok(u.cacheWrite) });
}
function usageStat(label, u) {
  const s = el('span', 'bl-usage');
  s.append(el('span', null, label), el('b', 'num', fmtTimeCost(u)), factRow('num', tr('{n} turns', { n: u.turns }), tr('{n} tokens', { n: fmtTok(u.tokens) })));
  s.title = usageTitle(u);
  return s;
}

// PRs shipped: distinct PRs of the project's tickets that merged (by GitHub state; unknown state counts when the ticket is done).
function shippedPrs(tks) {
  const urls = new Set();
  for (const t of tks) for (const pr of t.prs || []) {
    const st = ((ctx.getPr ? ctx.getPr(pr.url) : null)?.state || '').toUpperCase();
    if (st === 'MERGED' || (!st && t.state === 'done')) urls.add(pr.url.toLowerCase());
  }
  return urls.size;
}
// The project's usage line, right-aligned between the name and the tabs:
// Total time | $ · turns · tokens | $ / PR shipped | N PRs shipped [i]; the [i] pop-up splits the total.
function usageLine(p, tks) {
  if (!p.usage) return null;
  const row = el('div', 'bl-usage-row bl-usage-top'); if (p.all) row.dataset.all = '1'; else row.dataset.project = p.key;
  row.append(usageStat(tr('Total'), p.usage));
  const n = shippedPrs(tks);
  if (n) {
    const per = el('span', 'bl-usage');
    per.append(el('b', 'num', fmtCost({ cost: p.usage.cost / n, unpriced: p.usage.unpriced })), el('span', null, tr('/ PR shipped')));
    per.title = tr('Total cost divided by the PRs shipped');
    row.append(el('span', 'bl-usage-sep', '|'), per);
  }
  const ship = el('span', 'bl-usage');
  ship.append(el('b', 'num', String(n)), el('span', null, n === 1 ? tr('PR shipped') : tr('PRs shipped')));
  ship.title = p.all ? tr('Merged PRs from all projects\' tickets') : tr('Merged PRs from this project\'s tickets');
  row.append(el('span', 'bl-usage-sep', '|'), ship);
  const parts = [[tr('Execution'), p.execUsage], [tr('Orchestration'), p.sharedUsage]].filter(([, u]) => u);
  if (parts.length) {
    const id = p.all ? 'bl-usage-pop-all' : `bl-usage-pop-${p.key}`;
    const btn = el('button', 'bl-usage-info'); btn.type = 'button';
    btn.setAttribute('popovertarget', id); btn.setAttribute('aria-label', tr('Usage breakdown'));
    btn.title = tr('Usage breakdown');
    btn.innerHTML = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>';
    const pop = el('div', 'bl-usage-pop'); pop.id = id; pop.setAttribute('popover', '');
    for (const [label, u] of parts) { const r = usageStat(label, u); r.classList.add('bl-usage-pop-row'); pop.append(r); }
    pop.append(el('div', 'bl-usage-note', tr('Execution: sessions working one ticket. Orchestration: orchestrator sessions and sessions shared by several tickets.')));
    const place = () => {   // under the button, right edges aligned
      const b = btn.getBoundingClientRect();
      pop.style.top = `${b.bottom + 6}px`; pop.style.left = `${Math.max(8, b.right - pop.offsetWidth)}px`;
    };
    // Remember it's open, so a refresh (which redraws the page) shows it again in place.
    pop.addEventListener('toggle', e => { ui.usagePopOpen = e.newState === 'open'; if (ui.usagePopOpen) place(); });
    row.append(btn, pop);
    if (ui.usagePopOpen) requestAnimationFrame(() => { if (pop.isConnected && !pop.matches(':popover-open')) pop.showPopover(); });
  }
  return row;
}

// ---- results ----
// Under a finished ticket's title: links to what it made (arti docs, other pages; PRs have their own column) and one line of what it did.
const URL_RE = /https?:\/\/[^\s)\]>,'"]+/g;
const BOILER_RE = /^(pr \d+ merged|merged|squash|db:|not deployed|deployed|pr #|pr https|arti:|local main|live |where the code is)/i;
function resultLine(t) {
  if (t.state !== 'done' || !t.result) return null;
  const urls = [...new Set((t.result.match(URL_RE) || []).map(u => u.replace(/[.;:]+$/, '')))];
  const links = [];
  for (const u of urls) {
    if (/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(u)) continue;      // PRs come from t.prs below
    let label;
    try { const x = new URL(u); label = /arti\./.test(x.host) ? tr('doc: {slug}', { slug: x.pathname.split('/')[2] || x.host }) : x.host.replace(/^www\./, ''); } catch { continue; }
    if (/^localhost|^127\./.test(label)) continue;
    const a = el('a', 'bl-res-link', label); a.href = u; a.target = '_blank'; a.rel = 'noopener'; a.title = u;
    // A link in a ticket row opens its page in a new tab; it doesn't also open the ticket.
    a.addEventListener('click', e => e.stopPropagation());
    links.push(a);
    if (links.length >= 2) break;
  }
  const text = t.result.replace(URL_RE, '').replace(/[*_`#>]/g, '').replace(/\(\s*\)/g, '').replace(/\s+/g, ' ').trim();
  const sentences = text.split(/(?<=[.!?])\s+|\s\|\s/).map(x => x.trim()).filter(Boolean);
  let one = sentences.find(x => !BOILER_RE.test(x) && x.length > 12) || '';
  if (one.length > 140) one = one.slice(0, 137).replace(/\s\S*$/, '') + '…';
  if (!links.length && !one) return null;
  const row = el('div', 'bl-res');
  row.append(...links);
  if (one) row.append(el('span', 'bl-res-text', one));
  row.title = tr('Result: the full text is in the details');
  return row;
}

// ---- PRs ----
function prChips(t, max = 3) {
  const out = [];
  for (const pr of (t.prs || []).slice(0, max)) {
    const gh = ctx.getPr ? ctx.getPr(pr.url) : null;
    const st = gh?.state || 'UNKNOWN';
    const a = el('a', `bl-pr st-${st}`);
    a.href = pr.url; a.target = '_blank'; a.rel = 'noopener';
    a.title = `${pr.repo || ''} #${pr.number}${gh?.title ? ' · ' + gh.title : ''} · ${PR_STATE[st] || st.toLowerCase()}`;
    a.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V9a3 3 0 0 0-3-3h-3"/></svg>';
    a.append(el('span', 'num', `#${pr.number}`));
    // A link in a ticket row opens its page in a new tab; it doesn't also open the ticket.
    a.addEventListener('click', e => e.stopPropagation());
    out.push(a);
  }
  if ((t.prs || []).length > max) out.push(el('span', 'num bl-pr-more', `+${t.prs.length - max}`));
  return out;
}

// ---- milestones ----
const PR_STATE = { OPEN: tr('open'), DRAFT: tr('draft'), MERGED: tr('merged'), CLOSED: tr('closed'), UNKNOWN: tr('unknown') };
// A milestone's short name: the code its title starts with ("M0 Spike: …" → M0, "M0b Shape v2" → M0b), else its
// key's number. Keys are numbered in creation order, so a milestone inserted later (M0b) would otherwise show as M3.
const MS_CODE = /^(M\d+[a-z]?)\b[\s:·-]*/i;
function msName(m) { const x = MS_CODE.exec(m.title || ''); return x ? x[1] : m.key.slice(m.project.length + 1); }
function msTitle(m) { return MS_CODE.test(m.title || '') ? m.title.replace(MS_CODE, '') : m.title; }
const MS_LABEL = { planned: tr('Planned'), active: tr('Active|milestone'), reached: tr('Reached'), showcased: tr('Showcased'), accepted: tr('Accepted'), canceled: tr('Canceled') };
function msTrigger(m) {
  if (m.trigger === 'deploy') return tr('On deploy ({gate})', { gate: m.gate || '?' });
  if (m.trigger === 'manual') return tr('Manual');
  return tr('When all done');
}
// The showcase page on arti (the newest one recorded), if the showcase has one.
function showcasePage(m) { return [...(m.showcases || [])].reverse().find(sc => sc.url && /arti\.voltcouch\.com\/s\//.test(sc.url))?.url || null; }
// Open showcase · Accept · Reopen, for a milestone whose showcase waits on you.
function msActions(m) {
  const box = el('div', 'bl-ms-acts');
  const page = showcasePage(m);
  if (page) { const a = el('a', 'btn bl-act', tr('Open showcase')); a.href = page; a.target = '_blank'; a.rel = 'noopener'; a.title = tr('The showcase page on arti'); box.append(a); }
  box.append(actBtn(tr('Accept'), 'milestone-accept', m.key, null, { primary: true, title: tr('The showcase looks good: mark the milestone accepted') }),
    actBtn(tr('Reopen'), 'milestone-reopen', m.key, null, { confirm: true, title: tr('Not good enough: put the milestone back to active') }));
  return box;
}
function msTickets(m) { return bl.data.tickets.filter(t => t.milestone === m.key && t.key !== m.showcase_ticket); }
function showcaseItems(m, big) {
  const box = el('div', big ? 'bl-shows big' : 'bl-shows');
  for (const sc of m.showcases || []) {
    const it = el('div', `bl-show k-${sc.kind}`);
    if (sc.file && /\.(png|jpe?g|gif|webp|svg)$/i.test(sc.file)) {
      const a = el('a'); a.href = `/api/backlog/showcase?f=${encodeURIComponent(sc.file)}`; a.target = '_blank'; a.rel = 'noopener';
      a.dataset.lb = ''; a.dataset.caption = sc.note || '';
      const img = el('img'); img.src = a.href; img.alt = sc.note || 'showcase'; img.loading = 'lazy';
      a.append(img); it.append(a);
    } else if (sc.file) {
      const a = el('a', 'bl-show-link', sc.file.split('/').pop()); a.href = `/api/backlog/showcase?f=${encodeURIComponent(sc.file)}`; a.target = '_blank'; a.rel = 'noopener'; it.append(a);
    }
    if (sc.url) { const a = el('a', 'bl-show-link', sc.url.replace(/^https?:\/\//, '')); a.href = sc.url; a.target = '_blank'; a.rel = 'noopener'; it.append(a); }
    if (sc.note) it.append(el('div', 'bl-show-note', sc.note.length > 220 && !big ? sc.note.slice(0, 220) + '…' : sc.note));
    box.append(it);
  }
  return box;
}
// ---- wrap-up report: what a finished project achieved (bl project report; the daemon writes one per finish) ----
const RUNNABLE = new Set(['todo', 'in_progress', 'in_review', 'failed']);
// When the project finished (the last ticket that went final), or null while it still has runnable work. Mirrors bl's project_finish.
function projFinish(p, tks = bl.data.tickets.filter(t => t.project === p.key)) {
  if (!['executing', 'paused', 'done'].includes(p.status) || !tks.some(t => t.state === 'done')) return null;
  if (p.status !== 'done' && (p.evergreen || tks.some(t => RUNNABLE.has(t.state) && !(t.assignee === 'human' && t.state === 'todo')))) return null;
  return tks.filter(t => FINAL.has(t.state)).map(t => t.finished || t.updated || '').sort().pop() || null;
}
const reportOf = p => p.meta?.report || null;
// Hidden with × (bl project report --hide) until shown again or a report for a new finish is written (bl drops the flag then).
const reportHidden = p => !!p.meta?.wrapup?.hidden;
// Opened once (the modal, or the project page at #report): seen, so its Execution Summary row goes away until a report
// for a new finish comes (bl keeps seen_at across a Regenerate of the same finish).
const reportSeen = p => !!p.meta?.report?.seen_at;
function markSeen(p, { render = true } = {}) {
  const r = reportOf(p);
  if (!r || r.seen_at) return;
  r.seen_at = new Date().toISOString();   // locally right away; the board reloads with bl's copy
  fetch('/api/backlog/action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-chito': '1' }, body: JSON.stringify({ action: 'project-report-seen', key: p.key }) })
    .then(res => { if (!res.ok) throw new Error(res.statusText); if (render) return loadBacklog({ fresh: true }).then(() => renderBacklog()); })
    .catch(e => { delete r.seen_at; ctx.toast(tr('Failed: {error}', { error: e.message })); });
}
function hideBtn(p, cls = 'bl-report-x') {
  const b = el('button', cls, '×'); b.type = 'button';
  b.title = tr('Hide the wrap-up report'); b.setAttribute('aria-label', tr('Hide the wrap-up report'));
  b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); b.disabled = true; act('project-report-hide', p.key, true); });
  return b;
}
// Running or requested in the last 15 minutes (a crashed session's pid would otherwise read as busy forever).
const wrapupBusy = p => { const w = p.meta?.wrapup; const at = w?.pid ? w.started : w?.requested; return !!at && Date.now() - Date.parse(at) < 15 * 6e4; };
function regenBtn(p) {
  const has = !!reportOf(p);
  const b = actBtn(wrapupBusy(p) ? tr('Writing…') : has ? tr('Regenerate') : tr('Write report'), 'project-report', p.key, null,
    { title: tr('A Sonnet session (re)writes the wrap-up report from the tickets; the daemon starts it within a few seconds') });
  if (wrapupBusy(p)) b.disabled = true;
  return b;
}
function reportMd(text) {
  const d = md(text);
  d.classList.add('bl-report-md');
  for (const a of d.querySelectorAll('a[href]')) { a.target = '_blank'; a.rel = 'noopener'; }
  return d;
}
function reportStatus(p) {
  const r = reportOf(p), w = p.meta?.wrapup;
  if (wrapupBusy(p)) return tr('Writing the wrap-up report…');
  if (w?.error && !r) return tr('The wrap-up report failed: {err}', { err: w.error.slice(0, 160) });
  return r ? '' : tr('No wrap-up report yet.');
}
// The full report at the top of the project page.
function reportBox(p) {
  const r = reportOf(p);
  if (!r && !projFinish(p) && !wrapupBusy(p)) return null;
  if (reportHidden(p)) {
    const show = el('button', 'bl-report-show', tr('Show wrap-up report')); show.type = 'button'; show.id = 'report';
    show.addEventListener('click', () => { show.disabled = true; act('project-report-hide', p.key, false); });
    return show;
  }
  if (location.hash === '#report') markSeen(p, { render: false });
  const box = el('details', 'bl-sec bl-report'); box.id = 'report'; box.open = store.get('reportOpen', true);
  box.addEventListener('toggle', () => store.set('reportOpen', box.open));
  const sum = el('summary'); sum.append(el('h2', 'bl-h2', tr('Wrap-up report')));
  const meta = el('span', 'bl-report-meta');
  if (r?.at) { const t = el('span', null, tr('written {ago}', { ago: ctx.fmtRelAgo(r.at) })); t.title = `${ctx.fmtDateTime(r.at)}${r.model ? ' · ' + r.model : ''}${r.by ? ' · ' + r.by : ''}`; meta.append(t); }
  const fin = projFinish(p);
  if (r?.sig && fin && r.finished_at && r.finished_at < fin) meta.append(el('span', 'bad', tr('older than the last finish')));
  sum.append(meta, regenBtn(p), hideBtn(p));
  box.append(sum);
  const st = reportStatus(p); if (st) box.append(el('div', 'bl-report-status', st));
  if (r?.md) box.append(reportMd(r.md));
  return box;
}
// A finished project's wrap-up report as one ticket-like row, "Execution Summary", with when the report was written;
// a click pops the report up in a modal (cmd/ctrl-click still opens the project page at #report).
// Not for evergreen projects (they never finish), nor once the report is hidden or seen.
const hasSummary = p => !p.evergreen && !reportHidden(p) && !reportSeen(p) && !!(reportOf(p) || wrapupBusy(p) || projFinish(p));
const SUMMARY_IC = '<svg class="ic" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 12h5M10 16h5"/></svg>';
function summaryRow(p) {
  const r = reportOf(p);
  const row = linkTo(el('a', 'bl-compact-row bl-compact-summary'), projPath(p.key) + '#report');
  row.addEventListener('click', e => { if (e.target.closest('button')) return; if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return; e.preventDefault(); e.stopPropagation(); openReportModal(p); }, true);
  const ic = el('span', 'bl-summary-ic'); ic.innerHTML = SUMMARY_IC;
  const at = r?.at;
  const ago = el('span', 'num bl-compact-since', at ? ctx.fmtRel(at) : ''); ago.title = at ? tr('Written {when}', { when: ctx.fmtDateTime(at) }) : '';
  const title = el('span', 'bl-compact-title', tr('Execution Summary'));
  if (r) { const dot = el('span', 'bl-new-dot'); dot.title = tr('New: not opened yet'); dot.setAttribute('aria-label', tr('new')); title.append(dot); }
  row.append(ic, el('span', 'num', ''), title,
    el('span', 'bl-compact-why', r ? '' : reportStatus(p)), el('span', 'bl-compact-exec', wrapupBusy(p) ? tr('Writing…') : ''), ago, hideBtn(p));
  return row;
}
function openReportModal(p) {
  const m = el('div', 'bl-modal');
  const card = el('div', 'bl-modal-card bl-report-modal');
  const head = el('div', 'bl-modal-head');
  const r = reportOf(p);
  head.append(el('b', null, tr('Execution Summary')), el('span', 'num', p.key), el('span', null, p.name));
  if (r?.at) { const t = el('span', null, tr('written {ago}', { ago: ctx.fmtRelAgo(r.at) })); t.title = `${ctx.fmtDateTime(r.at)}${r.model ? ' · ' + r.model : ''}`; head.append(t); }
  const regen = regenBtn(p); regen.classList.add('bl-report-regen');
  const close = el('button', 'btn icon'); close.title = tr('Close (Esc)');
  close.innerHTML = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  const hide = el('button', 'btn bl-act', tr('Hide')); hide.type = 'button'; hide.title = tr('Hide the wrap-up report');
  hide.addEventListener('click', () => { done(); act('project-report-hide', p.key, true); });
  head.append(regen, hide, close);
  const body = el('div', 'bl-report-body');
  const st = reportStatus(p); if (st) body.append(el('div', 'bl-report-status', st));
  if (r?.md) body.append(reportMd(r.md));
  card.append(head, body);
  m.append(card);
  // closing re-renders the board, so the row of the report just seen goes away
  const done = () => { m.remove(); document.removeEventListener('keydown', esc, true); renderBacklog(); };
  const esc = e => { if (e.key === 'Escape') { e.stopPropagation(); done(); } };
  close.addEventListener('click', done);
  m.addEventListener('click', e => { if (e.target === m) done(); });
  document.addEventListener('keydown', esc, true);
  document.body.append(m);
  markSeen(p, { render: false });
}
// When a project is actually done (marked done, or every ticket closed), or null. Projects with open work, even
// tickets only a human can pick up, don't count.
function doneAt(p, tks) {
  if (p.status !== 'done' && !(tks.length && tks.every(t => FINAL.has(t.state)))) return null;
  return projFinish(p, tks);
}
// Projects tab: a done project shows only when it finished inside the Tickets window (Open hides it, + N h keeps the
// last N hours, All keeps every one). Searching shows it regardless.
function doneInWindow(at) {
  if (ui.closed === 'all') return true;
  if (ui.closed !== 'recent') return false;
  return Date.now() - Date.parse(at) < ui.recentHours * 36e5;
}
// Overview: projects that finished in the last 7 days, folded by default; each is a collapsed project row with its
// Execution Summary row under it.
function recentlyFinished(projects, all) {
  const days = Number(setting(null, 'wrapup_window_days', 7)) || 7;
  const since = new Date(Date.now() - days * 864e5).toISOString().replace(/\.\d+Z$/, 'Z');
  const list = projects.map(p => ({ p, at: projFinish(p, all.filter(t => t.project === p.key)) }))
    .filter(x => x.at && x.at >= since).sort((a, b) => (a.at < b.at ? 1 : -1));
  if (!list.length) return null;
  const sec = el('details', 'bl-recent'); sec.open = store.get('recentOpen', false);
  sec.addEventListener('toggle', () => store.set('recentOpen', sec.open));
  const sum = el('summary'); sum.append(el('h2', 'bl-h2', tr('Recently finished')), el('span', 'num bl-recent-n', String(list.length)));
  sec.append(sum);
  const wrap = el('div', 'bl-lanes bl-open-projects'); wrap.style.setProperty('--cols', '1');
  for (const { p } of list) {
    const name = linkTo(el('a', 'bl-lane-name'), projPath(p.key));
    name.append(el('span', 'bl-lane-key num', p.key), el('span', 'bl-lane-title', p.name));
    const nameRow = el('div', 'bl-lane-namerow'); nameRow.append(name);
    wrap.append(compactLane(p, all.filter(t => t.project === p.key), [], nameRow));
  }
  sec.append(wrap);
  return sec;
}
// The roadmap's default last card: a finished project with no end showcase ends with its report.
function finishedCard(p) {
  const at = projFinish(p), r = reportOf(p);
  if ((!at && !r) || reportHidden(p)) return null;
  const ms = (bl.data.milestones || []).filter(m => m.project === p.key && m.status !== 'canceled').sort((a, b) => a.seq - b.seq);
  const last = ms[ms.length - 1];
  if (last && last.showcases?.length && ['showcased', 'accepted'].includes(last.status)) return null;
  const card = el('a', 'bl-ms ms-showcased bl-ms-finished'); card.href = '#report';
  card.addEventListener('click', e => { e.preventDefault(); const b = document.getElementById('report'); if (b) { b.open = true; b.scrollIntoView({ behavior: 'smooth', block: 'start' }); } });
  const top = el('div', 'bl-ms-top'); top.append(el('span', 'bl-ms-state ms-showcased', tr('Finished')));
  if (at) { const d = el('span', 'bl-ms-due', ctx.fmtRelAgo(at)); d.title = ctx.fmtDateTime(at); top.append(d); }
  top.append(hideBtn(p, 'bl-ms-x'));
  card.append(top, el('div', 'bl-ms-title', tr('Wrap-up report')));
  card.append(el('div', 'bl-show-note', r?.tldr || reportStatus(p)));
  return card;
}
function roadmap(p) {
  const ms = (bl.data.milestones || []).filter(m => m.project === p.key && (ui.closed === 'all' || m.status !== 'canceled'));
  const fin = finishedCard(p);
  if (!ms.length && !fin) return null;
  const wrap = el('div', 'bl-roadmap');
  // Collapsed milestones fold into small chips at the start of the strip (remembered in this browser); a chip
  // click expands the card again. The × on a card collapses it; Collapse all / Expand all sit by the Roadmap title.
  const dis = new Set(store.get('blMsDismissed', []));
  const setDis = (key, on) => { const d = new Set(store.get('blMsDismissed', [])); on ? d.add(key) : d.delete(key); store.set('blMsDismissed', [...d]); renderBacklog(); };
  const folded = ms.filter(m => dis.has(m.key));
  if (folded.length) {
    const tray = el('div', 'bl-ms-tray');
    tray.append(el('span', 'bl-ms-tray-cap', trp(folded.length, '{n} collapsed', '{n} collapsed')));
    for (const m of folded) {
      const chip = el('button', `bl-ms-fold ms-${m.status}`); chip.type = 'button';
      chip.title = tr('{title}: expand this milestone', { title: m.title });
      chip.append(el('span', 'num', m.key.slice(p.key.length + 1)), el('span', `bl-ms-dot ms-${m.status}`), el('span', 'bl-ms-fold-t', m.title));
      chip.addEventListener('click', () => setDis(m.key, false));
      tray.append(chip);
    }
    wrap.append(tray);
  }
  for (const m of ms) {
    if (dis.has(m.key)) continue;
    const tks = msTickets(m);
    const card = el('div', `bl-ms ms-${m.status}${ui.milestone === m.key ? ' on' : ''}`);
    card.setAttribute('role', 'button'); card.tabIndex = 0;
    card.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target === card) { e.preventDefault(); card.click(); } });
    card.title = ui.milestone === m.key ? tr('Show all tickets') : tr("Show only this milestone's tickets");
    card.addEventListener('click', e => { if (e.target.closest('a, button')) return; ui.milestone = ui.milestone === m.key ? null : m.key; renderBacklog(); });
    const top = el('div', 'bl-ms-top');
    top.append(Object.assign(el('span', 'num bl-ms-key', msName(m)), { title: m.key }), el('span', `bl-ms-state ms-${m.status}`, MS_LABEL[m.status] || m.status));
    if (m.due) { const due = el('span', 'bl-ms-due', tr('due {date}', { date: m.due })); if (m.due < new Date().toISOString().slice(0, 10) && !['reached', 'showcased'].includes(m.status)) due.classList.add('late'); top.append(due); }
    const x = el('button', 'bl-ms-x', '×'); x.type = 'button';
    x.title = tr('Collapse: fold this milestone into a small chip'); x.setAttribute('aria-label', tr('Collapse milestone'));
    x.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); if (ui.milestone === m.key) ui.milestone = null; setDis(m.key, true); });
    top.append(x);
    card.append(top, el('div', 'bl-ms-title', msTitle(m)));
    const meta = el('div', 'bl-ms-meta'); meta.append(el('span', null, msTrigger(m)));
    // When it was reached: '3h ago', the exact time on hover.
    if (m.reached && ['reached', 'showcased', 'accepted'].includes(m.status)) { const d = el('span', 'bl-ms-done', tr('done {ago}', { ago: ctx.fmtRelAgo(m.reached) })); d.title = ctx.fmtDateTime(m.reached); meta.append(d); }
    if (m.showcase_kind && m.showcase_kind !== 'none') meta.append(el('span', null, tr('showcase: {kind}', { kind: m.showcase_kind })));
    card.append(meta, progress(tks));
    if (m.status === 'showcased') card.append(msActions(m));
    if (m.showcases?.length) card.append(showcaseItems(m));
    else if (m.showcase_ticket) {
      const st = bl.byKey.get(m.showcase_ticket);
      if (st) { const l = linkTo(el('a', 'bl-ms-st'), openPath(st)); l.append(stateIcon(st.state), el('span', null, tr('Showcase {key}: {state}', { key: st.key.slice(p.key.length + 1), state: lang === 'zh' ? LABEL[st.state] : LABEL[st.state].toLowerCase() }))); card.append(l); }
    }
    wrap.append(card);
  }
  const none = bl.data.tickets.filter(t => t.project === p.key && !t.milestone && !t.meta?.showcase_for && !FINAL.has(t.state)).length;
  if (none) {
    const c = el('button', `bl-ms ms-none${ui.milestone === '-' ? ' on' : ''}`); c.type = 'button';
    c.append(el('div', 'bl-ms-title', trp(none, '{n} open ticket without a milestone', '{n} open tickets without a milestone')));
    c.addEventListener('click', () => { ui.milestone = ui.milestone === '-' ? null : '-'; renderBacklog(); });
    wrap.append(c);
  }
  if (fin) wrap.append(fin);
  const sc = el('div', 'bl-roadmap-scroll'); sc.append(wrap);
  sc.msKeys = ms.map(m => m.key); sc.collapsedN = folded.length;
  return sc;
}
function nextMilestone(p) {
  return (bl.data.milestones || []).filter(m => m.project === p.key && ['planned', 'active', 'reached'].includes(m.status)).sort((a, b) => a.seq - b.seq)[0];
}

// "3:05 PM", with the date when it is not today.
const clock = iso => { const d = new Date(iso); return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ctx.fmtDateTime(iso); };
// What chito is doing with your answer, in words.
function answerText(t) {
  const a = answerInHand(t);
  if (a?.state === 'queued' && a.reason === 'limit') return tr('Sends at {time}, when the limit resets', { time: clock(a.until) });
  if (a?.state === 'queued' && a.reason === 'busy') return tr('Sends when its session is free');
  if (a?.state === 'queued') return tr('Sends again at {time}', { time: clock(a.until) });
  if (a?.stage) return tr('Handling your answer, try {n}', { n: a.stage + 1 });
  return tr('Handling your answer');
}
const parkedText = t => tr('Parked until {time}', { time: clock(t.meta.handoff.park.until) });
function backText(t) {
  const b = backOf(t);
  return b && (b.kind === 'failed' ? tr('Your answer did not get done: {why}', { why: b.why }) : b.why);
}
function parkedTag(t) {
  const s = el('span', 'bl-parked-tag', tr('Parked'));
  s.title = `${parkedText(t)}${t.meta.handoff.park.why ? '. ' + t.meta.handoff.park.why : ''}`;
  return s;
}
// The same answer again, after chito's own tries ran out.
function retryBtn(t) {
  const b = el('button', 'btn primary bl-retry', tr('Retry')); b.type = 'button';
  b.title = tr('Send the same answer again');
  b.addEventListener('click', async e => {
    e.preventDefault(); e.stopPropagation(); b.disabled = true;
    try {
      const r = await fetch(`/api/answers/${t.key}/retry`, { method: 'POST', headers: { 'x-chito': '1' } });
      const j = await r.json(); if (!r.ok) throw new Error(j.error || r.statusText);
      ctx.toast(`${t.key}: ${sentText(j)}`);
      await loadBacklog({ fresh: true }); bl.ticket = null; renderBacklog();
    } catch (err) { ctx.toast(tr('Not sent: {error}', { error: err.message })); b.disabled = false; }
  });
  return b;
}
const sentText = j => (j.action === 'waiting' && j.reason === 'limit' ? tr('Claude is at its usage limit: your answer sends at {time}', { time: clock(j.until) })
  : j.action === 'waiting' ? tr('Its session is busy: your answer sends as soon as it is free')
  : j.action === 'queued' ? tr('Sent to the running session; it picks it up on its next step') : tr('Sent: chito makes sure it gets done'));
// You answered this handoff and it is in hand; hover says when.
function handlingTag(t) {
  const s = el('span', 'bl-handling-tag', answerText(t));
  s.title = tr('You answered {ago}; the session is acting on it. It comes back to you if it needs you again.', { ago: ctx.fmtRelAgo(t.meta.handoff.answered_at || t.meta.handoff.updated) });
  return s;
}
// ---- needs you: what is asked and where to answer ----
const PHASE = { preparing: tr('Preparing your handoff'), awaiting: tr('Ready for you'), discussing: tr('In discussion'), parked: tr('Parked') };
// What an in-review ticket asks of you, from the live state of its PRs. '' when GitHub's state is not known.
function reviewAsk(t) {
  const by = { OPEN: [], CLOSED: [], MERGED: [] };
  for (const p of t.prs || []) {
    const st = ((ctx.getPr ? ctx.getPr(p.url) : null)?.state || '').toUpperCase();
    by[st === 'DRAFT' ? 'OPEN' : st]?.push(`#${p.number}`);
  }
  if (by.OPEN.length) return tr('Approve + merge PR {prs}', { prs: by.OPEN.join(', ') });
  if (by.CLOSED.length) return tr('PR {prs} closed, not merged', { prs: by.CLOSED.join(', ') });
  if (by.MERGED.length) return tr('PR {prs} merged, closes on its own', { prs: by.MERGED.join(', ') });
  return '';
}
function needReason(t) {
  const ph = t.meta?.handoff?.phase;
  if (handling(t)) return answerText(t);
  if (backOf(t)) return backText(t);
  if (t.assignee === 'human' && PHASE[ph]) return PHASE[ph];
  if (t.state === 'failed') return tr('Failed, decide: retry, fix the spec or cancel');
  if (t.state === 'in_review') return reviewAsk(t) || tr('Review the PR, then approve');
  return tr('Your decision');
}
function answerSession(t) {
  const hs = t.meta?.handoff?.session;
  if (hs) return { ...(t.sessions || []).find(s => s.id === hs), id: hs, kind: 'Handoff session' };
  const b = t.meta?.brief;
  if (b?.session) return { ...(t.sessions || []).find(s => s.id === b.session), id: b.session, kind: 'Briefing' };
  const ws = workerSession(t);
  if (ws) return { ...ws, kind: 'Worker session' };
  const p = bl.data?.projects?.find(x => x.key === t.project);
  const o = p?.execution?.orchestrator || p?.orchSessions?.[0] || p?.execution?.runs?.[0]?.session || p?.execution?.owner?.session;
  return o ? { ...o, kind: 'Orchestrator session' } : null;
}
async function openInTerminal(id) {
  try {
    const r = await fetch(`/api/sessions/${id}/open`, { method: 'POST', headers: { 'x-chito': '1' } });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    ctx.toast(j.action === 'focused' ? tr('Focused its terminal') : j.action === 'forked' ? tr('Still running in the background, so this opened a forked copy; the running session will not see what you type there') : tr('Opened in a terminal'));
  } catch (e) { ctx.toast(tr('Could not open: {error}', { error: e.message })); }
}
// The handoff's pictures (screenshots, mocks): the user reads pictures, not long text. The TL;DR shows atop the panel.
const picSrc = p => (p.url && /^https?:\/\//i.test(p.url)) ? p.url : p.file ? `/api/backlog/showcase?f=${encodeURIComponent(p.file)}` : '';
function pics(list, cls) {
  const ps = (list || []).filter(p => p && picSrc(p));
  if (!ps.length) return null;
  const strip = el('div', cls);
  for (const p of ps) {
    const a = el('a'); a.href = picSrc(p); a.target = '_blank'; a.rel = 'noopener'; a.title = p.caption || '';
    a.dataset.lb = ''; a.dataset.caption = p.caption || '';
    const img = el('img'); img.src = picSrc(p); img.alt = p.caption || ''; img.loading = 'lazy';
    a.append(img);
    if (cls === 'bl-ho-pics' && p.caption) { const f = el('figure'); f.append(a, el('figcaption', null, p.caption)); strip.append(f); } else strip.append(a);
  }
  return strip;
}

// ---- lightbox: showcase and handoff pictures pop up over the page instead of opening a tab ----
// Click opens it; ← → step through the pictures of the same group; Esc, the ✕ or a click outside the picture closes it.
// ⌘/Ctrl-click still opens the picture in a new tab.
const lb = { el: null, items: [], i: 0 };
function lbShow() {
  const it = lb.items[lb.i]; if (!it) return;
  const img = lb.el.querySelector('img'); img.src = it.href; img.alt = it.dataset.caption || '';
  lb.el.querySelector('.lb-cap').textContent = it.dataset.caption || '';
  lb.el.querySelector('.lb-count').textContent = lb.items.length > 1 ? `${lb.i + 1} / ${lb.items.length}` : '';
  lb.el.querySelector('.lb-open').href = it.href;
  lb.el.classList.toggle('single', lb.items.length < 2);
}
function lbClose() { if (lb.el) { lb.el.hidden = true; lb.el.querySelector('img').src = ''; } }
function lbOpen(a) {
  if (!lb.el) {
    lb.el = el('div', 'lightbox'); lb.el.hidden = true; lb.el.setAttribute('role', 'dialog'); lb.el.setAttribute('aria-modal', 'true');
    lb.el.innerHTML = '<figure><img alt=""><figcaption><span class="lb-cap"></span><span class="lb-count num"></span><a class="lb-open" target="_blank" rel="noopener"></a></figcaption></figure>'
      + '<button type="button" class="lb-btn lb-prev" aria-label="Previous">‹</button><button type="button" class="lb-btn lb-next" aria-label="Next">›</button><button type="button" class="lb-btn lb-x" aria-label="Close">✕</button>';
    lb.el.querySelector('.lb-open').textContent = tr('Open in a new tab');
    lb.el.addEventListener('click', e => {
      if (e.target.closest('.lb-prev')) { lb.i = (lb.i - 1 + lb.items.length) % lb.items.length; lbShow(); }
      else if (e.target.closest('.lb-next')) { lb.i = (lb.i + 1) % lb.items.length; lbShow(); }
      else if (e.target.closest('.lb-x') || !e.target.closest('figure')) lbClose();
    });
    document.body.append(lb.el);
  }
  const group = a.closest('.bl-shows, .bl-ho-pics, .bl-tldr-pics, .bl-d, section') || document;
  lb.items = [...group.querySelectorAll('a[data-lb]')];
  lb.i = Math.max(0, lb.items.indexOf(a));
  lbShow(); lb.el.hidden = false;
}
document.addEventListener('click', e => {
  const a = e.target.closest?.('a[data-lb]');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault(); e.stopPropagation(); lbOpen(a);
}, true);
document.addEventListener('keydown', e => {
  if (!lb.el || lb.el.hidden) return;
  if (e.key === 'Escape') lbClose();
  else if (e.key === 'ArrowLeft') { lb.i = (lb.i - 1 + lb.items.length) % lb.items.length; lbShow(); }
  else if (e.key === 'ArrowRight') { lb.i = (lb.i + 1) % lb.items.length; lbShow(); }
  else return;
  e.preventDefault(); e.stopImmediatePropagation();   // the board's own ← → and Esc wait while it is open
}, true);

// '· created 3h ago', the exact time on hover.
const ago = iso => { const s = el('span', 'bl-needs-ago', ' · ' + tr('created {ago}', { ago: ctx.fmtRelAgo(iso) })); s.title = ctx.fmtDateTime(iso); return s; };
// Dismissing an item hides it from "Waiting on you" (per browser) until it changes: a new state, a new
// handoff, another attempt. The dismissed ones stay one click away at the foot of the panel.
const needSig = t => [t.state, t.meta?.handoff?.phase || '', t.meta?.handoff?.ready_at || '', t.attempts || 0, ...(t.meta?.handoff?.back ? [t.meta.handoff.back.at] : [])].join('|');
const msSig = m => `ms|${m.status}`;
function dismissedMap() { const d = store.get('blNeedsDismissed', {}); return d && typeof d === 'object' ? d : {}; }
function setDismissed(id, sig) {
  const d = dismissedMap();
  if (sig) d[id] = sig; else delete d[id];
  store.set('blNeedsDismissed', d);
  renderBacklog();
}
function dismissBtn(id, sig, restore) {
  const b = el('button', `btn icon bl-needs-x${restore ? ' restore' : ''}`); b.type = 'button';
  b.title = restore ? tr('Put it back in Waiting on you') : tr('Dismiss: hide it until it changes');
  b.setAttribute('aria-label', b.title);
  b.innerHTML = restore ? '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></svg>'
    : '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); setDismissed(id, restore ? null : sig); });
  return b;
}
function needRow(t) {
  const row = el('div', 'bl-needs-row');
  if (openKey() === t.key) row.classList.add('sel');
  const title = linkTo(el('a', 'bl-needs-title'), openPath(t));
  const ask = t.state === 'in_review' ? reviewAsk(t) : '';
  title.append(el('span', 'num', t.key), el('span', null, ask ? `${ask}: ${t.title}` : t.title), ...[clusterTag(t)].filter(Boolean));
  // Just how long it has waited; what it is (ready, in discussion, failed, review) is on hover.
  const sent = handling(t) ? t.meta.handoff.answered_at || t.meta.handoff.updated : null;
  const back = sent ? null : backText(t);
  const why = el('span', `bl-needs-why${back ? ' back' : ''}`, sent ? answerText(t) : back || (t.created ? ctx.fmtRelAgo(t.created) : ''));
  why.title = sent ? tr('You answered {ago}; the session is acting on it. It comes back to you if it needs you again.', { ago: ctx.fmtRelAgo(sent) }) : `${needReason(t)}${t.created ? ' · ' + tr('created {ago}', { ago: ctx.fmtDateTime(t.created) }) : ''}`;
  const act = el('div', 'bl-needs-act');
  const b = t.meta?.brief;
  const sess = answerSession(t), failed = backOf(t)?.kind === 'failed';
  if (failed) act.append(retryBtn(t));
  if (t.meta?.handoff?.packet) act.append(linkTo(el('a', `btn${handling(t) || failed ? '' : ' primary'} bl-open-handoff`, tr('Open handoff')), openPath(t)));
  else if (b?.pending) act.append(el('span', 'bl-needs-pending', tr('Preparing a briefing')));
  if (sess) {
    // Two small icons: read the session in chito (a screen), answer it in a terminal (the prompt bubble).
    const open = sessionLink(sess, null);
    open.classList.add('bl-needs-ic'); open.innerHTML = SCREEN_ICON;
    open.title = `${sess.kind === 'Briefing' ? tr('Read the briefing') : SESS_KIND[sess.kind] || sess.kind}${sess.title ? ': ' + sess.title : ''}`;
    open.setAttribute('aria-label', open.title);
    const term = el('button', 'btn icon bl-needs-ic'); term.type = 'button';
    term.innerHTML = TERM_ICON;
    term.title = sess.title ? tr('Resume {title} in your terminal and reply there', { title: sess.title }) : tr('Resume the session in your terminal and reply there');
    term.setAttribute('aria-label', term.title);
    term.addEventListener('click', e => { e.stopPropagation(); openInTerminal(sess.id); });
    act.append(open, term);
  } else if (!b?.pending) act.append(el('span', 'bl-needs-pending', tr('No session yet')));
  if (b?.error) act.append(el('span', 'bl-needs-pending', tr('Briefing failed; the daemon retries after a restart')));
  if (t.meta?.handoff?.phase) row.classList.add(`ph-${t.meta.handoff.phase}`);
  row.append(title, why, act);
  return row;
}
function msRow(m) {
  const row = el('div', 'bl-needs-row');
  const title = linkTo(el('a', 'bl-needs-title'), projPath(m.project)); title.append(el('span', 'num', m.key), el('span', null, m.title));
  const act = msActions(m); act.className = 'bl-needs-act';
  if (!showcasePage(m)) { const a = linkTo(el('a', 'btn bl-act', tr('See showcase')), projPath(m.project)); a.title = tr("The milestone card on the project's roadmap"); act.prepend(a); }
  const mwhy = el('span', 'bl-needs-why', tr('Review the showcase, then accept or reopen'));
  if (m.created) mwhy.append(ago(m.created));
  row.append(title, mwhy, act);
  return row;
}
// bare: for the Overview's Waiting on me tab, where the tab is the header: always open, no fold toggle.
function needsYouPanel(tks, { bare = false } = {}) {
  const all = tks.filter(needsYou);
  const allMs = (bl.data.milestones || []).filter(m => m.status === 'showcased' && tks.some(t => t.project === m.project));
  const dis = dismissedMap();
  const isDis = (id, sig) => dis[id] === sig;
  const items = all.filter(t => !isDis(t.key, needSig(t)));
  const ms = allMs.filter(m => !isDis(m.key, msSig(m)));
  const gone = [...all.filter(t => isDis(t.key, needSig(t))).map(t => ['t', t]), ...allMs.filter(m => isDis(m.key, msSig(m))).map(m => ['m', m])];
  const busy = tks.filter(handling);
  bl.needsOrder = [...items, ...busy];   // ← → step through the answered ones too
  if (!all.length && !allMs.length && !busy.length) return null;
  const open = bare || store.get('blNeedsOpen', true);
  const box = el('div', `bl-needs${bare ? ' bl-needs-bare' : ''}${open ? '' : ' folded'}${items.length + ms.length ? '' : ' clear'}`);
  // The header is the toggle: folding keeps the count in view, so nothing hides silently.
  const h = el('button', 'bl-needs-head'); h.type = 'button';
  h.innerHTML = '<svg class="bl-needs-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';
  h.append(el('b', null, tr('Waiting on you')), el('span', 'num', String(items.length + ms.length)));
  if (gone.length) h.append(el('span', 'bl-needs-dis-count', tr('{n} dismissed', { n: gone.length })));
  const sync = o => { box.classList.toggle('folded', !o); h.setAttribute('aria-expanded', String(o)); h.title = o ? tr('Fold this list') : tr('Show what is waiting on you'); };
  sync(open);
  h.addEventListener('click', () => { const o = box.classList.contains('folded'); store.set('blNeedsOpen', o); sync(o); });
  if (!bare) box.append(h);
  for (const t of items) { const row = needRow(t); row.append(dismissBtn(t.key, needSig(t))); box.append(row); }
  for (const m of ms) { const row = msRow(m); row.append(dismissBtn(m.key, msSig(m))); box.append(row); }
  if (!items.length && !ms.length) box.append(el('div', 'bl-needs-row bl-needs-none', tr('Nothing new waiting on you.')));
  // Answered: kept in view, muted and not counted, so you can see it's in hand and don't answer twice.
  for (const t of busy) { const row = needRow(t); row.classList.add('handling'); row.append(el('span')); box.append(row); }
  const A = bl.data.answers;
  if (A?.sent) {
    const n = el('div', 'bl-needs-answers num', tr('Your answers, {days} days: {sent} sent, {retried} auto-retried, {returned} handed back', A));
    n.title = tr('{handled} handled, {parked} parked, {queued} queued. The same count: bl answers', A);
    box.append(n);
  }
  if (gone.length) {
    const showDis = store.get('blNeedsShowDismissed', false);
    const foot = el('button', 'bl-needs-dis-toggle'); foot.type = 'button';
    foot.textContent = showDis ? tr('Hide dismissed') : tr('Show {n} dismissed', { n: gone.length });
    foot.setAttribute('aria-expanded', String(showDis));
    foot.addEventListener('click', () => { store.set('blNeedsShowDismissed', !showDis); renderBacklog(); });
    box.append(foot);
    if (showDis) for (const [k, x] of gone) {
      const row = k === 't' ? needRow(x) : msRow(x);
      row.classList.add('dismissed');
      row.append(dismissBtn(x.key, null, true));
      box.append(row);
    }
  }
  return box;
}

// ---- swim lanes ----
const LANE_COLS = ['backlog', 'todo', 'in_progress', 'in_review', 'failed', 'done'];

// 'needs-you' (red), or 'needs-you dismissed' (lighter red) once dismissed from the Waiting on you panel.
function needsCls(t) {
  if (handling(t)) return ' handling';
  if (!needsYou(t)) return '';
  return dismissedMap()[t.key] === needSig(t) ? ' needs-you dismissed' : ' needs-you';
}
function card(t, inPlace = false) {
  const c = el('a', `bl-card bl-${t.state}${isBlocked(t) ? ' blocked' : ''}${needsCls(t)}${inPlace && queryTicket() === t.key ? ' sel' : ''}`);
  linkTo(c, openPath(t));
  const top = el('div', 'bl-card-top');
  const kk = el('span', 'bl-key num', t.key.slice(t.project.length + 1)); kk.title = t.key;
  top.append(stateIcon(t.state), kk);
  if (t.priority <= 1) top.append(el('span', `bl-prio p${t.priority}`, t.priority === 0 ? tr('Urgent') : tr('High')));
  const cl = clusterChip(t); if (cl) top.append(cl);
  c.append(top, el('div', 'bl-card-title', t.title));
  const meta = el('div', 'bl-card-meta');
  const bs = (bl.directBlockers.get(t.key) || []).filter(b => !FINAL.has(bl.byKey.get(b)?.state ?? 'done'));
  if (t.state === 'todo') {
    if (bs.length) meta.append(el('span', 'wait', tr('Waits on {keys}', { keys: bs.map(b => b.startsWith(t.project + '-') ? b.slice(t.project.length + 1) : b).join(', ') })));
    else if (handling(t)) meta.append(handlingTag(t));
    else if (parked(t)) meta.append(parkedTag(t));
    else if (t.assignee === 'human') meta.append(el('span', 'bad', tr('Needs you')));
    else meta.append(el('span', 'ok', tr('Ready')));
  }
  if (t.state === 'in_progress' && runSince(t)) meta.append(runTag(t));
  if (t.state === 'in_progress' && t.attempts > 1) meta.append(el('span', null, tr('try {n}', { n: t.attempts })));
  if (t.state === 'failed') meta.append(el('span', 'bad', trp(t.attempts, '{n} attempt', '{n} attempts')));
  if (t.state === 'in_review') meta.append(el('span', 'wait', tr('Waiting for approval')));
  if (t.assignee === 'human' && t.state !== 'todo') meta.append(el('span', null, tr('human')));
  meta.append(...prChips(t, 2));
  if (t.sessions?.length) meta.append(sessionLink(t.sessions[0], t.sessions.length > 1 ? String(t.sessions.length) : null));
  if (meta.childNodes.length) c.append(meta);
  const kl = kidList(t); if (kl) c.append(kl);
  return c;
}

// ---- main page tabs: Overview (daemon, waiting on you, open projects) and Projects (lanes + the tickets toggle) ----
// The tab lives in ?tab=; with none in the URL, the last one picked is used, else Overview.
const TABS = [['overview', tr('Overview')], ['projects', tr('Projects')], ['tickets', tr('Tickets')]];
function currentTab() {
  const q = new URLSearchParams(location.search).get('tab');
  if (TABS.some(([k]) => k === q)) return q;
  const saved = store.get('blTab', 'overview');
  return TABS.some(([k]) => k === saved) ? saved : 'overview';
}
function setTab(k) {
  store.set('blTab', k);
  const url = new URL(location.href);
  if (k === 'overview') url.searchParams.delete('tab'); else url.searchParams.set('tab', k);
  if (url.href !== location.href) history.pushState({}, '', url.pathname + url.search + url.hash);
  renderBacklog();
  $(`#bl-tab-${k}`)?.focus();
}
function tabBar(cur, counts) {
  const bar = el('div', 'tabs bl-tabs'); bar.setAttribute('role', 'tablist'); bar.setAttribute('aria-label', tr('Projects views'));
  for (const [k, label] of TABS) {
    const b = el('button', 'tab', label); b.type = 'button'; b.id = `bl-tab-${k}`;
    b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(k === cur)); b.tabIndex = k === cur ? 0 : -1;
    const n = counts[k];
    if (k === 'overview' && n) { const c = el('span', 'num bl-tab-count you', String(n)); c.title = tr('{n} waiting on you', { n }); b.append(c); b.title = tr('{n} waiting on you', { n }); }
    else if ((k === 'projects' || k === 'tickets') && n) b.append(el('span', 'num bl-tab-count', String(n)));
    b.addEventListener('click', () => { if (k !== cur) setTab(k); });
    b.addEventListener('keydown', e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault(); e.stopPropagation();
      const i = TABS.findIndex(([x]) => x === k), j = (i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length;
      setTab(TABS[j][0]);
    });
    bar.append(b);
  }
  return bar;
}

// ---- project health (CHITO-49): bl health says why an executing project has nothing going on ----
// Dormant (every unfinished chain ends in backlog) and Stuck on failure need a look; Waiting on you / on time say why
// it waits. Paused shows in the status chip already, so it gets no badge.
const HEALTH = { dormant: tr('Dormant'), stuck_failure: tr('Stuck on failure'), waiting_you: tr('Waiting on you'), waiting_time: tr('Waiting on time') };
const LOOK = new Set(['dormant', 'stuck_failure']);
const healthOf = p => bl.health?.get(p.key) || null;
const needsLook = p => LOOK.has(healthOf(p)?.label);
function healthBadge(p) {
  const h = healthOf(p); if (!h || !HEALTH[h.label]) return null;
  const b = el('span', `bl-health h-${h.label}`, HEALTH[h.label]); b.title = h.why || '';
  return b;
}
// A dormant project's parked chain ends, each with what it unblocks and a one-click Move to todo.
function healthMoves(p) {
  const h = healthOf(p); if (h?.label !== 'dormant' || !h.parked?.length) return null;
  const short = k => (k.startsWith(p.key + '-') ? '-' + k.slice(p.key.length + 1) : k);
  const box = el('div', 'bl-health-moves');
  for (const x of h.parked.slice(0, 6)) {
    const r = el('div', 'bl-health-move');
    const k = linkTo(el('a', 'num'), openPath({ key: x.key, project: x.project })); k.textContent = x.key; k.title = x.title;
    const txt = el('span', 'bl-health-txt', x.unblocks.length ? tr('to todo to unblock {list}', { list: x.unblocks.map(short).join(', ') }) : tr('to todo'));
    r.append(el('span', 'bl-health-verb', tr('Move')), k, txt, actBtn(tr('Move to todo'), 'ticket-move', x.key, 'todo', { title: x.title }));
    box.append(r);
  }
  if (h.parked.length > 6) box.append(el('div', 'bl-health-more', tr('{n} more in backlog', { n: h.parked.length - 6 })));
  return box;
}
// The "Needs a look" filter chip: dormant and stuck-on-failure projects only.
function lookChip(projects) {
  const n = projects.filter(needsLook).length;
  const b = el('button', `chip bl-look-chip${ui.look ? ' on' : ''}`, tr('Needs a look')); b.type = 'button';
  b.append(el('span', 'num', String(n)));
  b.title = tr('Show only projects that are dormant or stuck on a failure');
  b.setAttribute('aria-pressed', String(!!ui.look));
  b.addEventListener('click', () => { ui.look = !ui.look; store.set('blLook', ui.look); renderBacklog(); });
  return b;
}

function renderLanes(root) {
  const d = bl.data;
  // A schedule's run project lives on the Schedules tab, not among the projects.
  let projects = d.projects.filter(p => p.status !== 'archived' && !p.meta?.schedule);
  let all = d.tickets;
  const running = all.filter(t => t.state === 'in_progress').length;
  const dis = dismissedMap();
  const you = all.filter(t => needsYou(t) && dis[t.key] !== needSig(t)).length;   // dismissed ones don't count
  const sub = [factRow('', trp(projects.length, '{n} project', '{n} projects'), tr('{n} in progress', { n: running }), you ? tr('{n} waiting on you', { n: you }) : tr('nothing waiting on you'), daemonInline())];
  root.append(head(tr('Projects'), sub, headRight()));
  const ul = d.overall && usageLine(d.overall, all); if (ul) root.append(ul);   // every project together
  const tab = currentTab();
  if (tab !== 'overview' && !new URLSearchParams(location.search).has('tab')) {   // a remembered tab: show it in the URL too
    const url = new URL(location.href); url.searchParams.set('tab', tab); history.replaceState(history.state, '', url.pathname + url.search + url.hash);
  }
  root.append(tabBar(tab, { overview: you, projects: projects.length, tickets: all.filter(t => projects.some(p => p.key === t.project)).length }));
  if (tab === 'tickets') { renderTicketsTab(root, all, projects); return; }
  if (tab === 'overview') { renderOverview(root, projects, all); return; }
  if (finishedMode()) setClosed('none');   // the Projects tab has no Finished view (it lives on the Tickets tab)
  const pf = laneProject() && projects.some(p => p.key === laneProject()) ? laneProject() : null;
  const ctl = controls(true, false, { projects, current: pf, pick: setLaneProject });
  projects = sortProjects(projects, all);
  if (pf) { projects = projects.filter(p => p.key === pf); all = all.filter(t => t.project === pf); }
  if (!finishedMode()) ctl.append(projSortControl());
  if (!finishedMode() && !pf) ctl.append(lookChip(projects));
  if (ui.look && !pf && !finishedMode()) projects = projects.filter(needsLook);
  const visible = projects.map(p => p.key);
  const allCollapsed = visible.length && visible.every(k => ui.collapsed.has(k));
  const tog = el('button', 'btn bl-collapse-all', allCollapsed ? tr('Expand all') : tr('Collapse all'));
  tog.title = allCollapsed ? tr("Show every project's tickets") : tr('Show projects only');
  tog.addEventListener('click', () => { if (allCollapsed) visible.forEach(k => ui.collapsed.delete(k)); else visible.forEach(k => ui.collapsed.add(k)); saveCollapsed(); renderBacklog(); });
  ctl.insertBefore(tog, ctl.querySelector('.bl-cap'));
  if (visible.some(k => ui.collapsed.has(k)) && !finishedMode()) ctl.insertBefore(rowToggles(), tog);
  root.append(ctl);
  if (finishedMode()) {   // one flat list across projects, newest finished first
    tog.remove();
    const live = new Set(projects.map(p => p.key));
    root.append(table(visibleTickets(all).filter(t => live.has(t.project) && matches(t))));
    return;
  }
  const cols = LANE_COLS.filter(st => (showsClosed() || st !== 'done') && (st === 'todo' || st === 'in_progress' || all.some(t => t.state === st)));
  const grid = el('div', 'bl-lanes');
  grid.style.setProperty('--cols', String(cols.length));
  const hdr = el('div', 'bl-lane-head');
  hdr.append(el('div', 'bl-lane-corner'));
  for (const st of cols) {
    const h = el('div', 'bl-col-head'); h.append(stateIcon(st), el('span', null, LABEL[st]));
    const n = visibleTickets(all).filter(t => t.state === st && matches(t)).length; if (n) h.append(el('span', 'num', String(n)));
    hdr.append(h);
  }
  if (!(visible.length && visible.every(k => ui.collapsed.has(k)))) grid.append(hdr); else grid.classList.add('all-collapsed');
  if (!projects.length) grid.append(el('div', 'prs-empty', ui.look ? tr('No project needs a look: none is dormant or stuck on a failure.') : tr('No projects yet. Create one with bl project add.')));
  // Grouped by team when there are teams (public/teams.js): a group's header goes in before its first lane shown.
  const groups = pf ? null : teamGroups(projects);
  let pendingHead = null;
  const put = x => { if (pendingHead) { grid.append(pendingHead); pendingHead = null; } grid.append(x); };
  for (const p of groups ? groups.flatMap(g => [g, ...g.projects]) : projects) {
    if (p.kind) { pendingHead = groupHead(p); continue; }
    const tks = all.filter(t => t.project === p.key);
    const shown = visibleTickets(tks).filter(matches);
    if (ui.q.trim() && !shown.length) continue;
    const done = doneAt(p, tks);
    if (pf) { /* the one project asked for shows whatever its state */ }
    else if (done && !ui.q.trim()) { if (!doneInWindow(done)) continue; }
    else if (tks.length && !visibleTickets(tks).length) continue;
    const lane = el('div', 'bl-lane');
    const side = el('div', 'bl-lane-side');
    const collapsed = ui.collapsed.has(p.key);
    const chev = el('button', `bl-chev${collapsed ? '' : ' open'}`);
    chev.type = 'button'; chev.title = collapsed ? tr('Show tickets') : tr('Hide tickets');
    chev.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';
    chev.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); if (collapsed) ui.collapsed.delete(p.key); else ui.collapsed.add(p.key); saveCollapsed(); renderBacklog(); });
    const name = linkTo(el('a', 'bl-lane-name'), projPath(p.key));
    name.append(el('span', 'bl-lane-key num', p.key), el('span', 'bl-lane-title', p.name));
    const nameRow = el('div', 'bl-lane-namerow'); nameRow.append(chev, name);
    if (collapsed) { put(compactLane(p, tks, shown, nameRow, true)); continue; }
    const badges = el('div', 'bl-lane-badges'); badges.append(...laneBadges(p));
    const hb = healthBadge(p); if (hb) badges.append(hb);
    side.append(nameRow, badges, progress(tks));
    const hm = healthMoves(p); if (hm) side.append(hm);
    const nm = nextMilestone(p);
    if (nm) {
      const mt = msTickets(nm);
      const l = linkTo(el('a', 'bl-lane-ms'), projPath(p.key));
      l.append(el('span', `bl-ms-state ms-${nm.status}`, MS_LABEL[nm.status]), el('span', null, `${msName(nm)} ${msTitle(nm)}`),
        el('span', 'num', `${mt.filter(t => t.state === 'done').length}/${mt.length}`));
      side.append(l);
    }
    const exl = execLine(p, true); if (exl) side.append(exl);
    if (hasSummary(p)) { const sr = el('div', 'bl-compact-run bl-lane-summary'); sr.append(summaryRow(p)); side.append(sr); }
    side.append(lifecycleButtons(p));
    const facts = el('div', 'bl-lane-facts');
    const you = tks.filter(needsYou).length; if (you) facts.append(el('span', 'bad', trp(you, '{n} needs you', '{n} need you')));
    side.append(facts);
    lane.append(side);
    for (const st of cols) {
      const col = el('div', `bl-col bl-col-${st}`);
      let list = shown.filter(t => t.state === st).sort((a, b) => bl.order.get(a.key) - bl.order.get(b.key));
      if (st === 'done') list = list.sort((a, b) => ((b.finished || '') > (a.finished || '') ? 1 : -1));
      const cap = st === 'done' ? 4 : 50;
      for (const t of list.slice(0, cap)) col.append(card(t, true));
      if (list.length > cap) col.append(linkTo(el('a', 'bl-more', tr('{n} more', { n: list.length - cap })), projPath(p.key)));
      lane.append(col);
    }
    put(lane);
  }
  root.append(grid);
}

// ---- compact project rows: the collapsed lanes on Projects, and the read-only list on Overview ----
// One row per project (name, mode chip, state counts, progress) with its in-flight tickets under it.
function compactLane(p, tks, shown, nameRow, inPlace = false) {
  const lane = el('div', 'bl-lane');
  const row = el('div', 'bl-lane-compact');
  const head = el('div', 'bl-compact-head');
  const name = nameRow.querySelector('.bl-lane-name'); if (name) name.title = `${p.key} ${p.name}`;
  head.append(nameRow);
  // Status in its own column, color-coded, before the orchestration mode; the badges then carry the mode only.
  const orphan = isOrphan(p);
  const stCol = el('div', 'bl-compact-status');
  const st = el('span', `bl-pstatus pst-${orphan ? 'orphan' : p.status}`, orphan ? tr('Orphaned') : PSTATE[p.status] || p.status);
  st.title = projState(p).title;
  stCol.append(st);
  // a small pause (or resume) icon right by the status chip; pause asks first, since it stops running sessions
  if (inPlace && p.status === 'executing') { const b = pauseBtn(p, '❚❚'); b.classList.add('bl-chip-act'); b.setAttribute('aria-label', tr('Pause')); stCol.append(b); }
  if (inPlace && p.status === 'paused') { const b = actBtn('▶', 'project-resume', p.key, null, { title: tr('Resume') }); b.classList.add('bl-chip-act'); b.setAttribute('aria-label', tr('Resume')); stCol.append(b); }
  head.append(stCol);
  const b2 = el('div', 'bl-lane-badges'); b2.append(...laneBadges(p).filter(b => !b.classList.contains('bl-pstate'))); head.append(b2);
  const counts = el('div', 'bl-compact-counts');
  for (const st of LANE_COLS) { const n = shown.filter(t => t.state === st).length; if (n) { const x = statePill(st); x.append(el('span', 'num', String(n))); counts.append(x); } }
  const you = tks.filter(needsYou).length; if (you) counts.append(el('span', 'bl-compact-you', trp(you, '{n} needs you', '{n} need you')));
  const hb = healthBadge(p); if (hb) counts.append(hb);
  head.append(counts, progress(tks));
  row.append(head);
  const run = shown.filter(t => t.state === 'in_progress').sort((a, b) => (a.started || '') < (b.started || '') ? -1 : 1);
  if (!inPlace) {   // Overview: in flight only, as before
    if (run.length || hasSummary(p)) {
      const list = el('div', 'bl-compact-run'); for (const t of run) list.append(flightRow(t, p), ...[kidList(t)].filter(Boolean));
      if (hasSummary(p)) list.append(summaryRow(p));
      row.append(list);
    }
    lane.append(row);
    return lane;
  }
  const hm = healthMoves(p); if (hm) row.append(hm);
  const q = ui.q.trim() ? tks.filter(matches) : tks;
  const byTime = (a, b) => ((b.changed || b.updated || '') > (a.changed || a.updated || '') ? 1 : -1);
  const groups = [
    ['flight', run],
    ['done', ui.closed === 'none' ? [] : q.filter(t => (t.state === 'done' || t.state === 'canceled') && closedRecently(t)).sort((a, b) => closedAt(b) - closedAt(a))],
    // Answered ones stay listed (muted, last) until their state changes, so it's clear they're in hand.
    ['you', [...q.filter(t => needsYou(t) && t.state !== 'failed').sort(byTime), ...q.filter(handling).sort(byTime)]],
    ['failed', q.filter(t => t.state === 'failed').sort(byTime)],
  ].filter(([k, list]) => ui.rows.has(k) && list.length);
  if (groups.length || hasSummary(p)) {
    const list = el('div', 'bl-compact-run');
    for (const [k, ts] of groups) for (const t of ts) list.append(k === 'flight' ? flightRow(t, p, true) : waitRow(t, p, k), ...[kidList(t)].filter(Boolean));
    if (hasSummary(p)) list.append(summaryRow(p));
    row.append(list);
  }
  lane.append(row);
  return lane;
}
// The three toggles for what a collapsed lane lists.
function rowToggles() {
  const g = el('div', 'seg bl-row-toggles'); g.setAttribute('role', 'group'); g.setAttribute('aria-label', tr('Show under collapsed projects'));
  for (const [k, label, tip] of [['flight', tr('In flight'), tr('Tickets running now')], ['done', tr('Done'), tr('Tickets done or canceled in the window picked under Tickets (+ N h); hidden on Open')], ['you', tr('Needs me'), tr('Tickets waiting on you: reviews, decisions and handoffs')], ['failed', tr('Failed'), tr('Tickets that failed and need a retry, a fix or a cancel')]]) {
    const b = el('button', `bl-row-tog bl-row-${k}`, label); b.type = 'button'; b.title = tip;
    b.setAttribute('aria-pressed', String(ui.rows.has(k)));
    b.addEventListener('click', () => { if (ui.rows.has(k)) ui.rows.delete(k); else ui.rows.add(k); saveRows(); renderBacklog(); });
    g.append(b);
  }
  return g;
}
// One line of what a finished ticket did: the first sentence of its result, without PR boilerplate.
const doneLine = t => (String(t.result || '').split('\n').map(x => x.trim()).find(x => x && !BOILER_RE.test(x)) || '').replace(/^(done|result):\s*/i, '').slice(0, 160);
function compactTitle(t) { const s = el('span', 'bl-compact-title', t.title); s.title = t.title; const cl = clusterChip(t); if (cl) s.prepend(cl, ' '); return s; }
// A ticket waiting on you, failed, or just finished: key, title, what's asked, how long it has waited, and where to answer.
function waitRow(t, p, kind) {
  const r = linkTo(el('a', `bl-compact-row bl-compact-${kind}${kind === 'you' ? needsCls(t) : ''}${queryTicket() === t.key ? ' sel' : ''}`), inPlacePath(t));
  const kk = el('span', 'num', t.key.slice(p.key.length + 1)); kk.title = t.key;
  const fin = kind === 'done';
  const why = el('span', 'bl-compact-why', fin ? doneLine(t) : needReason(t));
  const extra = el('span', 'bl-compact-exec', fin ? LABEL[t.state] : t.state === 'failed' ? trp(t.attempts, '{n} attempt', '{n} attempts') : t.assignee === 'human' ? tr('Human') : LABEL[t.state]);
  const at = fin ? t.finished || t.updated : t.changed || t.updated;
  const ago = el('span', 'num bl-compact-since', at ? ctx.fmtRel(at) : ''); ago.title = at ? ctx.fmtDateTime(at) : '';
  r.append(stateIcon(t.state), kk, compactTitle(t), why, extra, ago);
  const s = t.assignee === 'human' ? answerSession(t) : workerSession(t);
  if (s?.id) { const a = sessionLink(s, s.title || s.kind || s.id.slice(0, 8)); a.classList.add('bl-compact-sess'); r.append(a); }
  else r.append(el('span', 'bl-compact-sess none', ''));
  return r;
}
// An in-flight ticket: key, title, the worker's model and executor, how long it has run, and its session.
function flightRow(t, p, inPlace = false) {
  const r = linkTo(el('a', `bl-compact-row${inPlace && queryTicket() === t.key ? ' sel' : ''}`), openPath(t));
  const [ex] = executorOf(t);
  const since = runSince(t);
  const how = runHow(t, since);
  const model = el('span', 'bl-compact-model', [t.spawn?.model || t.meta?.model, how[0]].filter(Boolean).join(' · '));
  model.title = how[0] ? how[1] : tr('Worker model');
  const exe = el('span', 'bl-compact-exec', ex); exe.title = t.claimed_by ? tr('Executor: {who}', { who: t.claimed_by }) : '';
  const ago = runTag(t, 'bl-compact-since');
  const kk = el('span', 'num', t.key.slice(p.key.length + 1)); kk.title = t.key;
  r.append(stateIcon('in_progress'), kk, compactTitle(t), model, exe, ago);
  const ws = workerSession(t);
  if (ws) { const a = sessionLink(ws, ws.title || ws.id.slice(0, 8)); a.classList.add('bl-compact-sess'); r.append(a); }
  else r.append(el('span', 'bl-compact-sess none', tr('no session yet')));
  return r;
}
// ---- Overview: project cards on the left (two per row), Morning brief | Waiting on me on the right ----
function renderOverview(root, projects, all) {
  const q = daemonQuota(); if (q) root.append(q);
  const gl = goalNudgeLine(); if (gl) root.append(gl);
  const grid = el('div', 'bl-ov');
  const main = el('section', 'bl-ov-main'); main.setAttribute('aria-label', tr('Open projects'));
  const oh = el('div', 'bl-open-head'); oh.append(el('h2', 'bl-h2', tr('Open projects')), projSortControl('openSort', 'blOpenSort2'));
  main.append(oh, projectCards(sortProjects(projects, all, ui.openSort), all));
  grid.append(main, overviewSide(all));
  root.append(grid);
  const rf = recentlyFinished(projects, all); if (rf) root.append(rf);   // full width: its rows need the room
}
// Open projects: not done, and with an open ticket (or none yet).
function isOpenProject(p, tks) { return p.status !== 'done' && !(tks.length && tks.every(t => FINAL.has(t.state))); }
function projectCards(projects, all) {
  const wrap = el('div', 'bl-pcards');
  let n = 0;
  for (const p of projects) {
    const tks = all.filter(t => t.project === p.key);
    if (!isOpenProject(p, tks)) continue;
    wrap.append(projectCard(p, tks)); n++;
  }
  if (!n) wrap.append(el('div', 'prs-empty', tr('No open projects.')));
  return wrap;
}
// A project's one-line description: its own (meta.description), else the first line of its standing instructions that
// says what it is (a TEAM line's "(what it does)" or "Job: ..."; setup lines like "Code health" or "Follow the" skipped).
const INSTR_SKIP = /^(code health|follow |read |spec\b|design\b|plan\b|source\b|goal reference|deploys?\b|review\b|decisions?\b|evidence\b|local smoke)/i;
const firstSentence = x => { const m = String(x).match(/^(.+?[.!?])(\s|$)/); return (m ? m[1] : String(x)).trim(); };
const cap1 = x => (x ? x[0].toUpperCase() + x.slice(1) : x);
function projDesc(p) { return cap1(projDescRaw(p)); }
function projDescRaw(p) {
  if (p.meta?.description) return String(p.meta.description);
  for (const raw of String(p.instructions || '').split('\n')) {
    let l = raw.trim(); if (!l) continue;
    if (/^TEAM\b/i.test(l)) {
      const job = l.match(/\bJob:\s*(.+)/i); if (job) return firstSentence(job[1]);
      const par = l.match(/\(([^()]{12,})\)/); if (par && !/^(desk\b|MC-)/i.test(par[1])) return par[1].replace(/^[\w -]+:\s*/, '');
      continue;
    }
    l = l.replace(/^SCOPE\s*(\([^)]*\))?:\s*/i, '');
    if (INSTR_SKIP.test(l) || /^https?:/i.test(l)) continue;
    return firstSentence(l);
  }
  const tl = reportHidden(p) ? null : String(reportOf(p)?.md || '').match(/TL;DR\s*\n+([^\n]+)/i);
  return tl ? firstSentence(tl[1]) : '';
}
// What happened last: the tickets running now (up to two), else the last one finished, else the report's TL;DR.
function latestLines(p, tks) {
  const out = [];
  const run = tks.filter(t => t.state === 'in_progress').sort((a, b) => ((runSince(b) || '') > (runSince(a) || '') ? 1 : -1));
  for (const t of run.slice(0, 2)) out.push({ kind: 'run', t, text: t.title, at: runSince(t) });
  if (run.length > 2) out.push({ kind: 'more', text: tr('+{n} more running', { n: run.length - 2 }) });
  if (!run.length) {
    const d = tks.filter(t => t.state === 'done' && t.finished).sort((a, b) => (b.finished > a.finished ? 1 : -1))[0];
    if (d) out.push({ kind: 'done', t: d, text: d.title, at: d.finished });
  }
  const you = tks.filter(t => needsYou(t) && t.state !== 'failed').sort((a, b) => ((b.changed || b.updated || '') > (a.changed || a.updated || '') ? 1 : -1))[0];
  if (you) out.push({ kind: 'you', t: you, text: you.title, at: you.changed || you.updated });
  return out;
}
const LATEST_IC = {
  run: '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="fill" d="M8 5l11 7-11 7z"/></svg>',
  done: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  you: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 8v4.5M12 16h.01"/></svg>',
  more: '',
};
function projectCard(p, tks) {
  const c = linkTo(el('a', `bl-pcard pst-${isOrphan(p) ? 'orphan' : p.status}`), projPath(p.key));
  if (p.team) c.style.setProperty('--tm-hue', String(teamHue(p.team)));
  const top = el('div', 'bl-pcard-top');
  const ic = teamIcon(p.team, 18); if (ic) { ic.title = p.team; top.append(ic, el('span', 'sr-only', tr('Team {key}', { key: p.team }))); }
  top.append(el('span', 'num bl-pcard-key', p.key));
  const st = el('span', `bl-pstatus pst-${isOrphan(p) ? 'orphan' : p.status}`, isOrphan(p) ? tr('Orphaned') : PSTATE[p.status] || p.status);
  st.title = projState(p).title; top.append(st);
  const at = lastActivity(p, tks);
  const ago = el('span', 'num bl-pcard-ago', at ? ctx.fmtRel(at) : ''); ago.title = at ? tr('Last update {when}', { when: ctx.fmtDateTime(at) }) : '';
  top.append(ago);
  c.append(top, el('div', 'bl-pcard-name', p.name));
  const desc = projDesc(p); if (desc) { const d = el('div', 'bl-pcard-desc', desc); d.title = desc; c.append(d); }
  const facts = el('div', 'bl-pcard-facts');
  for (const s of ['in_progress', 'in_review', 'todo', 'failed']) { const n = tks.filter(t => t.state === s).length; if (n) { const x = statePill(s); x.append(el('span', 'num', String(n))); facts.append(x); } }
  const ny = tks.filter(needsYou).length; if (ny) facts.append(el('span', 'bl-compact-you', trp(ny, '{n} needs you', '{n} need you')));
  facts.append(progress(tks));
  c.append(facts);
  const nm = nextMilestone(p);
  const lines = latestLines(p, tks);
  if (lines.length || nm) {
    const box = el('div', 'bl-pcard-latest');
    if (nm) {
      const mt = msTickets(nm);
      const r = el('div', 'bl-pcard-line ms');
      r.append(el('span', `bl-ms-state ms-${nm.status}`, MS_LABEL[nm.status]), el('span', 'bl-pcard-text', `${msName(nm)} ${msTitle(nm)}`),
        el('span', 'num bl-pcard-when', `${mt.filter(t => t.state === 'done').length}/${mt.length}`));
      box.append(r);
    }
    for (const x of lines) {
      const r = el('div', `bl-pcard-line ${x.kind}`);
      const i = el('span', 'bl-pcard-ic'); i.innerHTML = LATEST_IC[x.kind]; r.append(i);
      const tx = el('span', 'bl-pcard-text', x.text); if (x.t) tx.title = `${x.t.key} ${x.t.title}`; r.append(tx);
      if (x.at) { const w = x.kind === 'run' ? runTag(x.t, 'bl-pcard-when') : el('span', 'num bl-pcard-when', ctx.fmtRel(x.at)); w.title ||= ctx.fmtDateTime(x.at); r.append(w); }
      box.append(r);
    }
    c.append(box);
  }
  return c;
}
// The right column: Morning brief | Waiting on me, the pick remembered per browser.
// The pick lives in memory too, so the tabs still switch when storage is blocked; the panel's scroll survives redraws.
ui.ovSide = store.get('blOvSide', 'brief') === 'you' ? 'you' : 'brief';
ui.ovScroll = { brief: 0, you: 0 };
const pickOvSide = k => { ui.ovSide = k; store.set('blOvSide', k); renderBacklog(); $(`#bl-ov-tab-${k}`)?.focus(); };
function overviewSide(all) {
  const side = el('aside', 'bl-ov-side');
  const cur = ui.ovSide;
  // the same count the panel shows: undismissed tickets that need you and showcased milestones to review
  const dis = dismissedMap();
  const you = all.filter(t => needsYou(t) && dis[t.key] !== needSig(t)).length
    + (bl.data.milestones || []).filter(m => m.status === 'showcased' && all.some(t => t.project === m.project) && dis[m.key] !== msSig(m)).length;
  const bar = el('div', 'tabs bl-ov-tabs'); bar.setAttribute('role', 'tablist'); bar.setAttribute('aria-label', tr('Brief and waiting on you'));
  for (const [k, label] of [['brief', tr('Morning brief')], ['you', tr('Waiting on me')]]) {
    const b = el('button', 'tab', label); b.type = 'button'; b.id = `bl-ov-tab-${k}`;
    b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(k === cur)); b.tabIndex = k === cur ? 0 : -1;
    if (k === 'you' && you) b.append(el('span', 'num bl-tab-count you', String(you)));
    b.addEventListener('click', () => { if (k !== cur) pickOvSide(k); });
    b.addEventListener('keydown', e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault(); e.stopPropagation();
      pickOvSide(k === 'brief' ? 'you' : 'brief');
    });
    bar.append(b);
  }
  side.append(bar);
  const body = el('div', 'bl-ov-body'); body.setAttribute('role', 'tabpanel'); body.setAttribute('aria-labelledby', `bl-ov-tab-${cur}`);
  if (cur === 'brief') {
    const br = briefSection({ md, linkTo, empty: true, rerender: () => { if (currentTab() === 'overview' && !$('#backlog')?.hidden && !midEdit()) renderBacklog(); } });
    if (br) { br.classList.add('brief-side'); body.append(br); }
    else body.append(el('div', 'brief brief-none brief-side', tr('Loading…')));
  } else {
    let ny = needsYouPanel(all, { bare: true });
    if (!ny) { ny = el('div', 'bl-needs bl-needs-bare clear'); ny.append(el('div', 'bl-needs-row bl-needs-none', tr('Nothing new waiting on you.'))); }
    body.append(ny);
  }
  side.append(body);
  body.addEventListener('scroll', () => { ui.ovScroll[cur] = body.scrollTop; }, { passive: true });
  requestAnimationFrame(() => { body.scrollTop = ui.ovScroll[cur] || 0; });
  return side;
}

// ---- project page ----
function renderProject(root, p) {
  const tks = bl.data.tickets.filter(t => t.project === p.key);
  const back = linkTo(el('a', 'bl-back'), '/projects');
  back.innerHTML = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>';
  back.append(tr('All projects'));
  root.append(back);
  const ptab = projTab();
  const hd = head(`${p.name}`, null, headRight(runBadge(p)));
  const h1 = hd.querySelector('h1'); h1.textContent = '';
  const st = projState(p); st.classList.add('bl-h1-state');
  h1.append(nameEditor(p), evergreenToggle(p), st);
  const ri = runIcon(p); if (ri) h1.append(ri);
  root.append(hd);
  const ul = usageLine(p, tks); if (ul) root.append(ul);
  root.append(projTabBar(ptab));
  if (ptab === 'details') { renderProjectDetails(root, p, tks); return; }
  const exl = execLine(p, false); if (exl) root.append(exl);
  const rep = reportBox(p); if (rep) root.append(rep);
  if (p.quota?.until) {
    const q = el('div', 'bl-quota');
    q.append(el('b', null, tr('Usage limit hit.')), tr(' New tickets in this project wait until {until}. Running work can finish.', { until: ctx.fmtDateTime(p.quota.until) }));
    q.append(actBtn(tr('Retry now'), 'quota-clear', p.quota.scope === 'project' ? p.key : null, null, { title: tr('Clear the pause; the next claims try again') }));
    root.append(q);
  }
  if (tks.some(t => t.state === 'in_progress')) root.append(el('h2', 'bl-h2', tr('In flight')), inFlight(tks));

  const stats = el('div', 'bl-stats');
  stats.append(progress(tks));
  for (const st of STATES) { const n = tks.filter(t => t.state === st).length; if (n) { const x = statePill(st); x.append(el('span', 'num', String(n))); stats.append(x); } }
  root.append(stats);

  const nyp = needsYouPanel(tks); if (nyp) root.append(nyp);

  const rm = roadmap(p);
  if (rm) {   // collapsible like the graph; the choice is remembered for every project
    const rsec = el('details', 'bl-sec'); rsec.open = store.get('roadmapOpen', true);
    const rsum = el('summary'); rsum.append(el('h2', 'bl-h2', tr('Roadmap')));
    // Collapse all / Expand all: fold every milestone card into a chip, or open them all (the × does one).
    if (rm.msKeys.length) {
      const setAll = on => {
        const d = new Set(store.get('blMsDismissed', []));
        for (const k of rm.msKeys) on ? d.add(k) : d.delete(k);
        store.set('blMsDismissed', [...d]);
        if (on && rm.msKeys.includes(ui.milestone)) ui.milestone = null;
        rsec.open = true; renderBacklog();
      };
      const ctl = el('span', 'bl-rm-ctl');
      for (const [label, on, off] of [[tr('Collapse all'), true, rm.collapsedN === rm.msKeys.length], [tr('Expand all'), false, rm.collapsedN === 0]]) {
        const b = el('button', 'bl-rm-btn', label); b.type = 'button'; b.disabled = off;
        b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); setAll(on); });
        ctl.append(b);
      }
      rsum.append(ctl);
    }
    rsec.append(rsum, rm);
    rsec.addEventListener('toggle', () => store.set('roadmapOpen', rsec.open));
    root.append(rsec);
  }
  else if (ui.milestone) ui.milestone = null;
  const msOk = t => !ui.milestone || (ui.milestone === '-' ? !t.milestone && !t.meta?.showcase_for : t.milestone === ui.milestone);
  const th = el('h2', 'bl-h2', tr('Tickets'));
  if (ui.milestone) { const x = el('button', 'chip on', `${ui.milestone === '-' ? tr('No milestone') : ui.milestone} ×`); x.addEventListener('click', () => { ui.milestone = null; renderBacklog(); }); th.append(' ', x); }
  const rows = visibleTickets(tks).filter(t => matches(t) && msOk(t));
  // (xx tickets, yy open, zz in progress) for the rows shown; open = not done or canceled.
  th.append(' ', el('span', 'bl-h2-count', tr('({n} tickets, {open} open, {wip} in progress)', {
    n: rows.length, open: rows.filter(t => !['done', 'canceled'].includes(t.state)).length,
    wip: rows.filter(t => t.state === 'in_progress').length })));
  root.append(th, controls(), table(rows));
}


// Project page tabs: Overview (what's running, the roadmap, the tickets) and Details (settings, standing
// instructions, project area, the dependency graph). The tab lives only in ?ptab= (none = Overview), so Back,
// Forward and old #report links always land on the tab their URL names.
const PTABS = [['overview', tr('Overview')], ['details', tr('Details')]];
function projTab() {
  const q = new URLSearchParams(location.search).get('ptab');
  return PTABS.some(([k]) => k === q) ? q : 'overview';
}
function setProjTab(k) {
  const url = new URL(location.href);
  if (k === 'overview') url.searchParams.delete('ptab'); else url.searchParams.set('ptab', k);
  if (url.href !== location.href) history.pushState({}, '', url.pathname + url.search + url.hash);
  renderBacklog();
  $(`#bl-ptab-${k}`)?.focus();
}
function projTabBar(cur) {
  const bar = el('div', 'tabs bl-tabs'); bar.setAttribute('role', 'tablist'); bar.setAttribute('aria-label', tr('Project views'));
  for (const [k, label] of PTABS) {
    const b = el('button', 'tab', label); b.type = 'button'; b.id = `bl-ptab-${k}`;
    b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(k === cur)); b.tabIndex = k === cur ? 0 : -1;
    b.addEventListener('click', () => { if (k !== cur) setProjTab(k); });
    b.addEventListener('keydown', e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault(); e.stopPropagation();
      const i = PTABS.findIndex(([x]) => x === k), j = (i + (e.key === 'ArrowRight' ? 1 : PTABS.length - 1)) % PTABS.length;
      setProjTab(PTABS[j][0]);
    });
    bar.append(b);
  }
  return bar;
}
function renderProjectDetails(root, p, tks) {
  const sub = [];
  if (p.repo) sub.push(el('span', 'num', p.repo.replace(/^\/Users\/[^/]+/, '~')));
  sub.push(el('span', null, tr('review {policy}', { policy: setting(p.key, 'review', 'ask') })), parallelControl(p));
  if (p.doc_slug) {
    const base = bl.data.artiBase;
    if (base) { const a = el('a', null, tr('doc: {slug}', { slug: p.doc_slug })); a.href = artiUrl(p.doc_slug, base); a.target = '_blank'; a.rel = 'noopener'; sub.push(a); }
    else sub.push(el('span', null, tr('doc: {slug}', { slug: p.doc_slug })));
  }
  const facts = el('div', 'bl-proj-facts'); facts.append(factRow('', ...sub));
  root.append(facts, projectSetup(p));
  const boxes = el('div', 'bl-proj-boxes'); boxes.append(instructionsBox(p), projectArea(p));
  root.append(boxes);
  root.append(el('h2', 'bl-h2', tr('Dependency graph')), graph(tks));
  table(visibleTickets(tks).filter(t => matches(t)));   // not shown: fills bl.rowOrder so ← → in a drawer opened from the graph still step through tickets
}

function graph(tks, big = false) {
  const wrap = el('div', 'bl-graph' + (big ? ' big' : ''));
  const shown = tks.filter(t => t.state !== 'canceled' || ui.closed === 'all');
  if (!shown.length) { wrap.append(el('div', 'prs-empty', tr('No tickets.'))); return wrap; }
  const W = big ? 250 : 200, H = big ? 86 : 58, GX = big ? 80 : 64, GY = big ? 26 : 20, PAD = 12;
  const cols = new Map();
  for (const t of [...shown].sort((a, b) => bl.order.get(a.key) - bl.order.get(b.key))) {
    const d = bl.depth.get(t.key) || 0;
    if (!cols.has(d)) cols.set(d, []);
    cols.get(d).push(t);
  }
  const pos = new Map();
  const depths = [...cols.keys()].sort((a, b) => a - b);
  // Order each column by the average row of its blockers (barycenter), so edges cross less.
  const row = new Map();
  depths.forEach((d, ci) => {
    const col = cols.get(d);
    if (ci > 0) {
      const bc = t => { const rs = (bl.blockers.get(t.key) || []).map(k => row.get(k)).filter(v => v != null); return rs.length ? rs.reduce((x, y) => x + y, 0) / rs.length : Infinity; };
      col.sort((a, b) => bc(a) - bc(b) || bl.order.get(a.key) - bl.order.get(b.key));
    }
    col.forEach((t, ri) => row.set(t.key, ri));
  });
  depths.forEach((d, ci) => cols.get(d).forEach((t, ri) => pos.set(t.key, { x: PAD + ci * (W + GX), y: PAD + ri * (H + GY) })));
  const width = PAD * 2 + depths.length * W + (depths.length - 1) * GX;
  const height = PAD * 2 + Math.max(...[...cols.values()].map(c => c.length)) * (H + GY) - GY;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`); svg.setAttribute('width', width); svg.setAttribute('height', height);
  for (const t of shown) {
    for (const b of bl.blockers.get(t.key) || []) {
      const a = pos.get(b), z = pos.get(t.key); if (!a || !z) continue;
      const x1 = a.x + W, y1 = a.y + H / 2, x2 = z.x, y2 = z.y + H / 2, mx = (x1 + x2) / 2;
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2 - 4},${y2}`);
      path.setAttribute('class', `bl-edge${FINAL.has(bl.byKey.get(b)?.state) ? ' met' : ''}`);
      path.dataset.from = b; path.dataset.to = t.key;
      svg.append(path);
      const tip = document.createElementNS(NS, 'path');
      tip.setAttribute('d', `M${x2 - 8},${y2 - 4} L${x2 - 2},${y2} L${x2 - 8},${y2 + 4}`);
      tip.setAttribute('class', `bl-edge${FINAL.has(bl.byKey.get(b)?.state) ? ' met' : ''}`);
      svg.append(tip);
    }
  }
  // Nodes are HTML so they can use the same pill styles and links; edges are drawn on top so none hide behind a box.
  const layer = el('div', 'bl-nodes'); layer.style.width = width + 'px'; layer.style.height = height + 'px';
  for (const t of shown) {
    const p = pos.get(t.key);
    const n = linkTo(el('a', `bl-node bl-${t.state}${isReady(t) ? ' ready' : ''}${bl.ticketKey === t.key ? ' sel' : ''}`), openPath(t));
    n.style.left = p.x + 'px'; n.style.top = p.y + 'px'; n.style.width = W + 'px'; n.style.height = H + 'px';
    n.title = `${t.key} · ${LABEL[t.state]}${isReady(t) ? ' · ' + tr('ready') : ''}\n${t.title}`;
    const top = el('div', 'bl-node-top'); top.append(stateIcon(t.state), el('span', 'num', t.project === tks[0].project ? t.key.slice(t.project.length + 1) : t.key));
    n.addEventListener('mouseenter', () => svg.querySelectorAll(`[data-from="${t.key}"], [data-to="${t.key}"]`).forEach(e => e.classList.add('hl')));
    n.addEventListener('mouseleave', () => svg.querySelectorAll('.hl').forEach(e => e.classList.remove('hl')));
    if (t.assignee === 'human') top.append(el('span', 'bl-node-tag', tr('human')));
    else if (isReady(t)) top.append(el('span', 'bl-node-tag ok', tr('ready')));
    const ct = clusterTag(t); if (ct) { n.classList.add('cluster'); top.append(ct); n.title += `\n${ct.title}\n${kidsOf(t).map(k => `${k.key} ${k.title}`).join('\n')}`; }
    n.append(top, el('div', 'bl-node-title', t.title));
    layer.append(n);
  }
  wrap.append(svg, layer);
  const scroller = el('div', 'bl-graph-scroll'); scroller.append(wrap);
  if (big) return scroller;
  const box = el('div', 'bl-graph-box');
  const ex = el('button', 'btn bl-graph-expand'); ex.type = 'button'; ex.title = tr('Open a larger view');
  ex.innerHTML = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>';
  ex.append(el('span', null, tr('Expand')));
  ex.addEventListener('click', () => openGraphModal(tks));
  box.title = tr('Click anywhere to expand');
  box.addEventListener('click', e => { if (e.target.closest('.bl-node, .bl-graph-expand')) return; openGraphModal(tks); });
  box.append(ex, scroller);
  return box;
}

function openGraphModal(tks) {
  const m = el('div', 'bl-modal');
  const card = el('div', 'bl-modal-card');
  const head = el('div', 'bl-modal-head');
  head.append(el('b', null, tr('Dependency graph')), el('span', null, tr('Hover a ticket to highlight its edges; click to open it.')));
  const close = el('button', 'btn icon'); close.title = tr('Close (Esc)');
  close.innerHTML = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  head.append(close);
  card.append(head, graph(tks, true));
  m.append(card);
  const done = () => { m.remove(); document.removeEventListener('keydown', esc, true); };
  const esc = e => { if (e.key === 'Escape') { e.stopPropagation(); done(); } };
  close.addEventListener('click', done);
  m.addEventListener('click', e => { if (e.target === m) done(); });
  card.addEventListener('click', e => { if (e.target.closest('.bl-node')) done(); });
  document.addEventListener('keydown', esc, true);
  document.body.append(m);
  // Fill the window: zoom the graph up (never down past 1) to fit the available area.
  const sc = card.querySelector('.bl-graph-scroll'), g = card.querySelector('.bl-graph');
  if (sc && g) {
    const z = Math.min((sc.clientWidth - 48) / g.offsetWidth, (sc.clientHeight - 48) / g.offsetHeight, 1.8);
    if (z > 1) g.style.zoom = String(z);
  }
}

const COLS = [
  ['order', '#', t => bl.order.get(t.key)],
  ['key', tr('Key'), t => [t.project, t.id]],
  ['title', tr('Title'), t => t.title.toLowerCase()],
  ['state', tr('State'), t => STATES.indexOf(t.state)],
  ['deps', tr('Waits on'), t => (bl.directBlockers.get(t.key) || []).length],
  ['blocks', tr('Blocks'), t => (bl.directDependents.get(t.key) || []).length],
  ['priority', tr('P'), t => t.priority],
  ['attempts', tr('Tries'), t => t.attempts],
  ['who', tr('Who'), t => t.claimed_by || t.assignee || ''],
  ['ms', tr('Milestone'), t => bl.milestones.get(t.milestone)?.seq ?? 1e9],
  ['prs', tr('PRs'), t => (t.prs || []).length],
  ['cost', tr('Cost'), t => t.usage?.cost ?? -1],
  ['updated', tr('Updated'), t => new Date(shownAt(t) || 0).getTime()],
];
// The Tickets tab: every column a project's table has (but its per-project # order), plus Project and Created.
const colOf = id => COLS.find(c => c[0] === id);
const ALL_COLS = [
  colOf('key'),
  ['project', tr('Project'), t => (bl.data.projects.find(x => x.key === t.project)?.name || t.project).toLowerCase()],
  colOf('title'), colOf('state'),
  ['created', tr('Created'), t => new Date(t.created || 0).getTime()],
  colOf('updated'), colOf('priority'), colOf('who'), colOf('prs'), colOf('cost'), colOf('ms'), colOf('attempts'), colOf('deps'), colOf('blocks'),
];
// Columns the Tickets tab can hide; Waits on, Blocks, Tries and Milestone start hidden. Key, title and state always show.
const TK_OPTIONAL = ['project', 'created', 'updated', 'priority', 'who', 'prs', 'cost', 'ms', 'attempts', 'deps', 'blocks'];
ui.tkHidden = (() => { const v = store.get('blTicketsHidden', null); return new Set(Array.isArray(v) ? v : ['deps', 'blocks', 'attempts', 'ms']); })();
const FIN_COLS = [
  ...COLS.filter(([id]) => ['key', 'title', 'state', 'who', 'ms', 'prs', 'cost'].includes(id)),
  ['finished', tr('Finished'), closedAt],
];

function cmp(a, b) {
  if (Array.isArray(a)) { for (let i = 0; i < a.length; i++) { const c = cmp(a[i], b[i]); if (c) return c; } return 0; }
  return a < b ? -1 : a > b ? 1 : 0;
}

function depChip(k, proj = bl.byKey.get(bl.ticketKey || '')?.project) {
  const t = bl.byKey.get(k);
  if (!t) return el('span', 'bl-chip', k);
  const c = linkTo(el('a', `bl-chip bl-${t.state}`), openPath(t)); c.title = `${t.title} · ${LABEL[t.state]}`;
  c.append(stateIcon(t.state), el('span', 'num', t.project === proj ? k.slice(t.project.length + 1) : k));
  if (FINAL.has(t.state)) c.classList.add('met');
  return c;
}

// A ticket's Waits on / Blocks cell: open tickets first, at most 3 chips, then a "…" that opens a small tip with all of them.
const DEP_SHOW = 3;
function depCell(keys, proj) {
  const sorted = [...keys].sort((a, b) => (FINAL.has(bl.byKey.get(a)?.state) ? 1 : 0) - (FINAL.has(bl.byKey.get(b)?.state) ? 1 : 0));
  if (sorted.length <= DEP_SHOW) return sorted.map(k => depChip(k, proj));
  const btn = el('button', 'bl-chip bl-dep-more', '…'); btn.type = 'button';
  btn.title = tr('Show all {n}', { n: sorted.length });
  const pop = el('div', 'bl-dep-pop'); pop.setAttribute('popover', '');
  pop.append(...sorted.map(k => depChip(k, proj)));
  btn.addEventListener('click', e => {
    e.stopPropagation();
    if (pop.matches(':popover-open')) return pop.hidePopover();
    pop.showPopover();
    const b = btn.getBoundingClientRect();
    pop.style.top = `${Math.min(b.bottom + 4, innerHeight - pop.offsetHeight - 8)}px`;
    pop.style.left = `${Math.max(8, Math.min(b.left, innerWidth - pop.offsetWidth - 8))}px`;
  });
  pop.addEventListener('click', e => e.stopPropagation());
  return [...sorted.slice(0, DEP_SHOW).map(k => depChip(k, proj)), btn, pop];
}

function table(tks, all = false) {
  bl.rowOrder = [];
  const openKey = parseBacklogPath(location.pathname)?.ticket || null;   // the route, not bl.ticketKey, which the drawer sets after the table renders
  const wrap = el('div', 'bl-table-wrap');
  const tbl = el('table', 'bl-table');
  const thead = el('thead'); const hr = el('tr');
  const has = {
    ms: tks.some(t => t.milestone) || (bl.data.milestones || []).some(m => tks[0] && m.project === tks[0].project),
    prs: tks.some(t => t.prs?.length),
    usage: tks.some(t => t.usage),
    who: tks.some(t => t.claimed_by || t.assignee),
  };
  // Finished mode: no graph columns; the last column is when the ticket finished; its own sort, newest first by default.
  const fin = !all && finishedMode();
  if (fin) tbl.classList.add('bl-fin');
  if (all) tbl.classList.add('bl-all');
  const sort = all ? ui.tkSort : fin ? ui.finSort : ui.sort;
  const cols = (all ? ALL_COLS.filter(([id]) => !ui.tkHidden.has(id)) : fin ? FIN_COLS : COLS).filter(([id]) => !(id === 'ms' && !has.ms) && !(id === 'prs' && !has.prs) && !(id === 'cost' && !has.usage) && !(id === 'who' && !has.who));
  const on = id => cols.some(c => c[0] === id);
  for (const [id, label] of cols) {
    const th = el('th', `c-${id}`); const b = el('button', null, label);
    if (sort.col === id) { th.setAttribute('aria-sort', sort.dir > 0 ? 'ascending' : 'descending'); b.append(el('span', 'bl-sort', sort.dir > 0 ? '↑' : '↓')); }
    b.addEventListener('click', () => {
      const next = { col: id, dir: sort.col === id ? -sort.dir : (id === 'updated' || id === 'finished' || id === 'created' ? -1 : 1) };
      if (all) { ui.tkSort = next; store.set('blTicketsSort', next); } else if (fin) ui.finSort = next; else { ui.sort = next; store.set('blProjSort', ui.sort); }
      renderBacklog();
    });
    th.append(b); hr.append(th);
  }
  thead.append(hr); tbl.append(thead);
  const key = cols.find(c => c[0] === sort.col)?.[2] || cols[0][2];
  const rows = [...tks].sort((a, b) => sort.dir * cmp(key(a), key(b)) || bl.order.get(a.key) - bl.order.get(b.key));
  const tbody = el('tbody');
  const treeMode = !all && !fin && sort.col === 'order' && sort.dir > 0;
  // Tree geometry over the visible rows: depth, and which ancestor levels continue below this row.
  const geo = new Map();
  if (treeMode) {
    const vis = new Set(rows.map(t => t.key));
    const parentOf = k => { let p = bl.treeParent.get(k); while (p && !vis.has(p)) p = bl.treeParent.get(p); return p; };
    const kids = new Map();
    for (const t of rows) { const p = parentOf(t.key); if (p) { if (!kids.has(p)) kids.set(p, []); kids.get(p).push(t.key); } }
    const walk = (k, depth, cont) => {
      const ks = kids.get(k) || [];
      ks.forEach((c, i) => { const last = i === ks.length - 1; geo.set(c, { depth, cont, last }); walk(c, depth + 1, [...cont, !last]); });
    };
    for (const t of rows) if (!parentOf(t.key)) { geo.set(t.key, { depth: 0, cont: [], last: true }); walk(t.key, 1, []); }
    for (const [k, ks] of kids) if (geo.has(k)) geo.get(k).kids = ks.length;
  }
  // Tree gutter: each title has a node dot; lines run between dots, left of the text, so they never cross it.
  const STEP = 18, PAD = 8, DOT = 5, TEXT = 16, MAXD = 8;
  // The Tickets tab shows one page of the sorted rows (TK_PER per page).
  const pageRows = all ? rows.slice(ui.tkPage * TK_PER, (ui.tkPage + 1) * TK_PER) : rows;
  for (const t of pageRows) {
    // On the Tickets tab, a paused project's tickets are dimmed (all but the state) and the project gets a pause mark.
    const pausedProj = all && bl.data.projects.find(x => x.key === t.project)?.status === 'paused';
    const r = el('tr', `bl-${t.state}${openKey === t.key ? ' sel' : ''}${needsCls(t)}${pausedProj ? ' bl-proj-paused' : ''}`); r.dataset.key = t.key;
    if (pausedProj) r.title = tr('Project paused: its tickets wait until it resumes');
    r.addEventListener('click', e => { if (e.target.closest('a')) return; go(openPath(t)); });
    bl.rowOrder.push(t);
    // Cells are built by column id and laid out in the columns' order (so a tab can reorder or hide them).
    const cells = {};
    const td = (cls, ...kids) => { const c = el('td', cls); c.append(...kids); cells[cls.split(' ')[0].slice(2)] = c; return c; };
    if (on('order')) td('c-order num', String(bl.order.get(t.key) - Math.min(...tks.map(x => bl.order.get(x.key))) + 1));
    const kl = linkTo(el('a', null, fin || all ? t.key : t.key.slice(t.project.length + 1)), openPath(t)); kl.title = t.key;
    td('c-key num', kl);
    if (on('project')) { const pr = bl.data.projects.find(x => x.key === t.project); const pl = linkTo(el('a', 'bl-proj-cell'), projPath(t.project)); pl.textContent = pr?.name || t.project; pl.title = t.project; if (pausedProj) pl.prepend(el('span', 'bl-paused-mark', '⏸ ')); td('c-project', pl); }
    const ttl = el('div', 'bl-tt');
    // A blocked ticket has nothing to open yet: its title is plain text.
    // The title links only to a session that is the ticket's own (its worker, briefing or handoff), never an orchestrator's.
    const own = (t.sessions || []).find(s => s.own && !s.missing) || null;
    const ho = t.meta?.handoff?.session || t.meta?.brief?.session;
    const wsess = needsYou(t) && ho ? { ...(t.sessions || []).find(s => s.id === ho), id: ho } : own;
    if (wsess) {
      const a = el('a', 'bl-tt-text linked'); a.href = `/s/${wsess.id}`;
      a.title = `${tr('Open the session: {title}', { title: wsess.title || wsess.id })}${t.sessions.length > 1 ? tr(' ({n} sessions; all in the details)', { n: t.sessions.length }) : ''}`;
      a.append(t.title);
      const ic = el('span', 'bl-tt-sess'); ic.innerHTML = SESSION_ICON; a.append(ic);
      a.addEventListener('click', e => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); e.stopPropagation(); ctx.openSession(wsess.id); });
      ttl.append(a);
    } else ttl.append(el('span', 'bl-tt-text', t.title));
    const clq = all ? ui.tk.q : ui.q, cl = clusterChip(t, clq); if (cl) ttl.append(cl);
    if (t.labels?.length) for (const l of t.labels) ttl.append(el('span', 'bl-label', l));
    const rl = resultLine(t); if (rl) ttl.append(rl);
    if (t.usage) { const u = el('div', 'bl-tt-usage num'); u.append(factRow('', tr('{n} turns', { n: t.usage.turns }), tr('{n} tokens', { n: fmtTok(t.usage.tokens) }), fmtCost(t.usage))); u.title = usageTitle(t.usage); ttl.append(u); }
    const tcell = td('c-title', ttl);
    const g = geo.get(t.key);
    if (g) {
      tcell.classList.add('tree');
      const d = Math.min(g.depth, MAXD);
      const x = lvl => PAD + Math.min(lvl, MAXD) * STEP + DOT;     // centre of the dot at this level
      ttl.style.marginLeft = `${d * STEP + TEXT}px`;
      g.cont.forEach((cont, i) => { if (cont && i < MAXD) { const v = el('i', 'bl-guide'); v.style.left = `${x(i)}px`; tcell.append(v); } });
      if (g.depth) {
        const e = el('i', 'bl-elbow'); e.style.left = `${x(g.depth - 1)}px`; e.style.width = `${x(g.depth) - x(g.depth - 1) - DOT}px`;
        tcell.append(e);
        if (!g.last) { const v = el('i', 'bl-guide'); v.style.left = `${x(g.depth - 1)}px`; tcell.append(v); }
      }
      if (g.kids) { const st = el('i', 'bl-stem'); st.style.left = `${x(g.depth)}px`; tcell.append(st); }
      const dot = el('i', `bl-node-dot bl-${t.state}`); dot.style.left = `${x(g.depth) - DOT}px`; tcell.append(dot);
    }
    td('c-state', statePill(t.state), ...(needsYou(t) ? [el('span', 'bl-needs-tag', tr('Needs you'))] : handling(t) ? [handlingTag(t)] : parked(t) ? [parkedTag(t)] : isReady(t) ? [el('span', 'bl-ready', tr('ready'))] : isBlocked(t) ? [el('span', 'bl-blocked', tr('blocked'))] : []));
    if (on('deps')) td('c-deps', ...depCell(bl.directBlockers.get(t.key) || [], t.project));
    if (on('blocks')) td('c-blocks', ...depCell(bl.directDependents.get(t.key) || [], t.project));
    if (on('priority')) td(`c-priority num p${t.priority}`, String(t.priority));
    if (on('attempts')) td('c-attempts num', t.attempts ? `${t.attempts}${t.max_attempts ? '/' + t.max_attempts : ''}` : '');
    if (on('who')) td('c-who', el('span', 'bl-who', t.claimed_by ? executorOf(t)[0] : (t.assignee || '')));
    const ms = bl.milestones.get(t.milestone);
    if (on('ms')) { const mc = td('c-ms', ...(ms ? [el('span', `bl-ms-chip ms-${ms.status}`, msName(ms))] : [])); if (ms) mc.title = ms.title; }
    if (on('prs')) td('c-prs', ...prChips(t, 3));
    if (on('cost')) td('c-cost num', fmtTimeCost(t.usage)).title = usageTitle(t.usage);
    if (on('created')) td('c-created', all ? ctx.fmtRelAgo(t.created) : fmtAgo(t.created)).title = t.created ? tr('Created {when}', { when: ctx.fmtDateTime(t.created) }) : '';
    if (fin) { const at = t.finished || t.updated; td('c-updated c-finished', fmtAgo(at)).title = tr('Finished {when}', { when: ctx.fmtDateTime(at) }); }
    else {
      const at = shownAt(t);
      td('c-updated', all && at ? ctx.fmtRelAgo(at) : fmtAgo(at)).title = at ? (ENDED.has(t.state) && t.finished ? tr('Finished {when}', { when: ctx.fmtDateTime(at) }) : t.changed ? tr('State changed {when}', { when: ctx.fmtDateTime(at) }) : tr('Updated {when}', { when: ctx.fmtDateTime(at) })) : '';
    }
    for (const [id] of cols) { const c = cells[id] || (id === 'finished' ? cells.updated : null); r.append(c || el('td', `c-${id}`)); }
    tbody.append(r);
    if (cl && clusterOpen(t, clq)) for (const k of kidsOf(t)) tbody.append(kidTr(k, t, g));
  }
  // A cluster's child, right under its root: key, title, state, PRs and when it finished; the rest is the root's.
  function kidTr(k, t, g) {
    const r = el('tr', `bl-kid-tr bl-${k.state}${openKey === k.key ? ' sel' : ''}`); r.dataset.key = k.key;
    r.addEventListener('click', e => { if (e.target.closest('a')) return; go(openPath(k)); });
    bl.rowOrder.push(k);
    for (const [id] of cols) {
      const c = el('td', `c-${id}`);
      if (id === 'key') { c.classList.add('num'); const a = linkTo(el('a', null, fin || all ? k.key : k.key.slice(k.project.length + 1)), openPath(k)); a.title = k.key; c.append(a); }
      else if (id === 'title') {
        const x = el('div', 'bl-tt'); x.append(el('span', 'bl-kid-mark'), el('span', 'bl-tt-text', k.title)); const rl = resultLine(k); if (rl) x.append(rl);
        if (g) {   // keep the tree's lines running past the children
          c.classList.add('tree');
          const at = lvl => PAD + Math.min(lvl, MAXD) * STEP + DOT, d = Math.min(g.depth, MAXD);
          x.style.marginLeft = `${d * STEP + TEXT}px`;
          const lines = g.cont.map((on, i) => (on && i < MAXD ? i : null)).filter(i => i != null);
          if (g.depth && !g.last) lines.push(g.depth - 1);
          if (g.kids) lines.push(g.depth);
          for (const i of lines) { const v = el('i', 'bl-guide'); v.style.left = `${at(i)}px`; c.append(v); }
        }
        c.append(x);
      } else if (id === 'state') c.append(statePill(k.state));
      else if (id === 'prs') c.append(...prChips(k, 3));
      else if (id === 'updated' || id === 'finished') { const w = k.finished || k.changed || k.updated; c.textContent = all && w ? ctx.fmtRelAgo(w) : fmtAgo(w); if (w) c.title = ctx.fmtDateTime(w); }
      r.append(c);
    }
    return r;
  }
  if (!rows.length) { const r = el('tr'); const c = el('td', 'prs-empty', fin ? (ui.q.trim() ? tr('No ticket finished in the last 7 days matches that search.') : tr('Nothing finished (done, canceled or failed) in the last 7 days.')) : ui.q ? tr('No tickets match that search.') : ui.closed === 'none' ? tr('No open tickets. Pick a past-hours window or All to see finished ones.') : tr('Nothing open or closed in the last {n} hours. Pick a longer window or All, or search.', { n: ui.recentHours })); c.colSpan = cols.length; r.append(c); tbody.append(r); }
  tbl.append(tbody); wrap.append(tbl);
  return wrap;
}

// ---- Tickets tab: one big table of every ticket, newest first; search, filter by state, project and who ----
const TK_KEY = 'blTicketsFilter';
ui.tkSort = (() => { const v = store.get('blTicketsSort', null); return v && typeof v.col === 'string' && (v.dir === 1 || v.dir === -1) ? v : { col: 'created', dir: -1 }; })();
ui.tk = (() => { const v = store.get(TK_KEY, {}) || {}; return { q: '', states: Array.isArray(v.states) ? v.states : [], pstates: Array.isArray(v.pstates) ? v.pstates : [], project: v.project || '', who: v.who || '' }; })();
const saveTk = () => store.set(TK_KEY, { states: ui.tk.states, pstates: ui.tk.pstates, project: ui.tk.project, who: ui.tk.who });
function colsChooser() {
  const d = el('details', 'bl-cols');
  if (ui.tkColsOpen) d.open = true;
  d.addEventListener('toggle', () => { ui.tkColsOpen = d.open; });
  const sum = el('summary', 'btn', tr('Columns')); d.append(sum);
  const menu = el('div', 'bl-cols-menu');
  for (const id of TK_OPTIONAL) {
    const col = ALL_COLS.find(c => c[0] === id); if (!col) continue;
    const lab = el('label'); const cb = el('input'); cb.type = 'checkbox'; cb.checked = !ui.tkHidden.has(id);
    cb.addEventListener('change', () => { if (cb.checked) ui.tkHidden.delete(id); else ui.tkHidden.add(id); store.set('blTicketsHidden', [...ui.tkHidden]); renderBacklog(); });
    lab.append(cb, ' ', col[1]); menu.append(lab);
  }
  d.append(menu);
  return d;
}
// ---- Factory page (/factory): the software factory together. Providers (the Claude accounts, public/providers.js,
// the landing tab), Workers (the factory floor: what runs now) and Stats (how it has been doing, public/stats.js). ----
const FACTORY_TABS = [['providers', tr('Providers'), '/factory'], ['workers', tr('Workers'), '/factory/workers'], ['stats', tr('Stats'), '/factory/stats']];
const factoryTab = () => parseBacklogPath(location.pathname)?.factory || null;
function renderFactoryPage(root, tab) {
  document.title = `${FACTORY_TABS.find(([k]) => k === tab)[1]} · ${tr('Factory')} · chito`;
  root.append(head(tr('Factory'), tr('Who does the work, what runs now, and how it has been going')));
  const bar = el('div', 'tabs bl-tabs'); bar.setAttribute('role', 'tablist'); bar.setAttribute('aria-label', tr('Factory views'));
  FACTORY_TABS.forEach(([k, label, path], i) => {
    const b = el('button', 'tab', label); b.type = 'button'; b.id = `fx-tab-${k}`;
    b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(k === tab)); b.tabIndex = k === tab ? 0 : -1;
    b.addEventListener('click', () => { if (k !== tab) go(path); });
    b.addEventListener('keydown', e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault(); e.stopPropagation();
      go(FACTORY_TABS[(i + (e.key === 'ArrowRight' ? 1 : FACTORY_TABS.length - 1)) % FACTORY_TABS.length][2]);
      $(`#fx-tab-${factoryTab()}`)?.focus();
    });
    bar.append(b);
  });
  root.append(bar);
  if (tab === 'providers') { const box = el('div', 'fx-providers'); root.append(box); mountProviders(box); return; }
  if (!bl.data) { root.append(el('div', 'prs-empty', tr('Loading…'))); return; }
  if (!bl.data.available) { root.append(el('div', 'prs-empty', tr('No backlog database.'))); return; }
  if (tab === 'workers') { renderFactoryTab(root, bl.data.tickets); return; }
  renderStatsTab(root, { data: { ...bl.data, tickets: bl.data.every }, cap: Number(setting(null, 'global_max_parallel', 8)) || 8, go, openPath,
    openSession: id => ctx.openSession(id), rerender: () => { if (factoryTab() === 'stats' && !midEdit()) renderBacklog(); } });
}

// ---- Factory → Workers: the software factory floor (a vanity dashboard) ----
// One block per worker slot (the global cap), five to a row, colored by project; gauges on top for sessions in
// flight, tokens per minute and spend per minute. Rates come from per-ticket usage deltas between refreshes
// (kept in memory for 10 minutes), so they start at zero and fill in as the tab stays open.
const factory = { samples: [], timer: null };
// Project colors: the projects on the floor right now share the color wheel evenly, so no two look alike.
const projHue = key => factory.hues?.[key] ?? 0;
function setFloorHues(live, shipped = []) {
  const keys = [...new Set([...live, ...shipped].map(t => t.project))].sort();
  factory.hues = Object.fromEntries(keys.map((k, i) => [k, Math.round(20 + i * 360 / Math.max(keys.length, 1))]));
}
function factorySample(live) {
  const now = Date.now();
  const per = {};
  for (const t of live) if (t.usage) per[t.key] = { tokens: t.usage.tokens || 0, cost: t.usage.cost || 0 };
  const last = factory.samples[factory.samples.length - 1];
  if (!last || now - last.at > 5000) factory.samples.push({ at: now, per });
  factory.samples = factory.samples.filter(s => now - s.at <= 10 * 60e3);
}
// Tokens and dollars per minute between two samples: only tickets seen in both, and never negative.
function factoryRate(a, b) {
  let tok = 0, usd = 0;
  for (const [k, v] of Object.entries(b.per)) { const o = a.per[k]; if (o) { tok += Math.max(0, v.tokens - o.tokens); usd += Math.max(0, v.cost - o.cost); } }
  const min = Math.max((b.at - a.at) / 60e3, 1 / 60);
  return { tok: tok / min, usd: usd / min };
}
function factoryRates() {
  const s = factory.samples;
  if (s.length < 2) return null;
  const now = factoryRate(s.find(x => s[s.length - 1].at - x.at <= 5 * 60e3) || s[0], s[s.length - 1]);
  const spark = [];
  for (let i = 1; i < s.length; i++) spark.push(factoryRate(s[i - 1], s[i]).tok);
  return { ...now, spark, mins: Math.max(1, Math.round((s[s.length - 1].at - s[0].at) / 60e3)) };
}
const fmtUsd = v => v >= 100 ? `$${Math.round(v)}` : `$${v.toFixed(2)}`;
function ringGauge(n, cap) {
  const r = 34, c = 2 * Math.PI * r, f = cap ? Math.min(1, n / cap) : 0;
  const svg = `<svg viewBox="0 0 84 84" class="fx-ring" aria-hidden="true"><circle cx="42" cy="42" r="${r}" class="fx-ring-bg"/>` +
    `<circle cx="42" cy="42" r="${r}" class="fx-ring-fg" stroke-dasharray="${(c * f).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 42 42)"/></svg>`;
  const w = el('div', 'fx-ring-wrap'); w.innerHTML = svg;
  const mid = el('div', 'fx-ring-mid'); mid.append(el('b', 'num', String(n)), el('span', 'num', `/ ${cap}`)); w.append(mid);
  return w;
}
function sparkline(vals) {
  const W = 120, H = 28;
  if (vals.length < 2) return null;
  const max = Math.max(...vals, 1);
  const pts = vals.map((v, i) => `${(i / (vals.length - 1) * W).toFixed(1)},${(H - 2 - v / max * (H - 4)).toFixed(1)}`).join(' ');
  const s = el('div', 'fx-spark'); s.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts}"/></svg>`;
  return s;
}
function fxGauge(label, value, sub, extra) {
  const g = el('div', 'fx-gauge');
  g.append(el('span', 'fx-g-label', label), el('b', 'num fx-g-value', value));
  if (sub) g.append(el('span', 'num fx-g-sub', sub));
  if (extra) g.append(extra);
  return g;
}
// A hamster on a wheel for each busy slot; the wheel turns faster the more tokens that ticket burns per minute.
function hamster(busy, secs) {
  const w = el('div', `fx-hamster${busy ? '' : ' still'}`); w.setAttribute('aria-hidden', 'true');
  if (busy) w.style.setProperty('--fx-spin', `${secs.toFixed(2)}s`);
  const spokes = [0, 30, 60, 90, 120, 150].map(a => `<line x1="30" y1="6" x2="30" y2="54" transform="rotate(${a} 30 30)"/>`).join('');
  w.innerHTML = `<svg viewBox="0 0 60 62"><g class="fx-stand"><line x1="30" y1="30" x2="18" y2="60"/><line x1="30" y1="30" x2="42" y2="60"/></g>` +
    `<g class="fx-wheel"><circle cx="30" cy="30" r="24"/><circle cx="30" cy="30" r="21" class="fx-rim"/>${spokes}<circle cx="30" cy="30" r="2.2" class="fx-hub"/></g>` +
    (busy ? `<g class="fx-ham"><path class="fx-tail" d="M21.5 45.5 q-2.5 -0.5 -3 -2"/>` +
      `<g class="fx-leg fx-leg-a"><line x1="25" y1="48" x2="23.5" y2="51.5"/><line x1="33" y1="48.5" x2="34.5" y2="51.5"/></g>` +
      `<g class="fx-leg fx-leg-b"><line x1="27" y1="48.5" x2="28.5" y2="51.5"/><line x1="31" y1="48" x2="29.5" y2="51.5"/></g>` +
      `<ellipse cx="29" cy="44.5" rx="8.5" ry="5.6" class="fx-body"/><ellipse cx="27.5" cy="46" rx="4.5" ry="2.6" class="fx-belly"/>` +
      `<circle cx="36.5" cy="42.5" r="4.4" class="fx-body"/><circle cx="35.2" cy="38.6" r="1.7" class="fx-ear"/>` +
      `<circle cx="38.3" cy="41.8" r="0.8" class="fx-eye"/><circle cx="40.6" cy="43.2" r="0.7" class="fx-nose"/></g>` : '') + `</svg>`;
  return w;
}
// Tokens per minute for one ticket over the samples that include it.
function ticketRate(key) {
  const s = factory.samples.filter(x => x.per[key]);
  if (s.length < 2) return 0;
  const a = s[0], b = s[s.length - 1];
  return Math.max(0, b.per[key].tokens - a.per[key].tokens) / Math.max((b.at - a.at) / 60e3, 1 / 60);
}
// Shipped: the last 24 hours, one column per hour, one brick per finished ticket, stacked in project color.
// A ticket that finishes while the tab is open drops onto the current hour's stack.
const HOUR = 3600e3;
function shippedTickets(all) {
  const start = Math.floor(Date.now() / HOUR) * HOUR - 23 * HOUR;
  return all.filter(t => t.state === 'done' && t.finished && Date.parse(t.finished) >= start)
    .sort((a, b) => (a.finished < b.finished ? -1 : 1));
}
function shippedChart(done) {
  const start = Math.floor(Date.now() / HOUR) * HOUR - 23 * HOUR;
  const cols = Array.from({ length: 24 }, () => []);
  for (const t of done) cols[Math.min(23, Math.floor((Date.parse(t.finished) - start) / HOUR))].push(t);
  const first = !factory.seenDone;
  factory.seenDone ||= new Set();
  const max = Math.max(1, ...cols.map(c => c.length));
  const bh = Math.max(4, Math.min(14, Math.floor(168 / max) - 2));
  const box = el('section', 'fx-ship');
  const hd = el('div', 'fx-ship-head');
  const peak = Math.max(...cols.map(c => c.length));
  hd.append(el('h2', 'bl-h2', tr('Shipped, last 24 hours')),
    el('span', 'num fx-ship-sum', tr('{n} tickets · peak {m} in an hour · {r} this hour', { n: done.length, m: peak, r: cols[23].length })));
  box.append(hd);
  const cap = el('div', 'fx-ship-cap', tr('Hover a brick to see the ticket; click to open it.'));
  const chart = el('div', 'fx-chart'); chart.setAttribute('role', 'img');
  chart.setAttribute('aria-label', tr('{n} tickets finished in the last 24 hours', { n: done.length }));
  cols.forEach((list, i) => {
    const col = el('div', `fx-col${i === 23 ? ' now' : ''}`);
    const at = new Date(start + i * HOUR);
    col.title = tr('{h}:00 · {n} finished', { h: String(at.getHours()).padStart(2, '0'), n: list.length });
    for (const t of list) {
      const b = linkTo(el('a', 'fx-brick'), openPath(t));
      b.style.setProperty('--fx-proj', `oklch(0.62 0.13 ${projHue(t.project)})`);
      b.style.height = `${bh}px`;
      if (!first && !factory.seenDone.has(t.key)) b.classList.add('drop');
      factory.seenDone.add(t.key);
      const info = `${t.key} · ${t.title} · ${tr('done {when}', { when: ctx.fmtDateTime(t.finished) })}`;
      b.setAttribute('aria-label', info);
      b.addEventListener('mouseenter', () => { cap.textContent = info; cap.classList.add('on'); });
      b.addEventListener('focus', () => { cap.textContent = info; cap.classList.add('on'); });
      col.append(b);
    }
    chart.append(col);
  });
  chart.addEventListener('mouseleave', () => { cap.textContent = tr('Hover a brick to see the ticket; click to open it.'); cap.classList.remove('on'); });
  const axis = el('div', 'num fx-axis');
  for (let i = 0; i < 24; i++) {
    const at = new Date(start + i * HOUR);
    axis.append(el('span', null, i === 23 ? tr('now') : i % 3 === 0 ? String(at.getHours()).padStart(2, '0') : ''));
  }
  const legend = el('div', 'fx-legend');
  const per = {};
  for (const t of done) per[t.project] = (per[t.project] || 0) + 1;
  for (const [k, n] of Object.entries(per).sort((a, b) => b[1] - a[1])) {
    const it = el('span', 'fx-leg-item'); it.style.setProperty('--fx-proj', `oklch(0.62 0.13 ${projHue(k)})`);
    it.append(el('span', 'fx-leg-sw'), el('span', null, k), el('span', 'num', String(n)));
    legend.append(it);
  }
  box.append(legend, chart, axis, cap);
  return box;
}
function renderFactoryTab(root, all) {
  const d = bl.data;
  const cap = Number(setting(null, 'global_max_parallel', 8)) || 8;
  const live = all.filter(t => t.state === 'in_progress').sort((a, b) => ((runSince(a) || '') < (runSince(b) || '') ? -1 : 1));
  factorySample(live);
  const shipped = shippedTickets(all);
  setFloorHues(live, shipped);
  const rates = factoryRates();
  const spent = live.reduce((s, t) => s + (t.usage?.cost || 0), 0);
  const toks = live.reduce((s, t) => s + (t.usage?.tokens || 0), 0);

  const top = el('div', 'fx-top');
  const inflight = el('div', 'fx-gauge fx-gauge-ring');
  inflight.append(ringGauge(live.length, cap), el('span', 'fx-g-label', tr('AI sessions in flight')));
  top.append(inflight,
    fxGauge(tr('Tokens / min'), rates ? fmtTok(Math.round(rates.tok)) : '…', rates ? tr('last {n} min', { n: Math.min(5, rates.mins) }) : tr('warming up'), rates ? sparkline(rates.spark) : null),
    fxGauge(tr('Spend / min'), rates ? fmtUsd(rates.usd) : '…', rates ? tr('{v} / hour', { v: fmtUsd(rates.usd * 60) }) : tr('warming up')),
    fxGauge(tr('On the floor now'), fmtUsd(spent), tr('{n} tokens', { n: fmtTok(toks) })),
    fxGauge(tr('Runs today'), String(d.daemon?.runsToday ?? '–'), d.daemon?.alive ? (d.daemon.enabled ? tr('daemon running') : tr('daemon paused')) : tr('daemon down'), daemonCog()));
  root.append(top);
  // Full screen: the whole page goes full screen (the tab re-renders every 10 s, so its own nodes can't hold it)
  // and body.fx-full hides everything but the factory. Esc leaves it as usual.
  const tools = el('div', 'fx-tools');
  const full = !!document.fullscreenElement;
  const fsb = el('button', 'btn fx-fs', full ? tr('Exit full screen') : tr('Full screen')); fsb.type = 'button';
  fsb.title = full ? tr('Leave full screen (Esc)') : tr('Show the factory floor full screen');
  fsb.insertAdjacentHTML('afterbegin', full
    ? '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>'
    : '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>');
  fsb.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen?.();
    else document.documentElement.requestFullscreen?.().catch(() => {});
  });
  if (!factory.fsBound) {
    factory.fsBound = true;
    document.addEventListener('fullscreenchange', () => {
      document.body.classList.toggle('fx-full', !!document.fullscreenElement && factoryTab() === 'workers');
      if (factoryTab() === 'workers') renderBacklog();
    });
  }
  tools.append(fsb);
  root.append(tools);

  const floor = el('div', 'fx-floor');
  const n = Math.max(cap, live.length);
  for (let i = 0; i < n; i++) {
    const t = live[i];
    if (!t) { const e = el('div', 'fx-slot idle'); e.append(el('span', 'num fx-slot-n', String(i + 1)), hamster(false), el('span', 'fx-idle', tr('idle'))); floor.append(e); continue; }
    const b = linkTo(el('a', 'fx-slot'), openPath(t));
    b.style.setProperty('--fx-proj', `oklch(0.6 0.13 ${projHue(t.project)})`);
    const since = runSince(t);
    const head = el('div', 'fx-slot-head');
    head.append(el('span', 'fx-dot'), el('span', 'num fx-proj', t.project), el('span', 'fx-model', (t.spawn?.model || '').replace(/^claude-/, '')));
    const tk = el('div', 'fx-ticket'); tk.append(el('span', 'num fx-key', t.key.slice(t.project.length + 1)), el('span', 'fx-title', t.title), ...[clusterTag(t)].filter(Boolean));
    const foot = el('div', 'num fx-slot-foot');
    foot.append(runTag(t), el('span', null, t.usage ? fmtTok(t.usage.tokens) : '–'), el('b', null, t.usage ? fmtCost(t.usage) : '–'));
    b.title = `${t.key} ${t.title}${t.claimed_by ? `\n${t.claimed_by}` : ''}${t.touching ? `\n${tr('touching: {what}', { what: t.touching })}` : ''}`;
    const r = ticketRate(t.key);   // ~2.4 s per turn when quiet, down to 0.35 s at 200k tokens/min and up
    b.append(head, tk, foot, hamster(true, r ? Math.max(0.35, 2.4 - Math.log10(1 + r / 1000) * 0.9) : 1.6));
    floor.append(b);
  }
  root.append(floor, shippedChart(shipped));
  // keep the floor live while the tab is open
  if (!factory.timer) factory.timer = setInterval(async () => {
    if (factoryTab() !== 'workers' || document.hidden || $('#backlog')?.hidden) return;
    await loadBacklog(); if (!midEdit()) renderBacklog();
  }, 10000);
}

const TK_PER = 100;
ui.tkPage = 0; ui.tkPageSig = null;
// "‹ Prev 1 2 3 4 5 … N Next ›". Always the same number of equal-width slots (7 once there are more than 7 pages:
// the first and last pages, the current one with its neighbours, "…" for gaps), so Prev and Next never move.
function pageSlots(cur, pages) {
  if (pages <= 7) return [...Array(pages).keys()];
  if (cur <= 3) return [0, 1, 2, 3, 4, null, pages - 1];
  if (cur >= pages - 4) return [0, null, pages - 5, pages - 4, pages - 3, pages - 2, pages - 1];
  return [0, null, cur - 1, cur, cur + 1, null, pages - 1];
}
function pager(cur, pages, goTo) {
  const nav = el('nav', 'bl-pager'); nav.setAttribute('aria-label', tr('Pages'));
  const step = (label, n) => {
    const b = el('button', 'bl-pg bl-pg-step', label); b.type = 'button';
    if (n < 0 || n >= pages) b.disabled = true; else b.addEventListener('click', () => goTo(n));
    return b;
  };
  nav.append(step(tr('‹ Prev'), cur - 1));
  for (const n of pageSlots(cur, pages)) {
    if (n == null) { nav.append(el('span', 'bl-pg bl-pg-gap', '…')); continue; }
    const b = el('button', 'bl-pg num', String(n + 1)); b.type = 'button';
    if (n === cur) b.setAttribute('aria-current', 'page'); else b.addEventListener('click', () => goTo(n));
    nav.append(b);
  }
  nav.append(step(tr('Next ›'), cur + 1));
  return nav;
}

function renderTicketsTab(root, all, projects) {
  const f = ui.tk;
  const live = new Set(projects.map(p => p.key));
  const base = all.filter(t => live.has(t.project));
  const q = f.q.trim().toLowerCase();
  const textOk = t => !q || q.split(/\s+/).every(w => `${t.key} ${t.title} ${kidHay(t)} ${(t.labels || []).join(' ')} ${t.project}`.toLowerCase().includes(w));
  const whoOk = t => !f.who || (f.who === 'human' ? t.assignee === 'human' : f.who === 'agents' ? t.assignee !== 'human' : f.who === 'you' ? needsYou(t) : true);
  // A project's status, for the project-status chips (archived projects are not on this tab).
  const pstatus = new Map(projects.map(p => [p.key, p.status === 'active' ? 'executing' : p.status]));
  const pre0 = base.filter(t => textOk(t) && whoOk(t) && (!f.project || t.project === f.project));
  const pre = pre0.filter(t => !f.pstates.length || f.pstates.includes(pstatus.get(t.project)));
  const shown = pre.filter(t => !f.states.length || f.states.includes(t.state));

  const ctl = el('div', 'board-controls bl-tk-controls');
  const box = el('div', 'search board-search');
  box.innerHTML = '<svg viewBox="0 0 24 24" class="search-icon"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';
  const inp = el('input'); inp.type = 'search'; inp.id = 'bltq'; inp.placeholder = tr('Search key, title, label or project'); inp.value = f.q; inp.autocomplete = 'off'; inp.spellcheck = false;
  inp.addEventListener('input', () => { f.q = inp.value; ui.taIdx = 0; ui.taOpen = true; const pos = inp.selectionStart; renderBacklog(); const n = $('#bltq'); n.focus(); n.setSelectionRange(pos, pos); });
  projectTypeahead(box, inp, projects, f.project || null, key => { f.project = key || ''; saveTk(); renderBacklog(); }, () => { f.q = ''; });
  inp.addEventListener('keydown', e => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); if (inp.value) { f.q = ''; renderBacklog(); } else inp.blur(); } });
  box.append(inp, ...box.querySelectorAll('.bl-ta')); ctl.append(box);
  const sel = (label, cur, opts, set) => {
    const w = el('label', 'bl-sel'); w.append(el('span', null, label));
    const s = el('select'); for (const [v, txt] of opts) { const o = el('option', null, txt); o.value = v; if (v === cur) o.selected = true; s.append(o); }
    s.addEventListener('change', () => { set(s.value); saveTk(); renderBacklog(); });
    w.append(s); return w;
  };
  ctl.append(sel(tr('Project'), f.project, [['', tr('All projects')], ...[...projects].sort((a, b) => a.key.localeCompare(b.key)).map(p => [p.key, `${p.key} · ${p.name}`])], v => { f.project = v; }));
  ctl.append(colsChooser());
  ctl.append(sel(tr('Who'), f.who, [['', tr('Anyone')], ['agents', tr('Agents')], ['human', tr('Human')], ['you', tr('Needs you')]], v => { f.who = v; }));
  root.append(ctl);

  // Project-status chips: tickets of projects that are planning, executing, paused or done; none picked = all.
  const pchips = el('div', 'bl-tk-states bl-tk-pstates'); pchips.setAttribute('role', 'group'); pchips.setAttribute('aria-label', tr('Filter by project status'));
  pchips.append(el('span', 'bl-tk-rowcap', tr('Project')));
  for (const ps of PROJECT_STATUSES) {
    const n = pre0.filter(t => pstatus.get(t.project) === ps).length;
    const on = f.pstates.includes(ps);
    const b = el('button', `bl-tk-state${on ? ' on' : ''}`); b.type = 'button'; b.setAttribute('aria-pressed', String(on));
    b.append(el('span', `bl-pstate ps-${ps}`, PSTATE[ps]), el('span', 'num', String(n)));
    if (!n && !on) b.classList.add('empty');
    b.addEventListener('click', () => { f.pstates = on ? f.pstates.filter(x => x !== ps) : [...f.pstates, ps]; saveTk(); renderBacklog(); });
    pchips.append(b);
  }
  const allP = el('button', 'bl-tk-all', f.pstates.length ? tr('Any project status') : tr('Showing every project status')); allP.type = 'button'; allP.disabled = !f.pstates.length;
  allP.addEventListener('click', () => { f.pstates = []; saveTk(); renderBacklog(); });
  pchips.append(allP);
  root.append(pchips);

  // State chips, every state with its count under the other filters; none picked = all.
  const chips = el('div', 'bl-tk-states'); chips.setAttribute('role', 'group'); chips.setAttribute('aria-label', tr('Filter by state'));
  chips.append(el('span', 'bl-tk-rowcap', tr('Ticket')));
  for (const st of STATES) {
    const n = pre.filter(t => t.state === st).length;
    const on = f.states.includes(st);
    const b = el('button', `bl-tk-state${on ? ' on' : ''}`); b.type = 'button'; b.setAttribute('aria-pressed', String(on));
    b.append(statePill(st), el('span', 'num', String(n)));
    if (!n && !on) b.classList.add('empty');
    b.addEventListener('click', () => { f.states = on ? f.states.filter(x => x !== st) : [...f.states, st]; saveTk(); renderBacklog(); });
    chips.append(b);
  }
  const allB = el('button', 'bl-tk-all', f.states.length ? tr('All states') : tr('Showing all states')); allB.type = 'button'; allB.disabled = !f.states.length;
  allB.addEventListener('click', () => { f.states = []; saveTk(); renderBacklog(); });
  chips.append(allB);
  const pbar = el('div', 'bl-tk-pagebar');   // the count and the pager stay together, at the right
  pbar.append(el('span', 'bl-tk-count num', tr('{n} of {total} tickets', { n: shown.length, total: base.length })));
  chips.append(pbar);
  // Pages of TK_PER; any change of filter or sort goes back to page 1.
  const sig = JSON.stringify([f.q, f.project, f.who, f.pstates, f.states, ui.tkSort]);
  if (sig !== ui.tkPageSig) { ui.tkPageSig = sig; ui.tkPage = 0; }
  const pages = Math.max(1, Math.ceil(shown.length / TK_PER));
  ui.tkPage = Math.min(ui.tkPage, pages - 1);
  if (pages > 1) pbar.append(pager(ui.tkPage, pages, n => { ui.tkPage = n; renderBacklog(); $('#backlog').scrollTop = 0; }));
  root.append(chips);
  root.append(table(shown, true));
  if (pages > 1) { const bottom = el('div', 'bl-pager-bottom'); bottom.append(pager(ui.tkPage, pages, n => { ui.tkPage = n; renderBacklog(); $('#backlog').scrollTop = 0; })); root.append(bottom); }
}

// ---- ticket drawer ----
const HARNESS_NAMES = { claude: 'Claude Code', pi: 'Pi', codex: 'Codex' };
// A ticket URL asks for its ticket before the board, so the server (one thread) answers the small request first.
let ticketPrefetch = null;
const requestTicket = key => fetch(`/api/backlog/ticket/${encodeURIComponent(key)}`)
  .then(async r => ({ ok: r.ok, status: r.status, t: r.ok ? await r.json() : null }));
function fetchTicket(key) {
  if (ticketPrefetch?.key === key) { const p = ticketPrefetch.promise; ticketPrefetch = null; return p; }
  return requestTicket(key);
}
async function renderDrawer(key) {
  const box = $('#bl-drawer');
  bl.ticketKey = key;
  if (!key) { box.hidden = true; box.textContent = ''; return; }
  box.hidden = false;
  if (!bl.ticket || bl.ticket.key !== key) {
    box.textContent = '';
    box.append(el('div', 'prs-empty', tr('Loading…')));
  } else if (bl.data) drawDrawer(box, bl.ticket);
  try {
    const r = await fetchTicket(key);
    if (!r.ok) throw new Error(r.status === 404 ? tr('No ticket {key}', { key }) : `HTTP ${r.status}`);
    const t = r.t;
    if (bl.ticketKey !== key) return;
    bl.ticket = t;
    if (bl.data) drawDrawer(box, t);
    else try { drawDrawer(box, t); } catch (e) { console.warn('[chito] ticket panel waits for the board:', e); }
  } catch (e) { if (bl.ticketKey === key) { box.textContent = ''; box.append(closeBtn(), el('div', 'board-status', e.message)); } }
}

function closeBtn() {
  const b = el('button', 'btn icon bl-close'); b.title = tr('Close (Esc)'); b.setAttribute('aria-label', tr('Close'));
  b.innerHTML = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  b.addEventListener('click', closeDrawer);
  return b;
}

export function closeDrawer() {
  const r = parseBacklogPath(location.pathname);
  if (r?.ticket) { const pt = new URLSearchParams(location.search).get('ptab'); go(projPath(r.project) + (pt ? `?ptab=${encodeURIComponent(pt)}` : '')); return true; }
  if (r && queryTicket()) { const u = new URL(location.href); u.searchParams.delete('ticket'); go(u.pathname + u.search); return true; }
  if (queryTicket()) { const u = new URL(location.href); u.searchParams.delete('ticket'); history.pushState({}, '', u.pathname + u.search); renderDrawer(null); return true; }
  return false;
}

function drawDrawer(box, t) {
  const keepScroll = box.dataset.key === t.key ? box.scrollTop : 0;
  box.dataset.key = t.key;
  box.textContent = '';
  const top = el('div', 'bl-d-top');
  // "KEY [state]"; the key opens the project page.
  const pr = bl.data?.projects?.find(x => x.key === t.project);
  const keyLink = linkTo(el('a', 'num bl-d-key', t.key), projPath(t.project));
  keyLink.title = tr('Go to project {key}', { key: pr?.name ? `${t.project} · ${pr.name}` : t.project });
  top.append(keyLink, statePill(t.state), closeBtn());
  box.append(top, el('h3', 'bl-d-title', t.title));
  if (t.root) {   // a child: which cluster it is in, and the session that works it
    const c = el('div', 'bl-d-root');
    const a = linkTo(el('a', 'bl-d-root-link'), openPath(t.root));
    a.append(stateIcon(t.root.state), el('span', 'num', t.root.key), el('span', 'bl-d-root-title', t.root.title), ...[clusterTag(t.root)].filter(Boolean));
    c.append(el('span', 'bl-d-lbl', tr('Part of cluster')), a);
    const rs = workerSession(bl.byKey?.get(t.root.key) || {});
    if (rs) c.append(sessionLink(rs, tr('Its session')));
    box.append(c);
  }
  box.append(ticketActions(t));
  if (ui.notesFor === t.key && t.state === 'in_review') box.append(approveNotesForm(t));
  if (t.meta?.tldr?.text) {
    const tb = el('section', 'bl-d-tldr');
    tb.append(el('h4', 'bl-d-h', tr('TL;DR')), md(t.meta.tldr.text));
    box.append(tb);
  }
  const ho = handoffView(t);
  if (ho) box.append(ho);
  if (t.kids?.length) {
    const { done, total } = clusterCount(t.kids);
    const sec = el('section', 'bl-d-kids');
    const h = el('h4', 'bl-d-h', tr('Cluster')); h.append(' ', el('span', 'num', `${done}/${total}`)); h.title = tr('One session runs this ticket and its children, one or several PRs');
    sec.append(h, progress(t.kids));
    const list = el('div', 'bl-kids');
    for (const k of t.kids) { list.append(kidRow(k)); const line = k.state === 'done' ? doneLine(k).replace(URL_RE, '').trim() : ''; if (line) list.append(el('div', 'bl-kid-res', line)); }
    sec.append(list); box.append(sec);
  }

  const more = el('details', 'bl-d-more');
  more.open = ui.detailsOpen === t.key;
  more.addEventListener('toggle', () => { ui.detailsOpen = more.open ? t.key : null; });
  const dl = el('dl', 'bl-d-meta');
  const row = (k, ...v) => { if (!v.length || v.every(x => x == null || x === '')) return; dl.append(el('dt', null, k)); const dd = el('dd'); dd.append(...v.filter(x => x != null)); dl.append(dd); };
  const prio = PRIO[t.priority] ?? String(t.priority);
  row(tr('Priority'), `${prio} (${t.priority})`);
  const pms = (bl.data?.milestones || []).filter(m => m.project === t.project && m.status !== 'canceled');
  const msOf = pms.find(m => m.key === t.milestone);
  if (pms.length && !t.meta?.showcase_for && !t.root) {
    const s = el('select', 'bl-d-ms');
    for (const [v, txt] of [['', tr('None')], ...pms.map(m => [m.key, `${msName(m)} ${msTitle(m)}`])]) { const o = el('option', null, txt); o.value = v; if (v === (t.milestone || '')) o.selected = true; s.append(o); }
    s.addEventListener('change', () => act('ticket-milestone', t.key, s.value));
    row(tr('Milestone'), s);
  } else if (t.milestone) row(tr('Milestone'), msOf ? `${t.milestone} ${msOf.title}` : t.milestone);
  if (t.root) row(tr('Status'), tr('Runs in the session of {key}', { key: t.root.key }));
  else if (t.state === 'todo' && bl.data) row(tr('Status'), isBlocked(bl.byKey.get(t.key) || t) ? tr('Blocked by open tickets') : t.assignee === 'human' ? tr('Ready, waiting on you') : tr('Ready to run'));
  row(tr('Assignee'), t.assignee === 'human' ? tr('human') : t.assignee || null);
  row(tr('Claimed by'), t.claimed_by || null);
  if (t.lease_until && t.state === 'in_progress') row(tr('Lease until'), ctx.fmtDateTime(t.lease_until));
  row(tr('Attempts'), t.attempts ? (t.max_attempts ? tr('{n} of {max}', { n: t.attempts, max: t.max_attempts }) : String(t.attempts)) : null);
  row(tr('Labels'), t.labels?.length ? t.labels.join(', ') : null);
  row(tr('Locks'), t.locks?.length ? t.locks.join(', ') : null);
  const meta = { ...t.meta }; for (const k of ['sessions', 'brief', 'handoff', 'showcase_for', 'tldr', 'cluster', 'cluster_left', 'canceled_with']) delete meta[k];
  if (meta.review) { row(tr('Review'), meta.review); delete meta.review; }
  if (meta.size) { row(tr('Size'), meta.size); delete meta.size; }
  for (const [k, v] of Object.entries(meta)) row(k, typeof v === 'string' ? v : JSON.stringify(v));
  if (t.doc_slug) {
    const base = bl.data?.artiBase;
    if (base) { const a = el('a', null, t.doc_slug); a.href = artiUrl(t.doc_slug, base); a.target = '_blank'; a.rel = 'noopener'; row(tr('Design doc'), a); }
    else row(tr('Design doc'), t.doc_slug);
  }
  const tu = bl.byKey.get(t.key)?.usage;
  if (tu) { const x = factRow('', fmtTimeCost(tu), tr('{n} turns', { n: tu.turns }), tr('{n} tokens', { n: fmtTok(tu.tokens) })); x.title = usageTitle(tu); row(tr('Usage'), x); }
  row(tr('Created'), ctx.fmtDateTime(t.created));
  if (t.started) row(tr('Started'), ctx.fmtDateTime(t.started));
  if (t.finished) row(tr('Finished'), ctx.fmtDateTime(t.finished));
  const brief = [prio, t.claimed_by && t.state === 'in_progress' ? tr('claimed') : null,
    t.attempts ? tr('try {n}', { n: t.attempts }) : null, tu ? fmtTimeCost(tu) : null,
    msOf ? msName(msOf) : null, t.finished ? fmtAgo(t.finished) : t.started ? fmtAgo(t.started) : fmtAgo(t.created)].filter(Boolean);
  const sm = el('summary', 'bl-d-more-sum');
  sm.append(el('span', 'bl-d-more-h', tr('Details')), el('span', 'bl-d-more-brief', brief.join(' · ')));
  more.append(sm, dl);
  box.append(more);

  if (t.blockers.length || t.dependents.length) {
    const deps = el('div', 'bl-d-deps');
    const near = (list, m) => { const k = m?.get(t.key); return k ? list.filter(b => k.includes(b.key)) : list; };
    const wb = near(t.blockers, bl.directBlockers), bk = near(t.dependents, bl.directDependents);
    if (wb.length) { const r = el('div'); r.append(el('span', 'bl-d-lbl', tr('Waits on')), ...wb.map(b => depChip(b.key))); deps.append(r); }
    if (bk.length) { const r = el('div'); r.append(el('span', 'bl-d-lbl', tr('Blocks')), ...bk.map(b => depChip(b.key))); deps.append(r); }
    box.append(deps);
  }

  if (t.prs?.length) {
    box.append(el('h4', 'bl-d-h', tr('Pull requests')));
    const list = el('div', 'bl-d-prs');
    for (const pr of t.prs) {
      const gh = ctx.getPr ? ctx.getPr(pr.url) : null;
      const a = el('a', `bl-d-pr st-${gh?.state || 'UNKNOWN'}`); a.href = pr.url; a.target = '_blank'; a.rel = 'noopener';
      a.append(el('span', 'num', `${(pr.repo || '').split('/').pop()} #${pr.number}`), el('span', 'bl-d-pr-title', gh?.title || ''), el('span', 'bl-d-pr-state', gh?.state ? PR_STATE[gh.state] || gh.state.toLowerCase() : ''));
      list.append(a);
    }
    box.append(list);
  }
  if (t.sessions.length) {
    box.append(el('h4', 'bl-d-h', tr('Sessions')));
    const list = el('div', 'bl-d-sessions');
    for (const s of t.sessions) {
      const a = el('a', 'bl-d-sess');
      a.href = `/s/${s.id}`;
      a.addEventListener('click', e => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); ctx.openSession(s.id); });
      a.innerHTML = SESSION_ICON;
      const hn = HARNESS_NAMES[s.source || 'claude'] || s.source;
      const hc = s.missing ? null : el('span', `harness-chip hc-${s.source || 'claude'}`, hn);
      if (hc) hc.title = tr('Harness: {name}', { name: hn });
      a.append(el('span', 'bl-d-sess-title', s.title || (s.missing ? tr('Transcript not found') : s.id.slice(0, 8))), ...(hc ? [hc] : []), factRow('bl-d-sess-meta', ROLE[s.role] || s.role, s.lastTime ? ctx.fmtRelAgo(s.lastTime) : ''));
      list.append(a);
    }
    box.append(list);
  }

  if (t.result) {
    const failed = t.result.startsWith('FAILED');
    const rb = el('section', `bl-d-result${failed ? ' failed' : ''}`);
    rb.append(el('h4', 'bl-d-h', failed ? tr('Last failure') : tr('Result')), md(t.result));
    box.append(rb);
  }
  // Screenshots the worker attached (bl done --pic, CHITO-57).
  const shots = pics(t.meta?.pics, 'bl-ho-pics');
  if (shots) box.append(el('h4', 'bl-d-h', tr('Screenshots')), shots);
  if (t.meta?.schedule) {   // a scheduled run: its report lives on the Schedules tab
    const sp = `/schedules/${encodeURIComponent(t.meta.schedule)}?run=${encodeURIComponent(t.key)}`;
    const a = el('a', 'bl-d-sched', t.meta.output ? tr('See its output on Schedules') : tr('One run of a schedule: see it on Schedules'));
    a.href = sp;
    a.addEventListener('click', e => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); ctx.navigate(sp); });
    box.append(a);
  }
  box.append(el('h4', 'bl-d-h', tr('Spec')));
  box.append(t.body ? md(t.body) : el('p', 'bl-d-empty', tr('No body. The title is the spec.')));

  if (t.events.length) {
    box.append(el('h4', 'bl-d-h', tr('Activity')));
    const ev = el('ol', 'bl-d-events');
    for (const e of [...t.events].reverse()) {
      const li = el('li', `ev-${e.kind}`);
      const head = el('div', 'bl-ev-head');
      const when = el('span', 'num', ctx.fmtRelAgo(e.at)); when.title = ctx.fmtDateTime(e.at);
      head.append(el('b', null, EVENT[e.kind] || e.kind), el('span', null, e.actor || ''), when);
      if (e.session_id) head.append(sessionLink({ id: e.session_id, title: tr('Open the session that wrote this') }));
      if (e.data?.log) { const lg = el('span', 'num bl-ev-log', e.data.log.split('/').pop()); lg.title = e.data.log; head.append(lg); }
      li.append(head);
      if (e.body) li.append(e.kind === 'comment' ? md(e.body) : el('div', 'bl-ev-body', e.body));
      ev.append(li);
    }
    box.append(ev);
  }
  box.scrollTop = keepScroll;
}

// ---------- lifecycle ----------
export function initBacklog(c) {
  ctx = c;
  setTeamsKit({ ctx, data: () => bl.data, rerender: () => { if (!$('#backlog')?.hidden && !midEdit()) renderBacklog(); }, head, md, linkTo, openPath, progress,
    needRow, handling, parked, msActions, msTickets, prChips, stateIcon, actBtn, act, isBlocked, nextMilestone, MS_LABEL, PSTATE, setNeedsOrder: list => { bl.needsOrder = list; } });
  // With a ticket open, Left / Right step through the tickets in the table's order.
  document.addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented) return;
    if (e.target.closest?.('input, textarea, select, [contenteditable="true"]') || document.querySelector('.modal:not([hidden])')) return;
    if ($('#backlog')?.hidden) return;
    const d = $('#bl-drawer'); const open = d && !d.hidden && bl.ticketKey;
    const rows = bl.rowOrder || [], needs = bl.needsOrder || [];
    const back = e.key === 'ArrowLeft';
    // A ticket in the table steps through the table; one waiting on you (or none open, with items waiting)
    // cycles through "Waiting on you", wrapping at either end.
    if (open && rows.some(t => t.key === bl.ticketKey)) {
      const i = rows.findIndex(t => t.key === bl.ticketKey);
      const next = rows[i + (back ? -1 : 1)];
      if (!next) return;
      e.preventDefault();
      go(openPath(next));
      document.querySelector(`.bl-table tr[data-key="${CSS.escape(next.key)}"]`)?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (!needs.length || (open && !needs.some(t => t.key === bl.ticketKey))) return;
    const i = open ? needs.findIndex(t => t.key === bl.ticketKey) : (back ? 0 : -1);
    const next = needs[(i + (back ? -1 : 1) + needs.length) % needs.length];
    e.preventDefault();
    go(openPath(next));
  });
  document.addEventListener('click', e => {
    const d = $('#bl-drawer');
    if (!d || d.hidden || !e.isTrusted) return;
    if (e.target.closest('#bl-drawer, .bl-card, .bl-node, .bl-table tbody tr, .bl-chip, .bl-cl, .bl-kid, .bl-flight-row, .bl-compact-row, .bl-row-toggles, .dp-ticket, .toast, .modal, a[href^="/projects/"]')) return;
    if (!document.body.contains(e.target)) return; // re-rendered under the click
    closeDrawer();
  });
  const k = parseBacklogPath(location.pathname) && openKey();
  if (k) ticketPrefetch = { key: k, promise: requestTicket(k) };
  loadBacklog().then(() => { if (!$('#backlog').hidden) renderBacklog(); });
}

// True while the person is in a field or form the auto-refresh would rebuild under them.
function midEdit() {
  const a = document.activeElement;
  // the Org chat box is focused on its own when the page opens, so it holds re-renders only once it has a draft
  if (document.querySelector('.org-chain-dlg[open]')) return true;   // a re-render would drop the session-chain pop-up out of its modal layer
  return a?.id === 'blq' || a?.id === 'bltq' || !!a?.closest?.('.bl-approve-notes, .bl-ho-reply, .tm-memo-in') || !!(a?.matches?.('.org-chat-in') && a.value);
}
export function startBacklogPolling() {
  stopBacklogPolling();
  if (!ui.refresh) return;
  bl.timer = setInterval(async () => {
    if (document.hidden) return;
    await loadBacklog();
    if (midEdit()) return; // don't steal focus mid-typing
    const scroller = $('#backlog'); const y = scroller.scrollTop;
    ctx.autoRefresh = true;   // the Org page doesn't move the cursor on a timed refresh (public/org.js focusChat)
    try { renderBacklog(); } finally { ctx.autoRefresh = false; }
    scroller.scrollTop = y;
  }, ui.refresh * 1000);
}
export function stopBacklogPolling() { clearInterval(bl.timer); bl.timer = null; }
export function backlogRefreshCount() { return loadBacklog(); }

// Approve with notes: the notes go on the ticket as a comment, the ticket is approved, and the notes are sent to
// the session that did the work (its worker, else the project's orchestrator), resumed in the background.
ui.notesFor = null; ui.notesDraft = {};
// Handoff replies in progress, per ticket: picked options, typed answers and the free text survive re-renders.
ui.hoDraft = {};
function notesTarget(t) {
  const ws = workerSession(t);
  if (ws && !ws.missing) return { ...ws, kind: tr('Worker session') };
  const p = bl.data?.projects?.find(x => x.key === t.project);
  const o = p?.execution?.orchestrator || p?.orchSessions?.[0];
  return o ? { ...o, kind: tr('Orchestrator session') } : null;
}
// Approve = go. The approval (and notes) go on the ticket; the session that did the work is resumed in the background
// and told to merge its PR, then close the ticket. With no session to resume, or if sending fails, the ticket goes
// back to todo and a fresh worker picks it up: worker prompts include the ticket's comments, the approval among them.
async function approveGo(t, notes) {
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-chito': '1' }, body: JSON.stringify(body) })
    .then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || r.statusText); return j; });
  const prs = (t.prs || []).filter(p => ((ctx.getPr ? ctx.getPr(p.url) : null)?.state || '').toUpperCase() !== 'MERGED').map(p => p.url || p).filter(Boolean);
  const prText = prs.length ? prs.join(', ') : tr('its PR');
  const ask = `APPROVED by the human in chito: merge ${prText} now (rebase on main if needed, run the repo's checks, squash-merge), then close the ticket with \`bl done ${t.key} -m "merged <PR>"\`.`
    + (notes ? `\n\nTheir notes:\n${notes}\n\nAct on the notes: a small change can go into this PR before merging; anything bigger, file it with \`bl add ${t.project} "<title>" -b "<details>" --after ${t.key}\`.` : '')
    + ` Record what you did with \`bl comment ${t.key} "..."\`.`;
  const target = notesTarget(t);
  let how;
  try {
    await post('/api/backlog/action', { action: 'ticket-comment', key: t.key, value: ask });
    await post('/api/backlog/action', { action: 'ticket-approved', key: t.key, value: notes });
    if (target) {
      try { await post(`/api/sessions/${target.id}/send`, { text: `${t.key} (${t.title}): ${ask}`, background: true }); how = tr('approved; sent to the {kind} to merge', { kind: target.kind.toLowerCase() }); }
      catch (err) { how = null; ctx.toast(tr('Could not reach the session ({error}); a fresh worker will merge it', { error: err.message })); }
    }
    if (!how) { await post('/api/backlog/action', { action: 'ticket-reopen', key: t.key }); how = tr('approved; back to todo, a worker will merge it'); }
    ctx.toast(`${t.key}: ${how}`);
    ui.notesFor = null; delete ui.notesDraft[t.key];
  } catch (err) { ctx.toast(tr('Failed: {error}', { error: err.message })); }
  await loadBacklog({ fresh: true }); bl.ticket = null; renderBacklog();
}
function approveNotesForm(t) {
  const f = el('form', 'bl-approve-notes');
  const ta = el('textarea'); ta.id = 'bl-approve-notes'; ta.rows = 4; ta.value = ui.notesDraft[t.key] || '';
  ta.placeholder = tr('Notes for the agent as it merges: what to change first, what to keep, what to follow up');
  ta.addEventListener('input', () => { ui.notesDraft[t.key] = ta.value; });
  const target = notesTarget(t);
  const to = el('div', 'bl-approve-to');
  to.textContent = target ? tr('Goes to {kind}: {title}', { kind: target.kind, title: target.title || target.id.slice(0, 8) }) : tr('No session found: the notes stay on the ticket as a comment.');
  const go = el('button', 'btn primary', tr('Approve and send')); go.type = 'submit'; go.title = tr('The agent merges the PR, with your notes');
  const no = el('button', 'btn', tr('Cancel')); no.type = 'button';
  no.addEventListener('click', () => { ui.notesFor = null; renderBacklog(); });
  const row = el('div', 'bl-approve-row'); row.append(to, no, go);
  f.append(ta, row);
  ta.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); f.requestSubmit(); } if (e.key === 'Escape') { e.stopPropagation(); no.click(); } });
  f.addEventListener('submit', async e => {
    e.preventDefault();
    const notes = ta.value.trim();
    if (!notes) { ta.focus(); return; }
    go.disabled = true; go.textContent = tr('Sending…');
    await approveGo(t, notes);
  });
  return f;
}

function ticketActions(t) {
  const box = el('div', 'bl-d-actions');
  if (['failed', 'canceled', 'done'].includes(t.state)) box.append(actBtn(tr('Reopen'), 'ticket-reopen', t.key, null, { primary: t.state === 'failed', title: tr('Back to todo with attempts reset') }));
  if (t.assignee === 'human' && !FINAL.has(t.state)) {
    // Answers sent and the session still acting on them: closing now would hide it if the session gets stuck (CHITO-14).
    const pending = t.meta?.handoff?.phase === 'discussing';
    // A handoff with a session to answer: you answer (Send), the session acts and closes it. Mark done is only for
    // settling it yourself without the session, so it is not the main button there.
    const viaSession = !!t.meta?.handoff?.packet && !!answerSession(t);
    box.append(actBtn(tr('Mark done'), 'ticket-resolve', t.key, null, pending
      ? { confirm: true, confirmText: tr('The session is still acting on your answers. Mark done anyway?'), title: tr('Your answers are kept in the history; if the session ends without acting, the ticket comes back to you') }
      : viaSession ? { confirm: true, confirmText: tr('Close it without the session acting?'), title: tr('Not needed after you answer: the session closes the ticket itself. Use this only if you settled it yourself and nothing should follow.') }
      : { primary: true, title: tr('You did it yourself: close this ticket as done (bl resolve)') }));
  }
  if (t.state === 'in_review' && approvedRecently(t)) {
    const s = el('span', 'bl-approved', tr('Approved {ago}: the agent is merging', { ago: ctx.fmtRelAgo(t.meta.approved.at) }));
    s.title = t.meta.approved.notes ? tr('Your notes: {notes}', { notes: t.meta.approved.notes }) : tr('Approved without notes');
    box.append(s);
  } else if (t.state === 'in_review') {
    const ap = el('button', 'btn primary bl-act', tr('Approve')); ap.type = 'button';
    ap.title = tr('Go: the agent that did the work merges its PR and closes the ticket');
    ap.addEventListener('click', e => { e.preventDefault(); ap.disabled = true; approveGo(t, ''); });
    box.append(ap);
    const wn = el('button', `btn bl-act${ui.notesFor === t.key ? ' on' : ''}`, tr('Approve with notes')); wn.type = 'button';
    wn.title = tr('Approve, with notes for the agent as it merges and follows up');
    wn.addEventListener('click', e => { e.preventDefault(); ui.notesFor = ui.notesFor === t.key ? null : t.key; renderBacklog(); if (ui.notesFor) setTimeout(() => $('#bl-approve-notes')?.focus(), 0); });
    box.append(wn);
  }
  if (t.state === 'backlog' && !t.root) box.append(actBtn(tr('Move to todo'), 'ticket-move', t.key, 'todo', { primary: true }));
  if (t.state === 'todo' && !t.root) box.append(actBtn(tr('Move to backlog'), 'ticket-move', t.key, 'backlog'));
  if (!['done', 'canceled'].includes(t.state)) box.append(actBtn(tr('Cancel'), 'ticket-cancel', t.key, null, { confirm: true, title: tr('Cancel: dependents become unblocked') }));
  const sel = (label, action, options, cur) => {
    const wrap = el('label', 'bl-sel'); wrap.append(el('span', null, label));
    const s = el('select');
    for (const [v, txt] of options) { const o = el('option', null, txt); o.value = v; if (String(v) === String(cur)) o.selected = true; s.append(o); }
    s.addEventListener('change', () => act(action, t.key, s.value));
    wrap.append(s); return wrap;
  };
  box.append(sel(tr('Priority'), 'ticket-priority', PRIO.map((x, i) => [i, x]), t.priority));
  if (t.root) return box;   // who runs it is set on the root
  box.append(workerPicker(t.key, 'ticket-worker', t.meta?.harness || '', t.meta?.model || '', true));
  box.append(sel(tr('Assignee'), 'ticket-assignee', [['', tr('Agents')], ['human', tr('Human')]], t.assignee === 'human' ? 'human' : ''));
  return box;
}

// A list of steps the reader ticks off as they go; ticks stay in this browser.
function tickList(key, items, render) {
  const ticked = store.get(key, []);
  const ul = el('ul', 'bl-ho-tests');
  items.forEach((x, i) => {
    const li = el('li');
    const cb = el('input'); cb.type = 'checkbox'; cb.checked = ticked.includes(i); cb.id = `${key}-${i}`.replace(/[^\w-]/g, '-');
    cb.addEventListener('change', () => { const now = store.get(key, []).filter(v => v !== i); if (cb.checked) now.push(i); store.set(key, now); li.classList.toggle('ticked', cb.checked); });
    const lab = el('label'); lab.htmlFor = cb.id; lab.append(...render(x).filter(Boolean));
    li.append(cb, lab); if (cb.checked) li.classList.add('ticked');
    ul.append(li);
  });
  return ul;
}

// After answering one: the next ticket waiting on you in the same project, in the "Waiting on you" order when the
// page shows that panel, else by priority and age. Dismissed ones are skipped.
function nextWaiting(t) {
  const dis = dismissedMap();
  const ok = x => x.key !== t.key && x.project === t.project && needsYou(x) && dis[x.key] !== needSig(x);
  const fresh = k => bl.byKey.get(k);
  const inPanel = (bl.needsOrder || []).map(x => fresh(x.key)).filter(x => x && ok(x));
  if (inPanel.length) return inPanel[0];
  return (bl.data?.tickets || []).filter(ok).sort((a, b) => a.priority - b.priority || String(a.created).localeCompare(String(b.created)))[0] || null;
}
// Where your answer stands, above the packet: in hand, parked, or back with you and why (your answer kept, a Retry).
function answerNote(t) {
  const b = backOf(t), on = handling(t), a = t.meta?.handoff?.answer;
  if (!b && !on && !parked(t)) return null;
  const n = el('div', `bl-ho-answer${b ? ' back' : ''}`);
  n.append(el('b', null, b ? backText(t) : on ? answerText(t) : parkedText(t)));
  if (parked(t) && t.meta.handoff.park.why) n.append(el('p', null, t.meta.handoff.park.why));
  const text = String(b?.text || a?.text || '').replace(/^\[[^\]]* handoff feedback\]\s*/, '');
  if (text) n.append(el('div', 'bl-ho-kept-h', tr('Your answer')), el('div', 'bl-ho-kept', text));
  if (b?.kind === 'failed') n.append(retryBtn(t));
  return n;
}
// ---- the handoff packet: a short doc shaped to the ticket, plus what is asked ----
function handoffView(t) {
  const h = t.meta?.handoff;
  if (!h || (!h.packet && h.phase !== 'preparing')) return null;
  const box = el('section', `bl-handoff ph-${h.phase || 'awaiting'}`);
  const head = el('div', 'bl-ho-head');
  head.append(el('b', null, tr('Handoff')), el('span', `bl-ho-phase ph-${h.phase}`, PHASE[h.phase] || h.phase || ''));
  if (h.ready_at) { const w = el('span', 'bl-ho-when', tr('ready {ago}', { ago: ctx.fmtRelAgo(h.ready_at) })); w.title = ctx.fmtDateTime(h.ready_at); head.append(w); }
  box.append(head);
  const note = answerNote(t);
  if (note) box.append(note);
  if (!h.packet) { box.append(el('p', 'bl-d-empty', tr('The AI is compiling what was done, how to see it and what to test. You will be notified.'))); return box; }
  const pk = h.packet;
  // Context on the left, what is asked of you on the right (side by side only in the center pop-up).
  const main = el('div', 'bl-ho-main'), side = el('div', 'bl-ho-side');
  // Order: (TL;DR above the panel) → the doc and preview links → the content (pictures, summary, body, lists) → what is asked of you.
  // The packet's links, plus any arti doc named only in its text, so the handoff doc is always one click from the top.
  const linkList = (pk.links || []).map(x0 => typeof x0 === 'string' ? { url: (x0.match(/https?:\/\/[^\s)]+/) || [])[0], label: x0 } : x0).filter(x => x.url);
  const seen = new Set(linkList.map(x => x.url.replace(/[/.]+$/, '')));
  for (const u0 of `${pk.summary || ''}\n${pk.body || ''}\n${t.meta?.tldr?.text || ''}`.match(URL_RE) || []) {
    const u = u0.replace(/[.;:]+$/, '');
    let host; try { host = new URL(u).host; } catch { continue; }
    if (!/arti\./.test(host) || seen.has(u.replace(/[/.]+$/, ''))) continue;
    seen.add(u.replace(/[/.]+$/, ''));
    linkList.push({ url: u, label: tr('doc: {slug}', { slug: new URL(u).pathname.split('/')[2] || host }) });
  }
  if (linkList.length) {
    const l = el('div', 'bl-ho-links');
    for (const x of linkList) { const a = el('a', null, x.label || x.url); a.href = x.url; a.target = '_blank'; a.rel = 'noopener'; a.title = x.url; l.append(a); }
    main.append(l);
  }
  if (pk.see) {
    const see = el('div', 'bl-ho-see');
    if (pk.see.url) { const a = el('a', 'btn primary', tr('Open the preview')); a.href = pk.see.url; a.target = '_blank'; a.rel = 'noopener'; see.append(a, el('code', null, pk.see.url)); }
    if (pk.see.how) see.append(el('div', 'bl-ho-how', pk.see.how));
    main.append(see);
  }
  const strip = pics(pk.pics, 'bl-ho-pics');
  if (strip) main.append(strip);
  main.append(el('p', 'bl-ho-summary', pk.summary));
  if (pk.body) main.append(Object.assign(md(pk.body), { className: 'md bl-ho-body' }));
  if (pk.checklist?.length) main.append(el('h4', 'bl-d-h', pk.checklist_title || tr('Checklist')), tickList(`handoff.${t.key}.check`, pk.checklist.map(x => typeof x === 'string' ? { item: x } : x), x => [el('span', 'bl-ho-step', x.item), x.detail ? el('span', 'bl-ho-detail', x.detail) : null]));
  if (pk.done?.length) {
    main.append(el('h4', 'bl-d-h', tr("What's done and new")));
    const ol = el('ol', 'bl-ho-done');
    for (const d0 of pk.done) { const d = typeof d0 === 'string' ? { title: d0 } : d0; const li = el('li'); li.append(el('b', null, d.title)); if (d.ref) li.append(' ', el('span', 'num', d.ref)); if (d.what) li.append(el('div', null, d.what)); ol.append(li); }
    main.append(ol);
  }
  if (pk.tests?.length) {
    const key = `handoff.${t.key}`;
    const ticked = store.get(key, []);
    main.append(el('h4', 'bl-d-h', tr('What to test')));
    const ul = el('ul', 'bl-ho-tests');
    pk.tests.forEach((x0, i) => {
      const x = typeof x0 === 'string' ? { step: x0 } : x0;
      const li = el('li');
      const cb = el('input'); cb.type = 'checkbox'; cb.checked = ticked.includes(i); cb.id = `ho-${t.key}-${i}`;
      cb.addEventListener('change', () => { const now = store.get(key, []).filter(v => v !== i); if (cb.checked) now.push(i); store.set(key, now); li.classList.toggle('ticked', cb.checked); });
      const lab = el('label'); lab.htmlFor = cb.id; lab.append(el('span', 'bl-ho-step', x.step));
      if (x.good) lab.append(el('span', 'bl-ho-good', tr('Good: {text}', { text: x.good })));
      if (x.bad) lab.append(el('span', 'bl-ho-bad', tr('Bad: {text}', { text: x.bad })));
      li.append(cb, lab); if (cb.checked) li.classList.add('ticked');
      ul.append(li);
    });
    main.append(ul);
  }
  if (pk.gaps?.length) {
    main.append(el('h4', 'bl-d-h', tr('Known gaps')));
    const ul = el('ul', 'bl-ho-gaps'); for (const g of pk.gaps) ul.append(el('li', null, g)); main.append(ul);
  }
  if (pk.questions?.length) {
    side.append(el('h4', 'bl-d-h', tr('Asked of you')));
    const ol = el('ol', 'bl-ho-questions'); for (const q of pk.questions) ol.append(el('li', null, q)); side.append(ol);
  }
  const asks = (pk.asks || []).map(a => typeof a === 'string' ? { q: a } : a);
  const sess = answerSession(bl.byKey.get(t.key) || t);
  if (asks.length && !(sess && t.state !== 'done')) {
    side.append(el('h4', 'bl-d-h', tr('Asked of you')));
    const ol = el('ol', 'bl-ho-questions'); for (const a of asks) ol.append(el('li', null, a.q)); side.append(ol);
  }
  if (sess && t.state !== 'done') {
    const form = el('form', 'bl-ho-reply');
    const draft = ui.hoDraft[t.key] ||= { answers: [], text: '' };
    const answers = asks.map((_, i) => (draft.answers[i] ||= { v: '' }));
    if (asks.length) {
      form.append(el('h4', 'bl-d-h', tr('Asked of you')));
      asks.forEach((a, i) => {
        const f = el('fieldset', 'bl-ask');
        f.append(el('legend', null, `${i + 1}. ${a.q}`));
        if (a.note) f.append(el('div', 'bl-ask-note', a.note));
        if (a.options?.length) {
          const g = el('div', 'bl-ask-opts'); g.setAttribute('role', 'radiogroup'); g.setAttribute('aria-label', a.q);
          a.options.forEach(o => {
            const b = el('button', 'bl-ask-opt', o); b.type = 'button'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(answers[i].v === o));
            b.addEventListener('click', () => { const on = answers[i].v !== o; answers[i].v = on ? o : ''; for (const x of g.children) x.setAttribute('aria-checked', String(on && x === b)); });
            g.append(b);
          });
          f.append(g);
        } else {
          const inp = el('input', 'bl-ask-text'); inp.type = 'text'; inp.placeholder = tr('Your answer'); inp.value = answers[i].raw ?? answers[i].v;
          inp.addEventListener('input', () => { answers[i].raw = inp.value; answers[i].v = inp.value.trim(); });
          inp.addEventListener('keydown', e => e.stopPropagation());
          f.append(inp);
        }
        form.append(f);
      });
    }
    const ta = el('textarea'); ta.rows = 4; ta.value = draft.text;
    ta.addEventListener('input', () => { draft.text = ta.value; });
    ta.placeholder = asks.length ? tr('Anything else, in your own words (optional when the choices above say it all).') : tr('Your feedback, answers or "go". It goes to the handoff session, which files fixes and closes the ticket.');
    const row = el('div', 'bl-ho-reply-row');
    const send = el('button', 'btn primary', tr('Send to the session')); send.type = 'submit';
    const term = el('button', 'btn', tr('Answer in terminal')); term.type = 'button';
    term.addEventListener('click', () => openInTerminal(sess.id));
    row.append(sessionLink(sess, sess.title || tr('Session')), term, send);
    form.append(ta, row);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const picked = asks.map((a, i) => answers[i].v ? `${i + 1}. ${a.q} -> ${answers[i].v}` : null).filter(Boolean);
      const free = ta.value.trim();
      const text = [...picked, free].filter(Boolean).join('\n'); if (!text) return;
      send.disabled = true;
      try {
        const r = await fetch(`/api/sessions/${sess.id}/send`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-chito': '1' }, body: JSON.stringify({ text: `[${t.key} handoff feedback] ${text}`, background: true, ticket: t.key }) });   // headless: no terminal window; chito keeps the answers in the ticket's history
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || r.statusText);
        ta.value = ''; for (const a of answers) { a.v = ''; a.raw = ''; } delete ui.hoDraft[t.key];
        await loadBacklog({ fresh: true });   // the server marked it answered: it has left "Waiting on you"
        const where = sentText(j);
        // Answered: move on to the next thing waiting on you in this project, or close the panel.
        const next = nextWaiting(t);
        if (next) go(openPath(next)); else closeDrawer();
        ctx.toast(`${where}. ${next ? tr('Next: {key}', { key: next.key }) : tr('Nothing else waiting on you in {project}.', { project: t.project })}`);
      } catch (err) { ctx.toast(tr('Not sent: {error}', { error: err.message })); }
      send.disabled = false;
    });
    if (handling(t) || parked(t)) {   // already answered: the old questions stay folded, for a change of mind
      const d = el('details', 'bl-ho-again'); d.append(el('summary', null, tr('Add to your answer or change it')), form);
      side.append(d);
    } else side.append(form);
  }
  box.append(main);
  if (side.childNodes.length) { box.append(side); box.classList.add('bl-ho-split'); }
  return box;
}
