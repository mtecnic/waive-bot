import { randomBytes } from 'node:crypto';
import { isBrokerHandle } from '../../shared/broker';
import type { OkMessage } from '../../shared/ipc';
import type { Settings } from '../../shared/settings';
import { isLoopbackUrl } from '../../shared/url';
import { MAX_TRANSCRIPT_CHARS, MAX_TTS_CHARS, MAX_TTS_PARTS, MAX_VOICE_AUDIO_BYTES } from '../../shared/voice';
import type { VoiceEndpoint, VoiceKind, VoiceSpeech, VoiceStatus, VoiceTranscript } from '../../shared/voice';
import type { Log } from '../contracts';

/**
 * Speech to text and text to speech through a service the owner set up
 * (requirement S11, ledger row P-384): a server on this computer or an API.
 * The recording arrives in one call and is kept nowhere; the transcript goes
 * back to the page, into the message box, for the owner to read and send. A
 * transcript is untrusted input and is never handed to a bot or an approval
 * from here.
 *
 * Two kinds of server, as in the earlier project:
 *   'openai'  POST {base}/audio/transcriptions (multipart file + model -> {text})
 *             POST {base}/audio/speech (JSON {model,input,voice,response_format} -> audio)
 *   'simple'  POST {url}/transcribe (multipart file + task -> {text})
 *             POST {url}/tts (JSON {text} -> audio)
 *
 * NOT VERIFIED HERE: only a mock of each kind was spoken to. No real speech
 * server or hosted speech API has been called from this code.
 *
 * Deliberately NOT carried over from the earlier project: reusing the chat
 * provider's key when the voice address has the same origin, and falling
 * back to the chat provider's address when no voice address is set. A key
 * goes only where the owner saved it for.
 */
export interface VoiceServiceDeps {
  settings(): Settings;
  /** The key of one half of voice, as a broker handle. Null when none is saved (a server on this computer needs none). */
  resolveKey(kind: VoiceKind): Promise<string | null>;
  /** For a service that needs no key. */
  fetch: typeof fetch;
  /** The only fetch a key handle means anything on. */
  brokerFetch: typeof fetch;
  audit(entry: { action: string; status: string; resource?: string; detail?: string }): void;
  now(): Date;
  log: Log;
  /** Tests only: shorter waits, so a server that never answers can be tried without waiting a minute. */
  timeoutsMs?: { stt?: number; tts?: number; probe?: number };
}

export interface VoiceService {
  status(): VoiceStatus;
  /** Never rejects. */
  transcribe(input: { mime: string; bytes: Uint8Array }, signal?: AbortSignal): Promise<VoiceTranscript>;
  /**
   * The sound of one sentence of the text (`part`, counted from 0; the first when left out), with `more`
   * set when another follows. One request to the speech service per sentence, each with its own time
   * limit. Never rejects.
   */
  speak(input: { text: string; part?: number }, signal?: AbortSignal): Promise<VoiceSpeech>;
  /** One real call to the service, for the owner's "try it". */
  test(kind: VoiceKind): Promise<OkMessage>;
}

export const STT_TIMEOUT_MS = 60_000;
export const TTS_TIMEOUT_MS = 30_000;
export const PROBE_TIMEOUT_MS = 4_000;
export const PROBE_TTL_MS = 10 * 60 * 1000;
export const MAX_TTS_SENTENCES = MAX_TTS_PARTS;
/** A spoken reply longer than this is refused rather than held in memory: a few minutes of uncompressed sound. */
export const MAX_SPEECH_BYTES = 64 * 1024 * 1024;
/** A WAV header alone is 44 bytes; anything shorter is not sound. */
const MIN_AUDIO_BYTES = 44;
const DEFAULT_STT_MODEL = 'whisper-1';
const DEFAULT_TTS_MODEL = 'tts-1';
const DEFAULT_TTS_VOICE = 'alloy';

