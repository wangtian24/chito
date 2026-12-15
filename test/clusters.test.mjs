// Ticket clusters in the board (CHITO-42): lists, the graph and the counts show only roots, with progress that opens the
// children; a child links to its root; the root's session counts toward the root. A scratch backlog, a real browser.
// SHOTS=dir saves screenshots.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BL = path.join(ROOT, 'backlog/bin/bl');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-cl-'));
const SID = randomUUID();
const ENV = { ...process.env, BL_HOME: path.join(dir, 'home'), CHITO_BL: BL, BL_AGENT: 'daemon:1:1', CLAUDE_CODE_SESSION_ID: '',
  CHITO_WO_STATE: path.join(dir, 'wo.json'), CHITO_WO_SETTINGS: path.join(dir, 'wo-settings.json') };
for (const k of ['BL_DB', 'BL_TICKET', 'BL_PROJECT', 'CHITO_BACKLOG_DB', 'CHITO_SLACK_TOKEN']) delete ENV[k];   // never the real backlog
const bl = (...a) => execFileSync(BL, a, { env: ENV, encoding: 'utf8' }).trim();
const asSession = (...a) => execFileSync(BL, a, { env: { ...ENV, CLAUDE_CODE_SESSION_ID: SID }, encoding: 'utf8' }).trim();

let chromium = null;
try { chromium = createRequire(path.join(execSync('npm root -g').toString().trim(), 'x.js'))('playwright').chromium; } catch { }
const skip = !chromium && 'playwright is not installed globally';
const PORT = 22000 + Math.floor(Math.random() * 2000), BASE = `http://localhost:${PORT}`, SHOTS = process.env.SHOTS;
let srv, browser, page;
const shot = async (name, opts = {}) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), ...opts }); };

