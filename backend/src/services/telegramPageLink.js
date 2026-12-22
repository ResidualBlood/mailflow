import { Parser } from 'htmlparser2';

// The issue, pull request, CI run, ... a notification is about, linked from its title. Only https on
// the sender's domain (or a paired host, below), path and comment anchor only; none when unclear.

// What a lookahead allows after the match is dropped from the link.
const PAGES = [
  ['numbered', /^\/[\w.-]+\/[\w.-]+\/(?:issues|pulls?|discussions)\/(\d+)(?=(?:\/(?:files|changes|commits)(?:\/[0-9a-f.]+)?)?$)/],
  ['numbered', /^\/issues\/(\d+)$/], // Redmine
  ['run', /^\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(?:\/attempts\/\d+)?(?=(?:\/jobs\/\d+)?$)/],
  ['release', /^\/[\w.-]+\/[\w.-]+\/releases\/tag\/([\w.+%-]+)$/],
  ['commit', /^\/[\w.-]+\/[\w.-]+\/commit\/[0-9a-f]{7,64}$/],
];
// Only the anchors trackers point at a comment or event with; anything else could carry a token.
const ANCHOR = /^#(?:(?:issuecomment|pullrequestreview|discussioncomment|commitcomment|event|note|change)-|discussion_r|r)\d{1,20}$/;
const MAX_URL = 600; // a longer one could push the message over Telegram's limits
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
  if (url.protocol !== 'https:' || !trusted(url.hostname) || url.pathname.length + url.origin.length > MAX_URL) return null;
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
  const anchored = pages.filter(p => p.anchor);
  const said = anchored.filter(p => !p.anchor.startsWith('#event-'));
  const comments = new Set((said.length ? said : anchored).map(p => p.url + p.anchor));
  return comments.size === 1 ? [...comments][0] : pages[0].url;
}

export function pageLink({ subject, fromEmail, html, text }) {
  const sender = String(fromEmail || '').toLowerCase();
  const [local, domain, more] = sender.split('@');
  if (!local || more !== undefined || !domain?.includes('.')) return null;
  const paired = pairedHosts(sender);
  const trusted = host => host === domain || host.endsWith(`.${domain}`) || paired.includes(host);
  const title = String(subject || '');
  const repo = /\[([\w.-]+\/[\w.-]+)\]/.exec(title)?.[1].toLowerCase(); // as GitHub and Gitea write it
  const pages = links(html, text).map(link => page(link, trusted))
    .filter(p => p && (!repo || p.path.toLowerCase().startsWith(`/${repo}/`)));
  const named = number => pages.filter(p => p.kind === 'numbered' && p.id === number);
  const runsOnly = pages.every(p => p.kind === 'run');
  // The subject's own number, "[Project - Bug #1]" or a closing "(#1)", "(PR #1)", "(Issue #1)", is
  // that page or nothing; only a bare "(#1)" may also be the failed run of pull request #1.
  const redmine = /^(?:re:\s*)?\[[^\]]*#(\d+)\]/i.exec(title);
  const suffix = /\((?:(issue|pr|discussion) )?#(\d+)\)\s*$/i.exec(title);
  const own = redmine?.[1] || suffix?.[2];
  if (own) {
    if (named(own).length) return only(named(own));
    return !suffix?.[1] && runsOnly ? only(pages) : null;
  }
  const words = title.split(/[\s()[\]:]+/);
  // A release by its tag and a number mentioned elsewhere: both found is one too many.
  const mentioned = [...title.matchAll(/#(\d+)/g)].pop()?.[1];
  const found = [...pages.filter(p => p.kind === 'release' && words.includes(p.id)), ...named(mentioned)];
  if (found.length) return only(found);
  return !mentioned || runsOnly ? only(pages) : null;
}
