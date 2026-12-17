// Mapcouch PR feed: every merged PR on wangtian24/mapcouch gets one post in Slack #mapcouch-prs, as tsuki.
// It doesn't depend on deploys (#mapcouch-ops carries deploys and prod issues only). Every 5 minutes one
// `gh pr list --state merged` call (through gh-mapcouch when it's there, so the shared gh budget isn't touched)
// and one post per new merge, oldest first. Each PR is posted once: the posted numbers are kept in
// ~/.local/state/chito/pr-feed.json. On the first run it starts from now and doesn't post old merges. A post that
// fails (Slack down) is retried on the next tick. If tsuki isn't in the channel, the post goes out as the mapcouch bot
// (a member) instead (CHITO-32: tsuki was never invited, so nothing was posted for a day). After a restart or downtime
// it catches up on up to 14 days of merges, all pages of them. A merge still not posted 15 minutes on is logged
// ("[pr-feed] OVERDUE ...") and listed under overdue in /api/pr-feed.
//   CHITO_PR_FEED=0 turns it off; CHITO_PR_FEED_CHANNEL picks another channel; CHITO_PR_FEED_DRY=1 logs instead of posting.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { artiFullText } from '../public/arti-url.js';

export const REPO = 'wangtian24/mapcouch';
export const CHANNEL = process.env.CHITO_PR_FEED_CHANNEL || 'C0CS4S2SFQU';   // #mapcouch-prs
const STATE_FILE = process.env.CHITO_PR_FEED_STATE || path.join(os.homedir(), '.local', 'state', 'chito', 'pr-feed.json');
const GH_MAPCOUCH = path.join(os.homedir(), '.claude', 'skills', 'mapcouch-deploy', 'bin', 'gh-mapcouch');
const EVERY_MS = 5 * 60e3;
const MAX_PER_TICK = 10;
const KEEP = 2000;   // posted numbers remembered
const CATCH_UP_DAYS = 14;   // how far back a restart after downtime still catches up
export const OVERDUE_MS = 15 * 60e3;   // a merge not posted this long after merging is flagged

const status = { lastTick: null, lastError: null, posted: 0, pending: 0, overdue: [], postedAs: null };
export const prFeedStatus = () => ({ ...status, channel: CHANNEL });

// ---- pure parts ----
const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
// The line people see in "What's new": the body's **Release note:** (none = dev-only), else the start of **After this PR:**.
export function releaseNote(body) {
  const b = String(body || '');
  const rn = b.match(/^\s*\*\*Release note:\*\*\s*(.+)/im);   // at a line's start only, like mapcouch's noteFromBody
  if (rn) { const t = rn[1].trim(); return /^none\b/i.test(t) ? '' : t; }
  const ap = b.match(/\*\*After this PR:\*\*\s*([\s\S]*?)(?:\n\s*\n|\n(?=DB:)|$)/i);
  return ap ? ap[1].replace(/\s*\n\s*/g, ' ').trim() : '';
}
export function dbLine(body) {
  const m = String(body || '').match(/^\s*(?:\*\*)?DB:(?:\*\*)?\s*(.+)$/im);
  const t = m ? m[1].replace(/`/g, '').trim() : '';
  return /^none\b/i.test(t) ? '' : t;
}
export function formatPost(pr) {
  const lines = [`:twisted_rightwards_arrows: Merged <${pr.url}|#${pr.number}> ${esc(pr.title)}`];
  const db = dbLine(pr.body); if (db) lines.push(`DB: ${esc(clip(db, 200))}`);
  const note = releaseNote(pr.body); if (note) lines.push(`> ${esc(clip(note, 400))}`);
  return lines.join('\n');
}
// The merges to post now, oldest first: merged after the start, not posted yet.
export function pending(prs, state) {
  const done = new Set(state.posted || []);
  return prs.filter(p => p.mergedAt && p.mergedAt >= state.since && !done.has(p.number))
    .sort((a, b) => (a.mergedAt < b.mergedAt ? -1 : 1));
}

// Merges still not posted OVERDUE_MS after they merged (the health check).
export function overdue(todo, now = Date.now()) {
  return todo.filter(p => now - Date.parse(p.mergedAt) > OVERDUE_MS)
    .map(p => ({ number: p.number, mergedAt: p.mergedAt, minutes: Math.round((now - Date.parse(p.mergedAt)) / 60e3) }));
}

// ---- state ----
export function loadState(file = STATE_FILE, now = new Date()) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (s && typeof s.since === 'string' && Array.isArray(s.posted)) return s;
  } catch { }
  return { since: now.toISOString().replace(/\.\d+Z$/, 'Z'), posted: [] };
}
export function saveState(s, file = STATE_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ since: s.since, posted: s.posted.slice(-KEEP) }, null, 1));
  fs.renameSync(tmp, file);
}

