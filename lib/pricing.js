// Nominal list prices per million tokens, used to put a dollar figure on transcript usage.
// Subscription use is not billed per token, so these are estimates. Override in
// ~/.config/chito/config.json: { "prices": { "claude-opus-5-5": { "input": 4, "output": 20, "cacheRead": 0.2, "cacheWrite": 5 } } }.
// cacheWrite (5-minute cache writes) defaults to 1.25x input, cacheWrite1h (1-hour cache writes) to 2x input.
// Usage rows carry cacheWrite (all cache writes) and cacheWrite1h (the 1-hour part of it).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DEFAULTS = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-fable-5-1': { input: 10, output: 50 },
  'claude-fable-5': { input: 10, output: 50 },
  'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-opus-4-7': { input: 5, output: 25 },
  'claude-opus-4-6': { input: 5, output: 25 },
  'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-haiku-4-5': { input: 1, output: 5 },
};

let custom = {};
try { custom = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config', 'chito', 'config.json'), 'utf8')).prices || {}; } catch { }

export function priceFor(model) {
  if (!model) return null;
  const table = { ...DEFAULTS, ...custom };
  // Longest matching prefix, so dated or suffixed ids still resolve.
  const key = Object.keys(table).filter(k => model.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  if (!key) return null;
  const p = table[key];
  return { input: p.input, output: p.output, cacheRead: p.cacheRead ?? p.input * 0.1, cacheWrite: p.cacheWrite ?? p.input * 1.25, cacheWrite1h: p.cacheWrite1h ?? p.input * 2 };
}

export const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, msgs: 0 });

// Add one API message's usage block (transcript message.usage) to a per-model row.
export function addApiUsage(a, u) {
  const w = u.cache_creation_input_tokens || 0;
  a.input += u.input_tokens || 0; a.output += u.output_tokens || 0;
  a.cacheRead += u.cache_read_input_tokens || 0; a.cacheWrite += w;
  a.cacheWrite1h = (a.cacheWrite1h || 0) + Math.min(w, u.cache_creation?.ephemeral_1h_input_tokens || 0);
  a.msgs++;
}

// usage: { model: { input, output, cacheRead, cacheWrite, cacheWrite1h, msgs } } → totals with nominal cost
export function costOf(usage) {
  const out = { ...emptyUsage(), cost: 0, unpriced: false, models: [] };
  for (const [model, u] of Object.entries(usage || {})) {
    const w1h = u.cacheWrite1h || 0;
    out.input += u.input; out.output += u.output; out.cacheRead += u.cacheRead; out.cacheWrite += u.cacheWrite; out.cacheWrite1h += w1h; out.msgs += u.msgs;
    out.models.push(model);
    const p = priceFor(model);
    if (!p) { out.unpriced = true; continue; }
    out.cost += (u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead
      + (u.cacheWrite - w1h) * p.cacheWrite + w1h * p.cacheWrite1h) / 1e6;
  }
  return out;
}

export function mergeUsage(...parts) {
  const acc = {};
  for (const u of parts) for (const [m, x] of Object.entries(u || {})) {
    const a = acc[m] || (acc[m] = emptyUsage());
    a.input += x.input; a.output += x.output; a.cacheRead += x.cacheRead; a.cacheWrite += x.cacheWrite; a.cacheWrite1h += x.cacheWrite1h || 0; a.msgs += x.msgs;
  }
  return acc;
}
