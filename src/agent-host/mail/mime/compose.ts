/**
 * Writes an outgoing message. Three promises:
 *  - Attachment bytes go in exactly as given (base64 of the original file,
 *    never of a preview or a conversion).
 *  - No value can start a new header: line breaks are taken out of every
 *    header value, and an address holding a control character is refused
 *    outright instead of being "repaired" into a different address.
 *  - Bcc recipients are never written; they travel in the envelope only.
 */
import { createHash } from 'node:crypto';
import type { MailAddress } from '../../../shared/mail';
import type { OutgoingMime } from '../types';

const LINE = 78;

/** What may stand in an address this app writes into a header. Anything else is refused, not altered. */
const WRITABLE_ADDRESS = /^[^\s<>()[\]:;,\\"@\p{Cc}]+@[^\s<>()[\]:;,\\"@\p{Cc}]+$/u;

function isAscii(text: string): boolean {
  return /^\p{ASCII}*$/u.test(text);
}

/** A header value on one line: line breaks become a space, other control characters go. */
function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/\p{Cc}/gu, (ch) => (ch === '\t' ? ch : ''));
}

/** UTF-8 text as RFC 2047 encoded words, each short enough for one header line. */
function encodedWords(text: string, firstBudget = 39): string[] {
  const words: string[] = [];
  let chunk: Buffer[] = [];
  let size = 0;
  let budget = firstBudget;
  const flush = (): void => {
    if (size === 0) return;
    words.push(`=?UTF-8?B?${Buffer.concat(chunk).toString('base64')}?=`);
    chunk = [];
    size = 0;
    budget = 45;
  };
  // By whole characters: an encoded word must not end in the middle of one.
  for (const char of text) {
    const bytes = Buffer.from(char, 'utf8');
    if (size + bytes.length > budget) flush();
    chunk.push(bytes);
    size += bytes.length;
  }
  flush();
  return words;
}

/** Joins words with spaces under a header name, starting a new folded line where one would grow past 78 characters. */
function foldHeader(name: string, words: readonly string[]): string {
  const lines: string[] = [];
  let line = `${name}:`;
  for (const word of words) {
    if (word !== '' && line.length + 1 + word.length > LINE && line !== `${name}:`) {
      lines.push(line);
      line = ` ${word}`;
    } else {
      line += ` ${word}`;
    }
  }
  lines.push(line);
  return lines.join('\r\n');
}

function unstructured(name: string, value: string): string {
  const clean = oneLine(value).trim();
  if (isAscii(clean)) return foldHeader(name, clean.split(' '));
  return foldHeader(name, encodedWords(clean, 45 - name.length));
}

export function assertWritableAddress(address: string): void {
  if (/\p{Cc}/u.test(address)) throw new Error('An address holds a character that is not allowed in an email address, so the message was not written.');
  if (address.length > 320 || !WRITABLE_ADDRESS.test(address)) throw new Error('One of the addresses is not a usable email address, so the message was not written.');
}

function mailboxWords(entry: MailAddress): string[] {
  assertWritableAddress(entry.address);
  const name = oneLine(entry.name ?? '').trim();
  if (name === '') return [entry.address];
  if (!isAscii(name)) return [...encodedWords(name), `<${entry.address}>`];
  if (/^[A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~]*$/.test(name)) return [...name.split(' ').filter((w) => w !== ''), `<${entry.address}>`];
  return [`"${name.replace(/(["\\])/g, '\\$1')}"`, `<${entry.address}>`];
}

function addressHeader(name: string, list: readonly MailAddress[]): string {
  const words: string[] = [];
  list.forEach((entry, index) => {
    const own = mailboxWords(entry);
    if (index < list.length - 1) own[own.length - 1] = `${own[own.length - 1] ?? ''},`;
    words.push(...own);
  });
  return foldHeader(name, words);
}

function cleanId(id: string): string {
  return id.replace(/[\s<>\p{Cc}]/gu, '');
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function mailDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new Error('The message has no usable date, so it was not written.');
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${DAYS[d.getUTCDay()] ?? 'Mon'}, ${two(d.getUTCDate())} ${MONTHS[d.getUTCMonth()] ?? 'Jan'} ${d.getUTCFullYear()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} +0000`;
}

function quotedPrintable(text: string): string {
  const out: string[] = [];
  for (const rawLine of text.split('\n')) {
    const bytes = Buffer.from(rawLine, 'utf8');
    let line = '';
    for (let i = 0; i < bytes.length; i += 1) {
      const byte = bytes[i] ?? 0;
      const last = i === bytes.length - 1;
      let piece: string;
      if ((byte >= 33 && byte <= 126 && byte !== 61) || ((byte === 32 || byte === 9) && !last)) piece = String.fromCharCode(byte);
      else piece = `=${byte.toString(16).toUpperCase().padStart(2, '0')}`;
      // "From " at the start of a line is rewritten by some mail stores; one escaped letter avoids that.
      if (i === 0 && byte === 0x46 && rawLine.startsWith('From ')) piece = '=46';
      if (line.length + piece.length > 75) {
        out.push(`${line}=`);
        line = '';
      }
      line += piece;
    }
    out.push(line);
  }
  return out.join('\r\n');
}

function textPart(text: string): { headers: string[]; body: string } {
  const unix = text.replace(/\r\n?/g, '\n');
  const plain = isAscii(unix) && !/\p{Cc}/u.test(unix.replace(/[\t\n]/g, '')) && unix.split('\n').every((line) => line.length <= LINE && !line.startsWith('From ') && !/[ \t]$/.test(line));
  return {
    headers: ['Content-Type: text/plain; charset=utf-8', `Content-Transfer-Encoding: ${plain ? '7bit' : 'quoted-printable'}`],
    body: plain ? unix.replace(/\n/g, '\r\n') : quotedPrintable(unix),
  };
}

function percentEncode(name: string): string {
  let out = '';
  for (const byte of Buffer.from(name, 'utf8')) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9!#$&+\-.^_`|~]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** Content-Disposition for a file, with a long or non-ASCII name written the RFC 2231 way. */
