// The answer keeper's failure paths (lib/answers.js, CHITO-43), with everything around it faked: a write that fails, a
// second answer while the first is in hand, a run left by the last chito, a hung run, a question asked during the check.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAnswers, stopCause, gateDate, promptFor } from '../lib/answers.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-ans-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, what) => { for (let i = 0; i < 300; i++) { if (fn()) return; await sleep(10); } assert.fail(`timed out: ${what}`); };

// One ticket T-1 with its handoff meta; bl's `answer --put` as backlog/bin/answers.py does it.
function world({ adopt = true } = {}) {
  const w = { h: { phase: 'awaiting', ready_at: 'r1', packet: { asks: [] }, session: 's1' }, state: 'todo', commented: false, filed: [], steps: [], starts: [], killed: [],
    failPut: () => false, verdict: async () => ({ verdict: 'not_handled', missing: ['do it'] }), live: null, runs: {}, bgRuns: new Map(), withdrawn: true };
  const put = d => {
    if (w.failPut(d)) throw new Error('database is locked');
    const cur = w.h.answer || {};
    if (d.expect && cur.id !== d.expect) return { ok: false, superseded: true };
    if ('packet' in d && (w.h.ready_at || null) !== d.packet) d = { answer: { ...d.answer, state: 'handled' }, what: 'handled' };
    w.h.answer = d.answer?.id === cur.id ? { ...cur, ...d.answer } : d.answer || cur;
    if (d.phase) { w.h.phase = d.phase; delete w.h.back; delete w.h.park; }
    if (d.back) w.h.back = d.back;
    if (d.park) w.h.park = d.park;
    if (d.what) w.steps.push(d.why ? `${d.what}:${d.why}` : d.what);
    return { ok: true, state: w.h.answer.state };
  };
  w.deps = {
    run: async (args, input) => {
      if (args[0] === 'answer' && args[2] === '--put') return JSON.stringify(put(JSON.parse(input)));
      if (args[0] === 'answer') return JSON.stringify(await w.verdict());
      if (args[0] === 'msg') return JSON.stringify(args[1] === 'send' ? { id: 7 } : { withdrawn: w.withdrawn });
      if (args[0] === 'move') w.state = args[2];
      return '';
    },
    facts: async () => ({ maxId: 1, ticket: { key: 'T-1', title: 'x', body: '', state: w.state, assignee: 'human', meta: { handoff: structuredClone(w.h) } }, blockers: [], commented: w.commented, filed: w.filed, closedByOwner: false }),
    open: async () => ({ pending: ['sending', 'running', 'delivered', 'checking', 'queued'].includes(w.h.answer?.state) ? [{ ...structuredClone(w.h.answer), key: 'T-1' }] : [], parked: [] }),
    getMeta: id => ({ id, file: 'f', cwd: TMP }), live: () => w.live, bgRuns: w.bgRuns, bot: async () => null,
    pickAccount: async () => ({ name: 'one', resume_flags: [] }), noteLimited: async () => null,
    runPids: async sid => w.runs[sid] || [], kill: pid => { w.killed.push(pid); w.starts.find(s => s.pid === pid)?.exit(null); },
    start: async (meta, prompt, onExit) => {
      const s = { sid: meta.id, prompt, pid: 90000000 + w.starts.length, log: path.join(TMP, `${Math.random()}.log`) };
      fs.writeFileSync(s.log, '');
      s.exit = (code, reply = '') => { fs.writeFileSync(s.log, reply); w.bgRuns.delete(meta.id); onExit(code, s.log); };
      w.bgRuns.set(meta.id, { pid: s.pid }); w.starts.push(s);
      return { pid: s.pid, log: s.log };
    },
  };
  w.make = () => createAnswers(w.deps, { adopt, tickMs: 1e6, log: { error() { } } });
  return w;
}
const ASK = { key: 'T-1', session: 's1', text: 'yes' };

test('a final write that fails is made again by the tick: never stuck in hand', async () => {
  const w = world(), a = w.make();
  await a.send(ASK);
  w.state = 'done'; w.failPut = d => d.what === 'handled';
  w.starts[0].exit(0, 'ok');
  await sleep(1800);
  assert.equal(w.h.answer.state, 'running');
  w.failPut = () => false;
  await a.tick(); await until(() => w.h.answer.state === 'handled', 'handled');
});

test('a write that fails right after the start does not start the session again', async () => {
  const w = world(), a = w.make();
  w.failPut = d => d.answer?.state === 'running';
  await a.send(ASK);
  await a.tick(); await sleep(50);
  assert.equal(w.starts.length, 1);
  w.failPut = () => false; w.state = 'done';
  w.starts[0].exit(0, 'ok');
  await until(() => w.h.answer.state === 'handled', 'handled');
});

test('a run that crashes while its start is being written is still a crash', async () => {
  const w = world(), a = w.make(), start = w.deps.start;
  w.deps.start = async (...x) => { const bg = await start(...x); setTimeout(() => w.starts.at(-1).exit(2, 'boom')); return bg; };
  const run = w.deps.run;
  w.deps.run = async (...x) => { const r = await run(...x); await sleep(30); return r; };
  await a.send(ASK);
  await until(() => w.h.answer.state === 'returned', 'returned');
  assert.match(w.h.back.why, /crashed \(exit 2\): boom/);
  assert.deepEqual(w.steps, ['sent', 'retried:nudge', 'retried:fresh', 'returned']);
});

