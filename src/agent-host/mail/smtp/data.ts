/**
 * The two byte-level duties of an SMTP sender (RFC 5321 section 4.5.2):
 * every line ends in CR LF, and a line that starts with a dot gets a second
 * one so that it cannot be mistaken for the end of the message.
 */

/** The message as it goes after DATA, including the closing "." line. */
export function smtpDataEncode(raw: Uint8Array): Buffer {
  // Worst case every byte is a bare line feed starting a dotted line; grow as needed instead of guessing.
  let out = Buffer.allocUnsafe(raw.length + Math.ceil(raw.length / 16) + 16);
  let n = 0;
  const put = (byte: number): void => {
    if (n === out.length) {
      const bigger = Buffer.allocUnsafe(out.length * 2);
      out.copy(bigger, 0, 0, n);
      out = bigger;
    }
    out[n] = byte;
    n += 1;
  };
  let lineStart = true;
  for (let i = 0; i < raw.length; i += 1) {
    const byte = raw[i] ?? 0;
    if (byte === 0x0d || byte === 0x0a) {
      if (byte === 0x0d && raw[i + 1] === 0x0a) i += 1;
      put(0x0d);
      put(0x0a);
      lineStart = true;
      continue;
    }
    if (lineStart && byte === 0x2e) put(0x2e);
    put(byte);
    lineStart = false;
  }
  if (!lineStart) {
    put(0x0d);
    put(0x0a);
  }
  put(0x2e);
  put(0x0d);
  put(0x0a);
  return out.subarray(0, n);
}

/**
 * Removes any Bcc header from a message's header block and leaves every
 * other byte alone. The hidden recipients travel in the envelope only; a
 * Bcc line left in the message would show them to everyone.
 */
export function stripBccHeader(raw: Uint8Array): Uint8Array {
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const kept: Buffer[] = [];
  let pos = 0;
  let dropping = false;
  let changed = false;
  while (pos < buf.length) {
    let end = buf.indexOf(0x0a, pos);
    end = end === -1 ? buf.length : end + 1;
    const line = buf.subarray(pos, end);
    const blank = line.length === 0 || line[0] === 0x0a || (line[0] === 0x0d && line[1] === 0x0a);
    if (blank) break;
    const continuation = line[0] === 0x20 || line[0] === 0x09;
    if (!continuation) dropping = line.length >= 4 && line.subarray(0, 4).toString('latin1').toLowerCase() === 'bcc:';
    if (dropping) changed = true;
    else kept.push(line);
    pos = end;
  }
  if (!changed) return raw;
  kept.push(buf.subarray(pos));
  return Buffer.concat(kept);
}
