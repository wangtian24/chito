// Settings → Daemon only ever runs `bl config global` with a listed key and value, or `bl daemon pause|resume`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { daemonSettingArgs } from '../lib/daemon-settings.js';

test('allowed settings map to bl config global', () => {
  assert.deepEqual(daemonSettingArgs({ key: 'daemon_max_parallel', value: 6 }), ['config', 'global', 'daemon_max_parallel', '6']);
  assert.deepEqual(daemonSettingArgs({ key: 'review', value: 'pr' }), ['config', 'global', 'review', 'pr']);
  assert.deepEqual(daemonSettingArgs({ key: 'brief_humans', value: 'false' }), ['config', 'global', 'brief_humans', 'false']);
  assert.deepEqual(daemonSettingArgs({ key: 'heat_guard', value: 'false' }), ['config', 'global', 'heat_guard', 'false']);
  assert.deepEqual(daemonSettingArgs({ key: 'heat_easy_parallel', value: '2' }), ['config', 'global', 'heat_easy_parallel', '2']);
  assert.equal(daemonSettingArgs({ key: 'heat_easy_parallel', value: '9' }), null);
  assert.equal(daemonSettingArgs({ key: 'heat_state', value: '{}' }), null);
  assert.deepEqual(daemonSettingArgs({ key: 'worker_timeout_minutes', value: 480 }), ['config', 'global', 'worker_timeout_minutes', '480']);
  assert.deepEqual(daemonSettingArgs({ key: 'long_run_minutes', value: 0 }), ['config', 'global', 'long_run_minutes', '0']);
});

test('pause and resume go through bl daemon', () => {
  assert.deepEqual(daemonSettingArgs({ key: 'daemon_enabled', value: false }), ['daemon', 'pause']);
  assert.deepEqual(daemonSettingArgs({ key: 'daemon_enabled', value: true }), ['daemon', 'resume']);
});

test('anything else is refused', () => {
  for (const b of [{ key: 'worker_cmd', value: 'rm -rf /' }, { key: 'daemon_max_parallel', value: 99 }, { key: 'model', value: 'gpt' },
    { key: '__proto__', value: '1' }, { key: 'toString', value: '1' }, { key: 'daemon_enabled', value: 'maybe' }, null, {}])
    assert.equal(daemonSettingArgs(b), null, JSON.stringify(b));
});
