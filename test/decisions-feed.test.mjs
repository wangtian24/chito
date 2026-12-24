// Decisions in Slack (CHITO-35): one thread per ticket waiting on the owner, a reply there is the answer.
import test from 'node:test';
import assert from 'node:assert/strict';
const f = await import('../lib/decisions-feed.js');

const ME = 'UOWNER1', BOT = 'UBOT';
function fakeSlack() {
  let n = 100;
  const s = {
    posts: [], reactions: [], threads: {},
    replies: async (_c, ts) => [{ ts, user: BOT }, ...(s.threads[ts] || [])],
    post: async (c, thread, text, broadcast) => { const ts = `${++n}.000`; s.posts.push({ c, ts, thread, text, broadcast: !!broadcast }); return ts; },
    permalink: async (c, ts) => `https://slack.example/archives/${c}/p${ts.replace('.', '')}`,
    react: async (_c, ts, name) => { s.reactions.push(`+${name}@${ts}`); },
    unreact: async (_c, ts, name) => { s.reactions.push(`-${name}@${ts}`); },
  };
  return s;
}
const packet = (tldr, asks) => ({ tldr, summary: `${tldr} (summary)`, body: 'See https://arti.example/s/doc-x for the numbers.', links: [{ label: 'Write-up', url: 'https://arti.example/s/doc-x' }], asks });
const ho = (phase, pk, extra = {}) => ({ handoff: { phase, updated: new Date().toISOString(), session: '11111111-2222-3333-4444-555555555555', packet: pk, ...extra } });

function world(tickets) {
  const calls = { answer: [], decide: [] };
  const deps = {
    waiting: async () => tickets.filter(t => t.waiting !== false && !['done', 'canceled'].includes(t.state)),
    show: async k => ({ events: [], ...tickets.find(t => t.key === k) }),
    answer: async (s, k, text) => { calls.answer.push({ s, k, text }); return 'sent to its session'; },
    decide: async (k, text) => { calls.decide.push({ k, text }); },
  };
  return { deps, calls };
}
const run = (st, slack, deps, settings = {}, ch = 'C1') => f.decisionsPass(st, { slack, ch, me: BOT, allowed: [ME], settings, deps, log: { error() {} } });

test('first run posts only the backfill projects; later new waits are posted once', async () => {
  const tickets = [
    { key: 'MC-COST-LAB-18', project: 'MC-COST-LAB', title: 'Go/no-go: 85% (human)', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('Stop new claims at 85%?', [{ q: 'Stop at 85%?', options: ['A: Go at 85%', 'B: Go at 90%', 'C: No-go'], note: 'A/B: a worker sets it.' }])) },
    { key: 'MC-PAYMENT-1', project: 'MC-PAYMENT', title: 'Get an EIN', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('Get an EIN', [])) },
  ];
  const { deps } = world(tickets), slack = fakeSlack(), st = {};
  let r = await run(st, slack, deps, { decisionsBackfill: ['MC-COST-LAB', 'MC-SKI'] });
  assert.equal(r.posted, 1);
  const [root, detail] = slack.posts;
  assert.match(root.text, /^:raising_hand: \*Decide\* <[^|]+MC-COST-LAB-18\|MC-COST-LAB-18>/);
  assert.match(root.text, /Stop new claims at 85%/);
  assert.equal(detail.thread, root.ts);
  assert.match(detail.text, /\*1\.\* A: Go at 85%\n.*\*2\.\* B: Go at 90%/);
  assert.match(detail.text, /<https:\/\/arti\.example\/s\/doc-x\|Write-up>/);
  assert.ok(st.decisions.tickets['MC-PAYMENT-1'].seeded);

  // Nothing new: nothing posted again.
  r = await run(st, slack, deps);
  assert.equal(r.posted, 0); assert.equal(slack.posts.length, 2);

  // A new ticket waiting on you in any project: its own thread.
  tickets.push({ key: 'MC-GROWTH-52', project: 'MC-GROWTH', title: 'Decide: who draws Aurel?', state: 'todo', assignee: 'human', body: 'Pick one:\n- A: You draw them\n- B: Agents draw them', meta: ho('awaiting', null) });
  r = await run(st, slack, deps);
  assert.equal(r.posted, 1);
  assert.match(slack.posts.at(-1).text, /\*1\.\* You draw them/);
  // Still preparing its briefing: wait for it.
  tickets.push({ key: 'MC-SKI-277', project: 'MC-SKI', title: 'Owner decision: mock', state: 'todo', assignee: 'human', meta: { handoff: { phase: 'preparing' }, brief: { pending: true } } });
  assert.equal((await run(st, slack, deps)).posted, 0);
});

