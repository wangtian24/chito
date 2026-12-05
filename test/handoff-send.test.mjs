// Handoff answers sent from the board (CHITO-14): chito keeps them in the ticket's history, finds the permission mode of
// a long transcript recorded only near its top, and when the headless run ends without touching the ticket, brings it
// back to the human as waiting (reopening it if they marked it done meanwhile). Uses a scratch bl DB and a fake claude.
import test, { before, after } from 'node:test';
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-ho-'));
const DB = path.join(TMP, 'bl', 'backlog.db');
const CWD = path.join(TMP, 'work');
const ARGS_OUT = path.join(TMP, 'args.json');
const MODE = path.join(TMP, 'mode');   // what the fake claude does: "idle", "blocked" or "act <KEY>"
const ID = randomUUID();
let srv;

const blEnv = { ...process.env, BL_HOME: path.join(TMP, 'bl'), BL_DB: DB, BL_AGENT: 'tester' };
delete blEnv.BL_TICKET; delete blEnv.CLAUDE_CODE_SESSION_ID;
const bl = (...a) => execFileSync(BL, a, { env: blEnv, encoding: 'utf8' }).trim();
const show = key => JSON.parse(bl('show', key, '--json'));

before(async () => {
  fs.mkdirSync(CWD); fs.mkdirSync(path.join(TMP, 'bl'));
  bl('init');
  bl('project', 'add', 'HT', 'handoff test');
  const proj = path.join(TMP, 'projects', '-work');
  fs.mkdirSync(proj, { recursive: true });
  const ts = new Date().toISOString();
  // A long transcript (> 512 KB) whose only permissionMode is on its first entry, like a daemon's brief session.
  const filler = { type: 'assistant', cwd: CWD, sessionId: ID, timestamp: ts, message: { id: 'm', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'x'.repeat(1000) }] } };
  fs.writeFileSync(path.join(proj, `${ID}.jsonl`), [
    { type: 'user', cwd: CWD, sessionId: ID, timestamp: ts, permissionMode: 'bypassPermissions', message: { role: 'user', content: 'brief' } },
    ...Array.from({ length: 700 }, (_, i) => ({ ...filler, message: { ...filler.message, id: `m${i}` } })),
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  const fake = path.join(TMP, 'fake-claude.mjs');
  fs.writeFileSync(fake, `#!/usr/bin/env node
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
fs.writeFileSync(${JSON.stringify(ARGS_OUT)}, JSON.stringify({ argv: process.argv.slice(2) }));
const [mode, key] = fs.readFileSync(${JSON.stringify(MODE)}, 'utf8').trim().split(' ');
if (mode === 'act') execFileSync(${JSON.stringify(BL)}, ['add', 'HT', 'follow-up from the answers', '--after', key], { env: { ...process.env, BL_DB: ${JSON.stringify(DB)}, BL_AGENT: 'cc:fake' } }), execFileSync(${JSON.stringify(BL)}, ['resolve', key, '-m', 'filed the follow-up'], { env: { ...process.env, BL_DB: ${JSON.stringify(DB)}, BL_AGENT: 'cc:fake' } });
if (mode === 'actblocked') execFileSync(${JSON.stringify(BL)}, ['comment', key, 'on it'], { env: { ...process.env, BL_DB: ${JSON.stringify(DB)}, BL_AGENT: 'cc:fake' } });
console.log(mode === 'blocked' || mode === 'actblocked' ? 'I could not record them: bl requires approval.' : 'ok, done');
`, { mode: 0o755 });
  const env = { ...process.env, BL_HOME: path.join(TMP, 'bl'), BL_DB: DB, CHITO_BL: BL, CHITO_PORT: String(PORT), CHITO_PROJECTS_DIR: path.join(TMP, 'projects'), CHITO_CLAUDE_BIN: fake, CHITO_BG_LOG_DIR: path.join(TMP, 'logs'), CHITO_CLAUDE_FLAGS: '' };
  delete env.CHITO_BG_PERMISSION_MODE;
  srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'], env });
  await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('server did not start')), 15000);
    srv.stdout.on('data', d => { if (String(d).includes(`:${PORT}`)) { clearTimeout(t); ok(); } });
    srv.on('exit', c => fail(new Error(`server exited ${c}`)));
  });
});
after(() => { srv?.kill(); fs.rmSync(TMP, { recursive: true, force: true }); });

