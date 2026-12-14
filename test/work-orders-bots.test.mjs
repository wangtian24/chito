// Work orders → bots (lib/work-orders-bots.js): a prefix sends a message to a bot, the triage routes a question to a
// head (or the CoS), a reply in the thread continues with the same bot, and the bot's answer is posted in the thread.
// Fake Slack throughout; the last test runs the real `bl bot ask` and inbox over a scratch backlog DB with a fake claude.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BL = path.join(ROOT, 'backlog/bin/bl');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-wob-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
Object.assign(process.env, {
  CHITO_WO_SETTINGS: path.join(dir, 'settings.json'), CHITO_WO_STATE: path.join(dir, 'state.json'), CHITO_WO_FILES: path.join(dir, 'files'),
  CHITO_BL: BL, BL_HOME: dir, BL_DB: path.join(dir, 't.db'), CHITO_BACKLOG_DB: path.join(dir, 't.db'), BL_AGENT: 'test', BL_BOT: '', BL_TICKET: '',
});
const wo = await import('../lib/work-orders.js');
const { botRoutes, addTeams, parsePrefix } = await import('../lib/work-orders-bots.js');
const { handleBots } = await import('../lib/bots.js');

const ME = 'U111AAAA';
const ROWS = [{ name: 'cos', role: 'cos', team: null }, { name: 'growth', role: 'head', team: 'GROWTH' }, { name: 'ops', role: 'head', team: 'OPS' }];
const ROUTES = addTeams(botRoutes(ROWS), [{ key: 'GROWTH' }, { key: 'OPS' }, { key: 'BUSINESS' }]);

function fakeSlack() {
  const s = {
    top: [], threads: {}, posts: [], reactions: [],
    me: async () => 'UBOT', resolve: async () => 'C1',
    history: async (_c, oldest) => s.top.filter(m => Number(m.ts) > Number(oldest)).reverse(),
    replies: async (_c, ts) => [s.top.find(m => m.ts === ts), ...(s.threads[ts] || [])],
    post: async (_c, thread, text) => { s.posts.push({ thread, text }); return String(Date.now()); },
    react: async (_c, ts, name) => { s.reactions.push(`+${name}@${ts}`); },
    unreact: async (_c, ts, name) => { s.reactions.push(`-${name}@${ts}`); },
  };
  return s;
}
// A fake inbox: asks get ids, answers are set by the test.
function fakeBots() {
  const f = { asks: [], answers: {}, next: 100 };
  f.deps = {
    bots: async () => ({ rows: ROWS, routes: ROUTES }),
    botAsk: async (name, text, { from, thread }) => { const id = f.next++; f.asks.push({ id, name, text, from, thread }); return { id, thread: thread ?? id }; },
    botAnswer: async id => ({ id, answer: f.answers[id] ?? null }),
  };
  return f;
}
const later = n => (Number(wo.loadState().cursor || Date.now() / 1000) + n).toFixed(6);

test('prefixes: to X:, X:, @X, any case, bot names and team keys; a team without a head goes to the CoS', () => {
  const p = t => { const r = parsePrefix(t, ROUTES); return r && [r.bot, r.rest]; };
  assert.deepEqual(p('to growth: how are sign-ups?'), ['growth', 'how are sign-ups?']);
  assert.deepEqual(p('Growth: why the dip'), ['growth', 'why the dip']);
  assert.deepEqual(p('@OPS is prod ok'), ['ops', 'is prod ok']);
  assert.deepEqual(p('@growth: hi'), ['growth', 'hi']);
  assert.deepEqual(p('cos: what matters this week?\nmore'), ['cos', 'what matters this week?\nmore']);
  assert.deepEqual(p('chief: x'), ['cos', 'x']);
  assert.deepEqual(p('business: what is our revenue'), ['cos', 'what is our revenue']);   // no head yet
  assert.equal(parsePrefix('business: x', ROUTES).route.viaTeam, 'BUSINESS');
  for (const t of ['fix the legend', 'Note: remember this', 'growth is slow, look at it', 'to do: x', 'growth:', 'To growth sign-ups, write 3 SEO pages', 'to business owners, send a survey', 'To Growth plan the launch', 'growth, hi', '@nobody hi', '']) assert.equal(p(t), null, t);
  assert.equal(parsePrefix('cos: x', new Map()), null);
});

