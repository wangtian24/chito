// Org page (/org, /org/NAME) and the bot chat pane (design §4, §7). You → Chief of Staff → team heads, as cards: status
// (asleep / thinking / terminal), the team's numbers, what waits on you, unread inbox, spend today. Picking a bot opens
// its chat pane: the current session's conversation (rendered by the session viewer's own renderItem), messages queued
// to a terminal session with their replies, a send box, Open in terminal, and the session chain with handoff notes.
// The team page (public/teams.js) embeds the same pane for its head. Data: /api/bots, /api/bots/NAME (lib/bots.js).
// Rendered inside the Projects view like /teams; the board's helpers come in as K (teams.js passes its kit).
import { teamLook, botLook, iconEl } from '/team-icons.js';
import { t as tr, tp as trp } from '/i18n.js';
import { briefSection } from '/brief.js';

let R = null;   // { renderItem } from app.js: the session viewer's message renderer
export function setOrgRenderer(r) { R = r; }

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
export const orgPath = (name, tab) => `/org${name ? '/' + encodeURIComponent(name) : ''}${name && tab === 'summary' ? '/summary' : ''}`;
export function parseOrgPath(p) {
  const m = p.match(/^\/org(?:\/([^/]+)(\/summary)?)?\/?$/);
  if (!m) return null;
  let bot = null;
  try { bot = m[1] ? decodeURIComponent(m[1]).toLowerCase() : null; } catch { bot = m[1].toLowerCase(); }   // a malformed %-escape: no such bot
  return { org: true, bot, tab: m[2] ? 'summary' : 'chat' };
}

// ---- data: the cards (every 10 s while shown; the board re-renders only when the answer changed) ----
const st = { text: '', value: null, at: 0, loading: null };
function botsData(K) {
  if (!st.loading && Date.now() - st.at > 10000) {
    st.loading = fetch('/api/bots', { cache: 'no-store' }).then(r => r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))).then(txt => {
      st.at = Date.now();
      if (txt !== st.text) { st.text = txt; st.value = JSON.parse(txt); redraw(K); }
    }).catch(() => { st.at = Date.now(); if (!st.value) { st.value = { error: true, bots: [], teams: [] }; K.rerender(); } }).finally(() => { st.loading = null; if (st.again) { st.again = false; botsData(K); } });
  }
  return st.value;
}
export function refreshBots() { st.at = 0; }
// The Org page's cards redraw in place (the board skips re-rendering while the chat box has focus); anything else re-renders.
let chartEl = null, chartRoute = null, sumEl = null, orgK = null, mainSel = null;   // orgK: the Org page's kit (with tiles, teamsData)
const defaultSel = d => (d.bots.find(b => b.role === 'cos') || d.bots[0])?.name || null;
function redraw(fetchK) {
  const K = (chartEl?.isConnected && orgK) || fetchK;   // a fetch started on the team page carries that page's plainer kit
  if (!chartEl?.isConnected) { K.rerender(); return; }
  // the right column shows a placeholder (loading, no bots, no such bot) or another default bot now: draw the page again
  const want = chartRoute.bot || defaultSel(st.value);
  if (!mainSel || want !== mainSel || !st.value.bots.some(b => b.name === mainSel)) { K.rerender(); return; }
  const c = buildTree(K, chartRoute); chartEl.replaceWith(c); chartEl = c;
  if (sumEl?.isConnected) { const x = buildSummary(K, chartRoute); sumEl.replaceWith(x); sumEl = x; }
}
function kickBots(K) { st.at = 0; if (st.loading) st.again = true; else botsData(K); }   // a fetch in flight may predate the change

const STATUS = { asleep: () => tr('asleep'), thinking: () => tr('thinking…'), terminal: () => tr('in a terminal') };
// A bot's error line: chito's last failed send, or (kind 'account') a session from another Claude account (CHITO-28).
function errText(e, max) {
  if (e.kind === 'account') return tr("Can't resume: {error}", { error: e.text });
  return tr('Last send failed: {error}', { error: max ? e.text.slice(-max) : e.text });
}
function statusChip(s) { const c = el('span', `org-st org-st-${s}`); c.append(el('i'), el('span', null, (STATUS[s] || (() => s))())); return c; }
const money = n => (n >= 100 ? `$${Math.round(n)}` : `$${(n || 0).toFixed(2)}`);
const title = b => (b.role === 'cos' ? tr('Chief of Staff') : tr('{team} head', { team: b.teamName || b.team || '?' }));

