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
  const cur = String(data.effective?.[key] ?? '—');
  const options = data.options?.[key];
  const values = Array.isArray(options) ? [...options] : [];
  if (!values.includes(cur)) values.push(cur);
  const s = el('div', 'seg');
  s.setAttribute('role', 'radiogroup');
  for (const v of values) {
    const b = el('button', null, labels?.[v] ?? v);
    b.type = 'button'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(v === cur));
    b.disabled = busy || !values.some(value => value !== cur);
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
  const h = d.heat;
  if (h?.guard && h.level !== 'ok') bits.push(h.level === 'hot'
    ? t('Machine hot: paused ({why})', { why: h.reasons.join(', ') || t('cooling down') }) + (h.frozen.length ? ' · ' + t('frozen: {keys}', { keys: h.frozen.join(', ') }) : '')
    : t('Machine busy: going easy ({why})', { why: h.reasons.join(', ') || t('cooling down') }));
  if (d.quota_until) bits.push(t('usage limit until {until}', { until: new Date(d.quota_until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) }));
  if (!d.alive) bits.push(t('Start it with bl daemon install'));
  const sub = el('div', 'wo-sub', bits.join(' · '));
  const counts = el('div', 'wo-counts');
  for (const [n, label] of [[d.workers ?? 0, tp(d.workers ?? 0, 'worker', 'workers')], [d.in_flight ?? 0, t('in flight')], [d.runs_today ?? 0, tp(d.runs_today ?? 0, 'run today', 'runs today')],
    ...(d.schedule_max ? [[`${(d.scheduled || []).length}/${d.schedule_max}`, t('scheduled')]] : [])]) {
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
      const lane = (d.scheduled || []).includes(w.key) ? t('SCHEDULED') : (d.express || []).includes(w.key) ? t('EXPRESS') : null;
      if (lane) a.append(el('em', 'dm-lane', lane));
      if (w.run_minutes != null) {
        const r = el('span', `num dm-run${w.long ? ' bl-long' : ''}`, w.run_minutes < 60 ? t('{n}m', { n: w.run_minutes }) : t('{h}h {m}m', { h: Math.floor(w.run_minutes / 60), m: w.run_minutes % 60 }));
        if (w.long) r.append(el('span', 'sr-only', ` ${t('long run')}`));
        a.append(r);
      }
      list.append(a);
    }
    card.append(list);
  }
  if (err) card.append(el('div', 'wo-err wo-card-err', err));
  return card;
}

// Claude accounts (bl account): which one runs work by default; their usage and details live on Factory → Providers (/factory).
function accountsGroup() {
  const a = data.accounts;
  if (!a || a.error) return group(t('Claude accounts'), el('div', 'wo-err', a?.error || t('bl account is not available')));
  const names = Object.fromEntries(a.accounts.map(x => [x.name, x.name]));
  const link = el('a', 'wo-sub', t('Usage, sign-ins and config dirs: Providers'));
  link.href = '/factory';
  return group(t('Claude accounts'), link,
    row(t('Default account'), t('In order: the first account in the list that still has room. Or always start with one account. A project can pick its own on its Details tab'), seg('account', { auto: t('In order: {list}', { list: a.accounts.map(x => x.name).join(' → ') }), ...names })),
    row(t('Fallback'), t('A named account at its limit hands work to the other one; off: wait for it'), seg('account_fallback', { true: t('On'), false: t('Off') })));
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
      row(t('Runs per day'), t('The daemon stops starting new workers after this many today'), seg('daemon_max_runs_per_day', { 1000000: t('No cap') })),
      row(t('Schedule lane'), t('Schedule runs at once, outside the caps above; they wait only for Claude quota'), seg('daemon_schedule_max', { 0: t('Off') }))),
    group(t('Workers'),
      row(t('Model'), t('Default for tickets; a project or ticket can pick its own'), seg('model', { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' })),
      row(t('Review'), t('Self: the worker merges. PR: leaves a PR. Ask: hands it to you'), seg('review', { self: t('Self'), pr: t('PR'), ask: t('Ask') })),
      row(t('Attempts'), t('Tries per ticket before it is marked failed'), seg('max_attempts')),
      row(t('Time limit'), t('A worker running longer is stopped'), seg('worker_timeout_minutes', { 60: t('1 h'), 120: t('2 h'), 240: t('4 h'), 480: t('8 h') })),
      row(t('Long run'), t('A run past this is marked on the board and noted once to its team bot; it keeps going'), seg('long_run_minutes', { 60: t('1 h'), 120: t('2 h'), 240: t('4 h'), 0: t('Off') }))),
    group(t('Heat guard'),
      row(t('Heat guard'), t('Every 30 s, check memory, load and disk; back off when the laptop runs hot, resume when it is calm'), seg('heat_guard', onOff)),
      row(t('Going easy'), t('Busy machine: at most this many daemon workers, no briefings or reports'), seg('heat_easy_parallel')),
      row(t('Freeze when hot'), t('Hot: nothing new starts and every daemon worker but the oldest is frozen until it cools'), seg('heat_freeze', onOff)),
      row(t('Out of memory'), t('Critical memory: stop the newest worker and queue its ticket again, before macOS kills something'), seg('heat_release_on_memory', onOff)),
      row(t('Calm for'), t('Minutes below a level before stepping down one'), seg('heat_calm_minutes', { 2: t('2 min'), 5: t('5 min'), 10: t('10 min'), 20: t('20 min') })),
      row(t('Slack DM'), t('A DM when it pauses and when it is back; off: a macOS notification'), seg('heat_dm', onOff))),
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
