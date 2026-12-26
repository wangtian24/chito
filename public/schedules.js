// Schedules: recurring jobs (bl schedule). Each schedule is a cron line plus a spec; every firing adds a run ticket
// to the schedule's own queue project, which the backlog daemon runs like any other ticket. This page lists the
// overview (/schedules) lists every schedule; a schedule's page (/schedules/KEY) has a narrow list of the others on
// the left and the schedule on the right: when it runs and its runs. Clicking a run opens its output (the Markdown
// report, a link, pictures) that the worker recorded with `bl output` in a side panel.
// URLs: /schedules, /schedules/KEY, ?run=RUN-KEY opens a run's report panel, ?ticket=KEY opens a run's ticket panel.
import { marked } from '/vendor/marked.js';
import DOMPurify from '/vendor/purify.js';
import { t, tp, LOCALE } from '/i18n.js';
import { statePill, stateIcon, syncTicketPanel, loadBacklog, backlogData, backlogError } from '/backlog.js';

const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const md = text => { const d = el('div', 'md'); d.innerHTML = DOMPurify.sanitize(marked.parse(text || '')); return d; };
const ICONS = {
  play: '<path d="M8 5.5v13l10.5-6.5z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  ext: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
};
const icon = k => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${ICONS[k]}</svg>`;
function btn(label, ic, cls = 'btn') { const b = el('button', cls); if (ic) b.innerHTML = icon(ic); b.append(el('span', null, label)); return b; }

let ctx = {};
let data = null, error = null, timer = null, editing = null, busy = false, outputs = new Map(), confirmRm = null, specOpen = false;

export function initSchedules(c) {
  ctx = c; load(); setInterval(() => { if (!document.hidden && !timer) load(); }, 5 * 60000);
  // A click on the page behind the report panel closes it; a run row or dot swaps the report, and links and buttons do their own thing.
  $('#schedules')?.addEventListener('click', e => {
    if ($('#sc-report')?.hidden || !param('run')) return;
    if (e.target.closest('a, button, input, select, textarea, summary, .sc-runs tr')) return;
    closeReport();
  });
}
export function startSchedulesPolling() { stopSchedulesPolling(); timer = setInterval(() => { if (!document.hidden && !editing) load(); }, 20000); }
export function stopSchedulesPolling() { clearInterval(timer); timer = null; }
export const isSchedulesPath = p => /^\/schedules(\/[^/]+)?\/?$/.test(p);

async function load() {
  // The board's loader: one shared request (and a 304 when nothing changed), not a second copy of the backlog.
  await loadBacklog();
  const d = backlogData();
  if (backlogError()) { error = backlogError(); } else if (d?.error) { error = d.error; data = null; } else { error = null; data = d; }
  const n = $('#sc-count');
  if (n) n.textContent = data?.schedules?.length ? String(data.schedules.filter(s => s.enabled).length) : '';
  if (!$('#schedules').hidden && !editing) renderSchedules();
}

// ---------- routing ----------
const routeKey = () => { const m = location.pathname.match(/^\/schedules\/([^/]+)/); return m ? decodeURIComponent(m[1]).toUpperCase() : null; };
const param = k => new URLSearchParams(location.search).get(k);
function go(path) { ctx.navigate(path); }
function withParam(k, v) {
  const u = new URL(location.href);
  if (v == null) u.searchParams.delete(k); else u.searchParams.set(k, v);
  return u.pathname + u.search;
}
function link(cls, text, path) {
  const a = el('a', cls, text); a.href = path;
  a.addEventListener('click', e => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); go(path); });
  return a;
}

// ---------- time ----------
function clock(h, m) { return new Date(2000, 0, 1, h, m).toLocaleTimeString(LOCALE || 'en-US', { hour: 'numeric', minute: '2-digit' }); }
const dayName = d => new Date(2000, 0, 2 + d).toLocaleDateString(LOCALE || 'en-US', { weekday: 'short' });   // 2000-01-02 was a Sunday
function list(xs) { return xs.length <= 1 ? xs.join('') : t('{a} and {b}', { a: xs.slice(0, -1).join(', '), b: xs[xs.length - 1] }); }
function field(s, lo, hi) {
  const out = new Set();
  for (let part of s.split(',')) {
    let step = 1;
    if (part.includes('/')) { const [a, b] = part.split('/'); part = a; step = Number(b); }
    let a = lo, b = hi;
    if (part !== '*') { if (part.includes('-')) [a, b] = part.split('-').map(Number); else { a = Number(part); b = step > 1 ? hi : a; } }
    if (![a, b, step].every(Number.isInteger) || step < 1 || a < lo || b > hi || a > b) return null;
    for (let x = a; x <= b; x += step) out.add(x);
  }
  return [...out].sort((x, y) => x - y);
}
const ALIASES = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *' };
// The cron line in words: "Every day at 8:00 AM and 8:00 PM", "Weekdays at 9:00 AM", "Every 15 minutes"; else the line itself.
export function cronText(cron) {
  const f = (ALIASES[(cron || '').trim()] || (cron || '').trim()).split(/\s+/);
  if (f.length !== 5) return cron || '';
  const [mi, h, dom, mon, dow] = f;
  if (mon !== '*') {
    const [mm, hh, dd, mo] = [mi, h, dom, mon].map(Number);
    if (dow !== '*' || ![mm, hh, dd, mo].every(Number.isInteger)) return cron;
    const date = new Date(2000, mo - 1, dd).toLocaleDateString(LOCALE || 'en-US', { month: 'short', day: 'numeric' });
    return t('{date} at {times}', { date, times: clock(hh, mm) });
  }
  const mins = field(mi, 0, 59), hours = field(h, 0, 23), days = field(dow, 0, 7);
  if (!mins || !hours || !days) return cron;
  if (dom === '*' && dow === '*' && h === '*' && /^\*\/\d+$/.test(mi)) return t('Every {n} minutes', { n: mi.slice(2) });
  if (dom === '*' && dow === '*' && h === '*' && mins.length === 1) return mins[0] ? t('Every hour at :{mm}', { mm: String(mins[0]).padStart(2, '0') }) : t('Every hour');
  if (h === '*' || hours.length * mins.length > 6) return cron;
  const at = list(hours.flatMap(hh => mins.map(mm => clock(hh, mm))));
  if (dom === '*' && dow === '*') return t('Every day at {times}', { times: at });
  if (dom === '*') {
    const ds = [...new Set(days.map(d => d % 7))].sort();
    if (ds.join() === '1,2,3,4,5') return t('Weekdays at {times}', { times: at });
    return t('{days} at {times}', { days: list(ds.map(dayName)), times: at });
  }
  const dd = field(dom, 1, 31);
  if (dow === '*' && dd && dd.length <= 3) return t('Monthly on day {days} at {times}', { days: list(dd.map(String)), times: at });
  return cron;
}
function when(iso, tz) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString(LOCALE || 'en-US', { timeZone: tz || undefined, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function inTime(iso) {
  const s = (new Date(iso) - Date.now()) / 1000;
  if (s < 60) return t('in under a minute');
  const m = Math.round(s / 60);
  if (m < 60) return t('in {n}m', { n: m });
  const h = Math.floor(m / 60);
  return h < 48 ? (m % 60 ? t('in {h}h {m}m', { h, m: m % 60 }) : t('in {h}h', { h })) : t('in {n} days', { n: Math.round(h / 24) });
}
function took(r) {
  if (!r.started || !r.finished) return '';
  const s = Math.max(0, (new Date(r.finished) - new Date(r.started)) / 1000);
  return s < 90 ? t('{n}s', { n: Math.round(s) }) : s < 5400 ? t('{n}m', { n: Math.round(s / 60) }) : t('{n}h', { n: (s / 3600).toFixed(1) });
}
const cost = u => u ? `$${u.cost < 10 ? u.cost.toFixed(2) : Math.round(u.cost)}` : '';
const runAt = r => r.meta?.run_at || r.created;

// ---------- data helpers ----------
const runsOf = key => (data?.tickets || []).filter(r => r.project === key && r.meta?.schedule).sort((a, b) => b.id - a.id);
async function action(act, key, value) {
  if (busy) return; busy = true;
  try {
    const r = await fetch('/api/backlog/action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-chito': '1' }, body: JSON.stringify({ action: act, key, value }) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || r.statusText);
    return d;
  } catch (e) { ctx.toast(e.message); return null; } finally { busy = false; await load(); }
}
// A run's full report (the board's summary carries only its first lines); fetched again when the run changes.
function fullOutput(r) {
  const k = `${r.key}@${r.updated}`;
  if (!outputs.has(k)) outputs.set(k, fetch(`/api/backlog/ticket/${encodeURIComponent(r.key)}`).then(x => x.json()).then(d => d.meta?.output || null).catch(() => null));
  return outputs.get(k);
}

// ---------- render ----------
// The Schedules tab in the sidebar always lands on the overview: it drops a half-filled form.
export function resetSchedules() { editing = null; confirmRm = null; }
export function renderSchedules() {
  const root = $('#schedules-inner');
  if (!root) return;
  document.title = `${t('Schedules')} · chito`;
  root.textContent = '';
  if (error) { root.append(header(), el('div', 'board-status', t('Could not read the backlog: {err}', { err: error }))); syncReport(null); return; }
  if (!data) { root.append(el('div', 'board-status', t('Loading…'))); return; }
  root.append(header());
  if (editing) { root.append(form(editing)); syncReport(null); return; }
  const ss = data.schedules || [];
  if (!ss.length) {
    const e = el('div', 'sc-empty');
    e.append(el('p', null, t('No schedules yet. A schedule runs an agent on a timetable, like a daily report; each run is a ticket with its own output.')));
    const b = btn(t('New schedule'), 'plus', 'btn primary'); b.addEventListener('click', () => openForm(null)); e.append(b);
    root.append(e); syncReport(null); return;
  }
  let k = routeKey();
  // An older link (/schedules?run=RUN-KEY) opens that run on its schedule's page.
  const runKey = (param('run') || '').toUpperCase();
  const owner = !k && runKey && (data.tickets || []).find(r => r.key === runKey && r.meta?.schedule);
  if (owner && ss.some(x => x.key === owner.project)) {
    k = owner.project;
    history.replaceState({}, '', `/schedules/${encodeURIComponent(k)}${location.search}`);
  }
  if (!k) { root.append(overview(ss)); syncReport(null); syncTicketPanel(); return; }
  const s = ss.find(x => x.key === k) || null;
  const wrap = el('div', 'sc-wrap');
  wrap.append(sideList(ss, s), s ? detail(s) : el('div', 'board-status', t('No schedule {key}', { key: k })));
  root.append(wrap);
  syncReport(s);
  syncTicketPanel();
}

function header() {
  const h = el('div', 'board-head');
  const left = el('div');
  left.append(el('h1', null, t('Schedules')));
  const ss = data?.schedules || [];
  const on = ss.filter(s => s.enabled && s.next_at).sort((a, b) => (a.next_at > b.next_at ? 1 : -1));
  left.append(el('p', null, on.length ? t('{n} on · next: {name} {when}', { n: on.length, name: on[0].name, when: inTime(on[0].next_at) })
    : t('Recurring agent jobs; every run is a ticket with its own output')));
  const right = el('div', 'bl-head-right');
  if (data && !editing) { const b = btn(t('New schedule'), 'plus', 'btn primary'); b.addEventListener('click', () => openForm(null)); right.append(b); }
  if (data?.daemon && (!data.daemon.alive || !data.daemon.enabled)) right.prepend(el('span', 'sc-warn', data.daemon.alive ? t('Daemon paused: runs wait') : t('Daemon not running: nothing fires')));
  h.append(left, right);
  return h;
}

// /schedules: every schedule in one list; a row opens its page. Three columns: what and when, next run, last run.
function shortWhen(iso, tz) {
  if (!iso) return '—';
  const d = new Date(iso), soon = Math.abs(d - Date.now()) < 6 * 86400e3;
  return d.toLocaleString(LOCALE || 'en-US', { timeZone: tz || undefined, weekday: 'short', ...(soon ? {} : { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' });
}
function overview(ss) {
  const tb = el('table', 'sc-runs sc-overview');
  const hr = el('tr');
  for (const h of [t('Schedule'), t('Next run'), t('Last run')]) hr.append(el('th', null, h));
  tb.append(hr);
  for (const s of ss) {
    const runs = runsOf(s.key), last = runs[0];
    const path = `/schedules/${encodeURIComponent(s.key)}`;
    const tr = el('tr', s.enabled ? null : 'off');
    const c1 = el('td', 'sc-ov-name');
    c1.append(link('sc-run-link', s.name, path));
    const sub = el('div', 'sc-ov-sub');
    sub.append(el('span', null, cronText(s.cron)), el('span', 'sc-key', s.key));
    c1.append(sub);
    const c2 = el('td', 'sc-ov-next');
    if (s.meta?.error) c2.append(el('span', 'sc-ov-err', t('Off: {err}', { err: s.meta.error })));
    else if (!s.enabled) c2.append(el('span', 'sc-muted', t('Paused')));
    else c2.append(el('div', 'sc-ov-big', inTime(s.next_at)), el('div', 'sc-ov-sub', shortWhen(s.next_at, s.tz)));
    const c3 = el('td', 'sc-ov-last');
    if (last) {
      const top = el('div', 'sc-ov-last-top');
      top.append(stateIcon(last.state), el('span', null, shortWhen(runAt(last), s.tz)), el('span', 'sc-ov-count', tp(runs.length, '{n} run', '{n} runs')));
      c3.append(top);
      const res = (last.meta?.tldr?.text || last.result || '').replace(/^[\s\-*•]+/, '').replace(/\s+/g, ' ');
      if (res) c3.append(el('div', 'sc-res sc-ov-res', res.slice(0, 200)));
    } else c3.append(el('span', 'sc-muted', t('No runs yet')));
    tr.append(c1, c2, c3);
    tr.addEventListener('click', e => { if (!e.target.closest('a')) go(path); });
    tb.append(tr);
  }
  return tb;
}

// On a schedule's page: a narrow list to hop to the others, and a way back to the overview.
function sideList(ss, cur) {
  const nav = el('nav', 'sc-list');
  nav.append(link('sc-all', t('All schedules'), '/schedules'));
  for (const s of ss) {
    const runs = runsOf(s.key), last = runs[0];
    const a = link('sc-item' + (cur && s.key === cur.key ? ' on' : '') + (s.enabled ? '' : ' off'), null, `/schedules/${encodeURIComponent(s.key)}`);
    const top = el('div', 'sc-item-top');
    top.append(el('span', 'sc-item-name', s.name));
    if (last) top.append(stateIcon(last.state));
    a.append(top, el('div', 'sc-item-when', s.meta?.error ? t('Off: {err}', { err: s.meta.error }) : s.enabled ? t('Next {when}', { when: inTime(s.next_at) }) : t('Paused')));
    a.title = cronText(s.cron);
    nav.append(a);
  }
  return nav;
}

function detail(s) {
  const box = el('section', 'sc-detail');
  const runs = runsOf(s.key);
  const top = el('div', 'sc-top');
  const ttl = el('div', 'sc-title');
  ttl.append(el('h2', null, s.name), el('span', 'sc-key num', s.key));
  const acts = el('div', 'sc-actions');
  const open = runs.find(r => ['todo', 'in_progress', 'in_review'].includes(r.state));
  const run = btn(open ? t('Running…') : t('Run now'), 'play', 'btn primary');
  run.disabled = !!open && s.overlap === 'skip';
  if (run.disabled) run.title = t('{key} is still going; a schedule that skips overlaps waits for it', { key: open.key });
  run.addEventListener('click', async () => { const d = await action('schedule-run', s.key); if (d) { ctx.toast(t('Started {key}', { key: d.out })); go(withParam('run', d.out)); } });
  const pz = btn(s.enabled ? t('Pause') : t('Resume'), s.enabled ? 'pause' : 'play');
  pz.addEventListener('click', () => action(s.enabled ? 'schedule-pause' : 'schedule-resume', s.key));
  const ed = btn(t('Edit'), 'edit');
  ed.addEventListener('click', () => openForm(s));
  acts.append(ed, pz, run);
  top.append(ttl, acts);
  box.append(top);
  if (s.meta?.error) box.append(el('div', 'board-status', t('Switched off: {err}. Fix it with Edit, then Resume.', { err: s.meta.error })));

  const facts = el('dl', 'sc-facts');
  const fact = (k, v, title) => { const d = el('div'); d.append(el('dt', null, k)); const dd = el('dd'); dd.append(v); if (title) dd.title = title; d.append(dd); facts.append(d); };
  fact(t('When'), cronText(s.cron), `${s.cron} · ${s.tz}`);
  fact(t('Next run'), s.enabled ? `${when(s.next_at, s.tz)} (${inTime(s.next_at)})` : t('Paused'));
  fact(t('Runs'), tp(runs.length, '{n} run', '{n} runs') + (runs.some(r => r.usage) ? ` · ${cost({ cost: runs.reduce((n, r) => n + (r.usage?.cost || 0), 0) })}` : ''));
  fact(t('Overlap'), s.overlap === 'skip' ? t('Skip a run while the last one is going') : t('Queue runs'));
  fact(t('Lane'), laneOf(s) === 'normal' ? t('Waits for a daemon slot') : t('Starts on time (schedule lane)'));
  box.append(facts);

  const spec = el('details', 'sc-spec');
  spec.open = specOpen;
  spec.addEventListener('toggle', () => { specOpen = spec.open; });
  spec.append(el('summary', null, t('What each run does')), s.body ? md(s.body) : el('p', 'sc-muted', t('No spec yet: Edit to write one.')));
  box.append(spec);

  if (!runs.length) { box.append(el('p', 'sc-muted', t('No runs yet. The first one starts {when}, or press Run now.', { when: inTime(s.next_at) }))); return box; }
  const pick = pickedRun(s);
  box.append(strip(runs, pick), runTable(runs, pick, s));
  return box;
}
// The run whose report the side panel shows (?run=KEY), if it belongs to this schedule.
const pickedRun = s => { const k = (param('run') || '').toUpperCase(); return k ? runsOf(s.key).find(r => r.key === k) || null : null; };

// The last 40 runs as dots, oldest on the left: a quick read of how reliable the schedule is.
function strip(runs, pick) {
  const w = el('div', 'sc-strip');
  for (const r of runs.slice(0, 40).reverse()) {
    const d = link(`sc-dot sc-${r.state}` + (r === pick ? ' on' : ''), null, withParam('run', r.key));
    d.title = `${r.key} · ${when(runAt(r))} · ${r.state}`;
    w.append(d);
  }
  return w;
}

// ---------- the report panel ----------
function closeReport() { const u = new URL(location.href); u.searchParams.delete('run'); go(u.pathname + u.search); }
// Esc closes the report panel (app.js asks before anything else).
export function closeScheduleReport() {
  if (!param('run') || $('#schedules')?.hidden || param('ticket')) return false;
  closeReport(); return true;
}
export function hideScheduleReport() { const a = $('#sc-report'); if (a) { a.hidden = true; delete a.dataset.sig; } }
function syncReport(s) {
  const aside = $('#sc-report');
  if (!aside) return;
  const r = s && pickedRun(s);
  if (!r || param('ticket')) { hideScheduleReport(); return; }
  const sig = `${r.key}@${r.updated}@${r.state}`;
  if (!aside.hidden && aside.dataset.sig === sig) return;   // unchanged: keep the reader's place
  aside.dataset.sig = sig;
  aside.textContent = '';
  aside.append(output(r, s));
  aside.hidden = false;
  aside.scrollTop = 0;
}

function output(r, s) {
  const box = el('article', 'sc-out');
  const head = el('div', 'sc-out-head');
  const hl = el('div');
  hl.append(el('h3', null, when(runAt(r), s.tz)));
  const facts = el('div', 'sc-out-facts');
  facts.append(statePill(r.state), el('span', 'num', r.key));
  for (const x of [r.meta?.trigger === 'manual' ? t('by hand') : null, r.meta?.sched_agent ? t('schedule lane') : null, took(r) && t('took {d}', { d: took(r) }), cost(r.usage)]) if (x) facts.append(el('span', null, x));
  hl.append(facts);
  const x = el('button', 'btn bl-close sc-close', '×'); x.type = 'button';
  x.title = t('Close'); x.setAttribute('aria-label', t('Close'));
  x.addEventListener('click', closeReport);
  head.append(hl, x);
  box.append(head);
  const acts = el('div', 'sc-actions sc-out-acts');
  const o = r.meta?.output || {};
  if (o.url) { const a = el('a', 'btn primary'); a.href = o.url; a.target = '_blank'; a.rel = 'noopener'; a.innerHTML = icon('ext'); a.append(el('span', null, /arti\./.test(o.url) ? t('Open on arti') : t('Open report'))); acts.append(a); }
  const sess = (r.sessions || []).find(x => x.role === 'worker');
  if (sess) acts.append(link('btn', t('Session'), `/s/${sess.id}`));
  const tu = new URL(location.href); tu.searchParams.delete('run'); tu.searchParams.set('ticket', r.key);
  acts.append(link('btn', t('Ticket'), tu.pathname + tu.search));
  box.append(acts);
  const body = el('div', 'sc-out-body');
  if (o.hasMd) {
    body.append(o.mdHead ? md(o.mdHead + (o.mdHead.length >= 600 ? '…' : '')) : el('p', 'sc-muted', t('Loading…')));
    fullOutput(r).then(full => { if (full?.md) { body.firstChild?.replaceWith(fixPics(md(full.md), o.files, box)); } });
  } else if (r.result) body.append(md(r.result));
  else body.append(el('p', 'sc-muted', r.state === 'in_progress' ? t('Running now; the output shows here when it finishes.')
    : r.state === 'todo' ? (laneOf(s) === 'normal' ? t('Waiting for a worker slot.') : t('Starting in the schedule lane; it waits only for Claude quota.')) : t('No output recorded.')));
  box.append(body);
  if (o.files?.length) {
    const g = el('div', 'sc-pics');
    for (const f of o.files) {
      const fig = el('figure'); fig.dataset.file = f.file;
      const src = `/api/backlog/showcase?f=${encodeURIComponent(f.file)}`;
      const a = el('a'); a.href = src; a.target = '_blank'; a.rel = 'noopener';
      if (/\.(png|jpe?g|gif|webp|svg)$/i.test(f.file)) { const img = el('img'); img.src = src; img.loading = 'lazy'; img.alt = f.caption || ''; a.append(img); } else a.textContent = f.file.split('/').pop();
      fig.append(a);
      if (f.caption) fig.append(el('figcaption', null, f.caption));
      g.append(fig);
    }
    box.append(g);
  }
  if (o.note) box.append(el('p', 'sc-muted', o.note));
  return box;
}

// A report may show its own pictures by file name (![chart](requests.svg)): point those at the attached copies
// (stored as <stamp>-<n>-<name>), and drop any other relative image, which can't load here.
function fixPics(box, files = [], out = null) {
  for (const img of box.querySelectorAll('img')) {
    const src = img.getAttribute('src') || '';
    if (/^(https?:|data:)/i.test(src)) continue;
    const name = src.split('/').pop();
    const f = (files || []).find(x => x.file.split('/').pop().replace(/^\d+-\d+-/, '') === name);
    if (f) {
      img.src = `/api/backlog/showcase?f=${encodeURIComponent(f.file)}`; img.classList.add('sc-inline-pic');
      out?.querySelector(`.sc-pics figure[data-file="${CSS.escape(f.file)}"]`)?.remove();   // shown in the report already
    } else img.remove();
  }
  if (out && !out.querySelector('.sc-pics figure')) out.querySelector('.sc-pics')?.remove();
  return box;
}

function runTable(runs, pick, s) {
  const tb = el('table', 'sc-runs');
  const hr = el('tr');
  for (const h of [t('Run'), t('State'), t('Took'), t('Cost'), t('Result')]) hr.append(el('th', null, h));
  tb.append(hr);
  for (const r of runs.slice(0, 60)) {
    const tr = el('tr', r === pick ? 'on' : null);
    const c1 = el('td'); c1.append(link('sc-run-link', when(runAt(r), s.tz), withParam('run', r.key))); tr.append(c1);
    const c2 = el('td'); c2.append(stateIcon(r.state)); tr.append(c2);
    tr.append(el('td', 'num', took(r)), el('td', 'num', cost(r.usage)));
    const res = r.meta?.tldr?.text || r.result || '';
    tr.append(el('td', 'sc-res', res.replace(/\s+/g, ' ').slice(0, 160)));
    tr.addEventListener('click', e => { if (!e.target.closest('a')) go(withParam('run', r.key)); });
    tb.append(tr);
  }
  return tb;
}

// ---------- create / edit ----------
const PRESETS = [
  ['0 8 * * *', t('Daily')], ['0 8,20 * * *', t('Twice a day')], ['0 9 * * 1-5', t('Weekdays')], ['0 9 * * 1', t('Weekly')], ['0 * * * *', t('Hourly')],
];
const MODELS = [['', t('Default (Opus)')], ['claude-opus-5-6', 'Opus 5.6'], ['claude-sonnet-5-6', 'Sonnet 5.6'], ['claude-opus-5-5', 'Opus 5.5'], ['claude-sonnet-5-5', 'Sonnet 5.5'], ['claude-haiku-5-5', 'Haiku 5.5']];
const OVERLAPS = [['skip', t('Skip while the last run is going')], ['queue', t('Queue runs')]];
// CHITO-41: schedule runs start at once in their own lane (outside the daemon's slots and daily cap); normal waits for a slot
const LANES = [['schedule', t('Start on time')], ['normal', t('Wait for a daemon slot')]];
const laneOf = s => (s.meta?.lane === 'normal' ? 'normal' : 'schedule');
const tzLocal = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };
function openForm(s) {
  editing = s ? { create: false, key: s.key, name: s.name, cron: s.cron, tz: s.tz, body: s.body || '', overlap: s.overlap, lane: laneOf(s), model: s.model || '', repo: s.repo || '' }
    : { create: true, key: '', name: '', cron: '0 8 * * *', tz: tzLocal(), body: '', overlap: 'skip', lane: 'schedule', model: '', repo: '' };
  confirmRm = null;
  renderSchedules();
}
function form(f) {
  const box = el('form', 'sc-form');
  box.append(el('h2', null, f.create ? t('New schedule') : t('Edit {name}', { name: f.name })));
  const row = (label, input, note) => { const l = el('label', 'sc-row'); l.append(el('span', 'sc-label', label), input); if (note) l.append(el('span', 'sc-note', note)); box.append(l); return input; };
  const inp = (k, ph) => { const i = el('input'); i.value = f[k]; if (ph) i.placeholder = ph; i.addEventListener('input', () => { f[k] = i.value; }); return i; };
  row(t('Name'), inp('name', t('Mapcouch daily report')));
  if (f.create) {
    const k = inp('key', 'MC-PULSE');
    k.addEventListener('input', () => { k.value = k.value.toUpperCase(); f.key = k.value; });
    row(t('Key'), k, t('Runs are named after it: KEY-1, KEY-2…'));
  }
  const presets = el('div', 'sc-presets');
  const cronIn = inp('cron');
  const said = el('span', 'sc-note');
  const say = () => { said.textContent = cronText(f.cron) !== f.cron ? cronText(f.cron) : t('minute hour day month weekday'); presets.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.cron === f.cron.trim())); };
  for (const [c, label] of PRESETS) {
    const b = el('button', 'btn', label); b.type = 'button'; b.dataset.cron = c;
    b.addEventListener('click', () => { f.cron = c; cronIn.value = c; say(); });
    presets.append(b);
  }
  cronIn.addEventListener('input', say);
  const whenBox = el('div', 'sc-when'); whenBox.append(presets, cronIn, said);
  row(t('When'), whenBox); say();
  row(t('Time zone'), inp('tz', 'America/Los_Angeles'));
  const ta = el('textarea'); ta.value = f.body; ta.rows = 12; ta.placeholder = t('What the agent does every run, what to read, what the report should say. Markdown.');
  ta.addEventListener('input', () => { f.body = ta.value; });
  row(t('Spec'), ta);
  const ms = el('select');
  for (const [v, l] of MODELS) { const o = el('option', null, l); o.value = v; o.selected = v === f.model; ms.append(o); }
  ms.addEventListener('change', () => { f.model = ms.value; });
  row(t('Model'), ms);
  const ov = el('div', 'sc-presets');
  for (const [v, l] of OVERLAPS) {
    const b = el('button', 'btn' + (f.overlap === v ? ' on' : ''), l); b.type = 'button';
    b.addEventListener('click', () => { f.overlap = v; ov.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); });
    ov.append(b);
  }
  row(t('Overlap'), ov);
  const ln = el('div', 'sc-presets');
  for (const [v, l] of LANES) {
    const b = el('button', 'btn' + (f.lane === v ? ' on' : ''), l); b.type = 'button';
    b.addEventListener('click', () => { f.lane = v; ln.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); });
    ln.append(b);
  }
  row(t('Lane'), ln, t('On time: runs start at once, outside the daemon\'s slots and daily cap; they wait only when no Claude account has quota'));
  row(t('Repo'), inp('repo', '~/workspace/…'), t('Optional: runs then work in a fresh worktree of it'));
  const bar = el('div', 'sc-form-bar');
  const save = el('button', 'btn primary', f.create ? t('Create schedule') : t('Save')); save.type = 'submit';
  const cancel = el('button', 'btn', t('Cancel')); cancel.type = 'button';
  cancel.addEventListener('click', () => { editing = null; renderSchedules(); });
  bar.append(save, cancel);
  if (!f.create) {
    const rm = el('button', 'btn sc-danger', confirmRm === f.key ? t('Click again to delete') : t('Delete schedule')); rm.type = 'button';
    rm.title = t('Stops it and archives its runs');
    rm.addEventListener('click', async () => {
      if (confirmRm !== f.key) { confirmRm = f.key; rm.textContent = t('Click again to delete'); return; }
      editing = null; await action('schedule-rm', f.key); go('/schedules');
    });
    bar.append(rm);
  }
  box.append(bar);
  box.addEventListener('submit', async e => {
    e.preventDefault();
    save.disabled = true;
    try {
      const r = await fetch('/api/schedules/save', { method: 'POST', headers: { 'content-type': 'application/json', 'x-chito': '1' }, body: JSON.stringify(f) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || r.statusText);
      editing = null;
      ctx.toast(f.create ? t('Schedule created') : t('Saved'));
      await load();
      go(`/schedules/${encodeURIComponent(d.key)}`);
    } catch (err) { ctx.toast(err.message); save.disabled = false; }
  });
  return box;
}
