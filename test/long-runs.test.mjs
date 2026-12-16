// Runs past long_run_minutes (CHITO-47) are marked wherever running tickets are listed; shorter ones only show their time.
// A scratch backlog, a real browser. SHOTS=dir saves screenshots.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BL = path.join(ROOT, 'backlog/bin/bl');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-lr-'));
const sub = n => { const p = path.join(dir, n); fs.mkdirSync(p, { recursive: true }); return p; };
const ENV = { ...process.env, BL_HOME: sub('home'), CHITO_BL: BL, BL_AGENT: 'daemon:1:1', CLAUDE_CODE_SESSION_ID: '',
  CHITO_WO_STATE: path.join(dir, 'wo.json'), CHITO_WO_SETTINGS: path.join(dir, 'wo-settings.json'),
  CHITO_PROJECTS_DIR: sub('projects'), CHITO_CODEX_SESSIONS_DIR: sub('codex'), CHITO_PI_SESSIONS_DIR: sub('pi'), CHITO_CACHE_DIR: sub('cache') };
for (const k of ['BL_DB', 'BL_TICKET', 'BL_PROJECT', 'CHITO_BACKLOG_DB', 'CHITO_SLACK_TOKEN']) delete ENV[k];   // never the real backlog
const bl = (...a) => execFileSync(BL, a, { env: ENV, encoding: 'utf8' }).trim();

let chromium = null;
try { chromium = createRequire(path.join(execSync('npm root -g').toString().trim(), 'x.js'))('playwright').chromium; } catch { }
const skip = !chromium && 'playwright is not installed globally';
const PORT = 24000 + Math.floor(Math.random() * 2000), BASE = `http://localhost:${PORT}`, SHOTS = process.env.SHOTS;
let srv, browser, page;
const shot = async name => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };

before(async () => {
  if (skip) return;
  bl('project', 'add', 'DEMO', 'Ski maps', '--executor', 'daemon', '--review', 'self');
  bl('project', 'start', 'DEMO');
  for (const t of ['Real peak names on real maps', 'Sharpen slider for real ground', 'Picked up again by a session']) bl('add', 'DEMO', t);
  for (const n of [1, 2, 3]) bl('claim', 'DEMO', `DEMO-${n}`, '--force');
  const db = new DatabaseSync(path.join(ENV.BL_HOME, 'backlog.db'));
  const at = m => new Date(Date.now() - m * 6e4).toISOString().replace(/\.\d+Z$/, 'Z');
  const started = (key, kind, mins) => db.prepare("INSERT INTO events(ticket, project, kind, actor, body, data, at) VALUES(?, 'DEMO', ?, 'daemon:1:1', '', ?, ?)")
    .run(key, kind, JSON.stringify({ model: 'opus' }), at(mins));
  started('DEMO-1', 'spawn', 160);
  started('DEMO-2', 'spawn', 35);
  started('DEMO-3', 'spawn', 600); started('DEMO-3', 'claim', 5);   // an old run's spawn must not count
  db.close();
  fs.writeFileSync(ENV.CHITO_WO_SETTINGS, JSON.stringify({ enabled: false, channel: 'orders', users: 'U111AAAA' }));
  srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...ENV, CHITO_PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('server did not start')), 60000);
    srv.stdout.on('data', d => { if (String(d).includes(`:${PORT}`)) { clearTimeout(t); ok(); } });
  });
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
});
after(async () => { await browser?.close(); srv?.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

const runs = sel => page.$$eval(sel, xs => xs.map(x => [x.firstChild.textContent, x.classList.contains('bl-long')]).sort());
const EXPECT = [['2h 40m', true], ['35m', false], ['5m', false]];

for (const [name, url, sel] of [
  ['project page', '/projects/DEMO', '.bl-flight-since'],
  ['Projects tab', '/projects?tab=projects', '.bl-compact-since, .bl-card-meta .num:first-child'],
  ['factory floor', '/factory/workers', '.fx-slot-foot > :first-child'],
]) {
  test(`${name}: every run shows its time, only the long one is marked`, { skip }, async () => {
    await page.goto(BASE + url);
    await page.waitForSelector('.bl-long');
    await shot(`long-run-${name.replace(/ /g, '-').toLowerCase()}`);
    assert.deepEqual(await runs(sel), EXPECT);
    assert.match(await page.getAttribute('.bl-long', 'title'), /past 2h 0m/);
  });
}

test('the threshold is a setting; 0 turns the mark off', { skip }, async () => {
  bl('config', 'global', 'long_run_minutes', '0');
  await page.goto(BASE + '/projects/DEMO');
  await page.waitForSelector('.bl-flight-since');
  assert.equal(await page.locator('.bl-long').count(), 0);
  bl('config', 'global', 'long_run_minutes', '30');
  await page.reload();
  await page.waitForSelector('.bl-long');
  assert.equal(await page.locator('.bl-flight .bl-long').count(), 2);
  bl('config', 'global', 'long_run_minutes', '120');
  bl('project', 'set', 'DEMO', `repo=${dir}`);
  bl('config', `repo:${dir}`, 'long_run_minutes', '240');   // a repo's setting beats the global one, as in bl
  await page.reload();
  await page.waitForSelector('.bl-flight-since');
  assert.equal(await page.locator('.bl-long').count(), 0);
});
