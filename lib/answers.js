// The owner's answers (CHITO-43): once the owner answered a waiting-on-you ticket (the board or Slack), chito owns that
// answer until something was really done with it. The owner never sends the same answer twice.
//
//   send → run (resume the waiting session headless) → check → handled | parked | try again | hand back
//
// - Not a failed try: a session of the other Claude account (sent again at once with --allow-account-switch), a usage
//   limit (the other account at once, else queued until the reset), a busy session (queued until it is free), a run cut
//   off by a restart.
// - The check is rules first (closed, a new packet, work filed, parked by the session, an answered time gate), and one
//   small Sonnet call (bl answer KEY --check) only when they can't tell.
// - Not handled: the session is resumed once with what is missing, then one fresh session gets the packet and the
//   answers. After those two it goes back to the owner, saying what failed, with the answer kept and a Retry.
// - Answered and open on purpose: parked until its date, or until the work the answer asked for is done.
// Every step is written to the ticket (meta.handoff.answer, through bl) before it is taken, so a restarted chito goes on
// where the last one stopped. Only the live instance (`adopt`) picks up answers it did not send itself.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

// States in which chito has the answer in hand (the same list as ACTIVE in backlog/bin/answers.py).
export const ANSWER_ACTIVE = ['sending', 'running', 'delivered', 'checking', 'queued'];

const LIMIT_RE = /hit your [\w\- ]{0,30}?limit|usage limit (?:reached|hit)|limit reached\||out of (?:extra )?usage/i;
const BUSY_RE = /overloaded|rate_limit_error|too many requests|API Error: (?:429|5\d\d)|\b(?:ECONNRESET|ETIMEDOUT|ENOTFOUND)\b|Connection error/i;
const ACCOUNT_RE = /this session was started with|--allow-account-switch/i;
const SWITCH = '--allow-account-switch';
// The session's last words say bl was refused: nothing it claims got recorded.
const BLOCKED_RE = /requires approval|approve `?bl\b|\bbl\b[^\n]{0,60}\b(declined|denied|refused)|permission (was )?denied/i;
const MAX_WAITS = 30, BUSY_HOURS = 12;   // limit / API waits per answer, and how long to wait for a busy session
const GRACE = 30 * 60e3;              // past a gate's date, so the schedule that closes it goes first
const RECHECK_DAYS = 7;               // parked with no date known: look again after this
const IDLE_MIN = 15;                  // a live session that got the answer and sits idle this long is not going to act
const RUN_HOURS = 4;                  // a headless run still going after this is hung: it is stopped and counts as a try

const iso = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
const clip = (s, n) => { s = String(s || '').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// "12:50 PM", with the day when it is not today.
export function clockText(at, now = new Date()) {
  const d = new Date(at), time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === now.toDateString() ? time : `${d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}, ${time}`;
}

// The final message of a headless run: its log after chito's header, minus CLI warnings and the exit line.
export function runReply(log) {
  try {
    const body = fs.readFileSync(log, 'utf8').split('\n').filter(l => !/^# (chito background|cwd:|exited|\/|claude |codex |pi )/.test(l) && !/^Warning: /.test(l)).join('\n').trim();
    return body.length > 3000 ? '…' + body.slice(-3000) : body;
  } catch { return ''; }
}

// How a run ended when it is not about the answer: 'account', 'limit', 'busy' (the API), or null. code null = unknown
// (chito restarted meanwhile). A reply that merely talks about limits (exit 0) is not one.
export function stopCause(code, reply) {
  if (code === 0) return null;
  const last = reply.trim().split('\n').slice(-3).join('\n');
  if (code == null && last.length > 400) return null;
  if (ACCOUNT_RE.test(last)) return 'account';
  if (LIMIT_RE.test(last)) return 'limit';
  return BUSY_RE.test(last) ? 'busy' : null;
}

// A time gate's date from its own text ("Gate: … (not before 2026-12-21T18:13Z)"): the latest one still to come.
export function gateDate(t, now = Date.now()) {
  const text = `${t.title || ''}\n${t.body || ''}`;
  if (!/\bnot before\b|\btime gate\b|^gate\b/im.test(text)) return null;
  const all = [...text.matchAll(/\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?Z/g)].map(m => Date.parse(m[0])).filter(x => x > now);
  return all.length ? iso(Math.max(...all) + GRACE) : null;
}

// What the rules alone can say after a run: { done: 'handled' | 'parked', why, park } or null when they can't tell.
export function byRules(A, f) {
  const t = f.ticket, h = t.meta?.handoff || {}, acted = f.commented || f.filed.length > 0;
  if (t.state === 'canceled') return { done: 'handled', why: 'the ticket was canceled' };
  if (t.state === 'done') return !f.closedByOwner || acted ? { done: 'handled', why: 'the ticket is closed' } : null;
  if (t.state !== 'todo' || t.assignee !== 'human') return { done: 'handled', why: 'the ticket moved on' };
  if (h.packet && (h.ready_at || null) !== (A.ready_at || null)) return { done: 'handled', why: 'the session asked something new', asked: true };
  if (h.phase === 'parked') return { done: 'parked', why: h.park?.why || 'the session parked it', park: { until: h.park?.until || null, why: h.park?.why || '' } };
  if (f.blockers.length && acted) return { done: 'parked', why: `waits on ${f.blockers.join(', ')}`, park: { until: null, why: `Waits on ${f.blockers.join(', ')}`, on: f.blockers } };
  return null;
}

const HOW = key => `The owner reads the board, not this session, and will not be asked this again unless you ask something new. End in exactly one of these:
- settled: \`bl resolve ${key} -m "<decision, by the human, and what follows>"\` (file follow-up work first with \`bl add … --after ${key}\`)
- work must land first: \`bl add … --blocks ${key}\`; the ticket comes back when it lands
- you need something new from them: a new packet, \`bl handoff ${key} --packet -\`, asking only that
- it stays open on purpose (a time gate, a schedule closes it): \`bl handoff ${key} --phase parked --until <ISO time> -m "<why>"\``;