export const VOICE_COPY = {
  off: 'Voice is switched off. Switch it on in Settings, under Voice.',
  sttNotSetUp: 'Turning speech into text is not set up yet. Add the address of a speech service in Settings, under Voice.',
  ttsNotSetUp: 'Reading aloud is not set up yet. Add the address of a speech service in Settings, under Voice.',
  needsKey: 'This speech service is online, so it needs a key. Add its key in Settings, under Voice.',
  noAudio: 'Nothing was recorded.',
  tooLong: 'The recording is too long. Try a shorter one.',
  noText: 'There is nothing to read aloud.',
  textTooLong: 'That is too much to read aloud in one go.',
  sttTimedOut: 'The speech service took too long to answer.',
  ttsTimedOut: 'The speech service took too long to answer.',
  unreachable: 'The speech service could not be reached. Check that it is running and that the address is right.',
  keyRefused: 'The speech service did not accept the key. Check the key in Settings, under Voice.',
  badAnswer: 'The speech service answered in a way this app does not understand.',
  badAudio: 'The speech service did not send back any sound.',
  heardNothing: 'The speech service heard no words in the recording.',
  cancelled: 'Stopped.',
} as const;

export type VoiceFlavor = 'openai' | 'simple';
export interface ResolvedEndpoint {
  flavor: VoiceFlavor;
  base: string;
}

function trimSlash(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

/** The file name a server uses to guess the format. Never a name from the owner's disk: nothing is on disk. */
export function audioExtension(mime: string): string {
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) return 'm4a';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  return 'wav';
}

/** Markdown, code and links are noise when spoken. */
export function cleanForSpeech(text: string): string {
  let t = text;
  t = t.replace(/```[\s\S]*?```/g, '');
  t = t.replace(/\*\*([^*]+)\*\*/g, '$1');
  t = t.replace(/\*([^*]+)\*/g, '$1');
  t = t.replace(/`([^`]+)`/g, '$1');
  t = t.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  t = t.replace(/^#{1,6}\s+/gm, '');
  t = t.replace(/^\s*[-*+]\s+/gm, '');
  t = t.replace(/^\s*\d+\.\s+/gm, '');
  t = t.replace(/https?:\/\/\S+/g, '');
  t = t.replace(/\n{3,}/g, '\n\n');
  t = t.replace(/ {2,}/g, ' ');
  return t.trim();
}

/** Split after . ! ?, drop fragments of one character, keep at most twenty. Falls back to the text itself. */
export function splitSentences(text: string): string[] {
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 1)
    .slice(0, MAX_TTS_SENTENCES);
  return sentences.length > 0 ? sentences : [text];
}

/**
 * What is actually sent to be spoken, one entry per request: cleaned, at most twenty sentences.
 *
 * The earlier project's caller synthesised sentence by sentence, and its thirty-second limit was sized for
 * one sentence. A whole reply in one request under that limit fails on exactly the long replies an owner
 * wants read out, with a local speech program that works at about the speed of speech; and nothing would
 * play until all of it was made.
 */
export function speechParts(text: string): string[] {
  const cleaned = cleanForSpeech(text.slice(0, MAX_TTS_CHARS));
  if (cleaned === '') return [];
  return splitSentences(cleaned)
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/**
 * The multipart body, built by hand as bytes: the broker's fetch carries
 * text or bytes only, and one code path for both fetches means the mock
 * tests cover the bytes a real key would travel with.
 */
export function multipartBody(fields: Record<string, string>, file: { name: string; mime: string; bytes: Uint8Array }): { contentType: string; body: Uint8Array } {
  const boundary = `----waivebot${randomBytes(12).toString('hex')}`;
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  // The mime type was checked against a strict pattern before it got here; quotes and line breaks are removed all the same.
  const mime = file.mime.replace(/[\r\n"]/g, '');
  parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${mime}\r\n\r\n`));
  parts.push(file.bytes);
  parts.push(enc.encode(`\r\n--${boundary}--\r\n`));
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const body = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    body.set(part, at);
    at += part.byteLength;
  }
  return { contentType: `multipart/form-data; boundary=${boundary}`, body };
}

/** One second of silence as a WAV file: what "Test" sends to the speech-to-text half. Made in memory, never from a file. */
export function silentWav(seconds = 1, sampleRate = 8000): Uint8Array {
  const samples = Math.max(1, Math.floor(seconds * sampleRate));
  const data = samples * 2;
  const buf = Buffer.alloc(44 + data);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + data, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(data, 40);
  return new Uint8Array(buf);
}

type Failure = { ok: false; message: string };
const fail = (message: string): Failure => ({ ok: false, message });

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || /timed out/i.test(err.message));
}

