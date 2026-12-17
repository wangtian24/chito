import { marked } from '/vendor/marked.js';
import DOMPurify from '/vendor/purify.js';
import { makeChords } from '/keys.js';
import { artiFull } from '/arti-url.js';
import { t, tp, lang, LOCALE, setLang, applyStatic } from '/i18n.js';
import { initDeploy, renderDeploy, startDeployPolling, stopDeployPolling } from '/deploy.js';
import { initSchedules, renderSchedules, startSchedulesPolling, stopSchedulesPolling, isSchedulesPath, resetSchedules, closeScheduleReport, hideScheduleReport } from '/schedules.js';
import { syncTeamsNav } from '/teams.js';
import { setOrgRenderer } from '/org.js';
import { load as loadWorkOrders } from '/work-orders.js';
import { load as loadDaemonSettings } from '/daemon-settings.js';
import { initBacklog, renderBacklog, parseBacklogPath, startBacklogPolling, stopBacklogPolling, closeDrawer, stateIcon, syncTicketPanel, refreshUsageLine } from '/backlog.js';

marked.setOptions({ gfm: true, breaks: false });

const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
function harnessChip(source) {
  const labels = { claude: 'Claude Code', pi: 'Pi', codex: 'Codex' };
  const name = labels[source || 'claude'] || source;
  const chip = el('span', 'harness-chip', name);
  chip.title = `Harness: ${name}`;
  return chip;
}
const store = {
  get(k, d) { try { const v = localStorage.getItem('chito.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('chito.' + k, JSON.stringify(v)); } catch { } },
};

const state = {
  sessions: [],
  filtered: [],
  ticketHits: [],
  cursor: -1,
  activeId: null,
  active: null, // { meta, items }
  showAgents: store.get('showAgents', false),
  mineOnly: store.get('mineOnly', false),
  source: ['all', 'claude', 'pi', 'codex'].includes(store.get('source', 'all')) ? store.get('source', 'all') : 'all',
  toolMode: ['none', 'count', 'full'].includes(store.get('toolMode')) ? store.get('toolMode') : 'none',
  workMode: store.get('workMode', 'hide') === 'show' ? 'show' : 'hide',
  infoOpen: false,
  infoTab: 'general',
  renderToken: 0,
  pins: (store.get('pins', []) || []).filter(x => typeof x === 'string'),
  showOlder: false,
};
const RECENT_MS = 48 * 3600e3;
const isRecent = s => s.lastTime && Date.now() - new Date(s.lastTime).getTime() < RECENT_MS;

// ---------- formatting ----------
const pad = n => String(n).padStart(2, '0');
const DATE_SEP = lang === 'zh' ? ' ' : ', ';   // between a date and its time
// toLocale*String builds a new formatter on every call; the list formats thousands of dates, so keep two.
const DATE_FMT = new Intl.DateTimeFormat(LOCALE, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const TIME_FMT = new Intl.DateTimeFormat(LOCALE, { hour: 'numeric', minute: '2-digit' });
function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return `${DATE_FMT.format(d)}${DATE_SEP}${TIME_FMT.format(d)}`;
}
function fmtShort(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return `${d.toLocaleDateString(LOCALE, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) })}${DATE_SEP}${d.toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' })}`;
}
function fmtTime(iso) { return iso ? new Date(iso).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' }) : ''; }
function fmtRel(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return t('{n}m', { n: Math.floor(s / 60) });
  if (s < 86400) return t('{n}h', { n: Math.floor(s / 3600) });
  if (s < 86400 * 7) return t('{n}d', { n: Math.floor(s / 86400) });
  const d = new Date(iso);
  return d.toLocaleDateString(LOCALE, { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date().getFullYear() ? { year: '2-digit' } : {}) });
}
function fmtDur(a, b) {
  const s = Math.max(0, Math.round((new Date(b) - new Date(a)) / 1000));
  if (s < 60) return t('{n}s', { n: Math.round(s) });
  if (s < 3600) { const m = Math.floor(s / 60), r = s % 60; return r ? t('{m}m {s}s', { m, s: r }) : t('{n}m', { n: m }); }
  if (s < 86400) return t('{h}h {m}m', { h: Math.floor(s / 3600), m: Math.round((s % 3600) / 60) });
  return t('{d}d {h}h', { d: Math.floor(s / 86400), h: Math.round((s % 86400) / 3600) });
}
// fmtRel as a phrase: 'just now', '5m ago'.
// Past a week fmtRel gives a date, which takes "on", not "ago" ("written on Nov 16", not "written Nov 16 ago").
const fmtRelAgo = iso => {
  const r = fmtRel(iso);
  if (r === 'now') return t('just now');
  return (Date.now() - new Date(iso)) / 1000 < 86400 * 7 ? t('{rel} ago', { rel: r }) : t('on {date}', { date: r });
};
// fmtRel for display: 'now' becomes the locale's word.
const fmtRelShow = iso => { const r = fmtRel(iso); return r === 'now' ? t('now') : r; };
const fmtNum = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);
const fmtBytes = n => n >= 1 << 20 ? (n / (1 << 20)).toFixed(1) + ' MB' : (n / 1024).toFixed(0) + ' KB';
const tildify = p => p ? p.replace(/^\/Users\/[^/]+/, '~') : '';

function md(text) {
  const div = el('div', 'md');
  div.innerHTML = DOMPurify.sanitize(marked.parse(text || ''));
  div.querySelectorAll('a[href^="http"]').forEach(a => { a.target = '_blank'; a.rel = 'noopener'; });
  return div;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 1800);
}

async function copy(text, label) {
  try { await navigator.clipboard.writeText(text); toast(t('Copied {label}', { label })); }
  catch { toast(t('Copy failed')); }
}

// ---------- list ----------
let listEtag = null;
async function loadList() {
  try {
    // A 304 (nothing changed since the last answer) keeps the list we have; it still re-renders for the relative times.
    const r = await fetch('/api/sessions', { cache: 'no-store', headers: listEtag && state.sessions?.length ? { 'if-none-match': listEtag } : {} });
    if (r.status === 304) { const l = $('#list'), y = l.scrollTop; applyFilter(false, false); l.scrollTop = y; if (state.view === 'sessions') renderLanding(); return; }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    listEtag = r.headers.get('etag');
    const j = await r.json();
    state.sessions = j.sessions;
    state.terminal = j.terminal;
    const listEl = $('#list');
    const top = listEl.scrollTop;
    if (state.activeId && state.active) { const cur = j.sessions.find(x => x.id === state.activeId); if (cur) markRead(cur.id, cur.lastTime); }
    applyFilter(false, false);
    listEl.scrollTop = top;
    if (state.view === 'sessions') renderLanding();   // Catch up only; route() draws it when you go there
  } catch (e) { console.error(e); }
}

function parseQuery(q) {
  const terms = [];
  let proj = null;
  for (const tok of q.trim().toLowerCase().split(/\s+/).filter(Boolean)) {
    if (tok.startsWith('p:') && tok.length > 2) proj = tok.slice(2);
    else terms.push(tok);
  }
  return { terms, proj };
}

// ---------- ticket search ----------
// The sidebar search also looks up backlog tickets by key or title; matches show above the sessions.
const ticketPath = tk => `/projects/${encodeURIComponent(tk.project)}/${encodeURIComponent(tk.key)}`;
// On Projects already, the ticket opens in the side panel over the page you're on; from elsewhere, on its project.
function openTicket(tk) {
  if (state.view === 'backlog') {
    const u = new URL(location.href);
    const onIts = location.pathname.toUpperCase().startsWith(`/PROJECTS/${String(tk.project).toUpperCase()}`);
    if (onIts) { u.searchParams.delete('ticket'); history.pushState({}, '', ticketPath(tk) + u.search); }
    else { u.searchParams.set('ticket', tk.key); history.pushState({}, '', u.pathname + u.search); }
  } else history.pushState({}, '', ticketPath(tk));
  route();
}
let ticketQ = null, ticketTimer = null;
function searchTicketsSoon(q) {
  q = q.trim();
  if (q === ticketQ) return;
  ticketQ = q;
  clearTimeout(ticketTimer);
  if (!q) { state.ticketHits = []; return; }
  ticketTimer = setTimeout(async () => {
    let hits = [];
    try { hits = (await (await fetch(`/api/backlog/search?q=${encodeURIComponent(q)}`)).json()).tickets || []; } catch { }
    if (q !== ticketQ) return;
    state.ticketHits = hits;
    renderList(true, false);
  }, 120);
}
function ticketHitsSection(terms) {
  const box = el('div', 'ticket-hits');
  box.append(el('div', 'group', t('Tickets')));
  for (const tk of state.ticketHits) {
    const a = el('a', 'item ticket-hit');
    a.href = ticketPath(tk);
    a.title = `${tk.key}: ${tk.title}`;
    const ti = el('div', 'item-title');
    const key = el('span', 'ticket-key'), title = el('span', 'ticket-title');
    key.append(highlight(tk.key, terms));
    title.append(highlight(tk.title || '', terms));
    ti.append(stateIcon(tk.state), key, title);
    a.append(ti);
    a.addEventListener('click', e => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      openTicket(tk);
    });
    box.append(a);
  }
  box.append(el('div', 'group', t('Sessions')));
  return box;
}

// "Mine" hides automated sessions: `claude -p` runs from workers, schedules and scripts.
const kindMatch = s => !state.mineOnly || !s.auto;

function applyFilter(resetCursor = true, follow = true) {
  const q = $('#q').value;
  const { terms, proj } = parseQuery(q);
  searchTicketsSoon(terms.length ? q : '');
  let list = state.sessions.filter(s => (state.source === 'all' || (s.source || 'claude') === state.source) && kindMatch(s) && (state.showAgents || !s.agent || s.id === state.activeId));
  if (proj) list = list.filter(s => (s.project || '').toLowerCase().includes(proj));
  if (terms.length) {
    const scored = [];
    for (const s of list) {
      const title = (s.title || '').toLowerCase();
      const project = (s.project || '').toLowerCase();
      const prompt = (s.firstPrompt || '').toLowerCase();
      let score = 0;
      let ok = true;
      for (const t of terms) {
        if (title.includes(t)) score += title.startsWith(t) ? 12 : 10;
        else if (project.includes(t)) score += 4;
        else if (prompt.includes(t) || s.id.startsWith(t)) score += 1;
        else { ok = false; break; }
      }
      if (ok) scored.push([score, s]);
    }
    scored.sort((a, b) => b[0] - a[0] || (b[1].lastTime || '').localeCompare(a[1].lastTime || ''));
    list = scored.map(x => x[1]);
  }
  if (!terms.length && !proj) {
    const byId = new Map(list.map(s => [s.id, s]));
    const pinned = state.pins.map(id => byId.get(id)).filter(Boolean);
    const pinSet = new Set(pinned.map(s => s.id));
    const rest = list.filter(s => !pinSet.has(s.id));
    const recent = rest.filter(s => isRecent(s) || s.id === state.activeId);
    const older = rest.filter(s => !isRecent(s) && s.id !== state.activeId);
    state.pinnedCount = pinned.length;
    state.olderCount = older.length;
    list = [...pinned, ...recent, ...(state.showOlder ? older : [])];
  } else { state.pinnedCount = 0; state.olderCount = 0; }
  state.filtered = list;
  if (resetCursor) state.cursor = list.length ? 0 : -1;
  else {
    const i = list.findIndex(s => s.id === (state.cursorId || state.activeId));
    state.cursor = i >= 0 ? i : Math.min(state.cursor, list.length - 1);
  }
  renderList(terms.length > 0, follow);
}

