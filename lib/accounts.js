// Claude accounts (bl account, backlog/bin/accounts.py): which config dir (CLAUDE_CONFIG_DIR) chito's own `claude`
// runs use — background sends to a session, work-order triage. bl picks (the global `account` choice, skipping an
// account at its usage limit); chito keeps the last answer, refreshed in the background, so spawns stay synchronous.
import { execFile } from 'node:child_process';

const BL = process.env.CHITO_BL || 'bl';
let current = null;   // { name, dir, resume_flags }
let lastAt = 0;

export function refreshAccount() {
  lastAt = Date.now();
  return new Promise(resolve => execFile(BL, ['account', 'pick', '--json'],
    { env: { ...process.env, BL_AGENT: 'chito', CLAUDE_CODE_SESSION_ID: '', BL_TICKET: '' }, timeout: 15000 },
    (err, stdout) => {
      if (!err) { try { current = JSON.parse(stdout); } catch { } }
      resolve(current);
    }));
}

// env for a `claude` run: CLAUDE_CONFIG_DIR set to the picked account (removed for the default ~/.claude).
export function withAccount(env) {
  if (Date.now() - lastAt > 30000) refreshAccount();
  if (!current) return env;
  if (current.dir) env.CLAUDE_CONFIG_DIR = current.dir; else delete env.CLAUDE_CONFIG_DIR;
  return env;
}
// Extra flags for `claude --resume -p`: with two accounts a session may have started under the other one.
export const resumeFlags = () => (current?.resume_flags || []);
export const accountName = () => current?.name || null;
