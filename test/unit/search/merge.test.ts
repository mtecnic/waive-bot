import { describe, expect, it } from 'vitest';
import { dedupeKey, mergeResults } from '../../../src/agent-host/web/search/index';
import { plainLine, toResult } from '../../../src/agent-host/web/search/providers';
import { SNIPPET_MAX_CHARS } from '../../../src/shared/search';

const r = (url: string, snippet = 's', title = url) => ({ title, url, snippet });

describe('the key that makes two results one page (P-358)', () => {
  it('ignores scheme, "www.", a slash at the end and a fragment', () => {
    const key = dedupeKey('https://example.com/a');
    for (const same of ['http://example.com/a', 'https://www.example.com/a', 'https://example.com/a/', 'https://example.com/a#part', 'HTTPS://WWW.Example.com/a/#x']) {
      expect(dedupeKey(same), same).toBe(key);
    }
  });

  it('keeps the query string, because on many sites it is what names the page', () => {
    expect(dedupeKey('https://shop.example/item?id=1')).not.toBe(dedupeKey('https://shop.example/item?id=2'));
    expect(dedupeKey('https://video.example/watch?v=abc')).not.toBe(dedupeKey('https://video.example/watch'));
    expect(dedupeKey('https://shop.example/list?page=2')).toBe(dedupeKey('http://www.shop.example/list/?page=2#top'));
  });

  it('leaves out only the parameters that track where a visitor came from', () => {
    expect(dedupeKey('https://example.com/a?utm_source=x&b=1&fbclid=z')).toBe(dedupeKey('https://example.com/a?b=1'));
  });

  it('tells different pages, hosts and ports apart, and copes with text that is not an address', () => {
    expect(dedupeKey('https://example.com/a')).not.toBe(dedupeKey('https://example.com/b'));
    expect(dedupeKey('https://example.com/a')).not.toBe(dedupeKey('https://example.org/a'));
    expect(dedupeKey('https://example.com:8443/a')).not.toBe(dedupeKey('https://example.com/a'));
    expect(dedupeKey('  WWW.Example.com/a/#x ')).toBe('example.com/a');
  });
});

describe('one list from several services (P-357)', () => {
  it('puts pages more than one service returned first, then takes the rest in turn', () => {
    const first = [r('https://a.example/1'), r('https://a.example/2'), r('https://shared.example/x'), r('https://a.example/3')];
    const second = [r('https://b.example/1'), r('http://www.shared.example/x/'), r('https://b.example/2')];
    const merged = mergeResults([first, second], 10).map((result) => result.url);
    expect(merged).toEqual(['https://shared.example/x', 'https://a.example/1', 'https://b.example/1', 'https://a.example/2', 'https://b.example/2', 'https://a.example/3']);
  });

  it('does not let the service asked first fill every place', () => {
    const first = Array.from({ length: 8 }, (_, i) => r(`https://a.example/${i}`));
    const second = Array.from({ length: 8 }, (_, i) => r(`https://b.example/${i}`));
    const merged = mergeResults([first, second], 4).map((result) => new URL(result.url).hostname);
    expect(merged).toEqual(['a.example', 'b.example', 'a.example', 'b.example']);
  });

  it('keeps the longer description of a page both describe, whichever came first', () => {
    const long = 'A much longer description of the page that says what is on it.';
    expect(mergeResults([[r('https://x.example/p', 'short')], [r('https://x.example/p/', long)]], 5)[0]?.snippet).toBe(long);
    expect(mergeResults([[r('https://x.example/p', long)], [r('https://x.example/p/', 'short')]], 5)[0]?.snippet).toBe(long);
  });

  it('a shared page costs each service a turn, and one service listing a page twice is not agreement', () => {
    // b's first place is the shared page, so its next page comes one round later, not at once.
    const merged = mergeResults([[r('https://s.example/'), r('https://a.example/2')], [r('https://s.example'), r('https://b.example/2')]], 10).map((x) => x.url);
    expect(merged).toEqual(['https://s.example/', 'https://a.example/2', 'https://b.example/2']);
    const twice = mergeResults([[r('https://a.example/1'), r('https://dup.example/'), r('https://dup.example/#again')], [r('https://b.example/1')]], 10).map((x) => x.url);
    expect(twice).toEqual(['https://a.example/1', 'https://b.example/1', 'https://dup.example/']);
  });

  it('cuts every description to size and the list to the limit', () => {
    const merged = mergeResults([[r('https://a.example/1', 'x'.repeat(900)), r('https://a.example/2'), r('https://a.example/3')]], 2);
    expect(merged).toHaveLength(2);
    expect(merged[0]?.snippet).toHaveLength(SNIPPET_MAX_CHARS);
    expect(mergeResults([], 5)).toEqual([]);
    expect(mergeResults([[r('https://a.example/1')]], 0)).toEqual([]);
  });
});

describe('what is taken from a service\'s answer', () => {
  it('turns titles and descriptions into one plain line', () => {
    expect(plainLine('Opening <strong>hours</strong>\n\tand &amp; prices\u0000', 100)).toBe('Opening hours and & prices');
    expect(plainLine('x'.repeat(1000), 300)).toHaveLength(300);
    expect(plainLine(42, 10)).toBe('');
  });

  it('keeps only results with a plain web address', () => {
    expect(toResult('T', 'https://example.com/a', 'S')).toEqual({ title: 'T', url: 'https://example.com/a', snippet: 'S' });
    expect(toResult('', 'https://example.com/a', 'S')?.title).toBe('example.com');
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'not an address', 'https://user:pass@example.com/', `https://example.com/${'a'.repeat(3000)}`, 7, null]) {
      expect(toResult('T', bad, 'S'), String(bad).slice(0, 40)).toBeNull();
    }
  });
});
