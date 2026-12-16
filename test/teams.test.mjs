// Teams API (lib/teams.js): tiles from the pulse's latest-teams.json (n/a when it or a number is missing), which projects
// count as unowned, and teamsList / teamDetail over real `bl team ... --json` on a scratch backlog DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readPulse, readTeamTiles, tilesFor, numberNames, unownedKeys, teamsList, teamDetail, clearTeamsCache } from '../lib/teams.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BL = path.join(ROOT, 'backlog/bin/bl');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-teams-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const env = { ...process.env, BL_HOME: tmp, BL_DB: path.join(tmp, 't.db'), BL_AGENT: 'test', CLAUDE_CODE_SESSION_ID: '', BL_TICKET: '' };
const run = (args, input) => new Promise((ok, fail) => {
  const c = execFile('python3', [BL, ...args], { env, timeout: 30000 }, (err, out, errOut) => (err ? fail(new Error(errOut || err.message)) : ok(out)));
  c.stdin.end(input ?? '');   // bl reads a body from stdin when it is not a terminal
});
const pulseAt = (name, data) => { const f = path.join(tmp, name); fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data)); return f; };
const MISSING = path.join(tmp, 'nope', 'latest-teams.json');

test('readPulse: null for a missing or broken file, the stamp and teams otherwise', () => {
  assert.equal(readPulse(MISSING), null);
  assert.equal(readPulse(pulseAt('bad.json', '{not json')), null);
  const p = readPulse(pulseAt('ok.json', { at: '2026-12-05T16:00:00Z', pulse_url: 'https://arti.example/s/pulse', teams: { GROWTH: [] } }));
  assert.deepEqual(p, { at: '2026-12-05T16:00:00Z', url: 'https://arti.example/s/pulse', teams: { GROWTH: [] } });
  assert.equal(readPulse(pulseAt('js.json', { at: 'x', pulse_url: 'javascript:alert(1)' })).url, null);   // only http(s) links
});

test('tilesFor: pulse entries in order, numbers the team names but the pulse lacks are n/a', () => {
  assert.deepEqual(numberNames('sign-ups per week; return rate\n- 5xx rate'), ['sign-ups per week', 'return rate', '5xx rate']);
  const team = { key: 'GROWTH', numbers: 'Sign-ups per week; Return rate week 1' };
  const pulse = { teams: { GROWTH: [{ name: 'Sign-ups per week', value: 42, delta: 7, good: 'up' }, { name: 'Bounce', value: '31%', delta: -2, good: 'down' }, { value: 3 }] } };
  assert.deepEqual(tilesFor(team, pulse), [
    { name: 'Sign-ups per week', value: 42, delta: 7, good: 'up' },
    { name: 'Bounce', value: '31%', delta: -2, good: 'down' },
    { name: 'Return rate week 1', value: null, delta: null, good: 'up' },
  ]);
  // no pulse at all: every named number is n/a; no numbers and no pulse: no tiles
  assert.deepEqual(tilesFor(team, null).map(x => x.value), [null, null]);
  assert.deepEqual(tilesFor({ key: 'OPS', numbers: '' }, null), []);
});

test('a team\'s own tiles file wins over the pulse, per name and whatever the case', () => {
  const dir = path.join(tmp, 'own'); fs.mkdirSync(dir, { recursive: true });
  const put = (key, data) => fs.writeFileSync(path.join(dir, `${key}.json`), typeof data === 'string' ? data : JSON.stringify(data));
  put('COST', { at: '2026-12-16T22:00:00Z', url: 'https://arti.example/s/cost', tiles: [{ name: 'Cost/PR', value: '$5.82', delta: '+19%', good: 'down' }] });
  put('BAD', '{nope'); put('ODD', { tiles: 'x' }); put('NOAT', { tiles: [] }); put('JS', { at: '2026-12-16T22:00:00Z', url: 'javascript:alert(1)', tiles: [] });
  const own = readTeamTiles('COST', dir);
  assert.equal(own.at, '2026-12-16T22:00:00Z'); assert.equal(own.url, 'https://arti.example/s/cost');
  for (const k of ['NONE', 'BAD', 'ODD', 'NOAT', '../own/COST']) assert.equal(readTeamTiles(k, dir), null);
  assert.equal(readTeamTiles('JS', dir).url, null);
  const pulse = { teams: { COST: [{ name: 'cost/pr', value: 'n/a', good: 'up' }, { name: 'Spend', value: 9 }] } };
  assert.deepEqual(tilesFor({ key: 'COST', numbers: 'Cost/PR; Cost/Report' }, pulse, own), [
    { name: 'Cost/PR', value: '$5.82', delta: '+19%', good: 'down' },
    { name: 'Spend', value: 9, delta: null, good: 'up' },
    { name: 'Cost/Report', value: null, delta: null, good: 'up' },
  ]);
});

test('unownedKeys: only no-team projects in some team\'s repo, never archived, done or schedule projects', () => {
  const teams = [{ key: 'GROWTH', repo: '/w/mapcouch/' }];
  const projects = [
    { key: 'MC-SEO', team: 'GROWTH', repo: '/w/mapcouch', status: 'executing' },
    { key: 'MC-OTHER', team: null, repo: '/w/mapcouch', status: 'planning' },
    { key: 'MC-GHOST', team: 'GONE', repo: '/w/mapcouch', status: 'executing' },   // a team that no longer exists
    { key: 'MC-OLD', team: null, repo: '/w/mapcouch', status: 'archived' },
    { key: 'MC-DONE', team: null, repo: '/w/mapcouch', status: 'done' },
    { key: 'MC-PULSE', team: null, repo: '/w/mapcouch', status: 'executing', meta: { schedule: 'MC-PULSE' } },
    { key: 'CHITO', team: null, repo: '/w/chito', status: 'executing' },
  ];
  assert.deepEqual(unownedKeys(teams, projects), ['MC-OTHER', 'MC-GHOST']);
  assert.deepEqual(unownedKeys([{ key: 'X', repo: null }], projects), []);
});

