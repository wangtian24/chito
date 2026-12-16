// Teams: the board's team grouping (a header per team over its projects, desk first; Unowned last), the Teams page
// (/teams: a card per team) and a team's page (/teams/KEY). Rendered inside the Projects view, so the ticket panel,
// polling and actions are the board's own. Team data comes from /api/teams (lib/teams.js, bl team ... --json);
// tickets, milestones and memo notes come from the board's /api/backlog. backlog.js hands over its helpers with setTeamsKit.
import { t as tr, tp as trp } from '/i18n.js';
import { parseOrgPath, renderOrg, headSection, headOf, refreshBots } from '/org.js';
import { teamLook, iconEl } from '/team-icons.js';
import { orderKeys, moveToTop } from '/team-order.js';

let K = null;   // the board's helpers (see setTeamsKit in backlog.js)
export function setTeamsKit(kit) { K = kit; }
// Projects and Org (with the team pages under it) share the board's view; the nav marks whichever the path is on
// (a tab's data-path is its prefixes, space-separated).
export function syncTeamsNav() {
  if (document.getElementById('backlog')?.hidden) return;
  const tabs = [...document.querySelectorAll('.views .view-tab[data-view="backlog"]')];
  const under = (p, pre) => p === pre || p.startsWith(pre + '/');
  const on = tabs.find(a => a.dataset.path?.split(' ').some(pre => under(location.pathname, pre))) || tabs.find(a => !a.dataset.path);
  tabs.forEach(a => { if (a === on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
}

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const teamPath = key => `/teams/${encodeURIComponent(key)}`;
export const isTeamsPath = p => /^\/teams(\/[^/]+)?\/?$/.test(p);
export function parseTeamsPath(p) {
  const org = parseOrgPath(p);   // /org and /org/NAME (public/org.js) render here too
  if (org) return org;
  const m = p.match(/^\/teams(?:\/([^/]+))?\/?$/);
  if (!m) return null;
  return m[1] ? { team: decodeURIComponent(m[1]).toUpperCase() } : parseOrgPath('/org');   // the team list is the Org page now
}

// ---- data: /api/teams (every team) and /api/teams/KEY (one team's memo); refreshed at most every 10 s, re-rendering
// only when the answer changed ----
const tm = { list: null, listText: '', listAt: 0, listLoading: null, detail: new Map() };
async function fetchText(url) { const r = await fetch(url, { cache: 'no-store' }); if (!r.ok && r.status !== 404) throw new Error(`HTTP ${r.status}`); return r.status === 404 ? null : r.text(); }
export function teamsData() {
  if (!tm.listLoading && Date.now() - tm.listAt > 10000) {
    tm.listLoading = fetchText('/api/teams').then(txt => {
      tm.listAt = Date.now();
      if (txt && txt !== tm.listText) { tm.listText = txt; tm.list = JSON.parse(txt); K?.rerender(); }
    }).catch(() => { tm.listAt = Date.now(); }).finally(() => { tm.listLoading = null; });
  }
  return tm.list;
}
export function refreshTeams() { tm.listAt = 0; tm.detail.clear(); refreshBots(); }
function teamDetail(key) {
  let d = tm.detail.get(key);
  if (!d) { d = { at: 0, text: '', value: undefined, loading: null }; tm.detail.set(key, d); }
  if (!d.loading && Date.now() - d.at > 10000) {
    d.loading = fetchText(`/api/teams/${encodeURIComponent(key)}`).then(txt => {
      d.at = Date.now();
      const v = txt ? JSON.parse(txt) : null;
      if ((txt || '') !== d.text || d.value === undefined) { d.text = txt || ''; d.value = v; K?.rerender(); }
    }).catch(() => { d.at = Date.now(); if (d.value === undefined) { d.value = null; K?.rerender(); } }).finally(() => { d.loading = null; });
  }
  return d.value;
}

// ---- shared pieces ----
const deskFirst = (a, b) => (b.desk ? 1 : 0) - (a.desk ? 1 : 0);
const humanWaiting = tks => tks.filter(t => t.state === 'todo' && t.assignee === 'human' && !K.isBlocked(t) && !K.handling(t) && !K.parked(t));   // answered ones are in hand
const fmtNum = v => (typeof v === 'number' ? (Math.abs(v) >= 1000 ? v.toLocaleString() : String(Math.round(v * 100) / 100)) : String(v));
// A number tile: its last value and the change vs 7 days ago, green when it moved the good way; n/a when the pulse has none.
function tile(x, small = false) {
  const b = el('div', `tm-tile${small ? ' small' : ''}${x.value == null ? ' na' : ''}`);
  b.append(el('span', 'tm-tile-name', x.name), el('span', 'num tm-tile-val', x.value == null ? tr('n/a') : fmtNum(x.value)));
  if (x.value != null && x.delta != null) {
    const n = typeof x.delta === 'number' ? x.delta : parseFloat(x.delta);
    const dir = !n || Number.isNaN(n) ? 0 : n > 0 ? 1 : -1;
    const good = dir === 0 ? '' : (dir > 0) === (x.good !== 'down') ? ' good' : ' bad';
    const d = el('span', `num tm-tile-delta${good}`, `${dir > 0 ? '▲' : dir < 0 ? '▼' : '·'} ${typeof x.delta === 'number' && x.delta > 0 ? '+' : ''}${fmtNum(x.delta)}`);
    d.title = tr('Change vs 7 days ago');
    b.append(d);
  }
  return b;
}
export function tiles(list, small = false) {
  const w = el('div', `tm-tiles${small ? ' small' : ''}`);
  for (const x of list || []) w.append(tile(x, small));
  return w;
}
// Where the numbers come from: the team's own report (source) when it has one, else the pulse.
function pulseLink(pulse, source) {
  const own = !!source?.at;
  if (own) pulse = source;
  if (!pulse?.at) return el('span', 'tm-pulse none', tr('no pulse numbers yet'));
  const when = K.ctx.fmtRel(pulse.at);
  const a = el(pulse.url ? 'a' : 'span', 'tm-pulse', own ? tr('from its report {time} ↗', { time: when }) : tr('from pulse {time} ↗', { time: when }));
  if (pulse.url) { a.href = pulse.url; a.target = '_blank'; a.rel = 'noopener'; }
  a.title = K.ctx.fmtDateTime(pulse.at);
  return a;
}

// A team's icon (public/team-icons.js), or null when the key names no team; size in px.
export function teamIcon(key, size = 22) {
  const teams = teamsData()?.teams || [];
  if (!key || !teams.some(t => t.key === key)) return null;
  return iconEl(teamLook(key, teams), size);
}
export const teamHue = key => teamLook(key, teamsData()?.teams || []).hue;

// ---- board grouping ----
// Projects in team groups: each team's (desk first, else in the order given), then projects in no team, then the
// unowned ones (no team, in a team's repo). null when there are no teams: the board stays as it was.
export function teamGroups(projects) {
  const d = teamsData();
  if (!d || !d.teams?.length) return null;
  const known = new Map(d.teams.map(t => [t.key, t]));
  const unowned = new Set(d.unowned || []);
  const out = d.teams.map(t => ({ kind: 'team', team: t, projects: projects.filter(p => p.team === t.key).sort(deskFirst) }))
    .filter(g => g.projects.length);
  const rank = new Map(orderKeys(out.map(g => g.team.key), teamOrder(d)).map((k, i) => [k, i]));   // the saved order (Move to top)
  out.sort((a, b) => rank.get(a.team.key) - rank.get(b.team.key));
  if (out[0]) out[0].top = true;
  out.push({ kind: 'other', projects: projects.filter(p => !known.has(p.team) && !unowned.has(p.key)) });
  out.push({ kind: 'unowned', projects: projects.filter(p => !known.has(p.team) && unowned.has(p.key)) });
  return out.filter(g => g.projects.length);
}
// A group's header row on the board: the team's name (to its page), small tiles and what waits on you; or No team / Unowned.
export function groupHead(g) {
  const h = el('div', `tm-ghead tm-g-${g.kind}`);
  if (g.kind === 'team') {
    const t = g.team;
    const keys = new Set(K.data().projects.filter(p => p.team === t.key).map(p => p.key));
    const n = humanWaiting(K.data().tickets.filter(x => keys.has(x.project))).length;
    h.style.setProperty('--tm-hue', String(teamHue(t.key)));
    const name = K.linkTo(el('a', 'tm-ghead-name'), teamPath(t.key));
    name.append(teamIcon(t.key, 28), el('span', 'tm-ghead-label', t.name), el('span', 'num tm-ghead-key', t.key));
    h.append(name, tiles(t.tiles, true));
    const w = el('span', `tm-wait${n ? ' on' : ''}`, n ? trp(n, '{n} waiting on you', '{n} waiting on you') : tr('nothing waiting on you'));
    h.append(w, K.linkTo(el('a', 'tm-ghead-link', tr('Team page →')), teamPath(t.key)));
    h.dataset.team = t.key;
    if (!g.top) h.append(topBtn(t.key));
    if (moved.key === t.key) h.classList.add('tm-moved');
  } else if (g.kind === 'unowned') {
    h.append(el('span', 'tm-ghead-name', tr('Unowned')));
    const why = el('span', 'tm-ghead-why', tr("In a team's repo but no team: bl project set KEY team=TEAM"));
    h.append(why);
  } else h.append(el('span', 'tm-ghead-name muted', tr('No team')));
  return h;
}

// Move to top (CHITO-50): this team's section goes first, the others keep their order. Saved in bl's global settings
// (board_team_order), applied here at once; the page stays where it is and the moved header flashes.
const moved = { key: null };
// The order just picked, used until /api/teams answers with it (an answer already on its way has the old one) or 30 s pass.
let pending = null;   // { order, at }
const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((k, i) => k === b[i]);
function teamOrder(d) {
  if (pending && (same(d.order, pending.order) || Date.now() - pending.at > 30000)) pending = null;
  return pending ? pending.order : d.order;
}
const TOP_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4.5h14M12 20V9M7 14l5-5 5 5"/></svg>';
function topBtn(key) {
  const b = el('button', 'tm-ghead-top');
  b.type = 'button'; b.title = tr('Move to top'); b.setAttribute('aria-label', tr('Move to top'));
  b.innerHTML = TOP_ICON;
  b.addEventListener('click', async e => {
    e.preventDefault(); e.stopPropagation();
    const d = tm.list; if (!d) return;
    const order = moveToTop(d.teams.map(t => t.key), teamOrder(d), key);
    const mine = pending = { order, at: Date.now() }; moved.key = key;
    K.rerender();   // the board re-renders in place, so the page stays where it is
    setTimeout(() => { if (moved.key !== key) return; moved.key = null; document.querySelector(`.tm-ghead[data-team="${CSS.escape(key)}"]`)?.classList.remove('tm-moved'); }, 1600);
    try {
      const r = await fetch('/api/teams/order', { method: 'POST', headers: { 'content-type': 'application/json', 'x-chito': '1' }, body: JSON.stringify({ order }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
      tm.listAt = 0;   // ask /api/teams again soon; pending holds the order until it answers with it
    } catch (err) { if (pending === mine) pending = null; K.rerender(); K.ctx?.toast?.(tr('Could not save the order: {error}', { error: err.message })); }
  });
  return b;
}

// ---- /org (public/org.js) and /teams/KEY; /teams alone is the Org page ----
export function renderTeamsRoute(root, route) {
  if (route.org) return renderOrg(root, route, { ...K, tiles, teamsData });
  return renderTeam(root, route.team);
}

const WEEK = 7 * 864e5;
const recent = iso => !!iso && Date.now() - new Date(iso).getTime() < WEEK;
function section(cls, title, count) {
  const s = el('section', `tm-sec ${cls}`);
  const h = el('h2', 'bl-h2', title); if (count != null) h.append(el('span', 'bl-h2-count', ` ${count}`));
  s.append(h);
  return s;
}

function renderTeam(root, key) {
  const d = K.data();
  const list = teamsData();
  const det = teamDetail(key);
  const t = list?.teams?.find(x => x.key === key) || (det ? { ...det, name: det.name, tiles: det.tiles } : null);
  const back = K.linkTo(el('a', 'bl-back', tr('← Org')), '/org');
  root.append(back);
  if (!t) { root.append(el('div', 'prs-empty', list || det === null ? tr('No team {key}.', { key }) : tr('Loading…'))); return; }
  document.title = `${t.name} · ${tr('Org')} · chito`;
  const projects = d.projects.filter(p => p.team === key).sort((a, b) => deskFirst(a, b) || a.key.localeCompare(b.key));
  const keys = new Set(projects.map(p => p.key));
  const tks = d.tickets.filter(x => keys.has(x.project));

  // 1. header: name, charter, desk, head slot, tiles
  const sub = [];
  if (t.desk) { const a = K.linkTo(el('a', null, tr('desk {key}', { key: t.desk })), `/projects/${encodeURIComponent(t.desk)}`); sub.push(a); }
  const head = headOf(K, key);
  if (head) sub.push(K.linkTo(el('a', 'tm-head-slot', tr('Head: {name}', { name: head })), `/org/${encodeURIComponent(head)}`));
  else sub.push(el('span', 'tm-head-slot', head === null ? tr('Head: none yet') : tr('Head: …')));
  const hd = K.head(t.name, sub);
  const ic = teamIcon(key, 30); const h1 = hd.querySelector('h1');
  if (ic && h1) { h1.classList.add('tm-h1'); h1.style.setProperty('--tm-hue', String(teamHue(key))); h1.prepend(ic); }
  root.append(hd);
  const charter = (det?.charter ?? t.charter ?? '').trim();
  if (charter) {
    const lines = charter.split('\n');
    if (lines.length > 1 || charter.length > 160) {
      const c = el('details', 'tm-charter');
      const s = el('summary', null, lines[0].length > 160 ? lines[0].slice(0, 160) + '…' : lines[0]);
      c.append(s, K.md(charter));
      root.append(c);
    } else root.append(el('p', 'tm-charter', charter));
  }
  const tl = el('div', 'tm-tilebar');
  tl.append(tiles(det?.tiles || t.tiles), pulseLink(det?.pulse ?? list?.pulse, det?.source ?? t.source));
  root.append(tl);

  // 2. waiting on you: unblocked human tickets across the team, with the board's Answer / Open buttons and the TL;DR
  const waiting = humanWaiting(tks).sort((a, b) => a.priority - b.priority || a.id - b.id);
  const wbox = el('div', `bl-needs tm-needs${waiting.length ? '' : ' clear'}`);
  const wh = el('div', 'bl-needs-head'); wh.append(el('b', null, tr('Waiting on you')), el('span', 'num', String(waiting.length)));
  wbox.append(wh);
  for (const x of waiting) {
    const row = K.needRow(x); row.append(el('span'));
    const tl2 = x.meta?.tldr?.text;
    if (tl2) row.append(el('div', 'tm-tldr', tl2.length > 400 ? tl2.slice(0, 400) + '…' : tl2));
    wbox.append(row);
  }
  if (!waiting.length) wbox.append(el('div', 'bl-needs-row bl-needs-none', tr('Nothing waiting on you.')));
  K.setNeedsOrder(waiting);
  root.append(wbox);

  const grid = el('div', 'tm-grid');
  // 3. projects: desk first; finished and archived fold under 'show finished'
  const ps = section('tm-projects', tr('Projects'), projects.length);
  const live = projects.filter(p => !['done', 'archived'].includes(p.status)), fin = projects.filter(p => ['done', 'archived'].includes(p.status));
  const prow = p => {
    const ptk = tks.filter(x => x.project === p.key);
    const r = el('div', 'tm-prow');
    const name = K.linkTo(el('a', 'tm-prow-name'), `/projects/${encodeURIComponent(p.key)}`);
    name.append(el('span', 'num', p.key), el('span', null, p.name));
    if (p.desk) name.append(el('span', 'tm-desk', tr('desk')));
    r.append(name, K.progress(ptk));
    const facts = el('div', 'tm-prow-facts');
    const run = ptk.filter(x => x.state === 'in_progress').length, failed = ptk.filter(x => x.state === 'failed').length;
    if (run) facts.append(el('span', 'tm-run', tr('{n} running', { n: run })));
    if (failed) facts.append(el('span', 'bad', tr('{n} failed', { n: failed })));
    if (p.status !== 'executing') facts.append(el('span', 'muted', K.PSTATE[p.status] || p.status));
    const nm = K.nextMilestone(p);
    if (nm) facts.append(el('span', 'tm-next', tr('next: {title}', { title: nm.title })));
    r.append(facts);
    return r;
  };
  for (const p of live) ps.append(prow(p));
  if (!live.length) ps.append(el('div', 'prs-empty', tr('No open projects.')));
  if (fin.length) { const f = el('details', 'tm-fold'); f.append(el('summary', null, tr('Show finished ({n})', { n: fin.length }))); for (const p of fin) f.append(prow(p)); ps.append(f); }

  // 4. roadmap: every team project's milestones in order; a showcased one has Accept / Reopen
  const order = new Map(projects.map((p, i) => [p.key, i]));
  const ms = (d.milestones || []).filter(m => keys.has(m.project) && m.status !== 'canceled').sort((a, b) => order.get(a.project) - order.get(b.project) || a.seq - b.seq);
  const openMs = ms.filter(m => m.status !== 'accepted'), doneMs = ms.filter(m => m.status === 'accepted');
  const rs = section('tm-roadmap', tr('Roadmap'), openMs.length);
  const mrow = m => {
    const r = el('div', `tm-ms ms-${m.status}`);
    const top = el('div', 'tm-ms-top');
    const name = K.linkTo(el('a', 'tm-ms-title'), `/projects/${encodeURIComponent(m.project)}`);
    name.append(el('span', 'num', m.key), el('span', null, m.title));
    top.append(name, el('span', `bl-ms-state ms-${m.status}`, K.MS_LABEL[m.status] || m.status));
    if (m.due) top.append(el('span', 'tm-due', tr('due {date}', { date: m.due })));
    r.append(top, K.progress(K.msTickets(m)));
    if (m.status === 'showcased') r.append(K.msActions(m));
    return r;
  };
  for (const m of openMs) rs.append(mrow(m));
  if (!openMs.length) rs.append(el('div', 'prs-empty', tr('No open milestones.')));
  if (doneMs.length) { const f = el('details', 'tm-fold'); f.append(el('summary', null, tr('Show accepted ({n})', { n: doneMs.length }))); for (const m of doneMs) f.append(mrow(m)); rs.append(f); }

  // 5. this week: shipped (with its PR or arti link) and failed, last 7 days
  const shipped = tks.filter(x => x.state === 'done' && recent(x.finished)).sort((a, b) => (b.finished || '').localeCompare(a.finished || ''));
  const failed = tks.filter(x => x.state === 'failed' && recent(x.updated)).sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));
  const ws = section('tm-week', tr('This week'), null);
  ws.querySelector('h2').append(el('span', 'bl-h2-count', ` ${tr('{a} shipped · {b} failed', { a: shipped.length, b: failed.length })}`));
  const wrow = x => {
    const r = K.linkTo(el('a', `tm-wrow st-${x.state}`), K.openPath(x));
    r.append(K.stateIcon(x.state), el('span', 'num', x.key), el('span', 'tm-wrow-title', x.title));
    const links = el('span', 'tm-wrow-links');
    links.append(...K.prChips(x, 2));
    const arti = (String(x.result || '').match(/https?:\/\/arti\.voltcouch\.com\/[^\s)\]>,'"]+/) || [])[0];
    if (arti && !(x.prs || []).length) { const a = el('a', 'tm-arti', tr('arti ↗')); a.href = arti; a.target = '_blank'; a.rel = 'noopener'; a.addEventListener('click', e => e.stopPropagation()); links.append(a); }
    const at = x.state === 'done' ? x.finished : x.updated;
    const ago = el('span', 'num tm-ago', at ? K.ctx.fmtRel(at) : ''); ago.title = at ? K.ctx.fmtDateTime(at) : '';
    r.append(links, ago);
    return r;
  };
  for (const x of failed) ws.append(wrow(x));
  for (const x of shipped.slice(0, 15)) ws.append(wrow(x));
  if (shipped.length > 15) ws.append(el('div', 'tm-more', tr('{n} more', { n: shipped.length - 15 })));
  if (!shipped.length && !failed.length) ws.append(el('div', 'prs-empty', tr('Nothing shipped or failed in the last 7 days.')));

  // 6. team memo: the desk's memory notes, which every worker in the team sees
  const mm = section('tm-memo', tr('Team memo'), null);
  const notes = (d.notes || []).filter(n => n.project === t.desk && n.kind === 'memory');
  if (!t.desk) mm.append(el('div', 'prs-empty', tr('This team has no desk.')));
  else {
    mm.append(el('p', 'tm-hint', tr('Facts and decisions every worker in the team sees (bl memo {desk}).', { desk: t.desk })));
    const ul = el('ul', 'bl-area-list');
    for (const n of notes) {
      const li = el('li');
      li.append(el('span', 'bl-area-body', n.body), el('span', 'num bl-area-meta', `${n.ticket || n.actor || ''}${n.ticket || n.actor ? ' · ' : ''}${K.ctx.fmtRel(n.created)}`));
      li.append(K.actBtn(tr('Forget'), 'note-forget', String(n.id), null, { confirm: true, title: tr('Retire this note; workers stop seeing it') }));
      ul.append(li);
    }
    if (!notes.length) mm.append(el('div', 'bl-area-empty', tr('No team memo yet.')));
    else mm.append(ul);
    const ta = el('textarea', 'tm-memo-in'); ta.rows = 2; ta.placeholder = tr('A fact or decision for the whole team');
    ta.addEventListener('keydown', e => e.stopPropagation());
    const add = el('button', 'btn primary', tr('Add to memo')); add.type = 'button';
    add.addEventListener('click', () => { if (!ta.value.trim()) return; add.disabled = true; K.act('project-memo', t.desk, ta.value); });
    const row = el('div', 'bl-instr-row'); row.append(add);
    mm.append(ta, row);
  }
  grid.append(ps, rs, ws, mm);
  root.append(grid);
  // 7. the head: its chat pane and session chain (public/org.js), once the bots have loaded
  if (head !== undefined) root.append(headSection(K, key, head));
}
