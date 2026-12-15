// Chat queue (lib/chat-queue.js, CHITO-45): messages to a busy bot wait and go as its next turn, in order and joined;
// a queued message can be removed; a steer goes into the running turn, and one the turn never took (the turn ended
// first) goes as the next turn: never lost, never twice. Plus the bots.js routing (sendToBot queues when thinking).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChatQueue } from '../lib/chat-queue.js';
import { sendToBot } from '../lib/bots.js';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chito-cq-')), 'chat-queue.json');

// A fake bot: busy while a turn runs; messages rows with an atomic withdraw/deliver like bl's.
function fakeBot() {
  const f = { busy: true, turns: [], msgs: new Map(), seq: 0, steerable: true };
  f.deps = {
    busy: async () => f.busy,
    deliver: async (_t, text) => { if (f.busy) return { ok: false, busy: true }; f.turns.push(text); f.busy = true; return { ok: true }; },
    steer: async (_t, text) => f.steerable ? (f.msgs.set(++f.seq, { body: text, delivered: null, via: null }), { msg: f.seq }) : { error: 'no session' },
    msgState: async id => f.msgs.get(id) || null,
    withdraw: async id => { const m = f.msgs.get(id); if (!m || m.delivered) return false; Object.assign(m, { delivered: 'now', via: 'withdrawn' }); return true; },
  };
  f.hookDelivers = () => { const got = []; for (const m of f.msgs.values()) if (!m.delivered) { Object.assign(m, { delivered: 'now', via: 'hook' }); got.push(m.body); } return got; };
  return f;
}

test('queued messages wait while busy, then go as one turn in order', async () => {
  const f = fakeBot();
  const q = createChatQueue(f.deps, { file: tmpFile() });
  await q.add('bot:g', 'first');
  await q.add('bot:g', 'second');
  await q.drain();
  assert.equal(f.turns.length, 0, 'nothing goes while the bot is busy');
  assert.deepEqual(q.list('bot:g').map(x => x.state), ['queued', 'queued']);
  f.busy = false;
  await q.drain();
  assert.deepEqual(f.turns, ['first\n\nsecond']);
  assert.deepEqual(q.list('bot:g').map(x => x.state), ['sent', 'sent']);
  await q.drain();
  assert.equal(f.turns.length, 1, 'sent once');
});

test('a queued message can be removed before it is sent', async () => {
  const f = fakeBot();
  const q = createChatQueue(f.deps, { file: tmpFile() });
  const a = await q.add('bot:g', 'keep');
  const b = await q.add('bot:g', 'drop');
  assert.equal((await q.cancel(b.id)).ok, true);
  f.busy = false;
  await q.drain();
  assert.deepEqual(f.turns, ['keep']);
  assert.equal((await q.cancel(a.id)).ok, false, 'a sent message cannot be removed');
});

test('the queue survives a restart; a send cut off mid-way is never sent again', async () => {
  const f = fakeBot(), file = tmpFile();
  const q = createChatQueue(f.deps, { file });
  await q.add('bot:g', 'later');
  await q.drain();   // its own pass (busy) is over before the other instances look
  const q2 = createChatQueue(f.deps, { file });
  assert.deepEqual(q2.list('bot:g').map(x => x.state), ['queued']);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')); raw.items[0].state = 'sending'; fs.writeFileSync(file, JSON.stringify(raw));
  const q3 = createChatQueue(f.deps, { file });
  f.busy = false;
  await q3.drain();
  assert.equal(f.turns.length, 0);
  assert.equal(q3.list('bot:g')[0].state, 'sent');
});

test('a failed send stays queued and is tried again later', async () => {
  const f = fakeBot();
  let t = 1000;
  const q = createChatQueue({ ...f.deps, deliver: async () => ({ ok: false, error: 'boom' }) }, { file: tmpFile(), now: () => t });
  await q.add('bot:g', 'x');
  f.busy = false;
  await q.drain();
  const [x] = q.list('bot:g');
  assert.equal(x.state, 'queued'); assert.equal(x.error, 'boom');
});

test('steer: the running turn takes it (steered), nothing more is sent', async () => {
  const f = fakeBot();
  const q = createChatQueue(f.deps, { file: tmpFile() });
  const s = await q.add('bot:g', 'i mean /compare', { steer: true });
  assert.equal(s.state, 'steering');
  assert.deepEqual(f.hookDelivers(), ['i mean /compare']);   // next tool call (or the Stop hook)
  await q.drain();
  assert.equal(q.list('bot:g')[0].state, 'steered');
  f.busy = false;
  await q.drain();
  assert.deepEqual(f.turns, [], 'not delivered twice');
});

test('steer/turn-end race: a steer the turn never took goes as the next turn, once', async () => {
  const f = fakeBot();
  const q = createChatQueue(f.deps, { file: tmpFile() });
  await q.add('bot:g', 'queued first');
  await q.add('bot:g', 'steer late', { steer: true });
  f.busy = false;                     // the turn ended before any hook ran
  await q.drain();
  assert.deepEqual(f.turns, ['queued first\n\nsteer late']);
  assert.deepEqual(f.hookDelivers(), [], 'the hook can no longer deliver it (withdrawn)');
  assert.deepEqual(q.list('bot:g').map(x => x.state), ['sent', 'sent']);
});