test('a reply picks the option and reaches the session; no session = the ticket decision', async () => {
  const t1 = { key: 'MC-COST-LAB-18', project: 'MC-COST-LAB', title: 'Go/no-go: 85%', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('85%?', [{ q: 'Stop at 85%?', options: ['A: Go at 85%', 'B: Go at 90%', 'C: No-go'] }])) };
  const t2 = { key: 'MC-SKI-277', project: 'MC-SKI', title: 'Owner go/no-go: mock', body: 'Go / change list.', state: 'todo', assignee: 'human', meta: { brief: { error: 'exited' } } };
  const { deps, calls } = world([t1, t2]), slack = fakeSlack(), st = {};
  await run(st, slack, deps, { decisionsBackfill: ['MC-COST-LAB', 'MC-SKI'] });
  const th1 = st.decisions.tickets['MC-COST-LAB-18'].ts, th2 = st.decisions.tickets['MC-SKI-277'].ts;
  slack.threads[th1] = [{ ts: '500.1', user: ME, text: '2' }, { ts: '500.2', user: 'USOMEONE', text: '3' }];
  slack.threads[th2] = [{ ts: '501.1', user: ME, text: '1 looks great' }];
  const r = await run(st, slack, deps);
  assert.equal(r.replies, 2);
  assert.deepEqual(calls.answer.map(c => c.text), ['[MC-COST-LAB-18 handoff feedback] (from Slack) Stop at 85%? -> B: Go at 90%']);
  assert.equal(calls.answer[0].s, '11111111-2222-3333-4444-555555555555');
  assert.deepEqual(calls.decide, [{ k: 'MC-SKI-277', text: 'Owner go/no-go: mock -> Go\nlooks great' }]);
  assert.ok(slack.reactions.includes('+white_check_mark@500.1'));
  assert.ok(slack.posts.some(p => p.thread === th1 && /Got it/.test(p.text)));
  // Read once.
  await run(st, slack, deps);
  assert.equal(calls.answer.length, 1);
});

test('asked again after an answer: a new post in the same thread; closed elsewhere: said so', async () => {
  const t = { key: 'MC-COST-LAB-19', project: 'MC-COST-LAB', title: 'Go/no-go: lean harness', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('Lean harness?', [{ q: 'Pilot?', options: ['A: Go', 'B: No'] }])) };
  const { deps } = world([t]), slack = fakeSlack(), st = {};
  await run(st, slack, deps, { decisionsBackfill: ['MC-COST-LAB'] });
  const th = st.decisions.tickets[t.key].ts;
  slack.threads[th] = [{ ts: '600.1', user: ME, text: 'A' }];
  t.meta.handoff.phase = 'discussing';
  await run(st, slack, deps);
  const n = slack.posts.length;
  // The session asks a follow-up: a new packet, awaiting again.
  t.meta = ho('awaiting', packet('Pilot on 10 or 20 tickets?', [{ q: 'How many?', options: ['10', '20'] }]));
  await run(st, slack, deps);
  const again = slack.posts.slice(n);
  assert.equal(again.length, 1);
  assert.equal(again[0].thread, th); assert.ok(again[0].broadcast);
  assert.match(again[0].text, /Asked again.*\n[\s\S]*\*1\.\* 10/);
  // Answered in chito, then done.
  t.meta.handoff.phase = 'discussing';
  await run(st, slack, deps);
  assert.match(slack.posts.at(-1).text, /Answered in chito/);
  t.state = 'done'; t.result = 'Set it.'; t.waiting = false;
  const r = await run(st, slack, deps);
  assert.equal(r.resolved, 1);
  assert.match(slack.posts.at(-1).text, /Resolved:.*is done/);
  assert.ok(slack.reactions.includes(`+white_check_mark@${th}`));
  assert.equal((await run(st, slack, deps)).resolved, 0);
});

