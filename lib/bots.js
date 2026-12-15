// Bots in chito (design §4, §7): the Org page's cards (You → Chief of Staff → team heads), a bot's chat pane (its
// current session's conversation, the session chain with handoff notes) and the ways in: send a message, open in a terminal.
// Bot data comes from `bl bot ls|show --json` (backlog/bin/bots.py); conversations from the session transcripts.
//
// Sending (POST /api/bots/NAME/send), by who holds the bot's current session:
//   - a live terminal, mid-turn: queue it with `bl msg send` (the bl hook hands it over on the next tool call or when
//     the turn ends; the bot answers with `bl msg reply`, shown under the thread);
//   - a live terminal, idle: type it into that terminal (iTerm), so it answers now, in its transcript;
//   - a headless run (a chat turn, a roll, a start), or chito's own run in flight: the chat queue (lib/chat-queue.js,
//     CHITO-45) keeps it and sends it as the next turn; with steer it goes into the running turn (bl's hook) instead;
//   - nobody: a background `bl bot chat NAME`, chito's background send, run as the bot (its home, its permission
//     flags, its one-run claim; it starts a seeded session first when there is none). The pane polls the transcript.
// Open in terminal focuses the terminal already holding the session, else opens `bl bot open NAME` in a new one.
import fs from 'node:fs';
import { costOf, addApiUsage, emptyUsage } from './pricing.js';
import { keepFresh } from './fresh.js';

export const BOT_NAME_RE = /^[a-z][a-z0-9-]{0,30}$/;
const CLAIM_MS = 16 * 60e3;   // bots.py: a 'thinking' claim older than START_TIMEOUT (15 min) + 1 is stale
const ITEMS_MAX = 200;        // the chat pane shows the tail of a long session

const parse = (s, what) => { try { return JSON.parse(s); } catch { throw new Error(`bl ${what}: not JSON`); } };
const isoMs = s => { const t = Date.parse(s && !/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s + 'Z' : s); return Number.isFinite(t) ? t : 0; };

// asleep | thinking | terminal. A fresh 'thinking' claim, chito's own run, or a live process with no terminal (a
// headless turn) is thinking; a live process in a terminal is terminal (it holds the bot, as the design says).
export function botStatus(bot, { live = null, tty = null, running = false, now = Date.now() } = {}) {
  if (running) return 'thinking';
  if (bot.status === 'thinking' && now - isoMs(bot.updated) < CLAIM_MS) return 'thinking';
  if (live) return tty ? 'terminal' : 'thinking';
  return 'asleep';
}

// Spend since `sinceMs` in one transcript: each assistant message's usage once (a message is written once per content
// block, all with the same id), priced like the Stats page (lib/pricing.js, nominal list prices). A transcript only
// grows, so each file is read once and then only its new lines (CHITO-23: the CoS's transcript is tens of MB and the
// Org page asks every 10 s); a file that shrank or changed its first bytes is read again from the top.
const spendCache = new Map();
const HEAD = 256;
function readRange(fd, pos, len) { const b = Buffer.alloc(len); const n = fs.readSync(fd, b, 0, len, pos); return n < len ? b.subarray(0, n) : b; }
export function transcriptSpend(file, sinceMs) {
  let st; try { st = fs.statSync(file); } catch { return 0; }
  if (st.mtimeMs < sinceMs) return 0;
  const key = `${file}|${sinceMs}`;
  let c = spendCache.get(key);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.cost;
  let fd; try { fd = fs.openSync(file, 'r'); } catch { return 0; }
  try {
    if (c && (st.size < c.offset || !readRange(fd, 0, Math.min(HEAD, c.offset)).equals(c.head))) c = null;
    if (!c) c = { offset: 0, head: null, usage: {}, seen: new Set(), cost: 0 };
    const chunk = readRange(fd, c.offset, st.size - c.offset);
    const end = chunk.lastIndexOf(10) + 1;   // whole lines only; a line still being written waits for the next call
    for (const line of chunk.subarray(0, end).toString('utf8').split('\n')) {
      if (!line.includes('"usage"')) continue;
      let d; try { d = JSON.parse(line); } catch { continue; }
      const m = d.type === 'assistant' && d.message;
      if (!m?.usage || !m.model || m.model === '<synthetic>' || isoMs(d.timestamp) < sinceMs) continue;
      if (m.id) { if (c.seen.has(m.id)) continue; c.seen.add(m.id); }
      addApiUsage(c.usage[m.model] || (c.usage[m.model] = emptyUsage()), m.usage);
    }
    c.offset += end;
    if (!c.head || c.head.length < HEAD) c.head = readRange(fd, 0, Math.min(HEAD, c.offset));
    c.mtimeMs = st.mtimeMs; c.size = st.size;
    c.cost = costOf(c.usage).cost;
  } catch { return 0; } finally { fs.closeSync(fd); }
  if (spendCache.size > 500) spendCache.clear();
  spendCache.set(key, c);
  return c.cost;
}
export const startOfToday = (now = new Date()) => new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

