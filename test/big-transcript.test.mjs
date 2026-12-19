// A transcript bigger than one read slice: every line is counted once, whatever slice boundary it straddles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chito-big-'));
process.env.CHITO_PROJECTS_DIR = path.join(root, 'projects');
process.env.CHITO_CACHE_DIR = path.join(root, 'cache');
process.env.CHITO_READ_SLICE = '1000';
const { parseMeta } = await import('../lib/index.js');

const dir = path.join(process.env.CHITO_PROJECTS_DIR, '-x');
fs.mkdirSync(dir, { recursive: true });
const user = i => JSON.stringify({ type: 'user', timestamp: '2026-12-01T00:00:00Z', message: { role: 'user', content: `prompt ${i} ${'x'.repeat(i % 7 * 30)}` } });
const asst = i => JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T00:00:01Z', message: { id: `m${i}`, model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: `answer ${i}` }], usage: { input_tokens: 10, output_tokens: 1 } } });

test('a transcript read over many slices counts every line once', () => {
  const f = path.join(dir, 'big.jsonl');
  const lines = [];
  for (let i = 0; i < 100; i++) lines.push(user(i), asst(i));
  fs.writeFileSync(f, lines.join('\n') + '\n');
  assert.ok(fs.statSync(f).size > 20 * 1000);
  const meta = parseMeta(f, fs.statSync(f));
  assert.deepEqual([meta.userTurns, meta.assistantMsgs, meta.tokens.input, meta.lastPrompt.split(' ').slice(0, 2).join(' ')], [100, 100, 1000, 'prompt 99']);

  fs.appendFileSync(f, user(100) + '\n' + asst(100) + '\n');
  const more = parseMeta(f, fs.statSync(f));
  assert.deepEqual([more.userTurns, more.assistantMsgs, more.tokens.input], [101, 101, 1010]);
});

test('a line longer than a slice is skipped, not looped on', () => {
  const f = path.join(dir, 'long-line.jsonl');
  fs.writeFileSync(f, [user(1), JSON.stringify({ type: 'user', message: { role: 'user', content: 'y'.repeat(5000) } }), asst(1)].join('\n') + '\n');
  const meta = parseMeta(f, fs.statSync(f));
  assert.deepEqual([meta.userTurns, meta.assistantMsgs], [1, 1]);
});
