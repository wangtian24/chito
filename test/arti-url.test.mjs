// CHITO-51: arti doc links shared in chito and Slack open the full view (?v=full).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { artiFull, artiUrl, artiFullText } from '../public/arti-url.js';
import { slackLinkify, mdLinkify } from '../public/linkify.js';
import { artiLink, slackClient } from '../lib/work-orders-slack.js';

const A = 'https://arti.voltcouch.com/s/';

test('artiFull adds v=full, keeps other params, leaves an explicit v= alone', () => {
  assert.equal(artiFull(A + 'my-doc'), A + 'my-doc?v=full');
  assert.equal(artiFull(A + 'pkg?file=index.html'), A + 'pkg?file=index.html&v=full');
  assert.equal(artiFull(A + 'pkg?file=index.html#top'), A + 'pkg?file=index.html&v=full#top');
  assert.equal(artiFull(A + 'x?'), A + 'x?v=full');
  assert.equal(artiFull(A + 'x?v=raw'), A + 'x?v=raw');
  assert.equal(artiFull(A + 'x?file=a.html&v=raw'), A + 'x?file=a.html&v=raw');
  assert.equal(artiFull(A + 'x?v=full'), A + 'x?v=full');
  assert.equal(artiFull(A + 'x?dev=1'), A + 'x?dev=1&v=full');   // "dev=" is not "v="
  // not an arti /s/ doc: unchanged
  for (const u of ['https://arti.voltcouch.com/', 'https://arti.voltcouch.com/a/x', 'https://github.com/o/r/pull/1', 'https://example.com/s/x', '', null])
    assert.equal(artiFull(u), String(u ?? ''));
});

test('artiUrl builds the full-view link from a slug', () => {
  assert.equal(artiUrl('a b'), A + 'a%20b?v=full');
  assert.equal(artiUrl('doc', 'https://arti.voltcouch.com/'), A + 'doc?v=full');
  assert.equal(artiUrl(A + 'doc'), A + 'doc?v=full');
  assert.equal(artiUrl(''), '');
});

test('artiFullText fixes every arti link in Slack and Markdown text', () => {
  assert.equal(artiFullText(`see ${A}x.`), `see ${A}x?v=full.`);
  assert.equal(artiFullText(`<${A}x|spec> and <${A}y?v=raw|raw>`), `<${A}x?v=full|spec> and <${A}y?v=raw|raw>`);
  assert.equal(artiFullText(`[doc](${A}x?file=index.html)`), `[doc](${A}x?file=index.html&v=full)`);
  assert.equal(artiFullText(`(${A}x) and *${A}y*`), `(${A}x?v=full) and *${A}y?v=full*`);
  assert.equal(artiFullText('no links https://github.com/o/r/pull/2'), 'no links https://github.com/o/r/pull/2');
  assert.equal(artiFullText(`a ${A}x&gt; b`), `a ${A}x?v=full&gt; b`);
  assert.equal(artiFullText(null), null);
});

test('linkify and the work-order arti link carry v=full', () => {
  assert.equal(slackLinkify(`doc ${A}plan`), `doc <${A}plan?v=full|arti: plan>`);
  assert.equal(mdLinkify(`doc ${A}plan`), `doc [arti: plan](${A}plan?v=full)`);
  assert.equal(artiLink(A + 'plan', 'spec'), `<${A}plan?v=full|spec>`);
});

test('every Slack post chito makes (work orders, decisions, teams) goes out with v=full', async () => {
  const sent = [], real = globalThis.fetch;
  globalThis.fetch = async (url, o) => { sent.push(JSON.parse(o.body)); return { json: async () => ({ ok: true, ts: '1.2' }) }; };
  try { await slackClient('x').post('C1', '1.1', `Done: <${A}plan|spec>, raw ${A}pkg?file=index.html.`); }
  finally { globalThis.fetch = real; }
  assert.equal(sent[0].text, `Done: <${A}plan?v=full|spec>, raw ${A}pkg?file=index.html&v=full.`);
});
