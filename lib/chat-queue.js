// Chat while the bot is thinking (CHITO-45): the owner's messages to a busy bot wait here and go out as its next turn.
//
// Two ways in, per message:
//   - queue (Send, Enter): kept here as 'queued' and sent, oldest first and joined into one turn, the moment the bot is
//     no longer thinking (the drain runs every few seconds while anything waits);
//   - steer (Steer, Cmd/Ctrl+Enter): pushed into the RUNNING turn as a `messages` row (`bl msg send`), which bl's hook
//     hands over on the session's next tool call, or as the turn tries to end (the Stop hook blocks it and the same run
//     goes on). Shown as 'steering' until the hook took it ('steered'). If the run ended without taking it (a race with
//     the Stop hook, a crash, a roll to a new session), the drain takes the row back (`bl msg withdraw`, atomic against
//     the hook's delivery) and the message joins the queue in its place, so it is never lost and never sent twice.
// A target that can't be steered (no Claude process holds the session) gets the message queued instead, with a note.
//
// State: one JSON file (default <BL_HOME or ~/.backlog>/chat-queue.json), written whole on every change. An item:
// { id, target ('bot:NAME'), text, mode (queue|steer), state, at, msg?, sentAt?, error?, note? } where state is
// queued | steering | steered | sending | sent | canceled. Finished items are kept for a day (the pane shows them until
// the transcript has them).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_FILE = () => path.join(process.env.BL_HOME || path.join(os.homedir(), '.backlog'), 'chat-queue.json');
const KEEP_MS = 24 * 3600e3;
const RETRY_MS = 30e3;          // a failed send is tried again this much later
export const ACTIVE = new Set(['queued', 'steering', 'sending']);

