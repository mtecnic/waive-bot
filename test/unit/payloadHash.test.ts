import { describe, expect, it } from 'vitest';
import { payloadHash } from '../../src/main/approvals/hash';
import { payloadTextOf } from '../../src/main/approvals/inbox';

describe('payloadHash', () => {
  it('is the SHA-256 of the canonical form, as lower-case hex', () => {
    // sha256 of the two bytes "{}"
    expect(payloadHash({})).toBe('44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
    expect(payloadHash({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not depend on key order, and does depend on every byte', () => {
    expect(payloadHash({ path: 'a.txt', content: 'hello' })).toBe(payloadHash({ content: 'hello', path: 'a.txt' }));
    expect(payloadHash({ path: 'a.txt', content: 'hello' })).not.toBe(payloadHash({ path: 'a.txt', content: 'hellp' }));
    expect(payloadHash({ list: [1, 2] })).not.toBe(payloadHash({ list: [2, 1] }));
    expect(payloadHash('1')).not.toBe(payloadHash(1));
  });

  it('refuses a payload with no canonical form', () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(() => payloadHash(loop)).toThrow(TypeError);
  });

  it('shows the whole payload as text, however long, with keys in canonical order', () => {
    const body = 'x'.repeat(100 * 1024);
    const text = payloadTextOf({ path: 'big.txt', content: body });
    expect(text).toContain(body);
    expect(text.indexOf('"content"')).toBeLessThan(text.indexOf('"path"'));
    expect(JSON.parse(text)).toEqual({ content: body, path: 'big.txt' });
  });
});
