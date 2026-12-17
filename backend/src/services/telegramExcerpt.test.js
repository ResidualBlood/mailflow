import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderExcerpt, telegramExcerpt } from './telegramExcerpt.js';
import { snippetFromBody } from './messageParser.js';

const fixture = name => readFileSync(new URL(`./__fixtures__/telegram-format/${name}`, import.meta.url), 'utf8');
const shown = html => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

describe('a link in an excerpt', () => {
  const company = fixture('company-password.txt');

  it('stays in a text/plain body, where the snippet drops it', () => {
    expect(snippetFromBody(company, '')).not.toContain('auth.example.test');
    const excerpt = telegramExcerpt({ text: company }, 200);
    expect(excerpt).toContain('1. 打开 <a href="https://auth.example.test">https://auth.example.test</a> ，用户名 user01');
    expect(excerpt).not.toContain('打开 ，');
  });

  it('is kept with its label from an HTML body', () => {
    const html = '<p>1. 打开 <a href="https://auth.example.test/login?a=1&b=2">登录页</a>，用户名 user01</p>';
    expect(telegramExcerpt({ html }, 200)).toBe('1. 打开 <a href="https://auth.example.test/login?a=1&amp;b=2">登录页</a>，用户名 user01');
  });

  it('is never cut in the middle: a link that does not fit is left out whole', () => {
    const out = telegramExcerpt({ text: `${'a'.repeat(40)} https://example.test/${'p'.repeat(80)} tail` }, 60);
    expect(out).not.toContain('<a');
    expect(shown(out).length).toBeLessThanOrEqual(60);
    expect(out.endsWith('…')).toBe(true);
  });

  it('is shown as its label only when the address is a tracking redirect, and capped in number', () => {
    const long = `https://click.example.test/${'x'.repeat(700)}`;
    const html = `<a href="${long}">Claim prize</a> then ${[1, 2, 3, 4, 5].map(n => `<a href="https://example.test/${n}">link ${n}</a>`).join(' ')}`;
    const out = telegramExcerpt({ html }, 200);
    expect(out).toContain('Claim prize then');
    expect(out).not.toContain(long);
    expect(out.match(/<a /g)).toHaveLength(3);
    expect(shown(out)).toBe('Claim prize then link 1 link 2 link 3 link 4 link 5');
  });

  it('escapes the address and the label', () => {
    const out = telegramExcerpt({ html: '<a href="https://example.test/?q=\\"x\\"&r=<1>">a &lt; b</a>' }, 200);
    expect(out).toContain('&lt;');
    expect(out).not.toMatch(/<a href="[^"]*[<>][^"]*"/);
  });

  it('is not made of a javascript: or relative address', () => {
    const out = telegramExcerpt({ html: '<a href="javascript:alert(1)">one</a> <a href="/rel">two</a>' }, 200);
    expect(out).toBe('one two');
  });
});

