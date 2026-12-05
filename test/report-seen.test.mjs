// Execution Summary rows (CHITO-17): opening the report in its modal marks it seen and the row leaves the Overview;
// an evergreen project never gets a row. Scratch bl DB; real browser via a global Playwright (skipped without one).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync, execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { scratchEnv } from './scratch-env.mjs';
import { DatabaseSync } from 'node:sqlite';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BL = path.join(ROOT, 'backlog', 'bin', 'bl');
let chromium = null;
try { chromium = createRequire(path.join(execSync('npm root -g').toString().trim(), 'x.js'))('playwright').chromium; } catch { }
const PORT = 24000 + Math.floor(Math.random() * 2000);
const BASE = `http://localhost:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-rs-'));
const DB = path.join(TMP, 'backlog.db');
const SHOTS = process.env.SHOTS;
const blEnv = { ...process.env, BL_HOME: TMP, BL_DB: DB, BL_AGENT: 'tester' };
delete blEnv.BL_TICKET; delete blEnv.CLAUDE_CODE_SESSION_ID;
const bl = (...a) => execFileSync(BL, a, { env: blEnv, encoding: 'utf8', input: a.includes('-') ? '## TL;DR\nShipped the thing.\n' : undefined }).trim();
let srv, browser, page;

before(async () => {
  if (!chromium) return;
  bl('init');
  for (const [k, ever] of [['RS', false], ['EV', true]]) {
    bl('project', 'add', k, `${k} project`, '--executor', 'daemon', ...(ever ? ['--evergreen'] : []));
    const key = bl('add', k, 'a task').match(/[A-Z]+-\d+/)[0];
    bl('project', 'set', k, 'status=executing');
    const db = new DatabaseSync(DB); db.prepare("UPDATE tickets SET state='done', finished=? WHERE key=?").run(new Date().toISOString().replace(/\.\d+Z$/, 'Z'), key); db.close();
    bl('project', 'report', k, '--set', '-');
  }
  const env = { ...process.env, ...(await scratchEnv()), BL_HOME: TMP, BL_DB: DB, CHITO_BACKLOG_DB: DB, CHITO_BL: BL, CHITO_PORT: String(PORT) };
  srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('server did not start')), 10000);
    srv.stdout.on('data', d => { if (String(d).includes(`:${PORT}`)) { clearTimeout(t); ok(); } });
  });
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
});
after(async () => { await browser?.close(); srv?.kill(); fs.rmSync(TMP, { recursive: true, force: true }); });

const skip = !chromium && 'playwright is not installed globally';

test('opening an Execution Summary marks it seen and its row goes away; evergreen has none', { skip }, async () => {
  await page.goto(BASE + '/projects?tab=overview');
  await page.click('.bl-recent > summary');   // Recently finished is folded by default
  const row = page.locator('#backlog .bl-compact-summary');
  await row.first().waitFor();
  assert.equal(await row.count(), 1, 'one row: RS, not the evergreen EV');
  assert.equal(await row.locator('.bl-new-dot').count(), 1, 'an unopened report has the new dot');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'overview-before.png') });
  await row.click();
  await page.waitForSelector('.bl-report-modal');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#backlog .bl-compact-summary'));
  const rep = () => JSON.parse(bl('project', 'report', 'RS', '--json')).report;
  for (let i = 0; i < 50 && !rep().seen_at; i++) await new Promise(r => setTimeout(r, 100));
  assert.ok(rep().seen_at, 'bl recorded seen_at');
  await page.reload();
  await page.waitForSelector('.bl-recent .bl-lane');
  assert.equal(await page.locator('.bl-recent .bl-lane').count(), 1, 'Recently finished still lists the project');
  assert.equal(await page.locator('#backlog .bl-compact-summary').count(), 0, 'still gone after a reload');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'overview-after.png') });
});
