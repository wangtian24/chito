// Teams (bl team): the level above projects. Read through `bl ... --json` (never the DB directly), plus the
// pulse's number tiles from ~/.backlog/scheduled/mapcouch-pulse/latest-teams.json, which MC-PULSE writes:
//   {"at": iso, "pulse_url": url, "teams": {"GROWTH": [{"name", "value", "delta", "good": "up"|"down"}, ...]}}
// The board groups projects by team with /api/teams; the team page (/teams/KEY) adds /api/teams/KEY.
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './index.js';

const BL_HOME = process.env.BL_HOME || path.join(HOME, '.backlog');
export const PULSE_FILE = process.env.CHITO_PULSE_TEAMS || path.join(BL_HOME, 'scheduled', 'mapcouch-pulse', 'latest-teams.json');
export const TEAM_KEY_RE = /^[A-Z][A-Z0-9_-]{0,30}$/;

// The pulse file, or null when it is missing or unreadable (every tile then shows n/a).
export function readPulse(file = PULSE_FILE) {
  let d;
  try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!d || typeof d !== 'object') return null;
  const teams = d.teams && typeof d.teams === 'object' ? d.teams : {};
  return { at: typeof d.at === 'string' ? d.at : null, url: typeof d.pulse_url === 'string' && /^https?:\/\//i.test(d.pulse_url) ? d.pulse_url : null, teams };
}

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() ? v.trim() : null);
// The team's numbers, as named in `bl team set KEY numbers=...` ("sign-ups per week; return rate"), one per tile.
export const numberNames = numbers => String(numbers || '').split(/[;\n]+/).map(s => s.replace(/^[-*•\s]+/, '').trim()).filter(Boolean);

// Tiles: the pulse's entries for the team, in its order; a number the team names but the pulse lacks is n/a (value null).
export function tilesFor(team, pulse) {
  const got = (pulse?.teams?.[team.key] || []).filter(x => x && typeof x.name === 'string' && x.name.trim())
    .map(x => ({ name: x.name.trim(), value: num(x.value), delta: num(x.delta), good: x.good === 'down' ? 'down' : 'up' }));
  const have = new Set(got.map(x => x.name.toLowerCase()));
  const missing = numberNames(team.numbers).filter(n => !have.has(n.toLowerCase())).map(name => ({ name, value: null, delta: null, good: 'up' }));
  return [...got, ...missing];
}

const norm = p => (p ? path.resolve(String(p).replace(/^~(?=\/|$)/, HOME)).replace(/\/+$/, '') : '');
// A project is unowned (a warning on the board) only when it has no team but works in some team's repo:
// projects in repos no team claims (chito, side projects) stay out of it. Archived, finished and schedule projects never count.
export function unownedKeys(teams, projects) {
  const repos = new Set(teams.map(t => norm(t.repo)).filter(Boolean));
  const known = new Set(teams.map(t => t.key));
  return projects.filter(p => !(p.team && known.has(p.team)) && !['archived', 'done'].includes(p.status)
    && !(p.meta && typeof p.meta === 'object' && p.meta.schedule) && repos.has(norm(p.repo))).map(p => p.key);
}

function parseJson(s, what) {
  try { return JSON.parse(s); } catch { throw new Error(`bl ${what}: not JSON`); }
}

// run(args) -> stdout of `bl args`. Cached briefly: the board asks on every poll and each team costs one bl process.
// An answer older than maxAgeMs (up to STALE_MS) still goes out at once while a new one is built behind it, so a page
// never waits ~0.25 s on bl (CHITO-23); clearTeamsCache (after a board action) makes the next ask wait for fresh data.
let cache = null, building = null, gen = 0;
const STALE_MS = 60e3;
export function clearTeamsCache() { cache = null; gen++; }

// Every team with its tiles, waiting count and projects (desk first), plus the unowned project keys and the pulse stamp.
export async function teamsList(run, { pulseFile = PULSE_FILE, maxAgeMs = 5000 } = {}) {
  const fresh = cache && cache.pulseFile === pulseFile;
  if (fresh && Date.now() - cache.at < maxAgeMs) return cache.value;
  if (fresh && Date.now() - cache.at < STALE_MS) { if (!building) buildTeams(run, pulseFile).catch(() => { }); return cache.value; }
  return buildTeams(run, pulseFile);
}
function buildTeams(run, pulseFile) {
  if (building && building.pulseFile === pulseFile && building.gen === gen) return building.p;
  const g = gen;
  const p = readTeams(run, pulseFile).then(value => { if (g === gen) cache = { at: Date.now(), pulseFile, value }; return value; })
    .finally(() => { if (building?.p === p) building = null; });
  building = { pulseFile, gen: g, p };
  return p;
}
async function readTeams(run, pulseFile) {
  const ls = parseJson(await run(['team', 'ls', '--json']), 'team ls');
  const teams = Array.isArray(ls.teams) ? ls.teams : [];
  const [projects, statuses] = await Promise.all([
    teams.length ? run(['project', 'ls', '--json']).then(s => parseJson(s, 'project ls')) : [],
    Promise.all(teams.map(t => run(['team', 'status', t.key, '--json']).then(s => parseJson(s, 'team status')).catch(() => null))),
  ]);
  const pulse = readPulse(pulseFile);
  const value = {
    teams: teams.map((t, i) => {
      const st = statuses[i] || {};
      return {
        key: t.key, name: t.name, charter: t.charter || '', numbers: t.numbers || '', desk: t.desk || null, repo: t.repo || null,
        projects: (st.projects || []).map(p => p.key),
        waiting: (st.needs_human || []).length,
        failed: (st.failed || []).length, in_flight: (st.in_flight || []).length,
        tiles: tilesFor(t, pulse),
      };
    }),
    unowned: Array.isArray(projects) ? unownedKeys(teams, projects) : [],
    pulse: pulse ? { at: pulse.at, url: pulse.url } : null,
  };
  return value;
}

// One team: bl team status (projects with counts, milestones, in flight, failed, needs_human, done_24h), its memo
// (bl team show: the desk's memory notes) and its tiles. null when there is no such team.
export async function teamDetail(run, key, { pulseFile = PULSE_FILE } = {}) {
  const k = String(key || '').toUpperCase();
  if (!TEAM_KEY_RE.test(k)) return null;
  let show;
  try { show = parseJson(await run(['team', 'show', k, '--json']), 'team show'); } catch (e) {
    if (/no team|unknown team|not found/i.test(e.message)) return null;
    throw e;
  }
  const st = parseJson(await run(['team', 'status', k, '--json']), 'team status');
  const pulse = readPulse(pulseFile);
  return {
    ...st, key: k, charter: show.charter || '', memo: (show.memo || []).map(n => ({ id: n.id, body: n.body, created: n.created, actor: n.actor })),
    tiles: tilesFor({ key: k, numbers: show.numbers }, pulse), pulse: pulse ? { at: pulse.at, url: pulse.url } : null,
  };
}
