// The teams channel (CHITO-BOTS-17): where bots post briefs and updates, and where the owner talks back.
//   - `bot post "…"` (backlog/bin/posts.py) queues a row in bot_posts; chito sends it here as "*Growth head:* …" and
//     records its Slack ts (`bot outbox ID --ts TS`). Right away when bot post pokes POST /api/bots/posts/flush, else on
//     the next check.
//   - A reply in a bot post's thread goes to that bot's inbox (bot ask NAME - --from channel:slack:<thread ts>, the post
//     quoted), and its answer is posted back in the same thread; more replies continue the same inbox thread.
//   - A top-level message works like a work order addressed to a bot: "to growth: …" (lib/work-orders-bots.js
//     parsePrefix); without a prefix it goes to the Chief of Staff. Replies there keep talking to that bot; another
//     prefix switches bots.
// It shares the work orders' poll (lib/work-orders.js runNow calls teamsTick), token and allow list ("Only from");
// the channel is the work-orders setting teamsChannel (Settings → Work orders). One history call per check: threads
// are only fetched when Slack says they have a newer reply (latest_reply).
//   state  ~/.backlog/teams-channel.json  (cursor, threads and who they talk to, pending answers)
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { HOME } from './index.js';
import { esc, CHITO_URL } from './work-orders-slack.js';
import { projectKeys } from './backlog.js';
import { slackLinkify } from '../public/linkify.js';
import { parsePrefix, formatAsked, formatAnswer, askText, botDeps } from './work-orders-bots.js';

const STATE_FILE = process.env.CHITO_TC_STATE || path.join(HOME, '.backlog/teams-channel.json');
const BL = process.env.CHITO_BL || 'bl';
const TRACK_DAYS = 7;        // follow a thread this long after its last activity
const ASK_HOURS = 24;        // give up waiting for a bot's answer after this long
const MORE_MIN = 30;         // after a bot answered, watch this long for a second answer
const POST_TRIES = 3;        // a post that fails this many checks in a row is marked failed (bot outbox shows why)
const PERMANENT = /channel_not_found|not_in_channel|is_archived|msg_too_long|no_text|invalid_auth|account_inactive|token_revoked|missing_scope|restricted_action/;

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(v, null, 2)); fs.renameSync(t, f); };
const nowTs = () => (Date.now() / 1000).toFixed(6);
export function loadTeamsState() { return { channel: null, channelId: null, cursor: null, threads: {}, asks: [], sent: {}, tries: {}, ...readJson(STATE_FILE, {}) }; }
const saveState = st => writeJson(STATE_FILE, st);

const run = (args, input) => new Promise((resolve, reject) => {
  const child = execFile(BL, args, { env: { ...process.env, CLAUDE_CODE_SESSION_ID: '', BL_TICKET: '', BL_BOT: '', BL_AGENT: 'chito-teams-channel' }, maxBuffer: 16 << 20, timeout: 30000 },
    (err, stdout, stderr) => err ? reject(Object.assign(err, { message: String(stderr || err.message).trim().replace(/^bl: /, '').slice(0, 500) })) : resolve(String(stdout)));
  if (input != null) { child.stdin.on('error', () => {}); child.stdin.end(input); }
});
// Default deps over bl; tests pass fakes for any of them.
const BOT_DEPS = botDeps(run);
const DEFAULT_DEPS = {
  ...BOT_DEPS,
  outbox: async () => JSON.parse(await run(['bot', 'outbox', '--pending', '--json'])),
  projects: () => projectKeys(),
  recordPost: async (id, { ts, channel, error }) => run(['bot', 'outbox', String(id), ...(ts ? ['--ts', ts, '--channel', channel] : ['--error', error])]),
};

// "*Growth head:* …": the bot's title in bold, its words escaped so they can't ping the channel, with ticket keys
// (shorthand "-9" spelled out), PRs and arti pages as links to them (public/linkify.js; projects: the known project keys).
// A post of several lines (the morning brief) starts on the line after the title.
export const formatPost = (p, projects) => {
  const text = String(p.text || '').trim();
  return `*${esc(p.label || p.bot)}:*${text.includes('\n') ? '\n' : ' '}${slackLinkify(text, { base: CHITO_URL, projects })}`;
};
// What the bot gets for a reply in its post's thread: the post, then the reply.
export function replyText(post, text, files) {
  const body = askText(text, files);
  return post ? `A reply in Slack (#mapcouch-teams) to your post:\n> ${String(post).split('\n').join('\n> ')}\n\n${body}` : body;
}

const fromAllowed = (m, me, allowed) => (!m.subtype || m.subtype === 'file_share') && !m.bot_id && m.user && m.user !== me && allowed.includes(m.user) && ((m.text || '').trim() || m.files?.length);

let chain = Promise.resolve();   // a flush and a check never run at the same time (both send posts)
const serial = fn => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

