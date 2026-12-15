// Bots API (lib/bots.js): status and spend helpers, the send/open routing by who holds the session (mocked deps), and
// a real chito server over a scratch backlog DB with a fake claude: /api/bots cards, a bot's first message starting its
// session through `bl bot chat`, the conversation in /api/bots/NAME, the one-run-at-a-time guard, spend today.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { botStatus, botError, transcriptSpend, startOfToday, sendToBot, openBot, openCommand } from '../lib/bots.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BL = path.join(ROOT, 'backlog/bin/bl');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-bots-'));
const PORT = 22000 + Math.floor(Math.random() * 2000);
const BASE = `http://localhost:${PORT}`;
const PROJ = path.join(TMP, 'projects');
const CALLS = path.join(TMP, 'claude-calls.jsonl');
const env = { ...process.env, BL_HOME: TMP, BL_DB: path.join(TMP, 't.db'), BL_AGENT: 'test', CLAUDE_CODE_SESSION_ID: '', BL_TICKET: '', BL_BOT: '' };
const bl = (args, input) => new Promise((ok, fail) => {
  const c = execFile('python3', [BL, ...args], { env, timeout: 30000 }, (err, out, errOut) => (err ? fail(new Error(errOut || err.message)) : ok(out)));
  c.stdin.end(input ?? '');
});
let srv;

// Fake claude: logs argv/cwd/BL_BOT, writes the turn into a transcript under PROJ (so chito sees the conversation, with
// Sonnet usage for spend), prints the JSON result. A prompt containing "slow" takes 4 s (time to queue, steer and remove meanwhile).
const FAKE = `#!/usr/bin/env python3
import json, os, sys, time, datetime
a = sys.argv[1:]
with open(${JSON.stringify(CALLS)}, "a") as f:
    f.write(json.dumps({"argv": a, "cwd": os.getcwd(), "bl_bot": os.environ.get("BL_BOT")}) + "\\n")
sid = a[a.index("--session-id") + 1] if "--session-id" in a else a[a.index("--resume") + 1]
prompt = a[a.index("-p") + 1]
if "slow" in prompt: time.sleep(4)
d = os.path.join(${JSON.stringify(PROJ)}, "-bots")
os.makedirs(d, exist_ok=True)
ts = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
reply = "Seeded and ready." if "--session-id" in a else "Echo: " + prompt
n = sum(1 for _ in open(os.path.join(d, sid + ".jsonl"))) if os.path.exists(os.path.join(d, sid + ".jsonl")) else 0
with open(os.path.join(d, sid + ".jsonl"), "a") as f:
    f.write(json.dumps({"type": "user", "cwd": os.getcwd(), "sessionId": sid, "timestamp": ts, "message": {"role": "user", "content": prompt[:200]}}) + "\\n")
    f.write(json.dumps({"type": "assistant", "cwd": os.getcwd(), "sessionId": sid, "timestamp": ts, "message": {"id": "m%d" % n, "role": "assistant",
        "model": "claude-sonnet-5-5", "content": [{"type": "text", "text": reply}],
        "usage": {"input_tokens": 100000, "output_tokens": 10000, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}}}) + "\\n")
print(json.dumps({"type": "result", "session_id": sid, "result": reply}))
`;

before(async () => {
  fs.mkdirSync(PROJ, { recursive: true });
  const fake = path.join(TMP, 'fake-claude');
  fs.writeFileSync(fake, FAKE, { mode: 0o755 });
  env.BL_CLAUDE_BIN = fake;
  await bl(['team', 'add', 'GROWTH', 'Growth', '--desk', 'MC-GROWTH', '--numbers', 'Sign-ups per week', '--charter', 'Get people and keep them.']);
  await bl(['add', 'MC-GROWTH', 'Pick the launch date', '--assignee', 'human']);
  await bl(['team', 'add', 'OPS', 'Ops', '--desk', 'MC-OPS']);
  await bl(['bot', 'add', 'cos', '--role', 'cos']);
  await bl(['bot', 'add', 'growth', '--role', 'head', '--team', 'GROWTH']);
  srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...env, CHITO_PORT: String(PORT), CHITO_BL: BL, CHITO_PROJECTS_DIR: PROJ, CHITO_CACHE_DIR: path.join(TMP, 'cache'),
      CHITO_CODEX_SESSIONS_DIR: path.join(TMP, 'codex'), CHITO_PI_SESSIONS_DIR: path.join(TMP, 'pi'), CHITO_BG_LOG_DIR: path.join(TMP, 'logs'),
      CHITO_PULSE_TEAMS: path.join(TMP, 'none.json') },
  });
  await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('server did not start')), 15000);
    srv.stdout.on('data', d => { if (String(d).includes(`:${PORT}`)) { clearTimeout(t); ok(); } });
    srv.on('exit', c => fail(new Error(`server exited ${c}`)));
  });
});
after(() => { srv?.kill(); fs.rmSync(TMP, { recursive: true, force: true }); });