describe('Markdown source in text/plain (Redmine, Gitea)', () => {
  it.each([
    ['redmine-update', /问题 <a href="https:\/\/redmine\.example\.test\/issues\/79#change-491">#79<\/a> 已由 Alice （Gitea） 更新。 口径回复（Alice 2026-12-11 09:53） 1\. 数据来源 —— 有，按实测值参与计算 矩阵覆盖/],
    ['gitea-comment', /^硬件汇总 HEAD：0123456789abcdef0123456789abcdef01234567 目标结果 job 目标 状态 用时\(s\) hw layout 通过 0\.234 hw bom 人工核对 0\.208 更新：BOM 已按推荐换料，PCB 不动。$/],
  ])('reads the HTML, so %s has no Markdown symbols and keeps its links', (name, expected) => {
    const text = fixture(`${name}.txt`);
    const html = fixture(`${name}.html`);
    const before = snippetFromBody(text, html);
    expect(before).toMatch(/##|\*\*|\*更新\*|^\*\*\*\*/);
    const out = telegramExcerpt({ text, html, snippet: before }, 200);
    expect(out).not.toMatch(/#{2}|\*/);
    expect(out).toMatch(expected);
  });

  it('leaves a * or # in ordinary text alone, since only a mail with HTML is read from it and plain text is not rewritten', () => {
    const text = 'Order #4412 shipped. Total 5 * 3 = 15 *fast* shipping, see ## notes';
    expect(telegramExcerpt({ text }, 200)).toBe(text);
    const html = '<p>Order #4412 shipped. Total 5 * 3 = 15</p>';
    expect(telegramExcerpt({ text: 'ignored', html }, 200)).toBe('Order #4412 shipped. Total 5 * 3 = 15');
  });
});

describe('template text in a newsletter', () => {
  it('drops a leading "view online" link and a hidden preheader, keeps the greeting', () => {
    const html = '<div style="display:none;max-height:0">Preview sentence</div><table><tr><td><a href="https://news.example.test/e/es?s=1">ONLINE VERSION</a></td></tr><tr><td>Hey Residual, this week brings sign-up changes.</td></tr></table>';
    expect(telegramExcerpt({ html }, 200)).toBe('Hey Residual, this week brings sign-up changes.');
  });

  it('keeps a link with that wording once the mail has said something else', () => {
    const html = '<p>Your invoice is ready.</p><p><a href="https://example.test/v">View online</a></p>';
    expect(shown(telegramExcerpt({ html }, 200))).toBe('Your invoice is ready. View online');
  });
});

describe('fallbacks and limits', () => {
  it('uses the snippet when there is no body, and nothing when the length is 0', () => {
    expect(telegramExcerpt({ snippet: 'a < b' }, 200)).toBe('a &lt; b');
    expect(telegramExcerpt({ text: 'body', snippet: 's' }, 0)).toBe('');
    expect(telegramExcerpt({}, 200)).toBe('');
  });

  it('reads the text when the HTML has none', () => {
    expect(telegramExcerpt({ text: 'plain words', html: '<style>p{}</style><img src="x">' }, 200)).toBe('plain words');
  });

  it('cuts at the length with an ellipsis and never inside a surrogate pair', () => {
    const out = telegramExcerpt({ text: '😀'.repeat(50) }, 11);
    expect(out).toBe(`${'😀'.repeat(5)}…`);
    expect(renderExcerpt([{ text: 'abcdef' }], 4)).toBe('abc…');
  });
});

describe('addresses in text/plain', () => {
  const hrefs = text => [...telegramExcerpt({ text }, 300).matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map(m => [m[1], m[2]]);

  it('keeps an underscore that ends the address', () => {
    expect(telegramExcerpt({ text: 'Open https://example.test/reset?code=abc_ now' }, 200))
      .toBe('Open <a href="https://example.test/reset?code=abc_">https://example.test/reset?code=abc_</a> now');
  });

  it('keeps a pair of parentheses inside the address and drops only an unpaired outer one', () => {
    expect(hrefs('Open https://example.test/wiki/Product_(2026) now')).toEqual([['https://example.test/wiki/Product_(2026)', 'https://example.test/wiki/Product_(2026)']]);
    expect(hrefs('(see https://example.test/a)')).toEqual([['https://example.test/a', 'https://example.test/a']]);
    expect(hrefs('(see https://example.test/wiki/Product_(2026)).')).toEqual([['https://example.test/wiki/Product_(2026)', 'https://example.test/wiki/Product_(2026)']]);
  });

  it('ends the address at an unpaired closing parenthesis, not at the end of the word', () => {
    expect(hrefs('See (https://example.test/a),then continue')).toEqual([['https://example.test/a', 'https://example.test/a']]);
    expect(hrefs('See (https://example.test/wiki/Product_(2026)),then continue')).toEqual([['https://example.test/wiki/Product_(2026)', 'https://example.test/wiki/Product_(2026)']]);
  });

  it('still leaves sentence punctuation out of the address', () => {
    expect(hrefs('Go to https://example.test/a, or https://example.test/b.')).toEqual([['https://example.test/a', 'https://example.test/a'], ['https://example.test/b', 'https://example.test/b']]);
  });
});

describe('links and what is around them', () => {
  it('keeps the spaces at the edge of a link label', () => {
    expect(telegramExcerpt({ html: '<p>See<a href="https://example.test/a"> the report </a>now.</p>' }, 200))
      .toBe('See <a href="https://example.test/a">the report</a> now.');
  });

  it('leaves out a first link that does not fit, whole, instead of showing half its label', () => {
    const out = telegramExcerpt({ text: 'https://example.test/path is the original link' }, 10);
    expect(out).toBe('…');
  });

  it('brings back nothing that was filtered out of a body that was fetched', () => {
    expect(telegramExcerpt({ html: '<span hidden>HIDDEN CONTENT</span>', snippet: 'HIDDEN CONTENT' }, 200)).toBe('');
    expect(telegramExcerpt({ html: '<a href="https://example.test/web">View online</a>', snippet: 'View online' }, 200)).toBe('');
    expect(telegramExcerpt({ text: '', html: '<img src="x">', snippet: 'old snippet' }, 200)).toBe('');
  });

  it('keeps content wrapped in mso-hide:all, which only Outlook desktop hides', () => {
    const html = '<div style="mso-hide:all"><table><tr><td>Your invoice for March is ready to view</td></tr></table></div>';
    expect(telegramExcerpt({ html }, 200)).toBe('Your invoice for March is ready to view');
  });
});
