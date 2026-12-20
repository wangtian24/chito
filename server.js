// chito — local web UI for Claude Code sessions.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { scan, scanGeneration, getMeta, getOtherItems, mergeArtiDocs, HOME, PROJECTS_DIR } from './lib/index.js';
import { loadTranscript } from './lib/transcript.js';
import { prStates } from './lib/github.js';
import { artiList, joinDocs } from './lib/arti.js';
import { BACKLOG_DB, backlogSummary, backlogTicket, ticketAlias, showcaseFile, sessionTickets, sessionMessages, searchTickets, answerFacts, openAnswers, inboxUnread, inboxAnswer, botOfSession, projectKeys } from './lib/backlog.js';
import { workerModel, OPUS_SOL } from './lib/worker-models.js';
import { statsSummary } from './lib/stats.js';
import { deploySummary, triggerDeploy, cancelDeploy, startDeploySchedule, runLog, setSchedulePaused } from './lib/deploy.js';
import { startPrFeed, prFeedStatus } from './lib/pr-feed.js';
import { setStaging } from './lib/staging.js';
import { DAEMON_SETTINGS, daemonSettingArgs } from './lib/daemon-settings.js';
import { withAccount, applyAccount, resumeFlags, refreshAccount, accountReady, pickAnyAccount, noteLimited } from './lib/accounts.js';
import { createAnswers, whereText } from './lib/answers.js';
import { teamsList, teamDetail, clearTeamsCache, TEAM_KEY_RE } from './lib/teams.js';
import { handleBots, sendToBot, openBot, invalidateBots, warmBots, botQueueDeps } from './lib/bots.js';
import { createChatQueue } from './lib/chat-queue.js';
import { workOrdersStatus, saveSettings as saveWorkOrders, checkNow as checkWorkOrders, startWorkOrders, flushTeamsPosts } from './lib/work-orders.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// Started by launchd, chito gets a bare PATH (/usr/bin:/bin:…) without the folders where claude, gh, codex and pi
// live. Add the usual ones that exist, so background sends, Approve and scheduled deploys can find their tools.
{
  const home = process.env.HOME || HOME;
  const extra = [path.join(home, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.pi/agent/bin'), path.join(home, '.claude/local')]
    .filter(d => fs.existsSync(d));
  const have = new Set((process.env.PATH || '').split(':'));
  process.env.PATH = [...extra.filter(d => !have.has(d)), process.env.PATH || '/usr/bin:/bin'].join(':');
}
const PORT = Number(process.env.CHITO_PORT || 8791);
const HOST = process.env.CHITO_HOST || '127.0.0.1';
const TERMINAL = process.env.CHITO_TERMINAL || (fs.existsSync('/Applications/iTerm.app') ? 'iterm' : 'terminal');
const CLAUDE_FLAGS = process.env.CHITO_CLAUDE_FLAGS ?? '--allow-dangerously-skip-permissions';
// Optional local config (not in the repo): ~/.config/chito/config.json, e.g. { "artiBase": "https://arti.example.com" }.
const CONFIG = (() => { try { return JSON.parse(fs.readFileSync(path.join(process.env.HOME || '', '.config', 'chito', 'config.json'), 'utf8')); } catch { return {}; } })();
const ARTI_BASE = process.env.CHITO_ARTI_BASE || CONFIG.artiBase || null;
const BL = process.env.CHITO_BL || CONFIG.blPath || 'bl';

// Backlog controls: a fixed allowlist of `bl` commands (bl stays the only writer of the database).
const KEY_RE = /^[A-Za-z0-9_.-]{1,80}$/;
function blArgs(b) {
  const { action, key, value } = b || {};
  const k = typeof key === 'string' && KEY_RE.test(key) ? key : null;
  switch (action) {
    case 'project-start': case 'project-pause': case 'project-resume': case 'project-plan': case 'project-archive':
      return k && ['project', action.slice(8), k];
    case 'project-executor': return k && ['daemon', 'session', 'auto'].includes(value) && ['project', 'set', k, `executor=${value}`];
    case 'project-models': {
      if (!k || !Array.isArray(value) || !value.length || value.length > 9 || new Set(value).size !== value.length) return null;
      const models = value.map(workerModel);
      return models.every(Boolean) && ['config', k, 'worker_models', JSON.stringify(models.map(({ harness, model }) => ({ harness, model })))];
    }
    case 'project-worker': {
      if (!k) return null;
      if (value === 'inherit') return ['config', k, 'worker_models'];
      if (value === 'opus-sol') return ['config', k, 'worker_models', JSON.stringify(OPUS_SOL)];
      const choice = workerModel(value);
      return choice && ['config', k, 'harness', choice.harness, 'model', choice.model, 'worker_models', '[]'];
    }
    case 'project-account': {   // auto | NAME (then the others when it is at its limit) | NAME! (that account only)
      const m = String(value ?? '').match(/^(auto|[A-Za-z0-9_-]{1,30})(!?)$/);
      if (!k || !m) return null;
      return m[1] === 'auto' ? ['account', 'use', k, 'auto'] : ['account', 'use', k, m[1], m[2] ? '--no-fallback' : '--fallback'];
    }
    case 'account-order': {   // value: names in the order Auto uses them, comma-separated
      const names = String(value ?? '').split(',').filter(n => /^[A-Za-z0-9_-]{1,30}$/.test(n));
      return names.length && ['account', 'order', ...names];
    }
    case 'account-stop-at': case 'provider-stop-at': {   // 50..100 in steps of 5: how full bl may run it
      const v = Number(value);
      return k && Number.isInteger(v) && v >= 50 && v <= 100 && v % 5 === 0 && [action === 'account-stop-at' ? 'account' : 'provider', 'stop-at', k, String(v)];
    }
    case 'provider-workforce': return k && ['on', 'off'].includes(String(value)) && ['provider', 'workforce', k, String(value)];
    case 'account-clear': return (key == null || KEY_RE.test(String(key))) && ['account', 'clear', ...(key ? [String(key)] : [])];
    case 'project-name': {
      const v = String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
      return k && v && ['project', 'set', k, `name=${v}`];
    }
    case 'project-parallel': return k && /^(0|[1-9]|[12][0-9]|3[0-2])$/.test(String(value)) && ['config', `project:${k}`, 'max_parallel', String(value)];
    case 'project-report': return k && ['project', 'report', k, '--request'];
    case 'project-report-hide': return k && ['project', 'report', k, value === false ? '--unhide' : '--hide'];
    case 'project-report-seen': return k && ['project', 'report', k, '--seen'];
    case 'project-evergreen': return k && ['project', 'set', k, `evergreen=${value ? 1 : 0}`];
    case 'daemon-pause': case 'daemon-resume': return ['daemon', action.slice(7)];
    case 'quota-clear': return key == null ? ['quota', 'clear'] : k && ['config', k, 'quota_until', '""'];
    case 'ticket-reopen': case 'ticket-cancel': case 'ticket-approve': return k && [action.slice(7), k, '--reason', 'from chito'];
    case 'ticket-go': return k && ['go', k, ...(value === 'now' ? ['--now'] : [])];
    case 'ticket-resolve': return k && ['resolve', k];
    case 'ticket-approved': return k && ['set', k, `meta.approved=${JSON.stringify({ at: new Date().toISOString(), by: 'human', via: 'chito', notes: typeof value === 'string' ? value.slice(0, 8000) : '' })}`];
    case 'ticket-comment': return k && typeof value === 'string' && value.trim() && value.length <= 8000 && ['comment', k, value.trim()];
    case 'project-instructions': {
      const v = String(value ?? '').trim().slice(0, 4000);
      return k && v !== '-' && ['instructions', k, `--set=${v}`];
    }
    case 'project-memo': {
      const v = String(value ?? '').trim().slice(0, 4000);
      return k && v && v !== '-' && ['memo', k, '--', v];
    }
    case 'note-forget': return /^[1-9][0-9]{0,9}$/.test(String(key)) && ['forget', String(key)];
    case 'ticket-move': return k && ['backlog', 'todo'].includes(value) && ['move', k, value, '--reason', 'from chito'];
    case 'ticket-priority': return k && /^[0-4]$/.test(String(value)) && ['set', k, `priority=${value}`];
    case 'ticket-worker': {
      if (!k) return null;
      if (value === '') return ['set', k, 'harness=', 'model='];
      const choice = workerModel(value);
      return choice && ['set', k, `harness=${choice.harness}`, `model=${choice.model}`];
    }
    case 'milestone-reach': case 'milestone-cancel': return k && ['milestone', action.slice(10), k];
    case 'milestone-accept': case 'milestone-reopen': return k && ['milestone', action.slice(10), k, '--note', 'from chito'];
    case 'ticket-milestone': return k && (value === '' || KEY_RE.test(String(value))) && ['set', k, `milestone=${value || ''}`];
    case 'ticket-handoff': return k && ['preparing', 'awaiting', 'discussing'].includes(value) && ['handoff', k, '--phase', value];
    case 'schedule-pause': case 'schedule-resume': case 'schedule-run': case 'schedule-rm':
      return k && ['schedule', action.slice(9), k, ...(action === 'schedule-run' && value === 'force' ? ['--force'] : [])];
    case 'ticket-assignee': return k && ['', 'human'].includes(value) && ['set', k, `assignee=${value}`];
    default: return null;
  }
}
// Create (bl schedule add) or edit (bl schedule set) a schedule from the Schedules tab's form. The spec goes in on stdin.
const SCHED_KEY_RE = /^[A-Z][A-Z0-9-]{1,30}$/;
function scheduleArgs(b) {
  const str = (v, n) => (typeof v === 'string' ? v : '').trim().slice(0, n);
  const key = str(b?.key, 40).toUpperCase(), name = str(b?.name, 120).replace(/\s+/g, ' ').replace(/^-+\s*/, ''), cron = str(b?.cron, 100).replace(/\s+/g, ' ');
  const tz = str(b?.tz, 64), spec = typeof b?.body === 'string' ? b.body.slice(0, 20000) : '', repo = str(b?.repo, 300);
  const model = str(b?.model, 60), overlap = b?.overlap === 'queue' ? 'queue' : 'skip', lane = b?.lane === 'normal' ? 'normal' : 'schedule';
  if (!SCHED_KEY_RE.test(key)) return { error: 'The key takes capital letters, digits and dashes (2 to 31), like MC-PULSE' };
  if (!name) return { error: 'Give the schedule a name' };
  if (!cron) return { error: 'Say when it runs (a cron line like 0 8 * * *)' };
  if (!/^[A-Za-z0-9_+\-/]+$/.test(tz)) return { error: 'Pick a time zone like America/Los_Angeles' };
  if (repo && !/^[~/]/.test(repo)) return { error: 'The repo is a folder path starting with / or ~' };
  if (model && !/^[A-Za-z0-9._\-/:]+$/.test(model)) return { error: 'Unknown model' };
  if (b?.create) {
    return { key, body: spec, args: ['schedule', 'add', key, name, '--cron', cron, '--tz', tz, '-b', '-', '--overlap', overlap, '--lane', lane,
      ...(repo ? ['--repo', repo] : []), ...(model ? ['--model', model] : [])] };
  }
  return { key, body: spec, args: ['schedule', 'set', key, `name=${name}`, `cron=${cron}`, `tz=${tz}`, 'body=-', `overlap=${overlap}`, `lane=${lane}`, `model=${model}`, `repo=${repo}`] };
}
async function workOrderControl({ action, key, value }) {
  if (action === 'deploy-status') {
    const { deploy } = await deploySummary();
    if (!deploy) return 'Deployments are unavailable on this Chito instance.';
    const active = deploy.run?.databaseId;
    return `Live ${deploy.production?.slice(0, 9) || 'unknown'}, main ${deploy.head?.slice(0, 9) || 'unknown'}. ${deploy.waiting ?? '?'} commits waiting. ${active ? `Active run ${active}.` : 'No deploy running.'}`;
  }
  if (action === 'deploy-run' && (key === 'main' || key === 'previous' || /^prod\/[A-Za-z0-9._-]+$/.test(key))) {
    return `Deploy started. Run ${(await triggerDeploy({ target: key, full: value === true })).id}.`;
  }
  if (action === 'deploy-cancel' && typeof key === 'string' && KEY_RE.test(key)) {
    return JSON.stringify(await cancelDeploy(key));
  }
  if (action === 'deploy-schedule' && typeof value === 'boolean') return JSON.stringify(setSchedulePaused(value));
  if (action === 'deploy-staging' && typeof value === 'boolean') return JSON.stringify(await setStaging(value));
  if (action === 'schedule-save') {
    const spec = scheduleArgs(value);
    if (spec.error) throw new Error(spec.error);
    return blRun(spec.args, spec.body);
  }
  const args = action === 'daemon-setting' ? daemonSettingArgs({ key, value }) : blArgs({ action, key, value });
  if (!args) throw new Error('unknown control or invalid arguments');
  const out = await blRun(args, undefined, 20000, 'chito-work-orders');
  clearTeamsCache(); invalidateBots(); healthCache.at = 0;
  return out || 'Done.';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STATIC = {
  '/app.js': ['public/app.js', 'text/javascript'],
  '/style.css': ['public/style.css', 'text/css'],
  '/backlog.js': ['public/backlog.js', 'text/javascript'],
  '/deploy.js': ['public/deploy.js', 'text/javascript'],
  '/schedules.js': ['public/schedules.js', 'text/javascript'],
  '/schedules.css': ['public/schedules.css', 'text/css'],
  '/providers.js': ['public/providers.js', 'text/javascript'],
  '/providers.css': ['public/providers.css', 'text/css'],
  '/teams.js': ['public/teams.js', 'text/javascript'],
  '/team-icons.js': ['public/team-icons.js', 'text/javascript'],
  '/teams.css': ['public/teams.css', 'text/css'],
  '/org.js': ['public/org.js', 'text/javascript'],
  '/brief.js': ['public/brief.js', 'text/javascript'],
  '/linkify.js': ['public/linkify.js', 'text/javascript'],
  '/arti-url.js': ['public/arti-url.js', 'text/javascript'],
  '/org.css': ['public/org.css', 'text/css'],
  '/work-orders.js': ['public/work-orders.js', 'text/javascript'],
  '/daemon-settings.js': ['public/daemon-settings.js', 'text/javascript'],
  '/team-order.js': ['public/team-order.js', 'text/javascript'],
  '/stats.js': ['public/stats.js', 'text/javascript'],
  '/stats-model.js': ['public/stats-model.js', 'text/javascript'],
  '/stats-insights.js': ['public/stats-insights.js', 'text/javascript'],
  '/stats-charts.js': ['public/stats-charts.js', 'text/javascript'],
  '/stats.css': ['public/stats.css', 'text/css'],
  '/fonts.css': ['public/fonts.css', 'text/css'],
  '/i18n.js': ['public/i18n.js', 'text/javascript'],
  '/i18n/zh-CN.js': ['public/i18n/zh-CN.js', 'text/javascript'],
  '/keys.js': ['public/keys.js', 'text/javascript'],
  '/worker-models.js': ['lib/worker-models.js', 'text/javascript'],
  '/favicon.svg': ['public/favicon.svg', 'image/svg+xml'],
  '/vendor/marked.js': ['node_modules/marked/lib/marked.esm.js', 'text/javascript'],
  '/vendor/purify.js': ['node_modules/dompurify/dist/purify.es.mjs', 'text/javascript'],
};

const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

function resumeCommand(meta, prompt, fork = false) {
  const dir = meta.cwd && fs.existsSync(meta.cwd) ? meta.cwd : HOME;
  if (meta.source === 'pi') return `cd ${shq(dir)} && pi ${fork ? '--fork' : '--session'} ${shq(meta.file)}${prompt ? ' ' + shq(prompt) : ''}`;
  if (meta.source === 'codex') return `cd ${shq(dir)} && codex resume ${shq(meta.id)}${prompt ? ' ' + shq(prompt) : ''}`;
  return `cd ${shq(dir)} && claude --resume ${meta.id}${fork ? ' --fork-session' : ''}${CLAUDE_FLAGS ? ' ' + CLAUDE_FLAGS : ''}${prompt ? ' ' + shq(prompt) : ''}`;
}

// Background sends: resume the session headless (claude -p / codex exec / pi -p) with no terminal window.
// The reply lands in the session's own transcript, which the open view already polls. One run per session at a time.
const BG_LOG_DIR = process.env.CHITO_BG_LOG_DIR || path.join(HOME, '.cache', 'chito', 'bg');
const BG_BIN = { claude: process.env.CHITO_CLAUDE_BIN || 'claude', codex: process.env.CHITO_CODEX_BIN || 'codex', pi: process.env.CHITO_PI_BIN || 'pi' };
const bgRuns = new Map(); // session id -> { pid, startedAt, log, harness }

// A headless turn can't answer permission prompts, so it runs in the mode the session itself last used
// (recorded on each user entry of a Claude transcript). CHITO_BG_PERMISSION_MODE overrides it. A long transcript may
// record its mode only near the top (a daemon's `claude -p --permission-mode bypassPermissions`), so read both ends.
function lastPermissionMode(file) {
  if (process.env.CHITO_BG_PERMISSION_MODE) return process.env.CHITO_BG_PERMISSION_MODE;
  try {
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const chunk = (pos, len) => { const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, pos); return b.toString('utf8'); };
    const tailLen = Math.min(size, 512 * 1024), headLen = Math.min(size - tailLen, 256 * 1024);
    const tail = chunk(size - tailLen, tailLen), head = headLen > 0 ? chunk(0, headLen) : '';
    fs.closeSync(fd);
    const last = t => { const all = [...t.matchAll(/"permissionMode":"([A-Za-z]+)"/g)]; return all.length ? all[all.length - 1][1] : null; };
    return last(tail) || last(head);
  } catch { return null; }
}

// Whatever the mode, a background turn may always run the backlog CLI and read git/gh state: a handoff session answers
// by filing tickets and closing its own, and with nobody to approve a prompt it would otherwise do nothing (CHITO-14).
const BG_ALLOWED_TOOLS = process.env.CHITO_BG_ALLOWED_TOOLS ?? [
  'Bash(bl:*)', 'Bash(git status:*)', 'Bash(git log:*)', 'Bash(git diff:*)', 'Bash(git show:*)', 'Bash(git branch:*)',
  'Bash(git fetch:*)', 'Bash(git rev-parse:*)', 'Bash(gh pr view:*)', 'Bash(gh pr list:*)', 'Bash(gh pr diff:*)',
  'Bash(gh pr checks:*)', 'Bash(gh issue view:*)', 'Bash(gh issue list:*)',
].join(',');

// account flags: resumeFlags() unless given. fresh: a new session with this id instead of a resume (always Claude).
function backgroundArgs(meta, prompt, { accountFlags = resumeFlags(), fresh = false } = {}) {
  if (!fresh) {
    if (meta.source === 'pi') return [BG_BIN.pi, ['--session', meta.file, '-p', prompt]];
    if (meta.source === 'codex') return [BG_BIN.codex, ['exec', 'resume', meta.id, prompt]];
  }
  const mode = lastPermissionMode(meta.file);
  const flags = CLAUDE_FLAGS ? CLAUDE_FLAGS.split(/\s+/).filter(Boolean) : [];
  return [BG_BIN.claude, [fresh ? '--session-id' : '--resume', meta.id, ...accountFlags, ...flags, ...(mode ? ['--permission-mode', mode] : []),
    ...(BG_ALLOWED_TOOLS ? ['--allowedTools', BG_ALLOWED_TOOLS] : []), '-p', prompt]];
}

function bgInfo(id) {
  const r = bgRuns.get(id);
  return r ? { pid: r.pid, startedAt: r.startedAt, log: r.log, harness: r.harness } : null;
}

// Don't let chito's own environment (if it was started inside a Claude Code session) leak into the run.
function bgEnv(account = null) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(BL_|CLAUDE_CODE_)|^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT)$/.test(k)) delete env[k];
  return account ? applyAccount(env, account) : withAccount(env);   // the Claude account bl picks (lib/accounts.js)
}

