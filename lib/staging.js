// Mapcouch staging: the latest main on this laptop at http://localhost:4800, kept by Mapcouch's own
// scripts/local-main.sh (a launchd job updates it every 30 min). The Deployment tab shows it as a card with
// the commit it runs and an on/off switch: off stops the server and its job to save the laptop's resources,
// on installs the job again, which starts the server on the latest main at once (RunAtLoad).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { HOME } from './index.js';

const PORT = Number(process.env.CHITO_STAGING_PORT || 4800);
export const STAGING_URL = process.env.CHITO_STAGING_URL || `http://localhost:${PORT}`;
const WT = process.env.CHITO_STAGING_WT || path.join(HOME, 'workspace/mapcouch-local');
const STATE = process.env.CHITO_STAGING_HOME || path.join(HOME, 'deploy/mapcouch-local');
const REPO = process.env.CHITO_DEPLOY_REPO || path.join(HOME, 'workspace/mapcouch');
const PLIST = process.env.CHITO_STAGING_PLIST || path.join(HOME, 'Library/LaunchAgents/com.wangtian.mapcouch-local-main.plist');

const run = (cmd, args, opts = {}) => new Promise((resolve, reject) =>
  execFile(cmd, args, { maxBuffer: 1 << 20, timeout: 120000, ...opts }, (err, stdout, stderr) =>
    err ? reject(Object.assign(err, { message: String(stderr || err.message).trim().split('\n').pop() })) : resolve(String(stdout))));

async function healthy() {
  try {
    const r = await fetch(`${STAGING_URL}/healthz`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}

// What the card shows. `on` is whether the keeper job is installed; `up` whether the server answers.
export async function stagingStatus() {
  const [up, log] = await Promise.all([
    healthy(),
    run('git', ['-C', WT, 'log', '-1', '--format=%H%x1f%cI%x1f%s'], { timeout: 5000 }).catch(() => ''),
  ]);
  const [sha, at, subject] = log.trim().split('\x1f');
  return { url: STAGING_URL, on: fs.existsSync(PLIST), up, sha: sha || null, at: at || null, subject: subject || null };
}

// The script's own copy from main (the worktree it keeps), copied out first so its checkout can't rewrite it
// mid-run, as the launchd job does.
function script() {
  const src = [path.join(WT, 'scripts/local-main.sh'), path.join(REPO, 'scripts/local-main.sh')].find(f => fs.existsSync(f));
  if (!src) throw new Error('scripts/local-main.sh not found');
  fs.mkdirSync(STATE, { recursive: true });
  const copy = path.join(STATE, 'local-main.sh');
  fs.copyFileSync(src, copy);
  return copy;
}

let busy = null;
export async function setStaging(on) {
  if (busy) throw new Error('Staging is already switching');
  busy = (async () => {
    const s = script();
    if (on) await run('/bin/bash', [s, 'install']);   // RunAtLoad: the job starts the server on the latest main now
    else { await run('/bin/bash', [s, 'uninstall']); await run('/bin/bash', [s, 'stop']); }
  })();
  try { await busy; } finally { busy = null; }
  return stagingStatus();
}