// A link to the session viewer (outside the board, so not K.linkTo).
function sessLink(K, cls, text, id) {
  const a = el('a', cls, text); a.href = `/s/${id}`;
  a.addEventListener('click', e => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); K.ctx.openSession(id); });
  return a;
}

async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-chito': '1' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
async function openTerminal(K, name) {
  try {
    const j = await post(`/api/bots/${encodeURIComponent(name)}/open`);
    K.ctx.toast(j.action === 'focused' ? tr('Switched to its terminal') : tr('Opened in a terminal: bl bot open {name}', { name }));
  } catch (e) { K.ctx.toast(e.message); }
}

// ---- the org tree (left): You → Chief of Staff → team heads, one row each, like a file tree ----
const tileText = b => (b.tiles || []).filter(x => x.value != null).map(x => `${x.name} ${x.value}`).join(' · ') || b.numbers || '';
function treeRow(K, { depth, last, href, name, sub, status, waiting, unread, on, empty, icon }) {
  const r = K.linkTo(el('a', `org-tr d${depth}${last ? ' last' : ''}${on ? ' on' : ''}${empty ? ' empty' : ''}`), href);
  const line = el('div', 'org-tr-line');
  if (status) { const dot = el('i', `org-dot org-st-${status}`); dot.title = (STATUS[status] || (() => status))(); line.append(dot); }
  if (icon) line.append(icon);
  line.append(el('span', 'org-tr-name', name));
  if (sub) line.append(el('span', 'num org-tr-bot', sub));
  line.append(el('span', 'org-sp'));
  if (unread) { const u = el('span', 'org-badge unread', String(unread)); u.title = trp(unread, '{n} unread', '{n} unread'); line.append(u); }
  if (waiting) { const w = el('span', 'org-badge wait', String(waiting)); w.title = trp(waiting, '{n} waiting on you', '{n} waiting on you'); line.append(w); }
  r.append(line);
  return r;
}
function buildTree(K, route) {
  const d = st.value;
  const tree = el('nav', 'org-tree');
  tree.setAttribute('aria-label', tr('Org'));
  tree.append(treeRow(K, { depth: 0, href: '/projects', name: tr('You'), waiting: d.you?.waiting }));
  const cos = d.bots.filter(b => b.role === 'cos');
  const heads = d.bots.filter(b => b.role === 'head');
  for (const b of cos) tree.append(treeRow(K, { depth: 1, last: true, href: orgPath(b.name, route.tab), name: tr('Chief of Staff'), sub: b.name, icon: iconEl(botLook(b, d.teams || []), 18), status: b.status, waiting: b.waiting, unread: b.unread, on: route.sel === b.name }));
  if (!cos.length) tree.append(treeRow(K, { depth: 1, last: true, href: '/org', name: tr('No Chief of Staff yet: bot add cos --role cos'), empty: true }));
  const kids = [...heads.map(b => ({ b })), ...(d.headless || []).map(key => ({ key }))];
  kids.forEach((k, i) => {
    const last = i === kids.length - 1;
    if (k.b) {
      const b = k.b;
      const row = treeRow(K, { depth: 2, last, href: orgPath(b.name, route.tab), name: b.teamName || b.team || b.name, sub: b.name, icon: iconEl(botLook(b, d.teams || []), 18), status: b.status, waiting: b.waiting, unread: b.unread, on: route.sel === b.name });
      row.append(el('div', 'org-tr-nums', tileText(b)));
      tree.append(row);   // the team page link is in the head above the chat
    } else {
      const t = d.teams.find(x => x.key === k.key);
      tree.append(treeRow(K, { depth: 2, last, href: `/teams/${encodeURIComponent(k.key)}`, name: t?.name || k.key, sub: tr('no head'), icon: iconEl(teamLook(k.key, d.teams || []), 18), empty: true }));
    }
  });
  return tree;
}