test('a reply to a ticket that no longer waits on you is not sent', async () => {
  const t = { key: 'MC-SKI-9', project: 'MC-SKI', title: 'Go/no-go: x', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('x?', [{ q: 'x?', options: ['A: Go', 'B: No'] }])) };
  const { deps, calls } = world([t]), slack = fakeSlack(), st = {};
  await run(st, slack, deps, { decisionsBackfill: ['MC-SKI'] });
  t.waiting = false;   // blocked again
  await run(st, slack, deps);
  const th = st.decisions.tickets[t.key].ts;
  slack.threads[th] = [{ ts: '700.1', user: ME, text: 'ok', subtype: 'thread_broadcast' }];
  await run(st, slack, deps);
  assert.equal(calls.answer.length + calls.decide.length, 0);
  assert.match(slack.posts.at(-1).text, /not waiting on you now/);
});

test('CHITO-39: open threads move to the decisions channel; a late reply in the old thread still counts', async () => {
  const open = { key: 'MC-COST-LAB-8', project: 'MC-COST-LAB', title: 'Go/no-go: cap', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('Cap?', [{ q: 'Cap?', options: ['A: Go', 'B: No'] }])) };
  const shut = { key: 'MC-COST-LAB-9', project: 'MC-COST-LAB', title: 'Go/no-go: old', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('Old?', [{ q: 'Old?', options: ['A: Go', 'B: No'] }])) };
  const { deps, calls } = world([open, shut]), slack = fakeSlack(), st = {};
  await run(st, slack, deps, { decisionsBackfill: ['MC-COST-LAB'] }, 'CWO');
  shut.state = 'done'; shut.waiting = false;
  // Answered (its session is on it): stays put; asked again later, the new question moves.
  const asked = { key: 'MC-COST-LAB-30', project: 'MC-COST-LAB', title: 'Gate', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('Gate?', [{ q: 'Gate?', options: ['A: Go', 'B: No'] }])) };
  const w0 = world([open, shut, asked]); Object.assign(deps, { waiting: w0.deps.waiting, show: w0.deps.show });
  await run(st, slack, deps, {}, 'CWO');
  st.decisions.tickets[asked.key].answeredAt = new Date().toISOString();
  await run(st, slack, deps, {}, 'CWO');   // resolved in the old channel
  const oldTs = st.decisions.tickets[open.key].ts, n = slack.posts.length;
  const r = await run(st, slack, deps, {}, 'CDEC');
  assert.equal(r.moved, 1);
  const e = st.decisions.tickets[open.key], posts = slack.posts.slice(n);
  assert.equal(e.channel, 'CDEC'); assert.notEqual(e.ts, oldTs);
  assert.deepEqual(e.moved.map(m => [m.channel, m.ts]), [['CWO', oldTs]]);
  assert.match(posts[0].text, /:raising_hand: \*Decide\*.*MC-COST-LAB-8/); assert.equal(posts[0].c, 'CDEC'); assert.equal(posts[0].thread, undefined);
  assert.equal(posts[1].c, 'CDEC'); assert.equal(posts[1].thread, e.ts); assert.match(posts[1].text, /\*1\.\* A: Go/);
  assert.equal(posts[2].c, 'CWO'); assert.equal(posts[2].thread, oldTs); assert.match(posts[2].text, /Moved to <#CDEC>: https:\/\/slack\.example\/archives\/CDEC\//);
  assert.equal(posts.length, 3);
  assert.equal(st.decisions.tickets[shut.key].channel, 'CWO');   // resolved ones stay
  assert.equal(st.decisions.tickets[asked.key].channel, 'CWO');   // answered ones stay
  asked.meta = ho('awaiting', packet('Gate, round 2?', [{ q: 'Which?', options: ['10', '20'] }]), { updated: new Date(Date.now() + 60e3).toISOString() });
  const q = slack.posts.length;
  assert.equal((await run(st, slack, deps, {}, 'CDEC')).moved, 1);
  const qp = slack.posts.slice(q);
  assert.equal(qp.length, 3, qp.map(p => p.text).join('\n---\n'));   // root + detail + pointer, no second "Asked again"
  assert.match(qp[1].text, /\*1\.\* 10/); assert.equal(st.decisions.tickets[asked.key].channel, 'CDEC');
  assert.equal((await run(st, slack, deps, {}, 'CDEC')).moved, 0);   // once
  // A late reply in the old thread is honored and answered there.
  slack.threads[oldTs] = [{ ts: '900.1', user: ME, text: '2' }];
  const m = slack.posts.length;
  await run(st, slack, deps, {}, 'CDEC');
  assert.deepEqual(calls.answer.map(c => c.text), ['[MC-COST-LAB-8 handoff feedback] (from Slack) Cap? -> B: No']);
  assert.ok(slack.posts.slice(m).some(p => p.c === 'CWO' && p.thread === oldTs && /Got it/.test(p.text)));
  // A reply in the new thread reaches it too.
  open.meta = ho('awaiting', packet('Cap?', [{ q: 'Cap?', options: ['A: Go', 'B: No'] }]));
  slack.threads[e.ts] = [{ ts: '901.1', user: ME, text: '1' }];
  await run(st, slack, deps, {}, 'CDEC');
  assert.equal(calls.answer.at(-1).text, '[MC-COST-LAB-8 handoff feedback] (from Slack) Cap? -> A: Go');
  // New waits post in the decisions channel.
  const neu = { key: 'MC-SKI-1', project: 'MC-SKI', title: 'Go/no-go: n', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('N?', [])) };
  const w2 = world([open, neu]); const k = slack.posts.length;
  await run(st, slack, w2.deps, {}, 'CDEC');
  assert.ok(slack.posts.slice(k).length >= 2 && slack.posts.slice(k).every(p => p.c === 'CDEC'));
});

