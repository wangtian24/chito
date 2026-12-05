// bl move-project (CHITO-BOTS-6): a moved ticket's old key still opens it in chito.
// Builds a scratch backlog with the real bl, moves a ticket, and starts chito on it.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scratchEnv } from './scratch-env.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 20000 + Math.floor(Math.random() * 2000);
const BASE = `http://localhost:${PORT}`;
const HOMEDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-move-'));
const DB = path.join(HOMEDIR, 't.db');
const benv = { ...process.env, BL_HOME: HOMEDIR, BL_DB: DB, BL_AGENT: 'test', BL_TICKET: '' };
const bl = (...a) => execFileSync('python3', [path.join(ROOT, 'backlog/bin/bl'), ...a], { env: benv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let srv;

before(async () => {
  bl('project', 'add', 'OLDP', 'Old'); bl('project', 'add', 'NEWP', 'New');
  bl('add', 'OLDP', 'one'); bl('add', 'OLDP', 'two', '--after', 'OLDP-1');
  bl('move-project', 'OLDP-2', 'NEWP');
  const env = { ...process.env, ...(await scratchEnv()), CHITO_PORT: String(PORT), CHITO_BACKLOG_DB: DB, BL_DB: DB, BL_HOME: HOMEDIR };
  srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('server did not start')), 10000);
    srv.stdout.on('data', d => { if (String(d).includes(`:${PORT}`)) { clearTimeout(t); ok(); } });
    srv.on('exit', c => fail(new Error(`server exited ${c}`)));
  });
});
after(() => { srv?.kill(); fs.rmSync(HOMEDIR, { recursive: true, force: true }); });

const get = p => fetch(BASE + p, { redirect: 'manual' });

test('the API answers the old key with the moved ticket', async () => {
  const r = await get('/api/backlog/ticket/OLDP-2');
  assert.equal(r.status, 200);
  const t = await r.json();
  assert.equal(t.key, 'NEWP-1');
  assert.equal(t.project, 'NEWP');
  assert.deepEqual(t.blockers.map(b => b.key), ['OLDP-1']);
  assert.ok(t.events.some(e => e.kind === 'moved'));
});

test('old ticket URLs redirect to the new key; live keys and other pages do not', async () => {
  for (const [from, to] of [['/projects/OLDP/OLDP-2', '/projects/NEWP/NEWP-1'], ['/projects/OLDP?ticket=OLDP-2', '/projects/OLDP?ticket=NEWP-1']]) {
    const r = await get(from);
    assert.equal(r.status, 302, from);
    assert.equal(r.headers.get('location'), to, from);
  }
  for (const p of ['/projects/NEWP/NEWP-1', '/projects/OLDP/OLDP-1', '/projects/OLDP']) assert.equal((await get(p)).status, 200, p);
});
