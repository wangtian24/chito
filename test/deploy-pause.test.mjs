// Pausing the deploy schedule persists in a small state file and survives a re-read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-pause-'));
process.env.CHITO_DEPLOY_PAUSE_FILE = path.join(dir, 'state', 'deploy-schedule.json');
const { schedulePause, setSchedulePaused } = await import('../lib/deploy.js');

test('schedule pause: off by default, on after pausing, off after resuming', () => {
  assert.deepEqual(schedulePause(), { paused: false });
  const p = setSchedulePaused(true);
  assert.equal(p.paused, true);
  assert.ok(!Number.isNaN(Date.parse(p.pausedAt)));
  assert.equal(schedulePause().paused, true);
  assert.deepEqual(setSchedulePaused(false), { paused: false });
  assert.deepEqual(schedulePause(), { paused: false });
});

test('schedule pause: a corrupt state file reads as not paused', () => {
  fs.writeFileSync(process.env.CHITO_DEPLOY_PAUSE_FILE, '{nope');
  assert.deepEqual(schedulePause(), { paused: false });
});

test('cancel: only a running deploy that has not started shipping', async () => {
  const { cancellable } = await import('../lib/deploy.js');
  assert.equal(cancellable({ status: 'completed', pid: 1 }).ok, false);
  assert.equal(cancellable({ status: 'in_progress', step: 'test abc1234 (unit + browser suites, ~10 min)', pid: 1 }).ok, true);
  assert.equal(cancellable({ status: 'queued', pid: 1 }).ok, true);
  assert.equal(cancellable({ status: 'in_progress', step: 'ship abc1234 (droplet: db copy, rollback image, rebuild, verify)', pid: 1 }).ok, false);
  assert.equal(cancellable({ status: 'in_progress', step: 'record prod/2026-12-03.1', pid: 1 }).ok, false);
  assert.equal(cancellable({ status: 'in_progress', step: 'resolve main' }).ok, false);
});