function groupLabel(iso) {
  const d = new Date(iso);
  const now = new Date();
  const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400000);
  if (diff <= 0) return t('Today');
  if (diff === 1) return t('Yesterday');
  if (diff < 7) return t('Previous 7 days');
  if (diff < 30) return t('Previous 30 days');
  return d.toLocaleDateString(LOCALE, { month: 'long', year: 'numeric' });
}

function highlight(text, terms) {
  const frag = document.createDocumentFragment();
  if (!terms.length) { frag.append(text); return frag; }
  const lower = text.toLowerCase();
  const marks = [];
  for (const t of terms) {
    let i = lower.indexOf(t);
    while (i >= 0) { marks.push([i, i + t.length]); i = lower.indexOf(t, i + t.length); }
  }
  marks.sort((a, b) => a[0] - b[0]);
  let pos = 0;
  for (const [a, b] of marks) {
    if (a < pos) continue;
    frag.append(text.slice(pos, a));
    frag.append(el('mark', null, text.slice(a, b)));
    pos = b;
  }
  frag.append(text.slice(pos));
  return frag;
}

// ---------- pins ----------
function setPins(pins, msg) {
  state.pins = [...new Set(pins)];
  store.set('pins', state.pins);
  applyFilter(false, false);
  if (state.active) updatePinButton();
  if (msg) toast(msg);
}
function togglePin(id = state.activeId) {
  if (!id) return;
  const on = state.pins.includes(id);
  setPins(on ? state.pins.filter(x => x !== id) : [id, ...state.pins], on ? t('Unpinned') : t('Pinned to top'));
}
function updatePinButton() {
  const b = $('#b-pin'); if (!b) return;
  const on = state.pins.includes(state.activeId);
  b.classList.toggle('on', on);
  b.title = on ? t('Unpin from the top of the list (f)') : t('Pin to the top of the list (f)');
  b.setAttribute('aria-pressed', String(on));
}
function pinZone() {
  const z = el('div', 'pin-zone' + (state.pinnedCount ? '' : ' empty'));
  const h = el('div', 'group pin-head');
  h.innerHTML = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4h6l-1 6 3 3v2H7v-2l3-3z"/><path d="M12 15v5"/></svg>';
  h.append(el('span', null, t('Pinned')));
  z.append(h, el('div', 'pin-items'), el('div', 'pin-hint', t('Drag a session here to pin it')));
  z.addEventListener('dragover', e => { if (!e.dataTransfer.types.includes('text/x-chito-session')) return; e.preventDefault(); z.classList.add('over'); });
  z.addEventListener('dragleave', e => { if (!z.contains(e.relatedTarget)) z.classList.remove('over'); });
  z.addEventListener('drop', e => {
    e.preventDefault(); z.classList.remove('over');
    const id = e.dataTransfer.getData('text/x-chito-session');
    if (id && !state.pins.includes(id)) setPins([...state.pins, id], t('Pinned to top'));
  });
  return z;
}
function olderDivider() {
  const d = el('button', 'older-divider');
  d.type = 'button';
  d.append(el('span', null, state.showOlder ? t('Older than 48 hours') : tp(state.olderCount, '{n} older session', '{n} older sessions')));
  if (!state.showOlder) d.append(el('span', 'older-hint', t('scroll or click to show')));
  d.addEventListener('click', () => { state.showOlder = !state.showOlder; applyFilter(false, false); });
  return d;
}
// Dropping a pinned session anywhere else in the list unpins it.
$('#list').addEventListener('dragover', e => { if (e.dataTransfer.types.includes('text/x-chito-session') && !e.target.closest('.pin-zone')) e.preventDefault(); });
$('#list').addEventListener('drop', e => {
  if (e.target.closest('.pin-zone')) return;
  const id = e.dataTransfer.getData('text/x-chito-session');
  if (id && state.pins.includes(id)) { e.preventDefault(); setPins(state.pins.filter(x => x !== id), t('Unpinned')); }
});
// Scrolling to the bottom reveals sessions older than 48 hours.
$('#list').addEventListener('scroll', () => {
  const l = $('#list');
  if (!state.showOlder && state.olderCount && l.scrollTop + l.clientHeight > l.scrollHeight - 40) { state.showOlder = true; applyFilter(false, false); }
}, { passive: true });

function renderList(searching, follow = true) {
  const list = $('#list');
  const { terms } = parseQuery($('#q').value);
  list.textContent = '';
  const shown = state.sessions.filter(s => (state.source === 'all' || (s.source || 'claude') === state.source) && kindMatch(s) && (state.showAgents || !s.agent)).length;
  $('#count').textContent = searching ? `${state.filtered.length} / ${shown}` : `${shown}`;
  if (!searching) list.append(pinZone());
  if (searching && state.ticketHits?.length) list.append(ticketHitsSection(terms));
  if (!state.filtered.length && !state.olderCount) { list.append(el('div', 'list-empty', t('No sessions match.'))); return; }
  let lastGroup = null;
  let olderShown = false;
  state.filtered.forEach((s, i) => {
    const pinned = !searching && i < state.pinnedCount;
    if (pinned) { /* rendered into the pin zone below */ }
    else if (!searching) {
      if (!olderShown && !isRecent(s) && s.id !== state.activeId) { list.append(olderDivider()); olderShown = true; lastGroup = null; }
      const g = groupLabel(s.lastTime);
      if (g !== lastGroup) { list.append(el('div', 'group', g)); lastGroup = g; }
    }
    const a = el('a', 'item' + (pinned ? ' pinned' : ''));
    a.draggable = !searching;
    a.addEventListener('dragstart', e => { e.dataTransfer.setData('text/x-chito-session', s.id); e.dataTransfer.effectAllowed = 'move'; document.body.classList.add('dragging-session'); });
    a.addEventListener('dragend', () => document.body.classList.remove('dragging-session'));
    a.href = `/s/${s.id}`;
    a.dataset.idx = i;
    if (s.id === state.activeId) a.classList.add('active');
    else if (isUnread(s)) a.classList.add('unread');
    if (i === state.cursor) a.classList.add('cursor');
    const ti = el('div', 'item-title');
    if (s.live) {
      const dot = el('span', 'live-dot' + (s.live.status === 'busy' ? ' busy' : ''));
      dot.title = t('Running now ({status}, pid {pid})', { status: { busy: t('busy'), idle: t('idle') }[s.live.status] || s.live.status || t('live'), pid: s.live.pid });
      ti.append(dot);
    } else if (s.bg) {
      const dot = el('span', 'live-dot busy');
      dot.title = t('Running in the background (pid {pid})', { pid: s.bg.pid });
      ti.append(dot);
    }
    ti.append(highlight(s.title, terms));
    ti.title = s.title;
    const m = el('div', 'item-meta');
    m.append(harnessChip(s.source), el('span', 'proj', s.project));
    if (s.gitBranch && !['main', 'master', 'HEAD'].includes(s.gitBranch)) m.append(el('span', 'branch', s.gitBranch));
    if (s.prCount) {
      const badge = el('button', 'badge', s.prCount > 1 ? t('{n} PRs', { n: s.prCount }) : 'PR');
      badge.type = 'button';
      badge.title = t('Show pull requests from this session');
      badge.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        state.cursor = i;
        state.infoTab = 'artifacts';
        if (s.id === state.activeId) toggleInfo(true);
        else { state.openInfoAfterLoad = true; openSession(s.id); }
      });
      m.append(badge);
    }
    const turns = el('span', 'num turns', String(s.userTurns));
    turns.title = tp(s.userTurns, '{n} prompt', '{n} prompts');
    const when = el('span', 'num when', fmtRelShow(s.lastTime));
    when.title = t('Last turn {when}', { when: fmtDateTime(s.lastTime) });
    m.append(turns, when);
    a.append(ti, m);
    a.addEventListener('click', e => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      state.cursor = i;
      openSession(s.id);
    });
    if (pinned) {
      a.addEventListener('dragover', e => { if (!e.dataTransfer.types.includes('text/x-chito-session')) return; e.preventDefault(); const r = a.getBoundingClientRect(); a.classList.toggle('drop-before', e.clientY < r.top + r.height / 2); a.classList.toggle('drop-after', e.clientY >= r.top + r.height / 2); });
      a.addEventListener('dragleave', () => a.classList.remove('drop-before', 'drop-after'));
      a.addEventListener('drop', e => {
        e.preventDefault(); e.stopPropagation();
        const before = a.classList.contains('drop-before'); a.classList.remove('drop-before', 'drop-after');
        const id = e.dataTransfer.getData('text/x-chito-session'); if (!id || id === s.id) return;
        const pins = state.pins.filter(x => x !== id);
        const at = pins.indexOf(s.id); pins.splice(before ? at : at + 1, 0, id);
        setPins(pins);
      });
      list.querySelector('.pin-zone .pin-items').append(a);
    } else list.append(a);
  });
  if (!searching && state.olderCount && !olderShown) list.append(olderDivider());
  if (follow) scrollCursorIntoView();
}


// Scroll only the given container (native scrollIntoView also scrolls ancestors).
function scrollWithin(container, node, mode = 'start') {
  const c = container.getBoundingClientRect();
  const r = node.getBoundingClientRect();
  if (mode === 'start') container.scrollTop += r.top - c.top - 16;
  else if (r.top < c.top) container.scrollTop += r.top - c.top - 8;
  else if (r.bottom > c.bottom) container.scrollTop += r.bottom - c.bottom + 8;
}

function scrollCursorIntoView() {
  const c = $('#list .item.cursor');
  if (c) scrollWithin($('#list'), c, 'nearest');
}

function moveCursor(delta) {
  if (delta > 0 && !state.showOlder && state.olderCount && state.cursor >= state.filtered.length - 1 && !parseQuery($('#q').value).terms.length) { state.showOlder = true; applyFilter(false, false); }
  if (!state.filtered.length) return;
  state.cursor = Math.max(0, Math.min(state.filtered.length - 1, state.cursor + delta));
  state.cursorId = state.filtered[state.cursor].id;
  document.querySelectorAll('#list .item').forEach(n => n.classList.toggle('cursor', Number(n.dataset.idx) === state.cursor));
  scrollCursorIntoView();
}

// ---------- session ----------
async function openSession(id, { push = true, hash = '' } = {}) {
  if (push) history.pushState({}, '', `/s/${id}${hash}`);
  if (state.view !== 'sessions') setView('sessions');
  state.activeId = id;
  state.cursorId = id;
  const listMeta = state.sessions.find(s => s.id === id);
  if (listMeta && state.source !== 'all' && (listMeta.source || 'claude') !== state.source) {
    state.source = 'all'; store.set('source', 'all'); $('#f-source').value = 'all'; applyFilter(false, false);
  }
  if (listMeta && !kindMatch(listMeta)) {
    setMineOnly(false); applyFilter(false, false);
  }
  document.querySelectorAll('#list .item').forEach(n => n.classList.toggle('active', state.filtered[n.dataset.idx]?.id === id));
  const thread = $('#thread');
  document.body.classList.add('has-session');
  const token = ++state.renderToken;
  setHeader(listMeta);
  thread.textContent = '';
  thread.append(el('div', 'loading', t('Loading…')));
  let data;
  try {
    const r = await fetch(`/api/sessions/${id}`);
    if (!r.ok) throw new Error((await r.json()).error || r.statusText);
    data = await r.json();
  } catch (e) {
    if (token !== state.renderToken) return;
    thread.textContent = '';
    thread.append(el('div', 'loading', t('Could not load session: {error}', { error: e.message })));
    return;
  }
  if (token !== state.renderToken) return;
  state.active = data;
  markRead(id, data.meta.lastTime);
  document.title = `${data.meta.title} · chito`;
  if (document.activeElement?.closest?.('#list') || document.activeElement === document.body) $('#convo').focus({ preventScroll: true });
  setHeader(data.meta);
  if (state.openInfoAfterLoad) { state.openInfoAfterLoad = false; toggleInfo(true); }
  else if (state.infoOpen) renderInfo();
  renderThread(data.items, token, (location.hash || '').slice(1), { land: landingTarget(data.items) });
}

