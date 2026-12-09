// PR state from GitHub through the local `gh` CLI (no app or token setup: it reuses `gh auth`).
// One GraphQL request per batch of PRs, a few batches at a time; results are cached by how likely they are to
// change, and the cache is kept on disk so a restart doesn't refetch every PR (1400+ took ~80 s cold, CHITO-24).
// Callers get cached states at once; stale ones refresh behind, and PRs never seen are waited for only briefly.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FIELDS = `title state isDraft merged mergedAt closedAt createdAt updatedAt url
  author { login } additions deletions changedFiles headRefName baseRefName reviewDecision
  comments { totalCount }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BATCH = 40;
const PARALLEL = 4;
const WAIT_NEW_MS = 3000; // how long a request waits for PRs with no cached state before answering without them
const CACHE_FILE = path.join(process.env.CHITO_CACHE_DIR || path.join(os.homedir(), '.cache', 'chito'), 'gh-prs.json');
const cache = loadCache(); // url -> { at, data, error }
const inflight = new Map(); // url -> promise of its pending fetch
let lastError = null;
let failedAt = 0; // after a gh failure, only a forced refresh asks GitHub again for a while
const BACKOFF_MS = 30e3;
let saveTimer = null;

function loadCache() {
  try {
    const obj = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    // Only successful lookups persist; errors are retried after a restart.
    return new Map(Object.entries(obj).filter(([, e]) => e && e.data && Number.isFinite(e.at)));
  } catch { return new Map(); }
}

function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const obj = {};
    for (const [url, e] of cache) if (e.data) obj[url] = e;
    const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
    fs.promises.mkdir(path.dirname(CACHE_FILE), { recursive: true })
      .then(() => fs.promises.writeFile(tmp, JSON.stringify(obj)))
      .then(() => fs.promises.rename(tmp, CACHE_FILE))
      .catch(e => console.error('gh-prs cache save failed:', e.message));
  }, 1000);
  saveTimer.unref?.();
}

// Merged PRs never change; closed ones rarely reopen; open ones move.
function ttl(entry) {
  if (!entry.data) return 5 * 60e3;
  if (entry.data.state === 'MERGED') return 24 * 3600e3;
  if (entry.data.state === 'CLOSED') return 10 * 60e3;
  return 60e3;
}

function gh(query) {
  return new Promise(resolve => {
    execFile('gh', ['api', 'graphql', '-f', `query=${query}`], { maxBuffer: 16 << 20, timeout: 30e3 }, (err, stdout, stderr) => {
      // Partial failures (a deleted repo, a missing PR) exit 1 but still print data for the rest.
      let json = null;
      try { json = JSON.parse(stdout); } catch { }
      if (!json) return resolve({ error: (stderr || err?.message || 'gh failed').trim() });
      resolve({ json });
    });
  });
}

function shape(pr) {
  if (!pr) return null;
  return {
    title: pr.title,
    state: pr.isDraft && pr.state === 'OPEN' ? 'DRAFT' : pr.state, // OPEN | DRAFT | MERGED | CLOSED
    mergedAt: pr.mergedAt, closedAt: pr.closedAt, createdAt: pr.createdAt, updatedAt: pr.updatedAt,
    author: pr.author?.login || null,
    additions: pr.additions, deletions: pr.deletions, changedFiles: pr.changedFiles,
    head: pr.headRefName, base: pr.baseRefName,
    review: pr.reviewDecision, // APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | null
    comments: pr.comments?.totalCount ?? 0,
    checks: pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state || null, // SUCCESS | FAILURE | PENDING | ERROR | EXPECTED
  };
}

async function fetchChunk(chunk) {
  const parts = chunk.map((p, j) => {
    const [owner, name] = p.repo.split('/');
    return `p${j}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${p.number}) { ${FIELDS} } }`;
  });
  const { json, error } = await gh(`query { ${parts.join('\n')} }`);
  if (error) { lastError = error; failedAt = Date.now(); return false; }
  const errs = new Map((json.errors || []).map(e => [e.path?.[0], e.message]));
  chunk.forEach((p, j) => {
    const node = json.data?.[`p${j}`]?.pullRequest;
    cache.set(p.url, { at: Date.now(), data: shape(node), error: node ? null : errs.get(`p${j}`) || 'not found' });
  });
  saveSoon();
  return true;
}

// Fetch these PRs in batches, PARALLEL at a time; PRs already being fetched join that fetch.
function fetchAll(prs) {
  const fresh = prs.filter(p => !inflight.has(p.url));
  const chunks = [];
  for (let i = 0; i < fresh.length; i += BATCH) chunks.push(fresh.slice(i, i + BATCH));
  let next = 0, failed = false;
  const worker = async () => {
    while (!failed && next < chunks.length) if (!await fetchChunk(chunks[next++])) failed = true;
  };
  const run = Promise.all(Array.from({ length: Math.min(PARALLEL, chunks.length) }, worker))
    .then(() => { if (!failed && chunks.length) lastError = null; });
  const done = run.catch(() => { }).finally(() => { for (const p of fresh) if (inflight.get(p.url) === done) inflight.delete(p.url); });
  for (const p of fresh) inflight.set(p.url, done);
  return Promise.all([done, ...prs.map(p => inflight.get(p.url))]);
}

/** prs: [{ url, repo, number }] -> Map(url -> { data, error }).
 *  force waits for every PR to refetch; otherwise stale PRs refresh behind and unseen ones get WAIT_NEW_MS. */
export async function prStates(prs, { force = false } = {}) {
  const now = Date.now();
  const valid = prs.filter(p => REPO_RE.test(p.repo || '') && Number.isInteger(p.number));
  if (force) await fetchAll(valid);
  else {
    const missing = valid.filter(p => !cache.has(p.url));
    const stale = valid.filter(p => { const c = cache.get(p.url); return c && now - c.at > ttl(c); });
    const backoff = Date.now() - failedAt < BACKOFF_MS;
    const pending = !backoff && (missing.length || stale.length) ? fetchAll([...missing, ...stale]) : null;
    if (pending && missing.length) {
      let timer;
      await Promise.race([pending, new Promise(r => { timer = setTimeout(r, WAIT_NEW_MS); })]);
      clearTimeout(timer);
    }
  }
  const out = new Map();
  for (const p of valid) {
    const c = cache.get(p.url);
    out.set(p.url, c ? { data: c.data, error: c.error } : { data: null, error: inflight.has(p.url) ? 'loading' : lastError || 'not fetched' });
  }
  return { states: out, error: lastError };
}
