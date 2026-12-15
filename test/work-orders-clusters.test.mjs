// Ticket clusters in Slack work orders (CHITO-42), end to end on a scratch backlog: a stub `claude` files a cluster with
// the real bl, the order follows the root only, and the thread gets one outcome when the root finishes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-wocl-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const BL = path.join(path.dirname(fileURLToPath(import.meta.url)), '../backlog/bin/bl');
for (const k of ['BL_DB', 'BL_TICKET', 'BL_PROJECT', 'CLAUDE_CODE_SESSION_ID', 'CHITO_BACKLOG_DB']) delete process.env[k];   // never the real backlog
process.env.BL_HOME = path.join(dir, 'home');
process.env.CHITO_BL = BL;
process.env.CHITO_WO_SETTINGS = path.join(dir, 'settings.json');
process.env.CHITO_WO_STATE = path.join(dir, 'state.json');
process.env.CHITO_WO_FILES = path.join(dir, 'files');
const ME = 'U111AAAA', start = Date.now() / 1000 - 1000;
fs.writeFileSync(process.env.CHITO_WO_SETTINGS, JSON.stringify({ enabled: true, channel: 'orders', users: ME, project: 'P', decisions: false, resetAt: start.toFixed(6) }));
const wo = await import('../lib/work-orders.js');
const bl = (...a) => execFileSync(BL, a, { encoding: 'utf8', env: { ...process.env, BL_AGENT: 'test' } });
const show = k => JSON.parse(bl('show', k, '--json'));