// Messages sent to a running session from here (`bl msg`), each with its reply once the session answers.
function renderMessages(meta) {
  const box = $('#msg-thread');
  const msgs = meta?.messages || [];
  const sig = JSON.stringify(msgs);
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.textContent = '';
  box.hidden = !msgs.length;
  const replies = new Map();
  for (const m of msgs) if (m.dir === 'out') replies.set(m.reply_to, [...(replies.get(m.reply_to) || []), m]);
  for (const m of msgs.filter(x => x.dir === 'in').slice(-6)) {
    const row = el('div', 'msg-pair');
    const q = el('div', 'msg-q');
    q.append(el('span', 'msg-who', t('You')), el('span', 'msg-body', m.body), el('span', 'msg-time num', fmtRel(m.created)));
    row.append(q);
    const rs = replies.get(m.id) || [];
    for (const r of rs) {
      const a = el('div', 'msg-a');
      a.append(el('span', 'msg-who', t('Reply')), el('span', 'msg-body', r.body), el('span', 'msg-time num', fmtRel(r.created)));
      row.append(a);
    }
    if (!rs.length) row.append(el('div', 'msg-state', m.delivered ? t('Delivered; waiting for its reply') : t('Queued; it gets this on its next tool call')));
    box.append(row);
  }
}

function setHeader(meta) {
  $('#actions').hidden = !meta;
  $('#composer').hidden = !meta;
  renderMessages(meta);
  if (meta) updateComposerHint();
  if (!meta) { $('#title').textContent = t('Select a session'); $('#subtitle').textContent = ''; renderSessionTickets(null); return; }
  $('#title').textContent = meta.title;
  $('#title').title = meta.title;
  const sub = $('#subtitle');
  sub.textContent = '';
  sub.append(harnessChip(meta.source), el('span', 'path', tildify(meta.cwd) || meta.project));
  if (meta.gitBranch && meta.gitBranch !== 'HEAD') sub.append(el('span', 'branch', meta.gitBranch));
  const span = el('span', 'span');
  span.append(el('span', 'num', fmtShort(meta.startTime)), t(' to '), el('span', 'num', fmtRel(meta.lastTime) === 'now' ? t('now') : fmtShort(meta.lastTime)));
  span.title = t('{from} to {to}', { from: fmtDateTime(meta.startTime), to: fmtDateTime(meta.lastTime) });
  sub.append(span);
  const n = el('span', 'count');
  n.append(el('span', 'num', String(meta.userTurns)), meta.userTurns === 1 ? t(' prompt') : t(' prompts'));
  sub.append(n);
  renderSessionTickets(meta.tickets);
  updateToolsButton();
  updatePinButton();
  const live = meta.live ?? state.sessions.find(s => s.id === meta.id)?.live;
  $('#b-open span').textContent = live ? t('Focus terminal') : t('Open in terminal');
  $('#b-open').title = live ? t('Running now (pid {pid}): focus its terminal (o)', { pid: live.pid }) : t('Reopen in terminal (o)');
}

// The backlog tickets this session worked on, filed or mentions, as links to their pages.
// The server lists them worked-on first, then named, then updated, then filed; titles show when there are few.
const SESSION_TICKET_MAX = 6;
function renderSessionTickets(tickets) {
  const box = $('#session-tickets');
  box.textContent = '';
  box.hidden = !tickets?.length;
  if (!tickets?.length) return;
  const roleLabel = { worker: t('worked on here'), created: t('filed here'), touched: t('updated here'), mentioned: t('named in this session') };
  const main = tickets.filter(x => x.role !== 'created'), filed = tickets.filter(x => x.role === 'created');
  const withTitles = main.length <= 2;
  const link = (tk, showTitle) => {
    const a = el('a', 'session-ticket');
    a.href = ticketPath(tk);
    a.title = `${tk.key}: ${tk.title} (${roleLabel[tk.role] || tk.role})`;
    a.append(stateIcon(tk.state), el('span', 'ticket-key', tk.key));
    if (showTitle) a.append(el('span', 'ticket-title', tk.title));
    a.addEventListener('click', e => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); openTicket(tk); });
    return a;
  };
  const all = [...main.map(x => [x, withTitles]), ...filed.map(x => [x, false])];
  const expanded = box.dataset.expanded === state.activeId;
  const shown = expanded ? all : all.slice(0, SESSION_TICKET_MAX);
  box.append(el('span', 'session-tickets-label', main.length ? tp(main.length, 'Ticket', 'Tickets') : t('Filed')));
  shown.forEach(([tk, showTitle], i) => {
    if (main.length && tk.role === 'created' && (i === 0 || shown[i - 1][0].role !== 'created')) box.append(el('span', 'session-tickets-label', t('Filed')));
    box.append(link(tk, showTitle));
  });
  if (all.length > shown.length) {
    const more = el('button', 'chip', t('+{n} more', { n: all.length - shown.length }));
    more.type = 'button';
    more.addEventListener('click', () => { box.dataset.expanded = state.activeId; renderSessionTickets(tickets); });
    box.append(more);
  }
}

function toolArg(name, input) {
  if (!input || typeof input !== 'object') return '';
  if (input._truncated) return t('(large input)');
  const pick = input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt ?? input.skill ?? input.path;
  if (typeof pick === 'string') return tildify(pick).replace(/\s+/g, ' ').slice(0, 200);
  const first = Object.values(input).find(v => typeof v === 'string');
  return first ? first.replace(/\s+/g, ' ').slice(0, 200) : '';
}

function toolInputText(input) {
  if (input && input._truncated) return input._truncated;
  if (input && typeof input.command === 'string' && Object.keys(input).every(k => ['command', 'description', 'timeout', 'run_in_background'].includes(k))) {
    return input.command + (input.description ? `\n\n# ${input.description}` : '');
  }
  return JSON.stringify(input, null, 2);
}

function renderTool(b) {
  const d = el('details', 'tool');
  const s = el('summary');
  s.append(el('span', 'tname', b.name), el('span', 'targ', toolArg(b.name, b.input)));
  if (b.isError) { s.append(el('span', 'terr', t('failed'))); d.classList.add('is-err'); }
  d.append(s);
  d.addEventListener('toggle', () => {
    if (!d.open || d.dataset.filled) return;
    d.dataset.filled = '1';
    const body = el('div', 'tool-body');
    body.append(el('div', 'lbl', t('Input')), el('pre', null, toolInputText(b.input)));
    if (b.result != null) {
      body.append(el('div', 'lbl', b.isError ? t('Error') : t('Result')), el('pre', b.isError ? 'err' : null, b.result || t('(empty)')));
    }
    if (b.images?.length) body.append(images(b.images));
    d.append(body);
  });
  return d;
}

function images(srcs) {
  const box = el('div', 'imgs');
  for (const src of srcs) {
    const img = el('img');
    img.src = src;
    img.loading = 'lazy';
    img.addEventListener('click', () => {
      const lb = el('div', 'lightbox');
      const big = el('img');
      big.src = src;
      lb.append(big);
      lb.addEventListener('click', () => lb.remove());
      document.body.append(lb);
    });
    box.append(img);
  }
  return box;
}

function anchor(uuid) {
  const a = el('a', 'anchor', '#');
  a.href = `#${uuid}`;
  a.title = t('Copy link to this message');
  a.addEventListener('click', e => {
    e.preventDefault();
    history.replaceState({}, '', `/s/${state.activeId}#${uuid}`);
    copy(location.href, t('message link'));
  });
  return a;
}

// A collapsed group's chip: "7 tool calls" and, after it, the last thing done in short ("Bash npm test",
// "Thinking"), so a live session's chip visibly changes as it works.
function toolsChip(count, last) {
  const c = el('div', 'tools-collapsed');
  if (count) c.append(el('span', null, tp(count, '{n} tool call', '{n} tool calls')));
  if (last) {
    // A shell call reads best by its description ("Run unit tests"); other tools by their main argument.
    const what = (typeof last.input?.description === 'string' && last.input.description) || toolArg(last.name, last.input) || '';
    const txt = last.type === 'thinking' ? t('Thinking') : `${last.name} ${what.replace(/\s+/g, ' ')}`.trim();
    const l = el('span', 'tc-last', txt); l.title = txt;
    c.append(l);
  }
  return c;
}

function renderBlocks(blocks, body) {
  let group = null;
  let count = 0;
  let last = null;
  const flushCollapsed = (tail = false) => {
    if (!group) return;
    if (count || tail) {
      const chip = toolsChip(count, last);
      // The group that ends the message: in tools-off mode it still shows while the session is working.
      if (tail) chip.classList.add('tc-tail');
      body.insertBefore(chip, group);
    }
    group = null; count = 0; last = null;
  };
  for (const b of blocks) {
    if (b.type === 'tool') {
      if (!group) { group = el('div', 'tools-group'); body.append(group); }
      group.append(renderTool(b));
      count++; last = b;
      continue;
    }
    if (b.type === 'thinking') {
      const d = el('details', 'thinking');
      d.append(el('summary', null, t('Thinking')));
      d.addEventListener('toggle', () => { if (d.open && !d.dataset.filled) { d.dataset.filled = '1'; d.append(md(b.text)); } });
      // Thinking lives inside the tool group so hiding tools yields one collapsed label.
      if (group) { group.append(d); last = b; } else body.append(d);
      continue;
    }
    flushCollapsed();
    if (b.type === 'text') body.append(md(b.text));
  }
  flushCollapsed(true);
}

