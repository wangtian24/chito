// Deployment: Mapcouch's merges on main as one chain, newest at the top. Two pointers ride it:
// HEAD (the newest merge) and Live (the commit production runs). Merges above Live are waiting;
// each prod/ release below it is a knot that says when it shipped and how many merges it carried.
import { t, tp, LOCALE } from '/i18n.js';

const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

let ctx = {};
let data = null, error = null, loading = null, timer = null, showOlder = false, armed = null, armedAt = 0, armedFull = false;
let repos = [], hasDeploy = false;   // commit tabs ({ repo, commits | error }); whether the Mapcouch tab exists
const expanded = new Set();   // repos showing all their commits
const OLDER_RELEASES = 4;   // releases shown below Live before "Show older"

export function initDeploy(c) { ctx = c; load(); setInterval(() => { if (!document.hidden && !timer) load(); }, 5 * 60000); }

export function startDeployPolling() {
  stopDeployPolling();
  timer = setInterval(() => { if (!document.hidden) load(); }, data?.run ? 20000 : 60000);
}
export function stopDeployPolling() { clearInterval(timer); timer = null; }

async function load(refresh = false) {
  if (loading) { if (refresh) loading.then(() => load(true)); return loading; }
  let done; loading = new Promise(r => { done = r; });
  try {
    const r = await fetch('/api/deploy' + (refresh ? '?refresh=1' : ''));
    const d = await r.json();
    if (d.deploy?.error) { error = d.deploy.error; data = null; } else { error = null; data = d.deploy; }
    repos = d.repos || []; hasDeploy = !!d.deploy;
  } catch (e) { error = e.message; }
  loading = null; done();
  const n = $('#dp-count');
  if (n) n.textContent = data?.waiting ? String(data.waiting) : '';
  navAlert();
  const nav = document.querySelector('.view-tab[data-view="deploy"] [data-i18n]');
  if (nav && !hasDeploy && repos.length) nav.textContent = t('Commits');
  if (!$('#deploy').hidden) { renderDeploy(); if (timer) startDeployPolling(); }
}

// A chip by Deployment in the left nav when something is wrong: main red (a spinning wrench while its fix ticket
// is being worked), or the last deploy failed. Hidden when all is well.
const WRENCH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.1L4 16.7 7.3 20l5.3-5.3a4 4 0 0 0 5.1-5.4l-2.4 2.4-2.3-.6-.6-2.3z"/></svg>';
function navAlert() {
  const a = $('#dp-alert');
  if (!a) return;
  const h = data?.health, lr = data?.lastRun;
  let text = '', tip = '', fixing = false;
  if (h?.state === 'red') {
    const fix = h.red?.fix, key = h.red?.ticket;
    fixing = fix?.state === 'in_progress';
    text = t('main red');
    tip = t('Main is red since {sha}: {suites}', { sha: short(h.red?.sha), suites: h.red?.suites || '?' })
      + (key ? '\n' + (fixing ? t('{key} is fixing it now', { key }) : t('Fix ticket {key}: {state}', { key, state: fix?.state || '?' })) : '')
      + '\n' + t('Merges and deploys of main wait until it is green');
  } else if (lr && !data.run && lr.conclusion && lr.conclusion !== 'success' && lr.conclusion !== 'cancelled' && !/^blocked:/.test(lr.summary || '') && lr.headSha === data.head) {
    text = t('deploy failed');
    tip = t('last deploy {result} at {time}', { result: lr.conclusion, time: pacificTime(lr.updatedAt) });
  }
  a.hidden = !text;
  a.classList.toggle('is-fixing', fixing);
  a.title = tip;
  a.setAttribute('aria-label', text ? text + (fixing ? ', ' + t('being fixed') : '') : '');
  a.innerHTML = text ? (fixing ? WRENCH : '<b>!</b>') : '';
  if (text) a.append(el('span', 'nav-alert-text', text));
}

