/**
 * Reads one raw message into its parts. Nothing in a message is trusted:
 * depth and part counts are capped, a message carried inside a message is
 * kept as a file and not opened, and no link, image or other remote thing
 * is ever fetched. Whatever cannot be read is left out; this never throws.
 */
import type { MailAddress } from '../../../shared/mail';
import type { ParsedMail } from '../types';
import { parseAddressList, parseFirstAddress } from './address';
import { decodeCharset, decodeWords, parseHeaderBlock, parseMailDate, parseParamHeader, splitEntity } from './headers';
import type { RawHeader } from './headers';

export const MIME_LIMITS = { depth: 10, parts: 200, headersOut: 1000, headerValueOut: 64 * 1024, subjectChars: 2000, ids: 500 } as const;

type Attachment = ParsedMail['attachments'][number];

interface Walk {
  parts: number;
  text: string[];
  html: string[];
  attachments: Attachment[];
}

/** For an attachment that arrives without a name: enough of an ending for the next reader to know what it claims to be. */
const DEFAULT_EXTENSION: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'text/html': 'html',
  'text/calendar': 'ics',
  'message/rfc822': 'eml',
  'application/json': 'json',
  'application/zip': 'zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/msword': 'doc',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.ms-powerpoint': 'ppt',
};

function header(headers: readonly RawHeader[], name: string): string | undefined {
  return headers.find((h) => h.name.toLowerCase() === name)?.value;
}

function decodeQuotedPrintable(body: Buffer): Buffer {
  const out = Buffer.allocUnsafe(body.length);
  let n = 0;
  for (let i = 0; i < body.length; i += 1) {
    const byte = body[i] ?? 0;
    if (byte !== 0x3d) {
      out[n] = byte;
      n += 1;
      continue;
    }
    // "=" at the end of a line is a soft break: the line continues. Trailing blanks before the break are tolerated.
    let j = i + 1;
    while (body[j] === 0x20 || body[j] === 0x09) j += 1;
    if (body[j] === 0x0a) {
      i = j;
      continue;
    }
    if (body[j] === 0x0d && body[j + 1] === 0x0a) {
      i = j + 1;
      continue;
    }
    if (j >= body.length) {
      i = j;
      continue;
    }
    const hex = body.subarray(i + 1, i + 3).toString('latin1');
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      out[n] = parseInt(hex, 16);
      n += 1;
      i += 2;
    } else {
      // Not an escape after all: keep the "=" as written.
      out[n] = byte;
      n += 1;
    }
  }
  return out.subarray(0, n);
}

function decodeBody(body: Buffer, encoding: string | undefined): Buffer {
  const cte = (encoding ?? '').trim().toLowerCase();
  if (cte === 'base64') return Buffer.from(body.toString('latin1'), 'base64');
  if (cte === 'quoted-printable') return decodeQuotedPrintable(body);
  return body;
}

/** The pieces between the boundary lines of a multipart body. An unfinished multipart (no closing line) gives the parts that are there. */
function splitMultipart(body: Buffer, boundary: string, room: number): Buffer[] {
  const marker = Buffer.from(`--${boundary}`, 'latin1');
  const parts: Buffer[] = [];
  let partStart = -1;
  let pos = 0;
  while (pos <= body.length) {
    const at = body.indexOf(marker, pos);
    if (at === -1) break;
    pos = at + 1;
    if (at !== 0 && body[at - 1] !== 0x0a) continue;
    let after = at + marker.length;
    const closing = body[after] === 0x2d && body[after + 1] === 0x2d;
    if (closing) after += 2;
    while (body[after] === 0x20 || body[after] === 0x09) after += 1;
    let lineEnd: number;
    if (after >= body.length) lineEnd = body.length;
    else if (body[after] === 0x0a) lineEnd = after + 1;
    else if (body[after] === 0x0d && body[after + 1] === 0x0a) lineEnd = after + 2;
    else continue;
    if (partStart !== -1) {
      // The line break before a boundary belongs to the boundary, not to the part.
      let end = at;
      if (end > partStart && body[end - 1] === 0x0a) end -= 1;
      if (end > partStart && body[end - 1] === 0x0d) end -= 1;
      parts.push(body.subarray(partStart, Math.max(end, partStart)));
      if (parts.length >= room) return parts;
    }
    if (closing) return parts;
    partStart = lineEnd;
    pos = lineEnd;
  }
  if (partStart !== -1 && partStart < body.length) parts.push(body.subarray(partStart));
  return parts;
}

function cleanFilename(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let name = raw.replace(/\p{Cc}/gu, '').trim();
  // Only the last path component is a file name; where the sender kept the file is not ours to honour.
  const cut = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  if (cut !== -1) name = name.slice(cut + 1).trim();
  if (name === '' || name === '.' || name === '..') return undefined;
  return name.slice(0, 255);
}