function renderItem(it, idx = -1, total = 0) {
  if (it.kind === 'user') {
    const m = el('div', 'msg user');
    m.id = it.uuid;
    m.dataset.prompt = '1';
    const head = el('div', 'msg-head');
    head.append(el('span', 'num', fmtTime(it.ts)), anchor(it.uuid));
    m.append(head);
    if (it.images?.length) m.append(images(it.images));
    if (it.text) {
      const b = el('div', 'bubble', it.text);
      m.append(b);
      if (it.text.length > 500 || it.text.split('\n').length > 9) {
        // Long prompts scroll inside a capped bubble; the hint stays until the end is reached.
        const hint = el('div', 'bubble-hint', t('Long message. Scroll inside it to read the rest.'));
        m.append(hint);
        requestAnimationFrame(() => { if (b.scrollHeight <= b.clientHeight + 2) hint.remove(); });
        b.addEventListener('scroll', () => hint.classList.toggle('done', b.scrollTop + b.clientHeight >= b.scrollHeight - 4), { passive: true });
      }
    }
    return m;
  }
  if (it.kind === 'assistant') {
    const m = el('div', 'msg ai');
    m.id = it.uuid;
    const head = el('div', 'msg-head');
    head.append(el('span', 'who', it.source === 'pi' ? 'Pi' : it.source === 'codex' ? 'Codex' : 'Claude'));
    if (it.model) head.append(el('span', 'model', it.model.replace(/^claude-/, '')));
    head.append(el('span', 'num', fmtTime(it.ts)));
    if (it.endTs && it.endTs !== it.ts) { const d = el('span', 'num dur', fmtDur(it.ts, it.endTs)); d.title = t('Time spent on this reply'); head.append(d); }
    head.append(anchor(it.uuid));
    // The answer is the trailing run of text blocks; everything before it is work.
    let finalStart = it.blocks.length;
    while (finalStart > 0 && it.blocks[finalStart - 1].type === 'text') finalStart--;
    const workBlocks = it.blocks.slice(0, finalStart);
    const finalBlocks = it.blocks.slice(finalStart);
    const live = state.active?.meta?.live;
    if (idx === total - 1 && live?.status === 'busy') m.classList.add('in-flight');
    const body = el('div', 'body');
    if (workBlocks.length) {
      const notes = workBlocks.filter(b => b.type === 'text').length;
      const tools = workBlocks.filter(b => b.type === 'tool').length;
      const parts = [];
      if (notes) parts.push(tp(notes, '{n} note', '{n} notes'));
      if (tools) parts.push(tp(tools, '{n} tool call', '{n} tool calls'));
      if (!parts.length) parts.push(t('thinking'));
      const dur = it.endTs && it.endTs !== it.ts ? t('Worked {dur}', { dur: fmtDur(it.ts, it.endTs) }) : t('Worked');
      const btn = el('button', 'work-summary');
      btn.type = 'button';
      btn.append(el('span', 'ws-label', `${dur}${t(': ')}${parts.join(t(', '))}`), el('span', 'ws-act'));
      btn.addEventListener('click', () => m.classList.toggle('show-work'));
      const work = el('div', 'work blocks');
      renderBlocks(workBlocks, work);
      body.append(btn, work);
    }
    if (finalBlocks.length) {
      const fin = el('div', 'final blocks');
      renderBlocks(finalBlocks, fin);
      body.append(fin);
    } else {
      m.classList.add('no-final');
    }
    if (!it.blocks.some(b => b.type === 'text')) m.classList.add('tool-only');
    m.append(head, body);
    return m;
  }
  if (it.kind === 'divider') return el('div', 'divider', it.label);
  if (it.kind === 'note') return el('div', 'note', it.text);
  if (it.kind === 'summary') {
    const d = el('details', 'summary-card');
    d.append(el('summary', null, t('Summary of earlier conversation')));
    d.addEventListener('toggle', () => { if (d.open && !d.dataset.filled) { d.dataset.filled = '1'; d.append(md(it.text)); } });
    return d;
  }
  if (it.kind === 'pr') {
    const a = el('a', 'pr-card', t('Opened PR #{number} in {repo}', { number: it.number, repo: it.repo || 'GitHub' }));
    a.id = prAnchor(it);
    a.href = it.url; a.target = '_blank'; a.rel = 'noopener';
    return a;
  }
  return document.createComment(it.kind);
}

// Opening a session lands on the last user message, a third of the way down the view.
function landingTarget(items) {
  for (let i = items.length - 1; i >= 0; i--) if (items[i].kind === 'user') return { mode: 'item', idx: i };
  return { mode: 'end' };
}

function scrollToThird(convo, node) {
  // Skip items hidden by the current work/tool mode.
  while (node && !node.offsetParent) node = node.nextElementSibling;
  if (!node) { convo.scrollTop = convo.scrollHeight; return; }
  const c = convo.getBoundingClientRect();
  convo.scrollTop += node.getBoundingClientRect().top - c.top - convo.clientHeight / 3;
}

function renderThread(items, token, targetId, { stickBottom = false, keepScroll = false, land = null } = {}) {
  const thread = $('#thread');
  const convo = $('#convo');
  const prevTop = convo.scrollTop;
  thread.textContent = '';
  thread.dataset.tools = state.toolMode;
  thread.dataset.work = state.workMode;
  if (!keepScroll && !stickBottom) convo.scrollTop = 0;
  if (!items.length) { thread.append(el('div', 'loading', t('No messages in this session.'))); return; }
  // Render in chunks so huge sessions stay responsive; jump to target once rendered.
  let i = 0;
  const targetIdx = targetId ? items.findIndex(x => x.uuid === targetId) : -1;
  const step = () => {
    if (token !== state.renderToken) return;
    const frag = document.createDocumentFragment();
    const until = Math.max(i + 120, targetIdx + 1);
    for (; i < items.length && i < until; i++) frag.append(renderItem(items[i], i, items.length));
    thread.append(frag);
    if (targetIdx >= 0 && i > targetIdx && !step.jumped) {
      step.jumped = true;
      const t = document.getElementById(targetId);
      if (t) { scrollWithin(convo, t); t.classList.add('flash'); }
    }
    if (land && !targetId && !step.landed && (land.mode === 'item' ? i > land.idx : i >= items.length)) {
      step.landed = true;
      if (land.mode === 'item') scrollToThird(convo, thread.children[land.idx]);
      else convo.scrollTop = convo.scrollHeight;
    }
    if (i < items.length) requestAnimationFrame(step);
    else if (land?.mode === 'end' && !targetId) convo.scrollTop = convo.scrollHeight;
    else if (stickBottom) convo.scrollTop = convo.scrollHeight;
    else if (keepScroll) convo.scrollTop = prevTop;
  };
  step();
}

// ---------- live refresh ----------
// Poll the open session while it is running (or shortly after we sent a message).
async function refreshActive() {
  const id = state.activeId;
  if (!id || !state.active || document.hidden) return;
  const cur = state.sessions.find(s => s.id === id);
  if (!cur?.live && !cur?.bg && !state.active.meta?.bg && Date.now() > (state.watchUntil || 0)) return;
  let data;
  try { const r = await fetch(`/api/sessions/${id}`); if (!r.ok) return; data = await r.json(); } catch { return; }
  if (id !== state.activeId) return;
  const old = state.active.items;
  const last = x => x.length ? JSON.stringify(x[x.length - 1]).length + ':' + x.length : '0';
  const busy = x => x?.meta?.live?.status === 'busy';
  const bgChanged = !!state.active.meta?.bg !== !!data.meta?.bg;
  if (cur) cur.bg = data.meta?.bg || null;
  if (bgChanged) { state.active.meta = data.meta; updateComposerHint(); autosize(); if (!data.meta?.bg) loadList(); }
  renderMessages(data.meta);
  if (last(old) === last(data.items) && busy(state.active) === busy(data)) { state.active.meta = data.meta; return; }
  const convo = $('#convo');
  const thread = $('#thread');
  const atBottom = convo.scrollHeight - convo.scrollTop - convo.clientHeight < 120;
  state.active = data;
  markRead(id, data.meta.lastTime);
  setHeader(data.meta);
  // Items are append-only except the last one, which grows while Claude works.
  // Replace only the tail so the user's scroll position is never disturbed.
  const from = Math.max(0, old.length - 1);
  if (thread.children.length !== old.length) {
    renderThread(data.items, ++state.renderToken, null, { keepScroll: true });
  } else {
    while (thread.children.length > from) thread.lastChild.remove();
    const frag = document.createDocumentFragment();
    for (let i = from; i < data.items.length; i++) frag.append(renderItem(data.items[i], i, data.items.length));
    thread.append(frag);
  }
  if (atBottom) convo.scrollTop = convo.scrollHeight;
}
setInterval(refreshActive, 3000);

// ---------- composer ----------
function autosize() {
  const t = $('#compose');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 240) + 'px';
  $('#send').disabled = !t.value.trim() || !!state.active?.meta?.bg;
}

function updateComposerHint() {
  const meta = state.active?.meta;
  const live = meta && (state.sessions.find(s => s.id === meta.id)?.live ?? meta.live);
  const app = state.terminal === 'terminal' ? 'Terminal' : 'iTerm';
  const hint = $('#compose-hint');
  const bg = meta?.bg;
  hint.classList.toggle('bg-running', !!bg);
  // A live Claude session: In background hands the message over through its hooks (no terminal) and its reply shows
  // above; off types it into its terminal. Other harnesses can't take hook messages, so they are always typed.
  const claude = !meta?.source;
  $('#compose-bg').closest('label').hidden = !meta || (!!live && !claude);
  hint.textContent = !meta ? '' : bg
    ? t('Running in the background (pid {pid}); the reply appears here as it is written.', { pid: bg.pid })
    : live && claude && $('#compose-bg').checked
    ? t('Sent to the running session with no terminal: it gets this on its next tool call and replies above.')
    : live
    ? t('Typed into the running session in {app}. Enter sends, Shift+Enter adds a line (sent as spaces).', { app })
    : $('#compose-bg').checked
    ? t('Resumes this session headless, with no terminal window; the reply appears here. Option+Enter opens {app} instead.', { app })
    : t('Resumes this session in a new {app} window with your message. Enter sends, Shift+Enter adds a line.', { app });
}

$('#compose-bg').checked = store.get('sendBackground', true);
$('#compose-bg').addEventListener('change', e => { store.set('sendBackground', e.target.checked); updateComposerHint(); });

async function sendMessage(flip = false) {
  const box = $('#compose');
  const text = box.value.trim();
  if (!text || !state.activeId || state.active?.meta?.bg) return;
  const background = $('#compose-bg').checked !== flip;
  $('#send').disabled = true;
  try {
    const r = await fetch(`/api/sessions/${state.activeId}/send`, {
      method: 'POST', headers: { 'x-chito': '1', 'content-type': 'application/json' }, body: JSON.stringify({ text, background }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    box.value = '';
    autosize();
    state.watchUntil = Date.now() + 10 * 60 * 1000;
    if (j.action === 'background' && state.active?.meta) {
      state.active.meta.bg = j.bg;
      const cur = state.sessions.find(s => s.id === state.activeId);
      if (cur) cur.bg = j.bg;
      updateComposerHint();
      autosize();
    }
    if (j.action === 'queued') refreshActive();
    toast(j.action === 'queued' ? t('Queued for the running session; its reply shows above the message box')
      : j.action === 'typed' ? t('Sent to running session ({tty})', { tty: j.tty })
      : j.action === 'background' ? t('Running in the background')
      : j.action === 'waiting' ? t('The bot is thinking: your message waits and goes as its next turn (see it on the Org page)')
      : j.action === 'starting' ? t('Starting its first session, then sending (a minute or two)') : t('Resumed in a new terminal window'));
    setTimeout(() => loadList(), 2500);
  } catch (e) {
    toast(t('Send failed: {error}', { error: e.message }));
    $('#send').disabled = false;
  }
}

$('#compose').addEventListener('input', autosize);
$('#compose').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(e.altKey); }
  else if (e.key === 'Escape') { e.preventDefault(); $('#compose').blur(); }
});
$('#composer').addEventListener('submit', e => { e.preventDefault(); sendMessage(); });
autosize();

