// Mapcouch PR feed: every merged PR on wangtian24/mapcouch gets one post in Slack #mapcouch-prs, as tsuki.
// It doesn't depend on deploys (#mapcouch-ops carries deploys and prod issues only). Every 5 minutes one
// `gh pr list --state merged` call (through gh-mapcouch when it's there, so the shared gh budget isn't touched)
// and one post per new merge, oldest first. Each PR is posted once: the posted numbers are kept in
// ~/.local/state/chito/pr-feed.json. On the first run it starts from now and doesn't post old merges. A post that
// fails (tsuki not in the channel yet, Slack down) is retried on the next tick.
//   CHITO_PR_FEED=0 turns it off; CHITO_PR_FEED_CHANNEL picks another channel; CHITO_PR_FEED_DRY=1 logs instead of posting.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REPO = 'wangtian24/mapcouch';
export const CHANNEL = process.env.CHITO_PR_FEED_CHANNEL || 'C0CS4S2SFQU';   // #mapcouch-prs
const STATE_FILE = process.env.CHITO_PR_FEED_STATE || path.join(os.homedir(), '.local', 'state', 'chito', 'pr-feed.json');
const GH_MAPCOUCH = path.join(os.homedir(), '.claude', 'skills', 'mapcouch-deploy', 'bin', 'gh-mapcouch');
const EVERY_MS = 5 * 60e3;
const MAX_PER_TICK = 10;
const KEEP = 500;   // posted numbers remembered

const status = { lastTick: null, lastError: null, posted: 0, pending: 0 };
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
// Merged since the cutoff, by merge time (a plain --state merged list is in creation order and can miss a long-open PR);
// the cutoff is at most 3 days back, so a long downtime catches up on that much.
function listMerged(since) {
  const bin = fs.existsSync(GH_MAPCOUCH) ? GH_MAPCOUCH : 'gh';
  const from = new Date(Math.max(Date.parse(since) || 0, Date.now() - 3 * 864e5)).toISOString().replace(/\.\d+Z$/, 'Z');
  return new Promise((ok, fail) => execFile(bin, ['pr', 'list', '--repo', REPO, '--state', 'merged', '--limit', '100', '--search', `merged:>=${from}`,
    '--json', 'number,title,url,mergedAt,body'], { timeout: 60e3, maxBuffer: 8 << 20 }, (err, out) => {
    if (err) return fail(new Error(String(err.message).split('\n')[0]));
    try { ok(JSON.parse(out)); } catch (e) { fail(e); }
  }));
}
function token() {
  if (process.env.TSUKI_SLACK_BOT_USER_TOKEN) return process.env.TSUKI_SLACK_BOT_USER_TOKEN;
  try {
    for (const line of fs.readFileSync(path.join(os.homedir(), '.extra_secrets'), 'utf8').split('\n')) {
      const m = line.trim().match(/^(?:export )?TSUKI_SLACK_BOT_USER_TOKEN=(.*)$/);
      if (m) return m[1].trim().replace(/^["']|["']$/g, '');
    }
  } catch { }
  return '';
}
async function postSlack(text) {
  if (process.env.CHITO_PR_FEED_DRY === '1') { console.log(`[pr-feed] (dry) ${text.split('\n')[0]}`); return; }
  const tok = token();
  if (!tok) throw new Error('no Slack token (TSUKI_SLACK_BOT_USER_TOKEN in ~/.extra_secrets)');
  const r = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${tok}` },
    body: JSON.stringify({ channel: CHANNEL, text, unfurl_links: false, unfurl_media: false }),
    signal: AbortSignal.timeout(20e3),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`Slack: ${j.error || r.status}${j.error === 'not_in_channel' ? ' (invite @tsuki to #mapcouch-prs)' : ''}`);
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
    const todo = pending(await list(state.since), state);
    status.pending = todo.length;
    for (const pr of todo.slice(0, MAX_PER_TICK)) {
      await post(formatPost(pr));
      state.posted.push(pr.number); status.posted++; status.pending--;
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
