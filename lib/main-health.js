// Mapcouch's local CI (MC-QUALITY-1): ~/.backlog/bin/main-health.sh runs the full test suite on main on a schedule
// (every 4 hours while green) and appends each finished run's verdict to verdicts.tsv:
//   <iso time> \t <green|red|green-early> \t <sha> \t <note>
// Deploys ship only the newest commit a full run passed ("last green"), never main's tip. status.json says where
// main-health stands (state, the run in progress, the next full run, the commit staging :4800 runs).
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './index.js';

export const MAIN_HEALTH_DIR = process.env.CHITO_MAIN_HEALTH_DIR || path.join(HOME, '.backlog/main-health');

// Full-run verdicts, oldest first. "green-early" (the red suites pass again, the rest not run yet) is not a full run.
export function readVerdicts(dir = MAIN_HEALTH_DIR) {
  let text = '';
  try { text = fs.readFileSync(path.join(dir, 'verdicts.tsv'), 'utf8'); } catch { return []; }
  return text.split('\n').map(l => l.split('\t')).filter(r => r.length >= 3 && (r[1] === 'green' || r[1] === 'red'))
    .map(([at, result, sha, note]) => ({ at, result, sha, note: note || '' }));
}

// The newest commit a full run passed, or null.
export function lastGreen(verdicts = readVerdicts()) {
  for (let i = verdicts.length - 1; i >= 0; i--) if (verdicts[i].result === 'green') return verdicts[i];
  return null;
}

// What the Deployment tab shows about the scheduled full run.
export function mainHealth(dir = MAIN_HEALTH_DIR) {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')); } catch { /* not set up yet */ }
  const verdicts = readVerdicts(dir), green = lastGreen(verdicts), tested = verdicts.at(-1) || null;
  return {
    available: verdicts.length > 0,
    state: s.state || null,
    green: green ? { sha: green.sha, at: green.at } : null,
    tested: tested ? { sha: tested.sha, at: tested.at, result: tested.result } : null,
    red: s.state === 'red' ? { sha: s.red_sha || null, suites: s.red_suites || null, ticket: s.fix_ticket || null } : null,
    running: s.running_sha ? { sha: s.running_sha, since: s.running_since || null } : null,
    // an ISO time, or "when main moves" while main is red
    nextRun: s.running_sha ? null : (s.next_run || null),
    everyS: s.every_s || null,
    staging: s.staging_sha || null,
    updatedAt: s.updated_at || null,
  };
}
