/**
 * Multimodal message shapes, end to end through the parts this phase owns.
 * The earlier project needed three fixes for pictures because each
 * consumer of `content` was found one at a time; these cases walk one parts
 * message through every consumer: store, reload, title, list, page view,
 * token count, summary transcript, history join and request build.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createContextBudget } from '../../src/agent-host/context/budget';
import { renderTranscript } from '../../src/agent-host/context/compaction';
import { renderRequest, toStoredMessages } from '../../src/agent-host/context/requestRenderer';
import { createRetention, emptyMarks } from '../../src/agent-host/context/retention';
import type { TranscriptRecord } from '../../src/agent-host/contracts';
import { STANDARD_PROFILE } from '../../src/agent-host/profile';
import { TranscriptStore } from '../../src/agent-host/transcriptStore';
import { IMAGE_TOKENS, estimateMessageTokens } from '../../src/providers/tokens';
import type { ChatMessage, ContentPart } from '../../src/shared/events';
import { hasImages, textOf } from '../../src/shared/events';

const at = '2026-01-01T00:00:00.000Z';
// A megabyte of base64: anything that treats it as text shows up as a huge number.
const PICTURE = 'QUJD'.repeat(250_000);
const parts: ContentPart[] = [
  { type: 'text', text: 'What is the total on this receipt?' },
  { type: 'image', mediaType: 'image/jpeg', data: PICTURE },
];
const records: TranscriptRecord[] = [
  { kind: 'user', id: 'u1', turnId: 't1', at, content: parts },
  { kind: 'assistant', id: 'a1', turnId: 't1', at, model: 'p/m', content: 'The total is 12.50.', finish: 'stop' },
  { kind: 'turn-end', id: 'e1', turnId: 't1', at, exit: 'completed', outcome: 'done' },
  { kind: 'user', id: 'u2', turnId: 't2', at, content: 'And the date?' },
];

let dir: string;
let store: TranscriptStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-content-'));
  store = new TranscriptStore(dir);
  for (const record of records) await store.append('s1', record);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const request = (list: TranscriptRecord[], extra: Partial<Parameters<typeof renderRequest>[0]> = {}): ChatMessage[] =>
  renderRequest({ system: 'S', history: toStoredMessages(list), marks: emptyMarks(), strictAlternation: true, ...extra });

describe('content as parts, through every consumer', () => {
  it('store and reload: the parts come back as parts, equal to what was stored', async () => {
    const reloaded = await new TranscriptStore(dir).read('s1');
    expect(reloaded).toEqual(records);
    expect(Array.isArray(reloaded[0]?.kind === 'user' ? reloaded[0].content : null)).toBe(true);
  });

  it('title and list: taken from the text parts, never from picture data', async () => {
    const [summary] = await store.list();
    expect(summary?.title).toBe('What is the total on this receipt?');
    expect(summary?.messageCount).toBe(3);
    const pictureOnly = new TranscriptStore(dir);
    await pictureOnly.append('s2', { kind: 'user', id: 'u1', turnId: 't1', at, content: [{ type: 'image', mediaType: 'image/png', data: PICTURE }] });
    expect((await pictureOnly.list()).find((s) => s.id === 's2')?.title).toBe('New chat');
  });

  it('page view: text and a picture count, no picture data', async () => {
    const view = store.toSessionView('s1', await store.read('s1'));
    expect(view.items[0]).toEqual({ type: 'user', id: 'u1', text: 'What is the total on this receipt?', images: 1 });
    expect(JSON.stringify(view).length).toBeLessThan(2000);
  });

  it('token count: a picture costs a fixed figure, not the length of its base64', () => {
    const wire = request(records);
    const tokens = estimateMessageTokens(wire);
    expect(tokens).toBeGreaterThan(IMAGE_TOKENS);
    expect(tokens).toBeLessThan(IMAGE_TOKENS + 200);
    const budget = createContextBudget({ window: 32_768, thinking: false, windowSource: 'measured' });
    const measure = budget.measure(wire, []);
    expect(measure.messages).toBeLessThan(IMAGE_TOKENS + 200);
    expect(budget.wouldOverflow(measure)).toBe(false);
  });

  it('summary transcript: the text of a parts message, without its picture', () => {
    const text = renderTranscript(toStoredMessages(records), 1000);
    expect(text).toContain('user: What is the total on this receipt?');
    expect(text).not.toContain('QUJD');
    expect(text.length).toBeLessThan(500);
  });

  it('retention: a picture is never mistaken for a long text to evict', () => {
    const view = toStoredMessages(records);
    const applied = createRetention(STANDARD_PROFILE.retention).apply(view, () => 5, 1);
    expect(applied.marks).toEqual(emptyMarks());
  });

  it('textOf and hasImages agree on both shapes', () => {
    expect(textOf(parts)).toBe('What is the total on this receipt?');
    expect(hasImages(parts)).toBe(true);
    expect(textOf('plain')).toBe('plain');
    expect(hasImages('plain')).toBe(false);
    expect(textOf([{ type: 'image', mediaType: 'image/png', data: 'AAAA' }])).toBe('');
  });
});

describe('a message already in parts form, rebuilt from history (P-031)', () => {
  it('is not wrapped a second time: the request carries the same parts, byte for byte, however often it is rebuilt', async () => {
    const live = request(records);
    const reloaded = request(await new TranscriptStore(dir).read('s1'));
    expect(JSON.stringify(reloaded)).toBe(JSON.stringify(live));
    const sent = reloaded[1]?.content as ContentPart[];
    expect(sent).toEqual(parts);
    // Not a list inside a text part, not a JSON string of the list.
    for (const part of sent) {
      expect(['text', 'image']).toContain(part.type);
      if (part.type === 'text') expect(part.text).not.toContain('"type"');
    }
    // Building a request does not change what the next build starts from.
    expect(JSON.stringify(request(records))).toBe(JSON.stringify(live));
  });

  it('keeps a string message a string', () => {
    expect(request(records)[3]).toEqual({ role: 'user', content: 'And the date?' });
  });
});

describe('history join and role alternation after injected messages', () => {
  it('joins a parts message and a text message into one user message of parts', () => {
    // A failed turn left the picture unanswered and the user wrote again.
    const out = request([records[0]!, records[3]!]);
    expect(out.map((m) => m.role)).toEqual(['system', 'user']);
    expect(out[1]?.content).toEqual([...parts, { type: 'text', text: 'And the date?' }]);
  });

  it('joins a text message and a parts message in that order', () => {
    const out = request([
      { kind: 'user', id: 'u0', turnId: 't0', at, content: 'First this.' },
      records[0]!,
    ]);
    expect(out[1]?.content).toEqual([{ type: 'text', text: 'First this.' }, ...parts]);
  });

  it('keeps roles alternating after a summary, a steering message, a trim notice and a note are injected', () => {
    const injected: TranscriptRecord[] = [
      ...records,
      // The turn in progress was steered and nothing was answered yet; then history was summarised and trimmed.
      { kind: 'user', id: 'u3', turnId: 't2', at, content: 'Use the delivery date.', steered: true },
      { kind: 'compaction', id: 'k1', turnId: 't2', at, summary: 'SUMMARY', hidesThroughId: 'a1', replacedCount: 2 },
      { kind: 'trim', id: 'x1', turnId: 't2', at, droppedThroughId: 'k1', notice: '1 earlier message was left out.' },
    ];
    const out = request(injected, { note: '[app] note' });
    const roles = out.map((m) => m.role);
    expect(roles).toEqual(['system', 'user']);
    expect(out[1]?.content).toBe('[waivebot, not the user] 1 earlier message was left out.\n\nAnd the date?\n\nUse the delivery date.\n\n[app] note');
    for (let i = 1; i < roles.length; i += 1) expect(roles[i]).not.toBe(roles[i - 1]);
  });

  it('adds a note to a parts message as a text part, leaving the picture where it was', () => {
    const out = request([records[0]!], { note: '[app] note' });
    expect(out[1]?.content).toEqual([...parts, { type: 'text', text: '[app] note' }]);
  });
});