// deps:
//   busy(target) -> Promise<bool>       the target is in a turn (don't start another one)
//   deliver(target, text) -> Promise<{ ok, busy?, error?, refused? }>   start a turn with this text (busy: someone took
//                                       it first; refused: a Promise<bool>, true when the started run refused the turn)
//   steer(target, text) -> Promise<{ msg } | { error }>        queue a messages row into the running turn
//   msgState(id) -> Promise<{ delivered, via } | null>
//   withdraw(id) -> Promise<bool>       take back an undelivered row (false: the hook delivered it first)
//   onChange?(target)                    the target's cards and pane should be rebuilt
export function createChatQueue(deps, { file = DEFAULT_FILE(), now = () => Date.now() } = {}) {
  let items = load();
  let seq = items.reduce((n, x) => Math.max(n, x.id), 0);
  let passes = 0, lastPass = null;
  let chain = Promise.resolve();
  const locked = fn => { const p = chain.then(fn); chain = p.catch(() => { }); return p; };

  function load() {
    let list = [];
    try { list = JSON.parse(fs.readFileSync(file, 'utf8')).items || []; } catch { list = []; }
    // a send chito was making when it stopped: the turn may or may not have started; never send it again
    for (const x of list) if (x.state === 'sending') Object.assign(x, { state: 'sent', note: 'chito restarted while sending it; check the thread' });
    return list;
  }
  function save() {
    const cut = now() - KEEP_MS;
    items = items.filter(x => ACTIVE.has(x.state) || (x.doneAt || x.at) > cut);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ items }, null, 1));
    fs.renameSync(tmp, file);
  }
  const changed = target => { save(); try { deps.onChange?.(target); } catch { } };
  const finish = (x, state, extra = {}) => Object.assign(x, { state, doneAt: now(), ...extra });

  // Add a message for a busy target. steer: try to push it into the running turn; queued if that can't be done.
  async function add(target, text, { steer = false } = {}) {
    const x = { id: ++seq, target, text, mode: steer ? 'steer' : 'queue', state: 'queued', at: now() };
    if (steer) {   // the item is listed only once the steer is decided, so a drain can't send it meanwhile
      const r = await deps.steer(target, text).catch(e => ({ error: e.message }));
      if (r?.msg) Object.assign(x, { state: 'steering', msg: r.msg });
      else x.note = `can't steer: ${r?.error || 'no running turn to steer'}; queued for the next turn`;
    }
    items.push(x);
    changed(target);
    kick();
    return { ...x };
  }

  // Remove a message before it is sent. A steer the hook already handed over can't be taken back.
  // Cancel and the drain take one lock: both withdraw steers, and only the one that withdrew may say what became of it.
  const cancel = id => locked(() => cancelNow(id));
  async function cancelNow(id) {
    const x = items.find(i => i.id === Number(id));
    if (!x) return { ok: false, error: `no queued message ${id}` };
    if (x.state === 'queued') { finish(x, 'canceled'); changed(x.target); return { ok: true, item: { ...x } }; }
    if (x.state === 'steering') {
      const w = await tryWithdraw(x);
      if (w === null) return { ok: false, error: 'could not reach bl to take it back; try again', item: { ...x } };
      if (w) { finish(x, 'canceled'); changed(x.target); return { ok: true, item: { ...x } }; }
      finish(x, 'steered'); changed(x.target);
      return { ok: false, error: 'too late: it already reached the running turn', item: { ...x } };
    }
    return { ok: false, error: `already ${x.state}`, item: { ...x } };
  }

  // true: taken back; false: the hook handed it over first; null: bl failed, nothing known (the item stays steering)
  const tryWithdraw = x => deps.withdraw(x.msg).then(Boolean, e => { x.error = `bl: ${e.message}`.slice(0, 300); return null; });

  const list = target => items.filter(x => x.target === target).map(x => ({ ...x }));
  const pendingTargets = () => [...new Set(items.filter(x => ACTIVE.has(x.state)).map(x => x.target))];

  // One pass: steers the hook took are 'steered'; for each target that is no longer busy, steers left over go back to
  // the queue, and the queue goes out as one turn. One pass at a time.
  // A drain asked for while one runs gets a fresh pass after it (at most one waits: it sees everything added meanwhile).
  function drain() {
    if (passes >= 2) return lastPass;
    passes++;
    lastPass = locked(drainNow).finally(() => { passes--; });
    return lastPass;
  }
  async function drainNow() {
    for (const target of pendingTargets()) {
      let dirty = false;
      for (const x of items.filter(i => i.target === target && i.state === 'steering')) {
        const m = await deps.msgState(x.msg).catch(() => null);
        if (m?.delivered && m.via !== 'withdrawn') { finish(x, 'steered', { via: m.via }); dirty = true; }
      }
      const waiting = items.filter(i => i.target === target && (i.state === 'queued' || i.state === 'steering'));
      if (!waiting.length) { if (dirty) changed(target); continue; }
      if (await deps.busy(target).catch(() => true)) { if (dirty) changed(target); continue; }
      // idle: a steer the run never took is withdrawn (atomic against the hook) and joins the queue
      let unknown = false;
      for (const x of waiting.filter(i => i.state === 'steering')) {
        const w = await tryWithdraw(x);
        if (w === null) { unknown = true; continue; }
        if (w) Object.assign(x, { state: 'queued', error: undefined, note: 'the turn ended before it could be steered in; sent as the next turn' });
        else finish(x, 'steered', { error: undefined });
        dirty = true;
      }
      if (unknown) { changed(target); continue; }   // a steer in an unknown state: send nothing after it until the next pass
      const batch = items.filter(i => i.target === target && i.state === 'queued' && !(i.retryAt > now())).sort((a, b) => a.at - b.at || a.id - b.id);
      if (!batch.length) { if (dirty) changed(target); continue; }
      for (const x of batch) x.state = 'sending';
      changed(target);
      const text = batch.map(x => x.text).join('\n\n');
      const r = await deps.deliver(target, text).catch(e => ({ ok: false, error: e.message }));
      for (const x of batch) {
        if (r?.ok) finish(x, 'sent', { sentAt: now(), error: undefined, retryAt: undefined, joined: batch.length > 1 ? batch.length : undefined });
        else Object.assign(x, { state: 'queued', ...(r?.busy ? {} : { error: r?.error || 'send failed', retryAt: now() + RETRY_MS }) });
      }
      changed(target);
      // the run may still refuse once started (another run claimed the bot in between): then no turn happened, so the
      // batch goes back to the queue, in its place
      if (r?.ok && r.refused) r.refused.then(no => {
        if (!no) return;
        for (const x of batch) if (x.state === 'sent') Object.assign(x, { state: 'queued', sentAt: undefined, doneAt: undefined, note: 'the bot was busy after all; sent again when it is free' });
        changed(target);
      }).catch(() => { });
    }
  }

  // The drain runs every `every` ms while something waits (and at once after an add).
  let timer = null;
  function kick() { Promise.resolve().then(drain).catch(e => console.error('chito: chat queue:', e.message)); }
  function start(every = 3000) {
    if (timer) return;
    timer = setInterval(() => { if (pendingTargets().length) kick(); }, every);
    timer.unref?.();
    if (pendingTargets().length) kick();
  }
  function stop() { clearInterval(timer); timer = null; }

  return { add, cancel, list, drain, start, stop, pendingTargets };
}
