// The teams channel (lib/teams-channel.js, backlog/bin/posts.py): bot posts go out as "*Growth head:* …" with their ts
// recorded, the per-day limit and the length cap hold, a reply in a post's thread reaches that bot (the post quoted) and
// its answer comes back in the thread, and a top-level "to growth: …" works like a work order. Fake Slack throughout;
// the outbox and the limit are the real `bl bot post` / `bot outbox` over a scratch backlog DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BL = path.join(ROOT, 'backlog/bin/bl');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-tc-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
Object.assign(process.env, {
  CHITO_WO_SETTINGS: path.join(dir, 'settings.json'), CHITO_WO_STATE: path.join(dir, 'wo-state.json'), CHITO_TC_STATE: path.join(dir, 'tc-state.json'),
  CHITO_WO_FILES: path.join(dir, 'files'), CHITO_BL: BL, BL_HOME: dir, BL_DB: path.join(dir, 't.db'), CHITO_BACKLOG_DB: path.join(dir, 't.db'),
  BL_AGENT: 'test', BL_BOT: '', BL_TICKET: '', CLAUDE_CODE_SESSION_ID: '', CHITO_URL: 'http://127.0.0.1:9',   // nothing listens: bot post just queues
});
const wo = await import('../lib/work-orders.js');
const tc = await import('../lib/teams-channel.js');
const { botRoutes, addTeams } = await import('../lib/work-orders-bots.js');

const ME = 'U111AAAA';
const ROWS = [{ name: 'cos', role: 'cos', team: null }, { name: 'growth', role: 'head', team: 'GROWTH' }];
const ROUTES = addTeams(botRoutes(ROWS), [{ key: 'GROWTH' }]);
const bl = (args, env = {}) => spawnSync(BL, args, { env: { ...process.env, ...env }, encoding: 'utf8' });

execFileSync(BL, ['project', 'add', 'MC-GROWTH', 'Growth desk'], { env: process.env });
execFileSync(BL, ['team', 'add', 'GROWTH', 'Growth', '--desk', 'MC-GROWTH'], { env: process.env });
execFileSync(BL, ['bot', 'add', 'cos', '--role', 'cos'], { env: process.env });
execFileSync(BL, ['bot', 'add', 'growth', '--role', 'head', '--team', 'GROWTH'], { env: process.env });

let clock = Date.now() / 1000;
const nextTs = () => (clock += 1).toFixed(6);
// Slack as one channel: top-level messages, threads, our posts land in both.
function fakeSlack() {
  const s = {
    top: [], threads: {}, posts: [], reactions: [],
    me: async () => 'UBOT', resolve: async () => 'CTEAMS',
    history: async (_c, oldest) => s.top.filter(m => Number(m.ts) > Number(oldest)).map(m => ({ ...m, ...(s.threads[m.ts]?.length ? { latest_reply: s.threads[m.ts].at(-1).ts } : {}) })).reverse(),
    replies: async (_c, ts) => [s.top.find(m => m.ts === ts), ...(s.threads[ts] || [])],
    post: async (_c, thread, text) => {
      const ts = nextTs(), m = { ts, bot_id: 'B1', user: 'UBOT', text };
      s.posts.push({ thread, text, ts });
      if (thread) (s.threads[thread] ||= []).push({ ...m, thread_ts: thread }); else s.top.push(m);
      return ts;
    },
    react: async (_c, ts, name) => { s.reactions.push(`+${name}@${ts}`); },
    unreact: async (_c, ts, name) => { s.reactions.push(`-${name}@${ts}`); },
    reply: (root, user, text) => { const m = { ts: nextTs(), thread_ts: root, user, text }; (s.threads[root] ||= []).push(m); return m.ts; },
    say: (user, text) => { const m = { ts: nextTs(), user, text }; s.top.push(m); return m.ts; },
  };
  return s;
}
function fakeBots() {
  const f = { asks: [], answers: {}, next: 100 };
  f.deps = {
    bots: async () => ({ rows: ROWS, routes: ROUTES }),
    botAsk: async (name, text, { from, thread }) => { const id = f.next++; f.asks.push({ id, name, text, from, thread }); return { id, thread: thread ?? id }; },
    botAnswer: async id => ({ id, answer: f.answers[id] ?? null }),
  };
  return f;
}

