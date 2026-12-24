import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PROBE_TTL_MS,
  VOICE_COPY,
  audioExtension,
  createVoiceService,
  multipartBody,
  silentWav,
} from '../../../src/agent-host/voice/service';
import type { VoiceServiceDeps } from '../../../src/agent-host/voice/service';
import { isBrokerHandle } from '../../../src/shared/broker';
import { Settings } from '../../../src/shared/settings';
import { cleanForSpeech, speechParts, splitSentences } from '../../../src/shared/speechText';
import { MAX_TTS_PARTS } from '../../../src/shared/voice';
import { MAX_TTS_CHARS, MAX_VOICE_AUDIO_BYTES } from '../../../src/shared/voice';
import { MOCK_TRANSCRIPT, startMockVoice, tinyWav } from '../../fixtures/mockVoice';
import type { MockVoice } from '../../fixtures/mockVoice';

const HANDLE = `wbh_${'a'.repeat(40)}`;
const REAL_KEY = 'canary-voice-key-7f3a';
const AUDIO = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

interface Rig {
  service: ReturnType<typeof createVoiceService>;
  plain: string[];
  brokered: { url: string; headers: Record<string, string> }[];
  audits: { action: string; status: string; resource?: string; detail?: string }[];
  logs: string[];
  clock: { now: number };
}

function rig(voice: unknown, options: { key?: string | null; chat?: unknown; timeoutsMs?: VoiceServiceDeps['timeoutsMs'] } = {}): Rig {
  const settings = Settings.parse({ voice, ...(options.chat !== undefined ? (options.chat as object) : {}) });
  const plain: string[] = [];
  const brokered: Rig['brokered'] = [];
  const audits: Rig['audits'] = [];
  const logs: string[] = [];
  const clock = { now: Date.parse('2026-12-05T10:00:00Z') };
  const service = createVoiceService({
    settings: () => settings,
    resolveKey: () => Promise.resolve(options.key === undefined ? null : options.key),
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      plain.push(String(input));
      return fetch(input, init);
    }) as typeof fetch,
    // What main's broker does, in small: the stand-in is swapped for the real key on the way out.
    brokerFetch: ((input: string | URL | Request, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, name) => {
        headers[name] = value;
      });
      brokered.push({ url: String(input), headers: { ...headers } });
      if (headers.authorization === `Bearer ${HANDLE}`) headers.authorization = `Bearer ${REAL_KEY}`;
      return fetch(input, { ...init, headers });
    }) as typeof fetch,
    audit: (entry) => audits.push(entry),
    now: () => new Date(clock.now),
    log: (message, err) => logs.push(`${message} ${String(err ?? '')}`),
    ...(options.timeoutsMs !== undefined ? { timeoutsMs: options.timeoutsMs } : {}),
  });
  return { service, plain, brokered, audits, logs, clock };
}

let mock: MockVoice;
beforeEach(async () => {
  mock = await startMockVoice();
});
afterEach(async () => {
  await mock.close();
});