// cmd overrides what runs ({ bin, args, env, input: text for its stdin }): a bot's turn is `bl bot chat NAME`, with the bot's own flags (lib/bots.js).
async function startBackground(meta, prompt, onExit, cmd = null) {
  if (!cmd && !meta.source) await accountReady();   // its flags and its env must be the same account's (CHITO-43)
  const dir = meta.cwd && fs.existsSync(meta.cwd) ? meta.cwd : HOME;
  const [bin, args] = cmd ? [cmd.bin, cmd.args] : backgroundArgs(meta, prompt);
  fs.mkdirSync(BG_LOG_DIR, { recursive: true });
  const log = path.join(BG_LOG_DIR, `${meta.id}-${Date.now()}.log`);
  const fd = fs.openSync(log, 'a');
  fs.writeSync(fd, `# chito background send ${new Date().toISOString()}\n# cwd: ${dir}\n# ${[bin, ...args.slice(0, -1)].join(' ')} <message>\n\n`);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: dir, detached: true, stdio: [cmd?.input != null ? 'pipe' : 'ignore', fd, fd], env: cmd?.env || bgEnv() });
    fs.closeSync(fd);
    if (cmd?.input != null) { child.stdin.on('error', () => { }); child.stdin.end(cmd.input); }
    child.once('error', e => { bgRuns.delete(meta.id); reject(new Error(`could not start ${bin}: ${e.message}`)); });
    child.once('spawn', () => {
      bgRuns.set(meta.id, { pid: child.pid, startedAt: new Date().toISOString(), log, harness: meta.source || 'claude' });
      child.unref();
      resolve(bgInfo(meta.id));
    });
    child.once('exit', code => {
      bgRuns.delete(meta.id);
      try { fs.appendFileSync(log, `\n# exited ${code}\n`); } catch { }
      if (onExit) Promise.resolve().then(() => onExit(code, log)).catch(e => console.error('chito: after background run:', e.message));
    });
  });
}

