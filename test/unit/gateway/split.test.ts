import { describe, expect, it } from 'vitest';
import { splitMessage } from '../../../src/agent-host/gateway/core/split';

describe('splitting a reply at a platform limit', () => {
  it.each([120, 2000, 3500, 4096])('keeps every part within %i characters and no code block open', (limit) => {
    const code = Array.from({ length: 400 }, (_, i) => `const value${i} = compute(${i});`).join('\n');
    const text = `Intro paragraph.\n\n\`\`\`ts\n${code}\n\`\`\`\n\nClosing words. ${'More. '.repeat(300)}`;
    const parts = splitMessage(text, limit);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(limit);
      expect((part.match(/```/g) ?? []).length % 2).toBe(0);
    }
    // A block that continues in the next part is reopened with its language.
    expect(parts.filter((p) => p.startsWith('```ts\n')).length).toBeGreaterThan(0);
  });

  it('never changes earlier parts when more text arrives, so a streamed reply can be edited in place', () => {
    const text = 'word '.repeat(2000);
    const short = splitMessage(text.slice(0, 5000), 4096);
    const long = splitMessage(text, 4096);
    expect(long[0]).toBe(short[0]);
  });

  it('returns nothing for blank text and one part for short text', () => {
    expect(splitMessage('   ', 4096)).toEqual([]);
    expect(splitMessage(' hi ', 4096)).toEqual(['hi']);
  });
});
