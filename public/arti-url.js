// Arti doc links always open the full view (CHITO-51): https://arti.voltcouch.com/s/<slug>?v=full.
// Shared by the server (Slack text) and the browser (chito links), so no imports.
//
//   artiUrl('my-doc')                       → https://arti.voltcouch.com/s/my-doc?v=full
//   artiFull('…/s/x?file=index.html')       → …/s/x?file=index.html&v=full   (other params kept)
//   artiFull('…/s/x?v=raw')                 → unchanged (an explicit v= wins)
//   artiFullText('see https://arti…/s/x.')  → every arti /s/ URL in the text, trailing punctuation left outside

export const ARTI_PUBLIC = 'https://arti.voltcouch.com';
const HOST = /^https?:\/\/arti\.voltcouch\.com\/s\/[^/?#\s]/i;

// One URL: add v=full to an arti /s/<slug> link that has no v= yet; anything else comes back as it was.
export function artiFull(url) {
  const s = String(url ?? '');
  if (!HOST.test(s)) return s;
  const hash = s.indexOf('#');
  const head = hash < 0 ? s : s.slice(0, hash), tail = hash < 0 ? '' : s.slice(hash);
  const q = head.indexOf('?');
  if (q >= 0 && /(^|&|&amp;)v=/.test(head.slice(q + 1))) return s;
  return head + (q < 0 ? '?' : /[?&]$/.test(head) ? '' : '&') + 'v=full' + tail;
}

// The full-view link to an arti doc by slug (or a full URL, normalized).
export function artiUrl(slug, base = ARTI_PUBLIC) {
  if (!slug) return '';
  if (/^https?:\/\//.test(slug)) return artiFull(slug);
  return artiFull(`${String(base || ARTI_PUBLIC).replace(/\/$/, '')}/s/${encodeURIComponent(slug)}`);
}

// Every arti /s/ URL in a piece of text (Slack mrkdwn, Markdown, plain); sentence punctuation stays outside.
// (an escaped &gt; / &lt; right after a bare URL ends it, as < and > do)
const IN_TEXT = /https?:\/\/arti\.voltcouch\.com\/s\/(?:(?!&gt;|&lt;)[^\s<>|()\[\]"'`])+/gi;
export function artiFullText(text) {
  if (text == null) return text;
  return String(text).replace(IN_TEXT, m => {
    const p = m.match(/[.,;:!?*_~]+$/);
    return p ? artiFull(m.slice(0, -p[0].length)) + p[0] : artiFull(m);
  });
}
