// Factory → Providers (/factory, mounted by public/backlog.js): every Claude Code account on this laptop (bl account, backlog/bin/accounts.py): its sign-in,
// plan, config dir, where its token lives, which projects use it, how to open it in a terminal (cld N), and its usage
// (the 5-hour and weekly windows Claude's /usage shows, refreshed by the daemon every few minutes, or now with Refresh).
// The default account and fallback switches are the same settings as Settings → Daemon.
import { t, tp, LOCALE } from '/i18n.js';

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

let data = null, error = null, timer = null, busy = false, refreshing = false, host = null, loadedAt = 0;

// Draw into box (the Factory page re-renders every few seconds, each time with a new box) from what we have, and
// fetch when that is older than 30 s. Polls every 30 s while the box is on the page.
export function mountProviders(box) {
  host = box;
  renderProviders();
  if (Date.now() - loadedAt > 30000) load();
  if (!timer) timer = setInterval(() => {
    if (!host?.isConnected) { clearInterval(timer); timer = null; return; }
    if (!document.hidden) load();
  }, 30000);
}

async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'x-chito': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
}
export async function load(refresh = false) {
  loadedAt = Date.now();
  try { data = await api('/api/providers' + (refresh ? '?refresh=1' : '')); error = null; }
  catch (e) { error = e.message; }
  if (host?.isConnected) renderProviders();
}
async function act(fn) {
  if (busy) return;
  busy = true;
  try { await fn(); await load(); } catch (e) { error = e.message; renderProviders(); }
  busy = false;
}
const setting = (key, value) => act(() => api('/api/daemon/setting', { key, value }));
const action = (a, key, value) => act(() => api('/api/backlog/action', { action: a, key, value }));
const clearLimit = name => act(() => api('/api/backlog/action', { action: 'account-clear', key: name }));