function normaliseText(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function walkEntity(headers: readonly RawHeader[], body: Buffer, depth: number, partId: string, parentRelated: boolean, walk: Walk): void {
  const type = parseParamHeader(header(headers, 'content-type') ?? 'text/plain');
  const mime = /^[^/\s]+\/[^/\s]+$/.test(type.value) ? type.value : 'text/plain';

  if (mime.startsWith('multipart/')) {
    const boundary = (type.params.get('boundary') ?? '').trim();
    const pieces = boundary !== '' && boundary.length <= 200 && depth < MIME_LIMITS.depth ? splitMultipart(body, boundary, MIME_LIMITS.parts - walk.parts) : [];
    if (pieces.length > 0) {
      const related = mime === 'multipart/related';
      pieces.forEach((piece, index) => {
        if (walk.parts >= MIME_LIMITS.parts) return;
        walk.parts += 1;
        const { head, body: inner } = splitEntity(piece);
        walkEntity(parseHeaderBlock(head), inner, depth + 1, partId === '' ? String(index + 1) : `${partId}.${index + 1}`, related, walk);
      });
      return;
    }
    if (depth >= MIME_LIMITS.depth) return;
    // A multipart whose boundary never appears: show what is there as plain text instead of nothing.
    const text = normaliseText(decodeCharset(decodeBody(body, header(headers, 'content-transfer-encoding')), undefined));
    if (text.trim() !== '') walk.text.push(text);
    return;
  }

  const disposition = parseParamHeader(header(headers, 'content-disposition'));
  const named = cleanFilename(disposition.params.get('filename') ?? type.params.get('name'));
  const isBodyText = (mime === 'text/plain' || mime === 'text/html') && disposition.value !== 'attachment' && named === undefined;
  const content = decodeBody(body, header(headers, 'content-transfer-encoding'));
  if (isBodyText) {
    const text = normaliseText(decodeCharset(content, type.params.get('charset')));
    (mime === 'text/html' ? walk.html : walk.text).push(text);
    return;
  }
  // A message inside a message (message/rfc822) lands here too: it is carried as a file.
  // Opening it would let a stranger nest work without end.
  const id = partId === '' ? '1' : partId;
  const extension = DEFAULT_EXTENSION[mime];
  walk.attachments.push({
    partId: id,
    filename: named ?? (mime === 'message/rfc822' ? 'message.eml' : `attachment-${id}${extension !== undefined ? `.${extension}` : ''}`),
    declaredMime: mime,
    inline: disposition.value === 'inline' || (disposition.value !== 'attachment' && parentRelated && header(headers, 'content-id') !== undefined),
    content: new Uint8Array(content.buffer, content.byteOffset, content.byteLength),
  });
}

function messageIds(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const ids: string[] = [];
  for (const match of raw.matchAll(/<([^<>\s]{1,998})>/g)) {
    if (ids.length >= MIME_LIMITS.ids) break;
    if (match[1] !== undefined) ids.push(match[1]);
  }
  return ids;
}

function isAutoSubmitted(headers: readonly RawHeader[]): boolean {
  const auto = header(headers, 'auto-submitted');
  if (auto !== undefined && auto.trim() !== '' && !/^no\b/i.test(auto.trim())) return true;
  const precedence = (header(headers, 'precedence') ?? '').trim().toLowerCase();
  if (precedence === 'bulk' || precedence === 'list' || precedence === 'junk' || precedence === 'auto_reply') return true;
  return header(headers, 'list-id') !== undefined || header(headers, 'x-autoreply') !== undefined || header(headers, 'x-autorespond') !== undefined;
}

const EMPTY: ParsedMail = { messageId: '', references: [], from: { address: '' }, to: [], cc: [], bcc: [], subject: '', date: '', headers: [], attachments: [], authResults: [], autoSubmitted: false };

export function parseMail(raw: Uint8Array): ParsedMail {
  try {
    const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    const { head, body } = splitEntity(buf);
    const headers = parseHeaderBlock(head);
    const walk: Walk = { parts: 0, text: [], html: [], attachments: [] };
    try {
      walkEntity(headers, body, 0, '', false, walk);
    } catch {
      // The header-level facts below are still worth having.
    }
    const from: MailAddress = parseFirstAddress(header(headers, 'from')) ?? { address: '' };
    const replyTo = parseFirstAddress(header(headers, 'reply-to'));
    const idRaw = header(headers, 'message-id');
    const inReplyTo = messageIds(header(headers, 'in-reply-to'))[0];
    const addresses = (name: string): MailAddress[] => headers.filter((h) => h.name.toLowerCase() === name).flatMap((h) => parseAddressList(h.value));
    return {
      messageId: messageIds(idRaw)[0] ?? (idRaw ?? '').trim().replace(/[<>\s]/g, '').slice(0, 998),
      ...(inReplyTo !== undefined ? { inReplyTo } : {}),
      references: messageIds(header(headers, 'references')),
      from,
      ...(replyTo !== undefined ? { replyTo } : {}),
      to: addresses('to'),
      cc: addresses('cc'),
      bcc: addresses('bcc'),
      subject: decodeWords(header(headers, 'subject') ?? '').replace(/\p{Cc}+/gu, ' ').trim().slice(0, MIME_LIMITS.subjectChars),
      date: parseMailDate(header(headers, 'date')),
      ...(walk.text.length > 0 ? { text: walk.text.join('\n') } : {}),
      ...(walk.html.length > 0 ? { html: walk.html.join('\n') } : {}),
      headers: headers.slice(0, MIME_LIMITS.headersOut).map((h) => ({ name: h.name, value: decodeWords(h.value.slice(0, MIME_LIMITS.headerValueOut)).trim() })),
      attachments: walk.attachments,
      authResults: headers.filter((h) => h.name.toLowerCase() === 'authentication-results').map((h) => h.value.slice(0, 8192).trim()),
      autoSubmitted: isAutoSubmitted(headers),
    };
  } catch {
    return { ...EMPTY, references: [], to: [], cc: [], bcc: [], headers: [], attachments: [], authResults: [] };
  }
}
