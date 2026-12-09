// Bots in chito (design §4, §7): the Org page's cards (You → Chief of Staff → team heads), a bot's chat pane (its
// current session's conversation, the session chain with handoff notes) and the ways in: send a message, open in a terminal.
// Bot data comes from `bl bot ls|show --json` (backlog/bin/bots.py); conversations from the session transcripts.
//
// Sending (POST /api/bots/NAME/send), by who holds the bot's current session:
//   - a live terminal, mid-turn: queue it with `bl msg send` (the bl hook hands it over on the next tool call or when
//     the turn ends; the bot answers with `bl msg reply`, shown under the thread);
//   - a live terminal, idle: type it into that terminal (iTerm), so it answers now, in its transcript;
//   - a headless run (a chat turn, a roll, a start), or chito's own run in flight: refused, try again in a minute;
//   - nobody: a background `bl bot chat NAME`, chito's background send, run as the bot (its home, its permission
//     flags, its one-run claim; it starts a seeded session first when there is none). The pane polls the transcript.
// Open in terminal focuses the terminal already holding the session, else opens `bl bot open NAME` in a new one.
import fs from 'node:fs';
import { costOf } from './pricing.js';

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
      const a = c.usage[m.model] || (c.usage[m.model] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, msgs: 0 });
      a.input += m.usage.input_tokens || 0; a.output += m.usage.output_tokens || 0;
      a.cacheRead += m.usage.cache_read_input_tokens || 0; a.cacheWrite += m.usage.cache_creation_input_tokens || 0; a.msgs++;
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
      spendToday: Math.round(spend * 100) / 100, error: lastErrors.get(b.name) || null,
    };
  }));
  const heads = new Set(bots.filter(b => b.role === 'head').map(b => b.team));
  return {
    you: { waiting: waitingAll },
    bots,
    teams: teams.map(t => ({ key: t.key, name: t.name, waiting: t.waiting || 0, head: bots.find(b => b.role === 'head' && b.team === t.key)?.name || null })),
    headless: teams.filter(t => !heads.has(t.key)).map(t => t.key),
  };
}

// The Org page's cards, served from memory (CHITO-23): an answer up to FRESH_MS old goes out as is; an older one (up
// to STALE_MS) goes out at once while a new one is built behind it, so the page never waits on bl. Anything chito does
// to a bot (send, open, ask, a background run ending) drops it, so the next ask is built fresh.
const FRESH_MS = 3e3, STALE_MS = 60e3;
const listCache = { value: null, at: 0, building: null, gen: 0 };
export function invalidateBots() { listCache.value = null; listCache.gen++; chainCache.clear(); }
function rebuildList(deps) {
  if (!listCache.building || listCache.buildGen !== listCache.gen) {
    const gen = listCache.gen;
    const p = botsList(deps).then(value => {
      if (gen === listCache.gen) { listCache.value = value; listCache.at = Date.now(); }
      return value;
    }).finally(() => { if (listCache.building === p) listCache.building = null; });
    listCache.building = p; listCache.buildGen = gen;
  }
  return listCache.building;
}
export async function cachedBotsList(deps) {
  const age = Date.now() - listCache.at;
  if (listCache.value && age < FRESH_MS) return listCache.value;
  if (listCache.value && age < STALE_MS) { rebuildList(deps).catch(() => { }); return listCache.value; }
  return rebuildList(deps);
}
// Build the cards once at startup, so the first Org page doesn't wait for them.
export function warmBots(deps) { rebuildList(deps).catch(() => { }); }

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
      error: lastErrors.get(b.name) || null,
    },
    chain: (b.sessions || []).map(s => ({ session_id: s.session_id, started: s.started, ended: s.ended, handoff: s.handoff, tokens: s.tokens })),
    session: sid ? {
      id: sid, title: meta?.title || null, lastTime: meta?.lastTime || null, live: live ? { pid: live.pid, status: live.status, tty } : null,
      run: run ? { pid: run.pid, startedAt: run.startedAt } : null, total: items.length, items: items.slice(-ITEMS_MAX), messages,
    } : null,
  };
}

const tail = (file, n = 1200) => { try { const s = fs.readFileSync(file, 'utf8').split('\n').filter(l => !/^# /.test(l)).join('\n').trim(); return s.length > n ? '…' + s.slice(-n) : s; } catch { return ''; } };
const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

// POST /api/bots/NAME/send { text } → { status, body }. One send per bot is decided at a time, and the run slot is taken
// before the first await, so two quick sends can't both start a run.
export async function sendToBot(deps, name, text) {
  invalidateBots();
  if (sending.has(name) || deps.bgRuns.has(`bot-${name}`)) return { status: 409, body: { error: `${name} is thinking (a run is in flight); send again in a minute` } };
  sending.add(name);
  try { return await decideSend(deps, name, text); } finally { sending.delete(name); }
}

async function decideSend(deps, name, text) {
  const b = await sessionChain(deps, name).catch(() => null);
  if (!b) return { status: 404, body: { error: `no bot ${name}` } };
  const sid = b.current_session || null;
  const { live, tty } = await liveOf(deps, sid);
  const st = botStatus(b, { live, tty, running: deps.bgRuns.has(runKey(b)) });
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
      if (code && !/is (already )?thinking/.test(why)) lastErrors.set(name, { at: new Date().toISOString(), text: why || `exited ${code}` });
    }, { bin: deps.bl, args: ['bot', 'chat', name, '-m', '-'], env: { ...deps.bgEnv(), ...deps.blEnv }, input: text });
    return { status: 200, body: { ok: true, action: sid ? 'background' : 'starting', session: sid, bg } };
  } catch (e) { deps.bgRuns.delete(key); throw e; }
}

// The shell command that opens the bot in a terminal: `bl bot open NAME` (its home, flags and env; starts a session if none).
export function openCommand(deps, b) {
  const env = Object.entries(deps.blEnv || {}).map(([k, v]) => `${k}=${shq(v)}`).join(' ');
  return `cd ${shq(b.cwd)} && ${env ? env + ' ' : ''}${shq(deps.bl)} bot open ${b.name}`;
}

// POST /api/bots/NAME/open → { status, body }.
export async function openBot(deps, name) {
  invalidateBots();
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
export async function askBot(deps, name, { text, from = 'channel:api', thread = null } = {}) {
  invalidateBots();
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
  const m = p.match(/^\/api\/bots\/([^/]+)(\/send|\/open|\/ask)?$/);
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
  if (m[2] === '/send') {
    let text = '';
    try { text = String(JSON.parse(await deps.readBody(req)).text || '').trim(); } catch { deps.send(res, 400, { error: 'bad body' }); return true; }
    if (!text) { deps.send(res, 400, { error: 'empty message' }); return true; }
    if (text.length > 20000) { deps.send(res, 400, { error: 'message too long' }); return true; }
    r = await sendToBot(deps, name, text);
  } else r = await openBot(deps, name);
  deps.send(res, r.status, r.body);
  return true;
}
