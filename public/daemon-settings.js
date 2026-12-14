// Settings → Daemon: the background daemon's state and its global settings (bl config global), as fixed choices.
import { t, tp } from '/i18n.js';

const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const ago = iso => {
  if (!iso) return null;
  const s = Math.round((Date.now() - new Date(iso)) / 1000);
  return s < 60 ? t('just now') : t('{rel} ago', { rel: s < 3600 ? t('{n}m', { n: Math.round(s / 60) }) : t('{n}h', { n: Math.round(s / 3600) }) });
};

let data = null, err = null, busy = false;
async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'x-chito': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
}
async function save(key, value) {
  if (busy) return;
  busy = true; err = null;
  try { data = await api('/api/daemon/setting', { key, value }); }
  catch (e) { err = e.message; }
  busy = false;
  render();
}

// A setting's choices, plus its current value when that is not one of them, so the control never shows a value it doesn't hold.
function seg(key, labels) {
  const cur = String(data.effective[key]);
  const values = [...data.options[key]];
  if (!values.includes(cur)) values.push(cur);
  const s = el('div', 'seg');
  s.setAttribute('role', 'radiogroup');
  for (const v of values) {
    const b = el('button', null, labels?.[v] ?? v);
    b.type = 'button'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(v === cur));
    b.disabled = busy;
    b.addEventListener('click', () => { if (v !== cur) save(key, v); });
    s.append(b);
  }
  return s;
}
function row(label, note, control) {
  const r = el('div', 'opt-row');
  const l = el('div', 'opt-label');
  l.append(el('b', null, label), el('span', null, note));
  r.append(l, control);
  return r;
}
function group(caption, ...rows) {
  const g = el('section', 'wo-group');
  g.append(el('h3', 'wo-caption', caption), ...rows);
  return g;
}

function statusCard() {
  const d = data.status || {};
  const card = el('div', 'wo-card');
  const head = el('div', 'wo-card-head');
  const on = d.alive && d.enabled;
  head.append(el('span', 'wo-dot ' + (d.error ? 'bad' : on ? 'on' : 'off')),
    el('b', null, d.error || !d.alive ? t('Daemon not running') : d.enabled ? t('Daemon running') : t('Daemon paused')));
  const bits = [];
  if (d.alive && d.heartbeat) bits.push(t('heartbeat {ago}', { ago: ago(d.heartbeat) }));
  if (d.quota_until) bits.push(t('usage limit until {until}', { until: new Date(d.quota_until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) }));
  if (!d.alive) bits.push(t('Start it with bl daemon install'));
  const sub = el('div', 'wo-sub', bits.join(' · '));
  const counts = el('div', 'wo-counts');
  for (const [n, label] of [[d.workers ?? 0, tp(d.workers ?? 0, 'worker', 'workers')], [d.in_flight ?? 0, t('in flight')], [d.runs_today ?? 0, tp(d.runs_today ?? 0, 'run today', 'runs today')]]) {
    const c = el('span', 'wo-count'); c.append(el('b', null, String(n)), el('span', null, label)); counts.append(c);
  }
  const left = el('div', 'wo-card-main'); left.append(head, sub, counts);
  card.append(left);
  if (d.alive) {
    const b = el('button', 'btn wo-now', d.enabled ? t('Pause') : t('Resume'));
    b.type = 'button'; b.disabled = busy;
    b.title = d.enabled ? t('Workers already running finish; nothing new starts') : t('Resume daemon');
    b.addEventListener('click', () => save('daemon_enabled', !d.enabled));
    card.append(b);
  }
  if (d.in_progress?.length) {
    const list = el('div', 'dm-work');
    for (const w of d.in_progress) {
      const a = el('a', 'wo-chip st-in_progress');
      a.href = `/projects/${encodeURIComponent(w.key.replace(/-\d+$/, ''))}/${encodeURIComponent(w.key)}`;
      a.title = w.title;
      a.append(el('b', null, w.key), el('span', null, w.title));
      list.append(a);
    }
    card.append(list);
  }
  if (err) card.append(el('div', 'wo-err wo-card-err', err));
  return card;
}

