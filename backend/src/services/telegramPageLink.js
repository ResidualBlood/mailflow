import { Parser } from 'htmlparser2';

// The page a notification mail is about (issue, pull request, CI run, ...), linked from the title
// of its Telegram message. Only https links on the sender's own domain count, so mail cannot borrow
// another site's name (TELEGRAM_PAGE_HOSTS adds a host for one sender address), and only the path and
// a comment anchor are kept: query strings carry tokens.
// When it is not clear which page is meant there is no link.

// The match is the page linked to; what a lookahead allows after it is dropped.
const PAGES = [
  ['numbered', /^\/[\w.-]+\/[\w.-]+\/(?:issues|pulls?|discussions)\/(\d+)(?=(?:\/(?:files|changes|commits)(?:\/[0-9a-f.]+)?)?$)/],
  ['numbered', /^\/issues\/(\d+)$/], // Redmine
  ['run', /^\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(?:\/attempts\/\d+)?(?=(?:\/jobs\/\d+)?$)/],
  ['release', /^\/[\w.-]+\/[\w.-]+\/releases\/tag\/([\w.+%-]+)$/],
  ['commit', /^\/[\w.-]+\/[\w.-]+\/commit\/[0-9a-f]{7,64}$/],
];
const ANCHOR = /^#[a-z]+(?:[-_]r?)?\d+$/i; // #issuecomment-1, #discussion_r2, #note-3
const PLAIN_URL = /https:\/\/[^\s<>"'()[\]（）「」【】《》，。；：！？、]+/gi;
const SCAN_LIMIT = 200_000;

function links(html, text) {
  const found = (String(text || '').slice(0, SCAN_LIMIT).match(PLAIN_URL) || []).map(url => url.replace(/[.,;:!?*]+$/, ''));
  if (html) new Parser({ onopentag(name, { href }) { if (name === 'a' && href) found.push(href); } }).end(String(html).slice(0, SCAN_LIMIT));
  return found;
}

// Hosts the sender's mail may link besides its own domain. TELEGRAM_PAGE_HOSTS pairs them, as in
// "git@example.com=code.example.org,...": for a tracker that sends from another domain than its pages.
const pairedHosts = sender => String(process.env.TELEGRAM_PAGE_HOSTS || '').toLowerCase().split(',')
  .map(pair => pair.split('=').map(part => part.trim()))
  .filter(([address, host]) => address === sender && host)
  .map(([, host]) => host);

function page(raw, trusted) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' || !trusted(url.hostname)) return null;
  const path = url.pathname.replace(/\/$/, '');
  for (const [kind, pattern] of PAGES) {
    const match = pattern.exec(path);
    if (match) return { kind, id: match[1], path: match[0], url: url.origin + match[0], anchor: ANCHOR.test(url.hash) ? url.hash : '' };
  }
  return null;
}

// The one page among these, at the one comment they point at; null when they are different pages.
function only(pages) {
  if (new Set(pages.map(p => p.url)).size !== 1) return null;
  const comments = new Set(pages.filter(p => p.anchor).map(p => p.url + p.anchor));
  return comments.size === 1 ? [...comments][0] : pages[0].url;
}

export function pageLink({ subject, fromEmail, html, text }) {
  const sender = String(fromEmail || '').toLowerCase();
  const domain = sender.split('@')[1];
  if (!domain?.includes('.')) return null;
  const paired = pairedHosts(sender);
  const trusted = host => host === domain || host.endsWith(`.${domain}`) || paired.includes(host);
  const title = String(subject || '');
  // "[owner/repo]" as GitHub and Gitea write it. A number is "[Project - Bug #1]" (Redmine) or the
  // last one in the subject, which is where the others put theirs.
  const repo = /\[([\w.-]+\/[\w.-]+)\]/.exec(title)?.[1].toLowerCase();
  const number = (/\[[^\]]*#(\d+)\]/.exec(title) || [...title.matchAll(/#(\d+)/g)].pop())?.[1];
  const pages = links(html, text).map(link => page(link, trusted))
    .filter(p => p && (!repo || p.path.toLowerCase().startsWith(`/${repo}/`)));
  const words = title.split(/[\s()[\]:]+/);
  const release = only(pages.filter(p => p.kind === 'release' && words.includes(p.id)));
  if (release) return release;
  if (number) {
    const named = pages.filter(p => p.kind === 'numbered' && p.id === number);
    if (named.length) return only(named);
    // A failed run of pull request #1 links its run; any other page would be some other subject.
    if (pages.some(p => p.kind !== 'run')) return null;
  }
  return only(pages);
}
