// Page-load audit (CHITO-23): opens every chito page in headless Chromium and reports, per page, the time to first
// paint, the time until the page is usable (its main view has content and no "Loading…" left), the requests it made
// with their size on the wire and server time, and the worst stall of the server's event loop while it loaded (a
// trivial request fired every 25 ms; its slowest answer is how long some other request held the loop).
//
//   NODE_PATH=$(npm root -g) node scripts/perf-pages.mjs [base=http://localhost:8791] [--json out.json] [--runs 3]
//
// Cold = a fresh browser profile (no HTTP cache); warm = the same page loaded again in that profile. Playwright is
// installed globally on the dev machine, not a dependency of chito.
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args.splice(i, 2)[1] : d; };
const jsonOut = flag('--json', null), runs = Number(flag('--runs', 3));
const only = flag('--only', null);   // a page name filter, e.g. --only Factory
const BASE = (args[0] || 'http://localhost:8791').replace(/\/$/, '');

async function pick() {
  const s = await (await fetch(BASE + '/api/sessions')).json();
  const sessions = [...s.sessions].sort((a, b) => (b.lastTime || '').localeCompare(a.lastTime || ''));
  // a typical session: the newest one with some size (not a 3-line headless run)
  const session = sessions.find(x => x.size > 2e6 && x.size < 2e7) || sessions[0];
  const b = await (await fetch(BASE + '/api/backlog')).json();
  const project = (b.projects || []).find(p => p.key === 'CHITO') || b.projects?.[0];
  const ticket = (b.tickets || []).filter(t => t.project === project.key && t.state === 'done').at(-1) || b.tickets[0];
  return { session: session.id, project: project.key, ticket: ticket.key };
}

const t = await pick();
const PAGES = [
  ['Sessions (catch up)', '/catchup'],
  ['A session', `/s/${t.session}`],
  ['Artifacts', '/artifacts'],
  ['Projects: Overview', '/projects?tab=overview'],
  ['Projects: Projects', '/projects?tab=projects'],
  ['Projects: Tickets', '/projects?tab=tickets'],
  ['Projects: Factory', '/projects?tab=factory'],
  ['Projects: Stats', '/projects?tab=stats'],
  ['A project', `/projects/${t.project}`],
  ['A ticket', `/projects/${t.project}/${t.ticket}`],
  ['Teams', '/teams'],
  ['Org', '/org'],
  ['Deployment', '/deploy'],
  ['Schedules', '/schedules'],
];

// In the page: usable once a visible main view has real content and shows no "Loading…" anywhere.
const USABLE = () => {
  const vis = e => e && !e.closest('[hidden]') && e.offsetParent !== null;
  const loading = [...document.querySelectorAll('.prs-empty, .board-status, .loading, .ticket-drawer *')]
    .some(e => vis(e) && /^(Loading…|加载中…)$/.test(e.textContent.trim()));
  if (loading) return false;
  const p = location.pathname;
  const root = p.startsWith('/s/') ? document.querySelector('#thread .msg, #thread > *:not(.loading)')
    : p === '/artifacts' ? document.querySelector('#prs > *, #board-status:not([hidden])')
    : p === '/catchup' ? document.querySelector('#recent > *')
    : p === '/deploy' ? document.querySelector('#deploy-inner > *')
    : p.startsWith('/schedules') ? document.querySelector('#schedules-inner > *')
    : p.startsWith('/org') ? document.querySelector('#backlog-inner .org-card, #backlog-inner [class*="org-"] .prs-empty, #backlog-inner .org-chat-in')
    : document.querySelector('#backlog-inner > *:not(.prs-empty)');
  if (!vis(root)) return false;
  if (/^\/projects\/[^/]+\/[^/]+/.test(p)) return !!document.querySelector('.drawer, [class*="drawer"]') && !document.querySelector('[class*="drawer"] .prs-empty');
  return true;
};

