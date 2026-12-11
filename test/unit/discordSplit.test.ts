import { describe, expect, it } from 'vitest';
import { DISCORD_MESSAGE_LIMIT, splitMessage } from '../../src/agent-host/gateway/discord/split';

function fenceCount(text: string): number {
  return text.split('\n').filter((l) => l.trimStart().startsWith('```')).length;
}

describe('splitMessage', () => {
  it('leaves a short reply alone', () => {
    expect(splitMessage('Hello there.')).toEqual(['Hello there.']);
    expect(splitMessage('   ')).toEqual([]);
  });

  it('splits on a paragraph boundary when there is one', () => {
    const a = 'First paragraph. '.repeat(70).trim();
    const b = 'Second paragraph. '.repeat(70).trim();
    const chunks = splitMessage(`${a}\n\n${b}`);
    expect(chunks).toEqual([a, b]);
  });

  it('falls back to sentence, then word boundaries', () => {
    const sentences = 'This is one sentence of the reply. '.repeat(100).trim();
    const chunks = splitMessage(sentences);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(DISCORD_MESSAGE_LIMIT);
      expect(c.endsWith('.')).toBe(true);
    }
    const words = 'word '.repeat(900).trim();
    for (const c of splitMessage(words)) {
      expect(c.length).toBeLessThanOrEqual(DISCORD_MESSAGE_LIMIT);
      expect(c.startsWith('word')).toBe(true);
      expect(c.endsWith('word')).toBe(true);
    }
  });

  it('hard-cuts text with no boundary and never splits an emoji', () => {
    const chunks = splitMessage('😀'.repeat(1500));
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe('😀'.repeat(1500));
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(DISCORD_MESSAGE_LIMIT);
      // Throws on half of a surrogate pair.
      expect(() => encodeURIComponent(c)).not.toThrow();
    }
  });

  it('closes and reopens a code block that crosses a boundary, keeping its language', () => {
    const code = Array.from(
      { length: 150 },
      (_, i) => `const value${i} = compute(${i}); // line ${i}`,
    ).join('\n');
    const text = `Here is the code:\n\n\`\`\`ts\n${code}\n\`\`\`\n\nThat is all.`;
    const chunks = splitMessage(text);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(DISCORD_MESSAGE_LIMIT);
      // Every message has balanced fences, so each renders as a complete block.
      expect(fenceCount(c) % 2).toBe(0);
    }
    expect(chunks[1]?.startsWith('```ts\n')).toBe(true);
    expect(chunks[0]?.endsWith('\n```')).toBe(true);
    // No line of code is lost or cut in half.
    const lines = chunks.flatMap((c) => c.split('\n')).filter((l) => l.startsWith('const value'));
    expect(lines).toEqual(code.split('\n'));
    expect(chunks.at(-1)?.endsWith('That is all.')).toBe(true);
  });

  it('keeps earlier messages unchanged as the text grows', () => {
    const full = 'A sentence that keeps going and going. '.repeat(200);
    const early = splitMessage(full.slice(0, 4500));
    const late = splitMessage(full);
    expect(late.slice(0, early.length - 1)).toEqual(early.slice(0, -1));
  });

  it('treats an inline one-line fence as closed', () => {
    const text = `\`\`\`inline\`\`\`\n${'plain words '.repeat(300)}`;
    const chunks = splitMessage(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[1]?.startsWith('```')).toBe(false);
  });
});