test('a prefixed order goes to the bot, its answer comes to the thread, and replies keep talking to it', async () => {
  wo.saveSettings({ enabled: true, channel: 'work-orders', users: ME });
  const slack = fakeSlack(), f = fakeBots(); let triaged = 0;
  const deps = { slack, states: async () => ({}), triage: async () => { triaged++; return { tickets: [], notes: [], links: [], summary: '' }; }, ...f.deps };
  const ts = later(5);
  slack.top.push({ ts, user: ME, text: 'To Growth: how are sign-ups this week? &lt;3' });
  let r = await wo.tick(deps);
  assert.equal(triaged, 0); assert.equal(r.orders, 1); assert.equal(r.waiting, 1);
  assert.deepEqual(f.asks[0], { id: 100, name: 'growth', text: 'how are sign-ups this week? <3', from: `channel:slack:${ts}`, thread: null });
  assert.equal(slack.posts.length, 1); assert.equal(slack.posts[0].thread, ts);
  assert.match(slack.posts[0].text, /^\*Asked \*growth\* \(head of GROWTH\)\*/);
  assert.deepEqual(slack.reactions, [`+eyes@${ts}`]);
  const o = wo.loadState().orders[ts];
  assert.equal(o.bot, 'growth'); assert.equal(o.inbox, 100); assert.deepEqual(o.tickets, []);

  // Nothing yet: nothing posted. Then the answer: posted in the thread, ✅ on the message.
  assert.equal((await wo.tick(deps)).answers, 0);
  f.answers[100] = 'Sign-ups are *up* 12% <wow>';
  r = await wo.tick(deps);
  assert.equal(r.answers, 1); assert.equal(r.waiting, 0);
  assert.equal(slack.posts.at(-1).thread, ts);
  assert.equal(slack.posts.at(-1).text, '*growth:*\nSign-ups are *up* 12% &lt;wow&gt;');
  assert.deepEqual(slack.reactions.slice(-2), [`-eyes@${ts}`, `+white_check_mark@${ts}`]);
  assert.equal((await wo.tick(deps)).answers, 0);   // posted once

  // A second answer appended to the same row (it asked another bot first) is posted as more.
  f.answers[100] += '\n\nOps confirms the outage was short.';
  await wo.tick(deps);
  assert.equal(slack.posts.at(-1).text, '*growth (more):*\nOps confirms the outage was short.');

  // A reply in the thread: same bot, same inbox thread, no triage.
  slack.threads[ts] = [{ ts: later(10), user: ME, text: 'and last week?', thread_ts: ts }];
  r = await wo.tick(deps);
  assert.equal(r.followups, 1); assert.equal(triaged, 0);
  assert.deepEqual(f.asks[1], { id: 101, name: 'growth', text: 'and last week?', from: `channel:slack:${ts}`, thread: 100 });
  f.answers[101] = 'Flat.';
  await wo.tick(deps);
  assert.equal(slack.posts.at(-1).text, '*growth:*\nFlat.');

  // A reply with another prefix switches bots (a new inbox thread), and later replies follow it.
  slack.threads[ts].push({ ts: later(20), user: ME, text: 'ops: was prod down on Tuesday?', thread_ts: ts });
  await wo.tick(deps);
  assert.deepEqual([f.asks[2].name, f.asks[2].thread, f.asks[2].text], ['ops', null, 'was prod down on Tuesday?']);
  slack.threads[ts].push({ ts: later(21), user: ME, text: 'how long?', thread_ts: ts });
  await wo.tick(deps);
  assert.deepEqual([f.asks[3].name, f.asks[3].thread], ['ops', 102]);
  assert.equal(triaged, 0);
});

