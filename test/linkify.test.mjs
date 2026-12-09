// The linkifier for bot text (public/linkify.js, CHITO-21): ticket keys, '-9' shorthand runs, PR / arti URLs, and text
// that is already a link, rendered for Slack (teams channel posts) and Markdown (chito's copy of the morning brief).
import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, slackLinkify, mdLinkify, urlLabel } from '../public/linkify.js';

const P = ['MC-GROWTH', 'MC-PAYMENT', 'MC-POLITICAL', 'MC-OPS', 'MC-PULSE'];
const keys = s => tokenize(s, { projects: P }).filter(x => x.t === 'key').map(x => x.key);
const B = 'http://chito.test';
const sl = k => `<${B}/projects/${k.replace(/-\d+$/, '')}/${k}|${k}>`;
const ml = k => `[${k}](/projects/${k.replace(/-\d+$/, '')}/${k})`;

test('full keys link to their chito ticket page', () => {
  assert.equal(slackLinkify('see MC-GROWTH-52.', { base: B, projects: P }), `see ${sl('MC-GROWTH-52')}.`);
  assert.equal(mdLinkify('see MC-GROWTH-52.', { projects: P }), `see ${ml('MC-GROWTH-52')}.`);
  assert.equal(slackLinkify('*MC-OPS-240*: turn it on', { base: B + '/', projects: P }), `*${sl('MC-OPS-240')}*: turn it on`);
});

test('shorthand runs are spelled out in full', () => {
  assert.deepEqual(keys('MC-GROWTH-52/-27 for the posts'), ['MC-GROWTH-52', 'MC-GROWTH-27']);
  assert.deepEqual(keys('MC-POLITICAL-112 / -109'), ['MC-POLITICAL-112', 'MC-POLITICAL-109']);
  assert.deepEqual(keys('waiting on you: MC-PAYMENT-1/3/10/16'), ['MC-PAYMENT-1', 'MC-PAYMENT-3', 'MC-PAYMENT-10', 'MC-PAYMENT-16']);
  assert.deepEqual(keys('MC-GROWTH-5, -9, -16 …'), ['MC-GROWTH-5', 'MC-GROWTH-9', 'MC-GROWTH-16']);
  assert.deepEqual(keys('MC-GROWTH-52 who draws Aurel/Kalmar, -27 rules, -66 SF Bay'), ['MC-GROWTH-52', 'MC-GROWTH-27', 'MC-GROWTH-66']);
  // separators become ", "
  assert.equal(mdLinkify('MC-GROWTH-52/-27 x', { projects: P }), `${ml('MC-GROWTH-52')}, ${ml('MC-GROWTH-27')} x`);
  // two projects on one line: "-N" belongs to the last key
  assert.deepEqual(keys('MC-OPS-240 then MC-GROWTH-1, -2'), ['MC-OPS-240', 'MC-GROWTH-1', 'MC-GROWTH-2']);
});

test('no false links: other prefixes, numbers, a new line', () => {
  assert.deepEqual(keys('UTF-8, GPT-4, A/B/C, 1/2 done, -5% growth'), []);
  assert.deepEqual(keys('MC-OPS-1 shipped\n- down -5 today'), ['MC-OPS-1']);   // "-N" doesn't carry to the next line
  assert.deepEqual(keys('3/4 of MC-OPS-1 done'), ['MC-OPS-1']);
  assert.deepEqual(keys('MC-OPS-1 at 12.5 and 2/3'), ['MC-OPS-1']);            // "/3" not chained to the key
  // without a project list any key shape links
  assert.deepEqual(tokenize('ABC-1').map(x => x.t), ['key']);
});

test('already-linked text and code are left as written', () => {
  const s = 'see <https://x.test/a|the MC-OPS-2 page> and [MC-OPS-3](/projects/MC-OPS/MC-OPS-3) and `bl show MC-OPS-4`';
  assert.deepEqual(keys(s), []);
  assert.equal(slackLinkify(s, { base: B, projects: P }),
    `see <https://x.test/a|the MC-OPS-2 page> and <${B}/projects/MC-OPS/MC-OPS-3|MC-OPS-3> and \`bl show MC-OPS-4\``);
  assert.equal(mdLinkify(s, { projects: P }), 'see [the MC-OPS-2 page](https://x.test/a) and [MC-OPS-3](/projects/MC-OPS/MC-OPS-3) and `bl show MC-OPS-4`');
});