test('teamsList and teamDetail read bl team ... --json (scratch DB), tiles n/a without latest-teams.json', async () => {
  const repo = path.join(tmp, 'mapcouch'), other = path.join(tmp, 'chito');
  fs.mkdirSync(repo); fs.mkdirSync(other);
  await run(['project', 'add', 'MC-SEO', 'SEO', '--repo', repo]);
  await run(['project', 'add', 'MC-LOOSE', 'Loose', '--repo', repo]);
  await run(['project', 'add', 'CHITO', 'chito', '--repo', other]);
  await run(['team', 'add', 'GROWTH', 'Growth', '--desk', 'MC-GROWTH', '--repo', repo, '--charter', 'Get people and keep them.', '--numbers', 'Sign-ups per week; Return rate']);
  await run(['project', 'set', 'MC-SEO', 'team=GROWTH']);
  await run(['add', 'MC-SEO', 'Pick the launch date', '--assignee', 'human']);
  await run(['add', 'MC-SEO', 'Write the post']);
  await run(['memo', 'MC-GROWTH', '--', 'Posts go out Tuesdays.']);

  clearTeamsCache();
  const list = await teamsList(run, { pulseFile: MISSING });
  assert.equal(list.pulse, null);
  assert.equal(list.teams.length, 1);
  const g = list.teams[0];
  assert.equal(g.key, 'GROWTH'); assert.equal(g.desk, 'MC-GROWTH');
  assert.deepEqual(g.projects, ['MC-GROWTH', 'MC-SEO']);   // desk first
  assert.equal(g.waiting, 1);
  assert.deepEqual(g.tiles, [{ name: 'Sign-ups per week', value: null, delta: null, good: 'up' }, { name: 'Return rate', value: null, delta: null, good: 'up' }]);
  assert.deepEqual(list.unowned, ['MC-LOOSE']);   // CHITO is in no team's repo, so it doesn't warn
  assert.deepEqual(list.order, []);   // no saved team-section order yet
  await run(['config', 'global', 'board_team_order', '["OPS","GROWTH"]']);   // what POST /api/teams/order writes
  clearTeamsCache();
  assert.deepEqual((await teamsList(run, { pulseFile: MISSING })).order, ['OPS', 'GROWTH']);

  const pf = pulseAt('latest-teams.json', { at: '2026-12-05T16:00:00Z', pulse_url: 'https://arti.example/s/mapcouch-pulse', teams: { GROWTH: [{ name: 'Sign-ups per week', value: 42, delta: 7, good: 'up' }] } });
  clearTeamsCache();
  const withPulse = await teamsList(run, { pulseFile: pf });
  assert.deepEqual(withPulse.pulse, { at: '2026-12-05T16:00:00Z', url: 'https://arti.example/s/mapcouch-pulse' });
  assert.deepEqual(withPulse.teams[0].tiles.map(x => x.value), [42, null]);

  const tilesDir = path.join(tmp, 'team-tiles'); fs.mkdirSync(tilesDir);
  fs.writeFileSync(path.join(tilesDir, 'GROWTH.json'), JSON.stringify({ at: '2026-12-16T22:00:00Z', url: 'https://arti.example/s/own', tiles: [{ name: 'Return rate', value: '16%', delta: '-1%' }] }));
  const withOwn = (await teamsList(run, { pulseFile: pf, tilesDir })).teams[0];
  assert.deepEqual(withOwn.tiles.map(x => [x.name, x.value]), [['Return rate', '16%'], ['Sign-ups per week', 42]]);
  assert.deepEqual(withOwn.source, { at: '2026-12-16T22:00:00Z', url: 'https://arti.example/s/own' });
  assert.equal((await teamDetail(run, 'growth', { pulseFile: pf, tilesDir })).source.url, 'https://arti.example/s/own');
  assert.equal(withPulse.teams[0].source, null);

  const d = await teamDetail(run, 'growth', { pulseFile: MISSING });
  assert.equal(d.key, 'GROWTH'); assert.equal(d.charter, 'Get people and keep them.');
  assert.deepEqual(d.memo.map(n => n.body), ['Posts go out Tuesdays.']);
  assert.deepEqual(d.needs_human.map(x => x.title), ['Pick the launch date']);
  assert.equal(d.pulse, null);
  assert.equal(await teamDetail(run, 'NOPE', { pulseFile: MISSING }), null);
  assert.equal(await teamDetail(run, '../x', { pulseFile: MISSING }), null);
});

test('teamsList with no teams: empty, and no project counts as unowned', async () => {
  clearTeamsCache();
  const fake = async args => (args[1] === 'ls' && args[0] === 'team' ? JSON.stringify({ teams: [], unowned: ['A', 'B'] }) : '[]');
  assert.deepEqual(await teamsList(fake, { pulseFile: MISSING }), { teams: [], unowned: [], pulse: null, order: [] });
});