test('bot post: queued in the outbox, at most 4 a day per bot, at most 8 lines, --thread only on a bot post', () => {
  for (let i = 1; i <= 4; i++) {
    const r = bl(['bot', 'post', `Milestone ${i} reached: see http://localhost:8791/projects/MC-GROWTH`], { BL_BOT: 'growth' });
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /queued/);
  }
  const over = bl(['bot', 'post', 'one more'], { BL_BOT: 'growth' });
  assert.notEqual(over.status, 0); assert.match(over.stderr, /already posted 4 time\(s\) in the last 24 hours \(bot_posts_per_day = 4\)/);
  const long = bl(['bot', 'post', Array.from({ length: 9 }, (_, i) => `line ${i}`).join('\n')], { BL_BOT: 'cos' });
  assert.notEqual(long.status, 0); assert.match(long.stderr, /keep it short/);
  const th = bl(['bot', 'post', 'x', '--thread', '123.456'], { BL_BOT: 'cos' });
  assert.notEqual(th.status, 0); assert.match(th.stderr, /not the thread of a bot post/);
  const noBot = bl(['bot', 'post', 'who am I']);   // outside a bot session, and no name argument is taken
  assert.notEqual(noBot.status, 0); assert.match(noBot.stderr, /which bot/);
  // the limit is a setting
  execFileSync(BL, ['config', 'global', 'bot_posts_per_day', '5'], { env: process.env });
  assert.equal(bl(['bot', 'post', 'a fifth, allowed now'], { BL_BOT: 'growth' }).status, 0);
  execFileSync(BL, ['config', 'global', 'bot_posts_per_day', '4'], { env: process.env });
  const pending = JSON.parse(execFileSync(BL, ['bot', 'outbox', '--pending', '--json'], { env: process.env, encoding: 'utf8' }));
  assert.equal(pending.length, 5); assert.equal(pending[0].label, 'Growth head');
});

let postTs = null;
test('the check sends queued posts as "*Growth head:* …" and records each ts on its row', async () => {
  wo.saveSettings({ enabled: true, channel: 'work-orders', users: ME, teamsChannel: 'C0CPWE5J197' });
  const slack = fakeSlack();
  const r = await tc.teamsTick(wo.loadSettings(), slack, { ...fakeBots().deps });
  assert.equal(r.posts, 5);
  assert.equal(slack.posts[0].text, '*Growth head:* Milestone 1 reached: see <http://localhost:8791/projects/MC-GROWTH|MC-GROWTH>');
  assert.equal(slack.posts[0].thread, undefined);
  const rows = JSON.parse(execFileSync(BL, ['bot', 'outbox', 'growth', '--json'], { env: process.env, encoding: 'utf8' }));
  assert.ok(rows.every(x => x.ts && x.channel === 'CTEAMS'));
  postTs = rows.find(x => x.text.startsWith('Milestone 1')).ts;
  assert.equal(postTs, slack.posts[0].ts);
  assert.equal(JSON.parse(execFileSync(BL, ['bot', 'outbox', '--pending', '--json'], { env: process.env, encoding: 'utf8' })).length, 0);
  // a post in its own thread is allowed now that the root is a bot post, and goes into that thread
  assert.equal(bl(['bot', 'post', 'Update: half done', '--thread', postTs], { BL_BOT: 'cos' }).status, 0);
  await tc.teamsTick(wo.loadSettings(), slack, { ...fakeBots().deps });
  assert.deepEqual(slack.posts.at(-1).thread, postTs); assert.equal(slack.posts.at(-1).text, '*Chief of Staff:* Update: half done');
  // escaped: a post can't ping the channel
  assert.equal(tc.formatPost({ label: 'Ops head', text: 'hey <!channel> & co' }), '*Ops head:* hey &lt;!channel&gt; &amp; co');
  // ticket keys go out as links to chito, shorthand spelled out; a key of no known project (UTF-8) stays text
  assert.equal(bl(['bot', 'post', 'Need MC-GROWTH-52/-27 in UTF-8', '--thread', postTs], { BL_BOT: 'cos' }).status, 0);
  await tc.teamsTick(wo.loadSettings(), slack, { ...fakeBots().deps });
  assert.equal(slack.posts.at(-1).text, '*Chief of Staff:* Need <http://localhost:8791/projects/MC-GROWTH/MC-GROWTH-52|MC-GROWTH-52>, '
    + '<http://localhost:8791/projects/MC-GROWTH/MC-GROWTH-27|MC-GROWTH-27> in UTF-8');
});