// ---- the Summary tab (right): a head's team, or every team for the Chief of Staff ----
function factsLine(K, b) {
  const facts = el('div', 'org-card-facts');
  facts.append(el('span', `tm-wait${b.waiting ? ' on' : ''}`, b.waiting ? trp(b.waiting, '{n} waiting on you', '{n} waiting on you') : tr('nothing waiting on you')));
  if (b.unread != null) facts.append(el('span', b.unread ? 'org-unread' : 'muted', trp(b.unread, '{n} unread', '{n} unread')));
  const sp = el('span', 'num muted', tr('{cost} today', { cost: money(b.spendToday) })); sp.title = tr('Estimated spend of its sessions today (list prices)');
  facts.append(sp, statusChip(b.status));
  return facts;
}
function buildSummary(K, route) {
  const d = st.value;
  const b = d.bots.find(x => x.name === route.sel);
  const box = el('div', 'org-sum');
  if (!b) return box;
  box.append(factsLine(K, b));
  if (b.error) box.append(el('div', 'org-card-err', errText(b.error, 200)));
  if (b.role === 'head') {
    const t = K.teamsData?.()?.teams?.find(x => x.key === b.team);
    const tl = t?.tiles?.length ? t.tiles : b.tiles;
    if (tl?.length && K.tiles) box.append(K.tiles(tl));
    else if (b.numbers) box.append(el('div', 'org-card-numbers', b.numbers));
    if (t?.charter) { const c = el('div', 'org-sum-charter'); c.append(el('b', null, tr('Charter')), K.md(t.charter)); box.append(c); }
    if (b.team) box.append(K.linkTo(el('a', 'btn', tr('Team page →')), `/teams/${encodeURIComponent(b.team)}`));
    return box;
  }
  // Chief of Staff: one row per team
  const list = el('div', 'org-sum-teams');
  for (const t of d.teams) {
    const h = d.bots.find(x => x.role === 'head' && x.team === t.key);
    const full = K.teamsData?.()?.teams?.find(x => x.key === t.key);
    const r = el('div', 'org-sum-team');
    const top = el('div', 'org-sum-team-top');
    top.append(K.linkTo(el('a', 'org-sum-team-name', t.name), `/teams/${encodeURIComponent(t.key)}`));
    if (h) top.append(statusChip(h.status));
    top.append(el('span', `tm-wait${t.waiting ? ' on' : ''}`, t.waiting ? trp(t.waiting, '{n} waiting on you', '{n} waiting on you') : tr('nothing waiting on you')));
    if (h) top.append(K.linkTo(el('a', 'org-sum-chat', tr('Chat')), orgPath(h.name)));
    r.append(top);
    const tl = full?.tiles?.length ? full.tiles : h?.tiles;
    if (tl?.some(x => x.value != null) && K.tiles) r.append(K.tiles(tl.filter(x => x.value != null), true));
    if (full?.charter) r.append(el('div', 'org-sum-team-charter', full.charter.split('\n')[0]));
    list.append(r);
  }
  if (!d.teams.length) list.append(el('div', 'prs-empty', tr('No teams yet.')));
  box.append(list);
  return box;
}