function renderInfo() {
  const box = $('#info');
  const data = state.active;
  if (!data) return;
  const m = data.meta;
  box.textContent = '';
  box.append(el('h3', null, m.title));
  const prs = m.prLinks || [];
  const tabs = el('div', 'info-tabs');
  tabs.setAttribute('role', 'tablist');
  for (const [key, label] of [['general', t('General')], ['artifacts', prs.length ? `${t('Artifacts')} ${prs.length}` : t('Artifacts')]]) {
    const t = el('button', 'tab', label);
    t.type = 'button';
    t.setAttribute('role', 'tab');
    t.setAttribute('aria-selected', String(state.infoTab === key));
    t.addEventListener('click', () => { state.infoTab = key; renderInfo(); });
    tabs.append(t);
  }
  box.append(tabs);
  if (state.infoTab === 'artifacts') { box.append(renderArtifacts(prs)); return; }
  const dl = el('dl');
  const row = (k, v) => { dl.append(el('dt', null, k)); const dd = el('dd'); if (v instanceof Node) dd.append(v); else dd.textContent = v ?? '—'; dl.append(dd); };
  const code = t => el('code', null, t);
  row(t('Started'), fmtDateTime(m.startTime));
  row(t('Last turn'), `${fmtDateTime(m.lastTime)} (${fmtRelAgo(m.lastTime)})`);
  row(t('Duration'), fmtDur(m.startTime, m.lastTime));
  if (m.customTitle) row(t('Name'), m.customTitle);
  if (m.aiTitle && m.aiTitle !== m.customTitle) row(t('AI title'), m.aiTitle);
  row(t('Session ID'), code(m.id));
  row(t('Harness'), harnessChip(m.source));
  row(t('Directory'), code(tildify(m.cwd) || '—'));
  if (m.gitBranch) row(t('Branch'), code(m.gitBranch));
  row(t('Prompts'), t('{prompts} prompts, {replies} replies, {tools} tool calls', { prompts: m.userTurns, replies: m.assistantMsgs, tools: m.toolCalls }));
  if (m.compactions) row(t('Compactions'), String(m.compactions));
  if (m.subagents) row(t('Subagents'), String(m.subagents));
  row(t('Models'), m.models.join(', ') || '—');
  const tk = m.tokens;
  row(t('Tokens'), t('{input} in, {cached} of it cached; {output} out', { input: fmtNum(tk.input + tk.cacheRead + tk.cacheWrite), cached: fmtNum(tk.cacheRead), output: fmtNum(tk.output) }));
  const tools = Object.entries(m.tools || {}).sort((a, b) => b[1] - a[1]).slice(0, 12);
  if (tools.length) {
    const bar = el('div', 'tools-bar');
    for (const [n, c] of tools) { const x = el('span'); x.append(n + ' ', el('b', 'num', String(c))); bar.append(x); }
    row(t('Top tools'), bar);
  }
  row(t('CLI version'), m.version);
  row(t('Entrypoint'), m.entrypoint);
  row(t('Transcript'), code(`${tildify(m.file)} (${fmtBytes(m.size)})`));
  box.append(dl);
  box.append(el('div', 'cmd', m.resumeCommand));
  if (!m.cwdExists) box.append(el('div', 'warn', t('Original directory no longer exists here; it will open in your home directory.')));
}

const prAnchor = p => `pr-${String(p.repo || '').replace(/[^a-z0-9]+/gi, '-')}-${p.number}`;

function renderArtifacts(prs) {
  const wrap = el('div', 'artifacts');
  if (!prs.length) { wrap.append(el('p', 'artifacts-empty', t('No pull requests were opened in this session.'))); return wrap; }
  wrap.append(el('div', 'artifacts-label', tp(prs.length, '{n} pull request', '{n} pull requests')));
  for (const p of prs) {
    const row = el('div', 'artifact');
    const a = el('a', 'artifact-main');
    a.href = p.url; a.target = '_blank'; a.rel = 'noopener';
    const live = state.prMap.get(p.url);
    a.append(el('span', 'num artifact-num', `#${p.number}`), el('span', 'artifact-repo', live?.gh?.title || p.repo || 'GitHub'));
    if (live) { a.classList.add(`st-${prState(live)}`); a.append(prPill(prState(live))); a.title = p.repo; }
    row.append(a);
    const sub = el('div', 'artifact-sub');
    if (p.at) sub.append(el('span', null, t('Opened {when}', { when: fmtDateTime(p.at) })));
    const jump = el('button', 'artifact-jump', t('Show in chat'));
    jump.type = 'button';
    jump.addEventListener('click', () => {
      const t = document.getElementById(prAnchor(p));
      if (!t) return;
      toggleInfo(false);
      scrollToThird($('#convo'), t);
      t.classList.add('flash');
      setTimeout(() => t.classList.remove('flash'), 1600);
    });
    sub.append(jump);
    row.append(sub);
    wrap.append(row);
  }
  return wrap;
}

function toggleInfo(force) {
  state.infoOpen = force ?? !state.infoOpen;
  $('#info').hidden = !state.infoOpen;
  $('#b-info').classList.toggle('on', state.infoOpen);
  if (state.infoOpen) renderInfo();
}

const TOOL_MODES = { none: t('Tools off'), count: t('Tool counts'), full: t('Tool details') };
function updateToolsButton() {
  $('#b-tools span').textContent = TOOL_MODES[state.toolMode];
  $('#b-tools').classList.toggle('on', state.toolMode !== 'none');
}

function updateWorkButton() {
  $('#b-work span').textContent = state.workMode === 'hide' ? t('Work hidden') : t('Work shown');
  $('#b-work').classList.toggle('on', state.workMode === 'show');
}

function toggleWork() {
  state.workMode = state.workMode === 'hide' ? 'show' : 'hide';
  store.set('workMode', state.workMode);
  $('#thread').dataset.work = state.workMode;
  document.querySelectorAll('#thread .msg.show-work').forEach(m => m.classList.remove('show-work'));
  updateWorkButton();
  toast(state.workMode === 'hide' ? t('Showing answers only') : t('Showing all work'));
}

// Cycles none -> count -> full.
function toggleTools() {
  const order = ['none', 'count', 'full'];
  state.toolMode = order[(order.indexOf(state.toolMode) + 1) % order.length];
  store.set('toolMode', state.toolMode);
  $('#thread').dataset.tools = state.toolMode;
  updateToolsButton();
  toast(TOOL_MODES[state.toolMode]);
}

function toggleAgents() {
  state.showAgents = !state.showAgents;
  store.set('showAgents', state.showAgents);
  applyFilter(false);
}

async function reopen() {
  if (!state.activeId) return;
  toast(t('Finding terminal…'));
  try {
    const r = await fetch(`/api/sessions/${state.activeId}/open`, { method: 'POST', headers: { 'x-chito': '1' } });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    const app = j.terminal === 'iterm' ? 'iTerm' : 'Terminal';
    toast(j.action === 'focused' ? t('Focused running session in {app} ({tty})', { app, tty: j.tty }) : j.action === 'forked' ? t('Running in the background (pid {pid}), so this opened a forked copy in {app}; the running session will not see what you type there', { pid: j.pid, app }) : t('Opened in {app}', { app }));
  } catch (e) { toast(t('Failed: {error}', { error: e.message })); }
}

function jumpPrompt(dir) {
  const convo = $('#convo');
  const prompts = [...document.querySelectorAll('#thread [data-prompt]')];
  if (!prompts.length) return;
  const top = convo.getBoundingClientRect().top;
  const y = p => p.getBoundingClientRect().top - top;
  let target;
  if (dir > 0) target = prompts.find(p => y(p) > 24);
  else target = [...prompts].reverse().find(p => y(p) < -4);
  if (target) scrollWithin(convo, target);
}

// ---------- read state & landing ----------
// seen[id] = lastTime of the session when it was last opened here; newer activity makes it unread.
const seen = store.get('seen', {});
const isUnread = s => !seen[s.id] || (s.lastTime || '') > seen[s.id];
function markRead(id, lastTime) {
  if (!id || !lastTime || seen[id] === lastTime) return;
  seen[id] = lastTime;
  store.set('seen', seen);
}
const outcomeCache = new Map(); // id -> { lastTime, data }

async function renderLanding() {
  if (state.activeId) return;
  const pool = state.sessions.filter(s => (state.showAgents || !s.agent) && isUnread(s)).slice(0, 10);
  const sub = $('#landing-sub');
  const box = $('#recent');
  $('#mark-all').hidden = !pool.length;
  $('#landing-title').textContent = pool.length ? t('Catch up') : t("You're caught up");
  sub.textContent = pool.length ? (pool.length === 10 ? t("The latest outcome from 10 recent sessions you haven't opened since they changed.") : tp(pool.length, "The latest outcome from 1 session you haven't opened since it changed.", "The latest outcome from {n} sessions you haven't opened since they changed.")) : t('Nothing new since you last looked. Pick a session on the left or search with /.');
  const need = pool.filter(s => outcomeCache.get(s.id)?.lastTime !== s.lastTime).map(s => s.id);
  if (need.length) {
    try {
      const r = await fetch(`/api/outcomes?ids=${need.join(',')}`);
      const j = await r.json();
      for (const s of pool) if (j[s.id]) outcomeCache.set(s.id, { lastTime: s.lastTime, data: j[s.id] });
    } catch { }
  }
  if (state.activeId) return;
  box.textContent = '';
  for (const s of pool) {
    const o = outcomeCache.get(s.id)?.data || {};
    const a = el('a', 'rcard');
    a.href = `/s/${s.id}`;
    const top = el('div', 'rcard-top');
    top.append(el('span', 'rcard-title', s.title));
    const when = el('span', 'rcard-when', fmtRelShow(s.lastTime));
    when.title = fmtDateTime(s.lastTime);
    top.append(when);
    const meta = el('div', 'rcard-meta');
    meta.append(harnessChip(s.source), el('span', null, s.project));
    if (s.gitBranch && !['main', 'master', 'HEAD'].includes(s.gitBranch)) meta.append(el('span', null, s.gitBranch));
    if (s.live) meta.append(el('span', 'rcard-status', s.live.status === 'busy' ? t('Working now') : t('Open in a terminal')));
    a.append(top, meta);
    if (o.lastPrompt) {
      const pr = el('div', 'rcard-prompt');
      pr.append(el('b', null, t('You: ')), o.lastPrompt.replace(/\s+/g, ' '));
      a.append(pr);
    }
    if (o.lastAnswer) {
      const ans = md(o.lastAnswer);
      ans.classList.add('rcard-answer');
      ans.querySelectorAll('a').forEach(x => x.replaceWith(...x.childNodes));
      a.append(ans);
    } else if (s.live?.status === 'busy') {
      a.append(el('div', 'rcard-prompt', t('{name} is still working on this turn.', { name: s.source === 'pi' ? 'Pi' : s.source === 'codex' ? 'Codex' : 'Claude Code' })));
    }
    a.addEventListener('click', e => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      openSession(s.id);
    });
    box.append(a);
  }
  if (!pool.length) box.append(el('div', 'recent-empty'));
}

$('#mark-all').addEventListener('click', () => {
  for (const s of state.sessions) seen[s.id] = s.lastTime;
  store.set('seen', seen);
  renderList(!!$('#q').value.trim(), false);
  renderLanding();
});

// ---------- artifacts: pull requests across sessions ----------
const DAY = 24 * 3600e3;
const PAGE = 15;
const dismissedPrs = store.get('dismissedPrs', {});
state.prs = [];
state.prMap = new Map();
state.github = { ok: true };
state.board = { tab: 'active', page: 0, kind: store.get('boardKind', 'all') };
state.docs = [];
state.arti = { ok: true };
const dismissedDocs = store.get('dismissedDocs', {});
const docKey = d => d.slug || d.id;
const isDismissedDoc = d => Object.hasOwn(dismissedDocs, docKey(d));

