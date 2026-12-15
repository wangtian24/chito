// Claude accounts (bl account, backlog/bin/accounts.py): which config dir (CLAUDE_CONFIG_DIR) chito's own `claude`
// runs use — background sends to a session, work-order triage. bl picks (the global `account` choice, skipping an
// account at its usage limit); chito keeps the last answer, refreshed in the background, so spawns stay synchronous.
// Whoever starts a `claude --resume` awaits accountReady() first: before the first pick there is neither an account
// nor --allow-account-switch, and a session from the other account refuses to resume (CHITO-43).
import { execFile } from 'node:child_process';

const BL = process.env.CHITO_BL || 'bl';
let current = null;   // { name, dir, resume_flags }
let lastAt = 0, loading = null;

const blAccount = (args, input) => new Promise(resolve => {
  const child = execFile(BL, ['account', ...args, '--json'],
    { env: { ...process.env, BL_AGENT: 'chito', CLAUDE_CODE_SESSION_ID: '', BL_TICKET: '' }, timeout: 15000 },
    (err, stdout) => { try { resolve(err ? null : JSON.parse(stdout)); } catch { resolve(null); } });
  child.stdin?.on('error', () => { });
  child.stdin?.end(input ?? undefined);
});

export function refreshAccount() {
  lastAt = Date.now();
  return loading ||= blAccount(['pick']).then(a => { if (a) current = a; return current; }).finally(() => { loading = null; });
}
export const accountReady = async () => current || refreshAccount();

// For the owner's answers (lib/answers.js): any account with quota left; limited_until is set when there is none.
export const pickAnyAccount = () => blAccount(['pick', '--any']);
// Claude said this account is at its limit: bl records it until the reset in `text`, then the same pick again.
export const noteLimited = (name, text) => blAccount(['limited', name], String(text || ''));

export function applyAccount(env, account) {
  if (!account) return env;
  if (account.dir) env.CLAUDE_CONFIG_DIR = account.dir; else delete env.CLAUDE_CONFIG_DIR;
  return env;
}
// env for a `claude` run: CLAUDE_CONFIG_DIR set to the picked account (removed for the default ~/.claude).
export function withAccount(env) {
  if (Date.now() - lastAt > 30000) refreshAccount();
  return applyAccount(env, current);
}
// Extra flags for `claude --resume -p`: with two accounts a session may have started under the other one.
export const resumeFlags = () => (current?.resume_flags || []);
export const accountName = () => current?.name || null;