const short = sha => (sha || '').slice(0, 7);
const ghBase = () => `https://github.com/${data.repo}`;
function fmtIn(iso) {
  const s = (new Date(iso) - Date.now()) / 1000;
  if (s < 60) return t('in under a minute');
  const mins = Math.round(s / 60);
  if (mins < 60) return t('in {n}m', { n: mins });
  const h = Math.floor(mins / 60), m = mins % 60;
  return m ? t('in {h}h {m}m', { h, m }) : t('in {h}h', { h });
}
// Pin every deploy timestamp to Pacific Time, including daylight saving transitions.
function pacificTime(iso, date = true) {
  if (!iso || !Number.isFinite(new Date(iso).getTime())) return '—';
  return new Date(iso).toLocaleString(LOCALE || 'en-US', {
    timeZone: 'America/Los_Angeles',
    ...(date ? { month: 'short', day: 'numeric', year: 'numeric' } : {}),
    hour: 'numeric', minute: '2-digit',
  }) + ' PT';
}
const clock = iso => pacificTime(iso, false);
function ext(href, text, cls) { const a = el('a', cls, text); a.href = href; a.target = '_blank'; a.rel = 'noopener'; return a; }
function inner(href, text, cls) {
  const a = el('a', cls, text); a.href = href;
  a.addEventListener('click', e => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); ctx.navigate(href); });
  return a;
}

function stat(label, value, note, cls) {
  const c = el('div', 'dp-stat' + (cls ? ' ' + cls : ''));
  c.append(el('div', 'dp-stat-label', label));
  const v = el('div', 'dp-stat-value'); v.append(value); c.append(v);
  if (note) { const n = el('div', 'dp-stat-note'); n.append(note); c.append(n); }
  return c;
}

// Deploy main (fast path): main's tip after the deploy's own ~10 min tests; stopped while the full test run has main red.
// Full test + deploy: main-health's whole suite on the tip first (~80 min), then ship what it passed.
function deployButton(full = false) {
  const b = el('button', full ? 'btn' : 'btn primary');
  b.innerHTML = full
    ? '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 12l2 2 4-4"/><circle cx="12" cy="12" r="9"/></svg>'
    : '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>';
  const label = el('span');
  b.append(label);
  const n = data.waiting, red = data.health?.state !== 'green', me = armed && armedFull === full;
  if (data.run) { b.disabled = true; label.textContent = full ? t('Full test + deploy') : t('Deploy running…'); }
  else if (n === 0 && !full) { b.disabled = true; label.textContent = full ? t('Full test + deploy') : t('Nothing to deploy'); }
  else if (red && !full) { b.disabled = true; label.textContent = t('Main is red'); }
  else if (me) { label.textContent = full ? t('Confirm: full test, then deploy') : n == null ? t('Confirm: deploy main') : tp(n, 'Confirm: ship {n} merge', 'Confirm: ship {n} merges'); b.classList.add('armed'); }
  else label.textContent = full ? t('Full test + deploy') : t('Deploy main');
  b.title = full ? (n === 0 ? t('Runs the full test run on main now (about 80 minutes); main is already live, so nothing ships') : t('Runs the full test run on main now (about 80 minutes), then deploys main if it passes'))
    : red ? t('The full test run has main red; deploys wait until it is green again')
    : t('Deploys main from this laptop: its tests (about 10 minutes), ship, verify, release note to Slack');
  b.addEventListener('click', async () => {
    if (!me) { clearTimeout(armed); armedAt = Date.now(); armedFull = full; armed = setTimeout(() => { armed = null; renderDeploy(); }, 5000); renderDeploy(); return; }
    if (Date.now() - armedAt < 500) return;   // the second half of a double-click is not a confirm
    clearTimeout(armed); armed = null;
    b.disabled = true; label.textContent = t('Starting…');
    try {
      const r = await fetch('/api/deploy/run' + (full ? '?full=1' : ''), { method: 'POST', headers: { 'x-chito': '1' } });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || r.statusText);
      ctx.toast(full ? t('Full test run started; main deploys if it passes (about 80 minutes). The result posts to Slack.')
        : t('Deploy started on this laptop. Tests take about 10 minutes; the result posts to Slack.'));
    } catch (e) { ctx.toast(t('Could not start the deploy: {err}', { err: e.message })); }
    await load(true);
  });
  return b;
}