const get = async p => { const r = await fetch(BASE + p); return { status: r.status, body: await r.json() }; };
const post = async (p, body, headers = { 'x-chito': '1' }) => {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const waitFor = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 150)); } return null; };
const calls = () => fs.existsSync(CALLS) ? fs.readFileSync(CALLS, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];

test('botStatus: fresh claim or own run = thinking, live with a terminal = terminal, live headless = thinking', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(botStatus({ status: 'asleep' }, { now }), 'asleep');
  assert.equal(botStatus({ status: 'thinking', updated: '2026-12-05T11:55:00Z' }, { now }), 'thinking');
  assert.equal(botStatus({ status: 'thinking', updated: '2026-12-05T11:00:00Z' }, { now }), 'asleep');   // stale claim
  assert.equal(botStatus({ status: 'asleep' }, { now, running: true }), 'thinking');
  assert.equal(botStatus({ status: 'asleep' }, { now, live: { pid: 1 }, tty: 'ttys003' }), 'terminal');
  assert.equal(botStatus({ status: 'asleep' }, { now, live: { pid: 1 }, tty: null }), 'thinking');
});

test('botError: meta.account_error (a session from another Claude account) shows on the card; none without it', () => {
  const text = 'session 49100ead was started under another Claude account and can\'t resume on this one.';
  assert.deepEqual(botError({ name: 'acct-x', meta: JSON.stringify({ account_error: { at: '2026-12-13T09:00:00Z', text } }) }),
    { at: '2026-12-13T09:00:00Z', text, kind: 'account' });
  assert.equal(botError({ name: 'acct-y', meta: '{}' }), null);
  assert.equal(botError({ name: 'acct-z', meta: 'not json' }), null);
});

test('transcriptSpend: today\'s assistant usage once per message id, priced', () => {
  const f = path.join(TMP, 'spend.jsonl');
  const u = { input_tokens: 1e6, output_tokens: 0 };
  const line = (ts, id, model = 'claude-sonnet-5-5') => JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model, usage: u } });
  const today = new Date(startOfToday() + 3600e3).toISOString(), old = new Date(startOfToday() - 3600e3).toISOString();
  fs.writeFileSync(f, [line(today, 'a'), line(today, 'a'), line(today, 'b'), line(old, 'c'), line(today, 'd', '<synthetic>')].join('\n') + '\n');
  assert.equal(transcriptSpend(f, startOfToday()), 4);   // 2 messages x 1M input x $2 (Sonnet 5.5)
  assert.equal(transcriptSpend(path.join(TMP, 'missing.jsonl'), startOfToday()), 0);
});

// Mocked deps for the routing branches that need a live terminal (the server can't fake one).
function deps(over = {}) {
  const log = [];
  return {
    log, bl: '/x/bl', blEnv: { BL_HOME: '/tmp/b h' }, bgEnv: () => ({}), bgRuns: new Map(),
    run: async (args, input) => { log.push(['bl', args, input]); if (args[0] === 'bot') return JSON.stringify({ name: 'cos', role: 'cos', cwd: '/h/cos', status: 'asleep', current_session: 'S1', sessions: [] }); return '{"id": 7}'; },
    liveSessions: () => new Map(over.live ? [['S1', over.live]] : []), liveTty: async () => over.tty ?? null,
    focusExisting: async (id, text) => { log.push(['focus', id, text]); return over.focus || null; },
    openInTerminal: async cmd => { log.push(['open', cmd]); },
    startBackground: async (meta, text, onExit, cmd) => { log.push(['bg', meta, cmd.args, cmd.input]); return { pid: 1 }; },
    ...over.deps,
  };
}

