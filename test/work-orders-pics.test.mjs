// Screenshots of finished tickets in their order's thread (CHITO-57): uploaded after the text, an arti page when Slack
// won't take them, and never a lost or repeated text update.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-wopics-'));
process.env.CHITO_WO_SETTINGS = path.join(dir, 'settings.json');
process.env.CHITO_WO_STATE = path.join(dir, 'state.json');
process.env.CHITO_BL = path.join(dir, 'no-bl');
const wo = await import('../lib/work-orders.js');
const { picsPage } = await import('../lib/work-orders-pics.js');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const ME = 'U111AAAA';
const PNG = Buffer.from([137, 80, 78, 71]);
for (const n of ['a.png', 'b.png', 'c.png']) fs.writeFileSync(path.join(dir, n), PNG);
const A = { file: 'a.png', caption: 'Before <old>, local build' }, B = { file: 'b.png', caption: 'After, local build' }, C = { file: 'c.png', caption: 'Phone' };
let clock = Date.now() / 1000;
const nextTs = () => (clock += 10).toFixed(6);

async function order(ticket, { upload, publish } = {}) {
  fs.rmSync(process.env.CHITO_WO_STATE, { force: true });
  wo.saveSettings({ enabled: true, channel: 'orders', users: ME });
  const s = { top: [], posts: [], uploads: [], pages: [], failPost: null };
  const slack = {
    me: async () => 'UBOT', resolve: async () => 'C1', replies: async () => [], react: async () => {}, unreact: async () => {},
    history: async (_c, oldest) => s.top.filter(m => Number(m.ts) > Number(oldest)),
    post: async (_c, thread, text) => { if (s.failPost?.test(text)) throw new Error('ratelimited'); s.posts.push({ thread, text }); return '1'; },
    upload: async (channel, thread, text, pics) => { await upload?.(); s.uploads.push({ channel, thread, text, pics }); },
  };
  const deps = { slack, states: async () => ({ 'P-1': { ...ticket } }), triage: async () => ({ tickets: [{ key: 'P-1' }], notes: [], links: [], summary: '' }),
    pics: { link: (slug, x) => `<https://arti.test/s/${slug}?v=full|${x}>`,
      resolve: f => (fs.existsSync(path.join(dir, f)) ? path.join(dir, f) : null), publish: async p => { await publish?.(); s.pages.push(p); } } };
  await wo.tick(deps);
  const ts = nextTs();
  s.top.push({ ts, user: ME, text: 'do it' });
  await wo.tick(deps);
  s.posts.length = 0;
  return { s, ts, tick: () => wo.tick(deps), rec: () => wo.loadState().orders[ts].pics?.['P-1'] };
}
const T = () => ({ state: 'todo', title: 'New legend', project: 'P' });

test('a done ticket shows its pictures with captions in the thread, once, after the text', async () => {
  const t = T(), o = await order(t);
  Object.assign(t, { state: 'done', result: 'ok', pics: [A, B] });
  const r = await o.tick();
  assert.equal(r.updates, 1); assert.equal(r.pics, 2);
  assert.equal(o.s.posts.length, 1); assert.match(o.s.posts[0].text, /^\*All done\*/);
  const u = o.s.uploads[0];
  assert.equal(u.channel, 'C1'); assert.equal(u.thread, o.ts);
  assert.match(u.text, /\|P-1>  New legend\n1\. Before &lt;old&gt;, local build\n2\. After, local build$/);
  assert.deepEqual(u.pics.map(p => p.path), [path.join(dir, 'a.png'), path.join(dir, 'b.png')]);
  await o.tick();
  assert.equal(o.s.uploads.length, 1); assert.equal(o.s.posts.length, 1);
  // One attached later goes out alone, without another text update.
  t.pics = [A, B, C];
  await o.tick();
  assert.deepEqual(o.s.uploads[1].pics.map(p => p.file), ['c.png']); assert.equal(o.s.posts.length, 1);
});

test('no pictures: only the text; pictures of an unfinished ticket wait', async () => {
  const t = T(), o = await order(t);
  Object.assign(t, { state: 'in_progress', pics: [A] });
  await o.tick();
  assert.equal(o.s.uploads.length + o.s.posts.length, 0);
  Object.assign(t, { state: 'done', pics: [] });
  await o.tick();
  assert.equal(o.s.uploads.length + o.s.pages.length, 0); assert.equal(o.s.posts.length, 1);
});

