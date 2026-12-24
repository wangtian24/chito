// Decisions in Slack (CHITO-35): every ticket waiting on the owner (a handoff or briefing awaiting an answer, a human
// "Decide:"/go-no-go ticket) gets one thread in the decisions channel (CHITO-39: settings.decisionsChannel, else the
// work-orders channel), posted as tsuki. The top message has its own
// emoji (DECIDE_EMOJI, used for nothing else there), the ticket and a one-line TL;DR; the first reply has the decision,
// every option numbered, and the links to look at. A reply in the thread is the decision: "2" picks option 2, anything
// else is sent as written. It goes where chito's own handoff form sends it (the waiting session, headless) or, for a
// ticket with no session, becomes the ticket's decision (comment + resolve) so the daemon carries on.
// Once per ticket; a question raised again after an answer gets a new post in the same thread; a ticket answered,
// done or canceled elsewhere is said so in the thread. State: st.decisions in ~/.backlog/work-orders.json.
// The first run posts only the projects in settings.decisionsBackfill; whatever else is waiting then is recorded
// without a post (no flood), and from then on everything new is posted.
// Moving (CHITO-39): a thread still waiting on the owner in another channel (the work-orders one, before the decisions
// channel existed) is posted again in `ch`, its entry points at the new thread, and the old one gets a "Moved to" reply.
// The old thread (e.moved) is still read: a late reply there is honored and answered where it was written.
// Order pointers (CHITO-55): a decision for a ticket that came from a work order (deps.orderOf(ticket) → its order
// thread { channel, ts }) also gets one line in that order's thread with the permalink to the decision thread, once per
// post or re-raise (e.raises counts them, e.pointed is the last one pointed to: never twice, even after a restart;
// a failed post is retried on the next 2 checks).
// The first run with this (D.pointersAt unset) points every thread still waiting on the owner (a one-time backfill).
import crypto from 'node:crypto';
import { clockText } from './answers.js';
import { esc, ticketLink, artiLink, brief, outcomeLines } from './work-orders-slack.js';

export const DECIDE_EMOJI = 'raising_hand';   // 🙋 — only decision threads use it in the channel
const TRACK_DAYS = 21;        // read a decision thread this long after its last activity
const NO_BRIEF_MIN = 15;      // a waiting ticket with no briefing started after this long is posted as it is
const FINAL = new Set(['done', 'canceled']);
const MAX_LINKS = 12;