describe('voice: which kind of server (P-384)', () => {
  it('an explicit setting wins and nothing is probed', async () => {
    const r = rig({ enabled: true, stt: { baseUrl: mock.origin, flavor: 'simple' }, tts: { baseUrl: mock.origin, flavor: 'openai' } });
    expect(await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO })).toEqual({ ok: true, text: MOCK_TRANSCRIPT });
    expect((await r.service.speak({ text: 'Hello there.' })).ok).toBe(true);
    expect(mock.requests.map((q) => q.path)).toEqual(['/transcribe', '/v1/audio/speech']);
  });

  it('an address that already names the endpoint is honoured', async () => {
    const a = rig({ enabled: true, stt: { baseUrl: `${mock.origin}/v1/audio/transcriptions` }, tts: { baseUrl: `${mock.origin}/tts` } });
    await a.service.transcribe({ mime: 'audio/webm', bytes: AUDIO });
    await a.service.speak({ text: 'Hello there.' });
    expect(mock.requests.map((q) => q.path)).toEqual(['/v1/audio/transcriptions', '/tts']);
  });

  it('a /v1 ending means the OpenAI kind without a probe', async () => {
    const r = rig({ enabled: true, stt: { baseUrl: `${mock.origin}/v1/` } });
    await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO });
    expect(mock.requests.map((q) => q.path)).toEqual(['/v1/audio/transcriptions']);
  });

  it('otherwise /v1/models is asked once and the answer is remembered for ten minutes', async () => {
    const r = rig({ enabled: true, stt: { baseUrl: mock.origin } });
    await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO });
    await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO });
    expect(mock.requests.map((q) => q.path)).toEqual(['/v1/models', '/v1/audio/transcriptions', '/v1/audio/transcriptions']);
    r.clock.now += PROBE_TTL_MS + 1;
    await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO });
    expect(mock.requests.filter((q) => q.path === '/v1/models')).toHaveLength(2);
  });

  it('a server with no /v1/models is the simple kind', async () => {
    mock.flavor('simple');
    const r = rig({ enabled: true, stt: { baseUrl: mock.origin }, tts: { baseUrl: mock.origin } });
    expect(await r.service.transcribe({ mime: 'audio/ogg', bytes: AUDIO })).toEqual({ ok: true, text: MOCK_TRANSCRIPT });
    expect(mock.requests.map((q) => q.path)).toEqual(['/v1/models', '/transcribe']);
    expect(mock.requests[1]?.fields).toEqual({ task: 'transcribe' });
  });

  it('a probe that cannot connect is not remembered', async () => {
    const dead = await startMockVoice();
    const origin = dead.origin;
    await dead.close();
    const r = rig({ enabled: true, stt: { baseUrl: origin } });
    expect(await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO })).toEqual({ ok: false, message: VOICE_COPY.unreachable });
    expect(await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO })).toEqual({ ok: false, message: VOICE_COPY.unreachable });
    // Two probes and two real requests: nothing was cached from the failure.
    expect(r.plain).toHaveLength(4);
  });
});