before(async () => {
  bl('project', 'add', 'DEMO', 'Lakes and rivers', '--executor', 'daemon', '--review', 'self');
  bl('project', 'start', 'DEMO');
  const add = (title, ...a) => bl('add', 'DEMO', title, ...a);
  add('Pick the lake palette'); bl('claim', 'DEMO', 'DEMO-1', '--force'); bl('done', 'DEMO-1', '-m', 'Palette picked.', '--final');
  add('Draw shorelines at every zoom', '-b', 'One goal: shorelines that hold up at every zoom.\n\nDone when: every child is done.', '--after', 'DEMO-1');
  for (const [t, b] of [['Smooth small islands', 'Done when: no island has fewer than 8 points.'], ['Keep names off the water line', 'x'], ['Fade shallow water', 'x'], ['Faster redraw while panning', 'x'], ['Export shorelines to SVG, with every island, lagoon and river mouth kept as its own named path so it can be edited afterwards', 'x']]) add(t, '-b', b, '--parent', 'DEMO-2');
  add('Show river widths in the key', '--after', 'DEMO-2'); add('River mouths', '--parent', 'DEMO-8'); add('River names', '--parent', 'DEMO-8');
  add('Check the colors on a phone', '--after', 'DEMO-8'); add('Fix the print margin');
  asSession('claim', 'DEMO', 'DEMO-2', '--force');
  for (const [k, m] of [[3, 'Islands under 8 points are merged into their neighbor.'], [4, 'Names move inland by 6 px.'], [5, 'Shallow water fades over 12 px.']]) asSession('done', `DEMO-${k}`, '-m', `${m} https://github.com/o/r/pull/${k}`);
  fs.writeFileSync(ENV.CHITO_WO_SETTINGS, JSON.stringify({ enabled: false, channel: 'orders', users: 'U111AAAA' }));
  const live = JSON.parse(bl('show', 'DEMO-2', '--json')).cluster.children;
  fs.writeFileSync(ENV.CHITO_WO_STATE, JSON.stringify({ orders: { 1: { ts: '1', text: 'Shorelines look rough when I zoom in, please fix them properly', tickets: ['DEMO-2', 'DEMO-12'], states: { 'DEMO-2': 'in_progress', 'DEMO-12': 'todo' }, clusters: { 'DEMO-2': { via: false, keys: [], kids: live } }, notes: [], seen: [] } }, asks: [], botAsks: [] }));
  const sub = n => { const p = path.join(dir, n); fs.mkdirSync(p, { recursive: true }); return p; };
  const env = { CHITO_PROJECTS_DIR: sub('projects'), CHITO_CODEX_SESSIONS_DIR: sub('codex'), CHITO_PI_SESSIONS_DIR: sub('pi'), CHITO_CACHE_DIR: sub('cache') };
  const ts = new Date().toISOString();
  fs.writeFileSync(path.join(sub('projects/-work'), `${SID}.jsonl`), [
    { type: 'user', cwd: dir, sessionId: SID, timestamp: ts, message: { role: 'user', content: '# Backlog ticket DEMO-2: Draw shorelines at every zoom' } },
    { type: 'assistant', cwd: dir, sessionId: SID, timestamp: ts, message: { id: 'm1', role: 'assistant', model: 'claude-opus-5-5', usage: { input_tokens: 1000, output_tokens: 2000 }, content: [{ type: 'text', text: 'ok' }] } },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...ENV, ...env, CHITO_PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('server did not start')), 60000);
    srv.stdout.on('data', d => { if (String(d).includes(`:${PORT}`)) { clearTimeout(t); ok(); } });
  });
  if (skip) return;
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(60000);
}, { timeout: 300000 });
after(async () => { await browser?.close(); srv?.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
const closeAll = () => page.evaluate(() => localStorage.removeItem('chito.blClusters'));

test("the root's session, PRs and usage belong to the root", async () => {
  const d = await (await fetch(`${BASE}/api/backlog`)).json();
  const t = k => d.tickets.find(x => x.key === k);
  assert.equal(t('DEMO-2').usage?.sessions, 1, 'working its children does not make the session shared');
  assert.ok(t('DEMO-2').sessions.find(s => s.id === SID).own);
  assert.equal(t('DEMO-3').usage, null);
  assert.deepEqual(t('DEMO-2').prs.map(p => p.number), [3, 4, 5]);
  assert.equal(d.projects.find(p => p.key === 'DEMO').sharedUsage, null);
  const one = async k => (await fetch(`${BASE}/api/backlog/ticket/${k}`)).json();
  assert.deepEqual((await one('DEMO-2')).kids.map(k => k.key), ['DEMO-3', 'DEMO-4', 'DEMO-5', 'DEMO-6', 'DEMO-7']);
  assert.equal((await one('DEMO-3')).root.key, 'DEMO-2');
});

test('project page: one row per cluster with 3/5 that opens its children; the graph draws roots', { skip }, async () => {
  await page.goto(`${BASE}/projects/DEMO`);
  await page.waitForSelector('.bl-table tbody tr');
  const keys = () => page.$$eval('.bl-table tbody tr', rs => rs.map(r => r.dataset.key));
  assert.ok(!(await keys()).some(k => ['DEMO-3', 'DEMO-9'].includes(k)));
  const chip = page.locator('.bl-table tr[data-key="DEMO-2"] .bl-cl');
  assert.equal((await chip.textContent()).trim(), '3/5');
  assert.equal(await chip.getAttribute('aria-expanded'), 'false');
  assert.equal((await page.textContent('.bl-flight .bl-cl')).trim(), '3/5');
  await chip.click();
  assert.equal(new URL(page.url()).search, '', 'the chip opens the list, not the ticket');
  const ks = await keys();
  assert.deepEqual(ks.slice(ks.indexOf('DEMO-2'), ks.indexOf('DEMO-2') + 6), ['DEMO-2', 'DEMO-3', 'DEMO-4', 'DEMO-5', 'DEMO-6', 'DEMO-7']);
  assert.equal(await page.locator('.bl-flight .bl-kid').count(), 5, 'open in the in-flight list too');
  assert.match(await page.textContent('.bl-h2-count'), /1 in progress/);
  const [mark, text] = await page.$$eval('.bl-kid-tr[data-key="DEMO-7"] .bl-kid-mark, .bl-kid-tr[data-key="DEMO-7"] .bl-tt-text', ns => ns.map(n => n.getBoundingClientRect().toJSON()));
  assert.ok(text.height > 25 && text.top < mark.bottom && text.left >= mark.right, 'a long title wraps beside its mark');
  await shot('project-table');
  await page.reload();
  await page.waitForSelector('.bl-kid-tr');   // remembered
  await page.goto(`${BASE}/projects/DEMO?ptab=details`);
  await page.waitForSelector('.bl-node');
  const nodes = await page.$$eval('.bl-node', ns => ns.map(n => n.querySelector('.bl-node-top .num').textContent));
  assert.ok(nodes.includes('2') && nodes.includes('8') && !nodes.includes('3') && !nodes.includes('9'), nodes.join());
  assert.equal(await page.locator('.bl-node.cluster').count(), 2);
  assert.equal((await page.textContent('.bl-node.cluster .bl-cl-tag')).trim(), '3/5');
  await page.locator('.bl-graph-box').scrollIntoViewIfNeeded();
  if (SHOTS) await page.locator('.bl-graph-box').screenshot({ path: path.join(SHOTS, 'graph.png') });
});

test('a search finds a child and opens its root', { skip }, async () => {
  await page.goto(`${BASE}/projects/DEMO`); await closeAll(); await page.reload();
  await page.waitForSelector('#blq');
  await page.fill('#blq', 'river mouths');
  await page.waitForSelector('.bl-table tr[data-key="DEMO-9"]');
  assert.deepEqual(await page.$$eval('.bl-table tbody tr', rs => rs.map(r => r.dataset.key)), ['DEMO-8', 'DEMO-9', 'DEMO-10']);
});

test('ticket panel: a root lists its children, a child links to its root and its session', { skip }, async () => {
  await page.goto(`${BASE}/projects/DEMO/DEMO-2`);
  await page.waitForSelector('.bl-d-kids .bl-kid');
  assert.match(await page.textContent('.bl-d-kids h4'), /3\/5/);
  assert.equal(await page.locator('.bl-d-kids .bl-kid').count(), 5);
  await shot('panel-root');
  await page.click('.bl-d-kids .bl-kid:has-text("Smooth small islands")');
  await page.waitForSelector('.bl-d-root');
  assert.equal(new URL(page.url()).pathname, '/projects/DEMO/DEMO-3');
  assert.equal(await page.locator('.bl-d-root .bl-sess').getAttribute('href'), `/s/${SID}`);
  assert.equal(await page.locator('.bl-d-actions .bl-sel').count(), 1, 'who runs it is set on the root');
  await shot('panel-child');
  await page.click('.bl-d-root-link');
  await page.waitForURL(u => new URL(u).pathname === '/projects/DEMO/DEMO-2');
});

test('board and Tickets tab: a card and a row per cluster, also in a narrow window', { skip }, async () => {
  await page.goto(`${BASE}/projects?tab=projects`);
  await page.evaluate(() => { localStorage.setItem('chito.blLanesExpanded', '["DEMO"]'); localStorage.removeItem('chito.blClusters'); });
  await page.reload();
  await page.waitForSelector('.bl-card');
  assert.deepEqual(await page.$$eval('.bl-card .bl-key', ks => ks.map(k => k.textContent).filter(k => ['3', '6', '9'].includes(k))), []);
  await page.click('.bl-card:has(.bl-key[title="DEMO-2"]) .bl-cl');
  assert.equal(await page.locator('.bl-card .bl-kid').count(), 5);
  await shot('board');
  await page.evaluate(() => localStorage.setItem('chito.blLanesExpanded', '[]'));
  await page.reload();
  await page.waitForSelector('.bl-compact-run .bl-kids .bl-kid');
  await shot('board-collapsed');
  for (const w of [1440, 480]) {
    await page.setViewportSize({ width: w, height: 900 });
    await page.goto(`${BASE}/projects?tab=tickets`);
    await page.waitForSelector('.bl-table .bl-kid-tr');
    if (w === 480) {
      await page.goto(`${BASE}/projects/DEMO`);
      await page.waitForSelector('.bl-flight .bl-kid');
      const box = await page.locator('.bl-flight .bl-kid').first().boundingBox();
      assert.ok(box.width > 120 && box.x >= 0 && box.x + box.width <= 481, JSON.stringify(box));
      const chip = await page.locator('.bl-flight .bl-cl').boundingBox();
      assert.ok(chip.width > 20 && chip.x + chip.width <= 480, JSON.stringify(chip));
      await shot('narrow-project');
      await page.goto(`${BASE}/projects/DEMO/DEMO-3`);
      await page.waitForSelector('.bl-d-root');
      const over = await page.locator('.bl-d-root').evaluate(e => e.scrollWidth - e.clientWidth);
      assert.ok(over <= 1, `the root line overflows by ${over}`);
      await shot('narrow-child');
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
});

test('Work orders: one chip per cluster, its children behind it', { skip }, async () => {
  await page.goto(`${BASE}/`);
  const r = await page.evaluate(async () => {
    const box = document.createElement('div'); box.id = 'wo-test';
    const m = await import('/work-orders.js'); document.querySelector('#settings').hidden = false; await m.load(); return document.querySelectorAll('.wo-recent .wo-chip:not(.wo-kids .wo-chip)').length;
  });
  assert.equal(r, 2);
  assert.equal(await page.locator('.wo-kids').isHidden(), true);
  await page.evaluate(() => document.querySelector('.wo-recent .bl-cl').click());
  assert.equal(await page.locator('.wo-kids .wo-chip').count(), 5);
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.wo-kids')).display), 'flex');
  if (SHOTS) await page.evaluate(() => { const l = document.querySelector('.wo-recent').closest('.wo-group'); document.body.replaceChildren(l); l.style.cssText = 'width:640px;padding:24px'; }).then(() => page.locator('.wo-group').screenshot({ path: path.join(SHOTS, 'work-orders.png') }));
});
