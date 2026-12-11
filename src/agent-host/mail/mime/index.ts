/**
 * The message codec: raw bytes to a parsed message and back. Written for
 * this app on purpose, with no mail library: every byte handled here comes
 * from a stranger, and the whole of it is small enough to read.
 */
import type { MimeCodec } from '../types';
import { composeMail } from './compose';
import { parseMail } from './parse';

export const mimeCodec: MimeCodec = {
  parse: parseMail,
  compose: composeMail,
};

export { parseAddressList } from './address';
export { decodeWords, parseParamHeader } from './headers';
export { MIME_LIMITS } from './parse';