const when = iso => iso ? new Date(iso).toLocaleString(LOCALE, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
function inTime(iso) {
  if (!iso) return '';
  const m = Math.round((new Date(iso) - Date.now()) / 60000);
  if (m <= 0) return t('now');
  if (m < 60) return t('in {n}m', { n: m });
  if (m < 48 * 60) return t('in {h}h {m}m', { h: Math.floor(m / 60), m: m % 60 });
  return t('in {n} days', { n: Math.round(m / 1440) });
}
function ago(iso) {
  if (!iso) return t('never');
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  return m < 1 ? t('just now') : m < 60 ? t('{n}m ago', { n: m }) : t('{n}h ago', { n: Math.round(m / 60) });
}

const WINDOW = { five_hour: () => t('5-hour'), seven_day: () => t('Weekly'), seven_day_opus: () => t('Weekly Opus'),
  seven_day_sonnet: () => t('Weekly Sonnet'), seven_day_oauth_apps: () => t('Weekly apps') };
function meter(w, key, stopAt = 100) {
  const label = WINDOW[key]?.() || w.label;
  const row = el('div', 'pv-meter');
  const pct = Math.max(0, Math.min(100, w.pct));
  row.classList.add(pct >= 100 ? 'full' : pct >= 80 ? 'high' : 'ok');
  const head = el('div', 'pv-meter-head');
  head.append(el('b', null, label), el('span', 'pv-pct', `${Math.round(w.pct)}%`));
  const bar = el('div', 'pv-bar'); const fill = el('i'); fill.style.width = `${pct}%`; bar.append(fill);
  if (stopAt < 100) { const s = el('b', 'pv-stop'); s.style.left = `${stopAt}%`; s.title = t('Work stops here ({n}%)', { n: stopAt }); bar.append(s); if (pct >= stopAt) row.classList.add('full'); }
  bar.setAttribute('role', 'meter'); bar.setAttribute('aria-valuenow', String(Math.round(pct))); bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100');
  bar.setAttribute('aria-label', label);
  const foot = el('div', 'pv-reset', w.resets_at ? t('resets {in}, {when}', { in: inTime(w.resets_at), when: when(w.resets_at) }) : '');
  row.append(head, bar, foot);
  return row;
}

function fact(dl, label, value, mono = false) {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return;
  dl.append(el('dt', null, label));
  const dd = el('dd', mono ? 'mono' : null);
  if (value instanceof Node) dd.append(value); else dd.textContent = String(value);
  dl.append(dd);
}

function card(a) {
  const c = el('article', 'pv-card');
  if (a.limited_until) c.classList.add('limited');
  const head = el('div', 'pv-head');
  const title = el('div', 'pv-title');
  title.append(el('span', 'pv-n', String(a.n)), el('h2', null, a.name), el('span', 'pv-email', a.email || (a.loggedIn === false ? t('not signed in') : '')));
  const tags = el('div', 'pv-tags');
  tags.append(el('span', 'pv-tag', a.n === 1 ? t('Used first') : t('Used after {name}', { name: data.accounts[a.n - 2].name })));
  if (a.next) tags.append(el('span', 'pv-tag next', t('Runs next')));
  if (a.is_default) tags.append(el('span', 'pv-tag', t('Default')));
  if (a.limited_until) tags.append(el('span', 'pv-tag warn', t('Limited until {when}', { when: untilText(a.limited_until) })));
  if (a.duplicate_of) tags.append(el('span', 'pv-tag warn', t('Same login as {name}', { name: a.duplicate_of })));
  if (a.loggedIn === false) tags.append(el('span', 'pv-tag warn', t('Not signed in: bl account login {name}', { name: a.name })));
  head.append(title, tags);
  c.append(head);

  const usage = el('div', 'pv-usage');
  const has = usageRows(usage, a.windows, a.stop_at || 100);
  if (!has) usage.append(el('p', 'pv-muted', a.usage_error || t('No usage yet; press Refresh')));
  if (a.via && has) usage.append(el('p', 'pv-muted', t('Numbers from {name}: same login, its token is the readable one', { name: a.via })));
  c.append(usage);

  const dl = el('dl', 'pv-facts');
  fact(dl, t('Plan'), [a.plan, a.tier].filter(Boolean).join(' · '));
  fact(dl, t('Config dir'), a.dir + (a.default_dir ? ` (${t('default')})` : ''), true);
  fact(dl, t('Sign-in stored in'), a.cred, true);
  fact(dl, t('Sign-in expires'), a.loginExpiresAt ? when(a.loginExpiresAt) : '');
  fact(dl, t('Open in a terminal'), a.cld, true);
  if (a.projects?.length) {
    const box = el('span', 'pv-projects');
    for (const k of a.projects) { const l = el('a', null, k); l.href = `/projects/${encodeURIComponent(k)}`; box.append(l); }
    fact(dl, t('Projects set to it'), box);
  }
  const sh = Object.entries(a.shared || {});
  if (sh.length) {
    const missing = sh.filter(([, v]) => v === 'missing').map(([k]) => k);
    const own = sh.filter(([, v]) => v === 'own').map(([k]) => k);
    const linked = sh.length - missing.length - own.length;
    fact(dl, t('Shared with ~/.claude'), [t('{n} linked', { n: linked }), own.length ? t('own copy: {list}', { list: own.join(', ') }) : '',
      missing.length ? t('not linked: {list} (bl account link {name})', { list: missing.join(', '), name: a.name }) : ''].filter(Boolean).join(' · '));
  }
  c.append(dl);

  c.append(controls(`claude:${a.name}`, a, v => action('account-stop-at', a.name, v)));
  c.append(usesList(a.uses, a.uses_day));

  const acts = el('div', 'pv-actions');
  if (a.n > 1) {
    const b = el('button', 'btn', t('Use first')); b.type = 'button'; b.disabled = busy;
    b.title = t('Put this account first in the order (renumbers cld)');
    b.addEventListener('click', () => action('account-order', null, [a.name, ...data.accounts.filter(x => x.name !== a.name).map(x => x.name)].join(',')));
    acts.append(b);
  }
  if (a.limited_until) {
    const b = el('button', 'btn', t('Clear limit')); b.type = 'button'; b.disabled = busy;
    b.title = t('Use this account again now (if it is still limited, the next run marks it again)');
    b.addEventListener('click', () => clearLimit(a.name)); acts.append(b);
  }
  if (!a.is_default) {
    const b = el('button', 'btn', t('Make default')); b.type = 'button'; b.disabled = busy;
    b.title = t('Runs that don\'t pick an account use this one first');
    b.addEventListener('click', () => setting('account', a.name)); acts.append(b);
  }
  if (acts.childNodes.length) c.append(acts);
  return c;
}

// "bl uses it up to": 50–100% in steps of 5; the rest of every usage window is left for you. And whether bl may give
// it ticket work at all (the workforce); out of the workforce it still works by hand and for reviews, and is logged.
function controls(provider, x, onStop) {
  const box = el('div', 'pv-use');
  const wrap = el('label', 'bl-sel'); wrap.append(el('span', null, t('bl uses it up to')));
  const sel = el('select'); sel.setAttribute('aria-label', t('bl uses it up to'));
  for (let v = 100; v >= 50; v -= 5) {
    const o = el('option', null, v === 100 ? t('100% (all of it)') : t('{n}% ({left}% left for you)', { n: v, left: 100 - v }));
    o.value = String(v); sel.append(o);
  }
  sel.value = String(x.stop_at || 100); sel.disabled = busy;
  sel.title = t('Work stops going to it once any usage window reaches this; the rest is left for you');
  sel.addEventListener('change', () => onStop(sel.value));
  wrap.append(sel);
  const wf = el('div', 'pv-wf');
  wf.append(el('span', null, t('Runs tickets')),
    seg(String(x.workforce !== false), ['true', 'false'], { true: t('Yes'), false: t('No') },
      v => action('provider-workforce', provider, v === 'true' ? 'on' : 'off')));
  wf.title = t('No: bl never gives it ticket work; you can still use it by hand and for reviews, and every use is listed here');
  box.append(wrap, wf);
  return box;
}

// Recent uses (provider_uses): worker and orchestrator runs, reviews, projects or tickets switched to it.
const PURPOSE = { workforce: () => t('ran'), review: () => t('review'), assigned: () => t('assigned') };
function usesList(uses, day) {
  const box = el('details', 'pv-uses');
  const sum = el('summary', null, uses?.length ? tp(day || 0, '{n} use in the last 24 hours', '{n} uses in the last 24 hours') : t('No uses recorded yet'));
  box.append(sum);
  for (const u of uses || []) {
    const r = el('div', 'pv-use-row');
    const who = u.who || '';
    const w = /^[A-Z][A-Z0-9-]*-\d+$/.test(who) ? Object.assign(el('a', null, who), { href: `/projects/${encodeURIComponent(who.replace(/-\d+$/, ''))}/${encodeURIComponent(who)}` })
      : /^[0-9a-f-]{36}$/i.test(who) ? Object.assign(el('a', null, who.slice(0, 8)), { href: `/s/${who}` }) : el('span', null, who);
    r.append(el('span', 'pv-use-at', ago(u.at)), el('b', null, PURPOSE[u.purpose]?.() || u.purpose), w, el('span', 'pv-muted', u.detail || ''));
    box.append(r);
  }
  return box;
}

// The 5-hour and weekly rows always, in that order, so cards line up; a plan without one says so in its place.
function usageRows(box, windows, stopAt) {
  const ws = windows || {};
  if (!Object.keys(ws).length) return false;
  if (ws.five_hour) box.append(meter(ws.five_hour, 'five_hour', stopAt));
  else box.append(el('div', 'pv-meter pv-none', t('No 5-hour limit')));
  if (ws.seven_day) box.append(meter(ws.seven_day, 'seven_day', stopAt));
  else box.append(el('div', 'pv-meter pv-none', t('No weekly limit')));
  for (const [k, w] of Object.entries(ws)) if (k !== 'five_hour' && k !== 'seven_day') box.append(meter(w, k, stopAt));
  return true;
}
const untilText = iso => `${when(iso)} (${inTime(iso)})`;

function codexCard(x) {
  const c = el('article', 'pv-card');
  const head = el('div', 'pv-head');
  const title = el('div', 'pv-title');
  title.append(el('h2', null, x.email || x.login || t('ChatGPT sign-in')), el('span', 'pv-email', x.at ? (x.loggedIn === false ? t('not signed in') : '') : t('not checked yet')));
  const tags = el('div', 'pv-tags');
  tags.append(el('span', 'pv-tag', x.workforce === false ? t('Reviews and hand use only') : t('In the workforce')));
  if (x.limited_until) tags.append(el('span', 'pv-tag warn', t('Ticket work waits until {when}', { when: untilText(x.limited_until) })));
  for (const [m, v] of Object.entries(x.models || {})) if (v.available === false) tags.append(el('span', 'pv-tag warn', t('{model} unavailable until {when}', { model: m, when: untilText(v.available_at) })));
  if (x.installed === false) tags.append(el('span', 'pv-tag warn', t('codex is not installed')));
  head.append(title, tags);
  c.append(head);
  const usage = el('div', 'pv-usage');
  if (!usageRows(usage, x.windows, x.stop_at || 100)) usage.append(el('p', 'pv-muted', x.error || t('No usage yet; press Refresh')));
  c.append(usage);
  const dl = el('dl', 'pv-facts');
  fact(dl, t('Plan'), x.plan);
  fact(dl, t('Sign-in'), [x.login, x.auth_mode].filter(Boolean).join(' · '));
  fact(dl, t('Config dir'), x.home, true);
  if (x.projects?.length) {
    const box = el('span', 'pv-projects');
    for (const k of x.projects) { const l = el('a', null, k); l.href = `/projects/${encodeURIComponent(k)}`; box.append(l); }
    fact(dl, t('Projects set to it'), box);
  }
  c.append(dl);
  c.append(controls('codex', x, v => action('provider-stop-at', 'codex', v)));
  c.append(usesList(x.uses, x.uses_day));
  return c;
}

function providerHead(name, logo) {
  const h = el('div', 'pv-prov');
  const img = el('img'); img.src = `/logo/${logo}.png`; img.alt = ''; img.width = 28; img.height = 28;
  img.addEventListener('error', () => img.remove());
  h.append(img, el('h2', null, name));
  return h;
}

function seg(cur, values, labels, onPick) {
  const s = el('div', 'seg'); s.setAttribute('role', 'radiogroup');
  for (const v of values) {
    const b = el('button', null, labels[v] ?? v); b.type = 'button'; b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(String(v) === String(cur))); b.disabled = busy;
    b.addEventListener('click', () => { if (String(v) !== String(cur)) onPick(v); });
    s.append(b);
  }
  return s;
}