const hash = v => crypto.createHash('sha1').update(JSON.stringify(v ?? null)).digest('hex').slice(0, 12);
const packetOf = t => t.meta?.handoff?.packet || null;
// What the owner is asked, as posted: [{ q, options: [], note }]. From the handoff packet, else options written in the
// ticket body ("A: …" / "1. …" lines), else go / no-go for a go/no-go ticket, else one free question.
export function asksOf(t) {
  const pk = packetOf(t);
  const asks = (pk?.asks || []).map(a => typeof a === 'string' ? { q: a, options: [] } : { q: a.q || '', options: (a.options || []).map(String), note: a.note || '' }).filter(a => a.q);
  for (const q of pk?.questions || []) if (q && !asks.some(a => a.q === q)) asks.push({ q: String(q), options: [] });
  if (asks.length) return asks;
  const opts = bodyOptions(t.body || '');
  const title = String(t.title || '').replace(/\s*\(human\)\s*$/i, '');
  if (opts.length >= 2) return [{ q: title, options: opts }];
  if (/go\s*\/\s*no-?go|\bgo or\b|\bgo,|- go\b/i.test(title + ' ' + (t.body || '').slice(0, 400))) return [{ q: title, options: ['Go', 'No-go', 'Change something first (say what)'] }];
  return [{ q: title, options: [] }];
}
// Two or more consecutive "A: …", "Option B - …" lines in a body (numbered lines are usually steps, not choices).
export function bodyOptions(body) {
  const re = /^\s*(?:[-*•]\s*)?(?:\*\*)?(?:option\s+)?([A-H])(?:\*\*)?\s*[:).–-]\s+(.{3,})$/;
  let run = [], best = [];
  for (const line of String(body).split('\n')) {
    const m = line.match(re);
    if (m) run.push(m[2].replace(/\*\*/g, '').trim()); else if (line.trim()) { if (run.length > best.length) best = run; run = []; }
  }
  if (run.length > best.length) best = run;
  return best.length >= 2 ? best.slice(0, 9) : [];
}
// Everything to look at: the packet's links, the spec doc, and URLs in the body, packet and comments.
export function linksOf(t) {
  const out = [], seen = new Set();
  const add = (url, label) => {
    url = String(url || '').replace(/[).,;:'"\]>*_`]+$/, '');
    if (!/^https?:\/\//.test(url) || seen.has(url)) return;
    seen.add(url); out.push({ url, label: label || url.replace(/^https?:\/\//, '') });
  };
  for (const l of packetOf(t)?.links || []) add(l.url, l.label);
  if (t.doc_slug) { const a = artiLink(t.doc_slug, `${t.doc_slug} (arti)`); const m = a.match(/^<([^|>]+)/); if (m) add(m[1], `${t.doc_slug} (arti)`); }
  const texts = [t.body, packetOf(t)?.body, ...(t.events || []).filter(e => e.kind === 'comment').slice(-10).map(e => e.body)];
  for (const s of texts) for (const m of String(s || '').matchAll(/https?:\/\/[^\s<>()"'`]+/g)) add(m[0]);
  return out.slice(0, MAX_LINKS);
}
// Changes when a new question is raised (a new packet), not when the ticket is merely touched.
// An answered ticket handed back (meta.handoff.back: the retries failed, a parking date passed) is news too.
export const sigOf = t => { const pk = packetOf(t), b = backOf(t), x = b ? [b.at] : []; return pk ? hash([pk.tldr, pk.summary, pk.asks, pk.questions, ...x]) : hash(['plain', t.title, t.body, ...x]); };
const backOf = t => t.meta?.handoff?.back || null;
// Not a question now: being prepared, answered and in chito's hands, or parked until a date (CHITO-43).
const quiet = h => ['preparing', 'discussing', 'parked'].includes(h.phase);
const tldrOf = t => { const pk = packetOf(t); return brief(pk?.tldr || pk?.summary || t.meta?.tldr?.text || t.body || '', 240); };

export function formatRoot(t) {
  return `:${DECIDE_EMOJI}: *Decide* ${ticketLink(t.key, t.project)}  ${esc(String(t.title || '').replace(/\s*\(human\)\s*$/i, ''))}\n_${esc(t.project)}_ · ${esc(tldrOf(t))}`;
}
export function formatDetail(t, asks, links, { again = false } = {}) {
  const pk = packetOf(t), lines = [];
  const back = backOf(t);
  if (back) {
    lines.push(back.kind === 'failed' ? `:${DECIDE_EMOJI}: *Your answer didn't get done* (tried ${back.tries === 1 ? 'once' : `${back.tries} times`}). What failed: ${esc(brief(back.why, 300))}` : `:${DECIDE_EMOJI}: *Back with you* — ${esc(brief(back.why, 300))}`);
    if (back.text) lines.push('*Your answer, kept:*', ...brief(back.text.replace(/^\[[^\]]* handoff feedback\]\s*(\(from Slack\)\s*)?/, ''), 600).split('\n').map(l => `>${esc(l)}`));
    if (back.kind === 'failed') lines.push('_Reply `retry` to send the same answer again, or answer anew._');
    lines.push('');
  } else if (again) lines.push(`:${DECIDE_EMOJI}: *Asked again* — ${esc(tldrOf(t))}`, '');
  const what = brief(pk?.summary || pk?.tldr || t.body || '', 700);
  if (what) lines.push('*What you are deciding*', esc(what), '');
  const multi = asks.length > 1;
  asks.forEach((a, i) => {
    lines.push(`*${multi ? `Q${i + 1}. ` : ''}${esc(a.q)}*`);
    a.options.forEach((o, j) => lines.push(`${'    '}*${j + 1}.* ${esc(o)}`));
    if (!a.options.length) lines.push('    _Answer in your own words._');
    if (a.note) lines.push(`    _${esc(brief(a.note, 400))}_`);
  });
  if (links.length) lines.push('', '*Look at*', ...links.map(l => `• <${l.url}|${esc(l.label)}>`));
  const how = !asks.some(a => a.options.length) ? 'Reply in this thread with your answer; it goes to the ticket.'
    : multi ? 'Reply in this thread: one number per question in order (`2 1`) or `Q1:2 Q2:1`; anything else goes to the ticket as written.'
    : 'Reply in this thread: a number picks that option (add words after it if you like); anything else goes to the ticket as written.';
  lines.push('', `_${how}_`);
  return lines.join('\n');
}

// A reply → { picks: ["1. q -> option"], text } using the asks as posted. A choice is its number, or its letter when the
// options are written "A: …"; several questions take one choice each in order at the start ("2 1", "B A") or "Q1:2 Q2:A".
export function readReply(text, asks) {
  const raw = String(text || '').trim(), picks = [];
  const idx = (a, tok) => {
    if (/^\d$/.test(tok)) return Number(tok) - 1;
    const L = tok.toUpperCase(), i = a?.options?.findIndex(o => new RegExp(`^\\(?${L}[:).]`, 'i').test(o.trim()));
    return i ?? -1;
  };
  const pick = (qi, tok) => { const a = asks[qi], o = a?.options?.[idx(a, tok)]; if (o) picks.push(`${asks.length > 1 ? `${qi + 1}. ` : ''}${a.q} -> ${o}`); return !!o; };
  const C = '(\\d|[A-Ha-h])';
  let rest = raw;
  if (asks.length === 1) {
    const m = raw.match(new RegExp(`^\\s*(?:option\\s*)?#?${C}(?![\\w'])[.):]?\\s*([\\s\\S]*)$`, 'i'));
    // (a lowercase letter followed by words is the article "a", not option A)
    if (m && !(/^[a-h]$/.test(m[1]) && m[2].trim()) && pick(0, m[1])) rest = m[2].trim();
  } else if (asks.length > 1) {
    const PAIR = new RegExp(`\\bq(\\d)\\s*[:=.-]\\s*${C}(?![\\w'])`, 'gi');   // "Q2:1" (a bare "1-2" is prose)
    const pairs = [...raw.matchAll(PAIR)];
    if (pairs.length) { for (const p of pairs) pick(Number(p[1]) - 1, p[2]); if (picks.length) rest = raw.replace(PAIR, '').replace(/^[\s,;]+/, '').trim(); }
    if (!picks.length) {
      const m = raw.match(new RegExp(`^\\s*((?:${C}\\s*[, ]\\s*)*${C})(?![\\w'])\\s*([\\s\\S]*)$`, 'i'));
      const ns = m ? m[1].split(/[\s,]+/).filter(Boolean) : [];
      const article = ns.some(n => /^[a-h]$/.test(n)) && m[m.length - 1].trim();
      if (ns.length && ns.length <= asks.length && !article && ns.every((n, i) => pick(i, n))) rest = m[m.length - 1].trim();
      else picks.length = 0;
    }
  }
  return { picks, text: rest };
}

// The one line for the order thread: the ticket, a few words of the question, where to answer.
export function formatPointer(t, asks, { link, ch } = {}) {
  const q = brief(asks?.[0]?.q || t.title || '', 90);
  const where = link ? `<${link}|the decision thread>` : `the decision thread in <#${ch}>`;
  return `:${DECIDE_EMOJI}: ${ticketLink(t.key, t.project)} needs your decision${q ? `: “${esc(q)}”` : ''}. See ${where}. _Reply there; a reply here is not the decision._`;
}

// Which work order a ticket came from (CHITO-55): its order thread { channel, ts } or null. index: ticket key → order,
// from the orders' own tickets and their clusters' children; a ticket not filed by an order counts through its cluster
// root (parent) or a source link one step away (a follow-up filed --after one of them, a "Decide:" ticket that blocks one).
export function orderIndex(orders) {
  const ix = new Map();
  for (const o of Object.values(orders || {}).sort((a, b) => Number(a.ts) - Number(b.ts))) {   // newest order wins
    if (!o?.ts || !o.channel) continue;
    const keys = [...(o.tickets || []), ...Object.entries(o.clusters || {}).flatMap(([rk, c]) => [rk, ...(c.keys || []), ...(c.kids || []).map(k => k.key)])];
    for (const k of keys) if (k) ix.set(k, { channel: o.channel, ts: o.ts });
  }
  return ix;
}
export function orderFor(ix, t) {
  if (!t) return null;
  const near = [t.key, t.parent, ...(t.blockers || []).map(b => b?.key || b), ...(t.dependents || []).map(d => d?.key || d)];
  for (const k of near) if (k && ix.has(k)) return ix.get(k);
  return null;
}

const entryAge = e => Math.max(Date.parse(e.activeAt || 0) || 0, Date.parse(e.postedAt || 0) || 0);

// One pass. deps: { waiting() → [ticket with meta], show(key) → ticket with events, answer(session, key, text),
// decide(key, text) }; slack, ch (channel id), me, allowed, settings; post(text) helpers come from tick.
export async function decisionsPass(st, { slack, ch, me, allowed, settings, deps, log = console }) {
  const sum = { posted: 0, replies: 0, resolved: 0, moved: 0, pointed: 0 };
  const D = st.decisions ||= { seededAt: null, tickets: {} };
  const waiting = await deps.waiting();
  const byKey = new Map(waiting.map(t => [t.key, t]));
  const now = () => new Date().toISOString();
  const save = deps.save || (() => {});

  // First run: the backfill projects are posted, the rest is only recorded.
  if (!D.seededAt) {
    const fill = new Set((settings.decisionsBackfill || []).map(p => String(p).toUpperCase()));
    for (const t of waiting) if (!fill.has(t.project)) D.tickets[t.key] = { seeded: true, sig: sigOf(t), firstSeen: now() };
    D.seededAt = now(); save();
  }

  // 1. Replies in open threads: the owner's decision, to the ticket.
  const cutoff = Date.now() - TRACK_DAYS * 864e5;
  for (const [key, e] of Object.entries(D.tickets)) {
    if (!e.ts || entryAge(e) < cutoff) continue;
    for (const th of [{ channel: e.channel || ch, ts: e.ts }, ...(e.moved || [])]) {
      let msgs;
      try { msgs = await slack.replies(th.channel, th.ts); } catch (err) { log.error('[chito] decisions: thread', key, err.message); continue; }
      for (const r of msgs || []) {
        if (!r || r.ts === th.ts || (e.seen ||= []).includes(r.ts) || r.user === me || r.bot_id || !allowed.includes(r.user)) continue;
        if ((r.subtype && !['file_share', 'thread_broadcast'].includes(r.subtype)) || !String(r.text || '').trim() || /^\s*\?/.test(r.text)) continue;
        e.seen.push(r.ts); e.activeAt = now(); save();
        sum.replies++;
        await route(key, e, r, th).catch(async err => {
          log.error('[chito] decisions: route', key, err.message);
          await slack.react(th.channel, r.ts, 'x').catch(() => {});
          await slack.post(th.channel, th.ts, `*Couldn't read that:* ${esc(String(err.message).slice(0, 200))}\n_Reply again in a minute._`).catch(() => {});
        });
        save();
      }
    }
  }

  // 1b. Move threads still waiting on you into this channel (CHITO-39), posting the question as it stands now. One you
  // already answered stays put until its session asks again (then the new question is what moves).
  for (const [key, e] of Object.entries(D.tickets)) {
    if (!e.ts || e.resolved || !e.channel || e.channel === ch || !byKey.has(key)) continue;
    const h = byKey.get(key).meta?.handoff || {};
    if (quiet(h)) continue;
    if (e.answeredAt && !(Date.parse(h.updated || 0) > Date.parse(e.answeredAt) + 5000)) continue;
    try {
      const full = await deps.show(key), asks = asksOf(full), reraised = !!e.answeredAt;
      const old = { channel: e.channel, ts: e.ts, movedAt: now() };
      const ts = await slack.post(ch, undefined, formatRoot(full));
      // (sig stays null until the detail is out, so step 2 posts it if this fails)
      Object.assign(e, { moved: [...(e.moved || []), old], channel: ch, ts, activeAt: now(), detailPending: true, sig: null });
      save();   // the new root is out: never post it twice
      await slack.post(ch, ts, formatDetail(full, asks, linksOf(full)));
      Object.assign(e, { detailPending: false, sig: sigOf(byKey.get(key)), asks, answeredAt: null, phase: h.phase || null, ...(reraised ? { raises: (e.raises || 0) + 1 } : {}) }); save();
      const link = await (slack.permalink ? slack.permalink(ch, ts).catch(() => null) : null);
      await slack.post(old.channel, old.ts, `_Moved to <#${ch}>${link ? `: ${link}` : ''}. Reply there; a reply here still counts._`).catch(err => log.error('[chito] decisions: pointer', key, err.message));
      sum.moved++;
    } catch (err) { log.error('[chito] decisions: move', key, err.message); }
  }

  // 2. New and re-raised questions.
  for (const t of waiting) {
    const h = t.meta?.handoff || {}, e = D.tickets[t.key];
    if (quiet(h)) continue;
    const firstSeen = e?.firstSeen || now();
    if (!e) D.tickets[t.key] = { firstSeen };
    const noBrief = !h.phase && !t.meta?.brief?.pending && (t.meta?.brief?.error || Date.now() - Date.parse(firstSeen) > NO_BRIEF_MIN * 60e3);
    if (h.phase !== 'awaiting' && !noBrief) continue;
    const sig = sigOf(t), cur = D.tickets[t.key];
    const raisedAgain = cur.answeredAt && Date.parse(h.updated || 0) > Date.parse(cur.answeredAt) + 5000;
    if (cur.ts && !cur.resolved && sig === cur.sig && !raisedAgain) continue;
    if (!cur.ts && cur.seeded && sig === cur.sig) continue;
    try {
      const full = await deps.show(t.key);
      const asks = asksOf(full), links = linksOf(full), again = !!cur.ts && !cur.detailPending;
      if (!cur.ts) {
        cur.ts = await slack.post(ch, undefined, formatRoot(full));
        Object.assign(cur, { channel: ch, postedAt: now(), detailPending: true, sig: null });
        save();   // the root is out: never post it twice
      }
      await slack.post(cur.channel || ch, cur.ts, formatDetail(full, asks, links, { again }), again);
      Object.assign(cur, { sig, asks, answeredAt: null, resolved: null, seeded: false, detailPending: false, activeAt: now(), phase: h.phase || null, raises: (cur.raises || 0) + 1 });
      if (again) await slack.unreact(cur.channel || ch, cur.ts, 'white_check_mark');
      sum.posted++; save();
    } catch (err) { log.error('[chito] decisions: post', t.key, err.message); }
  }

  // 2b. Order pointers (CHITO-55). The backfill: threads still waiting on the owner now count as raised once.
  if (deps.orderOf) {
    if (!D.pointersAt) {
      for (const [key, e] of Object.entries(D.tickets)) if (e.ts && !e.resolved && !e.answeredAt && byKey.has(key) && !quiet(byKey.get(key).meta?.handoff || {}) && !e.raises) e.raises = 1;
      D.pointersAt = now(); save();
    }
    for (const [key, e] of Object.entries(D.tickets)) {
      if (!e.ts || e.resolved || e.answeredAt || !byKey.has(key) || quiet(byKey.get(key).meta?.handoff || {}) || !((e.raises || 0) > (e.pointed || 0))) continue;
      const raise = e.raises;
      try {
        const full = await deps.show(key), order = full && await deps.orderOf(full);
        if (!order) { e.pointed = raise; save(); continue; }
        const c = e.channel || ch;
        const link = slack.permalink ? await slack.permalink(c, e.ts).catch(() => null) : null;
        await slack.post(order.channel, order.ts, formatPointer(full, e.asks || asksOf(full), { link, ch: c }));
        e.pointed = raise; e.pointerTries = 0; save();   // right after the post: a restart never repeats it
        sum.pointed++;
      } catch (err) {
        // A failed post is tried again on the next checks, then given up (bot not in the channel, thread gone).
        log.error('[chito] decisions: order pointer', key, err.message);
        if ((e.pointerTries = (e.pointerTries || 0) + 1) >= 3) { e.pointed = raise; e.pointerTries = 0; }
        save();
      }
    }
  }

  // 3. Answered or closed elsewhere: say so in the thread, once.
  for (const [key, e] of Object.entries(D.tickets)) {
    if (!e.ts || e.resolved) continue;
    const t = byKey.get(key), phase = t?.meta?.handoff?.phase;
    try {
      if (t && phase === 'discussing' && !e.answeredAt) {
        e.answeredAt = now(); e.activeAt = now();
        await slack.post(e.channel || ch, e.ts, '_Answered in chito; the session has it. I\'ll say here when it closes._');
        save(); continue;
      }
      // Answered and open on purpose: said once per parking, nothing to decide.
      const park = phase === 'parked' ? t.meta.handoff.park || {} : null;
      if (park && e.parkedAt !== (park.at || park.until || 'yes')) {
        e.parkedAt = park.at || park.until || 'yes'; e.answeredAt ||= now(); e.activeAt = now();
        await slack.post(e.channel || ch, e.ts, `_Your answer is in; nothing more to do. It stays open on purpose${park.until ? ` until ${clockText(park.until)}` : ''}${park.why ? `: ${esc(brief(park.why, 240))}` : '.'}_`);
        save(); continue;
      }
      if (t) continue;   // still waiting, or in hand after an answer
      const full = await deps.show(key).catch(() => null);
      if (!full) continue;
      if (FINAL.has(full.state)) {
        const out = outcomeLines({ ...full, tldr: full.meta?.tldr?.text || '' }).map(l => `>${l}`);
        await slack.post(e.channel || ch, e.ts, [`*Resolved:* ${ticketLink(key, full.project)} is ${full.state}.`, ...out].join('\n'));
        await slack.react(e.channel || ch, e.ts, 'white_check_mark').catch(() => {});
        e.resolved = full.state;
      } else if (!e.answeredAt) {
        await slack.post(e.channel || ch, e.ts, `_No longer waiting on you (now ${esc(String(full.state).replace(/_/g, ' '))}${full.assignee === 'human' ? ', waiting on another ticket' : ''})._`);
        e.resolved = 'moved';
      } else continue;
      e.activeAt = now(); sum.resolved++; save();
    } catch (err) { log.error('[chito] decisions: resolve', key, err.message); }
  }
  return sum;

  async function route(key, e, r, th = { channel: e.channel || ch, ts: e.ts }) {
    const c = th.channel;
    const say = text => slack.post(c, th.ts, text);
    const t = await deps.show(key);
    if (FINAL.has(t.state)) { await say(`_${esc(key)} is already ${t.state}; nothing sent._`); return; }
    // Only while it waits on you: a reply to a ticket that moved on (blocked again, being worked) must not close it.
    if (!byKey.has(key)) { await say(`_${esc(key)} is not waiting on you now (${esc(String(t.state).replace(/_/g, ' '))}); nothing sent. Answer in chito if it still matters: ${ticketLink(key, t.project)}._`); return; }
    const { picks, text } = readReply(r.text, e.asks || asksOf(t));
    const body = [...picks, text].filter(Boolean).join('\n');
    if (!body) return;
    const h = t.meta?.handoff || {}, again = h.back?.kind === 'failed' && deps.retry && /^\s*(retry|try again|send (it )?again|resend)\s*[.!]?\s*$/i.test(r.text);
    const sess = h.session || t.meta?.brief?.session || null;
    await slack.react(c, r.ts, 'eyes').catch(() => {});
    try {
      let how;
      if (again) how = await deps.retry(key);
      else if (sess) { how = await deps.answer(sess, key, `[${key} handoff feedback] (from Slack) ${body}`); }
      else { await deps.decide(key, body); how = 'recorded as the decision; the ticket is closed and its dependents can start'; }
      e.answeredAt = now();
      await slack.unreact(c, r.ts, 'eyes');
      await slack.react(c, r.ts, 'white_check_mark').catch(() => {});
      await say(`*Got it.* ${picks.length ? `${esc(picks.join('; '))}${text ? ` + “${esc(brief(text, 200))}”` : ''}` : `“${esc(brief(text, 300))}”`}\n_${esc(how)}._`);
    } catch (err) {
      await slack.unreact(c, r.ts, 'eyes');
      await slack.react(c, r.ts, 'x').catch(() => {});
      await say(`*Couldn't send that:* ${esc(String(err.message).slice(0, 300))}\n_Reply again, or answer in chito: ${ticketLink(key, t.project)}._`);
    }
  }
}
