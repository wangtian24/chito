// CHITO-51 in the browser: an arti link on a ticket page (its Design doc row and a link in its body) opens the full view.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BL = path.join(ROOT, 'backlog/bin/bl');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-arti-'));
const sub = n => { const p = path.join(dir, n); fs.mkdirSync(p, { recursive: true }); return p; };
const ENV = { ...process.env, BL_HOME: sub('home'), CHITO_BL: BL, CLAUDE_CODE_SESSION_ID: '', CHITO_ARTI_BASE: 'https://arti.voltcouch.com',
  CHITO_WO_STATE: path.join(dir, 'wo.json'), CHITO_WO_SETTINGS: path.join(dir, 'wo-settings.json'),
  CHITO_PROJECTS_DIR: sub('projects'), CHITO_CODEX_SESSIONS_DIR: sub('codex'), CHITO_PI_SESSIONS_DIR: sub('pi'), CHITO_CACHE_DIR: sub('cache') };
for (const k of ['BL_DB', 'BL_TICKET', 'BL_PROJECT', 'CHITO_BACKLOG_DB', 'CHITO_SLACK_TOKEN']) delete ENV[k];   // never the real backlog
const bl = (...a) => execFileSync(BL, a, { env: ENV, encoding: 'utf8' }).trim();

let chromium = null;
try { chromium = createRequire(path.join(execSync('npm root -g').toString().trim(), 'x.js'))('playwright').chromium; } catch { }
const skip = !chromium && 'playwright is not installed globally';
const PORT = 26000 + Math.floor(Math.random() * 2000), BASE = `http://localhost:${PORT}`;
let srv, browser, page;
const A = 'https://arti.voltcouch.com/s/';

before(async () => {
  if (skip) return;
  bl('project', 'add', 'DEMO', 'Demo');
  bl('add', 'DEMO', 'Has docs', '--doc', 'demo-spec', '-b', `Read [the study](${A}demo-study?file=index.html) and ${A}demo-raw?v=raw first.`);
  fs.writeFileSync(ENV.CHITO_WO_SETTINGS, JSON.stringify({ enabled: false, channel: 'orders', users: 'U111AAAA' }));
  srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...ENV, CHITO_PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('server did not start')), 60000);
    srv.stdout.on('data', d => { if (String(d).includes(`:${PORT}`)) { clearTimeout(t); ok(); } });
  });
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
});
after(async () => { await browser?.close(); srv?.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

test('ticket page: the design doc and arti links in the body open ?v=full; an explicit v= is kept', { skip, timeout: 60000 }, async () => {
  await page.goto(`${BASE}/projects/DEMO/DEMO-1`);
  const doc = page.locator(`a[href^="${A}demo-spec"]`).first();
  await doc.waitFor({ state: 'attached', timeout: 20000 });
  assert.equal(await doc.getAttribute('href'), `${A}demo-spec?v=full`);
  const study = page.locator(`a[href^="${A}demo-study"]`).first();
  await study.waitFor({ state: 'attached' }); await study.dispatchEvent('mouseover');
  assert.equal(await study.getAttribute('href'), `${A}demo-study?file=index.html&v=full`);
  const raw = page.locator(`a[href^="${A}demo-raw"]`);
  await raw.first().dispatchEvent('mouseover');
  assert.equal(await raw.first().getAttribute('href'), `${A}demo-raw?v=raw`);
});