export function promptFor(A, t) {
  const missing = (A.missing || []).map(x => `- ${x}`).join('\n') || '- nothing was recorded on the ticket';
  if (A.stage === 2 || A.lost) {
    const pk = t?.meta?.handoff?.packet;
    return `You are finishing backlog ticket ${A.key}: ${t?.title || ''}\n
The owner already answered it, but the session that asked ${A.lost && A.stage === 0 ? 'is gone' : 'did not act on the answer'}. You take over. Act on the answer now, without asking the owner to repeat it.
Start with \`bl show ${A.key}\` (the spec, upstream results and history); follow-up tickets filed from an earlier try may already exist, so don't file them twice.

What the owner was asked:
${clip(pk ? JSON.stringify({ summary: pk.summary, body: pk.body, asks: pk.asks || pk.questions, links: pk.links }, null, 1) : t?.body, 12000)}

The owner's answer:
${A.text}
${A.stage ? `\nStill missing after the earlier tries:\n${missing}\n` : ''}
${HOW(A.key)}`;
  }
  if (A.stage === 1) {
    return `[${A.key}, chito] The owner answered this and it is not done yet. Still missing:\n${missing}\n
The owner's answer, again:\n${A.text}\n
Do what is missing now (\`bl show ${A.key}\` shows what is recorded; don't file anything twice).
${HOW(A.key)}`;
  }
  return A.cut ? `${A.text}\n\n(chito: this is a second delivery, an earlier run was cut off. Check \`bl show ${A.key}\` and do only what is left.)` : A.text;
}

