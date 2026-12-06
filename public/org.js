// Org page (/org, /org/NAME) and the bot chat pane (design §4, §7). You → Chief of Staff → team heads, as cards: status
// (asleep / thinking / terminal), the team's numbers, what waits on you, unread inbox, spend today. Picking a bot opens
// its chat pane: the current session's conversation (rendered by the session viewer's own renderItem), messages queued
// to a terminal session with their replies, a send box, Open in terminal, and the session chain with handoff notes.
// The team page (public/teams.js) embeds the same pane for its head. Data: /api/bots, /api/bots/NAME (lib/bots.js).
// Rendered inside the Projects view like /teams; the board's helpers come in as K (teams.js passes its kit).
import { t as tr, tp as trp } from '/i18n.js';
import { briefSection } from '/brief.js';

let R = null;   // { renderItem } from app.js: the session viewer's message renderer
export function setOrgRenderer(r) { R = r; }

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
export const orgPath = name => `/org${name ? '/' + encodeURIComponent(name) : ''}`;
export function parseOrgPath(p) {
  const m = p.match(/^\/org(?:\/([^/]+))?\/?$/);
  if (!m) return null;
  let bot = null;
  try { bot = m[1] ? decodeURIComponent(m[1]).toLowerCase() : null; } catch { bot = m[1].toLowerCase(); }   // a malformed %-escape: no such bot
  return { org: true, bot };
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
let chartEl = null, chartRoute = null;
function redraw(K) {
  if (chartEl?.isConnected) { const c = buildChart(K, chartRoute); chartEl.replaceWith(c); chartEl = c; } else K.rerender();
}
function kickBots(K) { st.at = 0; if (st.loading) st.again = true; else botsData(K); }   // a fetch in flight may predate the change

const STATUS = { asleep: () => tr('asleep'), thinking: () => tr('thinking…'), terminal: () => tr('in a terminal') };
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

function card(K, b, active) {
  const c = K.linkTo(el('a', `org-card org-${b.role}${active ? ' on' : ''}`), orgPath(b.name));
  const top = el('div', 'org-card-top');
  top.append(el('span', 'org-card-name', title(b)), el('span', 'num org-card-bot', b.name), statusChip(b.status));
  c.append(top);
  // its numbers: the pulse's tiles when it has values, else the team's numbers in words
  if (b.tiles?.some(x => x.value != null) && K.tiles) c.append(K.tiles(b.tiles.filter(x => x.value != null), true));
  else if (b.numbers) { const n = el('div', 'org-card-numbers', b.numbers); n.title = b.numbers; c.append(n); }
  const facts = el('div', 'org-card-facts');
  facts.append(el('span', `tm-wait${b.waiting ? ' on' : ''}`, b.waiting ? trp(b.waiting, '{n} waiting on you', '{n} waiting on you') : tr('nothing waiting on you')));
  if (b.unread != null) facts.append(el('span', b.unread ? 'org-unread' : 'muted', trp(b.unread, '{n} unread', '{n} unread')));
  const sp = el('span', 'num muted', tr('{cost} today', { cost: money(b.spendToday) })); sp.title = tr('Estimated spend of its sessions today (list prices)');
  facts.append(sp);
  c.append(facts);
  const acts = el('div', 'org-card-acts');
  const chat = K.linkTo(el('a', 'btn', tr('Chat')), orgPath(b.name));
  const term = el('button', 'btn', tr('Open in terminal')); term.type = 'button';
  term.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); openTerminal(K, b.name); });
  acts.append(chat, term);
  c.append(acts);
  if (b.error) c.append(el('div', 'org-card-err', tr('Last send failed: {error}', { error: b.error.text.slice(-200) })));
  return c;
}

// ---- /org and /org/NAME ----
function buildChart(K, route) {
  const d = st.value;
  const chart = el('div', 'org-chart');
  const you = K.linkTo(el('a', 'org-card org-you'), '/projects');
  const ytop = el('div', 'org-card-top'); ytop.append(el('span', 'org-card-name', tr('You')));
  you.append(ytop, el('div', `tm-wait${d.you?.waiting ? ' on' : ''}`, d.you?.waiting ? trp(d.you.waiting, '{n} waiting on you', '{n} waiting on you') : tr('nothing waiting on you')));
  chart.append(el('div', 'org-row'));
  chart.lastChild.append(you);
  const cos = d.bots.filter(b => b.role === 'cos');
  const heads = d.bots.filter(b => b.role === 'head');
  const row2 = el('div', 'org-row');
  for (const b of cos) row2.append(card(K, b, route.bot === b.name));
  if (!cos.length) row2.append(el('div', 'org-card org-empty', tr('No Chief of Staff yet: bot add cos --role cos')));
  chart.append(row2);
  const row3 = el('div', 'org-row org-heads');
  for (const b of heads) row3.append(card(K, b, route.bot === b.name));
  for (const key of d.headless || []) {
    const t = d.teams.find(x => x.key === key);
    const e = K.linkTo(el('a', 'org-card org-empty'), `/teams/${encodeURIComponent(key)}`);
    e.append(el('span', 'org-card-name', t?.name || key), el('div', 'muted', tr('No head yet: bot add NAME --role head --team {key}', { key })));
    row3.append(e);
  }
  if (row3.children.length) chart.append(row3);
  return chart;
}