// Pauses or resumes chito's deploy schedule; Deploy main still works while it is paused.
function pauseButton() {
  const paused = !!data.auto?.paused;
  const b = el('button', 'btn');
  b.innerHTML = paused
    ? '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5l11 7-11 7z"/></svg>'
    : '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5v14M15 5v14"/></svg>';
  b.append(el('span', null, paused ? t('Resume schedule') : t('Pause schedule')));
  b.title = paused ? t('Let the schedule deploy main again at its next slot') : t('Stop scheduled deploys until you resume; Deploy main still works');
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const r = await fetch('/api/deploy/schedule', { method: 'POST', headers: { 'x-chito': '1', 'content-type': 'application/json' }, body: JSON.stringify({ paused: !paused }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || r.statusText);
      ctx.toast(d.paused ? t('Schedule paused. No scheduled deploys until you resume.') : t('Schedule resumed.'));
    } catch (e) { ctx.toast(t('Could not change the schedule: {err}', { err: e.message })); }
    await load();
  });
  return b;
}

function refreshButton() {
  const rf = el('button', 'btn');
  rf.title = t('Fetch main and the release tags again');
  rf.innerHTML = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.9-3.9M4 5v4h4M4 13a8 8 0 0 0 14.9 3.9M20 19v-4h-4"/></svg>';
  rf.append(el('span', null, t('Refresh')));
  rf.addEventListener('click', async () => { rf.disabled = true; await load(true); ctx.toast(t('Up to date')); });
  return rf;
}

function head() {
  const h = el('div', 'board-head');
  const left = el('div');
  left.append(el('h1', null, t('Deployment')));
  const p = el('p');
  p.append(ext('https://mapcouch.com', 'mapcouch.com'), ' · ', ext(ghBase(), data.repo), ' · ',
    data.auto?.paused ? t('the schedule is paused; deploys run when you press Deploy')
      : data.schedule?.text === 'every hour' ? t('deploys main every hour after its tests, unless the full test run has main red; or press Deploy')
      : data.schedule?.text ? t('deploys main on a schedule ({when}) after its tests, unless the full test run has main red; or press Deploy', { when: data.schedule.text })
      : t('deploys when you press Deploy'));
  left.append(p);
  const right = el('div', 'bl-head-right');
  right.append(refreshButton());
  if (data.auto?.enabled) right.append(pauseButton());
  right.append(deployButton(true), deployButton());
  h.append(left, right);
  return h;
}

// One row in the order a commit travels: Main -> Staging -> Full test run -> Live.
function stats() {
  const row = el('div', 'dp-stats dp-pipeline');
  row.append(mainStat(), stagingStat(), testRunStat(), liveStat());
  return row;
}

function mainStat() {
  const n = data.waiting;
  const note = el('span');
  note.append(n == null ? '?' : n ? tp(n, '{n} merge not live', '{n} merges not live') : t('main is live'));
  if (data.commits[0]?.at) note.append(' · ', t('merged at {time}', { time: pacificTime(data.commits[0].at) }));
  return stat(t('Main'), short(data.head) || '—', note, n ? 'is-waiting' : '');
}

// main-health's full run (daily, or Full test + deploy): the brake. Red stops deploys of main until it is green again.
function testRunStat() {
  const h = data.health;
  if (!h?.available) return stat(t('Full test run'), '—', t('main-health has not recorded a full run yet'), 'is-failed');
  const note = el('span');
  if (h.state === 'red') {
    note.append(t('{sha} failed: {suites}', { sha: short(h.red?.sha), suites: h.red?.suites || '?' }));
    if (h.red?.ticket) note.append(' · ', t('fix {key}', { key: h.red.ticket }));
    note.append(el('br'), t('deploys wait until main is green again'));
    if (h.running) note.append(' · ', t('re-testing {sha}', { sha: short(h.running.sha) }));
    return stat(t('Full test run'), t('Red: deploys stopped'), note, 'is-failed');
  }
  if (h.running) return stat(t('Full test run'), t('Running'),
    t('on {sha} since {time}', { sha: short(h.running.sha), time: pacificTime(h.running.since) }), 'is-running');
  if (h.state !== 'green') return stat(t('Full test run'), t('Unknown'), t('main-health has no current state; deploys of main wait'), 'is-failed');
  if (h.tested) note.append(t('last: {result} on {sha} at {time}', { result: h.tested.result, sha: short(h.tested.sha), time: pacificTime(h.tested.at) }));
  if (h.nextRun && !isNaN(Date.parse(h.nextRun))) note.append(el('br'), t('next daily run {in}, if main moved', { in: fmtIn(h.nextRun) }));
  return stat(t('Full test run'), t('Green'), note, 'is-green');
}

