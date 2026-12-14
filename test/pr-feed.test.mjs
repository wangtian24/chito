// Mapcouch PR feed (lib/pr-feed.js): each merged PR posts once to #mapcouch-prs, oldest first, from the start
// time on; a failed post is retried next tick; the post carries the DB line and the release note.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tick, pending, formatPost, releaseNote, dbLine } from '../lib/pr-feed.js';

const pr = (number, mergedAt, body = '') => ({ number, mergedAt, title: `PR ${number} <b>`, url: `https://github.com/x/y/pull/${number}`, body });
const BODY = '🐱 Created...\n\n**Problem:** x\n\n**Solution:** y\n\n**After this PR:** Maps open faster.\nAlso on phones.\n\nDB: adds `users.foo`\n';

test('release note: the Release note line wins, none means dev-only, else After this PR', () => {
  assert.equal(releaseNote(BODY), 'Maps open faster. Also on phones.');
  assert.equal(releaseNote(BODY + '\n**Release note:** Faster maps.'), 'Faster maps.');
  assert.equal(releaseNote(BODY + '\n**Release note:** none'), '');
  assert.equal(dbLine(BODY), 'adds users.foo');
  assert.equal(dbLine('DB: none'), '');
  assert.equal(dbLine('DB: none (format gains x)'), '');
  assert.equal(releaseNote('**Release note:** none (dev polish)'), '');
});

test('post text escapes the title and links the PR', () => {
  const t = formatPost(pr(7, '2026-12-12T10:00:00Z', BODY));
  assert.match(t, /<https:\/\/github.com\/x\/y\/pull\/7\|#7> PR 7 &lt;b&gt;/);
  assert.match(t, /\nDB: adds users\.foo/);
  assert.match(t, /\n> Maps open faster/);
});

test('only merges after the start and not posted yet, oldest first', () => {
  const st = { since: '2026-12-12T00:00:00Z', posted: [3] };
  const got = pending([pr(1, '2026-12-11T23:00:00Z'), pr(4, '2026-12-12T09:00:00Z'), pr(2, '2026-12-12T08:00:00Z'), pr(3, '2026-12-12T07:00:00Z')], st);
  assert.deepEqual(got.map(p => p.number), [2, 4]);
});

test('tick posts each once; a failed post is retried on the next tick', async () => {
  let state = { since: '2026-12-12T00:00:00Z', posted: [] };
  const prs = [pr(10, '2026-12-12T01:00:00Z'), pr(11, '2026-12-12T02:00:00Z')];
  const sent = []; let fail = true;
  const deps = { list: async () => prs, load: () => state, save: s => { state = s; },
    post: async t => { if (fail && t.includes('#11')) throw new Error('Slack: not_in_channel'); sent.push(t); } };
  await tick(deps);
  assert.deepEqual(state.posted, [10]);
  fail = false;
  await tick(deps);
  await tick(deps);
  assert.deepEqual(state.posted, [10, 11]);
  assert.equal(sent.length, 2);
});

test('a Release note mentioned inside the text does not count; only one at a line start', () => {
  assert.equal(releaseNote('**Solution:** we add a **Release note:** line to PRs.\n\n**Release note:** none\n'), '');
});

test('the cutoff is saved before the first GitHub call, and a failed call keeps it', async () => {
  let saved = null;
  const st = { since: '2026-12-12T00:00:00Z', posted: [] };
  await tick({ load: () => st, save: s => { saved = JSON.parse(JSON.stringify(s)); }, list: async () => { throw new Error('gh down'); }, post: async () => {} });
  assert.equal(saved?.since, '2026-12-12T00:00:00Z');
});

// CHITO-32: tsuki was never in #mapcouch-prs, so nothing posted for a day; the feed listed only 100 merges from 3 days.
import { postSlack, overdue, listFrom, OVERDUE_MS } from '../lib/pr-feed.js';

test('a poster not in the channel falls through to the next; other errors are thrown, not retried elsewhere', async () => {
  const calls = [];
  const send = async (tok, text) => { calls.push(tok); return tok === 'tsuki' ? { ok: false, error: 'not_in_channel' } : { ok: true }; };
  await postSlack('hi', { send, tokens: [['T', 'tsuki'], ['M', 'mc']] });
  assert.deepEqual(calls, ['tsuki', 'mc']);
  calls.length = 0;
  const down = async tok => { calls.push(tok); return { ok: false, error: 'ratelimited' }; };
  await assert.rejects(postSlack('hi', { send: down, tokens: [['T', 'tsuki'], ['M', 'mc']] }), /ratelimited/);
  assert.deepEqual(calls, ['tsuki']);
  await assert.rejects(postSlack('hi', { send, tokens: [['T', 'tsuki'], ['M', '']] }), /not_in_channel/);
  await assert.rejects(postSlack('hi', { send, tokens: [['T', ''], ['M', '']] }), /no Slack token/);
});

test('merges unposted 15+ minutes after merging are flagged overdue', () => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  const got = overdue([pr(1, new Date(now - OVERDUE_MS - 60e3).toISOString()), pr(2, new Date(now - 5 * 60e3).toISOString())], now);
  assert.deepEqual(got.map(o => o.number), [1]);
  assert.equal(got[0].minutes, 16);
});

test('a restart after downtime lists from the start (up to 14 days back), not just 3 days', () => {
  const now = Date.parse('2026-12-20T00:00:00Z');
  assert.equal(listFrom({ since: '2026-12-12T22:52:48Z' }, now), '2026-12-12T22:52:48Z');
  assert.equal(listFrom({ since: '2026-11-01T00:00:00Z' }, now), '2026-12-06T00:00:00Z');
});