export function renderOrg(root, route, K) {
  document.title = `${tr('Org')} · chito`;
  const d = botsData(K);
  root.append(K.head(tr('Org'), [el('span', null, tr('Talk to the Chief of Staff and the team heads. Bots plan and file tickets; workers build.'))]));
  const br = briefSection({ md: K.md, linkTo: K.linkTo, rerender: K.rerender, empty: true });
  if (br) root.append(br);
  if (!d) { root.append(el('div', 'prs-empty', tr('Loading…'))); return; }
  chartRoute = route;
  chartEl = buildChart(K, route);
  root.append(chartEl);
  if (route.bot) {
    const b = d.bots.find(x => x.name === route.bot);
    if (!b && !d.error) root.append(el('div', 'prs-empty', tr('No bot {name}.', { name: route.bot })));
    else {
      const pane = chatPane(K, route.bot);
      root.append(pane);
      if (lastShown !== route.bot) { lastShown = route.bot; panes.get(route.bot).scrollOnRender = true; }
    }
  } else lastShown = null;
}
let lastShown = null;   // the pane scrolls into view once each time a bot is picked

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
  const p = { K, name, data: null, sig: '', msgSig: '', chainSig: '', at: 0, loading: null, watchUntil: 0, sending: false };
  const box = el('section', 'org-pane');
  const head = el('div', 'org-pane-head');
  const hname = el('b', 'org-pane-name', name), hst = el('span'), hsess = el('span', 'org-pane-sess');
  const term = el('button', 'btn', tr('Open in terminal')); term.type = 'button';
  term.addEventListener('click', () => openTerminal(p.K, name));
  head.append(hname, hst, hsess, el('span', 'org-sp'), term);
  const convo = el('div', 'org-convo');
  const thread = el('div', 'org-thread'); thread.dataset.tools = 'count'; thread.dataset.work = 'hide';
  convo.append(thread);
  const msgs = el('div', 'msg-thread org-msgs'); msgs.hidden = true;
  const err = el('div', 'org-err'); err.hidden = true;
  const state = el('div', 'org-state muted');
  const form = el('form', 'org-composer');
  const ta = el('textarea', 'org-chat-in'); ta.rows = 2; ta.placeholder = tr('Message {name}… (Enter sends, Shift+Enter for a new line)', { name });
  ta.addEventListener('keydown', e => {
    e.stopPropagation();   // the board's keys stay out of the draft
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  const sendBtn = el('button', 'btn primary', tr('Send')); sendBtn.type = 'submit';
  form.append(ta, sendBtn);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const text = ta.value.trim();
    if (!text || p.sending) return;
    p.sending = true; sendBtn.disabled = true;
    try {
      const j = await post(`/api/bots/${encodeURIComponent(name)}/send`, { text });
      ta.value = '';
      p.K.ctx.toast({ typed: tr('Typed into its terminal'), queued: tr('Queued: its terminal session gets it on its next tool call'),
        starting: tr('Starting its first session, then sending (a minute or two)'), background: tr('Sent; it is thinking') }[j.action] || tr('Sent'));
      p.watchUntil = Date.now() + 15 * 60e3;
      p.at = 0; p.load(); kickBots(p.K);
    } catch (e2) { p.K.ctx.toast(e2.message); } finally { p.sending = false; sendBtn.disabled = false; }
  });
  const chain = el('details', 'org-chain');
  box.append(head, convo, msgs, err, state, form, chain);
  p.el = box;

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
    renderMsgs(msgs, s?.messages || [], p);
    err.hidden = !b.error;
    err.textContent = b.error ? tr('Last send failed: {error}', { error: b.error.text }) : '';
    state.textContent = b.status === 'thinking' ? (s ? tr('{name} is thinking… the reply appears above.', { name }) : tr('{name} is starting its first session…', { name }))
      : b.status === 'terminal' ? tr('Open in a terminal: messages are queued to it (or typed in when it is idle).') : '';
    renderChain(chain, d.chain, p);
    if (p.data && wasThinking !== (b.status === 'thinking')) kickBots(p.K);
    if (p.scrollOnRender && p.el.isConnected) {   // just picked: bring the pane into view once it has its height (instant: a board
      p.scrollOnRender = false;                   // re-render keeps scrollTop, which would cut a smooth scroll short)
      requestAnimationFrame(() => p.el.scrollIntoView({ block: 'start' }));
    }
    clearTimeout(p.timer);
    if (p.el.isConnected) p.timer = setTimeout(() => { if (p.el.isConnected && !document.hidden) p.load(); else p.timer = setTimeout(p.load, 3000); },
      b.status !== 'asleep' || Date.now() < p.watchUntil ? 3000 : 10000);
  };
  return p;
}

// Messages queued to a terminal session (bl msg send) and the bot's bl msg reply answers.
function renderMsgs(box, list, p) {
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
    if (!rs.length) row.append(el('div', 'msg-state', m.delivered ? tr('Delivered; waiting for its reply') : tr('Queued; it gets this on its next tool call')));
    box.append(row);
  }
}

// The session chain, newest first: each session's dates, size and the handoff note it ended with.
function renderChain(box, chain, p) {
  const sig = JSON.stringify(chain);
  if (sig === p.chainSig) return;
  p.chainSig = sig;
  const open = box.open;
  box.textContent = '';
  box.append(el('summary', null, trp(chain.length, 'Session chain: {n} session', 'Session chain: {n} sessions')));
  box.open = open;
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
  return s;
}
export function headOf(K, teamKey) {
  const d = botsData(K);
  return d ? d.bots.find(b => b.role === 'head' && b.team === teamKey)?.name || null : undefined;
}