// deps: run(args, stdin, timeout) = bl; facts(key, sessions, since), open() (lib/backlog.js); getMeta(id, fresh);
// live(id) → { pid, status } | null; bgRuns; kill(pid); start(meta, prompt, onExit, { account, flags, fresh }) → { pid, log };
// pickAccount(), noteLimited(name, text); bot(id), sendToBot(name, text); runPids(session) → the processes running it.
export function createAnswers(deps, { adopt = false, tickMs = 15000, log = console } = {}) {
  const mine = new Map();      // answer id -> A, the ones this process sends (newest state in memory)
  const working = new Map();   // ticket key -> the step being taken on it right now
  const checking = new Set();  // answer ids waiting for the checker: a new answer doesn't wait for that one
  let timer = null, ticking = null;

  const sessionsOf = A => [...new Set([A.session, A.run_session, ...(A.old_sessions || [])].filter(Boolean))];
  const facts = A => deps.facts(A.key, sessionsOf(A), A.since ?? null);

  const stillRuns = async (pid, sid) => !!pid && alive(pid) && (await deps.runPids(sid)).includes(pid);

  // One step to the ticket; A changes only once it is written, so memory never runs ahead of the db. false = a newer
  // answer took over: this one is dropped, and the caller stops. bl may be busy: three tries, then it throws.
  async function put(A, change, extra = {}) {
    const next = { ...A, ...change }, { key, ...answer } = next;
    for (let i = 0; ; i++) {
      try {
        const r = JSON.parse(await deps.run(['answer', key, '--put', '-'], JSON.stringify({ expect: extra.what === 'sent' ? null : A.id, answer, ...extra }), 60000));
        if (r.superseded) { mine.delete(A.id); return false; }
        Object.assign(A, change, r.state ? { state: r.state } : {});   // (only the change: the run's exit may have landed on A meanwhile)
        if (!ANSWER_ACTIVE.includes(A.state)) mine.delete(A.id); else mine.set(A.id, A);
        return true;
      } catch (e) { if (i >= 2) throw e; await new Promise(r => setTimeout(r, 500 * (i + 1))); }
    }
  }
  // Steps on one ticket never overlap; whatever goes wrong in one stays in the db as it was and the tick tries again.
  async function step(A, fn) {
    if (working.has(A.key)) return;
    const me = Symbol(A.key);
    working.set(A.key, me);
    try { await fn(); } catch (e) { log.error('chito: answer', A.key, e.message); } finally { if (working.get(A.key) === me) working.delete(A.key); }
  }
  // The run or message is out: whatever bl says now, it must not go out again. The next step writes it if this can't.
  async function out(A, change) {
    Object.assign(A, change, { runs: (A.runs || 0) + (change.state === 'delivered' ? 1 : 0) });
    await put(A, {}).catch(e => log.error('chito: answer', A.key, 'is out, but not written yet:', e.message));
  }

  // ---- sending ----
  async function send({ key, session, text, via = 'board' }) {
    // (a check can take minutes: the new answer replaces that one, and what the check says is dropped)
    while (working.has(key) && ![...mine.values()].some(x => x.key === key && checking.has(x.id))) await new Promise(r => setTimeout(r, 100));
    const me = Symbol(key);
    working.set(key, me);
    try {
      const f = await deps.facts(key, [session], null);
      if (!f) throw new Error(`no ticket ${key}`);
      const h = f.ticket.meta?.handoff || {}, prev = h.answer;
      const inHand = prev && ANSWER_ACTIVE.includes(prev.state) ? { ...prev, key: f.ticket.key, ...(mine.get(prev.id) || {}) } : null;
      // More from the owner while the last answer is in hand: one answer again, the new words last.
      const A = { id: randomUUID(), key: f.ticket.key, session, via, text: inHand && inHand.text !== text ? `${inHand.text}\n\nThen the owner added:\n${text}` : text,
        state: 'sending', stage: 0, waits: 0, sent_at: iso(Date.now()), since: f.maxId, ready_at: h.ready_at || null,
        ...(inHand ? { ...(inHand.state === 'running' ? { after_pid: inHand.pid, after_sid: inHand.run_session } : { after_pid: inHand.after_pid, after_sid: inHand.after_sid }), old_sessions: sessionsOf(inHand), cut: true } : {}) };
      await put(A, {}, { phase: 'discussing', what: 'sent', note: `answer sent (${via})`, comment: `Answers sent to session ${session.slice(0, 8)} (${via}):\n${text}` });
      if (inHand) mine.delete(inHand.id);
      await dispatch(A, f.ticket).catch(e => log.error('chito: answer', A.key, e.message));   // it is saved: the tick goes on with it
      return A;
    } finally { if (working.get(key) === me) working.delete(key); }
  }

  async function retry(key) {
    const f = await deps.facts(key, [], null), h = f?.ticket.meta?.handoff || {};
    if (!h.answer?.text) throw new Error(`no answer kept on ${key}`);
    if (ANSWER_ACTIVE.includes(h.answer.state)) return { ...h.answer, key: f.ticket.key };
    return send({ key: f.ticket.key, session: h.session || h.answer.session, text: h.back?.text || h.answer.text, via: 'retry' });
  }

  const queue = (A, reason, until, note) => {
    const busy = reason === 'busy';
    const since = busy ? (A.state === 'queued' && A.reason === 'busy' && A.busy_since) || iso(Date.now()) : null;
    if (busy ? Date.now() - Date.parse(since) > BUSY_HOURS * 36e5 : A.waits >= MAX_WAITS) return giveBack(A, busy ? 'its session never got free' : 'Claude stayed unavailable (usage limit or API errors)');
    return put(A, { state: 'queued', reason, until, pid: null, busy_since: since, waits: A.waits + (busy ? 0 : 1) }, A.reason === reason && A.state === 'queued' ? {} : { what: 'queued', why: reason, note });
  };

  // Start the next run of this answer, or queue it when it can't run now.
  async function dispatch(A, ticket = null) {
    try { return await launch(A, ticket); } catch (e) {
      log.error('chito: answer', A.key, e.message);
      A.errors = (A.errors || 0) + 1; A.cut = true;
      return A.errors >= 5 ? giveBack(A, `it could not be sent: ${e.message}`) : queue(A, 'start', iso(Date.now() + 60e3), `could not be sent (${clip(e.message, 200)}); tries again in a minute`);
    }
  }
  async function launch(A, ticket) {
    let t = ticket;
    if (!t) {   // it waited: things may have moved on meanwhile
      const f = await facts(A);
      if (!f) throw new Error(`no ticket ${A.key}`);
      const r = byRules(A, f);
      if (r) return settle(A, r);
      t = f.ticket;
    }
    if (await stillRuns(A.after_pid, A.after_sid)) return queue(A, 'busy', null, 'waits for its session to finish the last run');
    A.after_pid = null;
    const sid = A.run_session || A.session;
    let meta = deps.getMeta(sid) || deps.getMeta(sid, true);
    const fresh = A.stage === 2 || !meta;
    if (!meta) A.lost = true;
    if (!fresh) {
      if (!meta.source) {
        const bot = await deps.bot(sid).catch(() => null);
        if (bot?.current) {
          const r = await deps.sendToBot(bot.name, promptFor(A, t));
          if (r.status === 409) return queue(A, 'busy', null, `waits for ${bot.name} to finish its turn`);
          if (r.status !== 200) throw new Error(r.body?.error || 'the bot could not be reached');
          return out(A, { state: 'delivered', bot: bot.name, delivered_at: iso(Date.now()), msg: r.body.id || null, log: null });
        }
        if (bot) { A.lost = true; return start(A, t, meta, true); }   // the bot moved on to another session
        // A live session gets it headlessly: its hooks hand it over on the next tool call.
        if (deps.live(sid)) {
          const m = JSON.parse(await deps.run(['msg', 'send', sid, '-', '--ticket', A.key, '--json'], promptFor(A, t)));
          return out(A, { state: 'delivered', bot: null, delivered_at: iso(Date.now()), msg: m.id, log: null });
        }
      }
      if (deps.bgRuns.has(sid)) return queue(A, 'busy', null, 'waits for its session to finish another run');
    }
    return start(A, t, meta, fresh);
  }

  async function start(A, t, meta, fresh) {
    const claude = fresh || !meta?.source, sid = fresh ? randomUUID() : meta.id;
    // Taken before any await: two answers for one session never start together.
    deps.bgRuns.set(sid, { pid: null, startedAt: new Date().toISOString(), log: null, harness: meta?.source || 'claude' });
    let bg;
    const ended = {};
    try {
      const account = claude ? await deps.pickAccount() : null;
      if (account?.limited_until) {
        deps.bgRuns.delete(sid);
        return await queue(A, 'limit', iso(Date.parse(account.limited_until) + 60e3), `every Claude account is at its usage limit; sends at ${account.limited_until}`);
      }
      if (fresh) A.old_sessions = sessionsOf(A);
      if (!await put(A, { state: 'sending', run_session: sid, account: account?.name || null, reason: null, until: null, pid: null, log: null, exit: null, hung: false, runs: (A.runs || 0) + 1 })) { deps.bgRuns.delete(sid); return; }
      const flags = claude ? [...new Set([...(account?.resume_flags || []), ...(A.switched ? [SWITCH] : [])])] : [];
      bg = await deps.start(fresh ? { id: sid, cwd: meta?.cwd, file: meta?.file } : meta, promptFor(A, t), c => { A.exit = c; ended.yes = true; ended.go?.(); }, { account, flags: fresh ? [] : flags, fresh });
    } catch (e) { deps.bgRuns.delete(sid); throw e; }
    await out(A, { state: 'running', pid: bg.pid, log: bg.log, started_at: iso(Date.now()) });
    ended.go = () => setTimeout(() => step(A, () => finish(A, A.exit)).then(wake));   // (after this step has let go of the ticket)
    if (ended.yes) ended.go();
  }

  // ---- after a run ----
  async function finish(A, code) {
    if (!mine.has(A.id)) return;   // a newer answer took over
    code ??= A.exit ?? null;       // the tick saw the end first
    const reply = A.log ? runReply(A.log) : clip(deps.getMeta(A.run_session || A.session, true)?.lastAnswer, 3000);
    await judge(A, code, reply);
  }

  async function judge(A, code, reply) {
    const f = await facts(A);
    if (!f) throw new Error(`no ticket ${A.key}`);
    const t = f.ticket, acted = f.commented || f.filed.length > 0;
    const r = byRules(A, f);
    if (r) return settle(A, r);
    const cause = stopCause(code, reply);
    if (cause === 'account' && !A.switched) {
      if (!await put(A, { switched: true, state: 'sending' }, { what: 'retried', why: 'account', note: 'sent again: the session is from the other Claude account' })) return;
      return dispatch(A, t);
    }
    if (cause === 'limit') {
      A.cut = true;
      const next = A.account ? await deps.noteLimited(A.account, reply) : null;
      if (next && !next.limited_until && next.name !== A.account && A.waits < MAX_WAITS) {
        if (!await put(A, { state: 'sending', waits: A.waits + 1 }, { what: 'retried', why: 'limit', note: `sent again on account ${next.name}: ${A.account} is at its usage limit` })) return;
        return dispatch(A, t);
      }
      const at = next?.limited_until ? Date.parse(next.limited_until) + 60e3 : Date.now() + 10 * 60e3;
      return queue(A, 'limit', iso(at), `Claude is at its usage limit; sends again at ${iso(at)}`);
    }
    if (cause === 'busy') { A.cut = true; return queue(A, 'api', iso(Date.now() + 5 * 60e3), `Claude's API did not answer; tries again in 5 minutes`); }
    if (A.hung) return again(A, [`the last run was still going after ${RUN_HOURS} hours and was stopped`], reply, t);
    if (code == null && A.log && !reply && !A.recut) {   // killed in the middle, nothing said
      if (!await put(A, { cut: true, recut: true, state: 'sending' }, { what: 'retried', why: 'restart', note: 'sent again: the run was cut off' })) return;
      return dispatch(A, t);
    }
    if (code) return again(A, [`the last run crashed (exit ${code}): ${clip(reply.split('\n').at(-1), 200) || 'no message'}`], reply, t);
    if (deps.getMeta(A.run_session)?.source == null && BLOCKED_RE.test(reply) && t.state !== 'done') return again(A, [`your bl command was refused, so nothing was recorded: ${clip(reply, 200)}`], reply, t);
    const gate = gateDate(t);
    if (acted && gate) return settle(A, { done: 'parked', why: 'a time gate', park: { until: gate, why: 'A time gate: you answered, and it stays open until its date.' } });
    if (!await put(A, { state: 'checking' })) return;
    let v;
    checking.add(A.id);
    try { v = JSON.parse(await deps.run(['answer', A.key, '--check', '-'], JSON.stringify({ exit: code, reply }), 420000)); }
    catch (e) { v = { verdict: 'error', missing: [], reason: e.message }; } finally { checking.delete(A.id); }
    if (!mine.has(A.id)) return;   // answered anew meanwhile
    // The check takes a while: what happened during it comes first.
    const f2 = await facts(A), r2 = f2 && byRules(A, f2);
    if (r2) return settle(A, r2);
    if (v.verdict === 'error') log.error('chito: answer check', A.key, v.reason);
    const at = v.until ? iso(Date.parse(v.until) + GRACE) : gate;
    if (v.verdict === 'handled' || v.verdict === 'nothing' || (v.verdict === 'error' && acted)) {
      if (t.state === 'done') return settle(A, { done: 'handled', why: v.reason });
      const until = v.verdict === 'error' ? iso(Date.now() + 864e5) : at || iso(Date.now() + RECHECK_DAYS * 864e5);
      return settle(A, { done: 'parked', why: v.reason, park: { until, why: v.verdict === 'error' ? 'Your answer is recorded; the ticket was left open.' : v.reason } });
    }
    return again(A, v.missing?.length ? v.missing : ['nothing was recorded on the ticket'], reply, t);
  }

  function settle(A, r) {
    if (r.done === 'parked') return put(A, { state: 'parked', pid: null }, { phase: 'parked', packet: A.ready_at || null, park: r.park, what: 'parked', note: `answered and open on purpose${r.park.until ? ` until ${r.park.until}` : ''}: ${r.why}` });
    return put(A, { state: 'handled', pid: null }, { what: 'handled', note: r.why });
  }

  // Not handled: the two automatic tries, then the owner.
  async function again(A, missing, reply, t, stage = A.stuck ? 2 : A.stage + 1) {
    if (A.stage === 2) stage = 3;
    A.stuck = false; A.missing = missing; A.last = clip(reply, 1500);
    if (stage > 2) return giveBack(A, missing[0]);
    if (!await put(A, { stage, state: 'sending', cut: true }, { what: 'retried', why: stage === 1 ? 'nudge' : 'fresh', note: `${stage === 1 ? 'the session is resumed with what is missing' : 'a fresh session takes over'}: ${missing.join('; ')}` })) return;
    return dispatch(A, t);
  }

  async function giveBack(A, why) {
    const f = await facts(A), r = f && byRules(A, f), t = f?.ticket;
    if (r) return settle(A, r);   // it got done after all
    if (t?.state === 'done') await deps.run(['move', A.key, 'todo'], null, 60000).catch(e => log.error('chito: reopen', A.key, e.message));
    const tries = Math.max(1, A.runs || 0), times = tries === 1 ? 'once' : `${tries} times`;
    return put(A, { state: 'returned', pid: null }, {
      phase: 'awaiting', packet: A.ready_at || null, what: 'returned', note: `handed back, tried ${times}: ${why}`,
      back: { kind: 'failed', why: clip(why, 300), text: A.text, tries },
      comment: `chito tried this answer ${times} and it is still not done, so it is back with the owner. What failed: ${why}\nThe last session's message:\n${A.last || '(none)'}`,
    });
  }

  // ---- the tick: queued answers, live sessions, runs a restart left behind, parked dates ----
  async function look(A) {
    const now = Date.now(), sid = A.run_session || A.session;
    if (A.state === 'queued') {
      if (A.reason !== 'busy' && now < Date.parse(A.until || 0)) {
        // An account may have room sooner (its limit cleared, another one added).
        if (A.reason !== 'limit' || now - (A.looked || 0) < 4 * tickMs) return;
        A.looked = now;
        const p = await deps.pickAccount();
        if (!p || p.limited_until) return;
      }
      if (A.reason === 'busy') {
        const age = now - Date.parse(A.busy_since || A.sent_at), old = await stillRuns(A.after_pid, A.after_sid);
        if (old && age > RUN_HOURS * 36e5) deps.kill(A.after_pid);
        if (old || deps.bgRuns.has(sid)) return age > BUSY_HOURS * 36e5 ? giveBack(A, 'its session never got free') : undefined;
      }
      return dispatch(A);
    }
    if (A.state === 'delivered') {
      const r = byRules(A, await facts(A));
      if (r) return settle(A, r);
      const age = now - Date.parse(A.delivered_at), live = deps.live(sid);
      if (age < 60e3 || (A.bot && deps.bgRuns.has(`bot-${A.bot}`))) return;
      if (!live) return finish(A, null);
      if (live.status === 'busy') return age > BUSY_HOURS * 36e5 ? giveBack(A, 'its session has been busy for hours without acting on it') : undefined;
      if (age < IDLE_MIN * 60e3) return;
      // Idle at its prompt. It can't be resumed while it is open, so the next try is a fresh session; a message it never
      // read is taken back first, or it would act on the answer too.
      A.stuck = true;
      if (A.msg && JSON.parse(await deps.run(['msg', 'withdraw', String(A.msg), '--json'])).withdrawn)
        return again(A, ['the session that asked sits open in a terminal and never read the answer'], '', null);
      return finish(A, null);
    }
    if (A.state === 'running') {
      const slot = deps.bgRuns.get(sid), own = !!slot && !slot.adopted;   // own: this process gets its exit
      if (own || await stillRuns(A.pid, sid)) {
        if (now - Date.parse(A.started_at) > RUN_HOURS * 36e5) { A.hung = true; deps.kill(A.pid); }
        else if (!slot) deps.bgRuns.set(sid, { pid: A.pid, startedAt: A.started_at, log: A.log, harness: 'claude', adopted: true });
        return;
      }
      return finish(A, null);
    }
    if (A.state === 'checking') return finish(A, null);
    if (A.state === 'sending') {
      const pid = A.run_session ? (await deps.runPids(sid))[0] : null;
      if (pid) return put(A, { state: 'running', pid, started_at: A.started_at || iso(now) });   // it did start
      A.cut = !!A.run_session;
      return dispatch(A);
    }
  }

  async function tick() {
    if (ticking) return ticking;
    return ticking = (async () => {
      // A run adopted from the last chito has no exit to wait for: its slot goes when the process is gone.
      for (const [sid, r] of deps.bgRuns) if (r.adopted && !await stillRuns(r.pid, sid)) deps.bgRuns.delete(sid);
      const known = [...mine.keys()];
      const { pending, parked } = await deps.open();
      // (no awaits in here: the rows are as fresh as the steps taken on them, and a slow check holds up nothing else)
      for (const p of pending) {
        if (working.has(p.key)) continue;
        if (!mine.has(p.id)) { if (!adopt) continue; mine.set(p.id, p); }
        const A = mine.get(p.id);
        step(A, () => look(A));
      }
      for (const id of known) if (mine.has(id) && !pending.some(p => p.id === id) && !working.has(mine.get(id).key)) mine.delete(id);
      if (adopt) for (const p of parked) {
        if (p.until ? Date.parse(p.until) > Date.now() : p.blocked) continue;
        const back = p.until ? { kind: 'date', why: `Parked until ${clockText(p.until)}, and still open now.`, text: p.answer?.text || '' }
          : { kind: 'landed', why: `The work you asked for is done${p.on?.length ? `: ${p.on.join(', ')}` : ''}.`, text: p.answer?.text || '' };
        step(p, () => deps.run(['answer', p.key, '--put', '-'], JSON.stringify({ expect: p.answer?.id || null, from: 'parked', phase: 'awaiting', back, comment: `Back with the owner. ${back.why}` }), 60000));
      }
    })().catch(e => log.error('chito: answers', e.message)).finally(() => { ticking = null; });
  }
  const wake = () => setTimeout(tick, 50).unref();

  return { send, retry, tick, start: () => { timer ||= setInterval(tick, tickMs); timer.unref(); wake(); }, stop: () => clearInterval(timer) };
}

// Where an answer went, in words (the Slack reply).
export function whereText(A) {
  if (A.state === 'queued' && A.reason === 'limit') return `Claude is at its usage limit; it sends at ${clockText(A.until)}, when the limit resets`;
  if (A.state === 'queued' && A.reason === 'busy') return 'its session is busy; it sends as soon as that is done';
  if (A.state === 'queued') return `it could not be sent just now; chito tries again at ${clockText(A.until)}`;
  if (A.state === 'delivered') return 'sent to the running session; it picks it up on its next step';
  return 'sent to its session, which is answering in the background; chito checks that it gets done';
}