async function channelOf(settings, slack, st) {
  if (st.channel !== settings.teamsChannel || !st.channelId) {
    st.channelId = await slack.resolve(settings.teamsChannel);
    st.channel = settings.teamsChannel; st.cursor = nowTs(); st.threads = {};
    saveState(st);
  }
  return st.channelId;
}

// Send queued bot posts. Returns how many went out. A post that went out is remembered in state.sent before its ts is
// recorded, so a failed record is retried, never posted twice; a failed send stays queued for POST_TRIES checks
// (rate limits, network) unless Slack's error is permanent.
async function flushOutbox(slack, ch, st, deps) {
  let n = 0;
  const rows = await deps.outbox();
  let projects = null;
  const keys = async () => (projects ||= await Promise.resolve().then(deps.projects).catch(() => []) || []);
  for (const p of Array.isArray(rows) ? rows : []) {
    let ts = st.sent[p.id];
    let dest = ch;   // bot post --to CHANNEL: another channel (no thread follow-up there)
    if (p.target) {
      try { dest = await slack.resolve(p.target); }
      catch (e) {   // no such channel / not a member: give up now; anything else (rate limit, network) waits like a failed send
        console.error('[chito] teams channel: post', p.id, e.message);
        const tries = st.tries[p.id] = (st.tries[p.id] || 0) + 1;
        if (tries >= POST_TRIES || PERMANENT.test(e.message) || /no channel #|not in #/.test(e.message)) {
          await deps.recordPost(p.id, { error: `channel ${p.target}: ${e.message}`.slice(0, 300) }).then(() => { delete st.tries[p.id]; }).catch(() => {});
        }
        saveState(st);
        continue;
      }
    }
    if (!ts) {
      try { ts = await slack.post(dest, p.thread_ts || undefined, formatPost(p, await keys())); }
      catch (e) {
        const tries = st.tries[p.id] = (st.tries[p.id] || 0) + 1;
        console.error('[chito] teams channel: post', p.id, e.message);
        if (tries >= POST_TRIES || PERMANENT.test(e.message)) {
          await deps.recordPost(p.id, { error: e.message.slice(0, 300) }).then(() => { delete st.tries[p.id]; }).catch(() => {});
        }
        saveState(st);
        continue;
      }
      st.sent[p.id] = ts; delete st.tries[p.id];
      if (dest === ch) {   // threads are followed in the teams channel only
        const root = p.thread_ts || ts;
        const t = st.threads[root] ||= { bot: p.bot, inbox: null, text: p.text, last: ts, activeAt: null, seen: [] };
        t.activeAt = new Date().toISOString();
      }
      saveState(st);
      n++;
    }
    try { await deps.recordPost(p.id, { ts, channel: dest }); delete st.sent[p.id]; saveState(st); }
    catch (e) { console.error('[chito] teams channel: record post', p.id, e.message); }
  }
  return n;
}

// settings: the work-orders settings (teamsChannel, users); slack: a client. Returns a summary, or null when off.
export function teamsTick(settings, slack, deps = {}) {
  if (!settings.teamsChannel) return Promise.resolve(null);
  return serial(() => tick(settings, slack, { ...DEFAULT_DEPS, ...deps }));
}
// POST /api/bots/posts/flush: just the outbox.
export function flushPosts(settings, slack, deps = {}) {
  if (!settings.teamsChannel) return Promise.resolve({ posted: 0, off: true });
  return serial(async () => {
    const d = { ...DEFAULT_DEPS, ...deps }, st = loadTeamsState();
    const ch = await channelOf(settings, slack, st);
    return { posted: await flushOutbox(slack, ch, st, d) };
  });
}

