// What the snippet and the Telegram excerpt both need to read visible text out of an HTML body.

// Regex matching invisible / zero-width / filler Unicode chars used by email marketers
// as "preheader killers" to prevent snippet text from leaking into mail-client previews.
// U+00AD soft-hyphen, U+034F combining grapheme joiner, U+200B zero-width space,
// U+200C ZWNJ, U+200D ZWJ, U+200E LTR mark, U+200F RTL mark,
// U+2007 figure space, U+2060 word joiner, U+2061-U+2064 invisible operators,
// U+FEFF BOM / zero-width no-break space.
export const INVISIBLE_CHARS_RE = new RegExp(
  [0x00AD, 0x034F, 0x200B, 0x200C, 0x200D, 0x200E, 0x200F, 0x2007, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xFEFF]
    .map(n => String.fromCodePoint(n)).join('|'),
  'g'
);

export const SNIPPET_SKIP_TAGS = new Set(['script', 'style', 'head', 'title', 'noscript']);

// Inline-style or attribute markers for text that is never shown: the preheader that
// ESPs tuck in at the top of the body (display:none, max-height:0 ...). mso-hide:all is
// left out on purpose: only Outlook desktop honours it, every other client shows the content.
const ZERO_LENGTH_RE = /^(?:0+(?:\.\d*)?|\.0+)(?:[a-z]+|%)?$/;
const ZERO_NUMBER_RE = /^(?:0+(?:\.0*)?|\.0+)$/;
export function isHiddenElement(attribs) {
  if (attribs.hidden !== undefined) return true;
  const style = attribs.style;
  if (!style) return false;
  for (const decl of style.split(';')) {
    const colon = decl.indexOf(':');
    if (colon < 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const value = decl.slice(colon + 1).replace(/!important/i, '').trim().toLowerCase();
    if (prop === 'display' && value === 'none') return true;
    if (prop === 'visibility' && value === 'hidden') return true;
    if (prop === 'max-height' && ZERO_LENGTH_RE.test(value)) return true;
    if (prop === 'opacity' && ZERO_NUMBER_RE.test(value)) return true;
  }
  return false;
}
export const SNIPPET_VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