describe('voice: what is sent', () => {
  it('speech to text, OpenAI kind: one multipart POST with the file and the model', async () => {
    const r = rig({ enabled: true, stt: { baseUrl: mock.origin, flavor: 'openai', model: 'small-en' } });
    await r.service.transcribe({ mime: 'audio/webm;codecs=opus', bytes: AUDIO });
    const sent = mock.requests[0];
    expect(sent?.fields).toEqual({ model: 'small-en', response_format: 'json' });
    expect(sent?.file?.name).toBe('voice.webm');
    expect(sent?.file?.mime).toBe('audio/webm');
    expect([...(sent?.file?.bytes ?? [])]).toEqual([...AUDIO]);
  });

  it('text to speech, OpenAI kind: JSON with model, input and voice; the simple kind: the text alone', async () => {
    const a = rig({ enabled: true, tts: { baseUrl: mock.origin, flavor: 'openai', voice: 'nova' } });
    const spoken = await a.service.speak({ text: '**Hello** there. See https://example.com/x now.' });
    // One sentence per request: the first one here, and word that another follows.
    expect(spoken).toMatchObject({ ok: true, mime: 'audio/wav', more: true });
    if (spoken.ok) expect(Buffer.from(spoken.audio).equals(tinyWav())).toBe(true);
    expect(mock.requests[0]?.json).toEqual({ model: 'tts-1', input: 'Hello there.', voice: 'nova', response_format: 'wav' });
    const second = await a.service.speak({ text: '**Hello** there. See https://example.com/x now.', part: 1 });
    expect(second).toMatchObject({ ok: true });
    expect(second).not.toHaveProperty('more');
    expect(mock.requests[1]?.json).toMatchObject({ input: 'See now.' });
    expect(await a.service.speak({ text: '**Hello** there. See https://example.com/x now.', part: 2 })).toEqual({ ok: false, message: VOICE_COPY.noText });
    expect(await a.service.speak({ text: 'Hello.', part: -1 })).toEqual({ ok: false, message: VOICE_COPY.noText });
    expect(mock.requests).toHaveLength(2);
    const b = rig({ enabled: true, tts: { baseUrl: mock.origin, flavor: 'simple' } });
    const only = await b.service.speak({ text: 'Good morning.' });
    expect(only).not.toHaveProperty('more');
    expect(mock.requests[2]?.json).toEqual({ text: 'Good morning.' });
  });

  it('a long reply is made a sentence at a time, each within the time limit that the whole of it would not meet', async () => {
    // A speech program that needs 60 ms for every sentence, and a limit of 250 ms per request.
    mock.speechTimePerSentence(60);
    const r = rig({ enabled: true, tts: { baseUrl: mock.origin, flavor: 'simple' } }, { timeoutsMs: { tts: 250 } });
    const reply = Array.from({ length: 8 }, (_, i) => `This is sentence number ${String(i + 1)} of the reply.`).join(' ');
    expect(speechParts(reply)).toHaveLength(8);
    const sent: string[] = [];
    let part = 0;
    for (;;) {
      const spoken = await r.service.speak({ text: reply, part });
      if (!spoken.ok) throw new Error(`sentence ${String(part + 1)}: ${spoken.message}`);
      sent.push(String((mock.requests.at(-1)?.json as { text?: unknown } | undefined)?.text));
      if (spoken.more !== true) break;
      part += 1;
    }
    // Eight requests, one sentence each, in order; all of it in one request would have taken 480 ms and been cut off.
    expect(sent).toEqual(speechParts(reply));
    expect(mock.requests).toHaveLength(8);
    // The limit still holds for a single request that is too slow.
    mock.speechTimePerSentence(400);
    expect(await r.service.speak({ text: 'One slow sentence.' })).toEqual({ ok: false, message: VOICE_COPY.ttsTimedOut });
    mock.speechTimePerSentence(0);
  });

  it('a server that answers with the words alone is understood', async () => {
    mock.plainText(true);
    mock.transcript('  just words  ');
    const r = rig({ enabled: true, stt: { baseUrl: mock.origin, flavor: 'simple' } });
    expect(await r.service.transcribe({ mime: 'audio/wav', bytes: AUDIO })).toEqual({ ok: true, text: 'just words' });
  });

  it('a transcript is cleaned of control characters and cut to a sane length', async () => {
    mock.transcript(`hi\u0000\u001b[31m there ${'x'.repeat(30_000)}`);
    const r = rig({ enabled: true, stt: { baseUrl: mock.origin, flavor: 'simple' } });
    const out = await r.service.transcribe({ mime: 'audio/wav', bytes: AUDIO });
    expect(out.ok && out.text.startsWith('hi[31m there')).toBe(true);
    expect(out.ok && out.text.length).toBe(20_000);
  });

  it('at most twenty sentences are spoken, and markdown is not read out', () => {
    const many = Array.from({ length: 30 }, (_, i) => `Sentence ${String(i)}.`).join(' ');
    expect(splitSentences(many)).toHaveLength(MAX_TTS_PARTS);
    expect(speechParts(many)).toHaveLength(MAX_TTS_PARTS);
    expect(speechParts(many).at(-1)).toBe('Sentence 19.');
    expect(speechParts('```\ncode only\n```')).toEqual([]);
    expect(splitSentences('no stop')).toEqual(['no stop']);
    expect(cleanForSpeech('# Title\n\n- one\n- `two`\n\n```js\nsecret()\n```\n[link](https://x.example)')).toBe('Title\none\ntwo\n\nlink');
    expect(audioExtension('audio/mp4')).toBe('m4a');
    expect(audioExtension('audio/x-unknown')).toBe('wav');
  });

  it('the multipart body is well formed', () => {
    const { contentType, body } = multipartBody({ a: '1' }, { name: 'voice.wav', mime: 'audio/wav', bytes: new Uint8Array([9, 9]) });
    const boundary = /boundary=(.+)$/.exec(contentType)?.[1] ?? '';
    const text = Buffer.from(body).toString('latin1');
    expect(text.startsWith(`--${boundary}\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n`)).toBe(true);
    expect(text.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true);
    expect(silentWav().byteLength).toBe(44 + 16000);
  });
});

