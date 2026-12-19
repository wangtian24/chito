// Session index: scans ~/.claude/projects/*/*.jsonl and extracts lightweight
// metadata per session. Results are cached by (mtime, size) in memory and on
// disk so only changed transcripts are re-parsed.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { scanOtherSessions } from './other-sessions.js';
import { addApiUsage, emptyUsage } from './pricing.js';
import { artiFull, artiUrl } from '../public/arti-url.js';

export const HOME = os.homedir();
export const PROJECTS_DIR = process.env.CHITO_PROJECTS_DIR || path.join(HOME, '.claude', 'projects');
const CACHE_DIR = process.env.CHITO_CACHE_DIR || path.join(HOME, '.cache', 'chito');
const ACTIVE_GAP_MS = 15 * 60e3;
const CACHE_FILE = path.join(CACHE_DIR, 'index-v10.json');

// Lines we never need for metadata; skipping them avoids parsing huge blobs.
const SKIP_PREFIXES = ['{"type":"api-request', '{"type":"file-history', '{"type":"atis-latch'];

let cache = new Map(); // filePath -> { mtimeMs, size, meta }
let lastScan = 0;
let sessions = [];
let byId = new Map();
let generation = 0;   // goes up whenever a scan finds the session list changed
let otherItems = new Map();
let saveTimer = null;

function loadCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    cache = new Map(Object.entries(raw));
  } catch { /* first run */ }
}

function saveCacheSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(CACHE_FILE, JSON.stringify(Object.fromEntries(cache)));
    } catch (e) { console.error('[chito] cache save failed', e.message); }
  }, 1000);
}

export function cleanPromptText(text) {
  if (!text) return '';
  let t = String(text);
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
  const cmd = t.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (cmd) {
    const args = (t.match(/<command-args>([\s\S]*?)<\/command-args>/) || [])[1] || '';
    const name = cmd[1].trim();
    return (name.startsWith('/') ? name : '/' + name) + (args.trim() ? ' ' + args.trim() : '');
  }
  t = t.replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '');
  return t.trim();
}

export function userText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter(b => b && b.type === 'text').map(b => b.text).join('\n');
  }
  return '';
}

function isRealPrompt(d) {
  if (d.type !== 'user' || d.isMeta || d.isSidechain || d.isCompactSummary) return false;
  const c = d.message && d.message.content;
  if (Array.isArray(c) && c.length && c.every(b => b.type === 'tool_result')) return false;
  const t = cleanPromptText(userText(c));
  if (!t) return false;
  if (t.startsWith('<local-command-stdout>') || t.startsWith('<local-command-stderr>')) return false;
  if (t.startsWith('[Request interrupted') || t.startsWith('<task-notification>')) return false;
  return true;
}

// Token usage per model: { model: { input, output, cacheRead, cacheWrite, cacheWrite1h, msgs } }.
function addUsage(acc, model, u) {
  if (!model || model === '<synthetic>') return;
  addApiUsage(acc[model] || (acc[model] = emptyUsage()), u);
}
// Subagent transcripts' usage, kept per file version: a scan only reads the ones that changed.
const subCache = new Map();   // file -> { mtimeMs, size, usage }
function subagentUsage(file, acc) {
  let st; try { st = fs.statSync(file); } catch { return; }
  let c = subCache.get(file);
  if (!c || c.mtimeMs !== st.mtimeMs || c.size !== st.size) {
    const usage = {};
    let text; try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
    const seen = new Set();
    for (const line of text.split('\n')) {
      if (!line.startsWith('{"') || !line.includes('"usage"')) continue;
      let d; try { d = JSON.parse(line); } catch { continue; }
      const m = d.type === 'assistant' && d.message;
      if (!m || !m.usage || (m.id && seen.has(m.id))) continue;
      if (m.id) seen.add(m.id);
      addUsage(usage, m.model, m.usage);
    }
    c = { mtimeMs: st.mtimeMs, size: st.size, usage };
    if (subCache.size > 20000) subCache.clear();
    subCache.set(file, c);
  }
  for (const [model, u] of Object.entries(c.usage)) {
    const a = acc[model] || (acc[model] = emptyUsage());
    a.input += u.input; a.output += u.output; a.cacheRead += u.cacheRead; a.cacheWrite += u.cacheWrite; a.cacheWrite1h += u.cacheWrite1h || 0; a.msgs += u.msgs;
  }
}

