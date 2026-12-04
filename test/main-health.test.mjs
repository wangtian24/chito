// Mapcouch's last green commit (MC-QUALITY-1): read from main-health's verdicts and status.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readVerdicts, lastGreen, mainHealth } from '../lib/main-health.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-mh-'));
const row = (at, r, sha) => `${at}\t${r}\t${sha}\tnote`;
fs.writeFileSync(path.join(dir, 'verdicts.tsv'), [
  row('2026-12-03T10:00:00Z', 'green', 'aaa'),
  row('2026-12-03T12:00:00Z', 'green-early', 'bbb'),
  row('2026-12-03T13:00:00Z', 'red', 'bbb'),
  'garbage line', '',
].join('\n'));
fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ state: 'red', red_sha: 'bbb', red_suites: 'e2e:x', fix_ticket: 'MC-OPS-1', running_sha: 'ccc', running_since: '2026-12-03T14:00:00Z', every_s: 14400, staging_sha: 'ccc' }));

test('green-early is not a full run, so the last green stays the older full pass', () => {
  assert.deepEqual(readVerdicts(dir).map(v => v.result), ['green', 'red']);
  assert.equal(lastGreen(readVerdicts(dir)).sha, 'aaa');
});
test('mainHealth: last green, the red run, and the run in progress', () => {
  const h = mainHealth(dir);
  assert.equal(h.green.sha, 'aaa');
  assert.deepEqual(h.tested, { sha: 'bbb', at: '2026-12-03T13:00:00Z', result: 'red' });
  assert.deepEqual(h.red, { sha: 'bbb', suites: 'e2e:x', ticket: 'MC-OPS-1' });
  assert.equal(h.running.sha, 'ccc');
  assert.equal(h.nextRun, null);
});
test('no main-health on this machine: nothing green, nothing deploys', () => {
  const h = mainHealth(path.join(dir, 'missing'));
  assert.equal(h.available, false);
  assert.equal(h.green, null);
});
