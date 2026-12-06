// Env for a test chito server: empty session dirs and its own index cache, so it starts in well under a second
// instead of scanning the real ~/.claude/projects (which timed out under `npm test`, CHITO-15) and never prunes
// the live server's ~/.cache/chito index. One fake worker session ("# Backlog ticket KEY: ...") is seeded for a
// ticket from the backlog DB, so the ticket <-> session link tests still have something to find.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { missingDeps } from '../scripts/ensure-deps.mjs';

const BACKLOG_DB = process.env.CHITO_BACKLOG_DB || process.env.BL_DB || path.join(process.env.BL_HOME || path.join(os.homedir(), '.backlog'), 'backlog.db');

async function someTicket() {
  if (!fs.existsSync(BACKLOG_DB)) return null;
  const emit = process.emitWarning;
  process.emitWarning = (w, ...rest) => (String(w).includes('SQLite') ? undefined : emit.call(process, w, ...rest));
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(BACKLOG_DB, { readOnly: true });
    try { return db.prepare("SELECT key, title FROM tickets WHERE key LIKE '%-%' ORDER BY rowid DESC LIMIT 1").get() || null; }
    finally { db.close(); }
  } catch { return null; } finally { process.emitWarning = emit; }
}

export async function scratchEnv() {
  // Without node_modules the page script never loads and browser tests sit out 30s locator timeouts (CHITO-20).
  const missing = missingDeps();
  if (missing.length) throw new Error(`chito deps missing (${missing.join(', ')}): run npm install (npm test does it for you)`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-srv-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  const sub = n => { const p = path.join(dir, n); fs.mkdirSync(p, { recursive: true }); return p; };
  const env = {
    CHITO_PROJECTS_DIR: sub('projects'),
    CHITO_CODEX_SESSIONS_DIR: sub('codex'),
    CHITO_PI_SESSIONS_DIR: sub('pi'),
    CHITO_CACHE_DIR: sub('cache'),
  };
  const tk = await someTicket();
  if (tk) {
    const id = randomUUID(), cwd = sub('work'), ts = new Date().toISOString();
    fs.writeFileSync(path.join(sub('projects/-work'), `${id}.jsonl`), [
      { type: 'user', cwd, sessionId: id, timestamp: ts, message: { role: 'user', content: `# Backlog ticket ${tk.key}: ${tk.title}\n\nTest fixture session.` } },
      { type: 'assistant', cwd, sessionId: id, timestamp: ts, message: { id: 'm1', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'ok' }] } },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');
  }
  return env;
}
