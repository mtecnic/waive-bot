import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * One server on this machine that stands in for a speech service of either
 * kind, told apart by the path it is asked at:
 *
 *   OpenAI-style  GET  /v1/models                 -> { object: 'list', data: [...] }
 *                 POST /v1/audio/transcriptions   multipart file + model -> { text }
 *                 POST /v1/audio/speech           JSON { model, input, voice } -> audio/wav
 *   simple        POST /transcribe                multipart file + task  -> { text }
 *                 POST /tts                       JSON { text }          -> audio/wav
 *
 * The shapes follow the public description of the OpenAI audio API and the
 * earlier project's own services; no real service was contacted to make
 * this. Every request is recorded with its headers, so a test can check
 * where a key went and where it did not.
 */
export type MockVoiceFlavor = 'openai' | 'simple';

export interface MockVoiceRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** The plain fields of a multipart body, and the file part. */
  fields: Record<string, string>;
  file?: { name: string; mime: string; bytes: Buffer };
  /** The parsed JSON body of a speech request. */
  json?: unknown;
}

export interface MockVoice {
  port: number;
  /** "http://127.0.0.1:<port>". */
  origin: string;
  requests: MockVoiceRequest[];
  /** What the server pretends to be. 'simple' answers 404 at every /v1 path, 'openai' at /transcribe and /tts. */
  flavor(flavor: MockVoiceFlavor | 'both'): void;
  /** What the next transcriptions say. */
  transcript(text: string): void;
  /** Answer transcriptions with the words alone instead of JSON. */
  plainText(on: boolean): void;
  /** The key the server accepts as a bearer token. Unset: any or none. */
  expectKey(key: string | undefined): void;
  /** Answer the next `times` POSTs with this status. */
  failNext(status: number, times?: number): void;
  /** Accept requests and never answer them. */
  hang(on: boolean): void;
  /** What a speech request is answered with instead of the WAV. */
  speech(bytes: Uint8Array, contentType?: string): void;
  /** A speech request takes this long for every sentence in it, like a program that speaks at about the speed of speech. */
  speechTimePerSentence(ms: number): void;
  close(): Promise<void>;
}

export const MOCK_TRANSCRIPT = 'Please send the invoice to the baker.';

/** A valid 16-bit mono WAV file holding eight samples of silence: 44 bytes of header and 16 of sound. */
export function tinyWav(): Buffer {
  const data = 16;
  const buf = Buffer.alloc(44 + data);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + data, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(data, 40);
  return buf;
}

function parseMultipart(contentType: string, body: Buffer): { fields: Record<string, string>; file?: { name: string; mime: string; bytes: Buffer } } {
  const fields: Record<string, string> = {};
  let file: { name: string; mime: string; bytes: Buffer } | undefined;
  const match = /boundary=([^;]+)/.exec(contentType);
  if (match?.[1] === undefined) return { fields };
  const delimiter = Buffer.from(`--${match[1]}`);
  let at = body.indexOf(delimiter);
  while (at !== -1) {
    const next = body.indexOf(delimiter, at + delimiter.length);
    if (next === -1) break;
    // Between two delimiters: CRLF, headers, CRLF CRLF, content, CRLF.
    const part = body.subarray(at + delimiter.length + 2, next - 2);
    const split = part.indexOf('\r\n\r\n');
    if (split !== -1) {
      const head = part.subarray(0, split).toString('utf8');
      const content = part.subarray(split + 4);
      const name = /name="([^"]*)"/.exec(head)?.[1] ?? '';
      const filename = /filename="([^"]*)"/.exec(head)?.[1];
      if (filename !== undefined) file = { name: filename, mime: /content-type:\s*(.+)/i.exec(head)?.[1]?.trim() ?? '', bytes: Buffer.from(content) };
      else fields[name] = content.toString('utf8');
    }
    at = next;
  }
  return { fields, ...(file !== undefined ? { file } : {}) };
}

export async function startMockVoice(): Promise<MockVoice> {
  const requests: MockVoiceRequest[] = [];
  let flavor: MockVoiceFlavor | 'both' = 'both';
  let transcript = MOCK_TRANSCRIPT;
  let plain = false;
  let key: string | undefined;
  let failing = { status: 0, times: 0 };
  let hanging = false;
  let speech: { bytes: Uint8Array; contentType: string } = { bytes: tinyWav(), contentType: 'audio/wav' };
  let perSentenceMs = 0;
  const held = new Set<http.ServerResponse>();

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      const type = req.headers['content-type'] ?? '';
      const record: MockVoiceRequest = { method: req.method ?? 'GET', path, headers: req.headers, body, fields: {} };
      if (type.startsWith('multipart/form-data')) Object.assign(record, parseMultipart(type, body));
      else if (type.startsWith('application/json')) {
        try {
          record.json = JSON.parse(body.toString('utf8'));
        } catch {
          record.json = undefined;
        }
      }
      requests.push(record);

      const send = (status: number, contentType: string, payload: string | Uint8Array): void => {
        res.writeHead(status, { 'content-type': contentType });
        res.end(payload);
      };
      if (hanging) {
        held.add(res);
        return;
      }
      const openaiPath = path.startsWith('/v1/');
      const simplePath = path === '/transcribe' || path === '/tts';
      if ((openaiPath && flavor === 'simple') || (simplePath && flavor === 'openai') || (!openaiPath && !simplePath)) return send(404, 'application/json', '{"detail":"Not Found"}');
      if (key !== undefined && req.headers.authorization !== `Bearer ${key}`) return send(401, 'application/json', '{"error":"bad key"}');
      if (req.method === 'GET' && path === '/v1/models') return send(200, 'application/json', JSON.stringify({ object: 'list', data: [{ id: 'whisper-1' }, { id: 'tts-1' }] }));
      if (req.method !== 'POST') return send(405, 'application/json', '{}');
      if (failing.times > 0) {
        failing.times -= 1;
        return send(failing.status, 'application/json', '{"error":"scripted failure"}');
      }
      if (path === '/v1/audio/transcriptions' || path === '/transcribe') {
        if (record.file === undefined) return send(400, 'application/json', '{"error":"no file"}');
        return plain ? send(200, 'text/plain', transcript) : send(200, 'application/json', JSON.stringify({ text: transcript }));
      }
      if (path === '/v1/audio/speech' || path === '/tts') {
        const said = record.json as { input?: unknown; text?: unknown } | undefined;
        const words = typeof said?.input === 'string' ? said.input : typeof said?.text === 'string' ? said.text : '';
        const sentences = Math.max(1, words.split(/(?<=[.!?])\s+/).filter((part) => part.trim() !== '').length);
        if (perSentenceMs > 0) return void setTimeout(() => send(200, speech.contentType, speech.bytes), perSentenceMs * sentences);
        return send(200, speech.contentType, speech.bytes);
      }
      return send(404, 'application/json', '{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    origin: `http://127.0.0.1:${String(port)}`,
    requests,
    flavor: (next) => {
      flavor = next;
    },
    transcript: (text) => {
      transcript = text;
    },
    plainText: (on) => {
      plain = on;
    },
    expectKey: (next) => {
      key = next;
    },
    failNext: (status, times = 1) => {
      failing = { status, times };
    },
    hang: (on) => {
      hanging = on;
      if (!on) {
        for (const res of held) res.destroy();
        held.clear();
      }
    },
    speechTimePerSentence: (ms) => {
      perSentenceMs = ms;
    },
    speech: (bytes, contentType = 'audio/wav') => {
      speech = { bytes, contentType };
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const res of held) res.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