// The owner's answers to waiting tickets (lib/answers.js, CHITO-43): sent, checked, retried, queued at a usage limit and
// parked there; what it keeps is on the ticket. Only the live instance picks up answers another one left behind (a
// restart), so a test server on the real backlog never resumes anything by itself.
const answers = createAnswers({
  run: blRun, facts: answerFacts, open: openAnswers, bgRuns, bot: botOfSession,
  getMeta: (id, rescan = false) => { if (rescan) scan(true); return getMeta(id); },
  live: id => liveSessions().get(id) || null,
  sendToBot: (name, text) => sendToBot(BOT_DEPS, name, text, { direct: true }),   // answers keep their own queue (a 409 waits there)
  pickAccount: pickAnyAccount, noteLimited,
  start: (meta, prompt, onExit, { account, flags, fresh }) => {
    if (meta.source && !fresh) return startBackground(meta, prompt, onExit);
    const [bin, args] = backgroundArgs(meta, prompt, { accountFlags: flags, fresh });
    return startBackground(meta, prompt, onExit, { bin, args, env: bgEnv(account) });
  },
  // The processes running this session: its id (pi: its file, named after it) is on the command line.
  runPids: async id => (await run('pgrep', ['-f', '--', `(--resume|--session-id|resume|--session) [^ ]*${id}`]).catch(() => '')).split('\n').map(Number).filter(Boolean),
  kill: pid => { try { process.kill(-pid, 'SIGTERM'); } catch { } setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { } }, 10000).unref(); },   // (runs are detached: each leads its own process group)
}, { adopt: PORT === 8791 || process.env.CHITO_ANSWERS === '1', tickMs: Number(process.env.CHITO_ANSWERS_TICK_MS) || 15000 });
const answerBody = A => ({ ok: true, action: A.state === 'queued' ? 'waiting' : A.state === 'delivered' ? 'queued' : 'background', state: A.state, until: A.until || null, reason: A.reason || null, where: whereText(A), bg: bgInfo(A.run_session || A.session) });