function dispositionHeader(filename: string): string {
  if (isAscii(filename) && filename.length <= 60) return `Content-Disposition: attachment; filename="${filename.replace(/(["\\])/g, '\\$1')}"`;
  const encoded = percentEncode(filename);
  const pieces: string[] = [];
  let piece = '';
  for (let i = 0; i < encoded.length; ) {
    const unit = encoded.charAt(i) === '%' ? encoded.slice(i, i + 3) : encoded.charAt(i);
    if (piece.length + unit.length > 54) {
      pieces.push(piece);
      piece = '';
    }
    piece += unit;
    i += unit.length;
  }
  if (piece !== '') pieces.push(piece);
  if (pieces.length <= 1) return `Content-Disposition: attachment;\r\n filename*=UTF-8''${pieces[0] ?? ''}`;
  return `Content-Disposition: attachment;\r\n${pieces.map((p, n) => ` filename*${n}*=${n === 0 ? "UTF-8''" : ''}${p}`).join(';\r\n')}`;
}

function typeHeader(mime: string, filename: string): string {
  const type = /^[A-Za-z0-9!#$&^_.+-]{1,100}\/[A-Za-z0-9!#$&^_.+-]{1,100}$/.test(mime) ? mime.toLowerCase() : 'application/octet-stream';
  // The name is repeated here for mail programs that only look at Content-Type.
  if (isAscii(filename)) return filename.length <= 60 ? `Content-Type: ${type}; name="${filename.replace(/(["\\])/g, '\\$1')}"` : `Content-Type: ${type}`;
  return `Content-Type: ${type};\r\n name="${encodedWords(filename, 39).join('\r\n ')}"`;
}

function base64Lines(content: Uint8Array): string {
  const b64 = Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join('\r\n');
}

export function composeMail(message: OutgoingMime): Uint8Array {
  if (message.to.length + message.cc.length + message.bcc.length === 0) throw new Error('The message has nobody to go to, so it was not written.');
  // Bcc is checked like the rest, because it will be used in the envelope, but it is never written.
  for (const entry of message.bcc) assertWritableAddress(entry.address);
  const messageId = cleanId(message.messageId);
  if (messageId === '') throw new Error('The message has no identifier, so it was not written.');

  const head: string[] = [addressHeader('From', [message.from])];
  if (message.to.length > 0) head.push(addressHeader('To', message.to));
  if (message.cc.length > 0) head.push(addressHeader('Cc', message.cc));
  head.push(unstructured('Subject', message.subject));
  head.push(`Date: ${mailDate(message.date)}`);
  head.push(`Message-ID: <${messageId}>`);
  const inReplyTo = message.inReplyTo !== undefined ? cleanId(message.inReplyTo) : '';
  if (inReplyTo !== '') head.push(`In-Reply-To: <${inReplyTo}>`);
  const references = (message.references ?? []).map(cleanId).filter((id) => id !== '');
  if (references.length > 0) head.push(foldHeader('References', references.map((id) => `<${id}>`)));
  head.push('MIME-Version: 1.0');

  const text = textPart(message.text);
  if (message.attachments.length === 0) {
    // The body is written as it is: a final line break is added only when the text has none, so that text read back equals text written.
    const single = [...head, ...text.headers, '', text.body].join('\r\n');
    return Buffer.from(single.endsWith('\r\n') ? single : `${single}\r\n`, 'utf8');
  }

  // "=_" cannot occur in base64 or in quoted-printable output, so no part can contain the boundary.
  // Derived from the message rather than random so that the same message always gives the same bytes.
  const boundary = `=_wb_${createHash('sha256').update(`${messageId}\n${message.date}\n${message.attachments.length}`).digest('hex').slice(0, 32)}`;
  const chunks: string[] = [...head, `Content-Type: multipart/mixed;\r\n boundary="${boundary}"`, '', 'This is a message in several parts.', `--${boundary}`, ...text.headers, '', text.body];
  for (const attachment of message.attachments) {
    const filename = oneLine(attachment.filename).trim() || 'attachment';
    chunks.push(`--${boundary}`, typeHeader(oneLine(attachment.mime).trim(), filename), dispositionHeader(filename), 'Content-Transfer-Encoding: base64', '', base64Lines(attachment.content));
  }
  chunks.push(`--${boundary}--`, '');
  return Buffer.from(chunks.join('\r\n'), 'utf8');
}