test('readReply: numbers, letters, several questions, free text', () => {
  const one = [{ q: 'Q', options: ['A: Go', 'B: Wait', 'C: No'] }];
  const two = [{ q: 'Q1', options: ['A: x', 'B: y'] }, { q: 'Q2', options: ['A: p', 'B: q', 'C: r'] }];
  assert.deepEqual(f.readReply('2', one), { picks: ['Q -> B: Wait'], text: '' });
  assert.deepEqual(f.readReply('C, not now', one).picks, ['Q -> C: No']);
  assert.deepEqual(f.readReply('a cat would know', one), { picks: [], text: 'a cat would know' });
  assert.deepEqual(f.readReply('2 3', two).picks, ['1. Q1 -> B: y', '2. Q2 -> C: r']);
  assert.deepEqual(f.readReply('Q2:A Q1:1 thanks', two), { picks: ['2. Q2 -> A: p', '1. Q1 -> A: x'], text: 'thanks' });
  assert.deepEqual(f.readReply('9', one), { picks: [], text: '9' });
  assert.deepEqual(f.readReply('I think 1-2 days is fine', two), { picks: [], text: 'I think 1-2 days is fine' });
  // Numbered steps in a body are not options.
  assert.deepEqual(f.asksOf({ title: 'Ship it?', body: '1. Run the migration\n2. Then deploy' })[0].options, []);
});

