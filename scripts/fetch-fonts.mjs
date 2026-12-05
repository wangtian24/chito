// Refresh the self-hosted theme fonts: reads the Google Fonts URL from FAMILIES below, saves each woff2 to
// public/fonts/ and writes public/fonts.css pointing at them. Run after adding a theme font:
//   node scripts/fetch-fonts.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const FAMILIES = [
  'Hanken+Grotesk:wght@400;500;600;700;800', 'IBM+Plex+Mono:wght@400;500', 'Host+Grotesk:wght@400;500;600;700;800',
  'Atkinson+Hyperlegible+Mono:wght@400;500', 'Epilogue:wght@400;500;600;700;800', 'Schibsted+Grotesk:wght@500;600;700;800',
  'Instrument+Sans:wght@400;500;600', 'DM+Mono:wght@400;500', 'Mona+Sans:wght@400;500;600;700;800', 'Geist:wght@400;500;600;700;800',
  'Geist+Mono:wght@400;500', 'Inter:wght@400;500;600;700;800', 'IBM+Plex+Sans:wght@400;500;600;700', 'Figtree:wght@400;500;600;700;800',
];
const url = `https://fonts.googleapis.com/css2?${FAMILIES.map(f => `family=${f}`).join('&')}&display=swap`;
// A current browser's user agent, so Google answers with woff2.
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';

let css = await (await fetch(url, { headers: { 'user-agent': UA } })).text();
const dir = path.join(ROOT, 'public/fonts');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
const urls = [...new Set(css.match(/https:\/\/fonts\.gstatic\.com\/[^)]+/g) || [])].sort();
for (const u of urls) {
  const name = `${u.split('/s/')[1].split('/')[0]}-${crypto.createHash('sha1').update(u).digest('hex').slice(0, 10)}.woff2`;
  fs.writeFileSync(path.join(dir, name), Buffer.from(await (await fetch(u)).arrayBuffer()));
  css = css.split(u).join(`/fonts/${name}`);
}
fs.writeFileSync(path.join(ROOT, 'public/fonts.css'), `/* Self-hosted copies of the Google Fonts the themes use (SIL Open Font License); a local file keeps the
   stylesheet from holding up the page's scripts. Regenerate with: node scripts/fetch-fonts.mjs */
${css}`);
console.log(`${urls.length} font files in public/fonts`);
