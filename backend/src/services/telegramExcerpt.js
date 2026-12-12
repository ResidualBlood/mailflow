import { Parser } from 'htmlparser2';
import { INVISIBLE_CHARS_RE, SNIPPET_SKIP_TAGS, SNIPPET_VOID_TAGS, isHiddenElement } from './htmlHidden.js';

// The excerpt in a Telegram notification is made from the body, not from messages.snippet: the
// snippet is a list preview and drops link targets on purpose, while here a link is the point
// ("1. Open https://… and sign in"). The excerpt is a list of runs, plain text or a link, which
// telegram.js renders as HTML; the snippet is not touched.
//
// Mail that carries an HTML part is read from it. Some senders (Redmine, Gitea) put Markdown
// source in text/plain, so its "## heading" and "**bold**" would reach the chat as symbols, while
// their HTML is the clean version of the same text. Mail with only text/plain is read from that.

// Inline elements sit inside a line of text; every other element starts a new one, which the flat
// excerpt shows as a space.
const INLINE_TAGS = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'del', 'em', 'font', 'i', 'ins', 'kbd', 'mark', 'q', 's', 'small', 'span', 'strong', 'sub', 'sup', 'tt', 'u']);

const HTML_SCAN_LIMIT = 200_000;
// A link longer than this is a tracking redirect (marketing mail carries them at 300 to 1500
// characters), which nobody can read or check; its label is shown as text. The number of links is
// capped too, so the markup cannot outgrow the message.
const MAX_HREF = 600;
const MAX_LINKS = 3;
// The "view this mail in a browser" link that many newsletters open with says nothing about the mail.
const BOILERPLATE_LINK = /^(?:online version|view (?:this (?:e-?mail|message|newsletter) )?(?:online|in (?:your |a )?(?:web )?browser|as a web ?page)|read (?:it )?online|open in (?:your )?browser|(?:having )?trouble (?:viewing|reading|displaying) (?:this )?(?:e-?mail|message)\??|click here to view (?:this )?(?:e-?mail|message)(?: online| in (?:your )?browser)?|在浏览器中(?:查看|打开)|网页版)[\s.:!>»→-]*$/i;
const invisible = new RegExp(INVISIBLE_CHARS_RE.source, 'g');
// Parentheses are part of an address (wiki/Product_(2026)); only an unpaired closing one is not.
const BARE_URL = /https?:\/\/[^\s<>"'[\]（）「」【】《》，。；：！？、]+/gi;
const URL_TAIL = /[.,;:!?*]$/;

function trimUrl(raw) {
  // The address ends at a closing parenthesis that has no opening one in it, and what follows is text.
  let depth = 0;
  let url = raw;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '(') depth++;
    else if (raw[i] === ')' && depth-- === 0) { url = raw.slice(0, i); break; }
  }
  while (URL_TAIL.test(url)) url = url.slice(0, -1);
  return url;
}

const safeHref = value => {
  const href = String(value || '').trim();
  return /^https?:\/\//i.test(href) && href.length <= MAX_HREF && !/\s/.test(href) ? href : null;
};

const pushRun = (runs, run) => {
  const last = runs[runs.length - 1];
  if (!run.href && last && !last.href) last.text += run.text;
  else runs.push(run);
};

