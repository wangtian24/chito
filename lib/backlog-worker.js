// The board's summary (GET /api/backlog, several MB of JSON from thousands of tickets) built off the server's event
// loop (CHITO-23). Reading SQLite with node:sqlite is synchronous and the build plus JSON and gzip took 150 ms or more
// of the loop on every change; here it runs in a worker thread and hands back the body, its gzip and its ETag.
//
// The summary needs the session list (ticket <-> session links, titles, usage). The server keeps a mirror of it here:
// each request carries only the sessions that changed since the last one (by object identity in the index) and the
// ids that went away.
import { parentPort } from 'node:worker_threads';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { backlogSummary, useSessions } from './backlog.js';

const byId = new Map();
let list = [];
useSessions(() => list);

// Transfer a Buffer's memory when it owns all of it (a big body does; small ones may sit in a shared pool).
const owned = b => b.byteOffset === 0 && b.buffer.byteLength === b.length;

parentPort.on('message', async ({ id, upserts = [], removes = [], extra = {} }) => {
  try {
    for (const r of removes) byId.delete(r);
    for (const s of upserts) byId.set(s.id, s);
    if (upserts.length || removes.length) list = [...byId.values()].sort((a, b) => (b.lastTime || '').localeCompare(a.lastTime || ''));
    const body = Buffer.from(JSON.stringify({ ...(await backlogSummary()), ...extra }));
    const gz = zlib.gzipSync(body, { level: 4 });
    const etag = `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 20)}"`;
    parentPort.postMessage({ id, body, gz, etag }, [body, gz].filter(owned).map(b => b.buffer));
  } catch (e) {
    parentPort.postMessage({ id, error: e.message || String(e) });
  }
});