// Parsing is resumable (CHITO-23): a transcript only grows, so for a file parsed since chito started the parser's
// state is kept and a change reads just the new lines. A live 100 MB transcript took ~0.2 s of blocked server on every
// scan; now it takes the size of its last few messages. The state is dropped for files idle for PARSE_KEEP_MS, and a
// file that shrank or whose first bytes changed is parsed again from the top.
const parseState = new Map();   // file -> state
const PARSE_KEEP_MS = 30 * 60e3;
const HEAD_BYTES = 256;
const READ_SLICE = Number(process.env.CHITO_READ_SLICE) || 64 << 20;

function newParse(filePath) {
  const id = path.basename(filePath, '.jsonl');
  const projectDir = path.basename(path.dirname(filePath));
  return {
    offset: 0, head: null, touched: 0,
    models: new Set(), turnTexts: [], seenMsg: new Set(), prSeen: new Set(), lastTs: 0, artiCalls: new Map(), artiSeen: new Set(),
    meta: {
      id, projectDir, file: filePath, size: 0,
      cwd: null, gitBranch: null, version: null, entrypoint: null, interactive: false,
      customTitle: null, aiTitle: null, summary: null,
      firstPrompt: null, lastPrompt: null,
      startTime: null, lastTime: null,
      userTurns: 0, assistantMsgs: 0, toolCalls: 0, compactions: 0,
      models: [], tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usage: {}, subUsage: {},
      prLinks: [], artiDocs: [], tools: {}, subagents: 0, activeMs: 0,
    },
  };
}