// deps (from server.js): run (bl), liveSessions, liveTty, getMeta, loadTranscript, sessionMessages, teamsList, inboxUnread,
// bgRuns, startBackground, focusExisting, openInTerminal, bl (path), blEnv (BL_HOME/BL_DB to pass on), bgEnv.
// chito's run slot for a bot: one per bot, whatever its session (the session viewer's send defers to sendToBot for bot sessions).
const runKey = bot => `bot-${bot.name}`;
const sending = new Set();   // bots with a send being decided right now (taken before any await)
const lastErrors = new Map();   // bot name -> { at, text } from its last failed background chat
// The card's error: chito's last failed send, else bl's meta.account_error (a session from another Claude account that
// can't resume here, CHITO-28: stays until a turn succeeds or the owner sets bot_account_switch), whichever is newer.
export function botError(b) {
  let acct = null;
  try { const m = typeof b.meta === 'string' ? JSON.parse(b.meta || '{}') : b.meta || {}; acct = m.account_error || null; } catch {}
  const mine = lastErrors.get(b.name) || null;
  if (acct?.text && !(mine && mine.at > (acct.at || ''))) return { at: acct.at || null, text: acct.text, kind: 'account' };
  return mine;
}

async function liveOf(deps, sid) {
  const live = sid ? deps.liveSessions().get(sid) || null : null;
  const tty = live ? await deps.liveTty(live.pid) : null;
  return { live, tty };
}

async function sessionChain(deps, name) {
  return parse(await deps.run(['bot', 'show', name, '--json']), 'bot show');
}

// GET /api/bots: the Org page. Cards in order: the CoS, then heads by team. Teams without a head are listed too.
// Every bl call here costs a process (~0.1 s), so they run side by side, and a bot's session chain (only for today's
// spend; it changes when the bot rolls) is kept for a minute.
const chainCache = new Map();   // bot name -> { at, value }
const CHAIN_MS = 60e3;
async function cachedChain(deps, name, now) {
  const c = chainCache.get(name);
  if (c && now - c.at < CHAIN_MS) return c.value;
  const value = await sessionChain(deps, name).catch(() => ({ sessions: [] }));
  chainCache.set(name, { at: now, value });
  return value;
}
export async function botsList(deps, { now = Date.now() } = {}) {
  const [rows, teams, unread] = await Promise.all([
    deps.run(['bot', 'ls', '--json']).then(s => parse(s, 'bot ls')),
    deps.teamsList().then(x => x?.teams || []).catch(() => []),
    deps.inboxUnread().catch(() => new Map()),
  ]);
  const byTeam = new Map(teams.map(t => [t.key, t]));
  const since = startOfToday(new Date(now));
  const waitingAll = teams.reduce((n, t) => n + (t.waiting || 0), 0);
  const bots = await Promise.all((Array.isArray(rows) ? rows : []).map(async b => {
    const [{ live, tty }, chain] = await Promise.all([liveOf(deps, b.current_session), b.sessions ? cachedChain(deps, b.name, now) : null]);
    const running = deps.bgRuns.has(runKey(b));
    const t = b.team ? byTeam.get(b.team) : null;
    let spend = 0;
    for (const s of chain?.sessions || []) {
      if (s.ended && isoMs(s.ended) < since) continue;
      const file = deps.getMeta(s.session_id)?.file;
      if (file) spend += transcriptSpend(file, since);
    }
    return {
      name: b.name, role: b.role, team: b.team || null, teamName: t?.name || null, model: b.model,
      status: botStatus(b, { live, tty, running, now }), current_session: b.current_session || null, sessions: b.sessions || 0,
      since: b.since || null, numbers: b.role === 'cos' ? '' : t?.numbers || '', tiles: b.role === 'cos' ? [] : t?.tiles || [],
      waiting: b.role === 'cos' ? waitingAll : t?.waiting || 0, unread: unread.get(b.name) ?? null,
      spendToday: Math.round(spend * 100) / 100, error: botError(b),
    };
  }));
  const heads = new Set(bots.filter(b => b.role === 'head').map(b => b.team));
  return {
    you: { waiting: waitingAll },
    bots,
    teams: teams.map(t => ({ key: t.key, name: t.name, created: t.created || null, waiting: t.waiting || 0, head: bots.find(b => b.role === 'head' && b.team === t.key)?.name || null })),
    headless: teams.filter(t => !heads.has(t.key)).map(t => t.key),
  };
}