test('steer/turn-end race: the hook won just before the withdraw: steered, not sent again', async () => {
  const f = fakeBot();
  const q = createChatQueue({ ...f.deps, busy: async () => { f.hookDelivers(); return false; } }, { file: tmpFile() });
  f.busy = false;
  await q.add('bot:g', 'steer', { steer: true });
  await q.drain();
  assert.deepEqual(f.turns, []);
  assert.equal(q.list('bot:g')[0].state, 'steered');
});

test('steer with nothing to steer falls back to the queue and says so; cancel of a steer withdraws it', async () => {
  const f = fakeBot();
  f.steerable = false;
  const q = createChatQueue(f.deps, { file: tmpFile() });
  const x = await q.add('bot:g', 'hi', { steer: true });
  assert.equal(x.state, 'queued'); assert.match(x.note, /can't steer/);
  f.steerable = true;
  const y = await q.add('bot:g', 'oops', { steer: true });
  assert.equal((await q.cancel(y.id)).ok, true);
  assert.deepEqual(f.hookDelivers(), []);
  const z = await q.add('bot:g', 'taken', { steer: true });
  f.hookDelivers();
  const c = await q.cancel(z.id);
  assert.equal(c.ok, false); assert.equal(c.item.state, 'steered');
});

// bots.js routing with mocked deps: a thinking bot's message goes to the queue (Send) or steers (Steer).
function botDeps(status, queue) {
  const runs = [];
  return {
    runs,
    deps: {
      run: async (args) => { runs.push(args); if (args[0] === 'bot') return JSON.stringify({ name: 'g', current_session: 'aaaaaaaa-0000-0000-0000-000000000000', status, updated: new Date().toISOString(), cwd: '/tmp' }); return '{}'; },
      liveSessions: () => new Map(), liveTty: async () => null, bgRuns: new Map(), chatQueue: queue,
      startBackground: async () => { runs.push(['started']); return { pid: 1 }; }, bgEnv: () => ({}), blEnv: {}, bl: 'bl',
    },
  };
}
test('sendToBot: thinking bot -> queued (or steering); idle bot with waiting messages -> queued behind them', async () => {
  const added = [];
  const queue = { add: async (t, text, o) => { added.push([t, text, o.steer]); return { id: added.length, state: o.steer ? 'steering' : 'queued' }; }, list: () => [] };
  let { deps } = botDeps('thinking', queue);
  let r = await sendToBot(deps, 'g', 'hello');
  assert.equal(r.body.action, 'waiting');
  r = await sendToBot(deps, 'g', 'steer it', { steer: true });
  assert.equal(r.body.action, 'steering');
  assert.deepEqual(added, [['bot:g', 'hello', false], ['bot:g', 'steer it', true]]);
  r = await sendToBot(deps, 'g', 'x', { direct: true });
  assert.equal(r.status, 409, 'the queue\'s own send never queues again');
  ({ deps } = botDeps('asleep', { ...queue, list: () => [{ state: 'steering' }] }));
  assert.equal((await sendToBot(deps, 'g', 'after a leftover steer')).body.action, 'waiting', 'a leftover steer goes first');
  const waiting = { ...queue, list: () => [{ state: 'queued' }] };
  ({ deps } = botDeps('asleep', waiting));
  r = await sendToBot(deps, 'g', 'after the others', { steer: true });
  assert.equal(r.body.action, 'waiting', 'an idle bot with waiting messages: in line, not steered');
  const plain = botDeps('asleep', { ...queue, list: () => [] });
  r = await sendToBot(plain.deps, 'g', 'now');
  assert.equal(r.body.action, 'background');
});

test('a started run that refuses the turn (claimed in between): the batch goes back to the queue, then is sent once', async () => {
  const f = fakeBot();
  let refuse;
  let first = true;
  const q = createChatQueue({ ...f.deps, deliver: async (t, text) => {
    if (first) { first = false; return { ok: true, refused: new Promise(ok => { refuse = ok; }) }; }
    return f.deps.deliver(t, text);
  } }, { file: tmpFile() });
  await q.add('bot:g', 'a'); await q.add('bot:g', 'b');
  f.busy = false;
  await q.drain();
  assert.deepEqual(q.list('bot:g').map(x => x.state), ['sent', 'sent']);
  refuse(true); await new Promise(ok => setTimeout(ok, 0));
  assert.deepEqual(q.list('bot:g').map(x => x.state), ['queued', 'queued']);
  await q.drain();
  assert.deepEqual(f.turns, ['a\n\nb']);
});

test('withdraw fails (bl error): the steer stays steering, nothing after it is sent, cancel says try again', async () => {
  const f = fakeBot();
  let broken = true;
  const q = createChatQueue({ ...f.deps, withdraw: async id => { if (broken) throw new Error('database is locked'); return f.deps.withdraw(id); } }, { file: tmpFile() });
  const s = await q.add('bot:g', 'steer', { steer: true });
  await q.add('bot:g', 'after');
  assert.equal((await q.cancel(s.id)).ok, false);
  f.busy = false;
  await q.drain();
  assert.deepEqual(f.turns, []);
  assert.deepEqual(q.list('bot:g').map(x => x.state), ['steering', 'queued']);
  broken = false;
  await q.drain();
  assert.deepEqual(f.turns, ['steer\n\nafter']);
});
