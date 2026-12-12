// Team icons (public/team-icons.js): every team on a board gets its own glyph, and a team made later never takes an
// older team's icon.
import test from 'node:test';
import assert from 'node:assert/strict';
import { teamLook, botLook, GLYPHS } from '../public/team-icons.js';

const teams = ['BUSINESS', 'GROWTH', 'OPS', 'PROD-ENG'].map((key, i) => ({ key, created: `2026-12-0${i + 1}T00:00:00Z` }));

test('teams on one board get different icons', () => {
  const looks = teams.map(t => teamLook(t.key, teams).glyph);
  assert.equal(new Set(looks).size, teams.length, looks.join(','));
  for (const g of looks) assert.ok(GLYPHS.includes(g));
  const many = Array.from({ length: 16 }, (_, i) => ({ key: `T${i}`, created: `2026-01-${String(i + 1).padStart(2, '0')}` }));
  assert.equal(new Set(many.map(t => teamLook(t.key, many).glyph)).size, 16);
});

test('a new team keeps the older teams\' icons, whatever its key', () => {
  const before = Object.fromEntries(teams.map(t => [t.key, teamLook(t.key, teams).glyph]));
  for (const key of ['AAA', 'DESIGN', 'ZED', 'MARKETING']) {
    const more = [...teams, { key, created: '2026-12-20T00:00:00Z' }];
    for (const t of teams) assert.equal(teamLook(t.key, more).glyph, before[t.key], `${t.key} after adding ${key}`);
  }
});

test('a head bot wears its team\'s icon; the Chief of Staff has the compass', () => {
  assert.deepEqual(botLook({ name: 'growth', role: 'head', team: 'GROWTH' }, teams), teamLook('GROWTH', teams));
  assert.equal(botLook({ name: 'cos', role: 'cos' }, teams).glyph, 'compass');
  assert.equal(botLook({ name: 'cos', role: 'cos', team: 'OPS' }, teams).glyph, 'compass', 'even with a team set');
});