test('sendToBot: terminal idle = typed, terminal busy = queued with bl msg send, headless holder = 409, nobody = bl bot chat', async () => {
  let d = deps({ live: { pid: 9, status: 'idle' }, tty: 'ttys001', focus: { state: 'focused' } });
  let r = await sendToBot(d, 'cos', 'hi\nthere');
  assert.equal(r.body.action, 'typed');
  assert.deepEqual(d.log.find(x => x[0] === 'focus'), ['focus', 'S1', 'hi there']);

  d = deps({ live: { pid: 9, status: 'busy' }, tty: 'ttys001' });
  r = await sendToBot(d, 'cos', 'queue me');
  assert.deepEqual([r.status, r.body.action, r.body.id], [200, 'queued', 7]);
  assert.deepEqual(d.log.find(x => x[0] === 'bl' && x[1][0] === 'msg'), ['bl', ['msg', 'send', 'S1', '-', '--json'], 'queue me']);

  d = deps({ live: { pid: 9, status: 'busy' }, tty: null });
  r = await sendToBot(d, 'cos', 'x');
  assert.equal(r.status, 409);
  assert.ok(!d.log.some(x => x[0] === 'bg'));

  d = deps();
  r = await sendToBot(d, 'cos', 'go');
  assert.equal(r.body.action, 'background');
  const bg = d.log.find(x => x[0] === 'bg');
  assert.deepEqual(bg[2], ['bot', 'chat', 'cos', '-m', '-']);   // the text goes on stdin, never as an argument
  assert.equal(bg[3], 'go');
  assert.equal(bg[1].cwd, '/h/cos');
  assert.ok(d.bgRuns.has('bot-cos'), 'holds the bot\'s run slot');
  r = await sendToBot(d, 'cos', 'again');
  assert.equal(r.status, 409);

  // two sends at once: one run, the other refused (the slot is taken before any await)
  d = deps();
  const both = await Promise.all([sendToBot(d, 'cos', 'a'), sendToBot(d, 'cos', 'b')]);
  assert.deepEqual(both.map(x => x.status).sort(), [200, 409]);
  assert.equal(d.log.filter(x => x[0] === 'bg').length, 1);

  // an idle terminal never gets a ! or / message typed in (shell / slash command): queued instead
  d = deps({ live: { pid: 9, status: 'idle' }, tty: 'ttys001', focus: { state: 'focused' } });
  r = await sendToBot(d, 'cos', '!rm -rf x');
  assert.equal(r.body.action, 'queued');
  assert.ok(!d.log.some(x => x[0] === 'focus'));
});

test('openBot: focuses its terminal, else opens bl bot open in a new one; refused while thinking', async () => {
  let d = deps({ live: { pid: 9, status: 'idle' }, tty: 'ttys001', focus: { state: 'focused' } });
  assert.equal((await openBot(d, 'cos')).body.action, 'focused');
  d = deps();
  const r = await openBot(d, 'cos');
  assert.equal(r.body.action, 'opened');
  assert.equal(d.log.find(x => x[0] === 'open')[1], `cd '/h/cos' && BL_HOME='/tmp/b h' '/x/bl' bot open cos`);
  assert.equal(openCommand({ bl: 'bl', blEnv: {} }, { cwd: '/h', name: 'g' }), `cd '/h' && 'bl' bot open g`);
  d = deps({ live: { pid: 9 }, tty: null });
  assert.equal((await openBot(d, 'cos')).status, 409);
});

