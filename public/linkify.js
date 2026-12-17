// Links in bot text (CHITO-21): ticket keys, shorthand runs of them and raw URLs become real links, in code rather than
// trusted to the model. One tokenizer, two renderers: Slack mrkdwn for the teams channel (lib/teams-channel.js
// formatPost) and Markdown for chito's copy of the morning brief (public/brief.js). Shared by the server and the
// browser, so its only import is its sibling public/arti-url.js (arti links open the full view, CHITO-51).
//
//   MC-GROWTH-52                      → the ticket's chito page
//   MC-GROWTH-52/-27, MC-PAYMENT-1/3  → each one in full (MC-GROWTH-52, MC-GROWTH-27), separated by ", "
//   MC-GROWTH-5, -9 and -16           → "-N" after a key on the same line is that project's ticket N
//   https://github.com/o/r/pull/12    → "PR #12" (repo#12 off the default repo); arti pages by their slug
//   <url|label>, [label](url)         → kept as written (not linked twice); `code` is left alone
// projects: the known project keys; when given, a key-shaped word of another prefix (UTF-8, GPT-4) stays text.

// (the lookahead keeps a long run of "A-A-A-…" from backtracking: only words that end in -digits are tried)
const KEY = String.raw`(?=[A-Z0-9-]*-\d)[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*`;
const SPLIT = /(`[^`\n]{1,300}`|<[^<>\n]{1,500}>|\[[^\]\n]{1,200}\]\([^)\s]+\)|https?:\/\/[^\s<>()]+)/;
// a full key | "/N" or " / -N" chained right after one | ", -N" / " and -N" / " or -N" after a key earlier on the line
// (a bare " -4" is a number, not a ticket: "signups -4 this week")
const KEYS = new RegExp(String.raw`\b(${KEY})-(\d+)\b|(\/-?|[ \t]*\/[ \t]*-)(\d+)\b(?!\.\d)|((?:,|\band|\bor)[ \t]+)-(\d+)\b(?![%.,]\d|%)`, 'g');

import { artiFull } from './arti-url.js';

const projectOf = key => key.replace(/-\d+$/, '');
const decode = s => { try { return decodeURIComponent(s); } catch { return s; } };

// A raw URL's name: PR #12 (repo#12), an arti page's slug, else the host and the start of the path.
export function urlLabel(url) {
  let u;
  try { u = new URL(url); } catch { return url; }
  const pr = u.hostname === 'github.com' && u.pathname.match(/^\/[^/]+\/([^/]+)\/(pull|issues)\/(\d+)/);
  if (pr) return `${pr[2] === 'pull' ? 'PR' : 'issue'} ${pr[1]}#${pr[3]}`;
  if (/^arti\./.test(u.hostname)) {
    const slug = decode(u.pathname.split('/').filter(Boolean).pop() || '');
    return slug ? `arti: ${slug}` : 'arti';
  }
  const chito = u.pathname.match(/^\/projects\/([^/]+)(?:\/([^/]+))?\/?$/);   // a chito project or ticket page
  if (chito) return decode(chito[2] || chito[1]);
  const p = decode(u.pathname.replace(/\/$/, ''));
  return u.hostname.replace(/^www\./, '') + (p.length > 24 ? p.slice(0, 22) + '…' : p);
}