test('CHITO-43: an answer in hand or parked posts no question; handed back says what failed and takes "retry"', async () => {
  const pk = packet('Land it?', [{ q: 'Land it?', options: ['A: yes', 'B: no'] }]);
  const t = { key: 'MC-SKI-40', project: 'MC-SKI', title: 'Land it', state: 'todo', assignee: 'human', meta: ho('awaiting', pk) };
  const { deps, calls } = world([t]), slack = fakeSlack(), st = {}, retried = [];
  deps.retry = async k => { retried.push(k); return 'sent to its session'; };
  await run(st, slack, deps, { decisionsBackfill: ['MC-SKI'] });
  const th = st.decisions.tickets[t.key].ts;
  slack.threads[th] = [{ ts: '800.1', user: ME, text: 'A' }];
  await run(st, slack, deps);
  t.meta = ho('discussing', pk, { answer: { state: 'queued', reason: 'limit' }, updated: new Date(Date.now() + 60e3).toISOString() });
  let n = slack.posts.length;
  await run(st, slack, deps); await run(st, slack, deps);
  assert.equal(slack.posts.length, n, 'nothing while it is in hand');
  // Parked: one line, no question, and only once.
  t.meta = ho('parked', pk, { park: { until: '2099-12-21T18:30:00Z', why: 'The schedule closes it.', at: 'p1' }, updated: new Date(Date.now() + 90e3).toISOString() });
  await run(st, slack, deps); await run(st, slack, deps);
  assert.equal(slack.posts.length, n + 1);
  assert.match(slack.posts.at(-1).text, /nothing more to do\. It stays open on purpose until .*The schedule closes it/);
  // Back after the tries: what failed, the answer kept, retry.
  t.meta = ho('awaiting', pk, { back: { kind: 'failed', why: 'the last run crashed', text: `[${t.key} handoff feedback] (from Slack) Land it? -> A: yes`, tries: 3, at: 'b1' }, updated: new Date(Date.now() + 120e3).toISOString() });
  n = slack.posts.length;
  await run(st, slack, deps); await run(st, slack, deps);
  assert.equal(slack.posts.length, n + 1);
  assert.match(slack.posts.at(-1).text, /Your answer didn't get done\* \(tried 3 times\)\. What failed: the last run crashed[\s\S]*>Land it\? -&gt; A: yes[\s\S]*`retry`/);
  assert.doesNotMatch(slack.posts.at(-1).text, /Asked again/);
  slack.threads[th].push({ ts: '800.2', user: ME, text: 'Retry' });
  await run(st, slack, deps);
  assert.deepEqual(retried, [t.key]); assert.equal(calls.answer.length, 1);
});

// CHITO-55: a decision for a ticket from a work order also gets one pointer line in the order's thread.
test('order pointers: once per raise, only for tickets from an order, backfilled once, never repeated', async () => {
  const orders = {
    '900.1': { ts: '900.1', channel: 'CORD', tickets: ['CHITO-60', 'CHITO-70'], clusters: { 'CHITO-70': { via: false, keys: ['CHITO-71'], kids: [{ key: 'CHITO-71' }] } } },
  };
  const ix = f.orderIndex(orders);
  const tickets = [
    // Open before this feature: backfilled.
    { key: 'CHITO-60', project: 'CHITO', title: 'Decide: old one', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('Old?', [{ q: 'Keep the old thing?', options: ['Yes', 'No'] }])) },
    // Not from an order: nothing.
    { key: 'MC-OPS-9', project: 'MC-OPS', title: 'Decide: scheduled', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('Sched?', [{ q: 'Run it?', options: ['Yes', 'No'] }])) },
  ];
  const { deps } = world(tickets), slack = fakeSlack(), st = {};
  // Before the feature: threads exist, no pointers.
  await run(st, slack, deps, { decisionsBackfill: ['CHITO', 'MC-OPS'] }, 'CDEC');
  assert.equal(slack.posts.filter(p => p.c === 'CORD').length, 0);
  deps.orderOf = t => f.orderFor(ix, t);
  // Restart with the feature: the backfill points CHITO-60 once, not MC-OPS-9.
  let r = await run(st, slack, deps, {}, 'CDEC');
  assert.equal(r.pointed, 1);
  let ptr = slack.posts.filter(p => p.c === 'CORD');
  assert.equal(ptr.length, 1);
  assert.equal(ptr[0].thread, '900.1'); assert.equal(ptr[0].broadcast, false);
  const th = st.decisions.tickets['CHITO-60'].ts;
  assert.match(ptr[0].text, /CHITO-60\|CHITO-60>.*Keep the old thing\?/);
  assert.ok(ptr[0].text.includes(`https://slack.example/archives/CDEC/p${th.replace('.', '')}`));
  assert.match(ptr[0].text, /Reply there; a reply here is not the decision/);
  // Nothing new: nothing again (the state is what a restart reads).
  const st2 = JSON.parse(JSON.stringify(st));
  assert.equal((await run(st2, slack, deps, {}, 'CDEC')).pointed, 0);

  // New: a cluster child, a worker's follow-up (--after a filed ticket), a "Decide:" that blocks one; permalink down.
  tickets.push(
    { key: 'CHITO-71', project: 'CHITO', title: 'Decide: child', parent: 'CHITO-70', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('Child?', [{ q: 'Child question', options: ['A', 'B'] }])) },
    { key: 'CHITO-80', project: 'CHITO', title: 'Follow-up', blockers: [{ key: 'CHITO-60' }], state: 'todo', assignee: 'human', meta: ho('awaiting', packet('Follow?', [{ q: 'Follow question', options: [] }])) },
    { key: 'CHITO-81', project: 'CHITO', title: 'Decide: blocks', dependents: [{ key: 'CHITO-70' }], state: 'todo', assignee: 'human', meta: ho('awaiting', packet('Blocks?', [{ q: 'Blocks question', options: [] }])) },
    { key: 'CHITO-90', project: 'CHITO', title: 'Decide: by hand', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('Hand?', [{ q: 'Hand question', options: [] }])) },
  );
  slack.permalink = async () => { throw new Error('rate limited'); };
  r = await run(st2, slack, deps, {}, 'CDEC');
  assert.equal(r.posted, 4); assert.equal(r.pointed, 3);
  ptr = slack.posts.filter(p => p.c === 'CORD').slice(1);
  assert.deepEqual(ptr.map(p => p.text.match(/\|(CHITO-\d+)>/)[1]).sort(), ['CHITO-71', 'CHITO-80', 'CHITO-81']);
  assert.ok(ptr.every(p => p.text.includes('<#CDEC>') && p.thread === '900.1'));

  // Answered, then asked again: one more pointer for that raise only.
  const t71 = tickets.find(t => t.key === 'CHITO-71');
  slack.threads[st2.decisions.tickets['CHITO-71'].ts] = [{ ts: '700.1', user: ME, text: '1' }];
  await run(st2, slack, deps, {}, 'CDEC');
  const before = slack.posts.filter(p => p.c === 'CORD').length;
  t71.meta = ho('awaiting', packet('Child again?', [{ q: 'Second question', options: ['A', 'B'] }]), { updated: new Date(Date.now() + 60e3).toISOString() });
  r = await run(st2, slack, deps, {}, 'CDEC');
  assert.equal(r.pointed, 1);
  assert.match(slack.posts.filter(p => p.c === 'CORD').at(-1).text, /Second question/);
  assert.equal((await run(st2, slack, deps, {}, 'CDEC')).pointed, 0);
  assert.equal(slack.posts.filter(p => p.c === 'CORD').length, before + 1);
});