describe('voice: keys', () => {
  it('a server on this computer with no key is asked directly, with no Authorization header', async () => {
    const r = rig({ enabled: true, stt: { baseUrl: mock.origin, flavor: 'openai' } });
    await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO });
    expect(r.brokered).toEqual([]);
    expect(r.plain).toHaveLength(1);
    expect(mock.requests[0]?.headers.authorization).toBeUndefined();
  });

  it('a saved key travels only as a stand-in through the broker, including the probe', async () => {
    mock.expectKey(REAL_KEY);
    const r = rig({ enabled: true, stt: { baseUrl: mock.origin }, tts: { baseUrl: mock.origin } }, { key: HANDLE });
    expect(await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO })).toEqual({ ok: true, text: MOCK_TRANSCRIPT });
    expect((await r.service.speak({ text: 'Hello.' })).ok).toBe(true);
    expect(r.plain).toEqual([]);
    expect(r.brokered.map((b) => new URL(b.url).pathname)).toEqual(['/v1/models', '/v1/audio/transcriptions', '/v1/audio/speech']);
    for (const b of r.brokered) {
      expect(new URL(b.url).origin).toBe(mock.origin);
      expect(isBrokerHandle(b.headers.authorization?.replace('Bearer ', ''))).toBe(true);
    }
    // The service itself never held the real key.
    expect(JSON.stringify([r.brokered, r.audits, r.logs])).not.toContain(REAL_KEY);
  });

  it('an online service without a key is refused before anything is sent', async () => {
    const r = rig({ enabled: true, stt: { baseUrl: 'https://speech.example.com/v1' }, tts: { baseUrl: 'https://speech.example.com/v1' } });
    expect(await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO })).toEqual({ ok: false, message: VOICE_COPY.needsKey });
    expect(await r.service.speak({ text: 'Hello.' })).toEqual({ ok: false, message: VOICE_COPY.needsKey });
    expect([...r.plain, ...r.brokered]).toEqual([]);
  });

  it('something that is not a stand-in is never put on a request', async () => {
    const r = rig({ enabled: true, stt: { baseUrl: mock.origin, flavor: 'openai' } }, { key: REAL_KEY });
    expect(await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO })).toMatchObject({ ok: false });
    expect(mock.requests).toEqual([]);
    expect(JSON.stringify(r.logs)).not.toContain(REAL_KEY);
  });

  it("the chat provider's key and address are never borrowed for voice (not ported from the earlier project)", async () => {
    // A chat provider at the very same origin, with a key: the earlier project would have reused both.
    const chat = { providers: [{ id: 'openai', label: 'Chat', local: false, adapter: 'openai-chat', baseUrl: `${mock.origin}/v1`, auth: 'bearer' }] };
    const noAddress = rig({ enabled: true }, { chat });
    expect(noAddress.service.status()).toEqual({ stt: false, tts: false, micAllowed: true });
    expect(await noAddress.service.transcribe({ mime: 'audio/webm', bytes: AUDIO })).toEqual({ ok: false, message: VOICE_COPY.sttNotSetUp });
    expect(await noAddress.service.speak({ text: 'Hello.' })).toEqual({ ok: false, message: VOICE_COPY.ttsNotSetUp });
    mock.expectKey(REAL_KEY);
    const sameOrigin = rig({ enabled: true, stt: { baseUrl: `${mock.origin}/v1` } }, { chat });
    expect(await sameOrigin.service.transcribe({ mime: 'audio/webm', bytes: AUDIO })).toEqual({ ok: false, message: VOICE_COPY.keyRefused });
    expect(mock.requests[0]?.headers.authorization).toBeUndefined();
    expect(sameOrigin.brokered).toEqual([]);
  });
});