// Trailing punctuation (and *bold* / _italic_ marks) belongs to the sentence, not the URL.
function trimUrl(url) {
  const m = url.match(/[.,;:!?'"*_~\]]+$/);
  return m ? [url.slice(0, -m[0].length), m[0]] : [url, ''];
}

// Tokens: {t:'text', s} | {t:'code', s} | {t:'key', key} | {t:'link', url, label, raw}
export function tokenize(text, { projects } = {}) {
  // no list: any key shape links; a list (even an empty one, when the lookup failed): only its projects
  const known = projects && (projects instanceof Set ? projects : new Set(projects));
  const ok = p => !known || known.has(p);
  const out = [];
  const pushText = s => { if (!s) return; const l = out[out.length - 1]; if (l?.t === 'text') l.s += s; else out.push({ t: 'text', s }); };
  let line = null;   // the project of the last key on this line, for "-N" shorthand
  let chainEnd = -1; // where the last key (or chained "/N") ended, in the current text part
  const keysIn = s => {
    let at = 0;
    chainEnd = -1;
    KEYS.lastIndex = 0;
    for (let m; (m = KEYS.exec(s));) {
      if (s.slice(at, m.index).includes('\n')) line = null;
      if (m[1] != null) {
        if (!ok(m[1])) continue;
        pushText(s.slice(at, m.index));
        out.push({ t: 'key', key: `${m[1]}-${m[2]}` });
        line = m[1]; at = chainEnd = m.index + m[0].length;
      } else if (m[3] != null) {
        if (!line || m.index !== chainEnd) { KEYS.lastIndex = m.index + 1; continue; }
        pushText(s.slice(at, m.index) + ', ');
        out.push({ t: 'key', key: `${line}-${m[4]}` });
        at = chainEnd = m.index + m[0].length;
      } else {
        if (!line) continue;
        pushText(s.slice(at, m.index) + m[5]);
        out.push({ t: 'key', key: `${line}-${m[6]}` });
        at = chainEnd = m.index + m[0].length;
      }
    }
    if (s.slice(at).includes('\n')) line = null;
    pushText(s.slice(at));
  };
  const parts = String(text ?? '').split(SPLIT);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (i % 2 === 0) { keysIn(p); continue; }
    if (p[0] === '`') { out.push({ t: 'code', s: p }); continue; }
    if (p[0] === '<') {
      const m = p.match(/^<(https?:\/\/[^|>]+)(?:\|([^>]*))?>$/);
      if (m) { out.push({ t: 'link', url: artiFull(m[1]), label: m[2] || urlLabel(m[1]) }); continue; }
      keysIn(p); continue;   // <!channel>, <@U…>, "a <b> c": text (escaped on the way out)
    }
    if (p[0] === '[') {
      const m = p.match(/^\[([^\]]+)\]\((\S+)\)$/);
      if (m && /^(https?:\/\/|\/(?!\/))/.test(m[2])) { out.push({ t: 'link', url: artiFull(m[2]), label: m[1] }); continue; }
      keysIn(p); continue;
    }
    const [url, tail] = trimUrl(p);
    out.push({ t: 'link', url: artiFull(url), label: urlLabel(url) });
    if (tail) pushText(tail);
  }
  return out;
}

export const ticketPath = key => `/projects/${encodeURIComponent(projectOf(key))}/${encodeURIComponent(key)}`;
const slackEsc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const slackLabel = s => slackEsc(String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')).replace(/\|/g, '¦');

// Slack mrkdwn: everything escaped (no pings, no forged links) except the links made here.
export function slackLinkify(text, { base = 'http://localhost:8791', projects } = {}) {
  const b = base.replace(/\/$/, '');
  return tokenize(text, { projects }).map(x =>
    x.t === 'key' ? `<${b}${ticketPath(x.key)}|${x.key}>`
      : x.t === 'link' ? `<${x.url.startsWith('/') ? b + x.url : x.url.replace(/[<>|\s]/g, encodeURIComponent)}|${slackLabel(x.label)}>`
        : slackEsc(x.s)).join('');
}

// Markdown for chito: keys link to their ticket pages (relative, so the app can route them in place).
const mdLabel = s => String(s).replace(/([\[\]\\])/g, '\\$1').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function mdLinkify(text, { projects } = {}) {
  return tokenize(text, { projects }).map(x =>
    x.t === 'key' ? `[${x.key}](${ticketPath(x.key)})`
      : x.t === 'link' ? `[${mdLabel(x.label)}](${x.url.replace(/[()\s]/g, encodeURIComponent)})`
        : x.s).join('');
}
