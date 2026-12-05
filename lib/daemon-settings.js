// Settings → Daemon: the global settings the background daemon reads, each limited to a few fixed values.
export const DAEMON_SETTINGS = {
  daemon_max_parallel: ['1', '2', '3', '4', '6', '8'],
  global_max_parallel: ['2', '4', '6', '8', '12'],
  daemon_max_runs_per_day: ['20', '60', '200', '1000000'],
  model: ['opus', 'sonnet', 'haiku'],
  review: ['self', 'pr', 'ask'],
  max_attempts: ['1', '2', '3'],
  worker_timeout_minutes: ['60', '120', '240'],
  orphan_policy: ['adopt', 'daemon', 'wait'],
  brief_humans: ['true', 'false'],
  wrapup_reports: ['true', 'false'],
};
export function daemonSettingArgs(b) {
  const { key, value } = b || {};
  if (key === 'daemon_enabled') return value === true || value === 'true' ? ['daemon', 'resume'] : value === false || value === 'false' ? ['daemon', 'pause'] : null;
  const allowed = Object.hasOwn(DAEMON_SETTINGS, key) ? DAEMON_SETTINGS[key] : null;
  return allowed && allowed.includes(String(value)) ? ['config', 'global', key, String(value)] : null;
}
