// Teams (bl team): the level above projects. Read through `bl ... --json` (never the DB directly), plus the
// pulse's number tiles from ~/.backlog/scheduled/mapcouch-pulse/latest-teams.json, which MC-PULSE writes:
//   {"at": iso, "pulse_url": url, "teams": {"GROWTH": [{"name", "value", "delta", "good": "up"|"down"}, ...]}}
// A team can also have its own file, ~/.backlog/team-tiles/KEY.json, written by whatever measures it (COST: a weekly script):
//   {"at": iso, "url": report url, "tiles": [{"name", "value", "delta", "good"}, ...]}
// Its tiles come first and win over the pulse's of the same name, so the pulse can't overwrite them (MC-COST-6).
// The board groups projects by team with /api/teams; the team page (/teams/KEY) adds /api/teams/KEY.
import { keepFresh } from './fresh.js';
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './index.js';

const BL_HOME = process.env.BL_HOME || path.join(HOME, '.backlog');
export const PULSE_FILE = process.env.CHITO_PULSE_TEAMS || path.join(BL_HOME, 'scheduled', 'mapcouch-pulse', 'latest-teams.json');
export const TILES_DIR = process.env.CHITO_TEAM_TILES || path.join(BL_HOME, 'team-tiles');
export const TEAM_KEY_RE = /^[A-Z][A-Z0-9_-]{0,30}$/;

const httpUrl = u => (typeof u === 'string' && /^https?:\/\//i.test(u) ? u : null);
function readObj(file) {
  try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); return d && typeof d === 'object' ? d : null; } catch { return null; }
}
// The pulse file, or null when it is missing or unreadable (every tile then shows n/a).
export function readPulse(file = PULSE_FILE) {
  const d = readObj(file);
  if (!d) return null;
  const teams = d.teams && typeof d.teams === 'object' ? d.teams : {};
  return { at: typeof d.at === 'string' ? d.at : null, url: httpUrl(d.pulse_url), teams };
}
// One team's own tiles file, or null when there is none, it is unreadable, or it lacks its stamp (the page shows its age).
export function readTeamTiles(key, dir = TILES_DIR) {
  const d = TEAM_KEY_RE.test(key) ? readObj(path.join(dir, `${key}.json`)) : null;
  return d && typeof d.at === 'string' && Array.isArray(d.tiles) ? { at: d.at, url: httpUrl(d.url), tiles: d.tiles } : null;
}
const sourceOf = own => (own ? { at: own.at, url: own.url } : null);

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() ? v.trim() : null);
// The team's numbers, as named in `bl team set KEY numbers=...` ("sign-ups per week; return rate"), one per tile.
export const numberNames = numbers => String(numbers || '').split(/[;\n]+/).map(s => s.replace(/^[-*•\s]+/, '').trim()).filter(Boolean);

// Tiles: the team's own file, then the pulse's entries it doesn't already have, each in its order; a number the team names
// but neither has is n/a (value null).
export function tilesFor(team, pulse, own = null) {
  const clean = list => (Array.isArray(list) ? list : []).filter(x => x && typeof x.name === 'string' && x.name.trim())
    .map(x => ({ name: x.name.trim(), value: num(x.value), delta: num(x.delta), good: x.good === 'down' ? 'down' : 'up' }));
  const names = list => new Set(list.map(x => x.name.toLowerCase()));
  const mine = clean(own?.tiles), taken = names(mine);
  const got = [...mine, ...clean(pulse?.teams?.[team.key]).filter(x => !taken.has(x.name.toLowerCase()))];
  const have = names(got);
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

// run(args) -> stdout of `bl args`. Each team costs one bl process (~0.25 s for the list), and the board asks on every
// poll, so the list is kept warm (lib/fresh.js, CHITO-23): at most a few seconds old while someone is looking, rebuilt
// in the background. clearTeamsCache (after a board action) makes the next ask wait for fresh data. maxAgeMs is kept
// for callers; the list is never older than it allows plus one build.
const lists = new Map();   // pulseFile + tilesDir -> { fresh, run }
export function clearTeamsCache() { for (const l of lists.values()) l.fresh.clear(); }

// Every team with its tiles, waiting count and projects (desk first), plus the unowned project keys and the pulse stamp.
export async function teamsList(run, { pulseFile = PULSE_FILE, tilesDir = TILES_DIR, maxAgeMs = 5000 } = {}) {
  const k = `${pulseFile}\n${tilesDir}`;
  let l = lists.get(k);
  if (!l) { l = { run }; l.fresh = keepFresh(() => readTeams(l.run, pulseFile, tilesDir), { freshMs: maxAgeMs }); lists.set(k, l); }
  l.run = run;
  return l.fresh.get();
}
async function readTeams(run, pulseFile, tilesDir) {
  const ls = parseJson(await run(['team', 'ls', '--json']), 'team ls');
  const teams = Array.isArray(ls.teams) ? ls.teams : [];
  const [projects, statuses, config] = await Promise.all([
    teams.length ? run(['project', 'ls', '--json']).then(s => parseJson(s, 'project ls')) : [],
    Promise.all(teams.map(t => run(['team', 'status', t.key, '--json']).then(s => parseJson(s, 'team status')).catch(() => null))),
    teams.length ? run(['config', 'global', '--json']).then(s => parseJson(s, 'config')).catch(() => null) : null,
  ]);
  const saved = config?.set?.board_team_order;
  const pulse = readPulse(pulseFile);
  const value = {
    teams: teams.map((t, i) => {
      const st = statuses[i] || {}, own = readTeamTiles(t.key, tilesDir);
      return {
        key: t.key, name: t.name, created: t.created || null, charter: t.charter || '', numbers: t.numbers || '', desk: t.desk || null, repo: t.repo || null,
        projects: (st.projects || []).map(p => p.key),
        waiting: (st.needs_human || []).length,
        failed: (st.failed || []).length, in_flight: (st.in_flight || []).length,
        tiles: tilesFor(t, pulse, own), source: sourceOf(own),
      };
    }),
    unowned: Array.isArray(projects) ? unownedKeys(teams, projects) : [],
    pulse: pulse ? { at: pulse.at, url: pulse.url } : null,
    order: Array.isArray(saved) ? saved.filter(k => typeof k === 'string') : [],   // the board's team-section order (CHITO-50)
  };
  return value;
}

// One team: bl team status (projects with counts, milestones, in flight, failed, needs_human, done_24h), its memo
// (bl team show: the desk's memory notes) and its tiles. null when there is no such team.
export async function teamDetail(run, key, { pulseFile = PULSE_FILE, tilesDir = TILES_DIR } = {}) {
  const k = String(key || '').toUpperCase();
  if (!TEAM_KEY_RE.test(k)) return null;
  let show;
  try { show = parseJson(await run(['team', 'show', k, '--json']), 'team show'); } catch (e) {
    if (/no team|unknown team|not found/i.test(e.message)) return null;
    throw e;
  }
  const st = parseJson(await run(['team', 'status', k, '--json']), 'team status');
  const pulse = readPulse(pulseFile), own = readTeamTiles(k, tilesDir);
  return {
    ...st, key: k, charter: show.charter || '', memo: (show.memo || []).map(n => ({ id: n.id, body: n.body, created: n.created, actor: n.actor })),
    tiles: tilesFor({ key: k, numbers: show.numbers }, pulse, own), source: sourceOf(own), pulse: pulse ? { at: pulse.at, url: pulse.url } : null,
  };
}