test('a run left by the last chito, then a second answer: it waits for that run, then goes out', async () => {
  const w = world();
  w.h.phase = 'discussing';
  w.h.answer = { id: 'old', session: 's1', run_session: 's1', text: 'first', state: 'running', pid: process.pid, stage: 0, ready_at: 'r1', started_at: new Date().toISOString() };
  w.runs.s1 = [process.pid];
  const a = w.make();
  await a.tick(); await until(() => w.bgRuns.get('s1')?.adopted, 'adopted');
  await a.send({ ...ASK, text: 'second' });
  await a.send({ ...ASK, text: 'third' });
  assert.equal(w.h.answer.state, 'queued'); assert.equal(w.h.answer.after_pid, process.pid);
  await a.tick(); await sleep(30); assert.equal(w.starts.length, 0);
  w.runs.s1 = [];   // it ended
  await a.tick(); await until(() => w.starts.length === 1, 'sent');
  assert.match(w.starts[0].prompt, /first[\s\S]*second[\s\S]*third/);
});

test('a hung run is stopped and counts as a try', async () => {
  const w = world(), a = w.make();
  const sent = await a.send(ASK);
  sent.started_at = '2020-01-01T00:00:00Z';
  await a.tick(); await until(() => w.starts.length === 2, 'the next try');
  assert.deepEqual(w.killed, [w.starts[0].pid]);
  assert.match(w.starts[1].prompt, /still going after 4 hours/);
  assert.deepEqual(w.steps, ['sent', 'retried:nudge']);
});

test('a question asked during the check stays with the owner', async () => {
  const w = world(), a = w.make();
  w.verdict = async () => { w.h.ready_at = 'r2'; w.h.phase = 'awaiting'; return { verdict: 'handled', missing: [] }; };
  await a.send(ASK);
  w.starts[0].exit(0, 'ok');
  await until(() => w.h.answer.state === 'handled', 'handled');
  assert.equal(w.h.phase, 'awaiting'); assert.equal(w.h.park, undefined);
});

test('a new answer does not wait for a running check, and the check of the old one is dropped', async () => {
  const w = world(), a = w.make();
  let release; w.verdict = () => new Promise(r => { release = () => r({ verdict: 'nothing', missing: [], reason: 'x' }); });
  await a.send(ASK);
  w.starts[0].exit(0, 'ok');
  await until(() => release, 'the check');
  await a.send({ ...ASK, text: 'change it' });
  assert.equal(w.starts.length, 2);
  release(); await sleep(50);
  assert.equal(w.h.phase, 'discussing'); assert.equal(w.h.answer.state, 'running');
});

test('a session sitting idle in a terminal: the unread message is taken back and a fresh session acts', async () => {
  const w = world(), a = w.make();
  w.live = { pid: 1, status: 'busy' };
  const sent = await a.send(ASK);
  assert.equal(sent.state, 'delivered');
  sent.delivered_at = new Date(Date.now() - 3 * 36e5).toISOString();
  await a.tick(); await sleep(30); assert.equal(w.starts.length, 0, 'never while it works');
  w.live.status = 'idle';
  await a.tick(); await until(() => w.starts.length === 1, 'fresh');
  assert.notEqual(w.starts[0].sid, 's1');
  assert.deepEqual(w.steps, ['sent', 'retried:fresh']);
});

test('resolved while it waited for a limit: nothing is sent, nothing reopens', async () => {
  const w = world(), a = w.make();
  w.deps.pickAccount = async () => ({ name: 'one', limited_until: new Date(Date.now() - 61e3).toISOString() });
  await a.send(ASK);
  assert.equal(w.h.answer.state, 'queued');
  w.state = 'done';
  await a.tick(); await until(() => w.h.answer.state === 'handled', 'handled');
  assert.equal(w.starts.length, 0); assert.equal(w.state, 'done');
});

test('two answers for one session never start together', async () => {
  const w = world(), v = world();
  v.deps.bgRuns = w.bgRuns;   // two tickets asked by one session
  w.deps.pickAccount = v.deps.pickAccount = async () => { await sleep(40); return { name: 'one', resume_flags: [] }; };
  await Promise.all([w.make().send(ASK), v.make().send(ASK)]);
  assert.equal(w.starts.length + v.starts.length, 1);
  assert.deepEqual([w.h.answer.state, v.h.answer.state].sort(), ['queued', 'running']);
});

test('what the end of a run means; a gate date; the prompts', () => {
  assert.equal(stopCause(1, "You've hit your 5-hour limit · resets 12:50pm (America/Los_Angeles)"), 'limit');
  assert.equal(stopCause(0, "It said: You've hit your 5-hour limit"), null);
  assert.equal(stopCause(1, 'Failed to resume session: This session was started with a@x, and this run would send its history using b@x.'), 'account');
  assert.equal(stopCause(1, 'API Error: 529 overloaded'), 'busy');
  assert.equal(stopCause(2, 'boom'), null);
  const now = Date.parse('2026-12-15T00:00:00Z');
  assert.equal(gateDate({ title: 'Gate: week elapsed (not before 2026-12-21T18:13Z)', body: 'start 2026-12-14T18:13Z' }, now), '2026-12-21T18:43:00Z');
  assert.equal(gateDate({ title: 'Decide: x', body: 'shipped 2026-12-21T18:13Z' }, now), null);
  assert.equal(promptFor({ key: 'T-1', stage: 0, text: 'yes' }), 'yes');
});
