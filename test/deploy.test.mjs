// The deploy schedule: chito's own cron (CHITO_DEPLOY_CRON), and when a slot starts a deploy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSchedule, nextScheduled, scheduleDecision, prevScheduled, SCHEDULE } from '../lib/deploy.js';

const yml = c => `on:\n  schedule:\n    - cron: '${c}'\n      timezone: America/Los_Angeles\n`;
const at = '2026-11-16T01:04:00Z';   // 5:04 PM Pacific

test('every hour: the next top of the hour', () => {
  assert.equal(nextScheduled(parseSchedule(yml('0 * * * *')), new Date(at)), '2026-11-16T02:00:00.000Z');
});
test('listed Pacific hours: the next one, across midnight', () => {
  assert.equal(nextScheduled(parseSchedule(yml('0 1,2,10 * * *')), new Date(at)), '2026-11-16T09:00:00.000Z');
});
test('no schedule: no next run', () => {
  assert.equal(nextScheduled(parseSchedule('on: workflow_dispatch'), new Date(at)), null);
});

const slot = '2026-11-16T05:00:00.000Z';
test('schedule: deploys the last green commit at the slot only when it is new and nothing ran since', () => {
  const d = o => scheduleDecision({ slot, runs: [], tipSha: 'b', prodSha: 'a', ...o }).act;
  assert.equal(d({}), true);
  assert.equal(d({ tipSha: 'a' }), false);   // main is live
  assert.equal(d({ tipSha: '' }), false);   // main unknown
  assert.equal(d({ tipInLive: true }), false);   // live is newer than main's tip: never deploy backwards
  assert.equal(d({ red: true }), false);   // the brake: the full test run has main red
  assert.equal(d({ runs: [{ status: 'completed', conclusion: 'failure', headSha: 'b', summary: 'blocked: main-health has main red', createdAt: '2026-11-16T04:10:00Z' }] }), true);   // a brake refusal isn't a failed deploy
  assert.equal(d({ runs: [{ status: 'completed', conclusion: 'success', createdAt: '2026-11-16T05:12:00Z' }] }), false);   // ran since
  assert.equal(d({ runs: [{ status: 'in_progress', createdAt: '2026-11-16T04:50:00Z' }] }), false);   // running
  assert.equal(d({ runs: [{ status: 'completed', conclusion: 'failure', headSha: 'b', createdAt: '2026-11-16T04:10:00Z' }] }), false);   // failed on this commit
  assert.equal(d({ runs: [{ status: 'completed', conclusion: 'failure', headSha: 'x', createdAt: '2026-11-16T04:10:00Z' }] }), true);   // a newer green since
});
test('the default schedule is every hour, Pacific', () => {
  assert.deepEqual(SCHEDULE, { crons: ['0 * * * *'], tz: 'America/Los_Angeles' });
  assert.equal(prevScheduled(SCHEDULE, new Date('2026-11-16T05:40:00Z')), slot);
});

test('schedule: a cancelled run holds its commit, with its own reason', () => {
  const slot = '2026-12-03T10:00:00.000Z';
  const runs = [{ status: 'completed', conclusion: 'cancelled', headSha: 'b', createdAt: '2026-12-03T09:10:00Z' }];
  assert.deepEqual(scheduleDecision({ slot, runs, tipSha: 'b', prodSha: 'a' }), { act: false, why: 'the last run of this commit was cancelled' });
  assert.equal(scheduleDecision({ slot, runs, tipSha: 'c', prodSha: 'a' }).act, true);
});
