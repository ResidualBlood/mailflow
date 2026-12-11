// Markdown to the HTML subset Telegram renders (parse_mode HTML). AI replies come back as
// Markdown; Telegram shows the symbols literally unless they are turned into tags. Only what
// models actually emit is handled: headings, bold, italic, inline code, fenced code, links,
// bullet and numbered lists, rules. Everything else is escaped text.

const escapeHtml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = value => escapeHtml(value).replace(/"/g, '&quot;');

// Private-use characters never occur in the text being converted (see strip below), so a span
// pulled out of a line can be put back without being mistaken for the line's own content.
const OPEN = '\uE000';
const CLOSE = '\uE001';
const PLACEHOLDER = /\uE000(\d+)\uE001/g;

const FENCE = /^\s*(```|~~~)/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;
const LINK = /\[([^\]\n]+)\]\((\S+?(?:\([^\s()]*\)\S*?)*)\)/g;
const CODE_SPAN = /(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g;
const BOLD_STAR = /\*\*(?=[^\s*])([^\n]*?[^\s*])\*\*/g;
const BOLD_UNDER = /(?<![A-Za-z0-9_])__(?=[^\s_])([^\n]*?[^\s_])__(?![A-Za-z0-9_])/g;
const ITALIC_STAR = /(?<![A-Za-z0-9*])\*(?=[^\s*])([^\n]*?[^\s*])\*(?![A-Za-z0-9*])/g;
const ITALIC_UNDER = /(?<![A-Za-z0-9_])_(?=[^\s_])([^\n]*?[^\s_])_(?![A-Za-z0-9_])/g;
const SAFE_URL = /^(?:https?:\/\/|mailto:)/i;

// Tags open in a well-nested order, or the line is not valid HTML for Telegram.
function nested(html) {
  const stack = [];
  for (const [, closing, name] of html.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
    if (!closing) stack.push(name);
    else if (stack.pop() !== name) return false;
  }
  return stack.length === 0;
}

function inline(text, { emphasis = true } = {}) {
  const spans = [];
  const texts = [];
  const hold = (html, plain = '') => {
    spans.push(html);
    texts.push(plain);
    return `${OPEN}${spans.length - 1}${CLOSE}`;
  };

  let work = text
    .replace(CODE_SPAN, (_, __, code) => hold(`<code>${escapeHtml(code)}</code>`, code))
    .replace(LINK, (_, label, url) => {
      // Telegram does not let a link contain code, so a code span in the label is just its text.
      const shown = inline(label.replace(PLACEHOLDER, (__, id) => texts[id]), { emphasis });
      if (!SAFE_URL.test(url)) return hold(`${shown} (${escapeHtml(url)})`);
      return hold(`<a href="${escapeAttr(url)}">${shown}</a>`);
    });
  work = escapeHtml(work);
  if (emphasis) {
    work = work
      .replace(BOLD_STAR, '<b>$1</b>')
      .replace(BOLD_UNDER, '<b>$1</b>')
      .replace(ITALIC_STAR, '<i>$1</i>')
      .replace(ITALIC_UNDER, '<i>$1</i>');
  }
  return work.replace(PLACEHOLDER, (_, id) => spans[id]);
}

function line(text) {
  const html = inline(text);
  return nested(html) ? html : inline(text, { emphasis: false });
}

export function markdownToTelegramHtml(markdown) {
  const lines = String(markdown ?? '')
    .replace(/[\uE000\uE001]/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const out = [];
  let fence = null;
  for (const text of lines) {
    if (fence) {
      if (FENCE.test(text) && text.trim().startsWith(fence.marker)) {
        out.push(`<pre>${escapeHtml(fence.lines.join('\n'))}</pre>`);
        fence = null;
      } else {
        fence.lines.push(text);
      }
      continue;
    }
    const open = FENCE.exec(text);
    if (open) {
      fence = { marker: open[1], lines: [] };
      continue;
    }
    if (RULE.test(text)) {
      out.push('');
      continue;
    }
    const heading = HEADING.exec(text);
    if (heading) {
      // Bold inside a bold heading would add nothing, and Telegram draws no heading sizes.
      const inner = line(heading[1]).replace(/<\/?b>/g, '');
      out.push(inner ? `<b>${inner}</b>` : '');
      continue;
    }
    const item = LIST_ITEM.exec(text);
    if (item) {
      const marker = /^[-*+]$/.test(item[2]) ? '•' : item[2];
      out.push(`${item[1]}${marker} ${line(item[3])}`);
      continue;
    }
    out.push(line(text));
  }
  // The reply ended inside a fence: show what was written rather than lose it.
  if (fence) out.push(`<pre>${escapeHtml(fence.lines.join('\n'))}</pre>`);
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// What a Telegram HTML message says without its markup, for the resend after Telegram refuses to
// parse it.
export function telegramHtmlToPlain(html) {
  return String(html ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}