// Visible text of an HTML body as runs; links keep their target. Hidden elements (preheaders,
// display:none) and non-content elements are skipped the way the snippet skips them.
export function htmlExcerptRuns(html, budget) {
  const runs = [];
  let size = 0;
  let skip = 0;
  let hidden = 0;
  let link = null;
  let done = false;
  const add = text => {
    if (link) link.text += text;
    else pushRun(runs, { text });
    size += text.replace(/\s+/g, '').length;
    if (size >= budget * 3) done = true;
  };
  const space = () => {
    if (link) { if (link.text && !/\s$/.test(link.text)) link.text += ' '; return; }
    const last = runs[runs.length - 1];
    if (last && !/\s$/.test(last.text)) pushRun(runs, { text: ' ' });
  };
  const parser = new Parser({
    onopentag(name, attribs) {
      if (SNIPPET_SKIP_TAGS.has(name)) { skip++; return; }
      if (SNIPPET_VOID_TAGS.has(name)) { if (!skip && !hidden) space(); return; }
      if (hidden) hidden++;
      else if (isHiddenElement(attribs)) hidden = 1;
      if (skip || hidden) return;
      if (!INLINE_TAGS.has(name)) space();
      if (name === 'a' && !link) link = { text: '', href: safeHref(attribs.href), depth: 1 };
      else if (link) link.depth++;
    },
    onclosetag(name) {
      if (SNIPPET_SKIP_TAGS.has(name)) { if (skip) skip--; return; }
      if (SNIPPET_VOID_TAGS.has(name)) return;
      if (hidden) { hidden--; return; }
      if (skip) return;
      if (link && --link.depth === 0) {
        const text = link.text.replace(/\s+/g, ' ');
        const href = link.href;
        link = null;
        const leading = !runs.some(r => r.text.trim());
        if (text.trim() && !(leading && BOILERPLATE_LINK.test(text.trim()))) pushRun(runs, href ? { text, href } : { text });
      }
      if (!INLINE_TAGS.has(name)) space();
    },
    ontext(text) {
      if (skip || hidden || done) return;
      const clean = text.replace(invisible, '');
      if (clean) add(clean);
    },
  }, { decodeEntities: true, lowerCaseTags: true });
  try {
    const CHUNK = 65536;
    const source = String(html).slice(0, HTML_SCAN_LIMIT);
    for (let i = 0; i < source.length && !done; i += CHUNK) parser.write(source.slice(i, i + CHUNK));
    parser.end();
  } catch { /* keep what was read before a parser error */ }
  if (link?.text.trim()) pushRun(runs, link.href ? { text: link.text.replace(/\s+/g, ' '), href: link.href } : { text: link.text });
  return runs;
}

// text/plain as runs: every http(s) address becomes a link, shown as written.
export function plainExcerptRuns(text) {
  const runs = [];
  const source = String(text).replace(invisible, '').slice(0, HTML_SCAN_LIMIT);
  let at = 0;
  for (const match of source.matchAll(BARE_URL)) {
    const url = trimUrl(match[0]);
    if (match.index > at) pushRun(runs, { text: source.slice(at, match.index) });
    const href = safeHref(url);
    pushRun(runs, href ? { text: url, href } : { text: url });
    at = match.index + url.length;
  }
  if (at < source.length) pushRun(runs, { text: source.slice(at) });
  return runs;
}

const escapeText = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = value => escapeText(value).replace(/"/g, '&quot;');

// Runs to one line of text with the links as ranges into it: whitespace collapsed to single
// spaces across run boundaries, nothing at either end.
function flatten(runs) {
  let text = '';
  let pending = false;
  const links = [];
  for (const run of runs) {
    let start = null;
    for (const ch of run.text) {
      if (/\s/.test(ch)) { pending = text.length > 0; continue; }
      if (pending) { text += ' '; pending = false; }
      if (start === null) start = text.length;
      text += ch;
    }
    if (run.href && start !== null) links.push({ start, end: text.length, href: run.href });
  }
  return { text, links };
}

// The excerpt as Telegram HTML, at most max characters of shown text. Where the cut falls inside
// a link, the link is left out whole, so a link is never half there.
export function renderExcerpt(runs, max) {
  let { text, links } = flatten(runs);
  if (text.length > max) {
    let cut = Math.max(0, max - 1);
    const inside = links.find(l => l.start < cut && cut < l.end);
    if (inside) cut = inside.start;
    if (/[\uD800-\uDBFF]$/.test(text.slice(0, cut))) cut--;
    text = `${text.slice(0, cut).trimEnd()}…`;
    links = links.filter(l => l.start < cut).map(l => ({ ...l, end: Math.min(l.end, cut) }));
  }
  links = links.slice(0, MAX_LINKS);
  let html = '';
  let at = 0;
  for (const l of links) {
    html += escapeText(text.slice(at, l.start)) + `<a href="${escapeAttr(l.href)}">${escapeText(text.slice(l.start, l.end))}</a>`;
    at = l.end;
  }
  return html + escapeText(text.slice(at));
}

// body: { text (text/plain), html, snippet }. Returns Telegram HTML, '' when there is nothing.
// The snippet is for a mail whose body is not at hand. Once a body was read and nothing visible is
// left in it (a hidden preheader, a lone "view online" link), the excerpt is empty: the snippet or
// the body as plain text would bring back what was just left out.
export function telegramExcerpt({ text, html, snippet }, max) {
  if (max <= 0) return '';
  if (html) {
    const out = renderExcerpt(htmlExcerptRuns(html, max), max);
    if (out) return out;
  }
  if (text) return renderExcerpt(plainExcerptRuns(text), max);
  if (html) return '';
  return renderExcerpt([{ text: snippet || '' }], max);
}