test('without a prefix the triage decides: a team discussion is routed to a head and the thread says who; work stays tickets', async () => {
  const slack = fakeSlack(), f = fakeBots(); const seen = [];
  const deps = { slack, ...f.deps, states: async k => Object.fromEntries(k.map(x => [x, { state: 'todo', project: 'MC-OPS', title: 'Fix it' }])),
    triage: async a => { seen.push(a);
      if (/why/.test(a.text)) return { tickets: [], notes: [], links: [], summary: 'A question.', route: { bot: 'ops', why: 'about prod errors' } };
      if (/think/.test(a.text)) return { tickets: [], notes: [], links: [], summary: '', route: { bot: 'nobody', why: 'spans teams' } };
      return { tickets: [{ key: 'MC-OPS-1', title: 'Fix it' }], notes: [], links: [], summary: 'Filed.', route: null }; } };
  const q = later(30), w = later(31), x = later(32);
  slack.top.push({ ts: q, user: ME, text: 'why did 5xx spike last night?' }, { ts: w, user: ME, text: 'fix the 5xx on /api/maps' }, { ts: x, user: ME, text: 'what do you think of a Steam launch?' });
  await wo.tick(deps);
  // The triage saw who can take questions.
  const prompt = wo.triagePrompt(seen[0]);
  assert.match(prompt, /- ops: head of team OPS/); assert.match(prompt, /"route":\{"bot":"<name>"/);
  // CHITO-37: the triage is the CoS; the cos bot is no route and no fallback.
  assert.doesNotMatch(prompt, /- cos:|when it spans teams, has no head, or is unclear/); assert.match(prompt, /You are the Chief of Staff/);
  assert.equal(f.asks.length, 1);
  assert.deepEqual([f.asks[0].name, f.asks[0].text, f.asks[0].from], ['ops', 'why did 5xx spike last night?', `channel:slack:${q}`]);
  const qPost = slack.posts.find(p => p.thread === q);
  assert.match(qPost.text, /^\*A team discussion, so I asked \*ops\* \(head of OPS\)\*: about prod errors/);
  assert.equal(slack.posts.filter(p => p.thread === q).length, 1);   // nothing filed: no "Nothing filed" post
  // Work: tickets as before, no bot.
  assert.match(slack.posts.find(p => p.thread === w).text, /^\*Filed 1 ticket\*/);
  assert.equal(wo.loadState().orders[w].bot, undefined);
  // A route to a bot that doesn't exist no longer falls back to the CoS: the triage's own reply stands.
  assert.match(slack.posts.find(p => p.thread === x).text, /^\*Nothing filed\*/);
  assert.doesNotMatch(slack.posts.filter(p => p.thread === x).map(p => p.text).join('\n'), /asked/);
  // In an order with tickets, a routed question doesn't take the thread over: a plain reply still goes to the triage.
  const wo2 = wo.loadState().orders[w]; wo2.bot = 'ops'; wo2.inbox = 5;
  const st2 = wo.loadState(); st2.orders[w] = wo2; fs.writeFileSync(process.env.CHITO_WO_STATE, JSON.stringify(st2));
  slack.threads[w] = [{ ts: later(39), user: ME, text: 'drop it, not needed', thread_ts: w }];
  const n0 = seen.length, a0 = f.asks.length;
  await wo.tick(deps);
  assert.equal(seen.length, n0 + 1); assert.equal(f.asks.length, a0);
  // A follow-up in the routed thread goes to ops, not the triage.
  slack.threads[q] = [{ ts: later(40), user: ME, text: 'was it the deploy?', thread_ts: q }];
  const before = seen.length;
  await wo.tick(deps);
  assert.equal(seen.length, before);
  assert.deepEqual([f.asks.at(-1).name, f.asks.at(-1).thread], ['ops', f.asks[0].id]);
});

test('CHITO-37: a question the triage answers itself gets one reply, no bot; a cos route is ignored; "cos:" still reaches cos', async () => {
  const slack = fakeSlack(), f = fakeBots(); let triaged = 0;
  const deps = { slack, ...f.deps, states: async () => ({}),
    triage: async a => { triaged++;
      if (/moving/.test(a.text)) return { tickets: [], notes: [], links: [], summary: 'Checked the daemon.', answer: 'CHITO-9 waits on quota for account work; personal has room, so I ran bl go.', route: { bot: 'ops', why: 'daemon' } };
      return { tickets: [], notes: [], links: [], summary: 'Spans teams.', route: { bot: 'cos', why: 'spans teams' } }; } };
  const q = later(60), s2 = later(61), c = later(62);
  slack.top.push({ ts: q, user: ME, text: "why isn't CHITO-9 moving?" }, { ts: s2, user: ME, text: 'thoughts on the roadmap?' }, { ts: c, user: ME, text: 'cos: reconcile the week' });
  await wo.tick(deps);
  const qPosts = slack.posts.filter(p => p.thread === q);
  assert.equal(qPosts.length, 1);
  assert.match(qPosts[0].text, /^CHITO-9 waits on quota/);
  assert.doesNotMatch(qPosts[0].text, /Nothing filed|asked|Checked the daemon/);
  assert.ok(slack.reactions.includes(`+white_check_mark@${q}`));
  assert.equal(wo.loadState().orders[q].bot, undefined);
  // The triage naming cos is not followed.
  assert.doesNotMatch(slack.posts.filter(p => p.thread === s2).map(p => p.text).join('\n'), /asked/);
  // Only the explicit prefix reaches cos, without the triage.
  assert.deepEqual(f.asks.map(a => [a.name, a.text]), [['cos', 'reconcile the week']]);
  assert.equal(triaged, 2);
});

test('a bot ask that fails says so; an answer that never comes is given up after a day', async () => {
  const slack = fakeSlack(), f = fakeBots();
  const deps = { slack, states: async () => ({}), triage: async () => ({ tickets: [], notes: [], links: [], summary: '' }), ...f.deps,
    botAsk: async () => { throw new Error('no bot growth'); } };
  const ts = later(50);
  slack.top.push({ ts, user: ME, text: 'growth: hello?' });
  await wo.tick(deps);
  assert.ok(slack.reactions.includes(`+x@${ts}`));
  assert.match(slack.posts.at(-1).text, /^\*Couldn't ask growth\.\* no bot growth/);

  const st = JSON.parse(fs.readFileSync(process.env.CHITO_WO_STATE, 'utf8'));
  st.botAsks = [{ id: 9, bot: 'cos', channel: 'C1', threadTs: ts, msgTs: ts, at: new Date(Date.now() - 25 * 36e5).toISOString(), posted: 0, answeredAt: null }];
  fs.writeFileSync(process.env.CHITO_WO_STATE, JSON.stringify(st));
  await wo.tick({ ...deps, botAnswer: async () => ({ id: 9, answer: null }) });
  assert.match(slack.posts.at(-1).text, /No answer from \*cos\* after 24 hours/);
  assert.equal(wo.loadState().botAsks.length, 0);
});

test('?help explains talking to a bot', async () => {
  const g = wo.usageGuide('work-orders');
  assert.match(g, /\*Talk to a bot\*/); assert.match(g, /`to growth: …`/); assert.match(g, /a question I look up and answer here myself/);
});

test('API: POST /api/bots/NAME/ask and GET /api/bots/inbox/ID (mocked deps)', async () => {
  const calls = [];
  const res = () => { const r = { status: 0, body: null }; return r; };
  const deps = {
    run: async (args, input) => { calls.push([args, input]); return JSON.stringify({ id: 41, to: args[2], how: 'waking it (headless)' }); },
    inboxAnswer: async id => (id === 41 ? { id: 41, to: 'cos', from: 'channel:yupp', thread: 41, answer: 'Yes.', answered_at: 'x' } : null),
    readBody: async req => req.body, send: (r, status, body) => { r.status = status; r.body = body; },
  };
  const call = async (method, p, body, headers = { 'x-chito': '1' }) => { const r = res(); await handleBots({ method, headers, body: JSON.stringify(body) }, r, p, deps); return r; };
  let r = await call('POST', '/api/bots/cos/ask', { text: 'is the launch on track?', from: 'channel:yupp', thread: 41 });
  assert.equal(r.status, 200); assert.deepEqual(r.body, { id: 41, thread: 41, how: 'waking it (headless)' });
  assert.deepEqual(calls[0], [['bot', 'ask', 'cos', '-', '--from', 'channel:yupp', '--json', '--thread', '41'], 'is the launch on track?']);
  r = await call('POST', '/api/bots/cos/ask', { text: 'x' });
  assert.equal(calls[1][0][5], 'channel:api');
  assert.equal((await call('POST', '/api/bots/cos/ask', { text: 'x', from: 'bot:growth' })).status, 400);   // no posing as a bot
  assert.equal((await call('POST', '/api/bots/cos/ask', { text: 'x', from: 'human' })).status, 400);       // or as the owner
  assert.equal((await call('POST', '/api/bots/cos/ask', { text: 'x', from: 'channel:other', thread: 41 })).status, 400);   // someone else's thread
  assert.equal((await call('POST', '/api/bots/cos/ask', { text: '' })).status, 400);
  assert.equal((await call('POST', '/api/bots/cos/ask', { text: 'x', thread: 'abc' })).status, 400);
  assert.equal((await call('POST', '/api/bots/cos/ask', { text: 'x' }, {})).status, 405);   // the x-chito header
  r = await call('GET', '/api/bots/inbox/41');
  assert.deepEqual([r.status, r.body.answer], [200, 'Yes.']);
  assert.equal((await call('GET', '/api/bots/inbox/42')).status, 404);
});

test('real bl over a scratch DB: a Slack question reaches the bot\'s inbox, wakes it, and its answer comes back', async () => {
  const fake = path.join(dir, 'fake-claude');
  fs.writeFileSync(fake, `#!/usr/bin/env python3
import json, sys
a = sys.argv[1:]
p = a[a.index("-p") + 1]
print(json.dumps({"type": "result", "result": "Ready." if "--session-id" in a else "Answer from the bot: " + [l for l in p.splitlines() if l.startswith("> ")][-1][2:]}))
`, { mode: 0o755 });
  process.env.BL_CLAUDE_BIN = fake;
  const bl = args => execFileSync(BL, args, { env: { ...process.env, CLAUDE_CODE_SESSION_ID: '' }, encoding: 'utf8' });
  bl(['team', 'add', 'GROWTH', 'Growth', '--desk', 'MC-GROWTH']);
  bl(['bot', 'add', 'cos', '--role', 'cos']);
  bl(['bot', 'add', 'growth', '--role', 'head', '--team', 'GROWTH']);
  const slack = fakeSlack();
  const deps = { slack, states: async () => ({}), triage: async () => { throw new Error('no triage for a prefix'); } };
  const ts = later(60);
  slack.top.push({ ts, user: ME, text: 'growth: how many sign-ups?' });
  await wo.tick(deps);
  assert.match(slack.posts[0].text, /Asked \*growth\* \(head of GROWTH\)/);
  const ask = wo.loadState().botAsks[0];
  const row = JSON.parse(bl(['bot', 'inbox', 'growth', '--json'])).find(x => x.id === ask.id);
  assert.equal(row.from_actor, `channel:slack:${ts}`); assert.equal(row.body, 'how many sign-ups?');
  // The wake runs in the background (fake claude); poll the way chito does until the answer is posted.
  let posted = null;
  for (let i = 0; i < 60 && !posted; i++) {
    await new Promise(r => setTimeout(r, 250));
    await wo.tick(deps);
    posted = slack.posts.find(p => p.text.startsWith('*growth:*'));
  }
  assert.ok(posted, 'the answer was posted');
  assert.match(posted.text, /Answer from the bot: how many sign-ups\?/);
  // A thread reply continues the same inbox thread.
  slack.threads[ts] = [{ ts: later(70), user: ME, text: 'and churn?', thread_ts: ts }];
  await wo.tick(deps);
  const rows = JSON.parse(bl(['bot', 'inbox', 'growth', '--json']));
  assert.equal(rows.at(-1).body, 'and churn?'); assert.equal(rows.at(-1).thread, ask.id);
});

test('CHITO-37: parseTriage keeps the answer; formatTriage leads with it, summary only when something was filed', async () => {
  const { formatTriage } = await import('../lib/work-orders-slack.js');
  const r = wo.parseTriage('x\n```json\n{"tickets":[],"notes":[],"answer":" It is waiting on a slot. ","summary":"s","route":{"bot":"cos","why":"q"}}\n```');
  assert.equal(r.answer, 'It is waiting on a slot.');
  assert.equal(formatTriage(r), 'It is waiting on a slot.');
  const t = formatTriage({ ...r, tickets: [{ key: 'CHITO-9', title: 'Fix', state: 'todo', project: 'CHITO', action: 'created' }] });
  assert.match(t, /^It is waiting on a slot\.\n\n\*Filed 1 ticket\*\ns\n/);
});
