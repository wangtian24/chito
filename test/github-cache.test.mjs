// PR states from GitHub (lib/github.js, CHITO-24): batches run in parallel, the cache survives a restart on disk,
// stale states are served at once and refreshed behind, and PRs never seen are waited for only ~3 s.
// A fake `gh` on PATH answers the GraphQL batches, sleeping FAKE_GH_SLEEP ms per call and logging each call.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-gh-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const bin = path.join(dir, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('fs');
const q = process.argv.find(a => a.startsWith('query='));
fs.appendFileSync(process.env.FAKE_GH_LOG, 'call\\n');
if (process.env.FAKE_GH_FAIL) { process.stderr.write('gh: not logged in'); process.exit(1); }
const data = {};
for (const m of q.matchAll(/(p\\d+): repository\\(owner: "[^"]+", name: "[^"]+"\\) \\{ pullRequest\\(number: (\\d+)\\)/g))
  data[m[1]] = { pullRequest: { title: (process.env.FAKE_GH_TITLE || 'PR ') + m[2], state: 'MERGED', isDraft: false, url: 'u' + m[2] } };
setTimeout(() => process.stdout.write(JSON.stringify({ data })), +process.env.FAKE_GH_SLEEP || 0);
`, { mode: 0o755 });

const lib = path.resolve('lib/github.js');
// Run prStates in a fresh node process (a "restart") and report timing, states and gh calls made.
function run({ n, cacheDir, sleep = 0, title, force = false, waitAfter = 0, fail = false }) {
  const log = path.join(dir, `log-${Math.random()}`);
  fs.writeFileSync(log, '');
  const script = `
    const { prStates } = await import(${JSON.stringify(lib)});
    const prs = Array.from({ length: ${n} }, (_, i) => ({ url: 'https://github.com/o/r/pull/' + (i + 1), repo: 'o/r', number: i + 1 }));
    const t = Date.now();
    const { states } = await prStates(prs, { force: ${force} });
    const ms = Date.now() - t;
    await new Promise(r => setTimeout(r, ${waitAfter}));
    const v = [...states.values()];
    console.log(JSON.stringify({ ms, error: [...states.values()][0]?.error, ok: v.filter(s => s.data).length, loading: v.filter(s => s.error === 'loading').length, title: v[0]?.data?.title }));
    await new Promise(r => setTimeout(r, 2500)); // let the debounced cache write land
  `;
  return new Promise((resolve, reject) => execFile(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CHITO_CACHE_DIR: cacheDir, FAKE_GH_LOG: log, FAKE_GH_SLEEP: String(sleep), FAKE_GH_TITLE: title || '', ...(fail ? { FAKE_GH_FAIL: '1' } : {}) },
  }, (err, stdout, stderr) => err ? reject(new Error(stderr || err.message)) : resolve({ ...JSON.parse(stdout), calls: fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length })));
}

test('cold start fetches batches in parallel and persists; a restart answers from disk without gh', async () => {
  const cacheDir = path.join(dir, 'c1');
  // 200 PRs = 5 batches of 40; at 4 at a time and 1 s each that is ~2 s, not 5 s.
  const cold = await run({ n: 200, cacheDir, sleep: 1000 });
  assert.equal(cold.ok, 200);
  assert.equal(cold.calls, 5);
  assert.ok(cold.ms < 3800, `cold took ${cold.ms} ms`);
  assert.ok(fs.existsSync(path.join(cacheDir, 'gh-prs.json')));

  const warm = await run({ n: 200, cacheDir, sleep: 300 });
  assert.equal(warm.ok, 200);
  assert.equal(warm.calls, 0);
  assert.ok(warm.ms < 500, `warm took ${warm.ms} ms`);
});

test('PRs never seen are waited for only briefly, then reported as loading and filled in behind', async () => {
  const cacheDir = path.join(dir, 'c2');
  const r = await run({ n: 10, cacheDir, sleep: 5000 });
  assert.ok(r.ms >= 2900 && r.ms < 4000, `took ${r.ms} ms`);
  assert.equal(r.loading, 10);
});

test('stale states are served at once and refreshed behind; force waits for fresh ones', async () => {
  const cacheDir = path.join(dir, 'c3');
  await run({ n: 3, cacheDir, title: 'old ' });
  const file = path.join(cacheDir, 'gh-prs.json');
  const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const e of Object.values(obj)) e.at -= 48 * 3600e3; // older than the merged TTL
  fs.writeFileSync(file, JSON.stringify(obj));

  const stale = await run({ n: 3, cacheDir, sleep: 500, title: 'new ' });
  assert.ok(stale.ms < 400, `stale took ${stale.ms} ms`);
  assert.equal(stale.title, 'old 1');
  assert.equal(stale.calls, 1); // the refresh behind ran
  assert.match(fs.readFileSync(file, 'utf8'), /new 1/);

  const forced = await run({ n: 3, cacheDir, sleep: 200, title: 'forced ', force: true });
  assert.equal(forced.title, 'forced 1');
  assert.equal(forced.calls, 1);
});

test('when gh fails the error is reported, not left as loading', async () => {
  const r = await run({ n: 50, cacheDir: path.join(dir, 'c4'), fail: true });
  assert.equal(r.ok, 0);
  assert.equal(r.loading, 0);
  assert.match(r.error, /not logged in/);
});