// ---- /org, /org/NAME and /org/NAME/summary: the tree and the brief on the left, the picked bot on the right ----
export function renderOrg(root, route, K) {
  document.title = `${tr('Org')} · chito`;
  const d = botsData(K);
  root.classList.add('org-wide');   // backlog.js takes it off again on any other page
  const page = el('div', 'org-page');
  root.append(page);
  const side = el('aside', 'org-side');
  const main = el('div', 'org-main');
  page.append(side, main);
  if (!d) { side.append(el('div', 'prs-empty', tr('Loading…'))); return; }
  // nothing picked: the Chief of Staff (else the first bot)
  const sel = route.bot || defaultSel(d);
  orgK = K; mainSel = null;
  chartRoute = { ...route, sel };
  chartEl = buildTree(K, chartRoute);
  side.append(chartEl);
  const br = briefSection({ md: K.md, linkTo: K.linkTo, rerender: K.rerender, empty: true });
  if (br) { br.classList.add('brief-side'); side.append(br); }
  sumEl = null;
  if (!sel) { main.append(el('div', 'prs-empty', tr('No bots yet: bot add cos --role cos'))); return; }
  const b = d.bots.find(x => x.name === sel);
  if (!b) { main.append(el('div', 'prs-empty', d.error ? tr('Loading…') : tr('No bot {name}.', { name: sel }))); return; }
  const head = el('div', 'org-main-head');
  head.append(iconEl(botLook(b, d.teams || []), 24), el('b', 'org-main-name', title(b)), el('span', 'num org-card-bot', b.name));
  if (b.team) { const tl = K.linkTo(el('a', 'org-main-team', tr('Team page →')), `/teams/${encodeURIComponent(b.team)}`); head.append(tl); }
  const tabs = el('div', 'org-tabs');
  tabs.setAttribute('role', 'tablist');
  for (const [tab, label] of [['chat', tr('Chat')], ['summary', b.role === 'cos' ? tr('Team summary') : tr('Summary')]]) {
    const a = K.linkTo(el('a', `org-tab${route.tab === tab ? ' on' : ''}`, label), orgPath(sel, tab));
    a.setAttribute('role', 'tab'); a.setAttribute('aria-selected', String(route.tab === tab));
    tabs.append(a);
  }
  head.append(tabs);
  main.append(head);
  mainSel = sel;
  if (route.tab === 'summary') { sumEl = buildSummary(K, chartRoute); main.append(sumEl); }
  else { main.append(chatPane(K, sel)); focusChat(K, panes.get(sel)); }
}

// Put the cursor in the chat box when the page opens or another bot is picked, so you can type at once, and keep it
// there across a re-render. Not on the board's timed refresh, not while you're typing in another field, and not on touch screens (it would pop the keyboard).
function focusChat(K, p) {
  if (!p?.ta) return;
  if (K.ctx?.chatHadFocus) { if (document.activeElement !== p.ta) p.ta.focus({ preventScroll: true }); return; }   // a re-render took it away
  if (K.ctx?.autoRefresh) return;
  const a = document.activeElement;
  if (a && a !== p.ta && a !== document.body && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))) return;
  if (matchMedia?.('(pointer: coarse)').matches) return;
  p.ta.focus({ preventScroll: true });
}

// ---- the chat pane: one persistent element per bot, re-attached on every board render so the draft, the scroll and the
// rendered thread survive; it polls its own data (every 3 s while a run or terminal holds the bot, else every 10 s) ----
const panes = new Map();
export function chatPane(K, name) {
  let p = panes.get(name);
  if (!p) { p = makePane(K, name); panes.set(name, p); }
  p.K = K;
  p.load();
  return p.el;
}