const waitFor = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 100)); } return false; };
const idle = async () => !(await (await fetch(`${BASE}/api/sessions/${ID}`)).json()).meta.bg;

function humanTicket(title) {
  const key = bl('add', 'HT', title, '--assignee', 'human').match(/HT-\d+/)[0];
  bl('handoff', key, '--phase', 'discussing');
  return key;
}
async function sendAnswers(key, mode, beforeExit) {
  fs.writeFileSync(MODE, mode);
  fs.rmSync(ARGS_OUT, { force: true });
  const r = await fetch(`${BASE}/api/sessions/${ID}/send`, { method: 'POST', headers: { 'x-chito': '1', 'content-type': 'application/json' }, body: JSON.stringify({ text: `[${key} handoff feedback] 1. Land it? -> yes`, background: true, ticket: key }) });
  assert.equal(r.status, 200, await r.clone().text());
  beforeExit?.();
  assert.ok(await waitFor(idle), 'run finished');
  // the post-run check runs right after the exit; give it a moment
  await new Promise(r => setTimeout(r, 1500));
}
const comments = key => show(key).events.filter(e => e.kind === 'comment').map(e => e.body);

test('a long transcript resumes in the mode on its first entry, with bl pre-approved', async () => {
  const key = humanTicket('mode check');
  await sendAnswers(key, `act ${key}`);
  const { argv } = JSON.parse(fs.readFileSync(ARGS_OUT, 'utf8'));
  assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'bypassPermissions');
  assert.match(argv[argv.indexOf('--allowedTools') + 1], /Bash\(bl:\*\)/);
});

test('a session that acts on the answers is left alone', async () => {
  const key = humanTicket('acts');
  await sendAnswers(key, `act ${key}`);
  const t = show(key);
  assert.equal(t.state, 'done');
  assert.match(comments(key).join('\n'), /Answers sent to session .*\n.*Land it\? -> yes/);
  assert.doesNotMatch(comments(key).join('\n'), /back with you/);
});

test('a session that does nothing brings the ticket back as waiting, even after Mark done', async () => {
  const key = humanTicket('idle');
  await sendAnswers(key, 'idle', () => execFileSync(BL, ['resolve', key], { env: { ...blEnv, BL_AGENT: 'chito' } }));   // the board's Mark done
  const t = show(key);
  assert.equal(t.state, 'todo');
  assert.equal(t.meta.handoff.phase, 'awaiting');
  const c = comments(key).join('\n');
  assert.match(c, /Land it\? -> yes/, 'answers kept');
  assert.match(c, /ended without acting on your answers.*\n.*ok, done/);
  assert.match(t.meta.tldr?.text || '', /did not get through/);
});

test('a session whose last message reports a block brings it back too', async () => {
  const key = humanTicket('blocked');
  await sendAnswers(key, 'blocked');
  const t = show(key);
  assert.equal(t.meta.handoff.phase, 'awaiting');
  assert.match(comments(key).join('\n'), /requires approval/);
});

test('a session that commented but says bl was refused brings it back', async () => {
  const key = humanTicket('half');
  await sendAnswers(key, `actblocked ${key}`);
  assert.equal(show(key).meta.handoff.phase, 'awaiting');
  assert.match(comments(key).join('\n'), /reported that bl was refused/);
});

test('board actions run bl (Accept / approve does not throw "timeout is not defined")', async () => {
  const key = humanTicket('accept me');
  const r = await fetch(`${BASE}/api/backlog/action`, { method: 'POST', headers: { 'x-chito': '1', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'ticket-comment', key, value: 'accepted from the board' }) });
  assert.equal(r.status, 200, await r.clone().text());
  assert.match(comments(key).join('\n'), /accepted from the board/);
});
