import { describe, expect, it, vi } from 'vitest';
import { parseSse } from '../../src/providers/sse';
import type { SseMessage } from '../../src/providers/sse';
import { WAIT } from '../fixtures/waits';

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

const utf8 = new TextEncoder();

async function collect(chunks: (string | Uint8Array)[], signal?: AbortSignal): Promise<SseMessage[]> {
  const out: SseMessage[] = [];
  const bytes = chunks.map((chunk) => (typeof chunk === 'string' ? utf8.encode(chunk) : chunk));
  for await (const message of parseSse(streamOf(bytes), signal)) out.push(message);
  return out;
}

describe('parseSse', () => {
  it('parses events separated by blank lines', async () => {
    expect(await collect(['data: one\n\ndata: two\n\n'])).toEqual([{ data: 'one' }, { data: 'two' }]);
  });

  it('carries the event name and resets it after dispatch', async () => {
    expect(await collect(['event: ping\ndata: {}\n\ndata: plain\n\n'])).toEqual([
      { event: 'ping', data: '{}' },
      { data: 'plain' },
    ]);
  });

  it('reassembles lines split across chunks at every byte boundary', async () => {
    const text = 'event: a\r\ndata: {"x":"héllo ✓ 😀"}\r\n\r\n: comment\ndata: l1\ndata: l2\n\ndata: tail';
    const bytes = utf8.encode(text);
    const expected = [{ event: 'a', data: '{"x":"héllo ✓ 😀"}' }, { data: 'l1\nl2' }, { data: 'tail' }];
    for (let cut = 1; cut < bytes.length; cut++) {
      expect(await collect([bytes.slice(0, cut), bytes.slice(cut)]), `cut at ${cut}`).toEqual(expected);
    }
    expect(await collect([...bytes].map((byte) => Uint8Array.of(byte)))).toEqual(expected);
  });

  it('handles CRLF, LF and bare CR line endings', async () => {
    expect(await collect(['data: a\r\n\r\ndata: b\n\ndata: c\r\rdata: d\r', '\n\r', '\n'])).toEqual([
      { data: 'a' },
      { data: 'b' },
      { data: 'c' },
      { data: 'd' },
    ]);
  });

  it('ignores comment lines and unknown fields', async () => {
    expect(await collect([': keep-alive\n\n:another\nid: 7\nretry: 100\ndata: x\n\n'])).toEqual([{ data: 'x' }]);
  });

  it('joins multi-line data with newlines and strips only one leading space', async () => {
    expect(await collect(['data:  two spaces\ndata:none\ndata\n\n'])).toEqual([{ data: ' two spaces\nnone\n' }]);
  });

  it('does not dispatch an event without data', async () => {
    expect(await collect(['event: lonely\n\ndata: x\n\n'])).toEqual([{ data: 'x' }]);
  });

  it('delivers a trailing event that has no terminating blank line', async () => {
    expect(await collect(['data: a\n\nevent: last\ndata: b\n'])).toEqual([{ data: 'a' }, { event: 'last', data: 'b' }]);
    expect(await collect(['data: no newline at all'])).toEqual([{ data: 'no newline at all' }]);
  });

  it('strips a leading byte order mark', async () => {
    expect(await collect([Uint8Array.of(0xef, 0xbb, 0xbf), 'data: x\n\n'])).toEqual([{ data: 'x' }]);
  });

  it('ends quietly when the signal aborts and cancels the source', async () => {
    const controller = new AbortController();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(utf8.encode('data: first\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const seen: string[] = [];
    for await (const message of parseSse(body, controller.signal)) {
      seen.push(message.data);
      controller.abort();
    }
    expect(seen).toEqual(['first']);
    expect(cancelled).toBe(true);
  });

  it('cancels the source when the consumer stops early', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(utf8.encode('data: 1\n\ndata: 2\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    for await (const message of parseSse(body)) {
      expect(message.data).toBe('1');
      break;
    }
    expect(cancelled).toBe(true);
  });

  it('propagates a read failure', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(utf8.encode('data: 1\n\n'));
      },
      pull(c) {
        c.error(new TypeError('terminated'));
      },
    });
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const message of parseSse(body)) seen.push(message.data);
      })(),
    ).rejects.toThrow('terminated');
    expect(seen).toEqual(['1']);
  });
});

describe('Stop reaches a read that would never return (P-004)', () => {
  /** A body whose reads never settle and whose cancel never settles either: a server that went silent with the socket open. */
  function deadBody(): { body: ReadableStream<Uint8Array>; cancelled: () => number; reads: () => number } {
    let cancelled = 0;
    let reads = 0;
    const reader = {
      read: () => {
        reads += 1;
        return new Promise<never>(() => undefined);
      },
      cancel: () => {
        cancelled += 1;
        return new Promise<void>(() => undefined);
      },
    };
    return { body: { getReader: () => reader } as unknown as ReadableStream<Uint8Array>, cancelled: () => cancelled, reads: () => reads };
  }

  it('ends the iteration as soon as the signal fires, and cancels the reader', async () => {
    const { body, cancelled, reads } = deadBody();
    const abort = new AbortController();
    const seen: unknown[] = [];
    const done = (async () => {
      for await (const message of parseSse(body, abort.signal)) seen.push(message);
    })();
    // Stopped once it is inside the read that never returns, not after a length of time.
    await vi.waitFor(() => expect(reads()).toBeGreaterThanOrEqual(1), WAIT);
    const stopped = Date.now();
    abort.abort();
    // Without the race this would wait for a read that never comes.
    await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error('still waiting on the dead read')), 500))]);
    expect(Date.now() - stopped).toBeLessThan(200);
    expect(seen).toEqual([]);
    expect(cancelled()).toBeGreaterThanOrEqual(1);
  });

  it('does not read at all when the signal is already aborted', async () => {
    const { body, cancelled } = deadBody();
    const abort = new AbortController();
    abort.abort();
    const seen: unknown[] = [];
    for await (const message of parseSse(body, abort.signal)) seen.push(message);
    expect(seen).toEqual([]);
    expect(cancelled()).toBeGreaterThanOrEqual(1);
  });
});