test('a reply in a post\'s thread goes to that bot with the post quoted; its answer comes back in the thread', async () => {
  const slack = fakeSlack(), f = fakeBots();
  const deps = f.deps;
  // a fresh state on a channel with one bot post, through the real outbox
  fs.rmSync(process.env.CHITO_TC_STATE, { force: true });
  execFileSync(BL, ['config', 'global', 'bot_posts_per_day', '10'], { env: process.env });
  assert.equal(bl(['bot', 'post', 'Decision needed: launch on Tuesday or Thursday?'], { BL_BOT: 'growth' }).status, 0);
  const S = wo.loadSettings();
  await tc.teamsTick(S, slack, deps);
  const root = slack.posts[0].ts;
  slack.reply(root, 'USTRANGER', 'not from the owner: ignored');
  const r1 = slack.reply(root, ME, 'Thursday, after the newsletter');
  let r = await tc.teamsTick(S, slack, deps);
  assert.equal(r.followups, 1); assert.equal(f.asks.length, 1);
  assert.equal(f.asks[0].name, 'growth'); assert.equal(f.asks[0].from, `channel:slack:${root}`); assert.equal(f.asks[0].thread, null);
  assert.match(f.asks[0].text, /^A reply in Slack \(#mapcouch-teams\) to your post:\n> Decision needed: launch on Tuesday or Thursday\?\n\nThursday, after the newsletter$/);
  assert.ok(slack.reactions.includes(`+eyes@${r1}`));
  assert.equal(r.waiting, 1);
  // the answer
  f.answers[100] = 'Got it: Thursday. Filed MC-GROWTH-7.';
  r = await tc.teamsTick(S, slack, deps);
  assert.equal(r.answers, 1);
  assert.deepEqual(slack.posts.at(-1).thread, root); assert.equal(slack.posts.at(-1).text, '*growth:*\nGot it: Thursday. Filed MC-GROWTH-7.');
  assert.ok(slack.reactions.includes(`+white_check_mark@${r1}`));
  // nothing new: no second ask, no repost
  const n = slack.posts.length;
  await tc.teamsTick(S, slack, deps);
  assert.equal(f.asks.length, 1); assert.equal(slack.posts.length, n);
  // a second reply continues the same inbox thread, unquoted
  slack.reply(root, ME, 'and email the list too');
  await tc.teamsTick(S, slack, deps);
  assert.equal(f.asks.length, 2); assert.equal(f.asks[1].name, 'growth'); assert.equal(f.asks[1].thread, 100); assert.equal(f.asks[1].text, 'and email the list too');
  // another prefix switches bots, with a word in the thread
  slack.reply(root, ME, 'cos: does this clash with anything?');
  await tc.teamsTick(S, slack, deps);
  assert.equal(f.asks[2].name, 'cos'); assert.equal(f.asks[2].thread, null);
  assert.match(slack.posts.at(-1).text, /^\*Asked \*cos\* \(Chief of Staff\)\*/);
});

test('top level: "to growth: …" goes to growth, no prefix goes to the CoS, others are ignored', async () => {
  const slack = fakeSlack(), f = fakeBots();
  const S = wo.loadSettings();
  await tc.teamsTick(S, slack, f.deps);   // (channel already known: the cursor is from the last test's state)
  const a = slack.say(ME, 'To Growth: how are sign-ups this week?');
  const b = slack.say(ME, 'what should we focus on?');
  slack.say('USTRANGER', 'growth: hi');
  const r = await tc.teamsTick(S, slack, f.deps);
  assert.equal(r.orders, 2);
  assert.deepEqual(f.asks.map(x => [x.name, x.text, x.from]), [['growth', 'how are sign-ups this week?', `channel:slack:${a}`], ['cos', 'what should we focus on?', `channel:slack:${b}`]]);
  assert.ok(slack.posts.some(p => p.thread === a && /^\*Asked \*growth\* \(head of GROWTH\)\*/.test(p.text)));
  // a reply there keeps talking to growth
  slack.reply(a, ME, 'and last week?');
  await tc.teamsTick(S, slack, f.deps);
  assert.deepEqual([f.asks[2].name, f.asks[2].thread], ['growth', f.asks[0].id]);
});

test('the work-orders check runs the teams channel too, and a flush sends a queued post right away', async () => {
  const slack = fakeSlack(), f = fakeBots();
  const r = await wo.runNow({ slack, triage: async () => ({ tickets: [], notes: [], links: [], summary: '' }), states: async () => ({}), ...f.deps, teams: f.deps });
  assert.equal(r.ok, true);
  assert.equal(bl(['bot', 'post', 'Weekly summary: 3 shipped, 1 stuck'], { BL_BOT: 'growth' }).status, 0);
  const out = await wo.flushTeamsPosts({ slack, teams: f.deps });
  assert.deepEqual(out, { posted: 1 });
  assert.equal(slack.posts.at(-1).text, '*Growth head:* Weekly summary: 3 shipped, 1 stuck');
  // off without a teams channel
  wo.saveSettings({ teamsChannel: '' });
  assert.equal(await wo.teamsCheck({ slack }), null);
  assert.throws(() => wo.saveSettings({ teamsChannel: 'Bad Name!' }), /teams channel/);
});

test('a failed record is retried without posting twice; a failing send stays queued, then is marked failed', async () => {
  wo.saveSettings({ teamsChannel: 'C0CPWE5J197' });
  const slack = fakeSlack(), f = fakeBots();
  assert.equal(bl(['bot', 'post', 'Brief: all green'], { BL_BOT: 'cos' }).status, 0);
  let fail = true;
  const real = { outbox: async () => JSON.parse(execFileSync(BL, ['bot', 'outbox', '--pending', '--json'], { env: process.env, encoding: 'utf8' })) };
  const flaky = { ...f.deps, ...real, recordPost: async (id, x) => { if (fail) throw new Error('database is locked'); execFileSync(BL, ['bot', 'outbox', String(id), '--ts', x.ts, '--channel', x.channel], { env: process.env }); } };
  assert.deepEqual(await tc.flushPosts(wo.loadSettings(), slack, flaky), { posted: 1 });
  fail = false;
  assert.deepEqual(await tc.flushPosts(wo.loadSettings(), slack, flaky), { posted: 0 });   // recorded now, not reposted
  assert.equal(slack.posts.filter(p => p.text === '*Chief of Staff:* Brief: all green').length, 1);
  assert.equal((await real.outbox()).length, 0);
  // Slack rate-limits a send: queued for two more checks, then failed with the reason (and no longer counted)
  assert.equal(bl(['bot', 'post', 'Brief: one more'], { BL_BOT: 'cos' }).status, 0);
  const down = { ...slack, post: async () => { throw new Error('slack chat.postMessage: ratelimited'); } };
  for (let i = 0; i < 2; i++) { await tc.flushPosts(wo.loadSettings(), down, { ...f.deps, ...real, recordPost: DEFAULT_RECORD }); assert.equal((await real.outbox()).length, 1); }
  await tc.flushPosts(wo.loadSettings(), down, { ...f.deps, ...real, recordPost: DEFAULT_RECORD });
  assert.equal((await real.outbox()).length, 0);
  const row = JSON.parse(execFileSync(BL, ['bot', 'outbox', 'cos', '--json'], { env: process.env, encoding: 'utf8' }))[0];
  assert.match(row.error, /ratelimited/); assert.equal(row.ts, null);
});
const DEFAULT_RECORD = async (id, { ts, channel, error }) => execFileSync(BL, ['bot', 'outbox', String(id), ...(ts ? ['--ts', ts, '--channel', channel] : ['--error', error])], { env: process.env });

test('bot post --to CHANNEL goes to that channel, longer allowed, no thread followed; --to with --thread is refused', async () => {
  execFileSync(BL, ['config', 'global', 'bot_posts_per_day', '20'], { env: process.env });
  const long = Array.from({ length: 15 }, (_, i) => `line ${i}`).join('\n');
  const r = bl(['bot', 'post', long, '--to', '#mapcouch-growth'], { BL_BOT: 'cos' });
  assert.equal(r.status, 0, r.stderr);
  const both = bl(['bot', 'post', 'x', '--to', 'mapcouch-growth', '--thread', postTs], { BL_BOT: 'cos' });
  assert.notEqual(both.status, 0); assert.match(both.stderr, /--to and --thread/);
  const slack = fakeSlack(); const chans = [];
  slack.resolve = async n => (n === 'mapcouch-growth' ? 'CGROWTH' : 'CTEAMS');
  const post = slack.post; slack.post = async (c, th, t) => { chans.push(c); return post(c, th, t); };
  await tc.teamsTick(wo.loadSettings(), slack, { ...fakeBots().deps });
  assert.deepEqual(chans, ['CGROWTH']);
  const row = JSON.parse(execFileSync(BL, ['bot', 'outbox', 'cos', '--json'], { env: process.env, encoding: 'utf8' }))[0];
  assert.equal(row.target, 'mapcouch-growth'); assert.equal(row.channel, 'CGROWTH');
  assert.equal(tc.loadTeamsState().threads[row.ts], undefined, 'not followed: replies come back from the teams channel only');
  execFileSync(BL, ['config', 'global', 'bot_posts_per_day', '4'], { env: process.env });
});

test('a --to post is not a thread root for the teams channel; a failed channel lookup is retried', async () => {
  const row = JSON.parse(execFileSync(BL, ['bot', 'outbox', 'cos', '--json'], { env: process.env, encoding: 'utf8' })).find(r => r.target);
  const th = bl(['bot', 'post', 'reply', '--thread', row.ts], { BL_BOT: 'cos' });
  assert.notEqual(th.status, 0); assert.match(th.stderr, /not the thread of a bot post/);
  execFileSync(BL, ['config', 'global', 'bot_posts_per_day', '20'], { env: process.env });
  assert.equal(bl(['bot', 'post', 'again', '--to', 'mapcouch-growth'], { BL_BOT: 'cos' }).status, 0);
  const slack = fakeSlack(); let fail = true;
  slack.resolve = async n => { if (fail) throw new Error('ratelimited'); return n === 'mapcouch-growth' ? 'CGROWTH' : 'CTEAMS'; };
  await tc.teamsTick(wo.loadSettings(), slack, { ...fakeBots().deps });
  assert.equal(JSON.parse(execFileSync(BL, ['bot', 'outbox', '--pending', '--json'], { env: process.env, encoding: 'utf8' })).length, 1, 'still queued');
  fail = false;
  await tc.teamsTick(wo.loadSettings(), slack, { ...fakeBots().deps });
  assert.equal(JSON.parse(execFileSync(BL, ['bot', 'outbox', '--pending', '--json'], { env: process.env, encoding: 'utf8' })).length, 0, 'sent on retry');
  execFileSync(BL, ['config', 'global', 'bot_posts_per_day', '4'], { env: process.env });
});
