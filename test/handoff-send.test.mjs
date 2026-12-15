// The owner's answers (CHITO-14, CHITO-43): chito owns an answer until something was done with it. A scratch bl DB, the
// real server and a fake claude, for every way an answer used to come back: the other account's session, a usage limit,
// a session that stops without acting, a time gate, tries running out, a chito restart in the middle.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BL = path.join(ROOT, 'backlog', 'bin', 'bl');
const PORT = 22000 + Math.floor(Math.random() * 2000);
const BASE = `http://localhost:${PORT}`;
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chito-ho-')));
const DB = path.join(TMP, 'bl', 'backlog.db');
const CWD = path.join(TMP, 'work');
const CALLS = path.join(TMP, 'calls.jsonl');    // every run of the fake claude: its argv and account
const PLAN = path.join(TMP, 'plan.json');       // what the next runs do, first to last ("idle" when it is empty)
const VERDICT = path.join(TMP, 'verdict.json'); // what the checker says
let srv, env;

const blEnv = { ...process.env, BL_HOME: path.join(TMP, 'bl'), BL_DB: DB, BL_AGENT: 'tester' };
delete blEnv.BL_TICKET; delete blEnv.CLAUDE_CODE_SESSION_ID;
const bl = (...a) => execFileSync(BL, a, { env: blEnv, encoding: 'utf8' }).trim();
const show = key => JSON.parse(bl('show', key, '--json'));
const plan = (...steps) => fs.writeFileSync(PLAN, JSON.stringify(steps));
const verdict = v => fs.writeFileSync(VERDICT, JSON.stringify(v));
const calls = () => (fs.existsSync(CALLS) ? fs.readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const runs = () => calls().filter(c => !c.check);

function transcript() {
  const id = randomUUID(), ts = new Date().toISOString();
  // A long transcript (> 512 KB) whose only permissionMode is on its first entry, like a daemon's brief session.
  const filler = i => ({ type: 'assistant', cwd: CWD, sessionId: id, timestamp: ts, message: { id: `m${i}`, role: 'assistant', model: 'x', content: [{ type: 'text', text: 'x'.repeat(1000) }] } });
  fs.writeFileSync(path.join(TMP, 'projects', '-work', `${id}.jsonl`), [
    { type: 'user', cwd: CWD, sessionId: id, timestamp: ts, permissionMode: 'bypassPermissions', message: { role: 'user', content: 'brief' } },
    ...Array.from({ length: 700 }, (_, i) => filler(i)),
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  return id;
}

async function startServer() {
  srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'], env });
  await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('server did not start')), 15000);
    srv.stdout.on('data', d => { if (String(d).includes(`:${PORT}`)) { clearTimeout(t); ok(); } });
    srv.on('exit', c => { if (c) fail(new Error(`server exited ${c}`)); });
  });
}
const killServer = () => new Promise(r => { srv.once('exit', r); srv.kill('SIGKILL'); });