// The Org page's cards, served from memory (CHITO-23): kept at most a few seconds old by a background refresh while
// the page is open (lib/fresh.js), so the page never waits on bl. Anything chito does to a bot (send, open, ask, a
// background run ending) drops them, before and after the action, so the next ask is built fresh.
let botsDeps = null;
const cards = keepFresh(() => botsList(botsDeps), { freshMs: 4000 });
export function invalidateBots() { cards.clear(); chainCache.clear(); }
export function cachedBotsList(deps) { botsDeps = deps; return cards.get(); }
// Build the cards once at startup, so the first Org page doesn't wait for them.
export function warmBots(deps) { botsDeps = deps; cards.warm(); }

// GET /api/bots/NAME: the bot, its session chain (newest first, with handoff notes) and its current conversation.
export async function botDetail(deps, name, { now = Date.now() } = {}) {
  let b;
  try { b = await sessionChain(deps, name); } catch (e) { if (/no bot|unknown bot|not found/i.test(e.message)) return null; throw e; }
  const sid = b.current_session || null;
  const { live, tty } = await liveOf(deps, sid);
  const run = deps.bgRuns.get(runKey(b)) || null;
  const meta = sid ? deps.getMeta(sid) : null;
  const items = meta?.file ? deps.loadTranscript(meta.file) : [];
  const messages = sid ? await deps.sessionMessages(sid).catch(() => []) : [];
  return {
    bot: {
      name: b.name, role: b.role, team: b.team || null, model: b.model, cwd: b.cwd, current_session: sid,
      status: botStatus(b, { live, tty, running: !!run, now }), roll_tokens: b.roll_tokens, roll_days: b.roll_days,
      error: botError(b),
    },
    chain: (b.sessions || []).map(s => ({ session_id: s.session_id, started: s.started, ended: s.ended, handoff: s.handoff, tokens: s.tokens })),
    session: sid ? {
      id: sid, title: meta?.title || null, lastTime: meta?.lastTime || null, live: live ? { pid: live.pid, status: live.status, tty } : null,
      run: run ? { pid: run.pid, startedAt: run.startedAt } : null, total: items.length, items: items.slice(-ITEMS_MAX), messages,
    } : null,
    queue: deps.chatQueue ? deps.chatQueue.list(botTarget(b.name)) : [],
  };
}