// ---- I/O ----
// Merged since the cutoff, by merge time (a plain --state merged list is in creation order and can miss a long-open PR).
// The cutoff is the start, at most CATCH_UP_DAYS back, so a restart or downtime catches up on everything not posted. gh pages through all of them (the old --limit 100 would drop merges on a busy day).
export function listFrom(state, now = Date.now()) {
  const floor = now - CATCH_UP_DAYS * 864e5;
  return new Date(Math.max(Date.parse(state.since) || 0, floor)).toISOString().replace(/\.\d+Z$/, 'Z');
}
function listMerged(state) {
  const bin = fs.existsSync(GH_MAPCOUCH) ? GH_MAPCOUCH : 'gh';
  const from = listFrom(state);
  return new Promise((ok, fail) => execFile(bin, ['pr', 'list', '--repo', REPO, '--state', 'merged', '--limit', '1000', '--search', `merged:>=${from}`,
    '--json', 'number,title,url,mergedAt,body'], { timeout: 60e3, maxBuffer: 8 << 20 }, (err, out) => {
    if (err) return fail(new Error(String(err.message).split('\n')[0]));
    try { ok(JSON.parse(out)); } catch (e) { fail(e); }
  }));
}
function token(name) {
  if (process.env[name]) return process.env[name];
  try {
    for (const line of fs.readFileSync(path.join(os.homedir(), '.extra_secrets'), 'utf8').split('\n')) {
      const m = line.trim().match(/^(?:export )?([A-Z_]+)=(.*)$/);
      if (m && m[1] === name) return m[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch { }
  return '';
}
// Posters in order: tsuki, then the mapcouch bot when tsuki can't post in the channel.
const POSTERS = ['TSUKI_SLACK_BOT_USER_TOKEN', 'SLACK_MAPCOUCH_BOT_USER_TOKEN'];
const NOT_MEMBER = new Set(['not_in_channel', 'channel_not_found', 'is_archived', 'restricted_action']);
async function slackPost(tok, text) {
  const r = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${tok}` },
    body: JSON.stringify({ channel: CHANNEL, text: artiFullText(text), unfurl_links: false, unfurl_media: false }),
    signal: AbortSignal.timeout(20e3),
  });
  return r.json().catch(() => ({ ok: false, error: String(r.status) }));
}
// send(token, text) → Slack's reply; for tests. Falls through to the next poster only when this one isn't in the
// channel (anything else, e.g. Slack down, is thrown and retried next tick, so nothing posts twice).
export async function postSlack(text, { send = slackPost, tokens = POSTERS.map(n => [n, token(n)]) } = {}) {
  if (process.env.CHITO_PR_FEED_DRY === '1' && send === slackPost) { console.log(`[pr-feed] (dry) ${text.split('\n')[0]}`); return; }
  let last = 'no Slack token (TSUKI_SLACK_BOT_USER_TOKEN in ~/.extra_secrets)';
  for (const [name, tok] of tokens) {
    if (!tok) continue;
    const j = await send(tok, text);
    if (j.ok) { status.postedAs = name; return; }
    last = `${j.error}${j.error === 'not_in_channel' ? ` (${name} isn't in #mapcouch-prs)` : ''}`;
    if (!NOT_MEMBER.has(j.error)) break;
  }
  throw new Error(`Slack: ${last}`);
}

// One pass, never two at once. deps are for tests: { list, post, load, save }. A dry run never writes the state.
let running = false;
export async function tick(deps = {}) {
  if (running) return null;
  running = true;
  try { return await tickOnce(deps); } finally { running = false; }
}
async function tickOnce(deps) {
  const dry = !deps.post && process.env.CHITO_PR_FEED_DRY === '1';
  const { list = listMerged, post = postSlack, load = loadState } = deps;
  const save = dry ? () => {} : deps.save || saveState;
  const state = load();
  save(state);   // the first cutoff is kept even when the first GitHub call fails
  status.lastTick = new Date().toISOString();
  try {
    const todo = pending(await list(state), state);
    status.pending = todo.length;
    const late = overdue(todo);
    const fresh = late.filter(o => !status.overdue.some(x => x.number === o.number));   // logged once each
    if (fresh.length) console.error(`[pr-feed] OVERDUE: ${fresh.length} merge(s) not posted 15+ min after merging: ${fresh.slice(0, 20).map(o => `#${o.number} (${o.minutes} min)`).join(', ')}${fresh.length > 20 ? ', …' : ''}`);
    status.overdue = late;
    for (const pr of todo.slice(0, MAX_PER_TICK)) {
      await post(formatPost(pr));
      state.posted.push(pr.number); status.posted++; status.pending--;
      status.overdue = status.overdue.filter(o => o.number !== pr.number);
      save(state);
    }
    save(state);
    status.lastError = null;
  } catch (e) {
    if (status.lastError !== e.message) console.error(`[pr-feed] ${e.message}`);
    status.lastError = e.message;
  }
  return state;
}

export function startPrFeed() {
  if (process.env.CHITO_PR_FEED === '0') return;
  setTimeout(() => tick(), 20e3);   // after the server has warmed up
  setInterval(() => tick(), EVERY_MS);
}
