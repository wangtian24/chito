// Slack work orders: posts become triaged orders, thread replies are follow-ups, only the moves that matter are
// reported, ?commands answer directly, ?ask relays to a session and back.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-wo-'));
process.env.CHITO_WO_SETTINGS = path.join(dir, 'settings.json');
process.env.CHITO_WO_STATE = path.join(dir, 'state.json');
process.env.CHITO_WO_FILES = path.join(dir, 'files');
process.env.CHITO_BL = path.join(dir, 'no-bl');   // never the real backlog: no bots, so nothing routes to one
const wo = await import('../lib/work-orders.js');
const { runCommand, isCommand } = await import('../lib/work-orders-commands.js');

const ME = 'U111AAAA';
function fakeSlack() {
  const s = {
    top: [], threads: {}, posts: [], reactions: [],
    me: async () => 'UBOT',
    resolve: async () => 'C1',
    history: async (_c, oldest) => s.top.filter(m => Number(m.ts) > Number(oldest)).reverse(),
    replies: async (_c, ts) => [s.top.find(m => m.ts === ts), ...(s.threads[ts] || [])],
    post: async (_c, thread, text, broadcast) => { s.posts.push({ thread, text, broadcast: !!broadcast }); return String(Date.now()); },
    react: async (_c, ts, name) => { s.reactions.push(`+${name}@${ts}`); },
    unreact: async (_c, ts, name) => { s.reactions.push(`-${name}@${ts}`); },
  };
  return s;
}
const later = n => (Number(wo.loadState().cursor || Date.now() / 1000) + n).toFixed(6);

test('settings are checked, and turning on needs an allowed user', () => {
  assert.throws(() => wo.saveSettings({ everyMin: 7 }), /every/);
  assert.throws(() => wo.saveSettings({ channel: 'Bad Name!' }), /channel/);
  assert.throws(() => wo.saveSettings({ enabled: true, channel: 'work-orders' }), /Only from/);
  const s = wo.saveSettings({ enabled: true, channel: '#work-orders', everyMin: 10, project: 'mc-general', users: `${ME}, junk` });
  assert.equal(s.channel, 'work-orders'); assert.equal(s.project, 'MC-GENERAL'); assert.equal(s.users, ME); assert.ok(s.resetAt);
});