const PR_LABEL = { OPEN: t('Open'), DRAFT: t('Draft'), MERGED: t('Merged'), CLOSED: t('Closed'), UNKNOWN: t('Unknown') };
const PR_ICON = {
  OPEN: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V9a3 3 0 0 0-3-3h-3"/>',
  DRAFT: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 9v.01M18 12.5v.01"/>',
  MERGED: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="12" r="2.5"/><path d="M6 8.5v7M8 7.5c2 3 5 4.5 7.5 4.5"/>',
  CLOSED: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M6 8.5v7M15 6l6 6M21 6l-6 6"/>',
  UNKNOWN: '<circle cx="12" cy="12" r="8"/><path d="M12 8v5M12 16v.01"/>',
};
const prState = pr => pr.gh?.state || 'UNKNOWN';
function prPill(st) {
  const span = el('span', `pr-pill st-${st}`);
  span.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${PR_ICON[st]}</svg>`;
  span.append(PR_LABEL[st]);
  return span;
}

let prsEtag = null, prsRetry = null;
async function loadPrs(force = false) {
  clearTimeout(prsRetry);
  try {
    const r = await fetch(`/api/prs${force ? '?refresh=1' : ''}`, { cache: 'no-store', headers: prsEtag && state.prs && !force ? { 'if-none-match': prsEtag } : {} });
    // PRs chito hasn't seen before are still being fetched from GitHub: ask again soon rather than in a minute.
    const retry = () => { if (!document.hidden && state.prs?.some(p => p.ghError === 'loading')) prsRetry = setTimeout(() => loadPrs(), 4000); };
    if (r.status === 304) return retry();   // nothing changed
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    prsEtag = r.headers.get('etag');
    const j = await r.json();
    state.prs = j.prs;
    state.github = j.github;
    state.prMap = new Map(j.prs.map(p => [p.url, p]));
    state.docs = j.docs || [];
    state.arti = j.arti || { ok: true };
    retry();
  } catch (e) { state.github = { ok: false, error: e.message }; }
  updateArtCount();
  if (state.view === 'artifacts') renderBoard();
  if (state.view === 'backlog') refreshUsageLine();
  if (state.infoOpen && state.infoTab === 'artifacts') renderInfo();
}

// Merged PRs stay on the board for a day; anything not merged stays until dismissed.
function isActivePr(pr) {
  if (dismissedPrs[pr.url]) return false;
  if (prState(pr) !== 'MERGED') return true;
  return Date.now() - new Date(pr.gh.mergedAt).getTime() < DAY;
}

function updateArtCount() {
  const n = state.prs.filter(isActivePr).length;
  $('#art-count').textContent = n ? String(n) : '';
}

function matchesPr(pr, q) {
  if (!q) return true;
  const hay = `${pr.repo} #${pr.number} ${pr.number} ${pr.gh?.title || ''} ${pr.gh?.head || ''}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every(t => hay.includes(t.replace(/^#/, '#')) || hay.includes(t.replace(/^#/, '')));
}

function matchesDoc(d, q) {
  if (!q) return true;
  const hay = `${d.title || ''} ${d.slug || ''} ${(d.labels || []).join(' ')}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every(w => hay.includes(w));
}

const DOC_ICON = '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 12h5M10 16h5"/>';

function renderFrom(row, sessions) {
  if (!sessions?.length) return;
  const from = el('div', 'pr-from');
  from.append(el('span', null, sessions.length > 1 ? t('From sessions') : t('From session')));
  for (const sess of sessions.slice(0, 3)) {
    const a = el('a', null, sess.title);
    a.href = `/s/${sess.id}`;
    a.addEventListener('click', e => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      openSession(sess.id);
    });
    from.append(a);
  }
  if (sessions.length > 3) from.append(el('span', null, t('and {n} more', { n: sessions.length - 3 })));
  row.append(from);
}

function dismissButton(row, dismissing, onToggle) {
  const actions = el('div', 'pr-actions');
  const btn = el('button', 'btn icon');
  btn.type = 'button';
  btn.title = dismissing ? t('Dismiss') : t('Restore to Active');
  btn.setAttribute('aria-label', btn.title);
  btn.innerHTML = dismissing
    ? '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>'
    : '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>';
  btn.addEventListener('click', onToggle);
  actions.append(btn);
  row.append(actions);
}

// One arti doc: all its versions are one row, linked to the latest.
function renderDocRow(d, tab) {
  const row = el('div', 'pr st-DOC');
  const top = el('div', 'pr-top');
  const pill = el('span', 'pr-pill st-DOC');
  pill.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${DOC_ICON}</svg>`;
  pill.append(t('Doc'));
  top.append(pill);
  const link = el('a', 'pr-link');
  if (d.url) { link.href = d.url; link.target = '_blank'; link.rel = 'noopener'; }
  link.title = d.slug || '';
  link.append(el('span', 'pr-title', d.title || d.slug || t('Untitled')));
  if (d.slug && d.slug !== d.title) link.append(el('span', 'pr-slug', d.slug));
  top.append(link);
  row.append(top);

  const meta = el('div', 'pr-meta');
  const add = (text, cls, title) => { const x = el('span', cls || null, text); if (title) x.title = title; meta.append(x); };
  if (d.lastAt) add(d.version > 1 ? t('Updated {ago}', { ago: fmtRelAgo(d.lastAt) }) : t('Published {ago}', { ago: fmtRelAgo(d.lastAt) }), null, fmtDateTime(d.lastAt));
  add(tp(d.version, '{n} version', '{n} versions'), 'num');
  if (d.comments) add(tp(d.comments, '{n} open thread', '{n} open threads'), 'wait');
  for (const l of (d.labels || []).slice(0, 5)) add(l, 'pr-label');
  row.append(meta);
  renderFrom(row, d.sessions);

  const dismissing = tab === 'active';
  dismissButton(row, dismissing, () => {
    const k = docKey(d);
    if (dismissing) dismissedDocs[k] = new Date().toISOString(); else delete dismissedDocs[k];
    store.set('dismissedDocs', dismissedDocs);
    renderBoard();
    toast(dismissing ? t('Dismissed {name}', { name: d.slug || d.title }) : t('Restored {name}', { name: d.slug || d.title }));
  });
  return row;
}

function prTimeline(pr) {
  const g = pr.gh;
  if (!g) return pr.firstAt ? t('Seen {ago}', { ago: fmtRelAgo(pr.firstAt) }) : '';
  if (g.state === 'MERGED') return t('Merged {ago}', { ago: fmtRelAgo(g.mergedAt) });
  if (g.state === 'CLOSED') return t('Closed {ago}', { ago: fmtRelAgo(g.closedAt) });
  return t('Updated {ago}', { ago: fmtRelAgo(g.updatedAt) });
}

function renderPrRow(pr, tab) {
  const st = prState(pr);
  const g = pr.gh;
  const row = el('div', `pr st-${st}`);
  const top = el('div', 'pr-top');
  top.append(prPill(st));
  const link = el('a', 'pr-link');
  link.href = pr.url; link.target = '_blank'; link.rel = 'noopener';
  link.title = pr.repo;
  link.append(el('span', 'pr-repo', (pr.repo || '').split('/').pop()), el('span', 'pr-num', `#${pr.number}`), el('span', 'pr-title', g?.title || pr.ghError || t('Title unavailable')));
  top.append(link);
  row.append(top);

  const meta = el('div', 'pr-meta');
  const add = (text, cls, title) => { const x = el('span', cls || null, text); if (title) x.title = title; meta.append(x); };
  const when = prTimeline(pr);
  if (when) add(when, null, g ? t('Opened {when}', { when: fmtDateTime(g.createdAt) }) : null);
  if (g) {
    if (g.author) add(g.author);
    if (g.head) add(t('{head} into {base}', { head: g.head, base: g.base }), 'num');
    const diff = el('span');
    diff.append(el('span', 'num add', `+${g.additions}`), ' ', el('span', 'num del', `−${g.deletions}`), tp(g.changedFiles, ' in {n} file', ' in {n} files'));
    meta.append(diff);
    const checks = { SUCCESS: [t('Checks passing'), 'ok'], FAILURE: [t('Checks failing'), 'bad'], ERROR: [t('Checks errored'), 'bad'], PENDING: [t('Checks running'), 'wait'], EXPECTED: [t('Checks expected'), 'wait'] }[g.checks];
    if (checks && st !== 'MERGED') add(checks[0], checks[1]);
    const review = { APPROVED: [t('Approved'), 'ok'], CHANGES_REQUESTED: [t('Changes requested'), 'bad'], REVIEW_REQUIRED: [t('Review required'), 'wait'] }[g.review];
    if (review && (st === 'OPEN' || st === 'DRAFT')) add(review[0], review[1]);
    if (g.comments) add(tp(g.comments, '{n} comment', '{n} comments'));
  }
  row.append(meta);

  renderFrom(row, pr.sessions);

  const dismissing = tab === 'active';
  dismissButton(row, dismissing, () => {
    if (dismissing) dismissedPrs[pr.url] = new Date().toISOString(); else delete dismissedPrs[pr.url];
    store.set('dismissedPrs', dismissedPrs);
    updateArtCount();
    renderBoard();
    toast(dismissing ? t('Dismissed #{n}', { n: pr.number }) : t('Restored #{n}', { n: pr.number }));
  });
  return row;
}