function makePane(K, name) {
  const p = { K, name, pending: [], data: null, sig: '', msgSig: '', chainSig: '', at: 0, loading: null, watchUntil: 0, sending: false };
  const box = el('section', 'org-pane');
  const head = el('div', 'org-pane-head');
  const hname = el('b', 'org-pane-name', name), hst = el('span'), hsess = el('span', 'org-pane-sess');
  const term = el('button', 'btn', tr('Open in terminal')); term.type = 'button';
  term.addEventListener('click', () => openTerminal(p.K, name));
  // the session chain opens in a pop-up from the header
  const chainBtn = el('button', 'org-chain-btn'); chainBtn.type = 'button'; chainBtn.hidden = true;
  const dlg = el('dialog', 'org-chain-dlg');
  const dlgHead = el('div', 'org-chain-dlg-head');
  const dlgClose = el('button', 'btn', tr('Close')); dlgClose.type = 'button';
  dlgClose.addEventListener('click', () => dlg.close());
  dlgHead.append(el('b', null, tr('Session chain')), el('span', 'org-sp'), dlgClose);
  const chain = el('div', 'org-chain');
  dlg.append(dlgHead, chain);
  dlg.addEventListener('keydown', e => e.stopPropagation());   // the board's keys stay out of the pop-up (Escape still closes it)
  dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });   // a click on the backdrop
  chainBtn.addEventListener('click', () => { if (!dlg.open) dlg.showModal(); });
  chain.addEventListener('click', e => { if (e.target.closest('a')) dlg.close(); });   // a session link leaves the page
  head.append(hname, hst, hsess, chainBtn, el('span', 'org-sp'), term, dlg);
  const convo = el('div', 'org-convo');
  const thread = el('div', 'org-thread'); thread.dataset.tools = 'count'; thread.dataset.work = 'hide';
  const echo = el('div', 'org-thread org-echo');   // what you just sent, until the session's transcript has it
  const waitBox = el('div', 'org-thread org-echo org-queue');   // messages waiting for the bot's next turn, or steering this one (CHITO-45)
  convo.append(thread, echo, waitBox);
  const msgs = el('div', 'msg-thread org-msgs'); msgs.hidden = true;
  const err = el('div', 'org-err'); err.hidden = true;
  const state = el('div', 'org-state muted');
  const form = el('form', 'org-composer');
  const ta = el('textarea', 'org-chat-in'); ta.rows = 2; ta.placeholder = tr('Message {name}… (Enter sends, Shift+Enter for a new line)', { name });
  // the box grows with the draft (no scrollbar) up to 12 lines, then scrolls; back to 2 lines once sent
  const fit = () => {
    ta.style.height = 'auto';
    const max = parseFloat(getComputedStyle(ta).lineHeight) * 12 + 16;
    ta.style.height = `${Math.min(ta.scrollHeight + 2, max)}px`;
    ta.style.overflowY = ta.scrollHeight + 2 > max ? 'auto' : 'hidden';
  };
  ta.addEventListener('input', fit);
  ta.addEventListener('keydown', e => {
    e.stopPropagation();   // the board's keys stay out of the draft
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      // Cmd/Ctrl+Enter steers a running turn; otherwise (and when nothing runs) it is a plain send
      p.steerNext = (e.metaKey || e.ctrlKey) && p.data?.bot.status === 'thinking';
      form.requestSubmit();
    }
  });
  const sendBtn = el('button', 'btn primary', tr('Send')); sendBtn.type = 'submit';
  sendBtn.title = tr('Enter. While it is thinking, the message waits and goes as its next turn.');
  const steerBtn = el('button', 'btn org-steer', tr('Steer')); steerBtn.type = 'button'; steerBtn.hidden = true;
  steerBtn.title = tr('Cmd/Ctrl+Enter. Put the message into the running turn: it gets it at its next step (the next tool call, or before it finishes).');
  steerBtn.addEventListener('click', () => { p.steerNext = true; form.requestSubmit(); });
  const btns = el('div', 'org-send-btns');
  btns.append(sendBtn, steerBtn);
  form.append(ta, btns);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const steer = !!p.steerNext; p.steerNext = false;
    const text = ta.value.trim();
    if (!text || p.sending) return;
    p.sending = true; sendBtn.disabled = true; steerBtn.disabled = true;
    ta.value = ''; fit();
    const mine = { text, at: Date.now(), note: steer ? tr('Steering…') : tr('Sending…') };
    p.pending.push(mine);
    p.drawEcho();
    try {
      const j = await post(`/api/bots/${encodeURIComponent(name)}/send`, { text, steer });
      if (j.action === 'waiting' || j.action === 'steering') {   // the chat queue has it now: shown from there
        p.pending = p.pending.filter(x => x !== mine); p.drawEcho();
        if (j.item && p.data) { p.data.queue = [...(p.data.queue || []).filter(x => x.id !== j.item.id), j.item]; p.drawQueue(); }
        p.K.ctx.toast(j.action === 'steering' ? tr('Steering: it gets this at its next step') : j.item?.note ? tr('Queued: {why}', { why: j.item.note }) : tr('Queued: it goes as the next turn'));
        p.watchUntil = Date.now() + 15 * 60e3;
        p.at = 0; p.load(); kickBots(p.K);
        return;
      }
      // queued to a terminal session: it stays until the queued list below shows it
      mine.queued = j.action === 'queued';
      mine.note = { typed: tr('Typed into its terminal'), queued: tr('Queued: its terminal session gets it on its next tool call') }[j.action] || tr('Sent');
      p.drawEcho();
      p.K.ctx.toast({ typed: tr('Typed into its terminal'), queued: tr('Queued: its terminal session gets it on its next tool call'),
        starting: tr('Starting its first session, then sending (a minute or two)'), background: tr('Sent; it is thinking') }[j.action] || tr('Sent'));
      p.watchUntil = Date.now() + 15 * 60e3;
      p.at = 0; p.load(); kickBots(p.K);
    } catch (e2) { p.K.ctx.toast(e2.message); if (!ta.value) { ta.value = text; fit(); } p.pending = p.pending.filter(x => x !== mine); p.drawEcho(); } finally { p.sending = false; sendBtn.disabled = false; steerBtn.disabled = false; }
  });
  box.append(head, convo, msgs, err, state, form);
  p.el = box; p.ta = ta;

  // what you sent, shown at once; each one goes when the transcript (or, for a terminal, the queued list) has it
  p.drawEcho = () => {
    echo.textContent = '';
    for (const x of p.pending) {
      const it = { kind: 'user', uuid: `org-pending-${x.at}`, text: x.text, ts: new Date(x.at).toISOString() };
      let m; try { m = R ? R.renderItem(it, -1, 0) : null; } catch { m = null; }
      if (!m) { m = el('div', 'msg user'); m.append(el('div', 'bubble', x.text)); }
      m.classList.add('org-pending');
      m.append(el('div', 'org-pending-note', x.note));
      echo.append(m);
    }
    if (p.pending.length) requestAnimationFrame(() => { convo.scrollTop = convo.scrollHeight; });
  };
  // The chat queue (CHITO-45): what waits for the next turn (with Remove), what is steering the running one, and what
  // just went, until the transcript (or, for a steer, the messages list below the thread) has it.
  p.drawQueue = () => {
    const items = p.data?.queue || [];
    const tItems = p.data?.session?.items || [];
    const flat = t => String(t || '').replace(/\s+/g, ' ').trim();   // a message typed into a terminal had its newlines flattened
    const key = x => flat(x.text).slice(0, 80);
    const inThread = x => tItems.some(u => u.kind === 'user' && Date.parse(u.ts) >= (x.sentAt || x.at) - 5000 && flat(u.text).includes(key(x)));
    const show = items.filter(x => x.state === 'queued' || x.state === 'steering' || x.state === 'sending'
      || x.state === 'sent' && Date.now() - (x.sentAt || x.at) < 10 * 60e3 && !inThread(x));
    const sig = JSON.stringify(show.map(x => [x.id, x.state, x.note, x.error]));
    if (sig === p.queueSig) return;
    p.queueSig = sig;
    waitBox.textContent = '';
    for (const x of show) {
      const it = { kind: 'user', uuid: `org-queue-${x.id}`, text: x.text, ts: new Date(x.at).toISOString() };
      let m; try { m = R ? R.renderItem(it, -1, 0) : null; } catch { m = null; }
      if (!m) { m = el('div', 'msg user'); m.append(el('div', 'bubble', x.text)); }
      m.classList.add('org-pending', `org-q-${x.state}`);
      const note = el('div', 'org-pending-note');
      const chip = el('span', `org-q-chip ${x.state}`, { queued: tr('queued'), steering: tr('steering'), sending: tr('sending'), sent: tr('sent') }[x.state]);
      note.append(chip, ' ', { queued: tr('goes as its next turn, when this one ends'), steering: tr('it gets this at its next step in the running turn'),
        sending: tr('starting its next turn…'), sent: x.joined ? tr('sent as the next turn (joined with {n} more)', { n: x.joined - 1 }) : tr('sent as the next turn') }[x.state]);
      if (x.note) note.append(el('div', 'muted', x.note));
      if (x.error) note.append(el('div', 'org-err-line', tr('Last try failed: {error}; trying again', { error: x.error })));
      if (x.state === 'queued' || x.state === 'steering') {
        const rm = el('button', 'btn link org-q-rm', tr('Remove')); rm.type = 'button';
        rm.addEventListener('click', async () => {
          rm.disabled = true;
          try { await post(`/api/bots/${encodeURIComponent(name)}/unqueue`, { id: x.id }); p.K.ctx.toast(tr('Removed')); }
          catch (e3) { p.K.ctx.toast(e3.message); }
          p.at = 0; p.load();
        });
        note.append(' ', rm);
      }
      m.append(note);
      waitBox.append(m);
    }
    if (show.length) requestAnimationFrame(() => { convo.scrollTop = convo.scrollHeight; });
  };
  p.load = () => {
    if (p.loading || Date.now() - p.at < 2500) return;
    p.loading = fetch(`/api/bots/${encodeURIComponent(name)}`, { cache: 'no-store' }).then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))).then(d => { p.at = Date.now(); p.render(d); })
      .catch(() => { p.at = Date.now(); clearTimeout(p.timer); if (p.el.isConnected) p.timer = setTimeout(p.load, 10000); }).finally(() => { p.loading = null; });
  };
  p.render = d => {
    const wasThinking = p.data?.bot.status === 'thinking';
    p.data = d;
    const b = d.bot, s = d.session;
    hname.textContent = b.role === 'cos' ? tr('Chief of Staff') : tr('{team} head', { team: b.team || '?' });
    hst.replaceChildren(statusChip(b.status));
    hsess.textContent = '';
    if (s) { const a = sessLink(p.K, 'num', tr('session {id} ↗', { id: s.id.slice(0, 8) }), s.id); a.title = tr('Open in the session viewer'); hsess.append(a); }
    // thread: re-rendered only when it changed; stays at the bottom if it was there
    const items = s?.items || [];
    const sig = `${s?.id}|${items.length}|${items.length ? JSON.stringify(items[items.length - 1]).length : 0}`;
    if (sig !== p.sig) {
      const atBottom = !p.sig || convo.scrollHeight - convo.scrollTop - convo.clientHeight < 120;
      p.sig = sig;
      thread.textContent = '';
      if (s && s.total > items.length) thread.append(el('div', 'note', tr('{n} earlier messages are in the session viewer', { n: s.total - items.length })));
      if (!items.length) thread.append(el('div', 'loading', s ? tr('No messages yet.') : tr('No session yet: your first message starts one (seeded with its charter, memo and live status).')));
      for (let i = 0; i < items.length; i++) { try { thread.append(R ? R.renderItem(items[i], i, items.length) : el('div', 'note', items[i].text || '')); } catch { } }
      if (atBottom) requestAnimationFrame(() => { convo.scrollTop = convo.scrollHeight; });
    }
    if (p.pending.length) {
      const key = x => x.text.trim().slice(0, 80);
      const left = p.pending.filter(x => !(Date.now() - x.at > 10 * 60e3
        || (x.queued ? (s?.messages || []).some(m => m.dir === 'in' && String(m.body || '').includes(key(x)))
          : items.some(u => u.kind === 'user' && Date.parse(u.ts) >= x.at - 5000 && String(u.text || '').includes(key(x))))));
      if (left.length !== p.pending.length) { p.pending = left; p.drawEcho(); }
    }
    p.drawQueue();
    steerBtn.hidden = b.status !== 'thinking';
    renderMsgs(msgs, s?.messages || [], p, d.queue || []);
    err.hidden = !b.error;
    err.textContent = b.error ? errText(b.error) : '';
    state.textContent = b.status === 'thinking' ? (s ? tr('{name} is thinking… the reply appears above. Send queues your message for its next turn; Steer (Cmd/Ctrl+Enter) puts it into this one.', { name }) : tr('{name} is starting its first session…', { name }))
      : b.status === 'terminal' ? tr('Open in a terminal: messages are queued to it (or typed in when it is idle).') : '';
    renderChain(chain, chainBtn, d.chain, p);
    if (p.data && wasThinking !== (b.status === 'thinking')) kickBots(p.K);
    clearTimeout(p.timer);
    if (p.el.isConnected) p.timer = setTimeout(() => { if (p.el.isConnected && !document.hidden) p.load(); else p.timer = setTimeout(p.load, 3000); },
      b.status !== 'asleep' || Date.now() < p.watchUntil ? 3000 : 10000);
  };
  return p;
}

