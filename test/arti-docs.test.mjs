// Arti docs on the Artifacts page: publishes found in transcripts, merged by slug, joined with arti's own list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-arti-'));
process.env.CHITO_PROJECTS_DIR = path.join(root, 'projects');
process.env.CHITO_CACHE_DIR = path.join(root, 'cache');
const { artiResults, mergeArtiDocs, parseMeta } = await import('../lib/index.js');
const { joinDocs } = await import('../lib/arti.js');

const result = (slug, version, extra = {}) => JSON.stringify({ named_slug: slug, version, title: `${slug} v${version}`, url: `https://arti.example/s/${slug}/${version}`, labels: ['x'], ...extra });

test('artiResults reads MCP text blocks and shell output', () => {
  assert.deepEqual(artiResults([{ type: 'text', text: result('a', 2) }]).map(d => [d.slug, d.version]), [['a', 2]]);
  assert.deepEqual(artiResults(`HTTP ok\n${result('b', 1)}\n`).map(d => d.slug), ['b']);
  assert.deepEqual(artiResults('no json here'), []);
  assert.deepEqual(artiResults('artifact_id: 43f\nslug:        ski-study (v3)\nhttps://arti.example/s/ski-study/3\n').map(d => [d.slug, d.version, d.url]), [['ski-study', 3, 'https://arti.example/s/ski-study/3']]);
});

test('a transcript yields its publishes, not its reads', () => {
  const dir = path.join(process.env.CHITO_PROJECTS_DIR, '-x');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 's1.jsonl');
  const use = (id, name, input = {}) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T00:00:00Z', message: { id: `m${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
  const res = (id, text) => JSON.stringify({ type: 'user', timestamp: '2026-12-01T00:00:01Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } });
  fs.writeFileSync(f, [
    use('t1', 'mcp__claude_ai_Arti__add_artifact', { named_slug: 'plan' }), res('t1', result('plan', 1)),
    use('t2', 'mcp__claude_ai_Arti__read_artifact'), res('t2', result('other', 3)),
    use('t3', 'mcp__claude_ai_Arti__add_artifact'), res('t3', result('plan', 2)),
    use('t4', 'Bash', { command: 'curl -s -X POST http://localhost:8091/api/artifacts -F x=1' }), res('t4', result('study', 1)),
    use('t5', 'Bash', { command: 'cd /tmp/x && ~/.local/bin/arti add . --slug pkg --type package' }), res('t5', 'slug:        pkg (v1)\nhttps://arti.example/s/pkg/1'),
  ].join('\n') + '\n');
  const meta = parseMeta(f, fs.statSync(f));
  assert.deepEqual(meta.artiDocs.map(d => `${d.slug}@${d.version}`), ['plan@1', 'plan@2', 'study@1', 'pkg@1']);
});

test('mergeArtiDocs keeps one entry per slug with every version', () => {
  const docs = mergeArtiDocs([
    { id: 's1', title: 'one', artiDocs: [{ slug: 'plan', version: 1, title: 'old', at: '2026-12-01' }] },
    { id: 's2', title: 'two', artiDocs: [{ slug: 'plan', version: 3, title: 'new', url: 'https://arti.example/s/plan/3', at: '2026-12-03' }] },
  ]);
  assert.equal(docs.length, 1);
  assert.deepEqual([docs[0].title, docs[0].version, docs[0].versions, docs[0].url, docs[0].sessions.length], ['new', 3, [1, 3], 'https://arti.example/s/plan', 2]);
});

test('joinDocs lists every arti doc and attaches sessions; falls back to sessions without arti', () => {
  const fromSessions = [{ slug: 'plan', version: 2, versions: [1, 2], sessions: [{ id: 's1' }], lastAt: '2026-12-01' }];
  const rows = [
    { named_slug: 'plan', artifact_id: 'a', title: 'Plan', version: 4, url: 'https://arti.example/s/plan/4', created_at: '2026-12-05' },
    { named_slug: 'brief', artifact_id: 'b', title: 'Brief', version: 1, url: 'https://arti.example/s/brief/1', created_at: '2026-12-02' },
    { named_slug: 'gone', artifact_id: 'c', title: 'Gone', version: 1, created_at: '2026-12-09', deleted_at: '2026-12-09' },
  ];
  const docs = joinDocs(rows, fromSessions);
  assert.deepEqual(docs.map(d => [d.slug, d.version, d.sessions.length, d.url]), [['plan', 4, 1, 'https://arti.example/s/plan'], ['brief', 1, 0, 'https://arti.example/s/brief']]);
  assert.equal(joinDocs(null, fromSessions)[0].source, 'sessions');
});
