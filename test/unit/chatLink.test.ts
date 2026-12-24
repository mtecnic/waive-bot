import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatLink, HOST_LOST_MESSAGE, HOST_UNAVAILABLE_MESSAGE } from '../../src/shared/chatLink';
import type { ChatPort } from '../../src/shared/chatLink';
import { ChatClientMessage } from '../../src/shared/ipc';
import type { ChatHostMessage } from '../../src/shared/ipc';

class FakePort implements ChatPort {
  sent: unknown[] = [];
  closed = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  postMessage(message: unknown): void {
    this.sent.push(message);
  }
  close(): void {
    this.closed = true;
  }
  deliver(data: unknown): void {
    this.onmessage?.({ data });
  }
}

const start = (turnId: string): ChatClientMessage => ({
  type: 'chat.start',
  turnId,
  sessionId: 's1',
  model: 'mock/mock-model',
  text: 'hi',
});
const abort = (turnId: string): ChatClientMessage => ({ type: 'chat.abort', turnId });

function lost(turnId: string, message: string): ChatHostMessage[] {
  return [
    { turnId, event: { type: 'error', error: { kind: 'unknown', message } } },
    { turnId, event: { type: 'finish', reason: 'error' } },
  ];
}

function setup(options?: Parameters<typeof createChatLink>[0]) {
  const link = createChatLink(options);
  const events: ChatHostMessage[] = [];
  link.onEvent((msg) => events.push(msg));
  return { link, events };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createChatLink', () => {
  it('queues messages until the first port arrives, then flushes them in order', () => {
    const { link, events } = setup();
    link.post(start('t1'));
    const port = new FakePort();
    link.attach(port);
    expect(port.sent).toEqual([start('t1')]);
    link.post(abort('t1'));
    expect(port.sent).toEqual([start('t1'), abort('t1')]);
    expect(events).toEqual([]);
  });

  it('says that somebody is typing only while the host is there: it is true now or not at all', () => {
    const { link } = setup();
    const typing: ChatClientMessage = { type: 'chat.typing', sessionId: 's1' };
    link.post(typing);
    const port = new FakePort();
    link.attach(port);
    expect(port.sent).toEqual([]);
    link.post(typing);
    expect(port.sent).toEqual([typing]);
    // What is typed is not in it, and could not be put in.
    expect(ChatClientMessage.parse({ ...typing, text: 'secret' })).toEqual(typing);
  });

  it('forwards well-formed host messages and ignores anything else', () => {
    const { link, events } = setup();
    const port = new FakePort();
    link.attach(port);
    port.deliver({ turnId: 't1', event: { type: 'text-delta', text: 'a' } });
    port.deliver('junk');
    port.deliver({ turnId: 5, event: {} });
    port.deliver({ turnId: 't1', event: null });
    expect(events).toEqual([{ turnId: 't1', event: { type: 'text-delta', text: 'a' } }]);
  });

  it('ends a streaming turn with an error when the host goes down', () => {
    const { link, events } = setup();
    const port = new FakePort();
    link.attach(port);
    link.post(start('t1'));
    port.deliver({ turnId: 't1', event: { type: 'text-delta', text: 'partial' } });
    link.hostDown();
    expect(port.closed).toBe(true);
    expect(events.slice(1)).toEqual(lost('t1', HOST_LOST_MESSAGE));
    // Late traffic on the dead port is ignored, and the signal is not repeated.
    port.deliver({ turnId: 't1', event: { type: 'text-delta', text: 'ghost' } });
    link.hostDown();
    link.attach(new FakePort());
    expect(events).toHaveLength(3);
  });

  it('does the same when the port closes or is replaced without a host-down notice', () => {
    const closing = setup();
    const first = new FakePort();
    closing.link.attach(first);
    closing.link.post(start('t1'));
    first.onclose?.();
    expect(closing.events).toEqual(lost('t1', HOST_LOST_MESSAGE));

    const replaced = setup();
    replaced.link.attach(new FakePort());
    replaced.link.post(start('t2'));
    replaced.link.attach(new FakePort());
    expect(replaced.events).toEqual(lost('t2', HOST_LOST_MESSAGE));
  });

  it('leaves finished turns alone when the host goes down', () => {
    const { link, events } = setup();
    const port = new FakePort();
    link.attach(port);
    link.post(start('t1'));
    port.deliver({ turnId: 't1', event: { type: 'finish', reason: 'stop' } });
    link.hostDown();
    expect(events).toEqual([{ turnId: 't1', event: { type: 'finish', reason: 'stop' } }]);
  });

  it('queues a message sent while the host is down and delivers it to the restarted host', () => {
    const { link, events } = setup();
    const dead = new FakePort();
    link.attach(dead);
    link.hostDown();
    link.post(start('t1'));
    expect(dead.sent).toEqual([]);
    const fresh = new FakePort();
    link.attach(fresh);
    expect(fresh.sent).toEqual([start('t1')]);
    expect(events).toEqual([]);
    // That turn now belongs to the new host and is failed if it dies too.
    link.hostDown();
    expect(events).toEqual(lost('t1', HOST_LOST_MESSAGE));
  });

  it('withdraws a queued turn when it is stopped before any port arrives', () => {
    const { link, events } = setup();
    link.post(start('t1'));
    link.post(start('t2'));
    link.post(abort('t1'));
    const port = new FakePort();
    link.attach(port);
    expect(port.sent).toEqual([start('t2')]);
    expect(events).toEqual([]);
  });

  it('fails queued turns when no port arrives in time', () => {
    vi.useFakeTimers();
    const { link, events } = setup({ queueTimeoutMs: 1000 });
    link.post(start('t1'));
    vi.advanceTimersByTime(999);
    expect(events).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(events).toEqual(lost('t1', HOST_UNAVAILABLE_MESSAGE));
    const port = new FakePort();
    link.attach(port);
    expect(port.sent).toEqual([]);
  });

  it('does not expire the queue once a port has arrived', () => {
    vi.useFakeTimers();
    const { link, events } = setup({ queueTimeoutMs: 1000 });
    link.post(start('t1'));
    link.attach(new FakePort());
    vi.advanceTimersByTime(5000);
    expect(events).toEqual([]);
  });

  it('bounds the queue and fails the turn it drops', () => {
    const { link, events } = setup({ maxQueued: 2 });
    link.post(start('t1'));
    link.post(start('t2'));
    link.post(start('t3'));
    expect(events).toEqual(lost('t1', HOST_UNAVAILABLE_MESSAGE));
    const port = new FakePort();
    link.attach(port);
    expect(port.sent).toEqual([start('t2'), start('t3')]);
  });

  it('keeps delivering when one listener throws', () => {
    const { link, events } = setup();
    link.onEvent(() => {
      throw new Error('boom');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const port = new FakePort();
    link.attach(port);
    port.deliver({ turnId: 't1', event: { type: 'text-delta', text: 'a' } });
    error.mockRestore();
    expect(events).toHaveLength(1);
  });
});