test('server: /api/bots cards, first chat starts a session via bl bot chat, conversation, one run at a time, spend', async () => {
  let r = await get('/api/bots');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.bots.map(b => [b.name, b.role, b.team, b.status]), [['cos', 'cos', null, 'asleep'], ['growth', 'head', 'GROWTH', 'asleep']]);
  const [cos, growth] = r.body.bots;
  assert.equal(cos.waiting, 1);   // the CoS sees everything waiting on you
  assert.equal(growth.waiting, 1);
  assert.equal(growth.numbers, 'Sign-ups per week');
  assert.equal(growth.spendToday, 0);
  assert.equal(growth.unread, null);   // no inbox table yet (M3)
  assert.deepEqual(r.body.headless, ['OPS']);
  assert.equal(r.body.you.waiting, 1);

  r = await get('/api/bots/cos');
  assert.equal(r.body.session, null);
  assert.deepEqual(r.body.chain, []);
  assert.equal((await get('/api/bots/nope')).status, 404);
  assert.equal((await get('/api/bots/Bad%20Name')).status, 400);
  assert.equal((await get('/api/bots/%E0')).status, 400);   // a malformed escape
  assert.equal((await post('/api/bots/cos/send', { text: 'x' }, {})).status, 405);   // no x-chito header
  assert.equal((await post('/api/bots/cos/send', { text: '  ' })).status, 400);
  assert.equal((await post('/api/bots/nope/send', { text: 'x' })).status, 404);

  r = await post('/api/bots/cos/send', { text: 'What waits on me?' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.action, 'starting');
  const d = await waitFor(async () => { const x = (await get('/api/bots/cos')).body; return x.session?.items.some(i => i.kind === 'assistant' && JSON.stringify(i).includes('Echo: What waits on me?')) && x.bot.status === 'asleep' ? x : null; });
  assert.ok(d, 'the reply shows in the conversation');
  assert.equal(d.chain.length, 1);
  const sid = d.session.id;
  const [start, turn] = calls();
  assert.equal(start.argv[0], '--session-id');
  assert.deepEqual(turn.argv.slice(0, 2), ['--resume', sid]);
  assert.equal(turn.bl_bot, 'cos');
  assert.equal(fs.realpathSync(turn.cwd), fs.realpathSync(path.join(TMP, 'bots', 'cos')));
  assert.ok(turn.argv[turn.argv.indexOf('--disallowedTools') + 1].includes('Bash(bl run:*)'));

  // a second message resumes the same session; while it runs, more sends wait in the chat queue (CHITO-45): a removed
  // one never goes; a steer the (hook-less) fake never takes is taken back when the turn ends; the rest go as ONE next turn
  r = await post('/api/bots/cos/send', { text: 'slow one' });
  assert.equal(r.body.action, 'background');
  const busy = await post('/api/bots/cos/send', { text: 'too soon' });
  assert.equal(busy.status, 200, JSON.stringify(busy.body));
  assert.equal(busy.body.action, 'waiting');
  const drop = await post('/api/bots/cos/send', { text: 'drop me' });
  assert.equal((await post('/api/bots/cos/unqueue', { id: drop.body.item.id })).status, 200);   // at once: the turn must still run
  const steer = await post('/api/bots/cos/send', { text: 'steer me', steer: true });
  assert.equal(steer.body.action, 'steering', JSON.stringify(steer.body));
  const msg = JSON.parse(await bl(['msg', 'show', String(steer.body.item.msg), '--json']));
  assert.equal(msg.session_id, sid); assert.equal(msg.delivered, null);   // a messages row for the running session's hook
  assert.equal((await post('/api/bots/cos/unqueue', { id: 99999 })).status, 404);
  let det = (await get('/api/bots/cos')).body;
  assert.equal(det.bot.status, 'thinking');
  assert.deepEqual(det.queue.map(x => [x.text, x.state]), [['too soon', 'queued'], ['drop me', 'canceled'], ['steer me', 'steering']]);
  assert.ok(await waitFor(async () => calls().length === 4 && (await get('/api/bots/cos')).body.bot.status === 'asleep', 20000), 'the queue ran as the next turn');
  assert.deepEqual(calls()[2].argv.slice(0, 2), ['--resume', sid]);
  assert.equal(calls()[2].argv[calls()[2].argv.indexOf('-p') + 1], 'slow one');
  assert.equal(calls()[3].argv[calls()[3].argv.indexOf('-p') + 1], 'too soon\n\nsteer me');
  assert.equal(JSON.parse(await bl(['msg', 'show', String(steer.body.item.msg), '--json'])).via, 'withdrawn');   // the hook can't hand it over again
  det = (await get('/api/bots/cos')).body;
  assert.deepEqual(det.queue.map(x => x.state), ['sent', 'canceled', 'sent']);
  await new Promise(ok => setTimeout(ok, 3500));   // a later drain sends nothing more
  assert.equal(calls().length, 4);

  // the session viewer's send on a bot's session goes the bot's way (its flags, its claim), not chito's generic resume
  r = await post(`/api/sessions/${sid}/send`, { text: '--force me', background: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.action, 'background');
  assert.ok(await waitFor(async () => calls().length === 5 && (await get('/api/bots/cos')).body.bot.status === 'asleep'));
  const v = calls()[4].argv;
  assert.equal(v[v.indexOf('-p') + 1], '--force me');   // a dash message reaches claude intact
  assert.ok(v.includes('--disallowedTools'));
  assert.equal(calls()[4].bl_bot, 'cos');

  // spend today: 5 Sonnet turns x (100k in x $2 + 10k out x $10) / 1M = $1.50
  r = await get('/api/bots');
  assert.equal(r.body.bots[0].spendToday, 1.5);
  assert.equal(r.body.bots[0].current_session, sid);
});

test('server: /org and /org/NAME serve the app; org.js and org.css are served', async () => {
  for (const p of ['/org', '/org/cos', '/org/cos/summary']) { const x = await fetch(BASE + p); assert.equal(x.status, 200); assert.match(await x.text(), /org\.css/); }
  assert.equal((await fetch(BASE + '/org.js')).status, 200);
  assert.equal((await fetch(BASE + '/org.css')).status, 200);
});

test('server: /api/bots/brief is the CoS morning brief (none, then the one bot brief stored); brief.js is served', async () => {
  let r = await get('/api/bots/brief');
  assert.equal(r.status, 200);
  assert.equal(r.body.brief, null);
  const text = '*TL;DR*\n- Sign-ups up\n*Teams*\n- Growth: 41/wk · blog live · nothing';
  const was = env.BL_BOT; env.BL_BOT = 'cos'; env.CHITO_URL = 'http://127.0.0.1:9';
  try { await bl(['bot', 'brief', '-'], text); } finally { env.BL_BOT = was; delete env.CHITO_URL; }
  r = await get('/api/bots/brief');
  assert.equal(r.body.brief.body, text);
  assert.equal(r.body.brief.bot, 'cos');
  assert.ok(r.body.brief.post);
  assert.equal(r.body.fresh, r.body.brief.day === r.body.today);
  assert.equal((await fetch(BASE + '/brief.js')).status, 200);
});
