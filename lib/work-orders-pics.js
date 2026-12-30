// Screenshots of finished tickets in their order's Slack thread (CHITO-57).
// A worker attaches them with `bl done KEY --pic FILE --caption …` (or `bl pics KEY` later); they are in meta.pics.
// After the text update went out, each done ticket's new pictures are uploaded into the thread (needs the bot's
// files:write scope). When Slack won't take them, they go on one arti page and the thread gets its link, which opens on
// a phone. The text is never touched here, so a failed upload can neither lose nor repeat it.
//   order.pics[KEY] = { sent: [file…], how: 'slack' | 'arti' | 'link', tries }   (tries: failed checks in a row)
import fs from 'node:fs';
import path from 'node:path';
import { artiPublish } from './arti.js';
import { showcaseFile } from './backlog.js';
import { esc, ticketLink, prOf, prLink, artiLink } from './work-orders-slack.js';

const TRIES = 4;   // checks before the thread only says where the pictures are
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
export const picsSlug = key => `screenshots-${String(key).toLowerCase()}`;

const plural = n => `${n} screenshot${n === 1 ? '' : 's'}`;
export function formatPics(t, pics) {
  return [`*Screenshots*  ${ticketLink(t.key, t.project)}  ${esc(t.title || '')}`.trimEnd(),
    ...pics.map((p, i) => `${pics.length > 1 ? `${i + 1}. ` : ''}${esc(p.caption || path.basename(p.file))}`)].join('\n');
}
export const formatPicsLink = (t, pics, link) => `${formatPics(t, pics)}\n:frame_with_picture: ${link}`;
// Neither Slack nor arti took them: where they are.
export const formatPicsLost = (t, pics) => `${formatPics(t, pics)}\n_I couldn't show ${pics.length === 1 ? 'it' : 'them'} here; ${pics.length === 1 ? 'it is' : 'they are'} on the ticket in chito${prOf(t.result) ? ` (${prLink(prOf(t.result))})` : ''}._`;

// One self-contained page: arti serves pages sandboxed, so the pictures are data: URIs.
export function picsPage(t, pics) {
  const h = s => esc(s).replace(/"/g, '&quot;');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${h(t.key)} screenshots</title><style>
body{margin:0 auto;max-width:1100px;padding:16px;font:16px/1.45 system-ui,sans-serif;color:#1d1d1f;background:#fff}
h1{font-size:20px;margin:0 0 20px}figure{margin:0 0 28px}img{display:block;width:100%;height:auto;border:1px solid #ddd;border-radius:8px}
figcaption{margin:0 0 8px}@media(prefers-color-scheme:dark){body{background:#17171a;color:#eee}img{border-color:#444}}
</style></head><body><h1>${h(t.key)}: ${h(t.title || '')}</h1>
${pics.map(p => `<figure><figcaption>${h(p.caption || '')}</figcaption><img alt="${h(p.caption || '')}" src="data:${MIME[path.extname(p.path).toLowerCase()] || 'image/png'};base64,${fs.readFileSync(p.path).toString('base64')}"></figure>`).join('\n')}
</body></html>`;
}

// t: { key, project, title, result, pics: [{ file, caption }] }. deps: { publish, resolve, link } for tests.
// Posts what this order's thread has not had yet; returns how many pictures went out. Never throws.
export async function postPics(order, t, { slack, channel, save = () => {}, publish = artiPublish, resolve = showcaseFile, link = artiLink }) {
  const rec = () => order.pics?.[t.key] || { sent: [], tries: 0 };
  const fresh = (t.pics || []).filter(p => p?.file && !rec().sent.includes(p.file));
  if (!fresh.length) return 0;
  const done = (ps, how) => {
    (order.pics ||= {})[t.key] = { sent: [...rec().sent, ...ps.map(p => p.file)], how, tries: ps.length === fresh.length ? 0 : rec().tries };
    save();
  };
  const say = (what, e) => console.error('[chito] work orders: pictures', t.key, what, e.message);
  const withPath = ps => ps.map(p => { let f = null; try { f = p?.file && resolve(p.file); } catch { /* gone */ } return { ...p, path: f }; }).filter(p => p.path);
  // -> how the pictures went out, or null when neither Slack nor arti took them.
  const show = async pics => {
    try {
      if (!slack.upload) throw new Error('no uploader');
      await slack.upload(channel, order.ts, formatPics(t, pics), pics);
      return 'slack';
    } catch (e) { say('upload', e); }
    const slug = picsSlug(t.key);
    try {
      if (!link(slug, 'x')) throw new Error('no artiBase in ~/.config/chito/config.json');
      // Every picture of the ticket, so a page made again for a late picture keeps the earlier ones.
      await publish({ slug, title: `${t.key} screenshots`, html: picsPage(t, withPath(t.pics)), labels: ['screenshots', String(t.project || '').toLowerCase()].filter(Boolean) });
    } catch (e) { say('arti', e); return null; }
    await slack.post(channel, order.ts, formatPicsLink(t, pics, link(slug, `Open the ${plural(pics.length)}`)));
    return 'arti';
  };
  let n = 0;
  try {
    const pics = withPath(fresh), how = pics.length ? await show(pics) : null;
    if (how) { done(pics, how); n = pics.length; }
    const left = how ? fresh.filter(p => !pics.some(x => x.file === p.file)) : fresh;
    if (!left.length) return n;
    if (rec().tries + 1 >= TRIES) { await slack.post(channel, order.ts, formatPicsLost(t, left)); done(left, 'link'); return n; }
  } catch (e) { say('post', e); }
  (order.pics ||= {})[t.key] = { ...rec(), tries: rec().tries + 1 };   // what is left is tried again on the next check
  save();
  return n;
}
