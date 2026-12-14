// Providers (/providers): every Claude Code account on this laptop (bl account, backlog/bin/accounts.py): its sign-in,
// plan, config dir, where its token lives, which projects use it, how to open it in a terminal (cld N), and its usage
// (the 5-hour and weekly windows Claude's /usage shows, refreshed by the daemon every few minutes, or now with Refresh).
// The default account and fallback switches are the same settings as Settings → Daemon.
import { t, tp, LOCALE } from '/i18n.js';

const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

let data = null, error = null, timer = null, busy = false, refreshing = false;

export const isProvidersPath = p => /^\/providers\/?$/.test(p);
export function startProvidersPolling() { stopProvidersPolling(); timer = setInterval(() => { if (!document.hidden) load(); }, 30000); }
export function stopProvidersPolling() { clearInterval(timer); timer = null; }

async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'x-chito': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
}
export async function load(refresh = false) {
  try { data = await api('/api/providers' + (refresh ? '?refresh=1' : '')); error = null; }
  catch (e) { error = e.message; }
  if (!$('#providers').hidden) renderProviders();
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
  if (a.limited_until) tags.append(el('span', 'pv-tag warn', t('Limited until {when}', { when: when(a.limited_until) })));
  if (a.duplicate_of) tags.append(el('span', 'pv-tag warn', t('Same login as {name}', { name: a.duplicate_of })));
  if (a.loggedIn === false) tags.append(el('span', 'pv-tag warn', t('Not signed in: bl account login {name}', { name: a.name })));
  head.append(title, tags);
  c.append(head);

  const usage = el('div', 'pv-usage');
  const ws = Object.entries(a.windows || {});
  if (ws.length) ws.forEach(([k, w]) => usage.append(meter(w, k, a.stop_at || 100)));
  else usage.append(el('p', 'pv-muted', a.usage_error || t('No usage yet; press Refresh')));
  if (a.via && ws.length) usage.append(el('p', 'pv-muted', t('Numbers from {name}: same login, its token is the readable one', { name: a.via })));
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

  const use = el('div', 'pv-use');
  use.append(el('span', null, t('bl uses it up to')));
  const levels = ['100', '90', '80', '70', '50'];
  use.append(seg(String(a.stop_at || 100), levels, Object.fromEntries(levels.map(v => [v, `${v}%`])), v => action('account-stop-at', a.name, v)));
  use.title = t('Work stops going to this account once any usage window reaches this; the rest is left for you');
  c.append(use);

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

export function renderProviders() {
  const box = $('#providers-inner');
  if (!box) return;
  document.title = `${t('Providers')} · chito`;
  box.textContent = '';
  const head = el('div', 'pv-top');
  const h = el('div');
  h.append(el('h1', null, t('Providers')));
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

  const grid = el('div', 'pv-grid');
  accts.forEach(a => grid.append(card(a)));
  box.append(grid);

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