test('a failed upload falls back to an arti page; inline again once the upload works', async () => {
  let scope = false;
  const t = T(), o = await order(t, { upload: () => { if (!scope) throw new Error('slack files.getUploadURLExternal: missing_scope'); } });
  Object.assign(t, { state: 'done', pics: [A, B] });
  await o.tick(); await o.tick();
  assert.equal(o.s.posts.length, 2);   // the text once, the link once
  assert.match(o.s.posts[0].text, /^\*All done\*/);
  assert.match(o.s.posts[1].text, /1\. Before[^]*2\. After[^]*<https:\/\/arti\.test\/s\/screenshots-p-1\?v=full\|Open the 2 screenshots>/);
  assert.equal(o.s.pages[0].slug, 'screenshots-p-1');
  assert.equal(o.s.pages[0].html.split('data:image/png;base64,iVBORw==').length, 3);
  assert.match(o.s.pages[0].html, /Before &lt;old&gt;/);
  assert.equal(o.rec().how, 'arti');
  scope = true; t.pics = [A, B, C];
  await o.tick();
  assert.equal(o.s.uploads.length, 1); assert.equal(o.s.pages.length, 1); assert.equal(o.rec().how, 'slack');
});

test('Slack and arti both down: tried again, then the thread says where they are; the text is never repeated', async () => {
  const no = () => { throw new Error('down'); };
  const t = T(), o = await order(t, { upload: no, publish: no });
  Object.assign(t, { state: 'done', result: 'https://github.com/o/r/pull/3', pics: [A] });
  for (let i = 0; i < 3; i++) await o.tick();
  assert.equal(o.s.posts.length, 1); assert.equal(o.rec().tries, 3);
  await o.tick(); await o.tick();
  assert.equal(o.s.posts.length, 2); assert.match(o.s.posts[1].text, /couldn't show it here.*PR #3/);
});

test('a picture that cannot be read is not counted as sent: it goes out once it can, or the thread says so', async () => {
  const t = T(), o = await order(t);
  Object.assign(t, { state: 'done', pics: [A, { file: 'late.png', caption: 'Late' }, { file: 'gone.png', caption: 'Gone' }] });
  await o.tick();
  assert.deepEqual(o.s.uploads[0].pics.map(p => p.file), ['a.png']); assert.deepEqual(o.rec().sent, ['a.png']);
  fs.writeFileSync(path.join(dir, 'late.png'), PNG);
  for (let i = 0; i < 4; i++) await o.tick();
  assert.deepEqual(o.s.uploads.map(u => u.pics.map(p => p.file)), [['a.png'], ['late.png']]);
  assert.equal(o.s.posts.length, 2); assert.match(o.s.posts[1].text, /Gone\n.*couldn't show it here/);
});

test('pictures wait for a text update that could not be posted', async () => {
  const t = T(), o = await order(t);
  Object.assign(t, { state: 'done', pics: [A] });
  o.s.failPost = /All done/;
  await o.tick();
  assert.equal(o.s.uploads.length, 0);
  o.s.failPost = null;
  await o.tick();
  assert.equal(o.s.posts.length, 1); assert.equal(o.s.uploads.length, 1);
});

test('slack upload: a URL per picture, the bytes, then one message in the thread; missing_scope is thrown', async () => {
  const real = globalThis.fetch, calls = [];
  try {
    let ok = true;
    globalThis.fetch = async (url, o) => {
      calls.push({ url, o });
      if (url.startsWith('https://up/')) return new Response('OK');
      if (!ok) return Response.json({ ok: false, error: 'missing_scope' });
      return Response.json(url.includes('getUploadURL') ? { ok: true, upload_url: 'https://up/1', file_id: 'F1' } : { ok: true });
    };
    const c = wo.slackClient('xoxb-T'), pics = [{ path: path.join(dir, 'a.png'), caption: 'Cap & 1' }];
    await c.upload('C1', '1.2', 'words', pics);
    const q = new URL(calls[0].url).searchParams;
    assert.deepEqual([q.get('filename'), q.get('length'), q.get('alt_txt')], ['a.png', '4', 'Cap & 1']);
    assert.deepEqual([...calls[1].o.body], [...PNG]); assert.equal(calls[1].o.headers.authorization, undefined);
    assert.deepEqual(JSON.parse(calls[2].o.body), { files: [{ id: 'F1', title: 'Cap & 1' }], channel_id: 'C1', thread_ts: '1.2', initial_comment: 'words' });
    ok = false;
    await assert.rejects(c.upload('C1', '1.2', 'words', pics), /missing_scope/);
  } finally { globalThis.fetch = real; }
});

test('the page escapes what the worker wrote', () => {
  const html = picsPage({ key: 'P-1', title: '<b>x</b>' }, [{ path: path.join(dir, 'a.png'), caption: '"><script>' }]);
  assert.doesNotMatch(html, /<script>|<b>x/);
});