test('a full order: triage, reply, follow-up, and only the moves that matter', async () => {
  const slack = fakeSlack();
  let ticket = { state: 'todo', title: 'Fix the legend', project: 'MC-GENERAL' };
  const triaged = [];
  const deps = {
    slack,
    states: async keys => Object.fromEntries(keys.filter(k => k === 'MC-GENERAL-9').map(k => [k, ticket])),
    triage: async a => { triaged.push(a); return a.thread
      ? { tickets: [{ key: 'MC-GENERAL-9', action: 'commented' }], notes: [], links: [], summary: 'Added the detail.' }
      : { tickets: [{ key: 'MC-GENERAL-9', title: 'Fix the legend' }, { key: 'MC-GENERAL-404', title: 'invented' }], notes: [{ title: 'Legends matter', kind: 'note' }], links: [], summary: 'Filed it.' }; },
  };
  // Messages from before it was turned on are history, not orders.
  slack.top.push({ ts: '1000.000001', user: ME, text: 'old' });
  assert.equal((await wo.tick(deps)).orders, 0);

  const ts = later(5);
  slack.top.push({ ts, user: ME, text: 'fix the legend' },
    { ts: later(6), user: 'UOTHER99', text: 'not allowed' },
    { ts: later(7), bot_id: 'B1', user: 'UBOT', text: 'a bot' });
  let r = await wo.tick(deps);
  assert.equal(r.orders, 1);
  assert.deepEqual(slack.reactions, [`+eyes@${ts}`, `-eyes@${ts}`, `+white_check_mark@${ts}`]);
  assert.equal(slack.posts.length, 1);
  const p0 = slack.posts[0];
  assert.equal(p0.thread, ts);
  assert.match(p0.text, /^\*Filed 1 ticket and 1 note\*/);   // the invented key is dropped
  assert.match(p0.text, /<http:\/\/localhost:8791\/projects\/MC-GENERAL\/MC-GENERAL-9\|MC-GENERAL-9>  Fix the legend  _queued_/);
  assert.doesNotMatch(p0.text, /404/);
  assert.deepEqual(wo.loadState().orders[ts].tickets, ['MC-GENERAL-9']);

  // A reply in the thread is a follow-up with the thread as context.
  slack.threads[ts] = [{ ts: later(10), user: ME, text: 'also the scale bar', thread_ts: ts }];
  r = await wo.tick(deps);
  assert.equal(r.followups, 1); assert.equal(r.updates, 0);
  assert.match(triaged[1].thread, /fix the legend/);
  assert.deepEqual(triaged[1].tickets, ['MC-GENERAL-9']);

  // Started and PR-open are not worth a message; done is, as "All done" sent to the channel, with the PR linked.
  ticket = { ...ticket, state: 'in_progress' };
  assert.equal((await wo.tick(deps)).updates, 0);
  ticket = { ...ticket, state: 'staged' };
  assert.equal((await wo.tick(deps)).updates, 0);
  assert.equal(slack.posts.length, 2);
  ticket = { ...ticket, state: 'done', result: 'merged https://github.com/o/r/pull/12' };
  r = await wo.tick(deps);
  assert.equal(r.updates, 1);
  const last = slack.posts.at(-1);
  assert.match(last.text, /^\*All done\*/); assert.match(last.text, /<https:\/\/github\.com\/o\/r\/pull\/12\|PR #12>/); assert.equal(last.broadcast, false);
  assert.equal((await wo.tick(deps)).updates, 0);
});

test('a failed triage queues the order and says so once; a failed reply does not', async () => {
  const slack = fakeSlack();
  const ts = later(100);
  slack.top.push({ ts, user: ME, text: 'do a thing' });
  await wo.tick({ slack, states: async () => ({}), triage: async () => { throw new Error('claude is down'); } });
  assert.ok(slack.reactions.includes(`+hourglass_flowing_sand@${ts}`));
  assert.match(slack.posts[0].text, /Queued.*claude is down/);
  assert.equal(wo.loadState().orders[ts].queue.length, 1);
  // Clear it out so later tests start with an empty queue.
  const st = wo.loadState(); st.orders[ts].queue = []; fs.writeFileSync(process.env.CHITO_WO_STATE, JSON.stringify(st));

  const s2 = fakeSlack(); s2.post = async () => { throw new Error('ratelimited'); };
  const ts2 = later(200);
  s2.top.push({ ts: ts2, user: ME, text: 'another' });
  await wo.tick({ slack: s2, states: async k => Object.fromEntries(k.map(x => [x, { state: 'todo', project: 'P' }])), triage: async () => ({ tickets: [{ key: 'P-1' }], notes: [], links: [], summary: '' }) });
  const o = wo.loadState().orders[ts2];
  assert.equal(o.error, null); assert.deepEqual(o.tickets, ['P-1']);
});

test('a triage that fails after filing reports what it filed, not "Couldn\'t file this"', async () => {
  const slack = fakeSlack();
  const ts = later(150);
  slack.top.push({ ts, user: ME, text: 'deploy notes: list every PR' });
  let agent = null, asked = null;
  await wo.tick({ slack, states: async k => Object.fromEntries(k.map(x => [x, { state: 'todo', project: 'MC-OPS', title: 'Deploy notes' }])),
    triage: async a => { agent = a.agent; throw new Error('claude exited with code 1'); },
    filed: async a => { asked = a; return [{ key: 'MC-OPS-281', action: 'created' }]; } });
  assert.equal(agent, `chito-work-orders:${ts}`); assert.equal(asked, agent);
  const text = slack.posts.map(p => p.text).join('\n');
  assert.doesNotMatch(text, /Couldn't file/);
  assert.match(text, /Filed 1 ticket/); assert.match(text, /MC-OPS-281/); assert.match(text, /exited with code 1/);
  assert.ok(slack.reactions.includes(`+white_check_mark@${ts}`));
  assert.deepEqual(wo.loadState().orders[ts].tickets, ['MC-OPS-281']);
  assert.equal(wo.loadState().orders[ts].error, null);

  // The backlog can't be read either: not "Couldn't file this" (a retry could file twice), but "not sure".
  const s2 = fakeSlack(), ts2 = later(160);
  s2.top.push({ ts: ts2, user: ME, text: 'another order' });
  let tries = 0;
  await wo.tick({ slack: s2, states: async () => ({}), triage: async () => { throw new Error('claude timed out after 15 min'); }, filed: async () => { tries++; throw new Error('bl timed out'); } });
  assert.equal(tries, 2);
  assert.match(s2.posts[0].text, /^\*Not sure this was filed\.\* claude timed out after 15 min \(and the backlog could not be checked.*bl timed out/);
});

test('run errors: the real cause, never the stdin warning; stdin is closed so the warning never happens', async () => {
  const warn = 'Warning: no stdin data received in 3s, proceeding without it. If piping from a slow command, redirect stdin explicitly: < /dev/null to skip, or wait longer.\n';
  assert.equal(wo.runError({ code: 1 }, warn, { cmd: 'claude', timeout: 900000 }), 'claude exited with code 1');
  assert.equal(wo.runError({ killed: true, signal: 'SIGTERM' }, warn, { cmd: 'claude', timeout: 900000 }), 'claude timed out after 15 min');
  assert.equal(wo.runError({ code: 2 }, warn + 'Error: rate limited\n', { cmd: 'claude', timeout: 60000 }), 'claude exited with code 2: Error: rate limited');
  assert.equal(wo.runError({ code: 1 }, 'bl: no such ticket X-1\n', { cmd: 'bl', timeout: 30000 }), 'bl exited with code 1: no such ticket X-1');
  // claude --output-format json puts a usage limit on stdout, not stderr (CHITO-31): it must reach the message.
  const limit = JSON.stringify({ type: 'result', is_error: true, result: "You've hit your 5-hour limit · resets 4:50am (America/Los_Angeles)" });
  const m = wo.runError({ code: 1 }, warn, { cmd: 'claude', timeout: 900000, stdout: limit });
  assert.equal(m, "claude exited with code 1: You've hit your 5-hour limit · resets 4:50am (America/Los_Angeles)"); assert.ok(wo.QUOTA_RE.test(m));
  // A child that waits for stdin like `claude -p` does: with nothing to send it sees EOF at once.
  const script = "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{console.log('eof:'+d);process.exit(0)});setTimeout(()=>{console.error('Warning: no stdin data received in 3s');process.exit(3)},3000)";
  const t0 = Date.now();
  assert.equal((await wo.runForTest(process.execPath, ['-e', script])).trim(), 'eof:');
  assert.ok(Date.now() - t0 < 2500);
  assert.equal((await wo.runForTest(process.execPath, ['-e', script], { input: 'hi' })).trim(), 'eof:hi');
  await assert.rejects(wo.runForTest(process.execPath, ['-e', "console.error('Warning: no stdin data received in 3s');console.error('boom');process.exit(4)"]), /node exited with code 4: boom$/);
  const trace = 'Error: config is broken\n' + Array.from({ length: 10 }, (_, i) => `    at f${i} (x.js:${i})`).join('\n');
  assert.match(wo.runError({ code: 1 }, trace, { cmd: 'claude', timeout: 60000 }), /^claude exited with code 1: Error: config is broken\n…\n    at f4/);
});

test('filedBy: tickets one triage run touched, from the backlog events under its actor', async () => {
  const A = 'chito-work-orders:1.2';
  const log = async () => [
    { actor: A, ticket: 'P-1', kind: 'created', body: 'x' }, { actor: A, ticket: 'P-1', kind: 'comment', body: 'y' },
    { actor: 'chito-work-orders:9.9', ticket: 'P-2', kind: 'created' }, { actor: 'daemon:1', ticket: 'P-1', kind: 'claim' },
    { actor: A, ticket: 'P-3', kind: 'comment' }, { actor: A, ticket: 'P-4', kind: 'comment' }, { actor: A, ticket: 'P-4', kind: 'state', body: 'todo → canceled' },
    { actor: A, ticket: 'P-5', kind: 'state', body: 'failed → todo' }, { actor: A, ticket: 'P-6', kind: 'go', body: 'go: runs even while the project is paused' },
  ];
  assert.deepEqual(await wo.filedBy(A, { log }), [{ key: 'P-1', action: 'created' }, { key: 'P-3', action: 'commented' }, { key: 'P-4', action: 'canceled' },
    { key: 'P-5', action: 'reopened' }, { key: 'P-6', action: 'started' }]);
});

test('an order interrupted mid-triage is not triaged again', async () => {
  const st = JSON.parse(fs.readFileSync(process.env.CHITO_WO_STATE, 'utf8'));
  const ts = Object.keys(st.orders)[0];
  st.orders[ts].pending = true; fs.writeFileSync(process.env.CHITO_WO_STATE, JSON.stringify(st));
  const slack = fakeSlack(); let called = 0;
  await wo.tick({ slack, states: async () => ({}), triage: async () => { called++; return { tickets: [], notes: [], links: [], summary: '' }; } });
  assert.equal(called, 0);
  assert.match(slack.posts[0].text, /Interrupted/);
  assert.equal(wo.loadState().orders[ts].pending, false);
});

test('?commands answer in thread without triage; ?ask relays and brings the answer back', async () => {
  const slack = fakeSlack(); let triaged = 0, sent = null;
  const sid = '142fd036-ba8c-4e5b-82ab-5285f04a1769';
  const deps = {
    slack, states: async () => ({}), triage: async () => { triaged++; },
    sessions: () => [{ id: sid, title: 'Work orders setup', project: 'docs' }],
    ask: async (id, text) => { sent = { id, text }; return 77; },
    answers: async () => (sent ? [{ dir: 'out', reply_to: 77, body: 'All good <here>' }] : []),
    commands: { bl: async () => ({ daemon: { alive: true, in_flight: 3, runs_today: 9 }, projects: [] }) },
  };
  const a = later(300), b = later(301);
  slack.top.push({ ts: a, user: ME, text: '?status' }, { ts: b, user: ME, text: '?ask 142fd036 how is it going?' });
  const r = await wo.tick(deps);
  assert.equal(triaged, 0); assert.equal(r.commands, 2);
  assert.match(slack.posts[0].text, /^\*Status\*  daemon running/); assert.match(slack.posts[0].text, /```/);
  assert.equal(slack.posts[0].thread, a);
  assert.equal(sent.id, sid); assert.match(sent.text, /how is it going\?/);
  assert.match(slack.posts[1].text, /Sent to <http:\/\/localhost:8791\/s\/142fd036/);
  // The answer was already there, so it came back in the same pass.
  assert.match(slack.posts[2].text, /Work orders setup\> replied\*\nAll good &lt;here&gt;/);
  assert.equal(r.answers, 1); assert.equal(wo.loadState().asks.length, 0);
});

test('a screenshot on an order is downloaded, given to the triage by path, and noted in the reply', async () => {
  const slack = fakeSlack(), got = [];
  slack.download = async (f, d) => { got.push({ f, d }); if (f.id === 'FBAD') throw new Error('download 403'); const p = path.join(d, `${f.id}-${f.name}`); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(p, 'png'); return p; };
  let args = null;
  const ts = later(400);
  // An image with no text at all is still an order.
  slack.top.push({ ts, user: ME, text: '', files: [
    { id: 'F1', name: 'shot.png', mimetype: 'image/png', mode: 'hosted', url_private_download: 'https://files.slack.com/x' },
    { id: 'FBAD', name: 'log.txt', mimetype: 'text/plain', mode: 'hosted', url_private_download: 'https://files.slack.com/y' },
    { id: 'F3', name: 'gone.png', mode: 'tombstone' }] });
  const r = await wo.tick({ slack, states: async k => Object.fromEntries(k.map(x => [x, { state: 'todo', project: 'P' }])),
    triage: async a => { args = a; return { tickets: [{ key: 'P-2', title: 'Crash' }], notes: [], links: [], summary: 'Filed.' }; } });
  assert.equal(r.orders, 1);
  assert.equal(got.length, 2); assert.equal(got[0].d, path.join(dir, 'files', ts));
  assert.equal(args.files[0].path, path.join(dir, 'files', ts, 'F1-shot.png'));
  assert.match(args.files[1].error, /403/); assert.match(args.files[2].error, /deleted/);
  const prompt = wo.triagePrompt(args);
  assert.match(prompt, new RegExp(`- ${args.files[0].path.replace(/[.\\]/g, '\\$&')}  \\(shot\\.png, image/png\\)`));
  assert.match(prompt, /Read every attached image/); assert.match(prompt, /Attachments:/); assert.match(prompt, /only attachments/);
  assert.match(slack.posts.at(-1).text, /_Read shot\.png; Couldn't fetch log\.txt: download 403; Couldn't fetch gone\.png: deleted\._/);
  assert.deepEqual(wo.loadState().orders[ts].files, [args.files[0].path]);
});

test('slack download: bot token on the private url, saved under a safe name; a sign-in page is an error', async () => {
  const real = globalThis.fetch, calls = [];
  const d = path.join(dir, 'dl');
  try {
    globalThis.fetch = async (url, o) => { calls.push({ url, auth: o.headers.authorization });
      return url.endsWith('login') ? new Response('<html>sign in</html>', { headers: { 'content-type': 'text/html' } })
        : new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } }); };
    const c = wo.slackClient('xoxb-T');
    const p = await c.download({ id: 'F9', name: '../Screen Shot 1.png', mimetype: 'image/png', url_private_download: 'https://files.slack.com/F9' }, d);
    assert.equal(p, path.join(d, 'F9-Screen_Shot_1.png'));
    assert.deepEqual([...fs.readFileSync(p)], [137, 80, 78, 71]);
    assert.deepEqual(calls[0], { url: 'https://files.slack.com/F9', auth: 'Bearer xoxb-T' });
    await assert.rejects(c.download({ id: 'F8', name: 'a.png', mimetype: 'image/png', url_private: 'https://slack.com/login' }, d), /files:read/);
    await assert.rejects(c.download({ id: 'F7', name: 'big.png', size: 30e6, url_private: 'https://x' }, d), /too big/);
  } finally { globalThis.fetch = real; }
});

test('command parsing and errors', async () => {
  assert.ok(isCommand('?status')); assert.ok(!isCommand('what? no')); assert.ok(!isCommand('? '));
  const show = { key: 'MC-GENERAL-9', project: 'MC-GENERAL', title: 'T', state: 'failed', priority: 2, result: 'see https://github.com/o/r/pull/5', blockers: [] };
  const txt = await runCommand('?MC-GENERAL-9', { bl: async () => show });
  assert.match(txt, /\*<http:\/\/localhost:8791\/projects\/MC-GENERAL\/MC-GENERAL-9\|MC-GENERAL-9>\*  T/);
  assert.match(txt, /_failed_ · priority 2 · <https:\/\/github\.com\/o\/r\/pull\/5\|PR #5>/);
  await assert.rejects(runCommand('?cancel', {}), /needs a ticket key/);
  await assert.rejects(runCommand('?ask zzz hi', { sessions: () => [] }), /needs a session id/);
  assert.match(await runCommand('?nope', {}), /don't know/);
  assert.match(await runCommand('?help', { channel: 'wo' }), /Quick commands/);
});

test('warm checks: 1 minute after activity, doubling back to the interval', () => {
  const s = { warm: true, everyMin: 10 };
  assert.equal(wo.nextGap(10, { orders: 1 }, s), 1);
  assert.equal(wo.nextGap(1, {}, s), 2);
  assert.equal(wo.nextGap(8, {}, s), 10);
  assert.equal(wo.nextGap(8, { waiting: 1 }, s), 2);
  assert.equal(wo.nextGap(1, { orders: 1 }, { warm: false, everyMin: 10 }), 10);
});

test('triage output: the last json block of the result', () => {
  const out = JSON.stringify({ result: 'did it\n```json\n{"tickets":[{"key":"A-1","title":"t"}],"notes":[],"summary":"s"}\n```' });
  assert.deepEqual(wo.parseTriage(out), { tickets: [{ key: 'A-1', title: 't' }], notes: [], links: [], summary: 's' });
  assert.throws(() => wo.parseTriage(JSON.stringify({ result: 'no block' })), /no json/);
  assert.throws(() => wo.parseTriage(JSON.stringify({ is_error: true, result: 'quota' })), /quota/);
});

test('formatUpdates: a finished ticket says what it came to, from its tldr and result', async () => {
  const { formatUpdates, brief } = await import('../lib/work-orders-slack.js');
  const base = { key: 'P-1', project: 'P', title: 'Fix the legend', to: 'done' };
  // Without a result: just the ticket line.
  const bare = formatUpdates([base]);
  assert.match(bare, /^\*Update\*\n• <[^>]+\|P-1>  Fix the legend  _done_$/);
  // With a result only: it is the outcome, the PR url shortened.
  const r1 = formatUpdates([{ ...base, result: 'Merged https://github.com/o/r/pull/12 (squash abc). The legend now wraps <long> names.' }]);
  assert.match(r1, /\n>\*Outcome:\* Merged PR #12 \(squash abc\)\. The legend now wraps &lt;long&gt; names\.$/);
  // With a tldr too: outcome first, then the work.
  const r2 = formatUpdates([{ ...base, tldr: 'Nothing to do. Legends wrap now, live after the next deploy.', result: 'Merged https://github.com/o/r/pull/12. Changed legend.js.' }]);
  assert.match(r2, />\*Outcome:\* Nothing to do\. Legends wrap now, live after the next deploy\.\n>\*Work:\* Merged PR #12\. Changed legend\.js\.$/);
  assert.match(r2, /PR #12>/);   // the ticket line still links the PR
  // Long text is cut at a sentence, tldr bullets joined.
  assert.ok(brief('One. '.repeat(200)).length <= 300);
  assert.equal(brief('- a\n- b'), 'a · b');
  assert.equal(brief('Landed: PR #190 (https://github.com/o/r/pull/190), see https://github.com/o/r/pull/12/files.'), 'Landed: PR #190, see PR #12.');
  // Failed and canceled say why.
  assert.match(formatUpdates([{ ...base, to: 'failed', result: 'FAILED: tests red on main' }]), />\*Why:\* tests red on main$/);
  assert.match(formatUpdates([{ ...base, to: 'canceled', note: 'Moved to P-2.' }]), />\*Why:\* Moved to P-2\.$/);
  assert.match(formatUpdates([{ ...base, to: 'needs_you', tldr: 'Pick a colour.' }]), />\*For you:\* Pick a colour\.$/);
});

test('All done sums up every ticket of the order, not only the last one to move', async () => {
  const slack = fakeSlack();
  const tickets = { 'Q-1': { state: 'todo', title: 'First', project: 'Q' }, 'Q-2': { state: 'todo', title: 'Second', project: 'Q' } };
  const deps = { slack, states: async keys => Object.fromEntries(keys.filter(k => tickets[k]).map(k => [k, tickets[k]])),
    triage: async () => ({ tickets: [{ key: 'Q-1' }, { key: 'Q-2' }], notes: [], links: [], summary: '' }) };
  const ts = later(300);
  slack.top.push({ ts, user: ME, text: 'two things' });
  await wo.tick(deps);
  tickets['Q-1'] = { ...tickets['Q-1'], state: 'done', result: 'Merged https://github.com/o/r/pull/1.', tldr: 'First is live.' };
  await wo.tick(deps);
  const first = slack.posts.at(-1);
  assert.match(first.text, /^\*Update\*/); assert.match(first.text, /First is live\./); assert.equal(first.broadcast, false);
  tickets['Q-2'] = { ...tickets['Q-2'], state: 'canceled', note: 'Not needed after Q-1.' };
  await wo.tick(deps);
  const last = slack.posts.at(-1);
  assert.match(last.text, /^\*All done\* :tada:  _1 done, 1 canceled_/);
  assert.match(last.text, /Q-1>  First  _done_.*\n>\*Outcome:\* First is live\.\n>\*Work:\* Merged PR #1\./s);
  assert.match(last.text, /Q-2>  Second  _canceled_\n>\*Why:\* Not needed after Q-1\./);
  assert.equal(last.broadcast, false);
});

test('a vague new thread sees the recent orders and ties to the latest; a self-contained one files as before', async () => {
  const slack = fakeSlack();
  const tickets = { 'CHITO-18': { state: 'in_progress', title: 'Goal checker', project: 'CHITO' }, 'MC-GENERAL-50': { state: 'todo', title: 'Dark mode', project: 'MC-GENERAL' } };
  const triaged = [];
  const deps = {
    slack,
    states: async keys => Object.fromEntries(keys.filter(k => tickets[k]).map(k => [k, tickets[k]])),
    triage: async a => {
      triaged.push(a);
      if (/goal checker/.test(a.text)) return { tickets: [{ key: 'CHITO-18', title: 'Goal checker' }], notes: [], links: [], summary: 'Filed.' };
      if (/^Test this|^and the bots/.test(a.text)) return { tickets: [{ key: 'CHITO-18', action: 'commented' }], notes: [], links: [], follows: a.recent[0]?.ts ?? null, summary: 'Tied to the goal checker order; asked CHITO-18 to test on a small project first.' };
      return { tickets: [{ key: 'MC-GENERAL-50', title: 'Dark mode' }], notes: [], links: [], summary: 'Filed.' };
    },
  };
  const t1 = later(1000), t2 = later(1017);
  slack.top.push({ ts: t1, user: ME, text: 'For chito, add a simple per task goal checker' });
  await wo.tick(deps);
  slack.top.push({ ts: t2, user: ME, text: 'Test this on some project first.' });
  await wo.tick(deps);

  // The second triage got the first order, newest first, with its tickets' states and titles, and the prompt says so.
  const a = triaged.at(-1);
  assert.equal(a.recent[0].ts, t1);
  assert.deepEqual(a.recent[0].tickets, [{ key: 'CHITO-18', state: 'in_progress', title: 'Goal checker' }]);
  const prompt = wo.triagePrompt(a);
  assert.match(prompt, new RegExp(`order ${t1.replace('.', '\\.')} \\(0 min ago\\): "For chito, add a simple per task goal checker"`));
  assert.match(prompt, /CHITO-18 \[in_progress\] Goal checker/);
  assert.match(prompt, /most likely refers to the latest order/);
  assert.match(prompt, /"follows":null/);
  assert.doesNotMatch(wo.triagePrompt({ ...a, recent: [] }), /follows|big picture/);

  // The reply names the earlier order; the ticket stays reported in that order's thread only.
  const reply = slack.posts.at(-1);
  assert.equal(reply.thread, t2);
  assert.match(reply.text, /^\*Updated 1 ticket\*/);
  assert.match(reply.text, /follow-up of your earlier order “For chito, add a simple per task goal checker” \(CHITO-18\)/);
  assert.doesNotMatch(reply.text, /reply in this thread/);
  const st = wo.loadState();
  assert.equal(st.orders[t2].follows, t1);
  assert.deepEqual(st.orders[t2].tickets, []);

  // A reply in the tied thread is triaged with the earlier order's tickets.
  slack.threads[t2] = [{ ts: later(1018), user: ME, text: 'and the bots project too', thread_ts: t2 }];
  await wo.tick(deps);
  assert.deepEqual(triaged.at(-1).tickets, ['CHITO-18']);
  assert.match(slack.posts.at(-1).text, /follow-up of your earlier order/);
  assert.doesNotMatch(slack.posts.at(-1).text, /reply in this thread/);
  assert.deepEqual(wo.loadState().orders[t2].tickets, []);

  // A follow-up of the follow-up sees the first order's tickets and ties to the first order.
  const t2b = later(1019);
  slack.top.push({ ts: t2b, user: ME, text: 'Test this again later.' });
  await wo.tick(deps);
  assert.equal(triaged.at(-1).recent[0].ts, t2);
  assert.match(triaged.at(-1).recent[0].text, new RegExp(`a follow-up of order ${t1.replace('.', '\\.')}`));
  assert.deepEqual(triaged.at(-1).recent[0].tickets.map(t => t.key), ['CHITO-18']);
  assert.equal(wo.loadState().orders[t2b].follows, t1);
  assert.deepEqual(wo.loadState().orders[t2b].tickets, []);

  // CHITO-18 finishing is posted once, in the order that filed it.
  const before = slack.posts.length;
  tickets['CHITO-18'] = { ...tickets['CHITO-18'], state: 'done', result: 'merged' };
  await wo.tick(deps);
  assert.deepEqual(slack.posts.slice(before).map(p => p.thread), [t1]);

  // A self-contained order still files its own ticket.
  const t3 = later(1030);
  slack.top.push({ ts: t3, user: ME, text: 'Add a dark mode to mapcouch' });
  await wo.tick(deps);
  assert.equal(triaged.at(-1).recent[0].ts, t2b);
  assert.match(slack.posts.at(-1).text, /^\*Filed 1 ticket\*/);
  assert.doesNotMatch(slack.posts.at(-1).text, /earlier order/);
  assert.deepEqual(wo.loadState().orders[t3].tickets, ['MC-GENERAL-50']);
});

test('recentOrders: same person, before this one, within 48h, at most 5, newest first', () => {
  const o = (ts, user = ME) => ({ ts: String(ts), user });
  const all = [o(100), o(1000), o(2000, 'UOTHER99'), ...[3, 4, 5, 6, 7, 8].map(i => o(i * 1000)), o(9500)];
  const r = wo.recentOrders(all, { ts: '9000.000000', user: ME });
  assert.deepEqual(r.map(x => x.ts), ['8000', '7000', '6000', '5000', '4000']);
  assert.deepEqual(wo.recentOrders([o(1)], { ts: String(1 + 49 * 3600), user: ME }), []);
  assert.deepEqual(wo.parseTriage('```json\n{"tickets":[],"follows":"123.456"}\n```').follows, '123.456');
  assert.equal(wo.parseTriage('```json\n{"tickets":[],"follows":"nope"}\n```').follows, undefined);
});

test('tickets filed from an order get bl go, so a paused project does not hold them', async () => {
  const slack = fakeSlack();
  const went = [];
  const ts = later(40);
  slack.top.push({ ts, user: ME, text: 'add a random look mode' });
  await wo.tick({
    slack,
    states: async keys => Object.fromEntries(keys.filter(k => k !== 'MC-STYLE-404').map(k => [k, { state: 'todo', title: 't', project: 'MC-STYLE' }])),
    go: async keys => { went.push(...keys); },
    triage: async () => ({ tickets: [{ key: 'MC-STYLE-87' }, { key: 'MC-STYLE-86', action: 'commented' }, { key: 'MC-STYLE-404' }, { key: 'MC-STYLE-5', action: 'started' }, { key: 'MC-STYLE-6', action: 'updated' }], notes: [], links: [], summary: 'Filed.' }),
  });
  assert.deepEqual(went, ['MC-STYLE-87', 'MC-STYLE-5']);   // not commented/updated ones, not the unknown key
  assert.match(wo.triagePrompt({ text: 'x', thread: '', tickets: [], settings: {}, author: ME }), /bl go/);
});

// CHITO-36: an order about chito / the ticket system goes in the express lane (bl go --now) and the reply says so.
test('express orders: bl go --now and "Started now (express)"; ordinary orders say queued', async () => {
  for (const express of [true, false]) {
    const slack = fakeSlack();
    const calls = [];
    slack.top.push({ ts: later(express ? 41 : 42), user: ME, text: express ? 'chito: daemon should start my orders at once' : 'add a random look mode' });
    await wo.tick({
      slack,
      states: async keys => Object.fromEntries(keys.map(k => [k, { state: 'todo', title: 't', project: 'CHITO' }])),
      go: async (keys, opts) => { calls.push({ keys, now: !!opts?.now }); return keys.map(key => ({ key, express_ready: !!opts?.now })); },
      triage: async () => wo.parseTriage('```json\n' + JSON.stringify({ tickets: [{ key: 'CHITO-99', action: 'created' }], express, summary: 'Filed.' }) + '\n```'),
    });
    assert.deepEqual(calls, [{ keys: ['CHITO-99'], now: express }]);
    const reply = slack.posts.map(p => p.text).join('\n');
    if (express) { assert.match(reply, /Started now \(express\):\* CHITO-99/); assert.doesNotMatch(reply, /Queued/); }
    else { assert.match(reply, /Queued: CHITO-99 starts when a daemon slot is free/); assert.doesNotMatch(reply, /express/); }
  }
  // a blocked express ticket is not reported as started
  const slack = fakeSlack();
  slack.top.push({ ts: later(43), user: ME, text: 'chito: fix the board' });
  await wo.tick({
    slack,
    states: async keys => Object.fromEntries(keys.map(k => [k, { state: 'todo', title: 't', project: 'CHITO' }])),
    go: async keys => keys.map(key => ({ key, express_ready: key === 'CHITO-1' })),
    triage: async () => ({ tickets: [{ key: 'CHITO-1', action: 'created' }, { key: 'CHITO-2', action: 'created' }], notes: [], links: [], summary: 'Filed.', express: true }),
  });
  const reply = slack.posts.map(p => p.text).join('\n');
  assert.match(reply, /Started now \(express\):\* CHITO-1,/); assert.match(reply, /Queued: CHITO-2 starts/);
  assert.match(wo.triagePrompt({ text: 'x', thread: '', tickets: [], settings: {}, author: ME }), /"express"/);
  assert.equal(wo.parseTriage('```json\n{"tickets":[],"express":"yes"}\n```').express, undefined);
});

// CHITO-25: a deploy gets its own bold line with an emoji in the order's thread.
test('deploys: live posts 🚀 once, a failed deploy ⚠️ once, a rollback ↩️; the first pass only seeds', async () => {
  const now = (Date.now() / 1000 - 1).toFixed(6);   // an order from before this existed
  const st = { orders: { [now]: { ts: now, channel: 'C1', tickets: ['MC-A-1', 'MC-A-2', 'MC-A-3'], states: { 'MC-A-1': 'done', 'MC-A-2': 'done', 'MC-A-3': 'in_progress' } } } };
  const posts = [];
  const post = async (o, text) => { posts.push(text); };
  const states = async keys => Object.fromEntries(keys.map(k => [k, { title: `Title ${k}`, project: 'MC-A' }]));
  let L = { sha: 'aaaaaaa1111', tag: 'prod/2026-12-09.1', keys: new Set(['MC-A-1']), failed: null };
  const live = async () => L;
  const o = st.orders[now];

  // First pass ever: MC-A-1 is already live, so it is recorded without a post.
  assert.equal(await wo.deployPass(st, { post, states, live }), 0);
  assert.equal(posts.length, 0); assert.deepEqual(o.deploy, { 'MC-A-1': { live: 'prod/2026-12-09.1', sha: 'aaaaaaa1111' } });

  // A failed deploy that tried to ship MC-A-2: one ⚠️ line, not repeated.
  L = { ...L, failed: { id: '20261209T200011Z-chito', sha: 'bbbbbbb2222', keys: new Set(['MC-A-2', 'MC-A-3']) } };
  assert.equal(await wo.deployPass(st, { post, states, live }), 1);
  assert.match(posts[0], /^\*⚠️ Deploy failed\*  run 20261209T200011Z-chito on `bbbbbbb`\n• <[^|]+MC-A-2\|MC-A-2>  Title MC-A-2\n_Not live yet/);
  assert.doesNotMatch(posts[0], /MC-A-3/);   // not done yet
  assert.equal(await wo.deployPass(st, { post, states, live }), 0);

  // It goes live: 🚀 with the release, once.
  L = { sha: 'ccccccc3333', tag: 'prod/2026-12-09.2', keys: new Set(['MC-A-1', 'MC-A-2']), failed: null };
  assert.equal(await wo.deployPass(st, { post, states, live }), 1);
  assert.match(posts[1], /^\*🚀 Deployed to mapcouch\.com\*  <https:\/\/github\.com\/[\w/-]+\/releases\/tag\/prod\/2026-12-09\.2\|prod\/2026-12-09\.2> `ccccccc`\n• <[^|]+\|MC-A-2>  Title MC-A-2$/);
  assert.equal(await wo.deployPass(st, { post, states, live }), 0);

  // Rolled back past both: ↩️, and a redeploy posts 🚀 again.
  L = { sha: 'ddddddd4444', tag: 'prod/2026-12-08.9', keys: new Set(), failed: null };
  assert.equal(await wo.deployPass(st, { post, states, live }), 2);
  assert.match(posts[2], /^\*↩️ Rolled back\*  production is back on <[^>]+> `ddddddd`\n• .*MC-A-1.*\n• .*MC-A-2.*\n_No longer live/);
  L = { sha: 'eeeeeee5555', tag: null, keys: new Set(['MC-A-1', 'MC-A-2']), failed: null };
  assert.equal(await wo.deployPass(st, { post, states, live }), 2);
  assert.match(posts[3], /^\*🚀 Deployed to mapcouch\.com\*  `eeeeeee`\n/);

  // git couldn't tell what is live: no false rollback.
  assert.equal(await wo.deployPass(st, { post, states, live: async () => null }), 0);
  assert.equal(posts.length, 4);

  // A failed post is tried again on the next pass.
  L = { sha: 'fffffff', tag: 'prod/x', keys: new Set(), failed: null };
  assert.equal(await wo.deployPass(st, { post: async () => { throw new Error('ratelimited'); }, states, live }), 0);
  assert.equal(await wo.deployPass(st, { post, states, live }), 2);
});

test('deploys: a new order posts at once; a key out of the log window is no rollback; one broken thread blocks no other', async () => {
  const st = { deploySince: Date.now() - 60e3, orders: {} };
  const mk = (ts, key) => (st.orders[ts] = { ts, channel: 'C1', tickets: [key], states: { [key]: 'done' } });
  const a = mk((Date.now() / 1000 - 10).toFixed(6), 'MC-B-1'), b = mk((Date.now() / 1000 - 5).toFixed(6), 'MC-B-2');
  const posts = [];
  const post = async (o, text) => { if (o === a && !a.ok) throw new Error('not_in_channel'); posts.push([o.ts, text]); };
  const states = async keys => Object.fromEntries(keys.map(k => [k, { title: k, project: 'MC-B' }]));
  let L = { sha: 's1', tag: 'prod/1', keys: new Set(['MC-B-1', 'MC-B-2']), failed: null, contains: async () => true };
  assert.equal(await wo.deployPass(st, { post, states, live: async () => L }), 1);   // b posts though a throws
  assert.equal(posts[0][0], b.ts); assert.match(posts[0][1], /^\*🚀 Deployed to mapcouch\.com\*/);
  a.ok = true;
  assert.equal(await wo.deployPass(st, { post, states, live: async () => L }), 1);
  assert.equal(posts[1][0], a.ts);
  // The keys fell out of the log window but their commit is still in production: nothing to say.
  L = { ...L, sha: 's2', keys: new Set() };
  assert.equal(await wo.deployPass(st, { post, states, live: async () => L }), 0);
  // Really rolled back: the recorded commit is no longer in production.
  L = { ...L, contains: async c => c !== 's1' };
  assert.equal(await wo.deployPass(st, { post, states, live: async () => L }), 2);
  assert.match(posts.at(-1)[1], /^\*↩️ Rolled back\*/);
});

test('quota out: orders queue with one reply, survive a restart, and get filed once triage works (CHITO-31)', async () => {
  const slack = fakeSlack();
  const t1 = later(1000), t2 = later(1001);
  slack.top.push({ ts: t1, user: ME, text: 'resort feedback: fix the lift labels' });
  slack.top.push({ ts: t2, user: ME, text: 'take this when your quota is back: add a legend' });
  const quota = async () => { calls++; throw new Error("claude exited with code 1: You've hit your 5-hour limit · resets 4:50am (America/Los_Angeles)"); };
  let calls = 0;
  const r1 = await wo.tick({ slack, states: async () => ({}), triage: quota });
  // The first fails on quota; the second is queued without running claude again.
  assert.equal(calls, 1); assert.equal(r1.queued, 2); assert.equal(r1.waitingQueue, 2);
  const queuedPosts = slack.posts.filter(p => /^\*Queued\.\*/.test(p.text));
  assert.deepEqual(queuedPosts.map(p => p.thread), [t1, t2]);
  assert.match(queuedPosts[0].text, /out of quota.*5-hour limit/);
  assert.ok(slack.reactions.includes(`+hourglass_flowing_sand@${t1}`));
  assert.ok(!slack.reactions.includes(`+x@${t1}`));
  let st = wo.loadState();
  assert.equal(st.orders[t1].queue[0].quota, true);
  assert.ok(Date.parse(st.orders[t1].queue[0].nextAt) > Date.now() + 5 * 60e3);
  assert.equal(wo.workOrdersStatus().queued.length, 2);
  const status = await runCommand('?status', { bl: async a => a[0] === 'status' ? { daemon: { alive: true }, projects: [] } : [], orders: () => Object.values(wo.loadState().orders) });
  assert.match(status, /Queued for triage\s+2/); assert.match(status, /take this when your quota is back/);

  // Still out on the next check, before the try is due: nothing runs, nothing is posted again.
  slack.posts.length = 0; calls = 0;
  await wo.tick({ slack, states: async () => ({}), triage: quota });
  assert.equal(calls, 0); assert.equal(slack.posts.length, 0);

  // Due, still out of quota: one try, stops there, no new post.
  st = wo.loadState(); for (const o of Object.values(st.orders)) for (const j of o.queue || []) j.nextAt = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(process.env.CHITO_WO_STATE, JSON.stringify(st));
  await wo.tick({ slack, states: async () => ({}), triage: quota });
  assert.equal(calls, 1); assert.equal(slack.posts.length, 0);
  assert.equal(wo.loadState().orders[t1].queue[0].tries, 2);

  // "Restart": a fresh module instance reads the queue from the state file. Triage works again; both get filed.
  const wo2 = await import('../lib/work-orders.js?restart=' + Date.now());
  st = wo2.loadState(); for (const o of Object.values(st.orders)) for (const j of o.queue || []) j.nextAt = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(process.env.CHITO_WO_STATE, JSON.stringify(st));
  const s2 = fakeSlack(); s2.top = slack.top; let n = 0; const seen = [];
  const r = await wo2.tick({ slack: s2, states: async k => Object.fromEntries(k.map(x => [x, { state: 'todo', project: 'MC-SKI', title: 'T' }])),
    triage: async a => { seen.push(a.text); n++; return { tickets: [{ key: `MC-SKI-${90 + n}`, title: a.text }], notes: [], links: [], summary: 'Filed.' }; } });
  assert.deepEqual(seen, ['resort feedback: fix the lift labels', 'take this when your quota is back: add a legend']);
  assert.equal(r.unqueued, 2); assert.equal(r.waitingQueue, 0);
  st = wo2.loadState();
  assert.deepEqual(st.orders[t1].tickets, ['MC-SKI-91']); assert.deepEqual(st.orders[t2].tickets, ['MC-SKI-92']);
  assert.equal(st.orders[t1].queue.length, 0);
  assert.deepEqual(s2.posts.filter(p => /Filed 1 ticket/.test(p.text)).map(p => p.thread), [t1, t2]);
  assert.ok(s2.reactions.includes(`-hourglass_flowing_sand@${t1}`) && s2.reactions.includes(`+white_check_mark@${t1}`));
});

test('a queued order whose triage keeps failing for another reason gives up after a few tries', async () => {
  const slack = fakeSlack(), ts = later(1100);
  slack.top.push({ ts, user: ME, text: 'something odd' });
  const bad = async () => { throw new Error('triage gave no json block: hmm'); };
  await wo.tick({ slack, states: async () => ({}), triage: bad });
  for (let i = 0; i < 5; i++) {
    const st = wo.loadState(); for (const j of st.orders[ts].queue || []) j.nextAt = new Date(0).toISOString();
    fs.writeFileSync(process.env.CHITO_WO_STATE, JSON.stringify(st));
    await wo.tick({ slack, states: async () => ({}), triage: bad });
  }
  const o = wo.loadState().orders[ts];
  assert.equal(o.queue.length, 0); assert.match(o.error, /gave up after 4 tries/);
  assert.equal(slack.posts.filter(p => /Queued/.test(p.text)).length, 1);
  assert.equal(slack.posts.filter(p => /Couldn't file this/.test(p.text)).length, 1);
  assert.ok(slack.reactions.includes(`+x@${ts}`));
});

test('retryAt: the reset time Claude gave, else backoff; QUOTA_RE knows the limits', () => {
  const now = Date.parse('2026-12-13T10:00:00Z');
  assert.equal(wo.retryAt('Claude AI usage limit reached|' + (now / 1000 + 3600), 1, true, now), new Date(now + 3600e3 + 60e3).toISOString());
  assert.equal(wo.retryAt('x', 1, true, now), new Date(now + 10 * 60e3).toISOString());
  assert.equal(wo.retryAt('x', 9, true, now), new Date(now + 60 * 60e3).toISOString());
  assert.equal(wo.retryAt('x', 1, false, now), new Date(now + 5 * 60e3).toISOString());
  for (const m of ["You've hit your 5-hour limit", 'rate_limit_error', 'Invalid API key · Please run /login', 'overloaded_error', 'API Error: 429']) assert.ok(wo.QUOTA_RE.test(m), m);
  assert.ok(!wo.QUOTA_RE.test('triage gave no json block'));
});

test('only a configured Slack administrator can use a direct Chito control', async () => {
  const slack = fakeSlack();
  const other = 'U222AAAA';
  wo.saveSettings({ enabled: true, channel: 'admin-work-orders', users: `${ME},${other}` });
  const settings = wo.loadSettings();
  fs.writeFileSync(process.env.CHITO_WO_SETTINGS, JSON.stringify({ ...settings, controlUsers: [ME] }));
  const accepted = later(1), denied = later(2), spoofed = later(3);
  slack.top = [
    { ts: accepted, user: ME, text: '?chito project-worker CHITO opus-sol' },
    { ts: denied, user: other, text: '?chito project-worker CHITO codex:sol' },
    { ts: spoofed, user: ME, bot_id: 'B123', text: '?chito project-pause CHITO' },
  ];
  const calls = [];
  await wo.tick({ slack, states: async () => ({}), control: async args => { calls.push(args); return 'ok'; },
    triage: async () => assert.fail('direct controls do not use Claude') });
  assert.deepEqual(calls, [{ action: 'project-worker', key: 'CHITO', value: 'opus-sol' }]);
  assert.equal(slack.posts.find(p => p.thread === accepted).text, 'ok');
  assert.match(slack.posts.find(p => p.thread === denied).text, /administrators/);
  assert.equal(slack.posts.some(p => p.thread === spoofed), false);
  await wo.tick({ slack, states: async () => ({}), control: async () => assert.fail('commands do not replay') });
});
