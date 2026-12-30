// Arti docs for the Artifacts page: arti's own list (every doc, latest version) joined with the sessions that
// published each one (lib/index.js artiDocs). If arti can't be reached, the page shows what sessions published.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { artiFull } from '../public/arti-url.js';

const ARTI_URL = (process.env.CHITO_ARTI_URL || 'http://localhost:8091').replace(/\/$/, '');
const ARTI_ENV = process.env.CHITO_ARTI_ENV || path.join(os.homedir(), 'deploy', 'voltcouch', 'config', 'arti.env');
const TTL_MS = 60e3;
const PAGE = 500;

let cached = null, cachedAt = 0, inflight = null;

function secret() {
  if (process.env.ARTI_SERVICE_SECRET) return process.env.ARTI_SERVICE_SECRET;
  try {
    const line = fs.readFileSync(ARTI_ENV, 'utf8').split('\n').find(l => l.startsWith('ARTI_SERVICE_SECRET='));
    return line ? line.slice('ARTI_SERVICE_SECRET='.length).trim().replace(/^["']|["']$/g, '') : null;
  } catch { return null; }
}

async function fetchAll() {
  const key = secret();
  if (!key) throw new Error('no arti service secret');
  const rows = [];
  for (let offset = 0; offset < 20000; offset += PAGE) {
    const r = await fetch(`${ARTI_URL}/api/artifacts?limit=${PAGE}&offset=${offset}`, { headers: { 'X-Arti-Service-Secret': key }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`arti HTTP ${r.status}`);
    const j = await r.json();
    rows.push(...(j.artifacts || []));
    if (!j.artifacts?.length || rows.length >= (j.total ?? 0)) break;
  }
  return rows;
}

/** -> { rows: [...] | null, error }. Rows are cached for a minute; once there are any, a stale list is served at
 * once and refreshed behind, so the PRs on the same page never wait for arti. */
export async function artiList({ force = false } = {}) {
  if (!force && cached && Date.now() - cachedAt < TTL_MS) return cached;
  if (!inflight) {
    inflight = fetchAll()
      .then(rows => { cached = { rows, error: null }; cachedAt = Date.now(); return cached; })
      .catch(e => ({ rows: cached?.rows || null, error: e.message }))
      .finally(() => { inflight = null; });
  }
  return !force && cached ? cached : inflight;
}

/** Publish (or make a new version of) one HTML page as the service user; only people who can sign in to arti see it. */
export async function artiPublish({ slug, title, html, labels = [] }) {
  const key = secret();
  if (!key) throw new Error('no arti service secret');
  const r = await fetch(`${ARTI_URL}/api/artifacts`, {
    method: 'POST', headers: { 'X-Arti-Service-Secret': key, 'content-type': 'application/json' },
    body: JSON.stringify({ named_slug: slug, title, content_type: 'text/html', content: html, labels }), signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw new Error(`arti HTTP ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
}

const bare = url => (url || '').replace(/\/\d+$/, '');

/** Arti's rows (or null) + docs merged from sessions -> one entry per doc, newest first. */
export function joinDocs(rows, sessionDocs) {
  if (!rows) return sessionDocs.map(d => ({ ...d, source: 'sessions' }));
  const bySlug = new Map(sessionDocs.map(d => [d.slug, d]));
  const out = rows.filter(r => !r.deleted_at).map(r => {
    const s = r.named_slug ? bySlug.get(r.named_slug) : null;
    return {
      slug: r.named_slug || null, id: r.artifact_id, title: r.title || r.named_slug || r.artifact_id,
      url: artiFull(bare(r.url) || (r.named_slug ? `${ARTI_URL}/s/${encodeURIComponent(r.named_slug)}` : '')) || null,
      version: r.version || s?.version || 1, versions: s?.versions || [],
      labels: Array.isArray(r.labels) ? r.labels : s?.labels || [], type: r.content_type || null, kind: r.artifact_type || null,
      lastAt: r.created_at || s?.lastAt || null, firstAt: s?.firstAt || null,
      comments: r.open_thread_count || 0, views: r.view_count || 0,
      sessions: s?.sessions || [], source: 'arti',
    };
  });
  return out.sort((a, b) => ((b.lastAt || '') > (a.lastAt || '') ? 1 : -1));
}