function renderBoard() {
  const q = $('#bq').value.trim();
  const kind = state.board.kind;
  const showPrs = kind !== 'docs', showDocs = kind !== 'prs';
  const activePrs = state.prs.filter(isActivePr), dismissedPrList = state.prs.filter(p => dismissedPrs[p.url]);
  const activeDocs = state.docs.filter(d => !isDismissedDoc(d)), dismissedDocList = state.docs.filter(isDismissedDoc);
  $('#n-prs').textContent = activePrs.length;
  $('#n-docs').textContent = activeDocs.length;
  $('#n-active').textContent = (showPrs ? activePrs.length : 0) + (showDocs ? activeDocs.length : 0);
  $('#n-dismissed').textContent = (showPrs ? dismissedPrList.length : 0) + (showDocs ? dismissedDocList.length : 0);
  document.querySelectorAll('#board-tabs button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.tab === state.board.tab)));
  document.querySelectorAll('#board-kinds button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.kind === kind)));
  const status = $('#board-status');
  status.innerHTML = '';
  if (showPrs && state.github && !state.github.ok) {
    status.append(t('GitHub state is unavailable, so PRs show without titles or status. Run '), el('code', null, 'gh auth login'), t(' in a terminal, then refresh.'));
  } else if (showDocs && state.arti && !state.arti.ok) {
    status.append(t('Arti could not be reached ({error}), so only docs published in your sessions show.', { error: state.arti.error || '?' }));
  }
  status.hidden = !status.childNodes.length;

  // Open and draft PRs first (they need you), then everything else; newest activity first within each.
  const rank = { OPEN: 0, DRAFT: 1, UNKNOWN: 2, CLOSED: 3, MERGED: 3 };
  const prRecency = p => p.gh?.mergedAt || p.gh?.closedAt || p.gh?.updatedAt || p.firstAt || '';
  const active = state.board.tab === 'active';
  const items = [
    ...(showPrs ? (active ? activePrs : dismissedPrList).filter(p => matchesPr(p, q)).map(p => ({ pr: p, rank: rank[prState(p)], at: prRecency(p) })) : []),
    ...(showDocs ? (active ? activeDocs : dismissedDocList).filter(d => matchesDoc(d, q)).map(d => ({ doc: d, rank: 3, at: d.lastAt || '' })) : []),
  ];
  const pool = items.sort((x, y) => x.rank - y.rank || (y.at > x.at ? 1 : y.at < x.at ? -1 : 0));
  const pages = Math.max(1, Math.ceil(pool.length / PAGE));
  state.board.page = Math.min(state.board.page, pages - 1);
  const slice = pool.slice(state.board.page * PAGE, (state.board.page + 1) * PAGE);
  const box = $('#prs');
  box.textContent = '';
  for (const it of slice) box.append(it.pr ? renderPrRow(it.pr, state.board.tab) : renderDocRow(it.doc, state.board.tab));
  if (!slice.length) {
    box.append(el('div', 'prs-empty', q ? t('Nothing matches that search.')
      : !active ? t('Nothing dismissed.')
      : kind === 'docs' ? t('No arti docs yet.')
      : t('Nothing active. Open PRs appear here, and merged ones stay for 24 hours.')));
  }
  const pager = $('#pager');
  pager.textContent = '';
  if (pages > 1) {
    const prev = el('button', 'btn', t('Previous')); prev.disabled = state.board.page === 0;
    const next = el('button', 'btn', t('Next')); next.disabled = state.board.page >= pages - 1;
    prev.addEventListener('click', () => { state.board.page--; renderBoard(); $('#board').scrollTop = 0; });
    next.addEventListener('click', () => { state.board.page++; renderBoard(); $('#board').scrollTop = 0; });
    pager.append(prev, el('span', 'num', t('Page {page} of {pages}', { page: state.board.page + 1, pages })), next);
  }
}

function setView(view) {
  state.view = view;
  document.body.classList.toggle('view-artifacts', view === 'artifacts');
  document.body.classList.toggle('view-backlog', view === 'backlog');
  document.body.classList.toggle('view-deploy', view === 'deploy');
  document.body.classList.toggle('view-schedules', view === 'schedules');
  $('#board').hidden = view !== 'artifacts';
  $('#backlog').hidden = view !== 'backlog';
  // A ticket's side panel belongs to the board (and opens over Deployment); leaving them, say through one of its session links, closes it.
  if (view !== 'backlog' && view !== 'deploy' && view !== 'schedules') $('#bl-drawer').hidden = true;
  $('#deploy').hidden = view !== 'deploy';
  $('#schedules').hidden = view !== 'schedules';
  if (view === 'schedules') { renderSchedules(); startSchedulesPolling(); } else { stopSchedulesPolling(); hideScheduleReport(); }
  if (view === 'backlog') { renderBacklog(); startBacklogPolling(); } else stopBacklogPolling();
  if (view === 'deploy') { document.title = `${t('Deployment')} · chito`; renderDeploy(); startDeployPolling(); syncTicketPanel(); } else stopDeployPolling();
  document.querySelectorAll('.views .view-tab').forEach(t => {
    if (t.dataset.view === view) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
  });
  syncTeamsNav();
  if (view === 'artifacts') { document.title = `${t('Artifacts')} · chito`; renderBoard(); }
}

$('#bq').addEventListener('input', () => { state.board.page = 0; renderBoard(); });
$('#bq').addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); if ($('#bq').value) { $('#bq').value = ''; renderBoard(); } else $('#bq').blur(); } });
document.querySelectorAll('#board-tabs button').forEach(b => b.addEventListener('click', () => { state.board.tab = b.dataset.tab; state.board.page = 0; renderBoard(); }));
document.querySelectorAll('#board-kinds button').forEach(b => b.addEventListener('click', () => { state.board.kind = b.dataset.kind; store.set('boardKind', b.dataset.kind); state.board.page = 0; renderBoard(); }));
$('#board-refresh').addEventListener('click', async () => { toast(t('Refreshing from GitHub and arti…')); await loadPrs(true); toast(t('Up to date')); });
document.querySelectorAll('.views .view-tab').forEach(t => t.addEventListener('click', e => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  const path = t.dataset.path?.split(' ')[0] ||   // data-path may list several prefixes (Org: /org /teams); the first is where it goes
    { artifacts: '/artifacts', backlog: '/projects', deploy: '/deploy', schedules: '/schedules' }[t.dataset.view] || '/catchup';
  if (t.dataset.view === 'schedules') resetSchedules();
  if (location.pathname !== path) history.pushState({}, '', path);
  route();
}));

// ---------- settings ----------
const PRESETS = [
  { id: 'slate', name: 'Slate', note: t('Light, magenta, Hanken Grotesk') },
  { id: 'ink', name: 'Ink', note: t('Light, teal, Epilogue') },
  { id: 'sage', name: 'Sage', note: t('Light, green, Schibsted Grotesk') },
  { id: 'console', name: 'Console', note: t('Dark, amber, Host Grotesk') },
  { id: 'midnight', name: 'Midnight', note: t('Dark, ice blue, Mona Sans') },
  { id: 'plum', name: 'Plum', note: t('Dark, coral, Geist') },
];

function renderPresets() {
  const box = $('#presets');
  box.textContent = '';
  for (const p of PRESETS) {
    // Each card carries its own data-theme, so the preview renders in that preset's tokens and fonts.
    const b = el('button', 'preset');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.dataset.theme = p.id;
    b.dataset.preset = p.id;
    const pv = el('div', 'pv');
    const side = el('div', 'pv-side');
    for (let i = 0; i < 4; i++) side.append(el('i'));
    const main = el('div', 'pv-main');
    const foot = el('div', 'pv-foot');
    foot.append(el('div', 'pv-chip'), el('div', 'pv-dot'));
    main.append(el('div', 'pv-bubble'), el('div', 'pv-aa', 'Aa'), el('div', 'pv-line'), el('div', 'pv-line short'), foot);
    pv.append(side, main);
    const meta = el('div', 'meta');
    meta.append(el('b', null, p.name), el('span', null, p.note));
    b.append(pv, meta);
    b.addEventListener('click', () => setPreset(p.id));
    box.append(b);
  }
}

function setPreset(id) {
  document.documentElement.dataset.theme = id;
  store.set('theme', id);
  syncSettings();
}

function setToolMode(m) {
  state.toolMode = m;
  store.set('toolMode', m);
  $('#thread').dataset.tools = m;
  updateToolsButton();
}

function syncSettings() {
  const cur = document.documentElement.dataset.theme;
  document.querySelectorAll('#presets .preset').forEach(b => b.setAttribute('aria-checked', String(b.dataset.preset === cur)));
  const font = document.documentElement.dataset.font || '';
  document.querySelectorAll('#font-switch button').forEach(b => { b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(b.dataset.font === font)); });
  const val = { work: state.workMode, tools: state.toolMode, agents: state.showAgents ? 'show' : 'hide', panel: document.documentElement.dataset.panel || 'center' };
  document.querySelectorAll('#settings .seg[data-opt]').forEach(seg => seg.querySelectorAll('button').forEach(b => {
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(b.dataset.v === val[seg.dataset.opt]));
  }));
}

function showTab(name) {
  document.querySelectorAll('#settings .tab').forEach(t => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
  document.querySelectorAll('#settings .tabpanel').forEach(p => { p.hidden = p.dataset.panel !== name; });
  store.set('settingsTab', name);
  // The address bar carries the open tab (?settings=daemon), so the page as it stands is a permalink.
  const url = new URL(location.href);
  if (url.searchParams.get('settings') !== name) { url.searchParams.set('settings', name); history.replaceState(history.state, '', url); }
  if (name === 'work-orders') loadWorkOrders();
  if (name === 'daemon') loadDaemonSettings();
}

const SETTINGS_TABS = ['appearance', 'conversation', 'daemon', 'work-orders', 'about'];
function openSettings(tab) {
  $('#keys-help').hidden = true;
  $('#settings').hidden = false;
  syncSettings();
  const saved = store.get('settingsTab', 'appearance');
  showTab(SETTINGS_TABS.includes(tab) ? tab : SETTINGS_TABS.includes(saved) ? saved : 'appearance');
  $('#settings .tab[aria-selected="true"]')?.focus({ focusVisible: false });
}

function closeSettings() {
  $('#settings').hidden = true;
  const url = new URL(location.href);
  if (url.searchParams.has('settings')) { url.searchParams.delete('settings'); history.replaceState(history.state, '', url); }
}
function openKeys() { closeSettings(); $('#keys-help').hidden = false; $('#keys-close').focus({ focusVisible: false }); }
function closeKeys() { $('#keys-help').hidden = true; }

const FONTS = ['inter', 'plex', 'figtree'];
function setFont(f) {
  if (FONTS.includes(f)) document.documentElement.dataset.font = f; else delete document.documentElement.dataset.font;
  store.set('font', FONTS.includes(f) ? f : null);
  syncSettings();
}

// ---------- keyboard ----------
const chord = makeChords({
  'g p': () => { if (location.pathname !== '/projects') history.pushState({}, '', '/projects'); route(); },
  'g o': () => { if (!location.pathname.startsWith('/org')) history.pushState({}, '', '/org'); route(); },
  'g d': () => { if (location.pathname !== '/deploy') history.pushState({}, '', '/deploy'); route(); },
  'g s': () => { resetSchedules(); if (location.pathname + location.search !== '/schedules') history.pushState({}, '', '/schedules'); route(); },
});
document.addEventListener('keydown', e => {
  const inSearch = document.activeElement === $('#q');
  const settingsOpen = !$('#settings').hidden;
  if (!$('#keys-help').hidden) {
    if (e.key === 'Escape' || e.key === '?') { e.preventDefault(); closeKeys(); }
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); $('#q').focus(); $('#q').select(); return; }
  if (e.key === 'Escape') {
    if ((state.view === 'backlog' || state.view === 'deploy' || state.view === 'schedules') && !settingsOpen && (closeDrawer() || closeScheduleReport())) return;
    if (document.querySelector('.lightbox')) { document.querySelector('.lightbox').remove(); return; }
    if (settingsOpen) { closeSettings(); return; }
    if (state.infoOpen) { toggleInfo(false); return; }
    if (inSearch) { if ($('#q').value) { $('#q').value = ''; applyFilter(); } else $('#q').blur(); return; }
    return;
  }
  if (settingsOpen) {
    if (e.target.closest('input, textarea')) return;
    if (['1', '2', '3', '4', '5'].includes(e.key)) { e.preventDefault(); showTab(SETTINGS_TABS[Number(e.key) - 1]); }
    return;
  }
  if (inSearch) {
    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) { e.preventDefault(); moveCursor(1); }
    else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) { e.preventDefault(); moveCursor(-1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const exact = state.ticketHits?.find(x => x.exact && x.key.toLowerCase() === $('#q').value.trim().toLowerCase());
      if (exact) { openTicket(exact); $('#q').blur(); return; }
      const s = state.filtered[state.cursor]; if (s) { openSession(s.id); $('#q').blur(); }
    }
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest('input, textarea')) return;
  // A focused control keeps Enter / Space for its own activation. Session list rows are links
  // too, but there Enter still opens the cursor row and Space still scrolls the conversation.
  if (e.key === 'Enter' || e.key === ' ') {
    const ctl = e.target.closest('button, a, summary, [role=button]');
    if (ctl && !ctl.matches('#list a.item')) return;
  }
  const convo = $('#convo');
  const keys = {
    '/': () => { const box = state.view === 'artifacts' ? $('#bq') : state.view === 'backlog' ? ($('#blq') || $('#q')) : $('#q'); box.focus(); box.select(); },
    '?': () => openKeys(),
    ',': () => openSettings(),
    P: () => { const path = state.view === 'artifacts' ? '/catchup' : '/artifacts'; history.pushState({}, '', path); route(); },
    B: () => { const path = state.view === 'backlog' ? '/catchup' : '/projects'; history.pushState({}, '', path); route(); },
    f: () => togglePin(),
    j: () => moveCursor(1),
    k: () => moveCursor(-1),
    ArrowDown: () => convo.scrollBy({ top: 80 }),
    ArrowUp: () => convo.scrollBy({ top: -80 }),
    PageDown: () => convo.scrollBy({ top: convo.clientHeight * 0.85 }),
    PageUp: () => convo.scrollBy({ top: -convo.clientHeight * 0.85 }),
    Home: () => convo.scrollTo({ top: 0 }),
    End: () => convo.scrollTo({ top: convo.scrollHeight }),
    Enter: () => { const s = state.filtered[state.cursor]; if (s) openSession(s.id); },
    o: reopen,
    r: () => { if (state.activeId) $('#compose').focus(); },
    c: () => state.active && copy(state.active.meta.resumeCommand, t('resume command')),
    y: () => state.activeId && copy(`${location.origin}/s/${state.activeId}`, t('permalink')),
    i: () => { if (!state.active) return; if (!state.infoOpen) state.infoTab = 'general'; toggleInfo(); },
    t: toggleTools,
    w: toggleWork,
    a: toggleAgents,
    n: () => jumpPrompt(1),
    p: () => jumpPrompt(-1),
    g: () => convo.scrollTo({ top: 0 }),
    G: () => convo.scrollTo({ top: convo.scrollHeight }),
    ' ': () => convo.scrollBy({ top: (e.shiftKey ? -1 : 1) * convo.clientHeight * 0.85 }),
    '[': () => setCollapsed(!document.querySelector('.app').classList.contains('collapsed')),
  };
  const seq = chord(e.key);
  if (seq) { e.preventDefault(); seq(); return; }
  const fn = keys[e.key];
  if (fn) { e.preventDefault(); fn(); }
});

