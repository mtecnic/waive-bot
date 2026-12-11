import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Markdown } from '../../src/renderer/src/features/chat/MarkdownView';
import { parseInline, parseMarkdown } from '../../src/renderer/src/features/chat/markdownParser';

/** What the renderer draws, without the wrapper element it sits in. */
const html = (text: string, openLink?: (url: string) => void): string =>
  renderToStaticMarkup(createElement(Markdown, openLink === undefined ? { text } : { text, openLink })).replace(/^<div class="md-root">|<\/div>$/g, '');

describe('a model reply is drawn with its formatting (P-051)', () => {
  it('reads the reply a reviewer saw as raw asterisks and backticks', () => {
    const reply = 'The notes say hello. **Bold** and a list:\n\n- one\n- two\n\n```js\nconsole.log(1)\n```';
    expect(parseMarkdown(reply)).toEqual([
      { kind: 'paragraph', children: [{ kind: 'text', text: 'The notes say hello. ' }, { kind: 'strong', children: [{ kind: 'text', text: 'Bold' }] }, { kind: 'text', text: ' and a list:' }] },
      { kind: 'list', ordered: false, start: 1, items: [{ children: [{ kind: 'paragraph', children: [{ kind: 'text', text: 'one' }] }] }, { children: [{ kind: 'paragraph', children: [{ kind: 'text', text: 'two' }] }] }] },
      { kind: 'code', language: 'js', text: 'console.log(1)' },
    ]);
    const out = html(reply);
    expect(out).toBe('<p>The notes say hello. <strong>Bold</strong> and a list:</p><ul><li><span>one</span></li><li><span>two</span></li></ul><pre class="md-pre" data-language="js"><code>console.log(1)</code></pre>');
    expect(out).not.toContain('**');
    expect(out).not.toContain('```');
  });

  it('reads headings, numbered and nested lists, quotes, rules, tables and the marks inside a line', () => {
    expect(parseMarkdown('# Title\n## Sub ##\nText')[0]).toMatchObject({ kind: 'heading', level: 1 });
    expect(parseMarkdown('## Sub ##')[0]).toEqual({ kind: 'heading', level: 2, children: [{ kind: 'text', text: 'Sub' }] });
    expect(parseMarkdown('3. three\n4. four')[0]).toMatchObject({ kind: 'list', ordered: true, start: 3, items: [{}, {}] });
    const nested = parseMarkdown('- a\n  - a1\n  - a2\n- b');
    expect(nested).toHaveLength(1);
    expect(nested[0]).toMatchObject({ kind: 'list', items: [{ children: [{ kind: 'paragraph' }, { kind: 'list', items: [{}, {}] }] }, { children: [{ kind: 'paragraph' }] }] });
    expect(parseMarkdown('> quoted\n> more')[0]).toMatchObject({ kind: 'quote', children: [{ kind: 'paragraph' }] });
    expect(parseMarkdown('a\n\n---\n\nb').map((b) => b.kind)).toEqual(['paragraph', 'rule', 'paragraph']);
    expect(parseMarkdown('| Item | Price |\n|---|---:|\n| Paper | 84.00 |\n| Rolls | 37.50 |')[0]).toMatchObject({ kind: 'table', header: [[{ text: 'Item' }], [{ text: 'Price' }]], rows: [[[{ text: 'Paper' }], [{ text: '84.00' }]], [[{ text: 'Rolls' }], [{ text: '37.50' }]]] });
    expect(parseInline('*it* _too_ ~~gone~~ `x*y` \\*not\\*')).toEqual([
      { kind: 'em', children: [{ kind: 'text', text: 'it' }] },
      { kind: 'text', text: ' ' },
      { kind: 'em', children: [{ kind: 'text', text: 'too' }] },
      { kind: 'text', text: ' ' },
      { kind: 'del', children: [{ kind: 'text', text: 'gone' }] },
      { kind: 'text', text: ' ' },
      { kind: 'code', text: 'x*y' },
      { kind: 'text', text: ' *not*' },
    ]);
  });

  it('leaves ordinary text alone: file names, sums, a lone asterisk, a line break', () => {
    for (const plain of ['Saved to order_notes_final.txt today.', '2 * 3 = 6 and 4 * 5 = 20', 'a_b_c and snake_case_name', 'Use the * key.', 'Price: 5 ~ 6 EUR']) {
      expect(parseInline(plain), plain).toEqual([{ kind: 'text', text: plain }]);
    }
    expect(parseInline('one\ntwo')).toEqual([{ kind: 'text', text: 'one' }, { kind: 'break' }, { kind: 'text', text: 'two' }]);
    expect(html('You said: hello')).toBe('<p>You said: hello</p>');
  });

  it('reads sensibly while the reply is still arriving', () => {
    // An unclosed fence is code to the end of what there is; an unclosed mark is just its characters.
    expect(parseMarkdown('```js\nconsole.log(1)')).toEqual([{ kind: 'code', language: 'js', text: 'console.log(1)' }]);
    expect(parseInline('**bol')).toEqual([{ kind: 'text', text: '**bol' }]);
    expect(parseInline('see `cod')).toEqual([{ kind: 'text', text: 'see `cod' }]);
    // A link whose end has not arrived is not yet a labelled link.
    expect(parseInline('[label](https://exam')[0]).toEqual({ kind: 'text', text: '[label](' });
  });

  it('never turns anything a model wrote into markup', () => {
    const hostile = '<script>alert(1)</script> <img src=x onerror=alert(2)> **<b onclick="x()">bold</b>**\n\n```\n</code></pre><script>3</script>\n```';
    const out = html(hostile);
    expect(out).not.toMatch(/<script|<img|<b[ >]/);
    expect(out).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(out).toContain('&lt;/code&gt;&lt;/pre&gt;&lt;script&gt;3&lt;/script&gt;');
    // Only elements this renderer chose.
    expect([...out.matchAll(/<([a-z0-9]+)/g)].map((m) => m[1]).every((tag) => ['p', 'strong', 'pre', 'code'].includes(tag ?? ''))).toBe(true);
  });

  it('a link opens only through the app’s own allowlist; any other address is shown as text, and unsafe schemes are not links at all', () => {
    expect(parseInline('[x](javascript:alert(1))')).toEqual([{ kind: 'text', text: '[x](javascript:alert(1))' }]);
    expect(parseInline('[x](data:text/html,hi)')[0]).toMatchObject({ kind: 'text' });
    expect(parseInline('[x](file:///etc/passwd)')[0]).toMatchObject({ kind: 'text' });
    expect(parseInline('See https://shop.example/orders?id=1.')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'link', href: 'https://shop.example/orders?id=1', children: [{ kind: 'text', text: 'https://shop.example/orders?id=1' }] },
      { kind: 'text', text: '.' },
    ]);
    // Not a site the app links to: no button, no anchor, the address in full beside the label.
    const other = html('Open [the shop](https://shop.example/orders) now');
    expect(other).toBe('<p>Open <span class="md-address">the shop (https://shop.example/orders)</span> now</p>');
    expect(other).not.toMatch(/<a |href=|<button/);
    // A site on the app's own list becomes a button that asks the main process to open it.
    const allowed = html('[Get Ollama](https://ollama.com/download)', () => undefined);
    // With no way to open anything (nothing was handed in), even that address is only text.
    expect(html('[Get Ollama](https://ollama.com/download)')).not.toContain('<button');
    expect(allowed).toContain('<button type="button" class="ob-link md-link" title="https://ollama.com/download">Get Ollama</button>');
    expect(allowed).not.toContain('href=');
  });

  it('does not choke on a reply that is huge or deeply nested', () => {
    const deep = `${'> '.repeat(40)}deep`;
    expect(() => parseMarkdown(deep)).not.toThrow();
    const many = `${'*'.repeat(20_000)}x`;
    const started = Date.now();
    parseMarkdown(many);
    parseMarkdown(`${'- a\n'.repeat(20_000)}`);
    parseMarkdown('['.repeat(20_000));
    expect(Date.now() - started).toBeLessThan(3000);
    expect(parseMarkdown('x'.repeat(400_001))).toEqual([{ kind: 'paragraph', children: [{ kind: 'text', text: 'x'.repeat(400_001) }] }]);
  });
});