before(async () => {
  fs.mkdirSync(CWD); fs.mkdirSync(path.join(TMP, 'bl')); fs.mkdirSync(path.join(TMP, 'projects', '-work'), { recursive: true });
  bl('init');
  bl('project', 'add', 'HT', 'handoff test');
  bl('project', 'start', 'HT');
  bl('config', 'global', 'notify_human_cmd', '"true"');
  // Two Claude accounts, as on the owner's machine.
  bl('config', 'global', 'accounts', JSON.stringify([{ name: 'one', dir: '' }, { name: 'two', dir: path.join(TMP, 'acct-two') }]));
  const fake = path.join(TMP, 'fake-claude.mjs');
  fs.writeFileSync(fake, `#!/usr/bin/env node
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const argv = process.argv.slice(2), check = argv.includes('--tools');
const sid = argv[argv.findIndex(a => a === '--resume' || a === '--session-id') + 1], prompt = argv[argv.indexOf('-p') + 1];
const account = process.env.CLAUDE_CONFIG_DIR ? 'two' : 'one';
fs.appendFileSync(${JSON.stringify(CALLS)}, JSON.stringify({ check, argv, sid, prompt, account }) + '\\n');
if (check) { console.log(fs.readFileSync(${JSON.stringify(VERDICT)}, 'utf8')); process.exit(0); }
const steps = JSON.parse(fs.readFileSync(${JSON.stringify(PLAN)}, 'utf8')), step = steps.shift() || 'idle';
fs.writeFileSync(${JSON.stringify(PLAN)}, JSON.stringify(steps));
const key = prompt.match(/HT-\\d+/)[0];
const bl = (...a) => execFileSync(${JSON.stringify(BL)}, a, { env: { ...process.env, BL_HOME: ${JSON.stringify(path.join(TMP, 'bl'))}, BL_DB: ${JSON.stringify(DB)}, CLAUDE_CODE_SESSION_ID: sid }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const [what, arg] = step.split('=');
if (what === 'other-account' && !argv.includes('--allow-account-switch')) { console.log('Failed to resume session: This session was started with a@x.com, and this run would send its history using b@x.com. To continue on the current sign-in, add --allow-account-switch (same session)'); process.exit(1); }
if (what === 'limit') { console.log("You've hit your 5-hour limit. Claude usage limit reached|" + arg); process.exit(1); }
if (what.startsWith('slow')) await new Promise(r => setTimeout(r, Number(arg)));
if (what === 'crash') { console.log('boom'); process.exit(2); }
if (['act', 'other-account', 'slow'].includes(what)) { bl('add', 'HT', 'follow-up from the answers', '--after', key); bl('resolve', key, '-m', 'filed the follow-up'); }
if (what === 'comment' || what === 'refused') bl('comment', key, 'Owner said A.');
if (what === 'fixes') bl('add', 'HT', 'a fix first', '--blocks', key);
if (what === 'park') bl('handoff', key, '--phase', 'parked', '--until', arg, '-m', 'the schedule closes it');
console.log(what === 'refused' ? 'I could not record them: bl requires approval.' : 'ok, noted');
`, { mode: 0o755 });
  env = { ...process.env, BL_HOME: path.join(TMP, 'bl'), BL_DB: DB, CHITO_BL: BL, CHITO_PORT: String(PORT), CHITO_PROJECTS_DIR: path.join(TMP, 'projects'),
    CHITO_CODEX_SESSIONS_DIR: path.join(TMP, 'codex'), CHITO_PI_SESSIONS_DIR: path.join(TMP, 'pi'), CHITO_CACHE_DIR: path.join(TMP, 'cache'),
    CHITO_CLAUDE_BIN: fake, BL_CLAUDE_BIN: fake, CHITO_BG_LOG_DIR: path.join(TMP, 'logs'), CHITO_CLAUDE_FLAGS: '', CHITO_ANSWERS: '1', CHITO_ANSWERS_TICK_MS: '300' };
  delete env.CHITO_BG_PERMISSION_MODE; delete env.CLAUDE_CONFIG_DIR;
  await startServer();
});
after(() => { srv?.kill(); fs.rmSync(TMP, { recursive: true, force: true }); });
beforeEach(() => { fs.rmSync(CALLS, { force: true }); plan(); verdict({ verdict: 'not_handled', missing: ['record the decision and close the ticket'], open_until: null, reason: 'nothing was done' }); bl('account', 'clear'); });

const waitFor = async (fn, what, ms = 30000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 150)); } assert.fail(`timed out: ${what}`); };
const ho = key => show(key).meta.handoff;
const ended = key => waitFor(() => { const h = ho(key); return ['handled', 'parked', 'returned'].includes(h.answer?.state) && h; }, `${key} to end`);
const comments = key => show(key).events.filter(e => e.kind === 'comment').map(e => e.body).join('\n');
const steps = key => show(key).events.filter(e => e.kind === 'answer').map(e => { const d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; return d.why ? `${d.what}:${d.why}` : d.what; });
const waitingKeys = () => JSON.parse(bl('status', '--json')).projects[0].needs_human.map(x => x.key);
const PACKET = { tldr: 'Land it?', summary: 'Land it or not.', body: 'b', asks: [{ q: 'Land it?', options: ['A: yes', 'B: no'] }] };

function ask(title, body = '') {
  const key = bl('add', 'HT', title, '--assignee', 'human', '-b', body || title).match(/HT-\d+/)[0], session = transcript();
  execFileSync(BL, ['handoff', key, '--packet', '-'], { env: { ...blEnv, CLAUDE_CODE_SESSION_ID: session }, input: JSON.stringify(PACKET) });
  return { key, session };
}
async function answer({ key, session }, text = '1. Land it? -> A: yes') {
  const r = await fetch(`${BASE}/api/sessions/${session}/send`, { method: 'POST', headers: { 'x-chito': '1', 'content-type': 'application/json' }, body: JSON.stringify({ text: `[${key} handoff feedback] ${text}`, background: true, ticket: key }) });
  assert.equal(r.status, 200, await r.clone().text());
  return r.json();
}

