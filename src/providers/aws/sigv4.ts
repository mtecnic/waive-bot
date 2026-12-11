import { createHash, createHmac } from 'node:crypto';

/**
 * AWS Signature Version 4 for one request, from Node's own crypto: no AWS
 * package is used (ledger row P-309; ported from an earlier project, which hand-wrote it for the same reason: the
 * SDK that does this weighs more than everything else here together).
 *
 * The signature is a few steps: a canonical request over the method, path,
 * query, the signed headers and the body's SHA-256; a string to sign over
 * that request's digest; a signing key derived from the secret through four
 * HMACs; and the result in the `authorization` header.
 *
 * The secret access key is an input here and nowhere else. In the running
 * app this function is called by the credential broker in the main process,
 * so the agent host never holds the key.
 *
 * Checked against two cases of AWS's own published SigV4 test suite
 * (test/unit/adapters/sigv4.test.ts). NOT RUN AGAINST THE REAL SERVICE.
 */
export interface SigV4Input {
  method: string;
  /** The full request URL. */
  url: string;
  /** Headers that will be sent and should be covered by the signature; `host` is added from the URL. */
  headers: Record<string, string>;
  /** The exact bytes of the body; empty for none. */
  body: Uint8Array | string;
  region: string;
  /** For example "bedrock". */
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** The signing time. */
  now: Date;
}

const ALGORITHM = 'AWS4-HMAC-SHA256';

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Uint8Array | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

/** Percent-encodes everything but the unreserved characters and whatever `safe` names, byte by byte, upper-case hex. */
function quote(text: string, safe: string): string {
  let out = '';
  for (const byte of Buffer.from(text, 'utf8')) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9_.~-]/.test(ch) || safe.includes(ch)) out += ch;
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/**
 * The path as the signature wants it: encoded once more over the already
 * encoded path, as every service but S3 expects. This is why a model id's
 * `:` (sent as `%3A`) is signed as `%253A`; signing the path as sent is the
 * classic way to get "the request signature we calculated does not match".
 */
export function canonicalPath(path: string): string {
  return path === '' ? '/' : quote(path, '/');
}

/** The query sorted by name, each name and value encoded. */
export function canonicalQuery(query: string): string {
  if (query === '') return '';
  const pairs = query.split('&').map((item): [string, string] => {
    const at = item.indexOf('=');
    return at === -1 ? [quote(item, ''), ''] : [quote(item.slice(0, at), ''), quote(item.slice(at + 1), '')];
  });
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return pairs.map(([name, value]) => `${name}=${value}`).join('&');
}

/** The UTC time as SigV4 writes it: 20150830T123600Z. */
function amzDate(when: Date): string {
  return when.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * The headers to add to the request: `authorization`, `x-amz-date` and, with
 * a session token, `x-amz-security-token`. The body is covered by its digest
 * inside the canonical request; no `x-amz-content-sha256` header is added
 * (that one is required by S3 only), though one the caller passes is signed
 * like any other header.
 */
export function signAwsRequest(input: SigV4Input): Record<string, string> {
  const url = new URL(input.url);
  const stamp = amzDate(input.now);
  const date = stamp.slice(0, 8);

  const signed: Record<string, string> = {};
  // Inner runs of spaces count as one, and the ends do not count.
  for (const [name, value] of Object.entries(input.headers)) signed[name.toLowerCase()] = value.trim().split(/\s+/).join(' ');
  signed['host'] = url.host;
  signed['x-amz-date'] = stamp;
  if (input.sessionToken !== undefined && input.sessionToken !== '') signed['x-amz-security-token'] = input.sessionToken;
  const names = Object.keys(signed).sort();
  const signedNames = names.join(';');

  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalPath(url.pathname),
    canonicalQuery(url.search.replace(/^\?/, '')),
    names.map((name) => `${name}:${signed[name] ?? ''}\n`).join(''),
    signedNames,
    sha256Hex(input.body),
  ].join('\n');
  const scope = `${date}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [ALGORITHM, stamp, scope, sha256Hex(canonicalRequest)].join('\n');

  let key: Buffer = hmac(`AWS4${input.secretAccessKey}`, date);
  for (const piece of [input.region, input.service, 'aws4_request']) key = hmac(key, piece);
  const signature = createHmac('sha256', key).update(stringToSign, 'utf8').digest('hex');

  const out: Record<string, string> = {
    'x-amz-date': stamp,
    authorization: `${ALGORITHM} Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedNames}, Signature=${signature}`,
  };
  if (signed['x-amz-security-token'] !== undefined) out['x-amz-security-token'] = signed['x-amz-security-token'];
  return out;
}

/** What the owner saves for an Amazon account, as one line: the access key id, the secret access key and, for temporary keys, a session token, with colons between them. */
export interface AwsKeyPair {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/**
 * Reads "ACCESS_KEY_ID:SECRET_ACCESS_KEY" (optionally ":SESSION_TOKEN").
 * None of the three parts can contain a colon, so the split is exact. Null
 * when the text is not of that shape.
 */
export function parseAwsKeyPair(text: string): AwsKeyPair | null {
  const parts = text.trim().split(':');
  const [accessKeyId, secretAccessKey, sessionToken] = parts;
  if (parts.length < 2 || parts.length > 3 || accessKeyId === undefined || secretAccessKey === undefined) return null;
  if (!/^[A-Z0-9]{16,128}$/.test(accessKeyId) || secretAccessKey === '' || /\s/.test(secretAccessKey)) return null;
  if (sessionToken !== undefined && (sessionToken === '' || /\s/.test(sessionToken))) return null;
  return { accessKeyId, secretAccessKey, ...(sessionToken !== undefined ? { sessionToken } : {}) };
}

export const DEFAULT_AWS_REGION = 'us-east-1';

/** The region in a service address such as `bedrock-runtime.eu-west-1.amazonaws.com`; the default for any other address (a proxy, a test server). */
export function awsRegionOf(url: string): string {
  try {
    const match = /^[a-z0-9-]+\.([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws\.com(?:\.cn)?$/.exec(new URL(url).hostname.toLowerCase());
    return match?.[1] ?? DEFAULT_AWS_REGION;
  } catch {
    return DEFAULT_AWS_REGION;
  }
}