// Arti publishes (CHITO artifacts page): the Arti MCP's add/append calls, the `arti add` CLI, and curl POSTs
// to arti's /api/artifacts. Their results carry { named_slug, version, title, url }; reads and searches are not publishes.
const ARTI_WRITE_RE = /^mcp__[a-z_]*arti__(add|append)_artifact$/i;   // update_artifact only edits metadata
function isArtiWrite(b) {
  if (ARTI_WRITE_RE.test(b.name || '')) return true;
  const cmd = b.name === 'Bash' && typeof b.input?.command === 'string' ? b.input.command : '';
  return /(^|[\s;&|(/])arti\s+(add|append)\b/.test(cmd)
    || (/\/api\/artifacts\b/.test(cmd) && /-X\s*POST\b|--data|\s-d\s|\s-F\s|--form/.test(cmd));
}
export function artiResults(content) {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.filter(c => c?.type === 'text').map(c => c.text).join('\n') : '';
  const out = [];
  // The `arti` CLI prints "slug:        <slug> (v<n>)" then the URL.
  for (const m of text.matchAll(/^slug:\s+(\S+)\s+\(v(\d+)\)\s*\n(https?:\/\/\S+)?/gm)) {
    out.push({ slug: m[1], version: Number(m[2]), title: null, url: m[3] || null, labels: [] });
  }
  if (out.length || !text.includes('named_slug')) return out;
  const add = o => {
    if (!o || typeof o !== 'object' || typeof o.named_slug !== 'string' || !Number.isInteger(o.version)) return;
    out.push({ slug: o.named_slug, version: o.version, title: typeof o.title === 'string' ? o.title.slice(0, 300) : null,
      url: typeof o.url === 'string' ? o.url : null, labels: Array.isArray(o.labels) ? o.labels.filter(l => typeof l === 'string').slice(0, 12) : [] });
  };
  try { const j = JSON.parse(text); (Array.isArray(j) ? j : [j]).forEach(add); return out; } catch { }
  // Shell output around the JSON: try each line that looks like an object.
  for (const line of text.split('\n')) { const t = line.trim(); if (t.startsWith('{') && t.includes('named_slug')) { try { add(JSON.parse(t)); } catch { } } }
  return out;
}

function feedLine(st, line) {
  const meta = st.meta;
  if (!line || SKIP_PREFIXES.some(p => line.startsWith(p))) return;
  let d;
  try { d = JSON.parse(line); } catch { return; }
  const ty = d.type;
  if (ty === 'custom-title') { meta.customTitle = d.customTitle || meta.customTitle; return; }
  if (ty === 'ai-title') { meta.aiTitle = d.aiTitle || meta.aiTitle; return; }
  if (ty === 'summary') { meta.summary = d.summary || meta.summary; return; }
  if (ty === 'last-prompt') { if (d.lastPrompt) meta.lastPrompt = d.lastPrompt; return; }
  if (ty === 'pr-link') {
    if (d.prUrl && !st.prSeen.has(d.prUrl)) { st.prSeen.add(d.prUrl); meta.prLinks.push({ url: d.prUrl, number: d.prNumber, repo: d.prRepository, at: d.timestamp || null }); }
    return;
  }
  if (ty !== 'user' && ty !== 'assistant' && ty !== 'system') return;
  if (d.isSidechain) return;
  if (d.cwd && !meta.cwd) meta.cwd = d.cwd;
  if (d.gitBranch) meta.gitBranch = d.gitBranch;
  if (d.version) meta.version = d.version;
  if (d.entrypoint && !meta.entrypoint) meta.entrypoint = d.entrypoint;
  // A turn from an interactive client (cli, IDE, desktop) means a person opened it; sdk-* entrypoints are `claude -p` runs.
  if (d.entrypoint && !d.entrypoint.startsWith('sdk')) meta.interactive = true;
  if (d.timestamp) {
    if (!meta.startTime) meta.startTime = d.timestamp;
    if (ty !== 'system') meta.lastTime = d.timestamp;
    // Active time: gaps between messages up to 15 minutes count (a long test run); longer gaps are idle (a later resume).
    const ts = Date.parse(d.timestamp);
    if (ts) { const gap = ts - st.lastTs; if (st.lastTs && gap > 0 && gap <= ACTIVE_GAP_MS) meta.activeMs += gap; if (ts > st.lastTs) st.lastTs = ts; }
  }
  if (ty === 'system' && d.subtype === 'compact_boundary') meta.compactions++;
  if (ty === 'user' && st.artiCalls.size && Array.isArray(d.message?.content)) {
    for (const b of d.message.content) {
      if (b?.type !== 'tool_result' || !st.artiCalls.has(b.tool_use_id)) continue;
      const at = st.artiCalls.get(b.tool_use_id) || d.timestamp || null;
      st.artiCalls.delete(b.tool_use_id);
      if (b.is_error) continue;
      for (const doc of artiResults(b.content)) {
        const key = `${doc.slug}@${doc.version}`;
        if (st.artiSeen.has(key)) continue;
        st.artiSeen.add(key);
        meta.artiDocs.push({ ...doc, at });
      }
    }
  }
  if (ty === 'user' && isRealPrompt(d)) {
    meta.userTurns++;
    const t = cleanPromptText(userText(d.message.content));
    if (!meta.firstPrompt || (meta.firstPrompt.startsWith('/') && !t.startsWith('/'))) meta.firstPrompt = t.slice(0, 400);
    meta.lastPrompt = t.slice(0, 400);
    st.turnTexts = [];
  }
  if (ty === 'assistant' && d.message) {
    const m = d.message;
    if (m.model && m.model !== '<synthetic>') st.models.add(m.model);
    if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b.type === 'tool_use') {
          meta.toolCalls++; meta.tools[b.name] = (meta.tools[b.name] || 0) + 1; st.turnTexts = [];
          if (isArtiWrite(b)) st.artiCalls.set(b.id, d.timestamp || null);
        }
        else if (b.type === 'text' && b.text && b.text.trim()) st.turnTexts.push(b.text.trim());
      }
    }
    if (m.id && !st.seenMsg.has(m.id)) {
      st.seenMsg.add(m.id);
      meta.assistantMsgs++;
      const u = m.usage;
      if (u) {
        addUsage(meta.usage, m.model, u);
        meta.tokens.input += u.input_tokens || 0;
        meta.tokens.output += u.output_tokens || 0;
        meta.tokens.cacheRead += u.cache_read_input_tokens || 0;
        meta.tokens.cacheWrite += u.cache_creation_input_tokens || 0;
      }
    }
  }
}

function readRange(fd, pos, len) { const b = Buffer.alloc(len); const n = fs.readSync(fd, b, 0, len, pos); return n < len ? b.subarray(0, n) : b; }

