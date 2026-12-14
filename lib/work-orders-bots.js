// Work orders → bots (CHITO-BOTS-14): a message in the work-orders channel can go to a bot instead of the triage.
//   - A prefix names the bot: "to growth: …", "growth: …", "@growth …", "cos: …" (any bot name or team key, any case).
//     A team key whose team has no head yet goes to the Chief of Staff.
//   - Without one, the triage decides: work → tickets as before; a question → the triage answers it itself (it is the
//     Chief of Staff for work orders, CHITO-37); a discussion asking a team's own opinion or plan → that team's head, and
//     the thread is told who it went to. The triage never routes to the CoS bot; only a "cos: …" prefix reaches it.
//   - A reply in that thread continues the conversation with the same bot (bot ask --thread <first inbox id>); a reply
//     with another prefix switches bots.
// The message goes into the bot's inbox with `bl bot ask NAME - --from channel:slack:<thread ts>` (lib/bots.js askBot);
// the answer is polled from the inbox row (lib/backlog.js inboxAnswer) and posted in the thread.
import { esc } from './work-orders-slack.js';
import { askBot } from './bots.js';
import { inboxAnswer } from './backlog.js';

// alias (lowercase) -> { name, role, team, viaTeam? } from `bl bot ls --json` rows.
export function botRoutes(rows) {
  const routes = new Map(), list = Array.isArray(rows) ? rows : [];
  const cos = list.find(b => b.role === 'cos');
  for (const b of list) {
    const r = { name: b.name, role: b.role, team: b.team || null };
    routes.set(String(b.name).toLowerCase(), r);
    if (b.team && b.role === 'head') routes.set(String(b.team).toLowerCase(), r);
  }
  if (cos) {
    for (const a of ['cos', 'chief', 'chief-of-staff']) if (!routes.has(a)) routes.set(a, { name: cos.name, role: 'cos', team: null });
    // a team without a head yet: its key still routes, to the CoS
    for (const b of list) if (b.team && !routes.has(String(b.team).toLowerCase())) routes.set(String(b.team).toLowerCase(), { name: cos.name, role: 'cos', team: null, viaTeam: b.team });
  }
  return routes;
}
// Team keys known from `bl team ls` that have no bot row at all still route to the CoS.
export function addTeams(routes, teams) {
  const cos = [...routes.values()].find(r => r.role === 'cos' && !r.viaTeam);
  if (!cos) return routes;
  for (const t of teams || []) {
    const k = String(t.key || '').toLowerCase();
    if (k && !routes.has(k)) routes.set(k, { ...cos, viaTeam: t.key });
  }
  return routes;
}

// "to growth: x" | "growth: x" | "@growth x" | "@growth: x" → { bot, alias, rest }; else null.
const PREFIX_RE = /^\s*(to\s+@?|@)?([A-Za-z][A-Za-z0-9_-]{0,30})(\s*[:,]|(?=\s)|$)\s*([\s\S]*)$/i;
// Only "@X" may go straight on; "X" and "to X" need a colon, so "To growth sign-ups, write 3 pages" or "Note: …" stay
// work orders (unless a bot is called "note").
export function parsePrefix(text, routes) {
  const m = String(text || '').match(PREFIX_RE);
  if (!m || !routes?.size) return null;
  const lead = m[1], sep = m[3].trim();
  if (sep !== ':' && !(lead === '@' && sep !== ',')) return null;
  const r = routes.get(m[2].toLowerCase());
  if (!r || !m[4].trim()) return null;
  return { bot: r.name, alias: m[2].toLowerCase(), route: r, rest: m[4].trim() };
}

// For the triage prompt: the team heads that can take a team discussion (CHITO-37: not the CoS; the triage is the CoS).
export function routeSection(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter(b => b.role === 'head' && b.team);
  if (!list.length) return [];
  return [
    'Team heads (bots) can take a real team discussion. The heads:',
    ...list.map(b => `- ${b.name}: head of team ${b.team}`),
    'Only when the owner wants a team\'s own opinion, plan or discussion (not a question you can answer by looking things up)',
    'file nothing for it and add "route":{"bot":"<name>","why":"<a few words>"} to the json: the head whose team it belongs to',
    '(`bl team ls` shows the teams and their projects). No head fits, or it spans teams: answer or file it yourself, no route.',
    'Never both answer and route: with a route, leave "answer" null. chito forwards the message to that head and posts its answer.',
    '',
  ];
}

export const who = r => r.role === 'cos' ? `*${esc(r.name)}* (Chief of Staff)` : r.team ? `*${esc(r.name)}* (head of ${esc(r.team)})` : `*${esc(r.name)}*`;
export function formatAsked(r, { why = '', routed = false, viaTeam = null } = {}) {
  const lead = routed ? `*A team discussion, so I asked ${who(r)}*` : `*Asked ${who(r)}*`;
  return [
    lead + (why ? `: ${esc(why)}` : '') + (viaTeam ? `  _(${esc(viaTeam)} has no head yet)_` : ''),
    '_Its answer comes here; reply in this thread to keep talking to it._',
  ].join('\n');
}
export const formatAnswer = (bot, text, more = false) => `*${esc(bot)}${more ? ' (more)' : ''}:*\n${esc(String(text).trim()).slice(0, 3500)}`;

// The message a bot gets: the owner's words, and any attachments by local path.
const unslack = s => String(s || '').replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)').replace(/<(https?:[^>]+)>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
export function askText(text, files = []) {
  const got = files.filter(f => f.path);
  return [unslack(text) || '(no text, only attachments)', ...(got.length ? ['', 'Attached (saved locally, Read them):', ...got.map(f => `- ${f.path}  (${f.name})`)] : [])].join('\n');
}

// Default deps over bl and the backlog DB; tests pass fakes (bots, botAsk, botAnswer).
export function botDeps(run) {
  return {
    bots: async () => {
      const rows = await run(['bot', 'ls', '--json']).then(JSON.parse).catch(() => []);
      const routes = botRoutes(rows);
      const teams = await run(['team', 'ls', '--json']).then(JSON.parse).catch(() => []);
      return { rows, routes: addTeams(routes, Array.isArray(teams) ? teams : teams?.teams) };
    },
    botAsk: (name, text, { from, thread }) => askBot({ run }, name, { text, from, thread }),
    botAnswer: id => inboxAnswer(id),
  };
}
