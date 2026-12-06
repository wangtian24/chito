#!/usr/bin/env node
// Installs dependencies when node_modules is missing them. Fresh git worktrees (every backlog worker) have no
// node_modules, so /vendor/marked.js 404s, the page script never boots and every browser test times out (CHITO-20).
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// The files server.js serves as /vendor/*; keep in sync with its static map.
export const VENDOR = ['node_modules/marked/lib/marked.esm.js', 'node_modules/dompurify/dist/purify.es.mjs'];
export const missingDeps = () => VENDOR.filter(f => !fs.existsSync(path.join(ROOT, f)));

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (missingDeps().length) {
    console.log('[ensure-deps] node_modules incomplete; running npm ci');
    execSync('npm ci --no-audit --no-fund', { cwd: ROOT, stdio: 'inherit' });
  }
}
