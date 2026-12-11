import { crc32 } from 'node:zlib';

/**
 * Decoder for the AWS event-stream framing
 * (`application/vnd.amazon.eventstream`), which Bedrock answers in (ledger
 * row P-309; ported from an earlier project).
 *
 * Each message is a prelude (total length, headers length, and a CRC-32 over
 * those eight bytes), then headers, the payload, and a CRC-32 over
 * everything before it. A header is a length-prefixed name, a type byte and
 * a typed value; Bedrock only sends type 7 (a length-prefixed string) for
 * `:event-type`, `:content-type`, `:message-type` and `:exception-type`, and
 * the other types are decoded only far enough to step over them.
 *
 * Both checksums are verified. The lesson from the source: a frame that does
 * not verify is a corrupt stream, not a message to guess at, so the decoder
 * throws and the caller ends the answer with an error rather than hand half
 * a tool call to the loop.
 *
 * Knows nothing about the network: bytes in, messages out, whatever the
 * chunk boundaries, so recorded bodies prove it.
 */
export interface EventStreamMessage {
  /** Header values as text: `:event-type`, `:message-type`, `:content-type`, `:exception-type`. */
  headers: Record<string, string>;
  payload: Uint8Array;
}

export interface EventStreamDecoder {
  /** Feeds bytes as they arrive; returns every message completed by them. Throws an EventStreamError on a frame whose checksum is wrong. */
  push(chunk: Uint8Array): EventStreamMessage[];
  /** True when bytes of an unfinished frame are still held. */
  pending(): boolean;
}

/** A frame that cannot be trusted. After it the decoder accepts nothing more. */
export class EventStreamError extends Error {
  constructor(
    readonly reason: 'prelude-checksum' | 'message-checksum' | 'length' | 'header',
    message: string,
  ) {
    super(message);
    this.name = 'EventStreamError';
  }
}

const PRELUDE_BYTES = 12;
const CRC_BYTES = 4;
/** No frame of this protocol is anywhere near this size; a larger length is damage, not a message to wait for. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** Header value type -> its fixed width in bytes, for the types that have one. */
const FIXED_WIDTH: Readonly<Record<number, number>> = { 0: 0, 1: 0, 2: 1, 3: 2, 4: 4, 5: 8, 8: 8, 9: 16 };

function readHeaders(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let pos = 0;
  const need = (bytes: number): void => {
    if (pos + bytes > data.length) throw new EventStreamError('header', 'The answer held a header that runs past its frame.');
  };
  while (pos < data.length) {
    need(1);
    const nameLength = data.readUInt8(pos);
    pos += 1;
    need(nameLength + 1);
    const name = data.toString('utf8', pos, pos + nameLength);
    pos += nameLength;
    const kind = data.readUInt8(pos);
    pos += 1;
    if (kind === 6 || kind === 7) {
      need(2);
      const length = data.readUInt16BE(pos);
      pos += 2;
      need(length);
      // Type 6 is raw bytes: stepped over. Type 7 is the text every header of this protocol uses.
      if (kind === 7) out[name] = data.toString('utf8', pos, pos + length);
      pos += length;
    } else {
      const width = FIXED_WIDTH[kind];
      if (width === undefined) throw new EventStreamError('header', 'The answer held a header of an unknown kind.');
      need(width);
      pos += width;
    }
  }
  return out;
}

export function createEventStreamDecoder(): EventStreamDecoder {
  let buffer: Buffer = Buffer.alloc(0);
  let broken: EventStreamError | null = null;

  const fail = (reason: EventStreamError['reason'], message: string): never => {
    broken = new EventStreamError(reason, message);
    buffer = Buffer.alloc(0);
    throw broken;
  };

  return {
    push(chunk) {
      // Once a frame failed its check, where the next one starts is unknown: nothing after it is read.
      if (broken !== null) throw broken;
      buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
      const messages: EventStreamMessage[] = [];
      for (;;) {
        if (buffer.length < PRELUDE_BYTES) return messages;
        const total = buffer.readUInt32BE(0);
        const headersLength = buffer.readUInt32BE(4);
        // The prelude is checked before its lengths are believed: a damaged length would otherwise make the decoder wait for bytes that never come.
        if (crc32(buffer.subarray(0, 8)) !== buffer.readUInt32BE(8)) return fail('prelude-checksum', 'The answer was damaged on the way (a frame header failed its checksum).');
        if (total < PRELUDE_BYTES + headersLength + CRC_BYTES || total > MAX_FRAME_BYTES) return fail('length', 'The answer was damaged on the way (a frame has an impossible length).');
        if (buffer.length < total) return messages;
        if (crc32(buffer.subarray(0, total - CRC_BYTES)) !== buffer.readUInt32BE(total - CRC_BYTES)) return fail('message-checksum', 'The answer was damaged on the way (a frame failed its checksum).');
        let headers: Record<string, string>;
        try {
          headers = readHeaders(buffer.subarray(PRELUDE_BYTES, PRELUDE_BYTES + headersLength));
        } catch (err) {
          return fail('header', err instanceof Error ? err.message : 'The answer held a header that could not be read.');
        }
        messages.push({ headers, payload: new Uint8Array(buffer.subarray(PRELUDE_BYTES + headersLength, total - CRC_BYTES)) });
        buffer = buffer.subarray(total);
      }
    },
    pending: () => buffer.length > 0,
  };
}

/** One frame, checksums computed. The encoder the decoder is tested against, and what a mock server answers with. */
export function encodeEventStreamMessage(headers: Record<string, string>, payload: Uint8Array | string): Uint8Array {
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const valueBytes = Buffer.from(value, 'utf8');
    const lengths = Buffer.alloc(3);
    lengths.writeUInt8(7, 0);
    lengths.writeUInt16BE(valueBytes.length, 1);
    parts.push(Buffer.from([nameBytes.length]), nameBytes, lengths, valueBytes);
  }
  const headerBytes = Buffer.concat(parts);
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
  const total = PRELUDE_BYTES + headerBytes.length + body.length + CRC_BYTES;
  const prelude = Buffer.alloc(PRELUDE_BYTES);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(headerBytes.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const withoutCrc = Buffer.concat([prelude, headerBytes, body]);
  const end = Buffer.alloc(CRC_BYTES);
  end.writeUInt32BE(crc32(withoutCrc), 0);
  return new Uint8Array(Buffer.concat([withoutCrc, end]));
}
