import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { artiUrl, artiFullText } from '../public/arti-url.js';
// Slack for work orders: a small Web API client (bot token) and the mrkdwn the replies are written in.
const MAX_FILE = 20e6;
export const CHITO_URL = process.env.CHITO_PUBLIC_URL || 'http://localhost:8791';

export function slackClient(tok) {
  const call = async (method, params, post) => {
    const url = `https://slack.com/api/${method}` + (post ? '' : '?' + new URLSearchParams(params));
    const r = await fetch(url, {
      method: post ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${tok}`, ...(post ? { 'content-type': 'application/json; charset=utf-8' } : {}) },
      body: post ? JSON.stringify(params) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    const d = await r.json();
    if (!d.ok && !(method === 'reactions.add' && d.error === 'already_reacted') && !(method === 'reactions.remove' && d.error === 'no_reaction')) {
      throw new Error(`slack ${method}: ${d.error}`);
    }
    return d;
  };
  return {
    me: async () => (await call('auth.test', {})).user_id,
    resolve: async name => {
      if (/^[CG][A-Z0-9]{6,}$/.test(name)) return name;
      let cursor = '';
      do {
        const d = await call('conversations.list', { limit: 1000, types: 'public_channel,private_channel', exclude_archived: true, ...(cursor ? { cursor } : {}) });
        const c = d.channels.find(x => x.name === name);
        if (c) { if (!c.is_member) throw new Error(`the bot is not in #${name}; invite it there`); return c.id; }
        cursor = d.response_metadata?.next_cursor || '';
      } while (cursor);
      throw new Error(`no channel #${name} the bot can see`);
    },
    // Every top-level message after `oldest`, following pages (Slack gives the newest 100 first).
    history: async (channel, oldest) => {
      const all = [];
      let cursor = '';
      for (let page = 0; page < 20; page++) {
        const d = await call('conversations.history', { channel, limit: 200, oldest, ...(cursor ? { cursor } : {}) });
        all.push(...(d.messages || []));
        cursor = d.has_more ? d.response_metadata?.next_cursor || '' : '';
        if (!cursor) break;
      }
      return all;
    },
    permalink: async (channel, ts) => (await call('chat.getPermalink', { channel, message_ts: ts })).permalink,
    replies: async (channel, ts) => (await call('conversations.replies', { channel, ts, limit: 200 })).messages || [],
    // broadcast is used only by decision-thread reminders; work-order replies stay in their thread (CHITO-46).
    // Every arti doc link in the text opens the full view (?v=full, CHITO-51).
    post: async (channel, thread_ts, text, broadcast = false) =>
      (await call('chat.postMessage', { channel, thread_ts, text: artiFullText(text), unfurl_links: false, unfurl_media: false, ...(broadcast ? { reply_broadcast: true } : {}) }, true)).ts,
    // Pictures ([{ path, caption }]) as one message in a thread, `text` above them (needs the files:write scope).
    upload: async (channel, thread_ts, text, pics) => {
      const files = [];
      for (const p of pics) {
        const buf = fs.readFileSync(p.path), name = path.basename(p.path);
        const u = await call('files.getUploadURLExternal', { filename: name, length: buf.length, ...(p.caption ? { alt_txt: p.caption.slice(0, 1000) } : {}) });
        const r = await fetch(u.upload_url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: buf, signal: AbortSignal.timeout(60000) });
        if (!r.ok) throw new Error(`${name}: upload ${r.status}`);
        files.push({ id: u.file_id, title: p.caption || name });
      }
      // Nothing shows in the thread before this one call.
      await call('files.completeUploadExternal', { files, channel_id: channel, thread_ts, initial_comment: artiFullText(text) }, true);
    },
    react: (channel, ts, name) => call('reactions.add', { channel, timestamp: ts, name }, true),
    unreact: (channel, ts, name) => call('reactions.remove', { channel, timestamp: ts, name }, true).catch(() => {}),
    // A file attached to a message (needs the files:read scope), saved in `dir`; returns its local path.
    download: async (file, dir) => {
      // Some payloads carry only the file's id; files.info has the rest.
      if (!file.url_private_download && !file.url_private && file.id) file = { ...file, ...(await call('files.info', { file: file.id })).file };
      const url = file.url_private_download || file.url_private;
      if (!url) throw new Error(`${file.name || file.id}: no download url (${file.mode || 'unknown'} file)`);
      if (file.size > MAX_FILE) throw new Error(`${file.name}: too big (${Math.round(file.size / 1e6)} MB)`);
      const r = await fetch(url, { headers: { authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error(`${file.name}: download ${r.status}`);
      // Without files:read Slack answers with its sign-in page instead of the file.
      if (/text\/html/.test(r.headers.get('content-type') || '') && !/html/.test(file.mimetype || '')) throw new Error(`${file.name}: Slack sent a sign-in page (does the bot token have files:read?)`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > MAX_FILE) throw new Error(`${file.name}: too big`);
      fs.mkdirSync(dir, { recursive: true });
      const safe = String(file.name || 'file').replace(/[^\w.-]+/g, '_').replace(/^[._]+/, '').slice(-80) || 'file';
      const dest = path.join(dir, `${String(file.id || 'F').replace(/\W/g, '')}-${safe}`);
      fs.writeFileSync(dest, buf);
      return dest;
    },
  };
}

// ---- mrkdwn ----
export const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const projectOf = key => String(key).replace(/-\d+$/, '');
export const ticketLink = (key, project) => `<${CHITO_URL}/projects/${encodeURIComponent(project || projectOf(key))}/${encodeURIComponent(key)}|${esc(key)}>`;
export const projectLink = p => `<${CHITO_URL}/projects/${encodeURIComponent(p)}|${esc(p)}>`;
export const sessionLink = (id, title) => `<${CHITO_URL}/s/${encodeURIComponent(id)}|${esc(title || id.slice(0, 8))}>`;
const STATE_WORDS = {
  backlog: 'in the backlog', todo: 'queued', in_progress: 'started', staged: 'PR open, tests running',
  parked: 'parked, PR waiting to merge', done: 'done', failed: 'failed', canceled: 'canceled',
};
export const stateWord = s => STATE_WORDS[s] || String(s || '').replace(/_/g, ' ');
const PR_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)/;
export const prOf = result => { const m = (typeof result === 'string' ? result : JSON.stringify(result ?? '')).match(PR_RE); return m ? { url: m[0], n: m[1] } : null; };
export const prLink = pr => pr ? `<${pr.url}|PR #${pr.n}>` : '';
export const ARTI = (() => { try { return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/chito/config.json'), 'utf8')).artiBase || null; } catch { return null; } })();
// Arti links open the full view (?v=full, CHITO-51).
export const artiLink = (slug, text) => !slug ? '' : /^https:\/\//.test(slug) ? `<${artiUrl(slug)}|${esc(text || slug)}>` : ARTI ? `<${artiUrl(slug, ARTI)}|${esc(text || slug)}>` : '';

// Bullets, with a bold heading per project once there is more than one project or more than `flat` items.
export function grouped(items, line, { flat = 3, max = 25 } = {}) {
  if (!items.length) return ['_None._'];
  const shown = items.slice(0, max), by = new Map();
  for (const it of shown) { const p = it.project || projectOf(it.key); if (!by.has(p)) by.set(p, []); by.get(p).push(it); }
  const out = by.size === 1 && shown.length <= flat ? shown.map(x => line(x)) : [...by].flatMap(([p, xs], i) => [...(i ? [''] : []), `*${projectLink(p)}*`, ...xs.map(x => line(x))]);
  if (items.length > max) out.push(`_…and ${items.length - max} more._`);
  return out;
}
// "• MC-GENERAL-9  Fix the legend  _queued_ · PR #12 · spec"
export const ticketLine = (t, extra = '') => {
  const bits = [t.state ? `_${stateWord(t.state)}_` : '', prLink(prOf(t.result)), artiLink(t.doc_slug, 'spec'), extra].filter(Boolean);
  return `• ${ticketLink(t.key, t.project)}  ${esc(t.title || '')}${bits.length ? '  ' + bits.join(' · ') : ''}`;
};
// A cluster root's children, under its line: one session runs them all, so they are listed, not reported one by one.
export function kidLines(t, { results = false, max = 12 } = {}) {
  const kids = t.kids || [];
  if (!kids.length) return [];
  const live = kids.filter(k => k.state !== 'canceled');
  return [`      _cluster, one session: ${live.filter(k => k.state === 'done').length}/${live.length} done_`,
    ...kids.slice(0, max).map(k => `      ◦ ${ticketLink(k.key)}  ${esc(k.title || '')}  _${stateWord(k.state)}_${results && k.state === 'done' && k.result ? `: ${esc(brief(k.result, 160))}` : ''}`),
    ...(kids.length > max ? [`      _…and ${kids.length - max} more._`] : [])];
}
// A small aligned table in a code block (no links inside code; keep links in the lines around it).
export function table(rows, head) {
  const all = head ? [head, ...rows] : rows;
  const w = all[0].map((_, i) => Math.max(...all.map(r => String(r[i] ?? '').length)));
  const fmt = r => r.map((c, i) => (i ? String(c ?? '').padStart(w[i]) : String(c ?? '').padEnd(w[i]))).join('  ').trimEnd();
  return '```\n' + [...(head ? [fmt(head), w.map(n => '─'.repeat(n)).join('  ')] : []), ...rows.map(fmt)].join('\n') + '\n```';
}

export function formatTriage(r) {
  const n = r.tickets.length, m = r.notes.length;
  // Only existing tickets touched (a follow-up): "Updated", not "Filed".
  const verb = n && !m && r.tickets.every(t => t.action === 'started') ? 'Started' : n && !m && r.tickets.every(t => t.action && t.action !== 'created') ? 'Updated' : 'Filed';
  const head = n || m ? `*${verb} ${[n && `${n} ticket${n > 1 ? 's' : ''}`, m && `${m} note${m > 1 ? 's' : ''}`].filter(Boolean).join(' and ')}*` : r.answer ? '' : '*Nothing filed*';
  // CHITO-37: a question the triage answered itself: the answer leads; the summary only when something was filed too.
  const lines = r.answer ? [esc(r.answer), ...(head ? ['', head] : [])] : [head];
  if (r.followed) {
    const t = brief(r.followed.text, 120);
    lines.push(`_Read as a follow-up of your earlier order “${esc(t)}”${r.followed.tickets?.length ? ` (${r.followed.tickets.map(esc).join(', ')})` : ''}; its updates stay in that thread._`);
  }
  if (r.summary && (!r.answer || n || m)) lines.push(esc(r.summary));
  if (r.files?.length) lines.push(`_${r.files.map(f => f.path ? `Read ${esc(f.name)}` : `Couldn't fetch ${esc(f.name)}: ${esc(f.error)}`).join('; ')}._`);
  if (n) lines.push('', ...grouped(r.tickets, t => [ticketLine(t, [t.action && t.action !== 'created' ? `_${esc(t.action)}_` : '', t.added?.length && t.folded ? `_added ${t.added.map(esc).join(', ')}_` : ''].filter(Boolean).join(' · ')), ...kidLines(t)].join('\n')));
  if (m) lines.push('', '*Notes*', ...r.notes.map(x => `• ${esc(x.title)}${x.kind ? `  _${esc(x.kind)}_` : ''}`));
  if (r.links?.length) lines.push('', ...r.links.map(l => `• <${l.url}|${esc(l.title || l.url)}>`));
  // CHITO-36: an immediate order runs in the daemon's express lane; anything else waits for a free slot.
  if (r.express?.length) lines.push('', `*Started now (express):* ${r.express.map(esc).join(', ')}, outside the daemon's slots and quota.`);
  if (r.queued?.length) lines.push(...(r.express?.length ? [] : ['']), `_Queued: ${r.queued.map(esc).join(', ')} start${r.queued.length > 1 ? '' : 's'} when a daemon slot is free._`);
  if (r.tickets.some(t => !r.followed?.tickets?.includes(t.key))) lines.push('', '_I\'ll reply in this thread as they move._');
  return lines.join('\n');
}
// Plain text cut to about `max` characters, at a sentence end when there is one; tldr bullets joined with " · ".
export function brief(text, max = 300) {
  let s = String(text ?? '').split('\n').map(l => l.replace(/^\s*[-*•]\s+/, '').trim()).filter(Boolean).join(' · ').replace(/\s+/g, ' ').trim();
  s = s.replace(new RegExp(PR_RE.source + '(?:/[\\w-]+)*', 'g'), (_, n) => `PR #${n}`).replace(/(PR #(\d+)) \(PR #\2\)/g, '$1');
  if (s.length <= max) return s;
  const cut = Array.from(s).slice(0, max).join(''), end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
  return end > max * 0.4 ? cut.slice(0, end + 1).replace(/;$/, '…') : cut.replace(/\s+\S*$/, '') + '…';
}
// What a finished ticket came to, from what its worker already wrote: the tldr (written for the human) as the
// outcome and the result as the work; for failed or canceled, why. Returns up to two short lines, or [].
export function outcomeLines(t) {
  const state = t.to || t.state, tldr = brief(t.tldr, 280);
  const result = brief(String(t.result || '').replace(/^FAILED:\s*/, ''), tldr ? 300 : 420);
  if (state === 'done') {
    if (tldr && result && result !== tldr) return [`*Outcome:* ${esc(tldr)}`, `*Work:* ${esc(result)}`];
    return tldr || result ? [`*Outcome:* ${esc(tldr || result)}`] : [];
  }
  if (state === 'failed' || state === 'canceled') {
    const why = (state === 'failed' && result) || brief(t.note, 300) || tldr;
    return why ? [`*Why:* ${esc(why)}`] : [];
  }
  if (state === 'needs_you' && tldr) return [`*For you:* ${esc(tldr)}`];
  return [];
}
const withOutcome = c => [ticketLine({ ...c, state: c.to }), ...outcomeLines(c).map(l => `>${l}`), ...kidLines(c, { results: true })].join('\n');
// A thread update for the moves worth reporting; with allDone, `changes` is every ticket of the order, so the
// message sums up the whole order.
export function formatUpdates(changes, { allDone } = {}) {
  if (!allDone) return ['*Update*', ...grouped(changes, withOutcome)].join('\n');
  const n = {}; for (const c of changes) n[c.to] = (n[c.to] || 0) + 1;
  const counts = ['done', 'failed', 'canceled'].filter(s => n[s]).map(s => `${n[s]} ${s}`).join(', ');
  return [`*All done* :tada:${counts ? `  _${counts}_` : ''}`, ...grouped(changes, withOutcome)].join('\n');
}

// A deploy in an order's thread (CHITO-25): its own bold line with one emoji per state, so deploys stand out among
// the updates. groups: { deployed: [t], failed: [t], rolledback: [t] } (t: { key, project, title }); live: deployLive().
export const DEPLOY_HEAD = { deployed: '🚀 Deployed to mapcouch.com', failed: '⚠️ Deploy failed', rolledback: '↩️ Rolled back' };
const DEPLOY_REPO_URL = `https://github.com/${process.env.CHITO_DEPLOY_GH || 'wangtian24/mapcouch'}`;
export function formatDeploy(groups, live) {
  const sha = s => s ? `\`${String(s).slice(0, 7)}\`` : '';
  const release = [live.tag ? `<${DEPLOY_REPO_URL}/releases/tag/${live.tag.split('/').map(encodeURIComponent).join('/')}|${esc(live.tag)}>` : '', sha(live.sha)].filter(Boolean).join(' ');
  const ref = {
    deployed: release,
    failed: live.failed ? `run ${esc(live.failed.id)} on ${sha(live.failed.sha)}` : '',
    rolledback: release ? `production is back on ${release}` : '',
  };
  const tail = { failed: '_Not live yet; the next deploy tries again._', rolledback: '_No longer live; the next deploy brings it back._' };
  const out = [];
  for (const kind of ['deployed', 'failed', 'rolledback']) {
    const ts = groups[kind] || [];
    if (!ts.length) continue;
    if (out.length) out.push('');
    out.push(`*${DEPLOY_HEAD[kind]}*${ref[kind] ? `  ${ref[kind]}` : ''}`, ...ts.map(t => `• ${ticketLink(t.key, t.project)}  ${esc(t.title || '')}`.trimEnd()));
    if (tail[kind]) out.push(tail[kind]);
  }
  return out.join('\n');
}