/** Reads a body up to a cap, so a server gone wrong cannot fill memory. Null when the cap was passed. */
async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

export function createVoiceService(deps: VoiceServiceDeps): VoiceService {
  /** address -> what a look at /v1/models found, and when. Only a real answer is kept. */
  const probed = new Map<string, ResolvedEndpoint & { at: number }>();

  const endpointOf = (kind: VoiceKind): (VoiceEndpoint & { baseUrl: string }) | null => {
    const voice = deps.settings().voice;
    if (!voice.enabled) return null;
    const endpoint = voice[kind];
    if (endpoint.baseUrl === undefined) return null;
    return { ...endpoint, baseUrl: endpoint.baseUrl };
  };

  const audit = (entry: Parameters<VoiceServiceDeps['audit']>[0]): void => {
    try {
      deps.audit(entry);
    } catch {
      // Recording must not break the work.
    }
  };

  interface Route {
    fetch: typeof fetch;
    headers: Record<string, string>;
  }

  /** Which fetch, and with what in the Authorization header. A key (always a stand-in) only ever travels through the broker. */
  const route = async (kind: VoiceKind, baseUrl: string): Promise<Route | Failure> => {
    let key: string | null;
    try {
      key = await deps.resolveKey(kind);
    } catch {
      key = null;
    }
    if (key !== null && key !== '') {
      // Anything that is not a stand-in would be a real key in this process, which must never happen; it is not sent.
      if (!isBrokerHandle(key)) {
        deps.log('voice: a key arrived that was not a stand-in; it was not used');
        return fail(VOICE_COPY.needsKey);
      }
      return { fetch: deps.brokerFetch, headers: { authorization: `Bearer ${key}` } };
    }
    if (!isLoopbackUrl(baseUrl)) return fail(VOICE_COPY.needsKey);
    return { fetch: deps.fetch, headers: {} };
  };

  /**
   * The kind of server and the base address for requests. An explicit
   * setting wins; an address that already ends in an endpoint path is
   * honoured; a /v1 ending means OpenAI-style; otherwise one look at
   * {url}/v1/models decides, remembered for ten minutes.
   */
  const resolve = async (endpoint: VoiceEndpoint & { baseUrl: string }, kind: VoiceKind, via: Route, signal?: AbortSignal): Promise<ResolvedEndpoint> => {
    const raw = trimSlash(endpoint.baseUrl);
    if (kind === 'stt') {
      if (/\/audio\/transcriptions$/.test(raw)) return { flavor: 'openai', base: raw.replace(/\/audio\/transcriptions$/, '') };
      if (/\/transcribe$/.test(raw)) return { flavor: 'simple', base: raw.replace(/\/transcribe$/, '') };
    } else {
      if (/\/audio\/speech$/.test(raw)) return { flavor: 'openai', base: raw.replace(/\/audio\/speech$/, '') };
      if (/\/tts$/.test(raw)) return { flavor: 'simple', base: raw.replace(/\/tts$/, '') };
    }
    let pathname = '';
    try {
      pathname = new URL(raw).pathname.replace(/\/+$/, '');
    } catch {
      // The settings schema already refused anything that is not an address.
    }
    if (endpoint.flavor === 'simple') return { flavor: 'simple', base: raw };
    // OpenAI-style servers mount the API under /v1.
    if (endpoint.flavor === 'openai') return { flavor: 'openai', base: pathname !== '' ? raw : `${raw}/v1` };
    if (/\/v\d+(beta\d*)?$/.test(pathname) || /\/openai$/.test(pathname)) return { flavor: 'openai', base: raw };

    const cached = probed.get(raw);
    if (cached !== undefined && deps.now().getTime() - cached.at < PROBE_TTL_MS) return { flavor: cached.flavor, base: cached.base };
    try {
      const limit = AbortSignal.any([AbortSignal.timeout(deps.timeoutsMs?.probe ?? PROBE_TIMEOUT_MS), ...(signal !== undefined ? [signal] : [])]);
      const response = await via.fetch(`${raw}/v1/models`, { method: 'GET', headers: via.headers, signal: limit, redirect: 'manual' });
      let openai = false;
      if (response.status === 200) {
        try {
          const bytes = await readCapped(response, 1024 * 1024);
          const json: unknown = bytes === null ? null : JSON.parse(new TextDecoder().decode(bytes));
          openai = typeof json === 'object' && json !== null && (Array.isArray((json as { data?: unknown }).data) || (json as { object?: unknown }).object === 'list');
        } catch {
          openai = false;
        }
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
      const found: ResolvedEndpoint = openai ? { flavor: 'openai', base: `${raw}/v1` } : { flavor: 'simple', base: raw };
      probed.set(raw, { ...found, at: deps.now().getTime() });
      return found;
    } catch {
      // Not reachable: not remembered, so the real request reports the problem and the next try looks again.
      return { flavor: 'simple', base: raw };
    }
  };

  const failureFor = (err: unknown, signal: AbortSignal | undefined, timedOut: string): Failure => {
    if (signal?.aborted === true) return fail(VOICE_COPY.cancelled);
    if (isTimeout(err)) return fail(timedOut);
    return fail(VOICE_COPY.unreachable);
  };

  const statusFailure = (status: number): Failure => {
    if (status === 401 || status === 403) return fail(VOICE_COPY.keyRefused);
    if (status === 413) return fail(VOICE_COPY.tooLong);
    // The body of an error answer is not shown: it is the far side's text, and may echo what was sent.
    return fail(`The speech service reported a problem (code ${String(status)}).`);
  };

  const transcribeOnce = async (input: { mime: string; bytes: Uint8Array }, signal?: AbortSignal): Promise<VoiceTranscript> => {
    if (!deps.settings().voice.enabled) return fail(VOICE_COPY.off);
    const endpoint = endpointOf('stt');
    if (endpoint === null) return fail(VOICE_COPY.sttNotSetUp);
    if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength === 0) return fail(VOICE_COPY.noAudio);
    if (input.bytes.byteLength > MAX_VOICE_AUDIO_BYTES) return fail(VOICE_COPY.tooLong);
    const via = await route('stt', endpoint.baseUrl);
    if ('ok' in via) return via;
    const { flavor, base } = await resolve(endpoint, 'stt', via, signal);
    const mime = input.mime.split(';')[0]?.trim() ?? 'audio/webm';
    const file = { name: `voice.${audioExtension(mime)}`, mime, bytes: input.bytes };
    const form =
      flavor === 'openai'
        ? multipartBody({ model: endpoint.model ?? DEFAULT_STT_MODEL, response_format: 'json' }, file)
        : multipartBody({ task: 'transcribe' }, file);
    const url = flavor === 'openai' ? `${base}/audio/transcriptions` : `${base}/transcribe`;
    let status: number;
    let text: string;
    try {
      const limit = AbortSignal.any([AbortSignal.timeout(deps.timeoutsMs?.stt ?? STT_TIMEOUT_MS), ...(signal !== undefined ? [signal] : [])]);
      const response = await via.fetch(url, { method: 'POST', headers: { ...via.headers, 'content-type': form.contentType }, body: form.body, signal: limit, redirect: 'manual' });
      status = response.status;
      const bytes = await readCapped(response, 4 * 1024 * 1024);
      if (bytes === null) return fail(VOICE_COPY.badAnswer);
      text = new TextDecoder().decode(bytes);
    } catch (err) {
      return failureFor(err, signal, VOICE_COPY.sttTimedOut);
    }
    if (status < 200 || status >= 300) return statusFailure(status);
    let heard: string;
    try {
      const json: unknown = JSON.parse(text);
      const field = typeof json === 'object' && json !== null ? (json as { text?: unknown }).text : undefined;
      heard = typeof field === 'string' ? field : '';
    } catch {
      // Some servers answer with the words alone.
      heard = text;
    }
    // Control characters have no place in a message box; a transcript is whatever the far side says it is.
    // eslint-disable-next-line no-control-regex
    heard = heard.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, MAX_TRANSCRIPT_CHARS);
    if (heard === '') return fail(VOICE_COPY.heardNothing);
    return { ok: true, text: heard };
  };

  const speakOnce = async (input: { text: string; part?: number }, signal?: AbortSignal): Promise<VoiceSpeech> => {
    if (!deps.settings().voice.enabled) return fail(VOICE_COPY.off);
    const endpoint = endpointOf('tts');
    if (endpoint === null) return fail(VOICE_COPY.ttsNotSetUp);
    if (typeof input.text !== 'string') return fail(VOICE_COPY.noText);
    if (input.text.length > MAX_TTS_CHARS) return fail(VOICE_COPY.textTooLong);
    const parts = speechParts(input.text);
    const part = input.part ?? 0;
    const words = Number.isInteger(part) && part >= 0 ? parts[part] : undefined;
    if (words === undefined) return fail(VOICE_COPY.noText);
    const via = await route('tts', endpoint.baseUrl);
    if ('ok' in via) return via;
    const { flavor, base } = await resolve(endpoint, 'tts', via, signal);
    const url = flavor === 'openai' ? `${base}/audio/speech` : `${base}/tts`;
    const body =
      flavor === 'openai'
        ? { model: endpoint.model ?? DEFAULT_TTS_MODEL, input: words, voice: endpoint.voice ?? DEFAULT_TTS_VOICE, response_format: 'wav' }
        : { text: words };
    try {
      const limit = AbortSignal.any([AbortSignal.timeout(deps.timeoutsMs?.tts ?? TTS_TIMEOUT_MS), ...(signal !== undefined ? [signal] : [])]);
      const response = await via.fetch(url, { method: 'POST', headers: { ...via.headers, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: limit, redirect: 'manual' });
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        return statusFailure(response.status);
      }
      const audio = await readCapped(response, MAX_SPEECH_BYTES);
      if (audio === null || audio.byteLength < MIN_AUDIO_BYTES) return fail(VOICE_COPY.badAudio);
      const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      return { ok: true, mime: /^audio\/[a-z0-9.+-]+$/.test(type) ? type : 'audio/wav', audio, ...(part + 1 < parts.length ? { more: true } : {}) };
    } catch (err) {
      return failureFor(err, signal, VOICE_COPY.ttsTimedOut);
    }
  };

  /** What is recorded: that it happened, where, and how big. Never the sound and never the words. */
  const origin = (kind: VoiceKind): string | undefined => {
    const url = deps.settings().voice[kind].baseUrl;
    if (url === undefined) return undefined;
    try {
      return new URL(url).origin;
    } catch {
      return undefined;
    }
  };

  const guarded = async <T extends { ok: boolean }>(action: string, kind: VoiceKind, detail: string, work: () => Promise<T | Failure>): Promise<T | Failure> => {
    let result: T | Failure;
    try {
      result = await work();
    } catch (err) {
      deps.log(`voice: ${action} failed unexpectedly`, err instanceof Error ? err.name : undefined);
      result = fail(VOICE_COPY.unreachable);
    }
    const resource = origin(kind);
    audit({ action, status: result.ok ? 'ok' : 'failed', ...(resource !== undefined ? { resource } : {}), detail });
    return result;
  };

  return {
    status: () => {
      const voice = deps.settings().voice;
      return { stt: voice.enabled && voice.stt.baseUrl !== undefined, tts: voice.enabled && voice.tts.baseUrl !== undefined, micAllowed: voice.enabled };
    },
    transcribe: (input, signal) => guarded('transcribe', 'stt', `${String(input.bytes instanceof Uint8Array ? input.bytes.byteLength : 0)} bytes`, () => transcribeOnce(input, signal)) as Promise<VoiceTranscript>,
    speak: (input, signal) =>
      guarded('speak', 'tts', `${String(typeof input.text === 'string' ? input.text.length : 0)} characters${input.part !== undefined && input.part > 0 ? `, sentence ${String(input.part + 1)}` : ''}`, () => speakOnce(input, signal)) as Promise<VoiceSpeech>,
    async test(kind) {
      if (kind === 'stt') {
        const result = await guarded('test-transcribe', 'stt', 'test', () => transcribeOnce({ mime: 'audio/wav', bytes: silentWav() }));
        // Silence has no words in it; a service that says so has answered correctly.
        if (result.ok || result.message === VOICE_COPY.heardNothing) return { ok: true, message: 'The speech service answered.' };
        return { ok: false, message: result.message };
      }
      const result = await guarded('test-speak', 'tts', 'test', () => speakOnce({ text: 'This is a test.' }));
      return result.ok ? { ok: true, message: 'The speech service sent back sound.' } : { ok: false, message: result.message };
    },
  };
}