function renderProviders() {
  const box = host;
  if (!box?.isConnected) return;
  box.textContent = '';
  const head = el('div', 'pv-top');
  const h = el('div');
  const accts = data?.accounts || [];
  const sub = [tp(accts.length, '{n} Claude account', '{n} Claude accounts')];
  if (data?.next) sub.push(t('next run uses {name}', { name: data.next }));
  else if (accts.length) sub.push(t('every account is at its limit: work waits'));
  const checked = accts.map(a => a.usage_at).filter(Boolean).sort().pop();
  sub.push(t('usage checked {ago}', { ago: ago(checked) }));
  h.append(el('p', 'pv-sub', sub.join(' · ')));
  const r = el('button', 'btn', refreshing ? t('Refreshing…') : t('Refresh usage')); r.type = 'button'; r.disabled = refreshing;
  r.addEventListener('click', async () => { refreshing = true; renderProviders(); await load(true); refreshing = false; renderProviders(); });
  head.append(h, r);
  box.append(head);
  if (error) box.append(el('div', 'wo-err', error));
  if (!data) { box.append(el('p', 'pv-muted', t('Loading…'))); return; }

  box.append(providerHead('Claude Code', 'claude'));
  const grid = el('div', 'pv-grid');
  accts.forEach(a => grid.append(card(a)));
  box.append(grid);
  if (data.codex) {
    box.append(providerHead('Codex', 'codex'));
    const g2 = el('div', 'pv-grid');
    g2.append(codexCard(data.codex));
    box.append(g2);
  }

  const opts = el('section', 'pv-opts');
  opts.append(el('h3', null, t('Which account runs work')));
  const names = Object.fromEntries(accts.map(a => [a.name, a.name]));
  const row = (label, note, control) => { const r = el('div', 'opt-row'); const l = el('div', 'opt-label'); l.append(el('b', null, label), el('span', null, note)); r.append(l, control); return r; };
  opts.append(
    row(t('Default account'), t('In order: the first account in the list that still has room. Or always start with one account. A project can pick its own on its Details tab'),
      seg(data.default, ['auto', ...accts.map(a => a.name)], { auto: t('In order: {list}', { list: accts.map(a => a.name).join(' → ') }), ...names }, v => setting('account', v))),
    row(t('Fallback'), t('A named account at its limit hands work to the other one; off: wait for it'),
      seg(String(data.fallback), ['true', 'false'], { true: t('On'), false: t('Off') }, v => setting('account_fallback', v))));
  const how = el('p', 'pv-muted');
  how.textContent = t('In order uses the accounts top to bottom: each until it is full or at its "up to" level, then the next. Add an account: bl account add NAME, then bl account login NAME. The daemon checks usage every {n} minutes.', { n: data.usage_minutes || 5 });
  opts.append(how);
  box.append(opts);
}