test('a long transcript resumes in the mode on its first entry, with bl pre-approved; an answer acted on is handled', async () => {
  const t = ask('acts');
  plan('act');
  await answer(t);
  const h = await ended(t.key);
  assert.equal(h.answer.state, 'handled');
  assert.equal(show(t.key).state, 'done');
  const { argv } = runs()[0];
  assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'bypassPermissions');
  assert.match(argv[argv.indexOf('--allowedTools') + 1], /Bash\(bl:\*\)/);
  assert.match(comments(t.key), /Answers sent to session .*\n.*Land it\? -> A: yes/);
  assert.equal(calls().length, 1, 'the rules were enough: no checker call');
  assert.deepEqual(steps(t.key), ['sent', 'handled']);
});

test('the first answer after a restart reaches a session of the other account', async () => {
  await killServer(); await startServer();
  const t = ask('other account');
  plan('other-account');
  await answer(t);
  assert.equal((await ended(t.key)).answer.state, 'handled');
  assert.equal(runs().length, 1, 'the flag was there on the first try');
  assert.ok(runs()[0].argv.includes('--allow-account-switch'));
});

test('one account known, the session from another: sent again at once with the switch', async () => {
  bl('config', 'global', 'accounts', JSON.stringify([{ name: 'one', dir: '' }]));
  try {
    const t = ask('unknown account');
    plan('other-account', 'other-account');
    await answer(t);
    assert.equal((await ended(t.key)).answer.state, 'handled');
    assert.deepEqual(steps(t.key), ['sent', 'retried:account', 'handled']);
  } finally { bl('config', 'global', 'accounts', JSON.stringify([{ name: 'one', dir: '' }, { name: 'two', dir: path.join(TMP, 'acct-two') }])); }
});

test('a usage limit: the other account at once', async () => {
  const t = ask('limit, other free');
  plan(`limit=${Math.floor(Date.now() / 1000) + 3600}`, 'act');
  await answer(t);
  assert.equal((await ended(t.key)).answer.state, 'handled');
  assert.deepEqual(runs().map(r => r.account), ['one', 'two']);
  assert.deepEqual(steps(t.key), ['sent', 'retried:limit', 'handled']);
});

test('both accounts at their limit: queued, off the waiting list, sent after the reset', async () => {
  const t = ask('limit on both'), reset = Math.floor(Date.now() / 1000) + 9;
  plan(`limit=${reset}`, `limit=${reset}`, 'act');
  await answer(t);
  const q = await waitFor(() => { const h = ho(t.key); return h.answer.state === 'queued' && h; }, 'queued');
  assert.equal(q.phase, 'discussing'); assert.equal(q.answer.reason, 'limit'); assert.ok(Date.parse(q.answer.until) >= reset * 1000);
  assert.ok(!waitingKeys().includes(t.key));
  assert.match(bl('answers'), /now 1 in hand/);
  assert.equal((await ended(t.key)).answer.state, 'handled');
  assert.ok(Date.now() >= reset * 1000);
  assert.equal(runs().length, 3);
  assert.match(runs()[2].prompt, /Land it\? -> A: yes/);
});

test('a session that stops without acting is resumed with what is missing, then it is handled', async () => {
  const t = ask('idle once');
  plan('idle', 'act');
  await answer(t);
  assert.equal((await ended(t.key)).answer.state, 'handled');
  assert.equal(runs()[1].sid, t.session);
  assert.match(runs()[1].prompt, /record the decision and close the ticket[\s\S]*Land it\? -> A: yes/);
  assert.deepEqual(steps(t.key), ['sent', 'retried:nudge', 'handled']);
});

test('nothing to do on a time gate: parked until its date, never asked again', async () => {
  const until = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 16) + 'Z';
  const t = ask(`Gate: pilot week elapsed (not before ${until})`);
  verdict({ verdict: 'nothing', missing: [], open_until: null, reason: 'The schedule closes it.' });
  await answer(t, 'leave it to the schedule');
  const h = await ended(t.key);
  assert.equal(h.answer.state, 'parked'); assert.equal(h.phase, 'parked');
  assert.ok(Date.parse(h.park.until) > Date.parse(until) && Date.parse(h.park.until) < Date.parse(until) + 36e5);
  assert.ok(!waitingKeys().includes(t.key));
  assert.equal(runs().length, 1);
  // The session records the answer on the gate: the rules know, no checker call.
  const g = ask(`Gate: another (not before ${until})`);
  fs.rmSync(CALLS); plan('comment');
  await answer(g, 'A');
  assert.equal((await ended(g.key)).phase, 'parked');
  assert.equal(calls().length, 1);
});