// The session's metadata from its transcript (stat: its fs.Stats). Returns a new object each time.
export function parseMeta(filePath, stat) {
  let fd; try { fd = fs.openSync(filePath, 'r'); } catch { return null; }
  let st, chunk;
  try {
    st = parseState.get(filePath);
    if (st && (stat.size < st.offset || !readRange(fd, 0, Math.min(HEAD_BYTES, st.offset)).equals(st.head))) st = null;
    if (!st) st = newParse(filePath);
    // One slice at a time: a whole multi-GB transcript as one string is over V8's ~512 MB limit and kills the server.
    for (;;) {
      chunk = readRange(fd, st.offset, Math.min(READ_SLICE, stat.size - st.offset));
      let end = chunk.lastIndexOf(10) + 1;   // whole lines only
      if (!end && chunk.length === READ_SLICE) end = chunk.length;   // one line longer than a slice: dropped as unparseable
      const text = chunk.subarray(0, end).toString('utf8');
      let start = 0;
      while (start < text.length) {
        let e = text.indexOf('\n', start);
        if (e === -1) e = text.length;
        feedLine(st, text.slice(start, e));
        start = e + 1;
      }
      st.offset += end;
      if (chunk.length < READ_SLICE) { chunk = chunk.subarray(end); break; }
    }
    if (!st.head || st.head.length < HEAD_BYTES) st.head = readRange(fd, 0, Math.min(HEAD_BYTES, st.offset + chunk.length));
  } catch { parseState.delete(filePath); return null; } finally { fs.closeSync(fd); }
  // A last line with no newline yet is normally a line being written (not JSON yet: skipped, read next time). If it
  // is a whole line, count it like a full parse would, then forget the state so the next change starts over.
  const rest = chunk.toString('utf8');
  let restLine = false;
  if (rest.trim()) { try { JSON.parse(rest); restLine = true; } catch { } }
  if (restLine) { feedLine(st, rest); parseState.delete(filePath); }
  else { st.touched = Date.now(); parseState.set(filePath, st); }
  return finishMeta(st, filePath, stat);
}

function finishMeta(st, filePath, stat) {
  const m = st.meta;
  const meta = {
    ...m, size: stat.size,
    tokens: { ...m.tokens }, usage: Object.fromEntries(Object.entries(m.usage).map(([k, v]) => [k, { ...v }])), subUsage: {},
    prLinks: [...m.prLinks], artiDocs: [...m.artiDocs], tools: { ...m.tools }, models: [...st.models],
  };
  const id = meta.id, projectDir = meta.projectDir, turnTexts = st.turnTexts;
  meta.lastAnswer = turnTexts.length ? turnTexts.join('\n\n').slice(0, 1200) : null;
  try {
    const subDir = path.join(path.dirname(filePath), id, 'subagents');
    const subs = fs.readdirSync(subDir).filter(f => f.endsWith('.jsonl'));
    meta.subagents = subs.length;
    for (const f of subs) subagentUsage(path.join(subDir, f), meta.subUsage);
  } catch { }
  const fromPrompt = meta.firstPrompt ? meta.firstPrompt.replace(/<@[A-Z0-9]+>\s*/g, '').split('\n')[0].trim().slice(0, 90) : null;
  meta.title = meta.customTitle || meta.aiTitle || meta.summary || fromPrompt || 'Untitled session';
  meta.agent = !!meta.cwd && !meta.cwd.startsWith(HOME);
  // Automated: started by a script, worker or schedule (`claude -p`), never driven by hand.
  meta.auto = !meta.interactive && !!meta.entrypoint;
  meta.project = !meta.cwd ? projectDir
    : meta.cwd === HOME ? '~'
    : meta.agent && /^\/data\/ahs\//.test(meta.cwd) ? 'ahs agent'
    : path.basename(meta.cwd);
  if (!meta.startTime) meta.startTime = new Date(stat.mtimeMs).toISOString();
  if (!meta.lastTime) meta.lastTime = meta.startTime;
  return meta;
}

// The transcripts under PROJECTS_DIR. A folder's listing is kept until the folder's mtime changes (a file added or
// removed), so a scan stats ~2,000 folders instead of reading each one (CHITO-23: the reads took 40-120 ms per scan).
const dirCache = new Map();   // dir -> { mtimeMs, files }
function listFiles() {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }); } catch { return out; }
  const seen = new Set();
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(PROJECTS_DIR, d.name);
    seen.add(dir);
    let st; try { st = fs.statSync(dir); } catch { continue; }
    let c = dirCache.get(dir);
    if (!c || c.mtimeMs !== st.mtimeMs) {
      let files = [];
      try { files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => path.join(dir, f)); } catch { continue; }
      c = { mtimeMs: st.mtimeMs, files };
      dirCache.set(dir, c);
    }
    for (const f of c.files) out.push(f);
  }
  for (const k of dirCache.keys()) if (!seen.has(k)) dirCache.delete(k);
  return out;
}

