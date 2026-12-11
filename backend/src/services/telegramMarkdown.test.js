import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { markdownToTelegramHtml, telegramHtmlToPlain } from './telegramMarkdown.js';

const sample = name => readFileSync(new URL(`./__fixtures__/ai-markdown/sample-${name}.md`, import.meta.url), 'utf8');
const LINK = '<a href="https://www.tenetresearch.ai/app?tab=marketfeed">';

describe('markdownToTelegramHtml on real AI replies', () => {
  it('turns the NBIS reply into headings, bullets and a link with no Markdown left', () => {
    const html = markdownToTelegramHtml(sample('nbis'));
    expect(html).not.toMatch(/#{2,}|^\* |^---|\]\(http/m);
    expect(html).toContain('<b>Tenet Research 研报核心速递</b>');
    expect(html).toContain('<b>1. 核心标的与交易策略 (Execution)</b>');
    expect(html).toContain('<b>2. 整体市场观点 (Market Structure &amp; Breadth)</b>');
    expect(html).toContain('• 标的代码：<code>$NBIS</code>');
    expect(html).toContain(`• 实时动态面板：${LINK}Tenet Research Live Feed</a>`);
    expect(html).not.toMatch(/\n{3,}/);
  });

  it('turns the NVDA reply into nested bullets and a link, leaving $125 alone', () => {
    const html = markdownToTelegramHtml(sample('nvda'));
    expect(html).not.toMatch(/^\s*\* |^---|\]\(http|`/m);
    expect(html).toContain('• 核心标的：<code>$NVDA</code>（英伟达）');
    expect(html).toContain('  • 关键收复/支撑位：$125（已收复并成功企稳）');
    expect(html).toContain(`  • ${LINK}Tenet 市场实时动态追踪看板</a>`);
    expect(html).not.toContain('<i>');
  });
});

describe('markdownToTelegramHtml', () => {
  it('converts headings of every level to bold, without nesting bold in them', () => {
    expect(markdownToTelegramHtml('# A\n###### B **c** ##')).toBe('<b>A</b>\n<b>B c</b>');
  });

  it('converts bold and italic in both spellings', () => {
    expect(markdownToTelegramHtml('**a** __b__ *c* _d_')).toBe('<b>a</b> <b>b</b> <i>c</i> <i>d</i>');
    expect(markdownToTelegramHtml('*斜*体 和 **粗**体')).toBe('<i>斜</i>体 和 <b>粗</b>体');
  });

  it('leaves prices, products, snake_case and stray asterisks as they are', () => {
    const text = 'Paid $125 for 2 * 3 * 4 units of snake_case_name and my_var_ and 5*3*2, __init__ is ok';
    expect(markdownToTelegramHtml(text)).toBe(text.replace('__init__', '<b>init</b>'));
  });

  it('escapes HTML, in text, code and link labels', () => {
    expect(markdownToTelegramHtml('1 < 2 && <b>x</b> `a<b` [<x>](https://e.example/?a=1&b="2")'))
      .toBe('1 &lt; 2 &amp;&amp; &lt;b&gt;x&lt;/b&gt; <code>a&lt;b</code> <a href="https://e.example/?a=1&amp;b=&quot;2&quot;">&lt;x&gt;</a>');
  });

  it('keeps Markdown inside code spans and fences literal', () => {
    expect(markdownToTelegramHtml('`**x**` and `$A`')).toBe('<code>**x**</code> and <code>$A</code>');
    expect(markdownToTelegramHtml('before\n```js\nif (a < b) { *x* }\n\n# not a heading\n```\nafter'))
      .toBe('before\n<pre>if (a &lt; b) { *x* }\n\n# not a heading</pre>\nafter');
    expect(markdownToTelegramHtml('```\nunclosed <b>')).toBe('<pre>unclosed &lt;b&gt;</pre>');
  });

  it('shows a link with a non-web target as text and its target', () => {
    expect(markdownToTelegramHtml('[run](javascript:alert(1)) [m](mailto:a@b.example)'))
      .toBe('run (javascript:alert(1)) <a href="mailto:a@b.example">m</a>');
  });

  it('allows emphasis and code around links, and parentheses in a URL', () => {
    expect(markdownToTelegramHtml('**[`NVDA` page](https://e.example/a_(b))**'))
      .toBe('<b><a href="https://e.example/a_(b)">NVDA page</a></b>');
  });

  it('converts bullets with their indentation, and keeps numbered items', () => {
    expect(markdownToTelegramHtml('- a\n+ b\n  * c\n    - d\n1. e\n2) f')).toBe('• a\n• b\n  • c\n    • d\n1. e\n2) f');
    expect(markdownToTelegramHtml('**bold** first\n*italic* first')).toBe('<b>bold</b> first\n<i>italic</i> first');
  });

  it('drops rules, leaving one blank line', () => {
    expect(markdownToTelegramHtml('a\uE000 `x` \uE0010\uE001')).toBe('a <code>x</code> 0');
  });

  it('never returns badly nested tags: overlapping emphasis stays literal', () => {
    const html = markdownToTelegramHtml('**a *b** c*');
    expect(html).toBe('**a *b** c*');
  });

  it('survives private-use characters and empty input', () => {
    expect(markdownToTelegramHtml('a `x` 0')).toBe('a <code>x</code> 0');
    expect(markdownToTelegramHtml(null)).toBe('');
    expect(markdownToTelegramHtml('')).toBe('');
  });
});

describe('telegramHtmlToPlain', () => {
  it('drops the tags and decodes the escapes', () => {
    expect(telegramHtmlToPlain('<b>A &amp; B</b> <a href="https://e.example/?a=1&amp;b=2">1 &lt; 2</a>')).toBe('A & B 1 < 2');
  });
});