function readBody(req, limit = 200_000) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > limit) { reject(new Error('body too large')); req.destroy(); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

// Live sessions: Claude Code writes ~/.claude/sessions/<pid>.json for each running CLI.
const LIVE_DIR = path.join(HOME, '.claude', 'sessions');
function liveSessions() {
  const out = new Map();
  let files = [];
  try { files = fs.readdirSync(LIVE_DIR).filter(f => f.endsWith('.json')); } catch { return out; }
  for (const f of files) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(LIVE_DIR, f), 'utf8'));
      if (!d.sessionId || !d.pid) continue;
      try { process.kill(d.pid, 0); } catch (e) { if (e.code === 'ESRCH') continue; }
      const prev = out.get(d.sessionId);
      if (!prev || (d.updatedAt || 0) > (prev.updatedAt || 0)) out.set(d.sessionId, { pid: d.pid, status: d.status || null, updatedAt: d.updatedAt || 0 });
    } catch { }
  }
  return out;
}

// bl as chito (not as whatever session started chito), text on stdin.
function blRun(args, input, timeout = 20000, actor = 'chito') {
  return new Promise((resolve, reject) => {
    const child = execFile(BL, args, { env: { ...process.env, BL_AGENT: actor, CLAUDE_CODE_SESSION_ID: '', BL_TICKET: '' }, timeout },
      (err, stdout, stderr) => err ? reject(new Error((stderr || err.message).trim().replace(/^bl: /, ''))) : resolve(stdout.trim()));
    child.stdin.on('error', () => { });   // bl exited before reading: the callback reports it
    if (input != null) child.stdin.end(input);
  });
}

// Project health (CHITO-49): `bl health --json` (dormant, waiting on you/time, stuck on failure, paused), cached 15 s;
// a board action drops the cache so a "Move to todo" shows at once.
let healthCache = { at: 0, p: null };
function backlogHealth() {
  if (healthCache.p && Date.now() - healthCache.at < 15000) return healthCache.p;
  healthCache = { at: Date.now(), p: blRun(['health', '--json']).then(JSON.parse).catch(() => { healthCache.at = 0; return []; }) };
  return healthCache.p;
}

async function daemonSettings() {
  const [status, config, accounts] = await Promise.all([
    blRun(['daemon', 'status', '--json']).then(JSON.parse).catch(e => ({ error: e.message })),
    blRun(['config', 'global', '--json']).then(JSON.parse),
    blRun(['account', 'ls', '--json'], null, 60000).then(JSON.parse).catch(e => ({ error: e.message })),
  ]);
  refreshAccount();
  const names = (accounts.accounts || []).map(a => a.name);
  return { status, effective: config.effective, set: Object.keys(config.set || {}), accounts,
    options: { ...DAEMON_SETTINGS, account: ['auto', ...names] } };
}

// The terminal a live session runs in, or null when it has none (a daemon's `claude -p`).
async function liveTty(pid) {
  const tty = await run('ps', ['-o', 'tty=', '-p', String(pid)]).catch(() => '');
  return tty && tty !== '??' ? tty : null;
}

const run = (cmd, args) => new Promise((resolve, reject) =>
  execFile(cmd, args, (err, stdout, stderr) => err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout.trim())));

const FOCUS_ITERM = [
  'on run argv',
  'set target to item 1 of argv',
  'tell application "iTerm"',
  'repeat with w in windows',
  'repeat with t in tabs of w',
  'repeat with s in sessions of t',
  'if tty of s is target then',
  'select w',
  'tell t to select',
  'tell s to select',
  'if (count of argv) > 1 then tell s to write text (item 2 of argv)',
  'activate',
  'return "found"',
  'end if',
  'end repeat',
  'end repeat',
  'end repeat',
  'end tell',
  'return "missing"',
  'end run',
];

// If the session is already running, focus its iTerm window/tab/pane (and optionally type a message).
async function focusExisting(id, text) {
  const live = liveSessions().get(id);
  if (!live) return null;
  const tty = await run('ps', ['-o', 'tty=', '-p', String(live.pid)]).catch(() => '');
  if (!tty || tty === '??') return { state: 'running-elsewhere', pid: live.pid };
  if (TERMINAL === 'iterm') {
    const argv = ['--', `/dev/${tty}`].concat(text != null ? [text] : []);
    const r = await run('osascript', FOCUS_ITERM.flatMap(l => ['-e', l]).concat(argv)).catch(() => 'missing');
    if (r === 'found') return { state: 'focused', pid: live.pid, tty };
  }
  return { state: 'running-elsewhere', pid: live.pid, tty };
}

function openInTerminal(cmd) {
  const scripts = {
    iterm: [
      'on run argv',
      'tell application "iTerm"',
      'activate',
      'set w to (create window with default profile)',
      'tell current session of w to write text (item 1 of argv)',
      'end tell',
      'end run',
    ],
    terminal: [
      'on run argv',
      'tell application "Terminal"',
      'activate',
      'do script (item 1 of argv)',
      'end tell',
      'end run',
    ],
  };
  const lines = scripts[TERMINAL] || scripts.terminal;
  const args = lines.flatMap(l => ['-e', l]).concat(['--', cmd]);
  return new Promise((resolve, reject) => execFile('osascript', args, (err, _o, stderr) => err ? reject(new Error(stderr || err.message)) : resolve()));
}

const BOT_DEPS = {
  run: blRun, liveSessions, liveTty, getMeta, loadTranscript, sessionMessages, inboxUnread, inboxAnswer, teamsList: () => teamsList(blRun), projectKeys,
  bgRuns, startBackground, focusExisting, openInTerminal, bgEnv, bl: BL, send, readBody,
  blEnv: Object.fromEntries(['BL_HOME', 'BL_DB', 'BL_CLAUDE_BIN', 'BL_CLAUDE_PROJECTS'].filter(k => process.env[k]).map(k => [k, process.env[k]])),
};
// Messages to a busy bot wait here and go out as its next turn, or steer the running one (CHITO-45, lib/chat-queue.js).
// One instance owns the queue file: the live one, or a server on its own scratch backlog (BL_HOME). Any other (a test
// server on the real backlog) has no queue, so a busy bot refuses there as before.
const ownBacklog = process.env.BL_HOME && path.resolve(process.env.BL_HOME) !== path.join(os.homedir(), '.backlog');
if (PORT === 8791 || ownBacklog || process.env.CHITO_CHAT_QUEUE === '1') {
  BOT_DEPS.chatQueue = createChatQueue(botQueueDeps(BOT_DEPS));
}