test('a parked date that passes brings it back saying so; work asked for brings it back when it lands', async () => {
  const t = ask('parks itself');
  plan(`park=${new Date(Date.now() + 6000).toISOString()}`);
  await answer(t);
  assert.equal((await ended(t.key)).phase, 'parked');
  const h = await waitFor(() => { const x = ho(t.key); return x.phase === 'awaiting' && x; }, 'the date');
  assert.equal(h.back.kind, 'date'); assert.match(h.back.why, /Parked until .* still open/);
  const f = ask('fix first');
  plan('fixes');
  await answer(f, 'fix the label first');
  assert.equal((await ended(f.key)).phase, 'parked');
  bl('cancel', show(f.key).blockers[0].key ?? show(f.key).blockers[0]);
  const b = await waitFor(() => { const x = ho(f.key); return x.phase === 'awaiting' && x; }, 'the fix');
  assert.equal(b.back.kind, 'landed');
});

test('tries run out: back with what failed and the answer kept; Retry sends it again', async () => {
  const t = ask('never acts');
  plan('idle', 'refused', 'crash');
  await answer(t);
  const h = await ended(t.key);
  assert.equal(h.answer.state, 'returned'); assert.equal(h.phase, 'awaiting');
  assert.equal(h.back.kind, 'failed'); assert.match(h.back.why, /crashed \(exit 2\): boom/); assert.match(h.back.text, /Land it\? -> A: yes/);
  assert.deepEqual(steps(t.key), ['sent', 'retried:nudge', 'retried:fresh', 'returned']);
  const last = runs()[2];
  assert.ok(last.argv.includes('--session-id')); assert.notEqual(last.sid, t.session);
  assert.match(last.prompt, /Land it or not\.[\s\S]*Land it\? -> A: yes[\s\S]*bl command was refused/);
  assert.equal(runs().length, 3, 'two automatic retries, no more');
  assert.deepEqual(h.answers, { sent: 1, retried: 2, returned: 1 });
  assert.ok(waitingKeys().includes(t.key));
  plan('act');
  const r = await fetch(`${BASE}/api/answers/${t.key}/retry`, { method: 'POST', headers: { 'x-chito': '1' } });
  assert.equal(r.status, 200, await r.clone().text());
  const again = await ended(t.key);
  assert.equal(again.answer.state, 'handled'); assert.equal(again.back, undefined);
});

test('marked done on the board while the session did nothing: it still has to be acted on, else it reopens', async () => {
  const t = ask('marked done');
  plan('slow-idle=2500', 'idle', 'idle');
  await answer(t);
  execFileSync(BL, ['resolve', t.key], { env: { ...blEnv, BL_AGENT: 'chito' } });
  const h = await ended(t.key);
  assert.equal(h.answer.state, 'returned'); assert.equal(show(t.key).state, 'todo');
});

test('chito restarts in the middle of a run: the next one sees it through', async () => {
  const t = ask('restart, acts'), u = ask('restart, idle');
  plan('slow=4000');
  await answer(t);
  await waitFor(() => ho(t.key).answer.state === 'running', 'running');
  await killServer();
  assert.ok(!waitingKeys().includes(t.key), 'still in hand while chito is down');
  await startServer();
  assert.equal((await ended(t.key)).answer.state, 'handled');
  assert.equal(runs().length, 1, 'the run went on by itself; nothing was sent twice');
  // It ended while chito was down, without acting.
  fs.rmSync(CALLS); plan('idle', 'act');
  await answer(u);
  await killServer(); await new Promise(r => setTimeout(r, 1500)); await startServer();
  assert.equal((await ended(u.key)).answer.state, 'handled');
});

test('the owner adds to an answer in hand: one answer, both parts; the stale tldr goes', async () => {
  const t = ask('adds more');
  bl('tldr', t.key, '--by', 'chito', 'Your answers did not get through: the session stopped without acting.');
  plan('slow-idle=2500', 'act');
  await answer(t, 'first part');
  await answer(t, 'second part');
  await waitFor(() => show(t.key).state === 'done', 'done');
  assert.match(runs().at(-1).prompt, /first part[\s\S]*second part/);
  assert.equal(show(t.key).meta.tldr.text, 'Land it?');
});

test('board actions run bl (Accept / approve does not throw "timeout is not defined")', async () => {
  const { key } = ask('accept me');
  const r = await fetch(`${BASE}/api/backlog/action`, { method: 'POST', headers: { 'x-chito': '1', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'ticket-comment', key, value: 'accepted from the board' }) });
  assert.equal(r.status, 200, await r.clone().text());
  assert.match(comments(key), /accepted from the board/);
});