export function scan(force = false) {
  const now = Date.now();
  if (!force && now - lastScan < 3000 && sessions.length) return sessions;
  lastScan = now;
  if (!cache.size) loadCache();
  const files = listFiles();
  const live = new Set(files);
  let changed = false;
  const slow = [];
  for (const f of files) {
    let st;
    try { st = fs.statSync(f); } catch { continue; }
    const c = cache.get(f);
    if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) continue;
    const t0 = Date.now();
    const meta = parseMeta(f, st);
    if (Date.now() - t0 > 100) slow.push(`${path.basename(f)} ${Math.round(st.size / 1e6)}MB ${Date.now() - t0}ms`);
    if (meta) { cache.set(f, { mtimeMs: st.mtimeMs, size: st.size, meta }); changed = true; }
  }
  for (const k of cache.keys()) if (!live.has(k)) { cache.delete(k); changed = true; }
  for (const [k, ps] of parseState) if (now - ps.touched > PARSE_KEEP_MS) parseState.delete(k);
  if (changed) saveCacheSoon();
  if (Date.now() - now > 200) console.log(`[chito] slow scan ${Date.now() - now}ms${slow.length ? ': ' + slow.join(', ') : ''}`);
  const list = [];
  byId = new Map();
  for (const { meta } of cache.values()) {
    if (!meta.userTurns && !meta.assistantMsgs) continue; // empty / hook-only files
    const prev = byId.get(meta.id);
    if (prev && prev.lastTime > meta.lastTime) continue;
    byId.set(meta.id, meta);
  }
  otherItems = new Map();
  for (const { meta, items } of scanOtherSessions()) {
    const prev = byId.get(meta.id);
    if (prev && prev.lastTime > meta.lastTime) continue;
    byId.set(meta.id, meta);
    otherItems.set(meta.id, items);
  }
  for (const m of byId.values()) list.push(m);
  list.sort((a, b) => (b.lastTime || '').localeCompare(a.lastTime || ''));
  // A changed transcript gets a new meta object, so comparing the objects in order tells whether anything changed.
  if (list.length !== sessions.length || list.some((m, i) => m !== sessions[i])) generation++;
  sessions = list;
  return sessions;
}

// Which scan the current session list came from: equal numbers mean the same list (caches key on it).
export function scanGeneration() { scan(); return generation; }

export function getMeta(id) {
  if (!byId.has(id)) scan(true);
  return byId.get(id) || null;
}

export function getOtherItems(id) { return otherItems.get(id) || null; }

// Arti docs published in any session, one entry per slug: its versions merged across sessions, newest title first.
export function mergeArtiDocs(metas) {
  const bySlug = new Map();
  for (const m of metas) {
    for (const v of m.artiDocs || []) {
      let e = bySlug.get(v.slug);
      if (!e) { e = { slug: v.slug, title: null, url: null, labels: [], version: 0, versions: new Set(), firstAt: null, lastAt: null, sessions: new Map() }; bySlug.set(v.slug, e); }
      e.versions.add(v.version);
      if (v.version >= e.version) { e.version = v.version; e.title = v.title || e.title; e.url = v.url || e.url; if (v.labels?.length) e.labels = v.labels; }
      if (v.at && (!e.firstAt || v.at < e.firstAt)) e.firstAt = v.at;
      if (v.at && (!e.lastAt || v.at > e.lastAt)) e.lastAt = v.at;
      if (!e.sessions.has(m.id)) e.sessions.set(m.id, { id: m.id, title: m.title, project: m.project, agent: m.agent, lastTime: m.lastTime });
    }
  }
  return [...bySlug.values()].map(e => ({
    ...e, url: e.url ? artiFull(e.url.replace(/\/\d+$/, '')) : artiUrl(e.slug),
    versions: [...e.versions].sort((a, b) => a - b), sessions: [...e.sessions.values()],
  })).sort((a, b) => ((b.lastAt || '') > (a.lastAt || '') ? 1 : -1));
}