// Production, with the deploy in progress or the next scheduled check and the last deploy run.
function liveStat() {
  const live = data.live;
  const note = el('span');
  if (live) note.append(t('deployed at {time}', { time: pacificTime(live.at) }));
  if (data.run) {
    note.append(el('br'), t('deploying since {time}', { time: pacificTime(data.run.createdAt) }), ' · ', ext(data.run.url, t('Watch the run')));
    if (!data.commits.some(c => c.sha === data.run.headSha)) note.append(' ', cancelButton(data.run));
  }
  else if (data.next) note.append(el('br'), shipsNext() ? t('next deploy {time}: ships main', { time: clock(data.next) })
    : data.health?.state !== 'green' && data.waiting ? t('next check {time}: waits, main is red', { time: clock(data.next) })
    : data.waiting && data.lastRun?.conclusion === 'cancelled' ? t('next check {time}: waits, the last deploy of main was cancelled', { time: clock(data.next) })
    : data.waiting ? t('next check {time}: waits, the last deploy of main failed', { time: clock(data.next) })
    : t('next check {time}: main is live', { time: clock(data.next) }));
  const lr = data.lastRun;
  if (lr && lr.conclusion !== 'success' && !data.run) note.append(el('br'), el('span', 'dp-backup-err', t('last deploy {result} at {time}', { result: lr.conclusion, time: pacificTime(lr.updatedAt) })), ' · ', ext(lr.url, t('log')));
  return stat(t('Live'), live ? live.tag.replace(/^prod\//, '') : short(data.production) || '—', note, data.run ? 'is-running' : 'is-live');
}

// The schedule's rule (lib/deploy.js scheduleDecision): main has merges not live, main isn't red, and its last deploy didn't fail.
function shipsNext() {
  const lr = data.lastRun;
  return !!(data.waiting && data.health?.state === 'green' && !(lr && lr.conclusion !== 'success' && !/^blocked:/.test(lr.summary || '') && lr.headSha === data.head));
}

// Staging (lib/staging.js): the latest main at localhost:4800, always on unless switched off to save resources.
function stagingStat() {
  const s = data.staging;
  if (!s || s.error) return stat(t('Staging'), '—', s?.error || null, 'is-failed');
  const value = el('span');
  if (s.on && s.up) value.append(ext(s.url, s.url.replace(/^https?:\/\//, ''), 'dp-staging-link'));
  else value.append(s.on ? t('Starting…') : t('Off'));
  const note = el('span', 'dp-staging-note');
  if (s.on && !s.up && s.note) { const why = el('span', 'dp-staging-why', s.note); why.title = t('Last line of ~/deploy/mapcouch-local/daemon.log'); note.append(why, el('br')); }
  if (s.sha) {
    const behind = data.commits.findIndex(c => c.sha === s.sha);
    note.append(ext(`${ghBase()}/commit/${s.sha}`, short(s.sha), 'num'), ' · ',
      behind === 0 ? t('latest main') : behind > 0 ? tp(behind, '{n} merge behind main', '{n} merges behind main') : t('older than main'), ' ');
  }
  note.append(stagingButton(s));
  return stat(t('Staging'), value, note, s.on && s.up ? 'is-green' : '');
}

function stagingButton(s) {
  const b = el('button', 'btn dp-staging-toggle', s.on ? t('Turn off') : t('Turn on'));
  b.title = s.on ? t('Stop the staging server and its 30-minute update job to save resources') : t('Start staging on the latest main; it updates every 30 minutes');
  b.addEventListener('click', async () => {
    b.disabled = true; b.textContent = s.on ? t('Stopping…') : t('Starting…');
    try {
      const r = await fetch('/api/deploy/staging', { method: 'POST', headers: { 'x-chito': '1', 'content-type': 'application/json' }, body: JSON.stringify({ on: !s.on }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || r.statusText);
      ctx.toast(s.on ? t('Staging is off.') : t('Staging is starting on the latest main.'));
    } catch (e) { ctx.toast(t('Could not switch staging: {err}', { err: e.message })); }
    await load();
    if (!s.on) setTimeout(() => load(), 15000);   // the server takes a few seconds to come up
  });
  return b;
}

function ticketChip(tk) {
  const label = tk.key;
  const cls = 'dp-ticket bl-st-' + (tk.state || 'unknown');
  // The ticket opens in the side panel over this page (?ticket=KEY), as on Projects.
  const a = tk.project ? inner(`/deploy?ticket=${encodeURIComponent(tk.key)}`, label, cls) : el('span', cls, label);
  if (tk.title) a.title = `${tk.title}${tk.state ? ` (${tk.state.replace('_', ' ')})` : ''}`;
  return a;
}

function commitRow(c, zone, marks, { base = ghBase(), author = false } = {}) {
  const li = el('li', `dp-commit ${zone}`);
  li.append(el('span', 'dp-dot', null));
  const body = el('div', 'dp-body');
  const top = el('div', 'dp-title-row');
  for (const m of marks) top.append(m);
  top.append(el('span', 'dp-title', c.title || c.subject));
  body.append(top);
  const meta = el('div', 'dp-meta');
  meta.append(ext(`${base}/commit/${c.sha}`, short(c.sha), 'dp-sha num'));
  if (c.pr) meta.append(ext(`${base}/pull/${c.pr}`, `#${c.pr}`, 'dp-pr num'));
  if (author) meta.append(el('span', 'dp-when', c.author));
  for (const tk of c.tickets) meta.append(ticketChip(tk));
  const when = el('span', 'dp-when', pacificTime(c.at));
  when.title = pacificTime(c.at);
  meta.append(when);
  body.append(meta);
  li.append(body);
  return li;
}

// Cancel on the row the running deploy ships: stops it before it ships (two clicks, like Deploy).
// The confirm belongs to the run it was armed for; the toast waits for the run's own record.
let cancelArmed = null, cancelArmedId = null, cancelArmedAt = 0, cancelling = null;
function cancelButton(r) {
  const shipping = /^(ship|record) /.test(r.step || '');
  const armedHere = cancelArmed && cancelArmedId === r.databaseId, busy = cancelling === r.databaseId;
  const b = el('button', 'btn dp-cancel' + (armedHere ? ' armed' : ''),
    shipping ? t('Shipping…') : busy ? t('Cancelling…') : armedHere ? t('Confirm: cancel deploy') : t('Cancel'));
  b.title = shipping ? t('The deploy is shipping to the droplet and can no longer be cancelled') : t('Stop this deploy before it ships; production stays as it is');
  if (shipping || busy) { b.disabled = true; return b; }
  b.addEventListener('click', async () => {
    if (!armedHere) {
      clearTimeout(cancelArmed); cancelArmedId = r.databaseId; cancelArmedAt = Date.now();
      cancelArmed = setTimeout(() => { cancelArmed = cancelArmedId = null; renderDeploy(); }, 5000); renderDeploy(); return;
    }
    if (Date.now() - cancelArmedAt < 500) return;   // the second half of a double-click is not a confirm
    clearTimeout(cancelArmed); cancelArmed = cancelArmedId = null;
    cancelling = r.databaseId; renderDeploy();
    try {
      const res = await fetch('/api/deploy/cancel?id=' + encodeURIComponent(r.databaseId), { method: 'POST', headers: { 'x-chito': '1' } });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || res.statusText);
      let done = null;
      for (let i = 0; i < 15 && !done; i++) {   // the script records its outcome as it stops
        await new Promise(ok => setTimeout(ok, 1000));
        await load(true);
        if (data?.lastRun?.databaseId === r.databaseId) done = data.lastRun;
      }
      ctx.toast(done?.conclusion === 'cancelled' ? t('Deploy cancelled. Nothing shipped.')
        : done ? t('The deploy ended as {result}.', { result: done.conclusion })
        : t('Cancel sent; the deploy has not stopped yet. Watch the run.'));
    } catch (e) { ctx.toast(t('Could not cancel the deploy: {err}', { err: e.message })); }
    cancelling = null;
    await load(true);
  });
  return b;
}

function pointer(cls, text, title) { const p = el('span', 'dp-ptr ' + cls, text); if (title) p.title = title; return p; }

function releaseKnot(rel, count, isLive) {
  const li = el('li', 'dp-knot' + (isLive ? ' is-live' : ''));
  li.append(el('span', 'dp-ring'));
  const b = el('div', 'dp-knot-body');
  if (isLive) b.append(el('span', 'dp-knot-badge', t('Live on mapcouch.com')));
  const tag = ext(`${ghBase()}/releases/tag/${encodeURIComponent(rel.tag)}`, rel.tag, 'dp-tag num');
  b.append(tag);
  const when = el('span', 'dp-knot-when', t('shipped at {time}', { time: pacificTime(rel.at) }));
  when.title = pacificTime(rel.at);
  b.append(when, el('span', 'dp-knot-count', count == null ? '' : tp(count, '{n} merge', '{n} merges')));
  if (rel.redeploys) b.append(el('span', 'dp-knot-count', tp(rel.redeploys, 'redeployed {n} time', 'redeployed {n} times')));
  li.append(b);
  return li;
}

// chito runs the schedule itself: what it does, and what it did last.
function scheduleLine() {
  const b = data.auto || {};
  const p = el('p', 'dp-backup');
  if (!b.enabled) { p.textContent = t('No schedule: deploys run only when you press Deploy (CHITO_DEPLOY_CRON=off).'); return p; }
  if (b.paused) {
    p.append(el('span', 'dp-backup-err', b.pausedAt ? t('Schedule paused at {time}.', { time: pacificTime(b.pausedAt) }) : t('Schedule paused.')),
      ' ', t('chito skips its checks ({when}) until you press Resume schedule; Deploy main still works.', { when: data.schedule.text }));
    return p;
  }
  p.append(t('Schedule: chito checks {when} ({tz}); if main has merges that are not live and nothing is running, it deploys main after its tests (about 10 minutes). The full test run (main-health, daily, or Full test + deploy) is the brake: while it has main red, nothing deploys. A commit whose deploy failed waits for the next merge.', { when: data.schedule.text, tz: data.schedule.tz }));
  if (b.lastAt) {
    const last = el('span', 'dp-backup-last');
    last.append(' ', b.lastAction === 'started' ? t('Last check at {time}: started one.', { time: pacificTime(b.lastAt) }) : t('Last check at {time}: nothing to do ({why}).', { time: pacificTime(b.lastAt), why: String(b.lastAction || '').replace(/^skipped: /, '') }));
    if (b.lastUrl) last.append(' ', ext(b.lastUrl, t('run')));
    p.append(last);
  }
  if (b.lastError) p.append(' ', el('span', 'dp-backup-err', t('Last check failed: {err}', { err: b.lastError })));
  return p;
}

function chain() {
  const ol = el('ol', 'dp-chain');
  const commits = data.commits;
  const liveIdx = commits.findIndex(c => c.sha === data.production);
  const runSha = data.run?.headSha;
  const failSha = data.lastRun && data.lastRun.conclusion !== 'success' ? data.lastRun.headSha : null;

  // The schedule's next stop sits above HEAD while there is something to ship.
  if (shipsNext() && !data.run && data.next) {
    const li = el('li', 'dp-next');
    li.append(el('span', 'dp-clock'));
    li.append(el('div', 'dp-next-body', t('Next scheduled deploy at {time} ({in}) ships from HEAD down to Live', { time: clock(data.next), in: fmtIn(data.next) })));
    ol.append(li);
  }

  // Merges each release carried: from it down to the next older release.
  // The oldest release in the window has no older one to count to, so it shows no count.
  const carried = new Map();
  let prev = null;
  for (let i = 0; i < commits.length; i++) if (commits[i].release) { if (prev != null) carried.set(prev, i - prev); prev = i; }

  let releasesBelow = 0, cut = commits.length;
  if (!showOlder && liveIdx >= 0) {
    for (let i = liveIdx + 1; i < commits.length; i++) if (commits[i].release && ++releasesBelow > OLDER_RELEASES) { cut = i; break; }
  }
  if (liveIdx < 0 && data.production) {
    const li = el('li', 'dp-next');
    li.append(el('span', 'dp-clock'));
    li.append(el('div', 'dp-next-body', t('Live ({sha}) is older than the last {n} merges shown here', { sha: short(data.production), n: commits.length })));
    ol.append(li);
  }

  for (let i = 0; i < cut; i++) {
    const c = commits[i];
    const zone = liveIdx < 0 || i < liveIdx ? 'is-waiting' : 'is-shipped';
    if (c.release) ol.append(releaseKnot(c.release, carried.get(i) ?? null, i === liveIdx));
    const marks = [];
    if (i === 0) marks.push(pointer('ptr-head', 'HEAD', t('Newest merge on main')));
    if (c.green) marks.push(pointer('ptr-green', t('Green'), t('The newest commit the full test run passed')));
    if (data.staging?.up && c.sha === data.staging.sha) marks.push(pointer('ptr-staging', t('Staging'), t('The commit staging runs at {url}', { url: data.staging.url })));
    if (c.sha === runSha) marks.push(pointer('ptr-run', t('Deploying'), t('The deploy running now ships up to here')));
    else if (c.sha === failSha && i < (liveIdx < 0 ? Infinity : liveIdx)) marks.push(data.lastRun.conclusion === 'cancelled'
      ? pointer('ptr-fail', t('Deploy cancelled'), t('The last deploy run was cancelled on this commit'))
      : pointer('ptr-fail', t('Deploy failed'), t('The last deploy run stopped on this commit')));
    const row = commitRow(c, zone + (c.sha === runSha ? ' is-deploying' : ''), marks);
    if (c.sha === runSha) row.querySelector('.dp-title-row').append(cancelButton(data.run));
    ol.append(row);
  }
  const frag = document.createDocumentFragment();
  frag.append(ol);
  if (cut < commits.length || showOlder) {
    const more = el('button', 'btn dp-more', showOlder ? t('Show fewer') : tp(commits.length - cut, 'Show {n} older merge', 'Show {n} older merges'));
    more.addEventListener('click', () => { showOlder = !showOlder; renderDeploy(); });
    frag.append(more);
  }
  return frag;
}

// Tabs: Mapcouch (the deploy page, where deploys are set up) and one per CHITO_COMMIT_REPOS repo (commits only).
const DEPLOY_TAB = 'mapcouch';
function tabKeys() { return [...(hasDeploy ? [DEPLOY_TAB] : []), ...repos.map(r => r.repo)]; }
function currentTab() {
  let saved = null; try { saved = localStorage.getItem('dpTab'); } catch {}
  const keys = tabKeys();
  return keys.includes(saved) ? saved : keys[0];
}
function tabBar(cur) {
  const bar = el('div', 'tabs bl-tabs'); bar.setAttribute('role', 'tablist');
  for (const k of tabKeys()) {
    const b = el('button', 'tab', k === DEPLOY_TAB ? 'Mapcouch' : k.split('/').pop());
    b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(k === cur));
    b.addEventListener('click', () => { try { localStorage.setItem('dpTab', k); } catch {} renderDeploy(); });
    bar.append(b);
  }
  return bar;
}

const FIRST = 10;
function commitsTab(root, r) {
  const base = `https://github.com/${r.repo}`;
  const h = el('div', 'board-head');
  const left = el('div');
  const p = el('p'); p.append(ext(base, r.repo), ' · ', t("merges on main, newest first, from the local clone"));
  left.append(el('h1', null, t('Commits')), p);
  const right = el('div', 'bl-head-right');
  right.append(refreshButton());
  h.append(left, right);
  root.append(h);
  if (r.error) { root.append(el('div', 'board-status', r.error)); return; }
  const all = expanded.has(r.repo);
  const ol = el('ol', 'dp-chain');
  (all ? r.commits : r.commits.slice(0, FIRST)).forEach((c, i) =>
    ol.append(commitRow(c, 'is-shipped', i === 0 ? [pointer('ptr-head', 'HEAD', t('Newest merge on main'))] : [], { base, author: true })));
  root.append(ol);
  if (r.commits.length > FIRST) {
    const more = el('button', 'btn dp-more', all ? t('Show fewer') : tp(r.commits.length - FIRST, 'Show {n} older merge', 'Show {n} older merges'));
    more.addEventListener('click', () => { all ? expanded.delete(r.repo) : expanded.add(r.repo); renderDeploy(); });
    root.append(more);
  }
}

export function renderDeploy() {
  const root = $('#deploy-inner');
  if (!root) return;
  root.textContent = '';
  const cur = currentTab();
  if (tabKeys().length > 1) root.append(tabBar(cur));
  if (cur && cur !== DEPLOY_TAB) { commitsTab(root, repos.find(r => r.repo === cur)); return; }
  if (error) {
    const h = el('div', 'board-head'); const d = el('div'); d.append(el('h1', null, t('Deployment'))); h.append(d);
    root.append(h, el('div', 'board-status', t('Could not read the Mapcouch repo: {err}', { err: error })));
    return;
  }
  if (!data) { root.append(el('div', 'board-status', t('Loading…'))); return; }
  root.append(head(), stats());
  if (data.runsError) root.append(el('div', 'board-status', t('GitHub run status unavailable: {err}', { err: data.runsError })));
  root.append(scheduleLine());
  root.append(chain());
}