// Messages queued to a terminal session (bl msg send), steers that reached a running turn (CHITO-45), and the bot's
// bl msg reply answers. A steer still waiting shows in the queue above instead; one taken back (it went as the next
// turn instead) is left out.
function renderMsgs(box, all, p, queue = []) {
  const steers = new Map(queue.filter(x => x.msg).map(x => [x.msg, x]));
  const list = all.filter(m => m.via !== 'withdrawn' && !(m.dir === 'in' && steers.get(m.id)?.state === 'steering'));
  const sig = JSON.stringify(list);
  if (sig === p.msgSig) return;
  p.msgSig = sig;
  box.textContent = '';
  box.hidden = !list.length;
  const replies = new Map();
  for (const m of list) if (m.dir === 'out') replies.set(m.reply_to, [...(replies.get(m.reply_to) || []), m]);
  for (const m of list.filter(x => x.dir === 'in').slice(-6)) {
    const row = el('div', 'msg-pair');
    const q = el('div', 'msg-q'); q.append(el('span', 'msg-who', tr('You')), el('span', 'msg-body', m.body), el('span', 'msg-time num', p.K.ctx.fmtRel(m.created)));
    row.append(q);
    const rs = replies.get(m.id) || [];
    for (const r of rs) { const a = el('div', 'msg-a'); a.append(el('span', 'msg-who', tr('Reply')), el('span', 'msg-body', r.body), el('span', 'msg-time num', p.K.ctx.fmtRel(r.created))); row.append(a); }
    const st = steers.get(m.id);
    if (st) row.append(el('div', 'msg-state', tr('Steered: it got this in the middle of its turn')));
    else if (!rs.length) row.append(el('div', 'msg-state', m.delivered ? tr('Delivered; waiting for its reply') : tr('Queued; it gets this on its next tool call')));
    box.append(row);
  }
}