const tail = (file, n = 1200) => { try { const s = fs.readFileSync(file, 'utf8').split('\n').filter(l => !/^# /.test(l)).join('\n').trim(); return s.length > n ? '…' + s.slice(-n) : s; } catch { return ''; } };
const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

// POST /api/bots/NAME/send { text } → { status, body }. One send per bot is decided at a time, and the run slot is taken
// before the first await, so two quick sends can't both start a run.
// steer: into the running turn rather than after it (CHITO-45). direct: the chat queue's own send (never queued again;
// busy is a 409 and the queue tries later). Without a queue (deps.chatQueue), a busy bot refuses as before.
export async function sendToBot(deps, name, text, { steer = false, direct = false, onRefused = null } = {}) {
  invalidateBots();
  const q = !direct && deps.chatQueue;
  if (sending.has(name) || deps.bgRuns.has(`bot-${name}`)) {
    if (q) return queued(deps, name, text, steer);
    return { status: 409, body: { error: `${name} is thinking (a run is in flight); send again in a minute` } };
  }
  sending.add(name);
  try { return await decideSend(deps, name, text, { steer, q, onRefused }); } finally { sending.delete(name); invalidateBots(); }
}

export const botTarget = name => `bot:${name}`;
async function queued(deps, name, text, steer) {
  const x = await deps.chatQueue.add(botTarget(name), text, { steer });
  return { status: 200, body: { ok: true, action: x.state === 'steering' ? 'steering' : 'waiting', item: x } };
}
// a steer left over from a turn that ended counts too: it goes before anything sent after it
const waitingFor = (deps, name) => (deps.chatQueue?.list(botTarget(name)) || []).some(x => x.state === 'queued' || x.state === 'sending' || x.state === 'steering');

async function decideSend(deps, name, text, { steer = false, q = null, onRefused = null } = {}) {
  const b = await sessionChain(deps, name).catch(() => null);
  if (!b) return { status: 404, body: { error: `no bot ${name}` } };
  const sid = b.current_session || null;
  const { live, tty } = await liveOf(deps, sid);
  const st = botStatus(b, { live, tty, running: deps.bgRuns.has(runKey(b)) });
  // busy, or earlier messages still wait their turn: this one goes after them
  if (q && (st === 'thinking' || waitingFor(deps, name))) return queued(deps, name, text, steer && st === 'thinking');
  if (st === 'thinking') return { status: 409, body: { error: `${name} is thinking (a run is in flight); send again in a minute` } };
  if (st === 'terminal') {
    // idle at its prompt: type it in, it answers now. Not a message starting with ! or / (Claude Code would run it as a
    // shell or slash command, outside the bot's permission flags): those are queued.
    if (live.status !== 'busy' && !/^\s*[!/]/.test(text)) {
      const r = await deps.focusExisting(sid, text.replace(/\s*\n\s*/g, ' ')).catch(() => null);
      if (r?.state === 'focused') return { status: 200, body: { ok: true, action: 'typed', session: sid } };
    }
    const out = await deps.run(['msg', 'send', sid, '-', '--json'], text);
    return { status: 200, body: { ok: true, action: 'queued', session: sid, id: parse(out, 'msg send').id } };
  }
  lastErrors.delete(name);
  const key = runKey(b);
  deps.bgRuns.set(key, { pid: null, startedAt: new Date().toISOString(), log: null, harness: 'claude' });   // hold the slot
  try {
    // the message goes on stdin (bot chat NAME -m -): never parsed as an option, never visible in ps
    const bg = await deps.startBackground({ id: key, cwd: b.cwd }, text, (code, log) => {
      invalidateBots();
      const why = tail(log);
      const refused = !!code && /is (already )?thinking|is open in another process/.test(why);   // bl bot chat ran no turn
      onRefused?.(refused);
      if (code && !/is (already )?thinking/.test(why)) lastErrors.set(name, { at: new Date().toISOString(), text: why || `exited ${code}` });
    }, { bin: deps.bl, args: ['bot', 'chat', name, '-m', '-'], env: { ...deps.bgEnv(), ...deps.blEnv }, input: text });
    return { status: 200, body: { ok: true, action: sid ? 'background' : 'starting', session: sid, bg } };
  } catch (e) { deps.bgRuns.delete(key); throw e; }
}

// What the chat queue needs to send to a bot (lib/chat-queue.js): busy = thinking (a headless turn, a roll, chito's run);
// a steer is a messages row for the current session, which bl's hook hands to the running turn.
export function botQueueDeps(deps) {
  const nameOf = target => String(target).replace(/^bot:/, '');
  return {
    async busy(target) {
      const name = nameOf(target);
      if (sending.has(name) || deps.bgRuns.has(`bot-${name}`)) return true;
      const b = await sessionChain(deps, name);
      const { live, tty } = await liveOf(deps, b.current_session || null);
      return botStatus(b, { live, tty, running: false }) === 'thinking';
    },
    async deliver(target, text) {
      let onRefused = null;
      const refused = new Promise(ok => { onRefused = ok; });
      const r = await sendToBot(deps, nameOf(target), text, { direct: true, onRefused });
      // a background run can still refuse (bl bot chat re-checks the claim); typed/queued-to-terminal never does
      return { ok: r.status === 200, busy: r.status === 409, error: r.body?.error, refused: r.body?.bg ? refused : null };
    },
    async steer(target, text) {
      const b = await sessionChain(deps, nameOf(target));
      if (!b.current_session) return { error: 'its first session is still starting' };
      return { msg: parse(await deps.run(['msg', 'send', b.current_session, '-', '--json'], text), 'msg send').id, session: b.current_session };
    },
    async msgState(id) { return parse(await deps.run(['msg', 'show', String(id), '--json']), 'msg show'); },
    async withdraw(id) { return !!parse(await deps.run(['msg', 'withdraw', String(id), '--json']), 'msg withdraw').withdrawn; },
    onChange: () => invalidateBots(),
  };
}

// The shell command that opens the bot in a terminal: `bl bot open NAME` (its home, flags and env; starts a session if none).
export function openCommand(deps, b) {
  const env = Object.entries(deps.blEnv || {}).map(([k, v]) => `${k}=${shq(v)}`).join(' ');
  return `cd ${shq(b.cwd)} && ${env ? env + ' ' : ''}${shq(deps.bl)} bot open ${b.name}`;
}

// POST /api/bots/NAME/open → { status, body }.
export async function openBot(deps, name) {
  invalidateBots();
  try { return await openBotNow(deps, name); } finally { invalidateBots(); }
}
async function openBotNow(deps, name) {
  const b = await sessionChain(deps, name).catch(() => null);
  if (!b) return { status: 404, body: { error: `no bot ${name}` } };
  const sid = b.current_session || null;
  const { live, tty } = await liveOf(deps, sid);
  const st = botStatus(b, { live, tty, running: deps.bgRuns.has(runKey(b)) });
  if (st === 'terminal') {
    const r = await deps.focusExisting(sid).catch(() => null);
    if (r?.state === 'focused') return { status: 200, body: { ok: true, action: 'focused', session: sid } };
    return { status: 409, body: { error: `${name} is already open in a terminal (${tty}); switch to it` } };
  }
  if (st === 'thinking') return { status: 409, body: { error: `${name} is thinking (a run is in flight); open it in a minute` } };
  const cmd = openCommand(deps, b);
  await deps.openInTerminal(cmd);
  return { status: 200, body: { ok: true, action: 'opened', command: cmd } };
}

// Asking a bot from outside (design §4, M3): an inbox row via `bl bot ask NAME - --from FROM [--thread ID] --json`
// (backlog/bin/inbox.py wakes the bot; its `bot reply` lands on the row). Channel-agnostic: Slack work orders use it
// with from channel:slack:<thread ts>; another channel (yupp-agent) uses the HTTP pair below.
//   POST /api/bots/NAME/ask {text, from?, thread?} → {id, thread, how}   (from: channel:<id>, default channel:api)
//   GET  /api/bots/inbox/ID → {id, to, from, thread, answer|null, answered_at}
// `thread` is an inbox id from an earlier ask: the bot sees it as the same conversation.
// Only channel senders: posing as the owner (or a bot) would reset the bot-to-bot loop guard; a thread continues only a
// conversation the same channel started.
export const ASK_FROM_RE = /^channel:[A-Za-z0-9_.:@-]{1,80}$/;
export async function askBot(deps, name, opts = {}) {
  invalidateBots();
  try { return await askBotNow(deps, name, opts); } finally { invalidateBots(); }
}
async function askBotNow(deps, name, { text, from = 'channel:api', thread = null } = {}) {
  if (!BOT_NAME_RE.test(name)) throw Object.assign(new Error('bad bot name'), { status: 400 });
  if (!ASK_FROM_RE.test(from)) throw Object.assign(new Error('from: channel:<id>'), { status: 400 });
  if (thread != null && deps.inboxAnswer) {
    const t = await deps.inboxAnswer(Number(thread));
    if (!t || t.from !== from) throw Object.assign(new Error(`thread ${thread}: not a conversation from ${from}`), { status: 400 });
  }
  const args = ['bot', 'ask', name, '-', '--from', from, '--json'];
  if (thread != null) args.push('--thread', String(Number(thread)));
  const r = parse(await deps.run(args, text), 'bot ask');
  return { id: r.id, thread: thread != null ? Number(thread) : r.id, how: r.how || null };
}

// GET /api/bots/brief: the CoS's latest morning brief (backlog/bin/brief.py), for the top of Overview and the Org page.
// {brief: {day, bot, body, created, updated, post_ts, post_error, ...} | null, today, projects (keys, for its links)}
export async function latestBrief(deps) {
  const [b, s, projects] = await Promise.all([deps.run(['bot', 'brief', 'show', '--json']), deps.run(['bot', 'brief', '--check', '--json']),
    deps.projectKeys ? deps.projectKeys().catch(() => []) : []]);
  const brief = parse(b, 'bot brief show') || null, today = parse(s, 'bot brief --check').day;   // today in brief_tz
  return { brief, today, fresh: !!brief && brief.day === today, projects };
}

// Routes under /api/bots. Returns true when it answered.
export async function handleBots(req, res, p, deps) {
  if (p === '/api/bots' && req.method === 'GET') { deps.send(res, 200, await cachedBotsList(deps)); return true; }
  if (p === '/api/bots/brief' && req.method === 'GET') { deps.send(res, 200, await latestBrief(deps)); return true; }
  const ib = p.match(/^\/api\/bots\/inbox\/(\d+)$/);
  if (ib) {
    if (req.method !== 'GET') { deps.send(res, 405, { error: 'GET' }); return true; }
    const r = await deps.inboxAnswer(Number(ib[1]));
    deps.send(res, r ? 200 : 404, r || { error: `no inbox row ${ib[1]}` });
    return true;
  }
  const m = p.match(/^\/api\/bots\/([^/]+)(\/send|\/open|\/ask|\/unqueue)?$/);
  if (!m) return false;
  let name = '';
  try { name = decodeURIComponent(m[1]).toLowerCase(); } catch { name = ''; }
  if (!BOT_NAME_RE.test(name)) { deps.send(res, 400, { error: 'bad bot name' }); return true; }
  if (!m[2]) {
    if (req.method !== 'GET') { deps.send(res, 405, { error: 'GET' }); return true; }
    const d = await botDetail(deps, name);
    deps.send(res, d ? 200 : 404, d || { error: `no bot ${name}` });
    return true;
  }
  if (req.method !== 'POST' || req.headers['x-chito'] !== '1') { deps.send(res, 405, { error: 'POST with x-chito header required' }); return true; }
  let r;
  if (m[2] === '/ask') {
    let b;
    try { b = JSON.parse(await deps.readBody(req)); } catch { deps.send(res, 400, { error: 'bad body' }); return true; }
    const text = String(b?.text || '').trim();
    if (!text) { deps.send(res, 400, { error: 'empty message' }); return true; }
    if (text.length > 20000) { deps.send(res, 400, { error: 'message too long' }); return true; }
    if (b.thread != null && !/^\d+$/.test(String(b.thread))) { deps.send(res, 400, { error: 'thread: an inbox id' }); return true; }
    try { deps.send(res, 200, await askBot(deps, name, { text, from: b.from || 'channel:api', thread: b.thread ?? null })); }
    catch (e) { deps.send(res, e.status || (/no bot|unknown bot/i.test(e.message) ? 404 : 500), { error: e.message }); }
    return true;
  }
  if (m[2] === '/unqueue') {   // { id }: remove a waiting message before it is sent (CHITO-45)
    let id = null;
    try { id = Number(JSON.parse(await deps.readBody(req)).id); } catch { }
    const mine = Number.isInteger(id) && deps.chatQueue?.list(botTarget(name)).some(x => x.id === id);
    if (!mine) { deps.send(res, 404, { error: `no waiting message ${id} for ${name}` }); return true; }
    const c = await deps.chatQueue.cancel(id);
    invalidateBots();
    deps.send(res, c.ok ? 200 : 409, c);
    return true;
  }
  if (m[2] === '/send') {
    let text = '', steer = false;
    try { const j = JSON.parse(await deps.readBody(req)); text = String(j.text || '').trim(); steer = j.steer === true; } catch { deps.send(res, 400, { error: 'bad body' }); return true; }
    if (!text) { deps.send(res, 400, { error: 'empty message' }); return true; }
    if (text.length > 20000) { deps.send(res, 400, { error: 'message too long' }); return true; }
    r = await sendToBot(deps, name, text, { steer });
  } else r = await openBot(deps, name);
  deps.send(res, r.status, r.body);
  return true;
}