// Answers go out gzipped when they are big enough to matter (CHITO-23): compression runs on libuv's thread pool, never
// on the event loop, and the gzip of a tagged body is kept by its ETag, so a body the server already compressed (the
// backlog summary, a static file) costs nothing the next time.
const GZIP_MIN = 2048;
const acceptsGzip = res => /\bgzip\b/.test(res.req?.headers?.['accept-encoding'] || '');
const gzCache = new Map();   // etag -> Promise<Buffer>, newest last
function gzipOf(buf, etag = null, level = 4) {
  if (etag && gzCache.has(etag)) return gzCache.get(etag);
  const p = new Promise((resolve, reject) => zlib.gzip(buf, { level }, (e, out) => e ? reject(e) : resolve(out)));
  if (etag) {
    gzCache.set(etag, p);
    p.catch(() => gzCache.delete(etag));
    while (gzCache.size > 40) gzCache.delete(gzCache.keys().next().value);
  }
  return p;
}
function writeBody(res, status, headers, body, etag = null, gz = null) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  if (res.req?.method === 'HEAD' || buf.length < GZIP_MIN || !acceptsGzip(res)) {
    res.writeHead(status, { ...headers, ...(buf.length >= GZIP_MIN ? { vary: 'accept-encoding' } : {}) });
    return res.end(buf);
  }
  (gz ? Promise.resolve(gz) : gzipOf(buf, etag)).then(out => {
    res.writeHead(status, { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' });
    res.end(out);
  }, () => { res.writeHead(status, headers); res.end(buf); });
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const buf = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  writeBody(res, status, { 'content-type': type, 'cache-control': 'no-store' }, buf);
}

// Large JSON the page polls: an ETag lets an unchanged answer go back as a bodiless 304.
const etagOf = body => `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 20)}"`;
function sendTagged(req, res, body, etag = etagOf(body), gz = null) {
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag, 'cache-control': 'no-cache' }); return res.end(); }
  writeBody(res, 200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache', etag }, body, etag, gz);
}

// The page and its scripts: read once per file version, sent with an ETag (a reload asks "changed?" and gets a 304) and
// gzipped once. no-cache, not a max-age: an edited file shows on the next load.
const staticCache = new Map();   // file -> { sig, buf, etag }
function sendStatic(req, res, file, type) {
  const st = fs.statSync(file), sig = `${st.mtimeMs}:${st.size}`;
  let c = staticCache.get(file);
  if (!c || c.sig !== sig) {
    const buf = fs.readFileSync(file);
    c = { sig, buf, etag: etagOf(buf) };
    staticCache.set(file, c);
  }
  if (req.headers['if-none-match'] === c.etag) { res.writeHead(304, { etag: c.etag, 'cache-control': 'no-cache' }); return res.end(); }
  writeBody(res, 200, { 'content-type': type, 'cache-control': 'no-cache', etag: c.etag }, c.buf, c.etag);
}

// The backlog summary is the biggest answer (thousands of tickets) and every open page asks for it, so its JSON is
// kept until the backlog database or the session list changes, and for at most 10 seconds (run liveness and quota
// windows depend on the clock). Callers that arrive while it is being built share the one build. It is built in a
// worker thread (lib/backlog-worker.js), off the event loop; if the worker can't run, here as before.
let backlogCache = null, backlogBuilding = null;
const fileSig = f => { try { const st = fs.statSync(f); return `${st.mtimeMs}:${st.size}`; } catch { return '-'; } };
const SLIM_KEYS = ['id', 'source', 'title', 'lastTime', 'startTime', 'agent', 'prLinks', 'firstPrompt', 'usage', 'subUsage', 'activeMs'];
let blWorker = null, blWorkerSent = new Map(), blWorkerSeq = 0;
const blWorkerWaiting = new Map();
function backlogWorker() {
  if (blWorker) return blWorker;
  const w = new Worker(new URL('./lib/backlog-worker.js', import.meta.url));
  w.unref();
  w.on('message', m => { const p = blWorkerWaiting.get(m.id); blWorkerWaiting.delete(m.id); if (p) m.error ? p.reject(new Error(m.error)) : p.resolve(m); });
  const dead = e => {
    if (blWorker !== w) return;
    blWorker = null; blWorkerSent = new Map();
    for (const p of blWorkerWaiting.values()) p.reject(e || new Error('backlog worker exited'));
    blWorkerWaiting.clear();
  };
  w.on('error', dead); w.on('exit', () => dead());
  return (blWorker = w);
}
async function buildInWorker() {
  const w = backlogWorker();
  const list = scan(), upserts = [], seen = new Set();
  for (const m of list) {
    seen.add(m.id);
    if (blWorkerSent.get(m.id) === m) continue;
    blWorkerSent.set(m.id, m);
    upserts.push(Object.fromEntries(SLIM_KEYS.map(k => [k, m[k]])));
  }
  const removes = [...blWorkerSent.keys()].filter(id => !seen.has(id));
  for (const id of removes) blWorkerSent.delete(id);
  const id = ++blWorkerSeq;
  const r = await new Promise((resolve, reject) => { blWorkerWaiting.set(id, { resolve, reject }); w.postMessage({ id, upserts, removes, extra: { artiBase: ARTI_BASE } }); });
  return { body: Buffer.from(r.body.buffer, r.body.byteOffset, r.body.byteLength), gz: Buffer.from(r.gz.buffer, r.gz.byteOffset, r.gz.byteLength), etag: r.etag };
}
async function backlogBody() {
  const key = `${fileSig(BACKLOG_DB)}|${fileSig(BACKLOG_DB + '-wal')}|${scanGeneration()}`;
  if (backlogCache && backlogCache.key === key && Date.now() - backlogCache.at < 10000) return backlogCache;
  if (!backlogBuilding) backlogBuilding = (async () => {
    try {
      let built;
      try { built = await buildInWorker(); } catch (e) {
        console.error('[chito] backlog worker:', e.message);
        const body = JSON.stringify({ ...(await backlogSummary()), artiBase: ARTI_BASE });
        built = { body, gz: null, etag: etagOf(body) };
      }
      return (backlogCache = { key, at: Date.now(), ...built });
    } finally { backlogBuilding = null; }
  })();
  return backlogBuilding;
}

function listItem(m) {
  return {
    id: m.id, source: m.source || 'claude', title: m.title, customTitle: m.customTitle, aiTitle: m.aiTitle, project: m.project, cwd: m.cwd,
    gitBranch: m.gitBranch, startTime: m.startTime, lastTime: m.lastTime, userTurns: m.userTurns,
    firstPrompt: m.firstPrompt ? m.firstPrompt.slice(0, 200) : null, agent: m.agent, auto: !!m.auto, prCount: m.prLinks.length,
    subagents: m.subagents, size: m.size,
  };
}