// ---------- wiring ----------
applyStatic();
document.querySelectorAll('#lang-switch button').forEach(b => {
  b.setAttribute('role', 'radio');
  b.setAttribute('aria-checked', String(b.dataset.lang === lang));
  b.addEventListener('click', () => { if (b.dataset.lang !== lang) setLang(b.dataset.lang); });
});
$('#q').addEventListener('input', () => {
  applyFilter();
  const q = $('#q').value.trim();
  const url = new URL(location.href);
  if (q) url.searchParams.set('q', q); else url.searchParams.delete('q');
  history.replaceState({}, '', url);
});
function setMineOnly(on) { state.mineOnly = on; store.set('mineOnly', on); $('#f-kind').setAttribute('aria-pressed', String(on)); }
setMineOnly(state.mineOnly);
$('#f-kind').addEventListener('click', () => { setMineOnly(!state.mineOnly); applyFilter(); });
$('#f-source').value = state.source;
$('#f-source').addEventListener('change', e => { state.source = e.target.value; store.set('source', state.source); applyFilter(); });
$('#help-btn').addEventListener('click', () => openKeys());
$('#b-settings').addEventListener('click', () => openSettings());
// The sidebar folds to a strip: the logo, one icon per view with its count in the corner, and settings.
// A click on a view icon goes there; a click anywhere else on the strip opens the sidebar again.
function setCollapsed(on) {
  document.querySelector('.app').classList.toggle('collapsed', on);
  store.set('sidebarCollapsed', on);
  $('#sidebar').title = on ? t('Show the sidebar ([)') : '';
  // Folded, each icon names its view (the label is hidden); open, the label says it.
  document.querySelectorAll('.views .view-tab').forEach(v => { if (on) v.title = v.querySelector('span:not(.view-count)')?.textContent || ''; else v.removeAttribute('title'); });
}
setCollapsed(store.get('sidebarCollapsed', false));
$('#b-collapse').addEventListener('click', e => { e.stopPropagation(); setCollapsed(true); });
$('#sidebar').addEventListener('click', e => {
  if (!document.querySelector('.app').classList.contains('collapsed')) return;
  if (e.target.closest('.view-tab, #b-settings')) return;
  e.preventDefault(); e.stopPropagation();
  setCollapsed(false);
}, true);
$('#home').addEventListener('click', e => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  if (location.pathname !== '/') history.pushState({}, '', '/' + location.search);
  route();
});
$('#catchup-link').addEventListener('click', e => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  if (location.pathname !== '/catchup') history.pushState({}, '', '/catchup');
  route();
});
$('#settings-close').addEventListener('click', closeSettings);
$('#settings-link').addEventListener('click', () => {
  const tab = $('#settings .tab[aria-selected="true"]')?.dataset.tab || 'appearance';
  copy(`${location.origin}/settings/${tab}`, t('settings link'));
});
$('#keys-close').addEventListener('click', closeKeys);
$('#keys-help').addEventListener('click', e => { if (e.target.id === 'keys-help') closeKeys(); });
document.querySelectorAll('#font-switch button').forEach(b => b.addEventListener('click', () => setFont(b.dataset.font)));
// Links elsewhere in the app (the cog by the daemon on Projects) ask for a tab with a chito:settings event.
document.addEventListener('chito:settings', e => openSettings(e.detail));
// Back/forward replaces the URL; while the panel is open, put its tab back so the address stays a permalink.
window.addEventListener('popstate', () => {
  if ($('#settings').hidden) return;
  const tab = $('#settings .tab[aria-selected="true"]')?.dataset.tab;
  const url = new URL(location.href);
  if (tab && url.searchParams.get('settings') !== tab) { url.searchParams.set('settings', tab); history.replaceState(history.state, '', url); }
});
$('#settings').addEventListener('click', e => { if (e.target.id === 'settings') closeSettings(); });
document.querySelectorAll('#settings .tab').forEach(t => t.addEventListener('click', () => showTab(t.dataset.tab)));
renderPresets();
document.querySelectorAll('#settings .seg').forEach(seg => seg.addEventListener('click', e => {
  const v = e.target.closest('button')?.dataset.v;
  if (!v) return;
  const opt = seg.dataset.opt;
  if (opt === 'work' && state.workMode !== v) toggleWork();
  if (opt === 'tools') setToolMode(v);
  if (opt === 'agents' && state.showAgents !== (v === 'show')) toggleAgents();
  if (opt === 'panel') { if (v === 'side') document.documentElement.dataset.panel = 'side'; else delete document.documentElement.dataset.panel; store.set('ticketPanel', v); }
  syncSettings();
}));
$('#b-info').addEventListener('click', () => { if (!state.infoOpen) state.infoTab = 'general'; toggleInfo(); });
$('#b-tools').addEventListener('click', toggleTools);
updateToolsButton();
$('#b-work').addEventListener('click', toggleWork);
const qTheme = new URL(location.href).searchParams.get('theme');
if (qTheme && PRESETS.some(p => p.id === qTheme)) document.documentElement.dataset.theme = qTheme;
updateWorkButton();
$('#b-open').addEventListener('click', reopen);
$('#b-pin').addEventListener('click', () => togglePin());
initDeploy({ toast, fmtRelAgo, fmtDateTime, navigate: p => { history.pushState({}, '', p); route(); } });
initSchedules({ toast, navigate: p => { history.pushState({}, '', p); route(); } });
initBacklog({ navigate: p => { history.pushState({}, '', p); route(); }, openSession: id => openSession(id), toast, fmtRel: fmtRelShow, fmtRelAgo, fmtDateTime, getPr: url => state.prMap.get(url)?.gh || null });
$('#b-copy').addEventListener('click', () => state.active && copy(state.active.meta.resumeCommand, t('resume command')));
$('#b-link').addEventListener('click', () => copy(`${location.origin}/s/${state.activeId}`, t('permalink')));
document.addEventListener('click', e => {
  if (state.infoOpen && !e.target.closest('#info') && !e.target.closest('#b-info')) toggleInfo(false);
});
// Arti doc links open the full view (?v=full, CHITO-51), wherever they were rendered (ticket bodies, results, docs):
// fixed as soon as the pointer or focus reaches the link, so the status bar, copy-link and middle-click get it too.
const artiFullHref = e => {
  const a = e.target.closest?.('a[href]');
  if (a && /arti\./.test(a.hostname)) { const h = artiFull(a.href); if (h !== a.href) a.href = h; }
};
for (const ev of ['mouseover', 'focusin', 'mousedown', 'contextmenu']) document.addEventListener(ev, artiFullHref, true);
// Any link off chito (arti, GitHub, …) opens in a new tab, wherever it was rendered.
document.addEventListener('click', e => {
  artiFullHref(e);
  const a = e.target.closest?.('a[href]');
  if (a && /^https?:$/.test(a.protocol) && a.origin !== location.origin && !a.target) { a.target = '_blank'; a.rel = 'noopener'; }
}, true);

function route() {
  // chito lands on Projects; the Catch up page (unread sessions) lives at /catchup.
  if (location.pathname === '/') history.replaceState({}, '', '/projects' + location.search);
  const m = location.pathname.match(/^\/s\/([0-9a-f-]{36})/i);
  const artifacts = location.pathname === '/artifacts';
  const backlog = !!parseBacklogPath(location.pathname);
  const deploy = location.pathname === '/deploy';
  const schedules = isSchedulesPath(location.pathname);
  setView(artifacts ? 'artifacts' : backlog ? 'backlog' : deploy ? 'deploy' : schedules ? 'schedules' : 'sessions');
  if (m) {
    if (m[1] !== state.activeId) openSession(m[1], { push: false });
    else if (location.hash) { const t = document.getElementById(location.hash.slice(1)); if (t) scrollWithin($('#convo'), t); }
  } else {
    state.activeId = null; state.active = null;
    document.querySelectorAll('#list .item.active').forEach(n => n.classList.remove('active'));
    document.body.classList.remove('has-session');
    $('#thread').textContent = '';
    setHeader(null);
    if (!artifacts && !backlog && !deploy && !schedules) { document.title = 'chito'; renderLanding(); }
  }
}
window.addEventListener('popstate', route);
setOrgRenderer({ renderItem });   // the Org page's chat pane renders a bot's conversation like the session viewer

const initialQ = new URL(location.href).searchParams.get('q');
if (initialQ) $('#q').value = initialQ;
// The Projects (also /), Deployment and Schedules pages load their own data, so they render without waiting for the
// session list; the session pages and Catch up need the list first.
const ownData = location.pathname === '/' || !!parseBacklogPath(location.pathname) || location.pathname === '/deploy' || isSchedulesPath(location.pathname);   // / lands on Projects
const listLoaded = loadList();
if (ownData) route();
await listLoaded;
if (!ownData) route();
{ const st = new URL(location.href).searchParams.get('settings'); if (st) openSettings(st); }
if (state.activeId) {
  const i = state.filtered.findIndex(s => s.id === state.activeId);
  if (i >= 0) { state.cursor = i; renderList(!!$('#q').value.trim()); }
}
setInterval(() => { if (!document.hidden) loadList(); }, 15000);
loadPrs();
setInterval(() => { if (!document.hidden) loadPrs(); }, 60000);