const hm = iso => new Date(iso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
async function clearLimit(name) {
  if (busy) return;
  busy = true; err = null;
  try { await api('/api/backlog/action', { action: 'account-clear', key: name }); data = await api('/api/daemon'); }
  catch (e) { err = e.message; }
  busy = false;
  render();
}
// Claude accounts (bl account): each one's sign-in and whether it is at its usage limit; which one runs work by default.
function accountsGroup() {
  const a = data.accounts;
  if (!a || a.error) return group(t('Claude accounts'), el('div', 'wo-err', a?.error || t('bl account is not available')));
  const cards = a.accounts.map(x => {
    const card = el('div', 'wo-card acct-card');
    const main = el('div', 'wo-card-main');
    const head = el('div', 'wo-card-head');
    head.append(el('span', 'wo-dot ' + (!x.loggedIn ? 'bad' : x.limited_until ? 'off' : 'on')), el('b', null, x.name),
      el('span', null, x.loggedIn ? (x.email || t('signed in')) : t('not signed in')));
    const bits = [x.dir];
    if (x.limited_until) bits.push(t('at its usage limit until {until}', { until: hm(x.limited_until) }));
    else if (x.loggedIn) bits.push(t('available'));
    if (!x.loggedIn) bits.push(t('sign in: bl account login {name}', { name: x.name }));
    main.append(head, el('div', 'wo-sub', bits.join(' · ')));
    card.append(main);
    if (x.limited_until) {
      const b = el('button', 'btn wo-now', t('Clear limit'));
      b.type = 'button'; b.disabled = busy; b.title = t('Use this account again now (if it is still limited, the next run marks it again)');
      b.addEventListener('click', () => clearLimit(x.name));
      card.append(b);
    }
    return card;
  });
  const names = Object.fromEntries(a.accounts.map(x => [x.name, x.name]));
  const g = group(t('Claude accounts'), ...cards,
    row(t('Default account'), t('Auto: the first account not at its usage limit. A project can pick its own on its Details tab'), seg('account', { auto: t('Auto'), ...names })),
    row(t('Fallback'), t('A named account at its limit hands work to the other one; off: wait for it'), seg('account_fallback', { true: t('On'), false: t('Off') })));
  if (a.accounts.length < 2) g.append(el('div', 'wo-sub', t('Add a second account: bl account add alt, then bl account login alt')));
  return g;
}

function render() {
  const box = $('#dm-panel');
  if (!box || !data) return;
  const onOff = { true: t('On'), false: t('Off') };
  box.textContent = '';
  box.append(
    statusCard(),
    accountsGroup(),
    group(t('Capacity'),
      row(t('Daemon workers'), t('Tickets the daemon works on at once'), seg('daemon_max_parallel')),
      row(t('All in flight'), t('Every executor together: daemon, sessions and bl run'), seg('global_max_parallel')),
      row(t('Runs per day'), t('The daemon stops starting new workers after this many today'), seg('daemon_max_runs_per_day', { 1000000: t('No cap') }))),
    group(t('Workers'),
      row(t('Model'), t('Default for tickets; a project or ticket can pick its own'), seg('model', { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' })),
      row(t('Review'), t('Self: the worker merges. PR: leaves a PR. Ask: hands it to you'), seg('review', { self: t('Self'), pr: t('PR'), ask: t('Ask') })),
      row(t('Attempts'), t('Tries per ticket before it is marked failed'), seg('max_attempts')),
      row(t('Time limit'), t('A worker running longer is stopped'), seg('worker_timeout_minutes', { 60: t('1 h'), 120: t('2 h'), 240: t('4 h') }))),
    group(t('Housekeeping'),
      row(t('Stalled projects'), t('Session projects whose owner went away: adopt with a session, run as a queue, or wait for you'), seg('orphan_policy', { adopt: t('Adopt'), daemon: t('Queue'), wait: t('Wait') })),
      row(t('Briefings'), t('Prepare a briefing for each ticket waiting on you'), seg('brief_humans', onOff)),
      row(t('Wrap-up reports'), t('Write a report when a project finishes'), seg('wrapup_reports', onOff))),
  );
  const daemonCap = Number(data.effective.daemon_max_parallel), all = Number(data.effective.global_max_parallel);
  if (daemonCap > all) box.querySelector('.opt-row .opt-label span').textContent = t('Tickets the daemon works on at once; capped at {n} by All in flight', { n: all });
}

export async function load() {
  try { data = await api('/api/daemon'); err = null; render(); }
  catch (e) { const b = $('#dm-panel'); if (b) b.textContent = e.message; }
}