const server = http.createServer(async (req, res) => {
  // Guard against DNS rebinding: only answer requests addressed to localhost.
  const host = (req.headers.host || '').split(':')[0];
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return send(res, 403, { error: 'forbidden host' });
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    // The board moved from /backlog to /projects; old links (bookmarks, bl output, PR bodies) still land.
    if (p === '/backlog' || p.startsWith('/backlog/')) {
      res.writeHead(301, { location: '/projects' + p.slice('/backlog'.length) + url.search });
      return res.end();
    }
    // Providers and the Projects page's Factory and Stats tabs moved to the Factory page (Providers, Workers, Stats).
    const oldTab = p === '/projects' && url.searchParams.get('tab');
    if (p === '/providers' || p === '/providers/' || oldTab === 'factory' || oldTab === 'stats') {
      url.searchParams.delete('tab');
      res.writeHead(301, { location: (oldTab === 'factory' ? '/factory/workers' : oldTab === 'stats' ? '/factory/stats' : '/factory') + url.search });
      return res.end();
    }
    // Settings permalinks: /settings and /settings/<tab> open the settings panel over Projects.
    if (p === '/settings' || p.startsWith('/settings/')) {
      const tab = p.slice('/settings/'.length).replace(/[^a-z-]/g, '');
      res.writeHead(302, { location: '/projects?settings=' + (tab || 'appearance') });
      return res.end();
    }
    // A moved ticket's old key (bl move-project): /projects/P/OLD and ?ticket=OLD land on its new key.
    const pm = p.match(/^\/projects\/[^/]+\/([^/]+)\/?$/), qk = (p === '/projects' || p.startsWith('/projects/')) && url.searchParams.get('ticket');
    if ((pm || qk) && req.method === 'GET') {
      const to = await ticketAlias(decodeURIComponent(pm ? pm[1] : qk));
      if (to) {
        if (pm) url.pathname = `/projects/${encodeURIComponent(to.project)}/${encodeURIComponent(to.key)}`;
        else url.searchParams.set('ticket', to.key);
        res.writeHead(302, { location: url.pathname + url.search });
        return res.end();
      }
    }
    if (p === '/' || p === '/catchup' || p.startsWith('/s/') || p === '/artifacts' || p === '/deploy' || p === '/schedules' || p.startsWith('/schedules/') || p === '/factory' || p.startsWith('/factory/') || p === '/projects' || p.startsWith('/projects/') || p === '/teams' || p.startsWith('/teams/') || p === '/org' || p.startsWith('/org/')) {
      return sendStatic(req, res, path.join(ROOT, 'public/index.html'), 'text/html; charset=utf-8');
    }
    // Self-hosted theme fonts (scripts/fetch-fonts.mjs): content-named, so they never change and cache for good.
    if (/^\/fonts\/[a-z0-9-]+\.woff2$/.test(p)) {
      let buf; try { buf = fs.readFileSync(path.join(ROOT, 'public', p)); } catch { return send(res, 404, { error: 'not found' }); }
      res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'public, max-age=31536000, immutable' });
      return res.end(buf);
    }
    if (STATIC[p]) {
      const [file, type] = STATIC[p];
      return sendStatic(req, res, path.join(ROOT, file), type);
    }
    if (p === '/api/sessions' && req.method === 'GET') {
      const list = scan();
      const live = liveSessions();
      return sendTagged(req, res, JSON.stringify({
        sessions: list.map(m => ({ ...listItem(m), live: live.get(m.id) || null, bg: bgInfo(m.id) })),
        projectsDir: PROJECTS_DIR, terminal: TERMINAL,
      }));
    }
    if (p === '/api/prs' && req.method === 'GET') {
      // Every PR opened in any session, grouped by URL, with live state from GitHub.
      const byUrl = new Map();
      for (const m of scan()) {
        for (const pr of m.prLinks || []) {
          let e = byUrl.get(pr.url);
          if (!e) { e = { url: pr.url, repo: pr.repo, number: pr.number, firstAt: pr.at || m.startTime, sessions: [] }; byUrl.set(pr.url, e); }
          if (pr.at && (!e.firstAt || pr.at < e.firstAt)) e.firstAt = pr.at;
          e.sessions.push({ id: m.id, title: m.title, project: m.project, agent: m.agent, lastTime: m.lastTime });
        }
      }
      const prs = [...byUrl.values()];
      const force = url.searchParams.get('refresh') === '1';
      const [{ states, error }, arti] = await Promise.all([prStates(prs, { force }), artiList({ force })]);
      for (const pr of prs) { const st = states.get(pr.url); pr.gh = st?.data || null; pr.ghError = st?.error || null; }
      prs.sort((a, b) => ((b.gh?.updatedAt || b.firstAt || '') > (a.gh?.updatedAt || a.firstAt || '') ? 1 : -1));
      return sendTagged(req, res, JSON.stringify({ prs, docs: joinDocs(arti.rows, mergeArtiDocs(scan())), arti: { ok: !arti.error, error: arti.error }, github: { ok: !error, error } }));
    }
    if (p === '/api/pr-feed' && req.method === 'GET') return send(res, 200, prFeedStatus());
    if (p === '/api/deploy' && req.method === 'GET') return send(res, 200, await deploySummary({ refresh: url.searchParams.get('refresh') === '1' }));
    if (p === '/api/deploy/log' && req.method === 'GET') {
      const text = runLog(url.searchParams.get('id'));
      if (text == null) return send(res, 404, { error: 'no such run' });
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); return res.end(text);
    }
    if (p === '/api/deploy/schedule') {
      if (req.method !== 'POST' || req.headers['x-chito'] !== '1') return send(res, 405, { error: 'POST with x-chito header required' });
      let body; try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'bad body' }); }
      if (typeof body?.paused !== 'boolean') return send(res, 400, { error: 'paused must be true or false' });
      try { return send(res, 200, { ok: true, ...setSchedulePaused(body.paused) }); } catch (e) { return send(res, 500, { error: e.message }); }
    }
    if (p === '/api/deploy/staging') {
      if (req.method !== 'POST' || req.headers['x-chito'] !== '1') return send(res, 405, { error: 'POST with x-chito header required' });
      let body; try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'bad body' }); }
      if (typeof body?.on !== 'boolean') return send(res, 400, { error: 'on must be true or false' });
      try { return send(res, 200, { ok: true, staging: await setStaging(body.on) }); } catch (e) { return send(res, 500, { error: e.message }); }
    }
    if (p === '/api/deploy/cancel') {
      if (req.method !== 'POST' || req.headers['x-chito'] !== '1') return send(res, 405, { error: 'POST with x-chito header required' });
      try { return send(res, 200, { ok: true, ...(await cancelDeploy(url.searchParams.get('id'))) }); } catch (e) { return send(res, 409, { error: e.message }); }
    }
    if (p === '/api/deploy/run') {
      if (req.method !== 'POST' || req.headers['x-chito'] !== '1') return send(res, 405, { error: 'POST with x-chito header required' });
      try { return send(res, 200, { ok: true, ...(await triggerDeploy({ target: url.searchParams.get('target') || 'main', full: url.searchParams.get('full') === '1' })) }); } catch (e) { return send(res, 409, { error: e.message }); }
    }
    if (p === '/api/work-orders' && req.method === 'GET') return send(res, 200, workOrdersStatus());
    if (p === '/api/work-orders/settings' || p === '/api/work-orders/run') {
      if (req.method !== 'POST' || req.headers['x-chito'] !== '1') return send(res, 405, { error: 'POST with x-chito header required' });
      if (p.endsWith('/run')) { checkWorkOrders(); return send(res, 202, { ok: true, ...workOrdersStatus(), running: true }); }
      let body; try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'bad body' }); }
      try { saveWorkOrders(body || {}); return send(res, 200, { ok: true, ...workOrdersStatus() }); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    // Providers (public/providers.js): Claude accounts with usage; ?refresh=1 asks Anthropic now (bl account usage).
    // Provider logos: the icon of the provider's app installed on this Mac, converted once (sips) into chito's cache.
    // Nothing is bundled in the repo; without the app the page shows no picture.
    const lg = p.match(/^\/logo\/(claude|codex)\.png$/);
    if (lg && req.method === 'GET') {
      const app = { claude: 'Claude', codex: 'Codex' }[lg[1]];
      const out = path.join(HOME, '.cache', 'chito', 'logos', `${lg[1]}.png`);
      try {
        if (!fs.existsSync(out)) {
          const icns = `/Applications/${app}.app/Contents/Resources/electron.icns`;
          if (!fs.existsSync(icns)) return send(res, 404, { error: 'no app icon' });
          fs.mkdirSync(path.dirname(out), { recursive: true });
          await new Promise((ok, bad) => execFile('sips', ['-s', 'format', 'png', '-Z', '96', icns, '--out', out], { timeout: 15000 }, e => e ? bad(e) : ok()));
        }
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=86400' });
        return res.end(fs.readFileSync(out));
      } catch (e) { return send(res, 404, { error: e.message }); }
    }
    if (p === '/api/providers' && req.method === 'GET') {
      try {
        const live = url.searchParams.get('refresh') === '1';
        const d = JSON.parse(await blRun(['account', live ? 'usage' : 'details', '--json'], null, 90000));
        if (live) refreshAccount();
        return send(res, 200, d);
      } catch (e) { return send(res, 500, { error: e.message }); }
    }
    if (p === '/api/daemon' && req.method === 'GET') {
      try { return send(res, 200, await daemonSettings()); } catch (e) { return send(res, 500, { error: e.message }); }
    }
    if (p === '/api/daemon/setting') {
      if (req.method !== 'POST' || req.headers['x-chito'] !== '1') return send(res, 405, { error: 'POST with x-chito header required' });
      let body; try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'bad body' }); }
      const args = daemonSettingArgs(body);
      if (!args) return send(res, 400, { error: 'setting not allowed' });
      try { await blRun(args); return send(res, 200, { ok: true, ...(await daemonSettings()) }); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (p === '/api/stats' && req.method === 'GET') return send(res, 200, await statsSummary({ refresh: url.searchParams.get('refresh') === '1' }));
    if (p === '/api/backlog/health' && req.method === 'GET') return send(res, 200, await backlogHealth());
    if (p === '/api/backlog' && req.method === 'GET') { const { body, etag, gz } = await backlogBody(); return sendTagged(req, res, body, etag, gz); }
    // Teams (lib/teams.js): the board's grouping and /teams read these; bl team ... --json underneath.
    if (p === '/api/teams' && req.method === 'GET') return send(res, 200, await teamsList(blRun));
    // The Projects tab's team-section order (CHITO-50, public/team-order.js): a list of team keys in bl's global settings.
    if (p === '/api/teams/order') {
      if (req.method !== 'POST' || req.headers['x-chito'] !== '1') return send(res, 405, { error: 'POST with x-chito header required' });
      let body; try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'bad body' }); }
      const order = body?.order;
      if (!Array.isArray(order) || order.length > 200 || !order.every(k => typeof k === 'string' && TEAM_KEY_RE.test(k))) return send(res, 400, { error: 'order must be a list of team keys' });
      try { await blRun(['config', 'global', 'board_team_order', JSON.stringify([...new Set(order)])]); clearTeamsCache(); return send(res, 200, { ok: true }); }
      catch (e) { return send(res, 400, { error: e.message }); }
    }
    const tm = p.match(/^\/api\/teams\/([A-Za-z0-9_-]{1,31})$/);
    if (tm && req.method === 'GET') { const t = await teamDetail(blRun, tm[1]); return t ? send(res, 200, t) : send(res, 404, { error: 'no such team' }); }
    // Bots (lib/bots.js): the Org page, a bot's chat pane, send and open in terminal.
    // bot post pokes this to send its queued post now (lib/teams-channel.js).
    if (p === '/api/bots/posts/flush') {
      if (req.method !== 'POST' || req.headers['x-chito'] !== '1') return send(res, 405, { error: 'POST with x-chito header required' });
      try { return send(res, 200, await flushTeamsPosts()); } catch (e) { return send(res, 500, { error: e.message }); }
    }
    if (p === '/api/bots' || p.startsWith('/api/bots/')) { if (await handleBots(req, res, p, BOT_DEPS)) return; }
    if (p === '/api/backlog/search' && req.method === 'GET') return send(res, 200, { tickets: await searchTickets(url.searchParams.get('q') || '') });
    if (p === '/api/backlog/showcase' && req.method === 'GET') {
      let file = null;
      try { file = showcaseFile(url.searchParams.get('f') || ''); } catch { file = null; }
      if (!file) return send(res, 404, { error: 'not found' });
      const types = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.webm': 'video/webm', '.svg': 'image/svg+xml', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8' };
      const type = types[path.extname(file).toLowerCase()];
      if (!type) return send(res, 415, { error: 'unsupported type' });
      res.writeHead(200, { 'content-type': type, 'cache-control': 'max-age=3600', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'x-content-type-options': 'nosniff' });
      return fs.createReadStream(file).pipe(res);
    }
    if (p === '/api/schedules/save') {
      if (req.method !== 'POST' || req.headers['x-chito'] !== '1') return send(res, 405, { error: 'POST with x-chito header required' });
      let body; try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'bad body' }); }
      const sa = scheduleArgs(body);
      if (sa.error) return send(res, 400, { error: sa.error });
      try { return send(res, 200, { ok: true, key: sa.key, out: await blRun(sa.args, sa.body) }); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (p === '/api/backlog/action') {
      if (req.method !== 'POST' || req.headers['x-chito'] !== '1') return send(res, 405, { error: 'POST with x-chito header required' });
      let body; try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'bad body' }); }
      const args = blArgs(body);
      if (!args) return send(res, 400, { error: 'action not allowed' });
      return execFile(BL, args, { env: { ...process.env, BL_AGENT: 'chito', CLAUDE_CODE_SESSION_ID: '', BL_TICKET: '' }, timeout: 20000 }, (err, stdout, stderr) =>
        { clearTeamsCache(); invalidateBots(); healthCache.at = 0; return err ? send(res, 400, { error: (stderr || err.message).trim().replace(/^bl: /, '') }) : send(res, 200, { ok: true, out: stdout.trim() }); });
    }
    const am = p.match(/^\/api\/answers\/([A-Za-z0-9_.-]{1,80})\/retry$/);
    if (am) {
      if (req.method !== 'POST' || req.headers['x-chito'] !== '1') return send(res, 405, { error: 'POST with x-chito header required' });
      try { return send(res, 200, answerBody(await answers.retry(am[1].toUpperCase()))); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    let bm = p.match(/^\/api\/backlog\/ticket\/([A-Za-z0-9_.-]{1,80})$/);
    if (bm && req.method === 'GET') {
      const t = await backlogTicket(decodeURIComponent(bm[1]).toUpperCase());
      return t ? send(res, 200, t) : send(res, 404, { error: 'no such ticket' });
    }
    if (p === '/api/outcomes' && req.method === 'GET') {
      const ids = (url.searchParams.get('ids') || '').split(',').filter(x => UUID_RE.test(x)).slice(0, 50);
      const out = {};
      for (const id of ids) {
        const meta = getMeta(id);
        if (meta) out[id] = { lastPrompt: meta.lastPrompt, lastAnswer: meta.lastAnswer };
      }
      return send(res, 200, out);
    }
    let m = p.match(/^\/api\/sessions\/([^/]+)(\/open|\/send)?$/);
    if (m) {
      const id = m[1];
      if (!UUID_RE.test(id)) return send(res, 400, { error: 'bad id' });
      let meta = getMeta(id);
      if (!meta && m[2] !== '/send') return send(res, 404, { error: 'not found' });   // (an answer still goes through without its session)
      if (meta?.source) { scan(true); meta = getMeta(id); if (!meta) return send(res, 404, { error: 'not found' }); }
      if (m[2] === '/send') {
        if (req.method !== 'POST' || req.headers['x-chito'] !== '1') return send(res, 405, { error: 'POST with x-chito header required' });
        let text = '';
        let background = false, ticket = null, via = 'board';
        try {
          const b = JSON.parse(await readBody(req)); text = String(b.text || '').trim(); background = b.background === true;
          ticket = typeof b.ticket === 'string' && KEY_RE.test(b.ticket) ? b.ticket : null;   // a handoff answer for this ticket
          if (b.via === 'slack') via = 'slack';
        } catch { return send(res, 400, { error: 'bad body' }); }
        if (!text) return send(res, 400, { error: 'empty message' });
        if (!meta && !ticket) return send(res, 404, { error: 'not found' });
        // An answer to a waiting ticket: chito owns it until something was done with it (lib/answers.js).
        if (ticket) return send(res, 200, answerBody(await answers.send({ key: ticket, session: id, text, via })));
        // A bot's session only runs with the bot's own flags and claim (lib/bots.js), never chito's generic resume.
        const bot = meta.source ? null : await botOfSession(id).catch(() => null);
        if (bot) {
          if (!bot.current) return send(res, 409, { error: `This is an older session of bot ${bot.name}; talk to it on /org/${bot.name}` });
          const r = await sendToBot(BOT_DEPS, bot.name, text);
          return send(res, r.status, r.body);
        }
        if (bgRuns.has(id)) return send(res, 409, { error: `A background send is still running (pid ${bgRuns.get(id).pid}); wait for it to finish` });
        // A live Claude session gets the message headlessly: its hooks hand it over on the next tool call and it answers
        // with `bl msg reply`, shown in chito. A daemon's `claude -p` worker has no terminal, so this is the only way in.
        const live = !meta.source && liveSessions().get(id);
        if (live && (background || await liveTty(live.pid) == null)) {
          const tickets = await sessionTickets(meta).catch(() => []);
          const tk = tickets.find(x => x.role === 'worker')?.key;
          try {
            const outp = await blRun(['msg', 'send', id, '-', ...(tk ? ['--ticket', tk] : []), '--json'], text);
            return send(res, 200, { ok: true, action: 'queued', id: JSON.parse(outp).id });
          } catch (e) { return send(res, 500, { error: e.message }); }
        }
        // A typed newline would submit early in the live TUI, so flatten for that path.
        const existing = meta.source ? null : await focusExisting(id, text.replace(/\s*\n\s*/g, ' '));
        if (existing?.state === 'focused') return send(res, 200, { ok: true, action: 'typed', terminal: TERMINAL, ...existing });
        if (existing?.state === 'running-elsewhere') return send(res, 409, { error: `It is running in the background (pid ${existing.pid}) with no terminal to type into; open it to get a forked copy, or wait for it to finish` });
        if (background) {
          bgRuns.set(id, { pid: null, startedAt: new Date().toISOString(), log: null, harness: meta.source || 'claude' });   // holds the slot while bl runs
          let bg;
          try {
            bg = await startBackground(meta, text, null);
          } catch (e) { bgRuns.delete(id); throw e; }
          return send(res, 200, { ok: true, action: 'background', bg });
        }
        await openInTerminal(resumeCommand(meta, text));
        return send(res, 200, { ok: true, action: 'resumed', terminal: TERMINAL });
      }
      if (m[2]) {
        // Custom header forces a CORS preflight, so other sites can't trigger this.
        if (req.method !== 'POST' || req.headers['x-chito'] !== '1') return send(res, 405, { error: 'POST with x-chito header required' });
        const bot = meta.source ? null : await botOfSession(id).catch(() => null);
        if (bot) {   // bl bot open NAME (its flags, its env), never a plain claude --resume
          if (!bot.current) return send(res, 409, { error: `This is an older session of bot ${bot.name}; open the bot from /org/${bot.name}` });
          const r = await openBot(BOT_DEPS, bot.name);
          return send(res, r.status, r.body);
        }
        const cmd = resumeCommand(meta);
        const existing = meta.source ? null : await focusExisting(id);
        if (existing?.state === 'focused') return send(res, 200, { ok: true, action: 'focused', terminal: TERMINAL, ...existing });
        // Live in a process with no terminal (a daemon's claude -p): open a fork, a copy with the full history under a new
        // session id, so the running process keeps sole ownership of its own transcript.
        if (existing?.state === 'running-elsewhere') {
          const fcmd = resumeCommand(meta, null, true);
          await openInTerminal(fcmd);
          return send(res, 200, { ok: true, action: 'forked', command: fcmd, terminal: TERMINAL, pid: existing.pid });
        }
        await openInTerminal(cmd);
        return send(res, 200, { ok: true, action: 'opened', command: cmd, terminal: TERMINAL });
      }
      const items = meta.source ? getOtherItems(id) : loadTranscript(meta.file);
      const live = meta.source ? null : liveSessions().get(id) || null;
      const tickets = await sessionTickets(meta).catch(() => []);
      const messages = meta.source ? [] : await sessionMessages(id).catch(() => []);
      // Tagged: the open view polls this every 3 s, and an unchanged session goes back as a 304.
      return sendTagged(req, res, JSON.stringify({ meta: { ...meta, live, bg: bgInfo(id), tickets, messages, resumeCommand: resumeCommand(meta), cwdExists: !!meta.cwd && fs.existsSync(meta.cwd) }, items }));
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[chito]', e);
    send(res, 500, { error: e.message });
  }
});