describe('voice: limits and failures are plain sentences', () => {
  it('off, not set up, empty, too long', async () => {
    const off = rig({ enabled: false, stt: { baseUrl: mock.origin }, tts: { baseUrl: mock.origin } });
    expect(off.service.status()).toEqual({ stt: false, tts: false, micAllowed: false });
    expect(await off.service.transcribe({ mime: 'audio/webm', bytes: AUDIO })).toEqual({ ok: false, message: VOICE_COPY.off });
    expect(await off.service.speak({ text: 'x' })).toEqual({ ok: false, message: VOICE_COPY.off });
    const on = rig({ enabled: true, stt: { baseUrl: mock.origin, flavor: 'simple' }, tts: { baseUrl: mock.origin, flavor: 'simple' } });
    expect(on.service.status()).toEqual({ stt: true, tts: true, micAllowed: true });
    expect(await on.service.transcribe({ mime: 'audio/webm', bytes: new Uint8Array(0) })).toEqual({ ok: false, message: VOICE_COPY.noAudio });
    expect(await on.service.transcribe({ mime: 'audio/webm', bytes: new Uint8Array(MAX_VOICE_AUDIO_BYTES + 1) })).toEqual({ ok: false, message: VOICE_COPY.tooLong });
    expect(await on.service.speak({ text: 'x'.repeat(MAX_TTS_CHARS + 1) })).toEqual({ ok: false, message: VOICE_COPY.textTooLong });
    expect(await on.service.speak({ text: '```\ncode only\n```' })).toEqual({ ok: false, message: VOICE_COPY.noText });
    expect(mock.requests).toEqual([]);
  });

  it('a refused key, a server error, an empty transcript and a reply that is not sound', async () => {
    mock.expectKey('something-else');
    const r = rig({ enabled: true, stt: { baseUrl: mock.origin, flavor: 'simple' }, tts: { baseUrl: mock.origin, flavor: 'simple' } });
    expect(await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO })).toEqual({ ok: false, message: VOICE_COPY.keyRefused });
    mock.expectKey(undefined);
    mock.failNext(500);
    const failed = await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO });
    expect(failed).toEqual({ ok: false, message: 'The speech service reported a problem (code 500).' });
    // The far side's own error text is not passed on.
    expect(JSON.stringify(failed)).not.toContain('scripted');
    mock.transcript('   ');
    expect(await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO })).toEqual({ ok: false, message: VOICE_COPY.heardNothing });
    mock.speech(new Uint8Array(10));
    expect(await r.service.speak({ text: 'Hello.' })).toEqual({ ok: false, message: VOICE_COPY.badAudio });
    mock.speech(tinyWav(), 'text/html');
    expect(await r.service.speak({ text: 'Hello.' })).toMatchObject({ ok: true, mime: 'audio/wav' });
  });

  it('a server that never answers is given up on, and a stop is honoured', async () => {
    mock.hang(true);
    const r = rig({ enabled: true, stt: { baseUrl: mock.origin, flavor: 'simple' }, tts: { baseUrl: mock.origin, flavor: 'simple' } }, { timeoutsMs: { stt: 80, tts: 80, probe: 50 } });
    expect(await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO })).toEqual({ ok: false, message: VOICE_COPY.sttTimedOut });
    expect(await r.service.speak({ text: 'Hello.' })).toEqual({ ok: false, message: VOICE_COPY.ttsTimedOut });
    const stop = new AbortController();
    const slow = rig({ enabled: true, tts: { baseUrl: mock.origin, flavor: 'simple' } });
    const pending = slow.service.speak({ text: 'Hello.' }, stop.signal);
    setTimeout(() => stop.abort(), 30);
    expect(await pending).toEqual({ ok: false, message: VOICE_COPY.cancelled });
  });

  it('what is recorded says where and how much, never the sound or the words', async () => {
    mock.transcript('the secret words');
    const r = rig({ enabled: true, stt: { baseUrl: `${mock.origin}/transcribe` }, tts: { baseUrl: `${mock.origin}/tts` } });
    await r.service.transcribe({ mime: 'audio/webm', bytes: AUDIO });
    await r.service.speak({ text: 'Read this private note.' });
    expect(r.audits).toEqual([
      { action: 'transcribe', status: 'ok', resource: mock.origin, detail: '8 bytes' },
      { action: 'speak', status: 'ok', resource: mock.origin, detail: '23 characters' },
    ]);
    expect(JSON.stringify([r.audits, r.logs])).not.toMatch(/secret words|private note/);
  });

  it('Test makes one real call to each half', async () => {
    mock.transcript('');
    const r = rig({ enabled: true, stt: { baseUrl: mock.origin, flavor: 'openai' }, tts: { baseUrl: mock.origin, flavor: 'openai' } });
    // Silence was sent; "no words" is the right answer to it.
    expect(await r.service.test('stt')).toEqual({ ok: true, message: 'The speech service answered.' });
    expect(await r.service.test('tts')).toEqual({ ok: true, message: 'The speech service sent back sound.' });
    expect(mock.requests.map((q) => q.path)).toEqual(['/v1/audio/transcriptions', '/v1/audio/speech']);
    expect(mock.requests[0]?.file?.mime).toBe('audio/wav');
    mock.failNext(503);
    expect(await r.service.test('tts')).toMatchObject({ ok: false });
    const none = rig({ enabled: true });
    expect(await none.service.test('stt')).toEqual({ ok: false, message: VOICE_COPY.sttNotSetUp });
  });

  it('the service keeps no file: nothing in it touches the disk', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('../../../src/agent-host/voice/service.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/node:fs|writeFile|createWriteStream|appendFile/);
  });
});