// The session chain, newest first: each session's dates, size and the handoff note it ended with.
function renderChain(box, btn, chain, p) {
  const sig = JSON.stringify(chain);
  if (sig === p.chainSig) return;
  p.chainSig = sig;
  btn.hidden = false;
  btn.textContent = trp(chain.length, 'Session chain: {n} session', 'Session chain: {n} sessions');
  btn.title = tr('Show the session chain with its handoff notes');
  box.textContent = '';
  if (!chain.length) { box.append(el('div', 'muted', tr('No sessions yet.'))); return; }
  for (const s of chain) {
    const r = el('div', `org-link${s.ended ? '' : ' cur'}`);
    const top = el('div', 'org-link-top');
    top.append(sessLink(p.K, 'num', s.session_id.slice(0, 8), s.session_id),
      el('span', 'num muted', `${p.K.ctx.fmtDateTime(s.started)} → ${s.ended ? p.K.ctx.fmtDateTime(s.ended) : tr('current')}`));
    if (s.tokens) top.append(el('span', 'num muted', tr('{n}k tokens', { n: Math.round(s.tokens / 1000) })));
    r.append(top);
    if (s.handoff) { const h = el('div', 'org-handoff'); h.append(el('b', null, tr('Handoff')), p.K.md(s.handoff)); r.append(h); }
    box.append(r);
  }
}

// The team page's head section: its chat pane and chain, or how to add one.
export function headSection(K, teamKey, headName) {
  const s = el('section', 'tm-sec org-team-head');
  const h = el('h2', 'bl-h2', tr('Head'));
  s.append(h);
  if (!headName) { s.append(el('div', 'prs-empty', tr('No head yet: bot add NAME --role head --team {key}', { key: teamKey }))); return s; }
  h.append(' ', K.linkTo(el('a', 'bl-h2-count', tr('{name} on the Org page →', { name: headName })), orgPath(headName)));
  s.append(chatPane(K, headName));
  const ta = panes.get(headName)?.ta;
  if (K.ctx?.chatHadFocus && ta) setTimeout(() => ta.focus({ preventScroll: true }), 0);   // a re-render took the cursor out of the empty box: put it back
  return s;
}
export function headOf(K, teamKey) {
  const d = botsData(K);
  return d ? d.bots.find(b => b.role === 'head' && b.team === teamKey)?.name || null : undefined;
}