async function probeLoop(stopAt) {
  let worst = 0;
  while (Date.now() < stopAt.v) {
    const t0 = performance.now();
    try { await fetch(BASE + '/api/work-orders'); } catch { }
    worst = Math.max(worst, performance.now() - t0);
    await new Promise(r => setTimeout(r, 25));
  }
  return worst;
}

async function load(page, url) {
  const reqs = [];
  const onDone = async req => {
    const r = await req.response().catch(() => null);
    const tm = req.timing();
    let size = 0; try { size = (await req.sizes()).responseBodySize; } catch { }
    reqs.push({ url: req.url().replace(BASE, ''), status: r?.status() ?? 0, size, server: Math.max(0, tm.responseStart - tm.requestStart), total: tm.responseEnd, enc: r ? (await r.allHeaders())['content-encoding'] || '' : '' });
  };
  page.on('requestfinished', onDone);
  const stop = { v: Infinity };
  const probe = probeLoop(stop);
  const t0 = Date.now();
  await page.goto(BASE + url, { waitUntil: 'commit' });
  let usable = null;
  try { await page.waitForFunction(USABLE, null, { timeout: 20000, polling: 10 }); usable = Date.now() - t0; } catch { }
  const fcp = await page.evaluate(() => performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null);
  await page.waitForTimeout(600);   // let the requests the page made on its way in finish
  stop.v = 0;
  const stall = await probe;
  page.off('requestfinished', onDone);
  return { fcp: fcp == null ? null : Math.round(fcp), usable, stall: Math.round(stall), reqs };
}

const browser = await chromium.launch({ headless: true });
const results = [];
const median = xs => { const s = xs.filter(x => x != null).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
for (const [name, url] of PAGES.filter(([n]) => !only || n.includes(only))) {
  const cold = [], warm = [];
  for (let i = 0; i < runs; i++) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    cold.push(await load(page, url));
    warm.push(await load(page, url));
    await ctx.close();
  }
  const row = { name, url, cold: { fcp: median(cold.map(r => r.fcp)), usable: median(cold.map(r => r.usable)), stall: Math.max(...cold.map(r => r.stall)) },
    warm: { fcp: median(warm.map(r => r.fcp)), usable: median(warm.map(r => r.usable)), stall: Math.max(...warm.map(r => r.stall)) },
    reqs: cold[0].reqs.filter(r => r.url.startsWith('/api/')).map(r => ({ url: r.url.replace(/\?.*/, ''), status: r.status, kb: Math.round(r.size / 1024), ms: Math.round(r.server), enc: r.enc })),
    warmReqs: warm[0].reqs.filter(r => r.url.startsWith('/api/')).map(r => ({ url: r.url.replace(/\?.*/, ''), status: r.status, kb: Math.round(r.size / 1024), ms: Math.round(r.server) })),
    coldKb: Math.round(cold[0].reqs.reduce((n, r) => n + r.size, 0) / 1024), warmKb: Math.round(warm[0].reqs.reduce((n, r) => n + r.size, 0) / 1024) };
  results.push(row);
  const f = x => x == null ? '—' : String(x);
  console.log(`${name.padEnd(22)} cold fcp ${f(row.cold.fcp).padStart(5)} usable ${f(row.cold.usable).padStart(5)} stall ${f(row.cold.stall).padStart(5)} ${String(row.coldKb).padStart(6)} KB | warm fcp ${f(row.warm.fcp).padStart(5)} usable ${f(row.warm.usable).padStart(5)} stall ${f(row.warm.stall).padStart(5)} ${String(row.warmKb).padStart(6)} KB`);
  console.log('   ' + row.reqs.map(r => `${r.url} ${r.status} ${r.kb}KB ${r.ms}ms${r.enc ? ' ' + r.enc : ''}`).join(' · '));
}
await browser.close();
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ base: BASE, at: new Date().toISOString(), picks: t, results }, null, 2));