test('PRs and arti pages are linked by name; raw text stays escaped in Slack', () => {
  assert.equal(urlLabel('https://github.com/wangtian24/chito/pull/158'), 'PR chito#158');
  assert.equal(urlLabel('https://arti.voltcouch.com/a/morning-brief-12-09'), 'arti: morning-brief-12-09');
  assert.equal(slackLinkify('PR https://github.com/o/r/pull/9. <!channel> a&b <@U1>', { base: B }),
    'PR <https://github.com/o/r/pull/9|PR r#9>. &lt;!channel&gt; a&amp;b &lt;@U1&gt;');
  assert.equal(mdLinkify('see https://arti.voltcouch.com/a/x-y, ok'), 'see [arti: x-y](https://arti.voltcouch.com/a/x-y), ok');
  // a forged Slack link to something that isn't http(s) is text
  assert.equal(slackLinkify('<javascript:x|click>'), '&lt;javascript:x|click&gt;');
});

test('today\'s brief: every key in it links', () => {
  const brief = `*TL;DR*
- Pulse numbers are from Dec 5 (MC-PULSE-6).
- Need from you: MC-GROWTH-52/-27 for the Reddit posts.

*Growth* · sign-ups from Reddit
- Waiting on you: MC-GROWTH-52 who draws Aurel/Kalmar, -27 rules, -66 SF Bay

*Business* · $0
- Waiting on you: MC-PAYMENT-1/3/10/16

*Decisions waiting on you*
1. MC-POLITICAL-112 / -109: approve → reply yes`;
  const out = slackLinkify(brief, { base: B, projects: P });
  assert.deepEqual(keys(brief), ['MC-PULSE-6', 'MC-GROWTH-52', 'MC-GROWTH-27', 'MC-GROWTH-52', 'MC-GROWTH-27', 'MC-GROWTH-66',
    'MC-PAYMENT-1', 'MC-PAYMENT-3', 'MC-PAYMENT-10', 'MC-PAYMENT-16', 'MC-POLITICAL-112', 'MC-POLITICAL-109']);
  assert.equal(out.split('\n').length, brief.split('\n').length);
  assert.doesNotMatch(out.replace(/<[^>]+>/g, ''), /\b[A-Z]+-[A-Z]+-\d+|(^|\s)-\d+/m);   // no bare key or "-N" left
});

test('review cases: newlines, numbers, odd URLs, empty project list, long input', () => {
  assert.deepEqual(keys('MC-GROWTH-5 done\n-9 is bad'), ['MC-GROWTH-5']);
  assert.deepEqual(keys('- MC-GROWTH-5 shipped\n-3 signups'), ['MC-GROWTH-5']);
  assert.deepEqual(keys('MC-OPS-1\n/2'), ['MC-OPS-1']);
  assert.deepEqual(keys('MC-GROWTH-5 shipped; signups -4 this week'), ['MC-GROWTH-5']);
  assert.deepEqual(keys('MC-GROWTH-5 / 10 done'), ['MC-GROWTH-5']);
  assert.deepEqual(keys('MC-GROWTH-5 and -6 or -7'), ['MC-GROWTH-5', 'MC-GROWTH-6', 'MC-GROWTH-7']);
  for (const u of ['https://example.com/50%', 'https://example.com/%E0%A4', 'https://arti.voltcouch.com/a/%ZZ']) assert.doesNotThrow(() => slackLinkify(u));
  assert.equal(slackLinkify('*https://github.com/o/r/pull/1*'), '*<https://github.com/o/r/pull/1|PR r#1>*');
  assert.equal(slackLinkify('UTF-8 MC-OPS-1', { projects: [] }), 'UTF-8 MC-OPS-1');
  assert.equal(mdLinkify('[x](//evil.test)'), '[x](//evil.test)');
  assert.equal(mdLinkify('https://x.test/%3C!--x'), '[x.test/&lt;!--x](https://x.test/%3C!--x)');
  const t0 = Date.now(); tokenize('A-'.repeat(5000) + '['.repeat(5000)); assert.ok(Date.now() - t0 < 500, 'linear enough');
});