// The stub triage: runs the bl commands in $dir/script with the actor chito gives it, then prints the json block.
const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nprintf '%s' "$2" > "${dir}/prompt"\n. "${dir}/script" >/dev/null || exit 1\ncat "${dir}/answer"\n`, { mode: 0o755 });
process.env.PATH = `${bin}:${path.dirname(BL)}:${process.env.PATH}`;
const triageDoes = (script, json) => { fs.writeFileSync(path.join(dir, 'script'), script); fs.writeFileSync(path.join(dir, 'answer'), '```json\n' + JSON.stringify(json) + '\n```\n'); };

const slack = {
  top: [], threads: {}, posts: [],
  me: async () => 'UBOT', resolve: async () => 'C1', react: async () => {}, unreact: async () => {},
  history: async (_c, oldest) => slack.top.filter(m => Number(m.ts) > Number(oldest)),
  replies: async (_c, ts) => [slack.top.find(m => m.ts === ts), ...(slack.threads[ts] || [])],
  post: async (_c, thread, text, broadcast) => { slack.posts.push({ thread, text, broadcast: !!broadcast }); return '1'; },
};
const tick = () => wo.tick({ slack, live: null });
const ts1 = (start + 10).toFixed(6), ts2 = (start + 20).toFixed(6);

test('triage files a cluster, adds to it, and the thread hears one outcome', { timeout: 300000 }, async () => {
  bl('project', 'add', 'P', 'Proj', '--repo', dir, '--review', 'self'); bl('project', 'start', 'P');
  triageDoes('bl add P "Better legend" -b "goal"; bl add P "Legend colors" -b x --parent P-1; bl add P "Legend font" -b y --parent P-1',
    { tickets: [{ key: 'P-1', action: 'created' }, { key: 'P-2', action: 'created' }, { key: 'P-3', action: 'created' }], notes: [], links: [], summary: 'One cluster.' });
  slack.top.push({ ts: ts1, user: ME, text: 'legend: colors and font' });
  await tick();
  assert.match(fs.readFileSync(path.join(dir, 'prompt'), 'utf8'), /--parent <ROOT>/);
  assert.equal(show('P-2').parent, 'P-1');
  assert.equal(slack.posts.length, 1);
  assert.match(slack.posts[0].text, /^\*Filed 1 ticket\*/);
  assert.match(slack.posts[0].text, /0\/2 done/);
  assert.match(slack.posts[0].text, /◦ <[^>]*\|P-2>  Legend colors  _queued_/);
  let o = wo.loadState().orders[ts1];
  assert.deepEqual(o.tickets, ['P-1']);
  assert.deepEqual(o.clusters['P-1'].keys, ['P-2', 'P-3']);
  assert.ok(show('P-1').meta.go, 'the root runs now');
  assert.ok(!show('P-2').meta.go);

  // A later order adds a child to the open cluster: it follows the root, for that child.
  triageDoes('bl add P "Legend size" -b z --parent P-1', { tickets: [{ key: 'P-4', action: 'created' }], notes: [], links: [], summary: 'Added.' });
  slack.top.push({ ts: ts2, user: ME, text: 'legend size too' });
  await tick();
  assert.match(slack.posts[1].text, /^\*Updated 1 ticket\*/);
  assert.match(slack.posts[1].text, /added P-4/);
  o = wo.loadState().orders[ts2];
  assert.deepEqual(o.tickets, ['P-1']);
  assert.deepEqual(o.clusters['P-1'], { via: true, keys: ['P-4'], kids: o.clusters['P-1'].kids });

  const { runCommand } = await import('../lib/work-orders-commands.js');
  assert.match(await runCommand('?P-1'), /0\/3 done[\s\S]*P-4/);
  assert.match(await runCommand('?P-4'), /Part of cluster <[^>]*\|P-1>/);

  // Children finishing say nothing; the root finishing posts once per order, with its children listed.
  bl('claim', 'P', 'P-1', '--force');
  for (const k of ['P-2', 'P-3', 'P-4']) bl('done', k, '-m', `did ${k}`);
  await tick();
  assert.equal(slack.posts.length, 2);
  assert.equal(wo.loadState().orders[ts1].clusters['P-1'].kids.filter(k => k.state === 'done').length, 3);
  bl('done', 'P-1', '-m', 'all in', '--tldr', 'The legend is better.', '--final');
  await tick();
  const out = slack.posts.slice(2);
  assert.deepEqual(out.map(p => p.thread), [ts1, ts2]);
  assert.match(out[0].text, /^\*All done\*/);
  assert.match(out[0].text, /The legend is better/);
  assert.match(out[0].text, /◦ <[^>]*\|P-3>  Legend font  _done_: did P-3/);
  await tick();
  assert.equal(slack.posts.length, 4);
});

test('a tracked ticket grouped later hands over to its root, and is followed again when it leaves', { timeout: 300000 }, async () => {
  const order = { tickets: ['P-10', 'P-11'], states: { 'P-10': 'todo', 'P-11': 'done' } };
  const db = { 'P-10': { state: 'todo', root: 'P-9' }, 'P-11': { state: 'done', root: 'P-9' }, 'P-9': { state: 'todo', kids: [{ key: 'P-10', title: 'a', state: 'todo' }] } };
  const states = async keys => Object.fromEntries(keys.filter(k => db[k]).map(k => [k, db[k]]));
  await wo.syncClusters(order, await states(order.tickets), states);
  assert.deepEqual(order.tickets, ['P-11', 'P-9']);   // P-11 was already done and reported on its own
  assert.equal(order.states['P-9'], 'todo');
  // Still in the cluster: nothing changes. Unreadable bl: nothing is lost.
  await wo.syncClusters(order, await states(order.tickets), states);
  await wo.syncClusters(order, {}, async () => ({}));
  assert.deepEqual(order.tickets, ['P-11', 'P-9']);
  db['P-9'] = { state: 'canceled' }; db['P-10'] = { state: 'in_progress' };
  await wo.syncClusters(order, await states(order.tickets), states);
  assert.deepEqual(order.tickets, ['P-11', 'P-10']);
  assert.equal(order.states['P-10'], 'in_progress');
  assert.equal(order.clusters, undefined);
});

test('a cluster is deployed when its root or all of its children are live', async () => {
  const o = { ts: String(Date.now() / 1000), tickets: ['P-1'], states: { 'P-1': 'done' }, activeAt: new Date().toISOString(),
    clusters: { 'P-1': { via: false, keys: ['P-2', 'P-3'], kids: [{ key: 'P-2', state: 'done' }, { key: 'P-3', state: 'done' }, { key: 'P-4', state: 'canceled' }] } } };
  const posts = [], go = keys => wo.deployPass({ orders: { a: o }, deploySince: 1 }, { post: async (_o, t) => posts.push(t), states: async () => ({}), live: async () => ({ keys: new Set(keys), sha: 'abc', tag: 't' }) });
  assert.equal(await go(['P-2']), 0);
  assert.equal(await go(['P-2', 'P-3']), 1);
  assert.equal(await go(['P-2', 'P-3']), 0);
  assert.equal(posts.length, 1);
});
