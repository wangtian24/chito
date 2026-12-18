// Settings → Daemon: the global settings the background daemon reads, each limited to a few fixed values.
export const DAEMON_SETTINGS = {
  daemon_max_parallel: ['1', '2', '3', '4', '6', '8'],
  global_max_parallel: ['2', '4', '6', '8', '12'],
  daemon_max_runs_per_day: ['20', '60', '200', '1000000'],
  daemon_schedule_max: ['0', '1', '2', '3', '4', '6'],
  model: ['opus', 'sonnet', 'haiku'],
  review: ['self', 'pr', 'ask'],
  max_attempts: ['1', '2', '3'],
  worker_timeout_minutes: ['60', '120', '240', '480'],
  long_run_minutes: ['60', '120', '240', '0'],
  orphan_policy: ['adopt', 'daemon', 'wait'],
  brief_humans: ['true', 'false'],
  wrapup_reports: ['true', 'false'],
  account_fallback: ['true', 'false'],
  heat_guard: ['true', 'false'],
  heat_easy_parallel: ['1', '2', '3', '4'],
  heat_freeze: ['true', 'false'],
  heat_release_on_memory: ['true', 'false'],
  heat_calm_minutes: ['2', '5', '10', '20'],
  heat_dm: ['true', 'false'],
};
export function daemonSettingArgs(b) {
  const { key, value } = b || {};
  if (key === 'daemon_enabled') return value === true || value === 'true' ? ['daemon', 'resume'] : value === false || value === 'false' ? ['daemon', 'pause'] : null;
  if (key === 'account') return value === 'auto' || /^[A-Za-z0-9_-]{1,30}$/.test(String(value)) ? ['account', 'use', 'global', String(value)] : null;
  const allowed = Object.hasOwn(DAEMON_SETTINGS, key) ? DAEMON_SETTINGS[key] : null;
  return allowed && allowed.includes(String(value)) ? ['config', 'global', key, String(value)] : null;
}