test('order pointers: an answered (in hand) ticket is not backfilled; a failed post is retried, then dropped', async () => {
  const ix = f.orderIndex({ '900.1': { ts: '900.1', channel: 'CORD', tickets: ['CHITO-60', 'CHITO-61'] } });
  const tickets = [
    { key: 'CHITO-60', project: 'CHITO', title: 'Decide: a', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('A?', [{ q: 'A?', options: [] }])) },
    { key: 'CHITO-61', project: 'CHITO', title: 'Decide: b', state: 'todo', assignee: 'human', meta: ho('awaiting', packet('B?', [{ q: 'B?', options: [] }])) },
  ];
  const { deps } = world(tickets), slack = fakeSlack(), st = {};
  await run(st, slack, deps, { decisionsBackfill: ['CHITO'] }, 'CDEC');
  for (const e of Object.values(st.decisions.tickets)) delete e.raises;   // entries from before the feature
  tickets[1].meta.handoff.phase = 'discussing';   // answered in chito before the feature went live
  deps.orderOf = t => f.orderFor(ix, t);
  const post = slack.post;
  let fails = 5;
  slack.post = async (c, ...a) => { if (c === 'CORD' && fails-- > 0) throw new Error('not_in_channel'); return post(c, ...a); };
  for (let i = 0; i < 4; i++) await run(st, slack, deps, {}, 'CDEC');
  assert.equal(slack.posts.filter(p => p.c === 'CORD').length, 0);   // 3 tries for CHITO-60, then given up; none for CHITO-61
  assert.equal(st.decisions.tickets['CHITO-60'].pointed, 1);
  assert.ok(!st.decisions.tickets['CHITO-61'].raises);
});