async function tick(settings, slack, deps) {
  const summary = { posts: 0, orders: 0, followups: 0, answers: 0, waiting: 0 };
  const allowed = settings.users ? settings.users.split(',') : [];
  const st = loadTeamsState();
  const me = await slack.me();
  const ch = await channelOf(settings, slack, st);

  // 1. Queued bot posts.
  summary.posts = await flushOutbox(slack, ch, st, deps).catch(e => { console.error('[chito] teams channel: outbox', e.message); return 0; });

  let botsP = null;
  const bots = () => (botsP ||= deps.bots().catch(e => { console.error('[chito] teams channel: bots', e.message); return { rows: [], routes: new Map() }; }));
  const cosRoute = routes => [...routes.values()].find(r => r.role === 'cos' && !r.viaTeam) || null;

  // A message from the owner, to a bot: into its inbox (the thread's conversation when it is the same bot).
  const toBot = async (root, msg, route, text, { first = false } = {}) => {
    const t = st.threads[root];
    try {
      const same = t.bot === route.name && t.inbox;
      const body = t.text && !same ? replyText(t.text, text, []) : askText(text, []);
      const r = await deps.botAsk(route.name, body, { from: `channel:slack:${root}`, thread: same ? t.inbox : null });
      if (!same) { t.bot = route.name; t.inbox = r.thread ?? r.id; }
      st.asks.push({ id: r.id, bot: route.name, threadTs: root, msgTs: msg.ts, at: new Date().toISOString(), posted: 0, answeredAt: null });
      t.seen.push(msg.ts); t.activeAt = new Date().toISOString();
      saveState(st);
      await slack.react(ch, msg.ts, 'eyes').catch(() => {});
      if (first) await slack.post(ch, root, formatAsked(route, { viaTeam: route.viaTeam || null })).catch(() => {});
    } catch (e) {
      t.seen.push(msg.ts); t.activeAt = new Date().toISOString(); saveState(st);
      await slack.react(ch, msg.ts, 'x').catch(() => {});
      await slack.post(ch, root, `*Couldn't ask ${esc(route.name)}.* ${esc(e.message.slice(0, 300))}\n_Reply in this thread to try again._`).catch(() => {});
    }
  };

  // 2. One history call: new top-level messages, and the threads with a reply newer than we've read.
  const cutoff = Date.now() - TRACK_DAYS * 864e5;
  // back to the oldest thread still followed (a thread stays followed while it is active, whatever its root's age)
  const oldest = Math.min(Number(st.cursor), cutoff / 1000, ...Object.keys(st.threads).map(Number).filter(Number.isFinite)).toFixed(6);
  const hist = (await slack.history(ch, oldest)).sort((a, b) => Number(a.ts) - Number(b.ts));
  for (const m of hist) {
    if (Number(m.ts) <= Number(st.cursor) || (m.thread_ts && m.thread_ts !== m.ts)) continue;
    st.cursor = m.ts;
    if (!fromAllowed(m, me, allowed) || st.threads[m.ts]) { saveState(st); continue; }
    const { routes } = await bots();
    const pre = parsePrefix(m.text, routes);
    const route = pre ? pre.route : cosRoute(routes);
    st.threads[m.ts] = { bot: null, inbox: null, text: null, last: m.ts, activeAt: new Date().toISOString(), seen: [m.ts] };
    if (!route) { saveState(st); await slack.post(ch, m.ts, '_No bots yet (`bot ls`); nobody here to answer._').catch(() => {}); continue; }
    await toBot(m.ts, m, route, pre ? pre.rest : m.text || '', { first: true });
    summary.orders++;
  }
  saveState(st);
  for (const m of hist) {
    const t = st.threads[m.ts];
    if (!t || !m.latest_reply || Number(m.latest_reply) <= Number(t.last)) continue;
    try {
      const msgs = (await slack.replies(ch, m.ts)).filter(Boolean).sort((a, b) => Number(a.ts) - Number(b.ts));
      for (const r of msgs) {
        if (r.ts === m.ts || t.seen.includes(r.ts) || !fromAllowed(r, me, allowed)) continue;
        const { routes } = await bots();
        const pre = parsePrefix(r.text, routes);
        const route = pre ? pre.route : routes.get(t.bot) || (t.bot ? { name: t.bot, role: null, team: null } : cosRoute(routes));
        if (!route) continue;
        await toBot(m.ts, r, route, pre ? pre.rest : r.text || '', { first: !!pre && pre.route.name !== t.bot });
        summary.followups++;
      }
      t.last = m.latest_reply;
      saveState(st);
    } catch (e) { console.error('[chito] teams channel: thread', m.ts, e.message); }
  }
  // forget threads quiet for TRACK_DAYS
  for (const [k, t] of Object.entries(st.threads)) if (new Date(t.activeAt || 0).getTime() < cutoff && Number(k) * 1000 < cutoff) delete st.threads[k];

  // 3. Answers from bots, into their threads (a second answer, after the bot asked another bot, is appended).
  const keep = [];
  for (const a of st.asks) {
    try {
      const row = await deps.botAnswer(a.id);
      const text = row?.answer || '';
      if (text.length > a.posted) {
        await slack.post(ch, a.threadTs, formatAnswer(a.bot, text.slice(a.posted), a.posted > 0));
        if (!a.posted) { await slack.unreact(ch, a.msgTs, 'eyes').catch(() => {}); await slack.react(ch, a.msgTs, 'white_check_mark').catch(() => {}); }
        a.posted = text.length; a.answeredAt ||= new Date().toISOString();
        if (st.threads[a.threadTs]) st.threads[a.threadTs].activeAt = a.answeredAt;
        summary.answers++;
      }
      if (a.answeredAt) { if (Date.now() - new Date(a.answeredAt) < MORE_MIN * 60e3) keep.push(a); continue; }
      if (!row) continue;
      if (Date.now() - new Date(a.at) > ASK_HOURS * 36e5) { await slack.post(ch, a.threadTs, `_No answer from *${esc(a.bot)}* after ${ASK_HOURS} hours; I stopped waiting. \`bot inbox ${esc(a.bot)}\` shows it._`); continue; }
    } catch (e) { console.error('[chito] teams channel: answer', a.id, e.message); }
    keep.push(a);
  }
  st.asks = keep; summary.waiting = keep.filter(a => !a.answeredAt).length;
  saveState(st);
  return summary;
}
