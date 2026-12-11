import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { createEventStreamDecoder, encodeEventStreamMessage, EventStreamError } from '../../../src/providers/aws/eventStream';
import type { EventStreamMessage } from '../../../src/providers/aws/eventStream';

const NATIVE = join(__dirname, '..', '..', 'fixtures', 'native', 'bedrock');
const recorded = (name: string): Uint8Array => new Uint8Array(readFileSync(join(NATIVE, `${name}.bin`)));

function decodeIn(data: Uint8Array, size: number): EventStreamMessage[] {
  const decoder = createEventStreamDecoder();
  const out: EventStreamMessage[] = [];
  for (let at = 0; at < data.length; at += size) out.push(...decoder.push(data.subarray(at, at + size)));
  expect(decoder.pending()).toBe(false);
  return out;
}

const json = (message: EventStreamMessage | undefined): Record<string, unknown> => JSON.parse(new TextDecoder().decode(message?.payload)) as Record<string, unknown>;

describe('the AWS event-stream decoder (P-309), on bytes the real service sent', () => {
  it('decodes the frames whatever the chunk boundaries', () => {
    const data = recorded('streams-a-tool-call');
    for (const size of [1, 7, 64, data.length]) {
      const events = decodeIn(data, size);
      expect(events.map((event) => event.headers[':event-type'])).toEqual(['messageStart', 'contentBlockStart', 'contentBlockDelta', 'contentBlockStop', 'messageStop', 'metadata']);
      expect(events.every((event) => event.headers[':message-type'] === 'event' && event.headers[':content-type'] === 'application/json')).toBe(true);
      expect((json(events.at(-1))['usage'] as Record<string, number>)['inputTokens']).toBe(419);
    }
  });

  it('refuses a frame whose message checksum is wrong, and reads nothing after it', () => {
    const data = recorded('streams-text').slice();
    data[40] = (data[40] ?? 0) ^ 0xff; // inside the first payload
    const decoder = createEventStreamDecoder();
    let thrown: unknown;
    try {
      decoder.push(data);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(EventStreamError);
    expect((thrown as EventStreamError).reason).toBe('message-checksum');
    // Where the next frame starts is no longer known.
    expect(() => decoder.push(recorded('streams-text'))).toThrow(EventStreamError);
  });

  it('refuses a frame whose prelude checksum is wrong before believing its length', () => {
    const data = recorded('streams-text').slice();
    data[2] = (data[2] ?? 0) ^ 0x40; // the total length now claims megabytes
    const decoder = createEventStreamDecoder();
    // Twelve bytes are enough to know: the decoder does not wait for the rest.
    expect(() => decoder.push(data.subarray(0, 12))).toThrow(/checksum/);
    const lying = recorded('streams-text').slice();
    lying[9] = (lying[9] ?? 0) ^ 0x01; // the checksum itself
    expect(() => createEventStreamDecoder().push(lying)).toThrow(EventStreamError);
  });

  it('a stream cut inside a frame leaves bytes pending and yields only the whole frames', () => {
    const data = recorded('streams-text');
    const decoder = createEventStreamDecoder();
    const events = decoder.push(data.subarray(0, data.length - 30));
    expect(events.map((event) => event.headers[':event-type'])).toEqual(['messageStart', 'contentBlockDelta', 'contentBlockDelta', 'contentBlockStop', 'messageStop']);
    expect(decoder.pending()).toBe(true);
    expect(decoder.push(data.subarray(data.length - 30)).map((event) => event.headers[':event-type'])).toEqual(['metadata']);
    expect(decoder.pending()).toBe(false);
  });

  it('the encoder used for hand-made frames round-trips, and its checksums are the ones the service computes', () => {
    const frame = encodeEventStreamMessage({ ':event-type': 'messageStop', ':content-type': 'application/json', ':message-type': 'event' }, '{"stopReason":"end_turn"}');
    const [message] = decodeIn(frame, 5);
    expect(message?.headers).toEqual({ ':event-type': 'messageStop', ':content-type': 'application/json', ':message-type': 'event' });
    expect(json(message)).toEqual({ stopReason: 'end_turn' });
    // Re-encoding a recorded frame's headers and payload gives back the recorded bytes, checksums included.
    const real = recorded('streams-text');
    const first = decodeIn(real, real.length)[0];
    if (first === undefined) throw new Error('no frame');
    const again = encodeEventStreamMessage(first.headers, first.payload);
    expect(Buffer.from(again).equals(Buffer.from(real.subarray(0, again.length)))).toBe(true);
  });

  it('steps over header kinds it does not use, and refuses one it does not know or that runs past its frame', () => {
    // A frame with a boolean header (type 0), an int header (type 4) and a text header.
    const build = (headerBytes: Buffer): Uint8Array => {
      const plain = Buffer.from(encodeEventStreamMessage({}, 'x'));
      // Rebuild by hand: prelude, headers, payload, checksum.
      const total = 12 + headerBytes.length + 1 + 4;
      const prelude = Buffer.alloc(12);
      prelude.writeUInt32BE(total, 0);
      prelude.writeUInt32BE(headerBytes.length, 4);
      prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
      const body = Buffer.concat([prelude, headerBytes, Buffer.from('x')]);
      const end = Buffer.alloc(4);
      end.writeUInt32BE(crc32(body), 0);
      expect(plain.length).toBeGreaterThan(0);
      return new Uint8Array(Buffer.concat([body, end]));
    };
    const name = (text: string): Buffer => Buffer.concat([Buffer.from([text.length]), Buffer.from(text)]);
    const mixed = Buffer.concat([name('flag'), Buffer.from([0]), name('count'), Buffer.from([4, 0, 0, 0, 7]), name(':event-type'), Buffer.from([7, 0, 2]), Buffer.from('ok')]);
    expect(decodeIn(build(mixed), 3)[0]?.headers).toEqual({ ':event-type': 'ok' });
    expect(() => createEventStreamDecoder().push(build(Buffer.concat([name('odd'), Buffer.from([42])])))).toThrow(/unknown kind/);
    expect(() => createEventStreamDecoder().push(build(Buffer.concat([name('long'), Buffer.from([7, 0, 200]), Buffer.from('ab')])))).toThrow(EventStreamError);
  });
});
