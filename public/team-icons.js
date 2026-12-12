// Team and bot icons: a fixed set of line glyphs, each with its own color. Every team gets one, assigned on the fly
// (no setup when a team or bot is made): a team's key hashes to a slot, and a slot already taken by an earlier team
// in the list moves on to the next free one, so teams on one board never share an icon while there are slots left.
// A team's head bot wears its team's icon; the Chief of Staff has its own (the compass); other bots hash like teams.
// Used by the board's team headers (public/teams.js), the Overview's project cards and the Org tree (public/org.js).

const P = {
  rocket: '<path d="M12 15l-3-3c1.2-4.6 4-7.6 9-9 .3 5-2.7 7.8-6 12z"/><path d="M9 12H5l2.5-3.5H11M12 15v4l3.5-2.5V13"/><path d="M7 17c-1.5.5-2.3 1.8-2.5 3.5 1.7-.2 3-1 3.5-2.5"/>',
  sprout: '<path d="M12 21v-9"/><path d="M12 12c0-4-3-6-7-6 0 4 3 6 7 6zM12 10c0-3.5 2.5-6 7-6 0 4-3 6-7 6z"/>',
  coin: '<circle cx="12" cy="12" r="8.5"/><path d="M14.8 9.2c-.5-.9-1.6-1.4-2.8-1.4-1.6 0-2.8.8-2.8 2.1 0 2.9 5.8 1.4 5.8 4.3 0 1.3-1.3 2.1-3 2.1-1.3 0-2.4-.6-2.9-1.5M12 6.3v1.5M12 16.7v1.2"/>',
  wrench: '<path d="M14.5 6.5a4 4 0 0 0 5 5L12 19a2.1 2.1 0 0 1-3-3l7.5-7.5"/><path d="M14.5 6.5L17 4l3 3-2.5 2.5"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8"/><circle cx="12" cy="12" r="6.5"/>',
  flag: '<path d="M5 21V4"/><path d="M5 4h11l-2 4 2 4H5"/>',
  flask: '<path d="M9.5 3h5M10 3v6l-5 9a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3l-5-9V3"/><path d="M7.5 15h9"/>',
  megaphone: '<path d="M4 10v4h3l8 4V6L7 10H4z"/><path d="M7 14l1.5 5h2.5l-1-4.5M18 9.5a3 3 0 0 1 0 5"/>',
  briefcase: '<rect x="3.5" y="7" width="17" height="12" rx="2"/><path d="M9 7V5h6v2M3.5 12.5h17"/>',
  anchor: '<circle cx="12" cy="5.5" r="2"/><path d="M12 7.5V21M8 11h8"/><path d="M4.5 14a7.5 7.5 0 0 0 15 0"/>',
  bolt: '<path d="M13 3L5 13.5h6L10 21l8-10.5h-6z"/>',
  mountain: '<path d="M3 19l6.5-11 4 6.5 2-3L21 19z"/><path d="M8 10.5l1.5 1.5 1.5-1.5"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.5 3.5 5.5 3.5 8.5s-1 6-3.5 8.5c-2.5-2.5-3.5-5.5-3.5-8.5s1-6 3.5-8.5z"/>',
  book: '<path d="M4 5.5C6.5 4.5 9.5 4.5 12 6c2.5-1.5 5.5-1.5 8-.5V19c-2.5-1-5.5-1-8 .5-2.5-1.5-5.5-1.5-8-.5z"/><path d="M12 6v13.5"/>',
  target: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r=".9" class="fill"/>',
  shield: '<path d="M12 3l7.5 3v5.5c0 4.5-3.2 8-7.5 9.5-4.3-1.5-7.5-5-7.5-9.5V6z"/><path d="M8.8 12l2.2 2.2 4.2-4.4"/>',
  compass: '<circle cx="12" cy="12" r="8.5"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>',
};
// [glyph, hue] slots; the hues are spread so neighbours on a board differ. The compass is kept for the Chief of Staff.
const SLOTS = [
  ['rocket', 25], ['sprout', 150], ['coin', 75], ['wrench', 245], ['megaphone', 330], ['shield', 200], ['flask', 290],
  ['flag', 50], ['globe', 225], ['bolt', 95], ['briefcase', 15], ['anchor', 265], ['mountain', 170], ['book', 310],
  ['target', 0], ['gear', 125],
];
const COS = ['compass', 350];

const hash = s => { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
// key → slot index for every team on the board, oldest team first (by created, then key), so a new team never takes
// an older team's icon.
let lastKeys = '', lastMap = new Map();
function slotsFor(keys) {
  const sig = keys.join('|');
  if (sig === lastKeys) return lastMap;
  const taken = new Set(), map = new Map();
  for (const k of keys) {
    let i = hash(k) % SLOTS.length;
    for (let n = 0; n < SLOTS.length && taken.has(i); n++) i = (i + 1) % SLOTS.length;
    taken.add(i); map.set(k, i);
  }
  lastKeys = sig; lastMap = map;
  return map;
}

// { glyph, hue } for a team key, given every team on the board (teams: [{ key, created }]).
const byAge = (a, b) => String(a.created || '').localeCompare(String(b.created || '')) || String(a.key).localeCompare(String(b.key));
export function teamLook(key, teams = []) {
  const keys = [...teams].sort(byAge).map(t => t.key);
  if (!keys.includes(key)) keys.push(key);
  const [glyph, hue] = SLOTS[slotsFor(keys).get(key)];
  return { glyph, hue };
}
// A bot: its team's look when it has one; the Chief of Staff's compass; else hashed from its name.
export function botLook(bot, teams = []) {
  if (bot?.role === 'cos') return { glyph: COS[0], hue: COS[1] };
  if (bot?.team) return teamLook(bot.team, teams);
  const [glyph, hue] = SLOTS[hash(bot?.name || '') % SLOTS.length];
  return { glyph, hue };
}

// The icon itself: a round badge tinted with the look's hue; size in px. Decorative (aria-hidden), the name sits next to it.
export function iconEl({ glyph, hue }, size = 22, cls = '') {
  const s = document.createElement('span');
  s.className = `tm-ic${cls ? ' ' + cls : ''}`;
  s.style.setProperty('--tm-hue', String(hue));
  s.style.setProperty('--tm-ic-size', `${size}px`);
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = `<svg viewBox="0 0 24 24">${P[glyph] || P.flag}</svg>`;
  return s;
}
export const GLYPHS = Object.keys(P);