refreshAccount();   // known before the first send (CHITO-43)
const t0 = Date.now();
const n = scan(true).length;
console.log(`[chito] indexed ${n} sessions in ${Date.now() - t0}ms from ${PROJECTS_DIR}`);
server.listen(PORT, HOST, () => console.log(`[chito] http://localhost:${PORT}`));
answers.start();
// Only the long-running instance on the default port runs the deploy schedule (not test servers on other ports).
if (PORT === 8791 || process.env.CHITO_DEPLOY_SCHEDULE === '1') startDeploySchedule();
// every merged mapcouch PR → one post in Slack #mapcouch-prs (lib/pr-feed.js)
if (PORT === 8791 || process.env.CHITO_PR_FEED === '1') startPrFeed();
// The live instance builds the slow answers once at startup, so the first page after a restart doesn't wait on them.
server.once('listening', () => BOT_DEPS.chatQueue?.start());
if (PORT === 8791 || process.env.CHITO_PREWARM === '1') server.once('listening', () => { warmBots(BOT_DEPS); backlogBody().catch(() => { }); });
// Same for the Slack work-orders check (Settings → Work orders).
if (PORT === 8791 || process.env.CHITO_WORK_ORDERS === '1') startWorkOrders({
  control: workOrderControl,
  // Live interactive sessions for ?sessions / ?ask: newest first, not daemon workers or other headless runs.
  sessions: () => [...liveSessions()].map(([id, v]) => ({ id, v, meta: getMeta(id) }))
    .filter(x => x.meta && x.meta.entrypoint === 'cli')
    .sort((a, b) => (b.v.updatedAt || 0) - (a.v.updatedAt || 0))
    .map(x => ({ id: x.id, title: x.meta.title, project: x.meta.project || (x.meta.cwd ? path.basename(x.meta.cwd) : '') })),
  // A decision answered in Slack (CHITO-35): exactly what the board's handoff form does, through the same /send, then
  // the handoff is marked answered. Returns where the answer went, in words.
  answerHandoff: async (sessionId, key, text) => {
    if (!UUID_RE.test(sessionId)) throw new Error('bad session id');
    const r = await fetch(`http://127.0.0.1:${PORT}/api/sessions/${sessionId}/send`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-chito': '1' },
      body: JSON.stringify({ text, background: true, ticket: key, via: 'slack' }), signal: AbortSignal.timeout(60000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `send failed (${r.status})`);
    return j.where;
  },
  retryAnswer: async key => whereText(await answers.retry(key)),
});
