// The Chief of Staff's morning brief (CHITO-BOTS-16, backlog/bin/brief.py): at the top of the Overview tab and of the
// Org page. Data: GET /api/bots/brief (lib/bots.js), refreshed every minute while shown. The CoS writes it in Slack's
// style (*bold*), so single-star bold is turned into Markdown bold before rendering, and every ticket key (shorthand
// "-9" spelled out), PR and arti page becomes a link (public/linkify.js; ticket links open in the app).
import { t as tr } from '/i18n.js';
import { mdLinkify } from '/linkify.js';

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const st = { text: '', value: null, at: 0, loading: null };

function load(rerender) {
  if (st.loading || Date.now() - st.at < 60000) return;
  st.loading = fetch('/api/bots/brief', { cache: 'no-store' }).then(r => r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`)))
    .then(txt => { st.at = Date.now(); if (txt !== st.text) { st.text = txt; st.value = JSON.parse(txt); rerender?.(); } })
    .catch(() => { st.at = Date.now(); })
    .finally(() => { st.loading = null; });
}

// Slack mrkdwn bold (*x*) → Markdown bold (**x**); leaves **x** and list bullets ("* x") alone. A line that is only a
// bold heading (*Teams*) gets blank lines around it, or Markdown folds it into the bullet above.
export const slackBold = s => String(s || '')
  .replace(/^[ \t]*\*(?!\s)([^*\n]+?)\*[ \t]*$/gm, '\n*$1*\n')
  .replace(/(^|[\s(])\*(?!\s)([^*\n]+?)\*(?=$|[\s).,:;!?])/gm, '$1**$2**')
  .replace(/^\n+/, '');

const dayLabel = day => {
  const d = new Date(`${day}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? day : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
};

// The brief as a section, or null while loading / when there is none (empty: a placeholder instead, for the Org page).
// opts: { md (text → element), linkTo (a, path) → a, rerender, empty }
export function briefSection({ md, linkTo, rerender, empty = false } = {}) {
  load(rerender);
  const b = st.value?.brief;
  if (!b) {
    if (!empty || !st.value) return null;
    return el('div', 'brief brief-none', tr('No morning brief yet. The Chief of Staff writes one after the 8 AM pulse.'));
  }
  const box = el('section', `brief${st.value.fresh ? '' : ' brief-old'}`);
  const head = el('div', 'brief-head');
  head.append(el('span', 'brief-title', tr('Morning brief')), el('span', 'brief-day', dayLabel(b.day)));
  if (!st.value.fresh) head.append(el('span', 'brief-stale', tr('not today’s')));
  const slack = b.post_ts ? tr('in Slack') : b.post_error ? tr('Slack post failed') : b.post ? tr('Slack post queued') : null;
  if (slack) { const s = el('span', `brief-slack${b.post_error ? ' err' : ''}`, slack); if (b.post_error) s.title = b.post_error; head.append(s); }
  const who = el('a', 'brief-who', tr('Chief of Staff'));
  who.href = `/org/${encodeURIComponent(b.bot)}`;
  head.append(linkTo ? linkTo(who, `/org/${encodeURIComponent(b.bot)}`) : who);
  const body = md ? md(mdLinkify(slackBold(b.body), { projects: st.value.projects })) : el('div', 'md', b.body);
  if (linkTo) body.querySelectorAll('a[href^="/"]:not([href^="//"])').forEach(a => linkTo(a, a.getAttribute('href')));
  body.classList.add('brief-body');
  box.append(head, body);
  return box;
}
