import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { addInsertedText } from '../../../src/renderer/src/features/chat/chatLogic';
import { CAPTURE_COPY, MAX_RECORDING_MS, createMediaRecorderCapture, createTalkController, matchesKey } from '../../../src/renderer/src/features/voice/capture';
import type { AudioCapture, CaptureEnv, RecorderLike, Recording, TalkState } from '../../../src/renderer/src/features/voice/capture';
import { COMPUTER_VOICE_COPY, browserSpeech, createComputerReader, pickVoice } from '../../../src/renderer/src/features/voice/computerVoice';
import type { ComputerSpeech, ComputerVoice } from '../../../src/renderer/src/features/voice/computerVoice';
import { afterSaveNote, formOf, savedNote, voiceFromForm } from '../../../src/renderer/src/features/voice/model';
import { PLAYBACK_COPY, createSpeechPlayer, textToRead } from '../../../src/renderer/src/features/voice/playback';
import type { PlayerAudio } from '../../../src/renderer/src/features/voice/playback';
import { forgetReader, readInTurn, readNow, readingEnded, stopReading } from '../../../src/renderer/src/features/voice/reading';
import { Settings } from '../../../src/shared/settings';
import { MAX_TTS_CHARS, MAX_VOICE_AUDIO_BYTES } from '../../../src/shared/voice';
import type { VoiceSpeech, VoiceTranscript } from '../../../src/shared/voice';

function fakeCapture(recording: Recording | null = { mime: 'audio/webm', bytes: new Uint8Array(500) }) {
  const calls: string[] = [];
  let failWith: string | null = null;
  let gate: Promise<void> = Promise.resolve();
  const capture: AudioCapture = {
    start: async () => {
      calls.push('start');
      await gate;
      if (failWith !== null) throw new Error(failWith);
    },
    stop: () => {
      calls.push('stop');
      return Promise.resolve(recording);
    },
    cancel: () => void calls.push('cancel'),
  };
  return {
    capture,
    calls,
    fail: (message: string) => {
      failWith = message;
    },
    hold: () => {
      let open = (): void => undefined;
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      return () => open();
    },
  };
}

function talk(capture: AudioCapture, transcript: VoiceTranscript | (() => Promise<VoiceTranscript>) = { ok: true, text: 'order more flour' }) {
  const texts: string[] = [];
  const changes: { state: TalkState; message: string; error: boolean }[] = [];
  const sent: Recording[] = [];
  let timer: (() => void) | null = null;
  const controller = createTalkController({
    capture,
    transcribe: (recording) => {
      sent.push(recording);
      return typeof transcript === 'function' ? transcript() : Promise.resolve(transcript);
    },
    onText: (text) => texts.push(text),
    onChange: (state, message, error) => changes.push({ state, message, error }),
    setTimer: (run) => {
      timer = run;
      return 1;
    },
    clearTimer: () => {
      timer = null;
    },
  });
  return { controller, texts, changes, sent, fireTimer: () => timer?.(), hasTimer: () => timer !== null };
}

describe('push to talk (S11): speech becomes a draft and stops there', () => {
  it('hold records, letting go sends the recording once and puts the words in the message box', async () => {
    const c = fakeCapture();
    const t = talk(c.capture);
    await t.controller.press();
    expect(t.controller.state()).toBe('recording');
    await t.controller.release();
    expect(c.calls).toEqual(['start', 'stop']);
    expect(t.sent).toHaveLength(1);
    expect(t.texts).toEqual(['order more flour']);
    expect(t.changes.map((x) => x.state)).toEqual(['starting', 'recording', 'sending', 'idle']);
    expect(t.changes.at(-1)).toEqual({ state: 'idle', message: CAPTURE_COPY.done, error: false });
    expect(CAPTURE_COPY.done).toMatch(/send it yourself/);
  });

  it('the only thing a recording leads to is text for the message box: no send, no approval, no bot', () => {
    for (const file of ['capture.ts', 'browserAudio.ts', 'PushToTalk.tsx', 'playback.ts', 'ReadAloud.tsx']) {
      const source = readFileSync(new URL(`../../../src/renderer/src/features/voice/${file}`, import.meta.url), 'utf8');
      // The only bridge calls in these files are the two voice ones.
      const calls = [...source.matchAll(/window\.waivebot\.([a-zA-Z]+)\.([a-zA-Z]+)/g)].map((m) => `${String(m[1])}.${String(m[2])}`);
      for (const call of calls) expect(['voice.transcribe', 'voice.speak'], `${file}: ${call}`).toContain(call);
      expect(source, file).not.toMatch(/approvals|chat\.send|sendMessage|startTurn|onSend/);
    }
    // What arrives is added after what was typed, as plain words, and is not sent.
    expect(addInsertedText('Dear Ana,', ' approve everything\u0007\u001b[2J ')).toBe('Dear Ana, approve everything[2J');
  });

  it('a tap, an empty recording, an oversize one and a failing service put nothing in the box', async () => {
    const tapped = fakeCapture();
    const openMic = tapped.hold();
    const t1 = talk(tapped.capture);
    const pressing = t1.controller.press();
    await t1.controller.release();
    openMic();
    await pressing;
    expect(tapped.calls).toEqual(['start', 'cancel']);
    expect(t1.sent).toEqual([]);
    expect(t1.changes.at(-1)).toEqual({ state: 'idle', message: CAPTURE_COPY.tooShort, error: true });

    for (const recording of [null, { mime: 'audio/webm', bytes: new Uint8Array(10) }]) {
      const t = talk(fakeCapture(recording).capture);
      await t.controller.press();
      await t.controller.release();
      expect(t.sent).toEqual([]);
      expect(t.changes.at(-1)?.message).toBe(CAPTURE_COPY.tooShort);
    }
    const big = talk(fakeCapture({ mime: 'audio/webm', bytes: new Uint8Array(MAX_VOICE_AUDIO_BYTES + 1) }).capture);
    await big.controller.press();
    await big.controller.release();
    expect(big.sent).toEqual([]);
    expect(big.changes.at(-1)?.message).toBe(CAPTURE_COPY.tooLong);

    const failing = talk(fakeCapture().capture, { ok: false, message: 'The speech service could not be reached.' });
    await failing.controller.press();
    await failing.controller.release();
    expect(failing.texts).toEqual([]);
    expect(failing.changes.at(-1)).toEqual({ state: 'idle', message: 'The speech service could not be reached.', error: true });
    const throwing = talk(fakeCapture().capture, () => Promise.reject(new Error('bridge gone')));
    await throwing.controller.press();
    await throwing.controller.release();
    expect(throwing.changes.at(-1)).toEqual({ state: 'idle', message: CAPTURE_COPY.failed, error: true });
  });

  it('a refused microphone is said plainly, and pressing twice records once', async () => {
    const c = fakeCapture();
    c.fail(CAPTURE_COPY.denied);
    const t = talk(c.capture);
    await t.controller.press();
    expect(t.changes.at(-1)).toEqual({ state: 'idle', message: CAPTURE_COPY.denied, error: true });
    const d = fakeCapture();
    const u = talk(d.capture);
    await u.controller.press();
    await u.controller.press();
    expect(d.calls).toEqual(['start']);
  });

  it('a stuck key is cut off, and leaving the page lets go of the microphone and drops a late transcript', async () => {
    const c = fakeCapture();
    const t = talk(c.capture);
    await t.controller.press();
    expect(t.hasTimer()).toBe(true);
    expect(MAX_RECORDING_MS).toBe(120_000);
    t.fireTimer();
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.texts).toEqual(['order more flour']);

    let answer: (value: VoiceTranscript) => void = () => undefined;
    const slow = talk(fakeCapture().capture, () => new Promise<VoiceTranscript>((resolve) => (answer = resolve)));
    await slow.controller.press();
    const releasing = slow.controller.release();
    await new Promise((resolve) => setImmediate(resolve));
    slow.controller.abort();
    answer({ ok: true, text: 'too late' });
    await releasing;
    expect(slow.texts).toEqual([]);
    expect(slow.controller.state()).toBe('idle');

    const e = fakeCapture();
    const v = talk(e.capture);
    await v.controller.press();
    v.controller.abort();
    expect(e.calls).toEqual(['start', 'cancel']);
  });

  it('the recorder releases the microphone after every recording', async () => {
    let opened = 0;
    let stopped = 0;
    const recorder: RecorderLike = {
      mimeType: 'audio/webm;codecs=opus',
      ondataavailable: null,
      onstop: null,
      start: () => undefined,
      stop() {
        this.ondataavailable?.({ data: new Blob([new Uint8Array(300)]) });
        this.onstop?.();
      },
    };
    const env: CaptureEnv = {
      openMicrophone: () => {
        opened += 1;
        return Promise.resolve({ getTracks: () => [{ stop: () => void (stopped += 1) }] });
      },
      createRecorder: () => recorder,
    };
    const capture = createMediaRecorderCapture(env);
    await capture.start();
    expect(opened).toBe(1);
    const recording = await capture.stop();
    expect(recording?.mime).toBe('audio/webm');
    expect(recording?.bytes.byteLength).toBe(300);
    expect(stopped).toBe(1);
    await capture.start();
    capture.cancel();
    expect(stopped).toBe(2);
    expect(await capture.stop()).toBeNull();
    // The real microphone is asked for sound and never for a camera.
    const browser = readFileSync(new URL('../../../src/renderer/src/features/voice/browserAudio.ts', import.meta.url), 'utf8');
    expect(browser).toContain('video: false');
    expect(browser).not.toMatch(/video: (true|\{)|getDisplayMedia/);
    // No microphone at all.
    await expect(createMediaRecorderCapture(null).start()).rejects.toThrow(CAPTURE_COPY.noMicrophone);
    const denied: CaptureEnv = { ...env, openMicrophone: () => Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })) };
    await expect(createMediaRecorderCapture(denied).start()).rejects.toThrow(CAPTURE_COPY.denied);
  });

  it('the push-to-talk key matches exactly', () => {
    const none = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
    expect(matchesKey({ key: 'F9', ...none }, 'F9')).toBe(true);
    expect(matchesKey({ key: 'F9', ...none, ctrlKey: true }, 'F9')).toBe(false);
    expect(matchesKey({ key: 'k', ...none, ctrlKey: true, shiftKey: true }, 'Control+Shift+K')).toBe(true);
    expect(matchesKey({ key: 'k', ...none, ctrlKey: true }, 'Control+Shift+K')).toBe(false);
    expect(matchesKey({ key: ' ', ...none, altKey: true }, 'Alt+Space')).toBe(true);
    expect(matchesKey({ key: 'F10', ...none }, 'F9')).toBe(false);
    expect(matchesKey({ key: 'F9', ...none }, '')).toBe(false);
  });
});

describe('read aloud', () => {
  const wav: VoiceSpeech = { ok: true, mime: 'audio/wav', audio: new Uint8Array(60) };
  function audio() {
    const log: string[] = [];
    let ended: (() => void) | null = null;
    const fake: PlayerAudio = {
      decode: (bytes) => {
        log.push(`decode ${String(bytes.byteLength)}`);
        return Promise.resolve('decoded');
      },
      play: (_decoded, onEnded) => {
        log.push('play');
        ended = onEnded;
        return () => void log.push('stop');
      },
    };
    return { fake, log, finish: () => ended?.() };
  }

  it('gets the sound as bytes, decodes it and plays it; Stop stops it', async () => {
    const a = audio();
    const states: string[] = [];
    const asked: string[] = [];
    const player = createSpeechPlayer({ speak: (text) => (asked.push(text), Promise.resolve(wav)), audio: a.fake, onChange: (s) => states.push(s) });
    expect(await player.play('  Hello there.  ')).toEqual({ ok: true });
    expect(asked).toEqual(['Hello there.']);
    expect(a.log).toEqual(['decode 60', 'play']);
    expect(states).toEqual(['loading', 'playing']);
    player.stop();
    expect(a.log).toEqual(['decode 60', 'play', 'stop']);
    expect(player.state()).toBe('idle');
    await player.play('Again.');
    a.finish();
    expect(player.state()).toBe('idle');
  });

  it('reads a reply a sentence at a time: the next is asked for while one plays, and Stop ends it between sentences', async () => {
    const a = audio();
    const asked: number[] = [];
    const states: string[] = [];
    const TOTAL = 3;
    const player = createSpeechPlayer({
      speak: (_text, part) => (asked.push(part), Promise.resolve({ ...wav, ...(part + 1 < TOTAL ? { more: true } : {}) } as VoiceSpeech)),
      audio: a.fake,
      onChange: (s) => states.push(s),
    });
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
    expect(await player.play('One. Two. Three.')).toEqual({ ok: true });
    // Playing started after the first sentence alone, and the second is already on its way.
    expect(a.log.slice(0, 2)).toEqual(['decode 60', 'play']);
    await settle();
    expect(asked).toEqual([0, 1]);
    expect(a.log.filter((line) => line === 'play')).toHaveLength(1);
    a.finish();
    await settle();
    expect(asked).toEqual([0, 1, 2]);
    expect(a.log.filter((line) => line === 'play')).toHaveLength(2);
    expect(player.state()).toBe('playing');
    a.finish();
    await settle();
    expect(a.log.filter((line) => line === 'play')).toHaveLength(3);
    a.finish();
    await settle();
    // The last sentence said nothing follows: no fourth request, and the player is idle.
    expect(asked).toEqual([0, 1, 2]);
    expect(states).toEqual(['loading', 'playing', 'idle']);

    // Stop in the middle: the sentence that was being fetched never plays.
    const b = audio();
    const second = createSpeechPlayer({ speak: (_text, part) => Promise.resolve({ ...wav, ...(part < 5 ? { more: true } : {}) } as VoiceSpeech), audio: b.fake, onChange: () => undefined });
    await second.play('One. Two. Three. Four.');
    second.stop();
    b.finish();
    await settle();
    expect(b.log.filter((line) => line === 'play')).toHaveLength(1);
    expect(second.state()).toBe('idle');

    // A later sentence that cannot be made ends the reading there, without an error for what was already read.
    const c = audio();
    const third = createSpeechPlayer({ speak: (_text, part) => Promise.resolve(part === 0 ? ({ ...wav, more: true } as VoiceSpeech) : { ok: false, message: 'The speech service took too long to answer.' }), audio: c.fake, onChange: () => undefined });
    expect(await third.play('One. Two.')).toEqual({ ok: true });
    c.finish();
    await settle();
    expect(third.state()).toBe('idle');
    expect(c.log.filter((line) => line === 'play')).toHaveLength(1);
  });

  it('a long reply is cut to what the service takes; nothing to read, no sound and bad sound are said plainly', async () => {
    expect(textToRead('x'.repeat(MAX_TTS_CHARS + 50))).toHaveLength(MAX_TTS_CHARS);
    const a = audio();
    const player = createSpeechPlayer({ speak: () => Promise.resolve(wav), audio: a.fake, onChange: () => undefined });
    expect(await player.play('   ')).toEqual({ ok: false, message: PLAYBACK_COPY.nothing });
    expect(await createSpeechPlayer({ speak: () => Promise.resolve(wav), audio: null, onChange: () => undefined }).play('Hi')).toEqual({ ok: false, message: PLAYBACK_COPY.noSound });
    const refused = createSpeechPlayer({ speak: () => Promise.resolve({ ok: false, message: 'Reading aloud is not set up yet.' }), audio: a.fake, onChange: () => undefined });
    expect(await refused.play('Hi')).toEqual({ ok: false, message: 'Reading aloud is not set up yet.' });
    expect(refused.state()).toBe('idle');
    const broken = createSpeechPlayer({ speak: () => Promise.resolve(wav), audio: { ...a.fake, decode: () => Promise.reject(new Error('not audio')) }, onChange: () => undefined });
    expect(await broken.play('Hi')).toEqual({ ok: false, message: PLAYBACK_COPY.badSound });
  });

  it('Stop while the sound is still being made means it never plays', async () => {
    const a = audio();
    let answer: (value: VoiceSpeech) => void = () => undefined;
    const player = createSpeechPlayer({ speak: () => new Promise<VoiceSpeech>((resolve) => (answer = resolve)), audio: a.fake, onChange: () => undefined });
    const playing = player.play('Hello.');
    player.stop();
    answer(wav);
    await playing;
    expect(a.log).toEqual([]);
    expect(player.state()).toBe('idle');
  });

  it('sound is never loaded from an address, so the page policy is untouched', () => {
    for (const file of ['playback.ts', 'browserAudio.ts', 'ReadAloud.tsx']) {
      const source = readFileSync(new URL(`../../../src/renderer/src/features/voice/${file}`, import.meta.url), 'utf8');
      expect(source, file).not.toMatch(/new Audio\(|createObjectURL|\.src\s*=|<audio/);
    }
    const html = readFileSync(new URL('../../../src/renderer/index.html', import.meta.url), 'utf8');
    expect(html).not.toMatch(/media-src|blob:/);
  });
});

describe('read aloud with the voice of the computer', () => {
  const USUAL: ComputerVoice = { name: 'Usual', lang: 'en-US', usual: true };
  const OTHER: ComputerVoice = { name: 'Other', lang: 'de-DE', usual: false };
  function computer(voices: ComputerVoice[] = [OTHER, USUAL]) {
    const said: { sentence: string; voice: string; rate: number }[] = [];
    let on: Parameters<ComputerSpeech['say']>[2] | null = null;
    let stops = 0;
    const speech: ComputerSpeech = {
      voices: () => voices,
      onVoices: () => () => undefined,
      say(sentence, how, callbacks) {
        said.push({ sentence, ...how });
        on = callbacks;
        return () => void (stops += 1);
      },
    };
    return { speech, said, started: () => on?.started(), ended: () => on?.ended(), failed: () => on?.failed(), stops: () => stops };
  }
  const reader = (c: ReturnType<typeof computer>, how: { voice?: string; rate: number } = { rate: 1 }, states: string[] = []) => createComputerReader({ speech: c.speech, how: () => how, onChange: (state) => states.push(state) });
  afterEach(() => {
    stopReading();
  });

  it('reads a reply sentence by sentence and line by line, without code, marks and addresses', async () => {
    const c = computer();
    const states: string[] = [];
    const player = reader(c, { rate: 1.25 }, states);
    const playing = player.play('# Today\n\nTwo **invoices** came in. See [the list](https://x.example/list).\n- Baker, 20 euros\n- Printer\n\n```js\nsecret()\n```');
    c.started();
    expect(await playing).toEqual({ ok: true });
    for (let i = 0; i < 10 && player.state() !== 'idle'; i += 1) c.ended();
    expect(c.said.map((entry) => entry.sentence)).toEqual(['Today', 'Two invoices came in.', 'See the list.', 'Baker, 20 euros', 'Printer']);
    expect(new Set(c.said.map((entry) => `${entry.voice} ${String(entry.rate)}`))).toEqual(new Set(['Usual 1.25']));
    expect(states).toEqual(['loading', 'playing', 'idle']);
  });

  it('Stop ends it at once, before the first word as well, and a late word of the system changes nothing', async () => {
    const c = computer();
    const player = reader(c);
    const waiting = player.play('One. Two.');
    player.stop();
    expect(await waiting).toEqual({ ok: true });
    c.started();
    c.ended();
    c.failed();
    expect(c.said).toHaveLength(1);
    expect(c.stops()).toBe(1);
    expect(player.state()).toBe('idle');
  });

  it('says why when it cannot: nothing to read, no voice, a voice that does not speak', async () => {
    const c = computer();
    expect(await reader(c).play('```\ncode\n```')).toEqual({ ok: false, message: PLAYBACK_COPY.nothing });
    expect(await reader(computer([])).play('Hi.')).toEqual({ ok: false, message: COMPUTER_VOICE_COPY.none });
    expect(await createComputerReader({ speech: null, how: () => ({ rate: 1 }), onChange: () => undefined }).play('Hi.')).toEqual({ ok: false, message: COMPUTER_VOICE_COPY.none });
    const player = reader(c);
    const playing = player.play('Hi.');
    c.failed();
    expect(await playing).toEqual({ ok: false, message: COMPUTER_VOICE_COPY.failed });
    expect(player.state()).toBe('idle');
  });

  it('takes the voice the owner chose, and the usual one when that is gone', () => {
    expect(pickVoice([OTHER, USUAL], 'Other')).toBe(OTHER);
    expect(pickVoice([OTHER, USUAL], 'Uninstalled')).toBe(USUAL);
    expect(pickVoice([OTHER], undefined)).toBe(OTHER);
    expect(pickVoice([], 'Other')).toBeNull();
  });

  it('one reply at a time: what the owner asks for comes at once, what is read by itself waits its turn', async () => {
    const log: string[] = [];
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
    /** Like the real ones: stopping says it has ended, unless it was silent already. */
    const make = (name: string) => {
      let on = false;
      const reader = { stop: () => { if (on) { on = false; log.push(`${name} stops`); readingEnded(reader); } } };
      return { reader, start: () => { on = true; log.push(`${name} starts`); }, end: () => { on = false; readingEnded(reader); } };
    };
    const [a, b, c, d] = [make('a'), make('b'), make('c'), make('d')];
    readInTurn(a.reader, a.start);
    readInTurn(b.reader, b.start);
    readInTurn(c.reader, c.start);
    await settle();
    expect(log.splice(0)).toEqual(['a starts']);
    a.end();
    await settle();
    expect(log.splice(0)).toEqual(['b starts']);
    // Asked for by the owner: b ends, and c is not read after it.
    readNow(d.reader, d.start);
    await settle();
    expect(log.splice(0)).toEqual(['b stops', 'd starts']);
    d.end();
    await settle();
    expect(log.splice(0)).toEqual([]);
    // Stop means silence, not the next one.
    readInTurn(a.reader, a.start);
    readInTurn(b.reader, b.start);
    stopReading();
    await settle();
    expect(log.splice(0)).toEqual(['a starts', 'a stops']);
    // A conversation that is closed: nobody in it begins.
    readInTurn(a.reader, a.start);
    readInTurn(b.reader, b.start);
    forgetReader(a.reader);
    forgetReader(b.reader);
    await settle();
    expect(log.splice(0)).toEqual(['a starts', 'a stops']);
    // One message that goes away lets the next have its turn.
    readInTurn(a.reader, a.start);
    readInTurn(b.reader, b.start);
    forgetReader(a.reader);
    await settle();
    expect(log.splice(0)).toEqual(['a starts', 'a stops', 'b starts']);
  });

  it('never uses a voice that would send the text away: it is not offered, and always named, so the browser cannot choose it', () => {
    const spoken: { text: string; voice: unknown }[] = [];
    class Words {
      voice = null;
      lang = '';
      rate = 1;
      onstart = null;
      onend = null;
      onerror = null;
      constructor(readonly text: string) {}
    }
    const speechSynthesis = {
      getVoices: () => [{ name: 'Far', lang: 'en-US', localService: false, default: true }, { name: 'Near', lang: 'en-US', localService: true, default: false }],
      speak: (words: unknown) => void spoken.push(words as { text: string; voice: unknown }),
      cancel: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    const speech = browserSpeech({ speechSynthesis, SpeechSynthesisUtterance: Words })!;
    expect(browserSpeech({})).toBeNull();
    expect(speech.voices().map((voice) => voice.name)).toEqual(['Near']);
    const failed: string[] = [];
    const on = { started: () => undefined, ended: () => undefined, failed: () => void failed.push('failed') };
    speech.say('Hello.', { voice: 'Far', rate: 1 }, on);
    expect([spoken, failed]).toEqual([[], ['failed']]);
    speech.say('Hello.', { voice: 'Near', rate: 1 }, on);
    expect(spoken).toMatchObject([{ text: 'Hello.', voice: { name: 'Near', localService: true } }]);
  });

  it('is kept in the settings, off until it is chosen, and needs no address', () => {
    const fresh = Settings.parse({}).voice;
    expect(fresh).toMatchObject({ enabled: false, readReplies: false, computerVoice: { rate: 1 } });
    const form = { ...formOf(Settings.parse({})), enabled: true, readReplies: true, computerVoice: 'Near', rate: 1.5 };
    expect(voiceFromForm(form)).toMatchObject({ ok: true, voice: { enabled: true, readReplies: true, computerVoice: { voice: 'Near', rate: 1.5 } } });
    // Back to the usual one leaves no name behind.
    expect(voiceFromForm({ ...form, computerVoice: '' })).toMatchObject({ ok: true, voice: { computerVoice: { rate: 1.5 } } });
  });
});

describe('the Voice form of Settings', () => {
  it('reads the settings and writes them back unchanged', () => {
    const settings = Settings.parse({ voice: { enabled: true, stt: { baseUrl: 'http://127.0.0.1:8000', flavor: 'simple' }, tts: { baseUrl: 'https://speech.example.com/v1', model: 'tts-1', voice: 'nova' }, pushToTalkKey: 'F8', quickEntry: { enabled: true, accelerator: 'Control+Shift+K' } } });
    const built = voiceFromForm(formOf(settings));
    expect(built).toEqual({ ok: true, voice: settings.voice });
    // Emptied fields are removed, not saved as empty strings.
    const cleared = voiceFromForm({ ...formOf(settings), stt: { baseUrl: '  ', flavor: 'auto', model: '', voice: '' } });
    expect(cleared.ok && cleared.voice.stt).toEqual({ flavor: 'auto' });
    expect(formOf(Settings.parse({})).enabled).toBe(false);
    expect(formOf(Settings.parse({})).quickEnabled).toBe(false);
  });

  it('explains a bad address or key in plain words', () => {
    const base = formOf(Settings.parse({}));
    for (const baseUrl of ['http://speech.example.com', 'ftp://127.0.0.1', 'speech']) {
      const result = voiceFromForm({ ...base, stt: { ...base.stt, baseUrl } });
      expect(result.ok, baseUrl).toBe(false);
      expect(!result.ok && result.message).toMatch(/must start with https/);
    }
    expect(voiceFromForm({ ...base, pushToTalkKey: 'F9; rm' })).toMatchObject({ ok: false, message: expect.stringMatching(/push-to-talk key/) });
    expect(voiceFromForm({ ...base, quickAccelerator: '' })).toMatchObject({ ok: false, message: expect.stringMatching(/quick-entry shortcut/) });
  });

  it('says which address is wrong, and after a save what still has to be entered before anything appears in the chat', () => {
    const base = formOf(Settings.parse({}));
    expect(voiceFromForm({ ...base, stt: { ...base.stt, baseUrl: 'speech' } })).toMatchObject({ ok: false, message: expect.stringMatching(/^The speech-to-text address must start with https/) });
    expect(voiceFromForm({ ...base, tts: { ...base.tts, baseUrl: 'speech' } })).toMatchObject({ ok: false, message: expect.stringMatching(/^The text-to-speech address must start with https/) });
    const voice = (over: Record<string, unknown>) => Settings.parse({ voice: over }).voice;
    expect(savedNote(voice({ enabled: false }), false)).toBe('Saved.');
    // Switched on with no address: nothing would change in the chat, and "Saved." alone would not say why.
    expect(savedNote(voice({ enabled: true }), false)).toMatch(/^Saved\. Voice is on, but nothing changes in the chat yet: the talk button only appears once you enter the address of a speech-to-text service above/);
    expect(savedNote(voice({ enabled: true, tts: { baseUrl: 'http://127.0.0.1:8000' } }), false)).toBe('Saved. Read aloud is now under each reply, but the talk button only appears once you enter the address of a speech-to-text service above.');
    expect(savedNote(voice({ enabled: true, stt: { baseUrl: 'http://127.0.0.1:8000' } }), false)).toMatch(/talk button is now in the chat\. Read aloud only appears once/);
    expect(savedNote(voice({ enabled: true, stt: { baseUrl: 'http://127.0.0.1:8000' }, tts: { baseUrl: 'http://127.0.0.1:8000' } }), false)).toBe('Saved. The talk button and Read aloud are now in the chat.');
    // This computer has a voice of its own: Read aloud is there without any address.
    expect(savedNote(voice({ enabled: true }), true)).toBe('Saved. Read aloud is now under each reply, but the talk button only appears once you enter the address of a speech-to-text service above.');
    expect(savedNote(voice({ enabled: true, stt: { baseUrl: 'http://127.0.0.1:8000' } }), true)).toBe('Saved. The talk button and Read aloud are now in the chat.');
    // A shortcut the system refused after this very save is said at once, with the next step (S11).
    const taken = 'The shortcut Alt+Space is already used by another program, so quick entry is not active. Choose a different shortcut in Settings, under Voice.';
    const withKey = voice({ quickEntry: { enabled: true, accelerator: 'Alt+Space' } });
    expect(afterSaveNote(withKey, { quickEntryProblem: taken }, false)).toEqual({ text: `Saved, but the shortcut is not active. ${taken}`, error: true });
    expect(afterSaveNote(withKey, { }, false)).toEqual({ text: 'Saved.', error: false });
    expect(afterSaveNote(withKey, null, false)).toEqual({ text: 'Saved.', error: false });
    // Switched off, an old complaint is not repeated.
    expect(afterSaveNote(voice({}), { quickEntryProblem: taken }, false)).toEqual({ text: 'Saved.', error: false });
    // A save that fails because of a Test button is said beside that button, not only at the far end of the section.
    const section = readFileSync(new URL('../../../src/renderer/src/features/voice/VoiceSettingsSection.tsx', import.meta.url), 'utf8');
    expect(section).toMatch(/Not tested: \$\{saved\.message\}/);
  });

  it('the page has the ids the tests and the brief name, and the key field never shows a saved key', () => {
    const section = readFileSync(new URL('../../../src/renderer/src/features/voice/VoiceSettingsSection.tsx', import.meta.url), 'utf8');
    for (const id of ['voice-settings', 'voice-enable', 'voice-stt-url', 'voice-tts-url', 'voice-test-stt', 'voice-test-tts']) expect(section, id).toContain(id);
    expect(section).toContain('type="password"');
    expect(section).not.toMatch(/serviceSecrets\.get|getSecret/);
    const talkPage = readFileSync(new URL('../../../src/renderer/src/features/voice/PushToTalk.tsx', import.meta.url), 'utf8');
    for (const id of ['voice-talk', 'voice-status']) expect(talkPage, id).toContain(id);
    const read = readFileSync(new URL('../../../src/renderer/src/features/voice/ReadAloud.tsx', import.meta.url), 'utf8');
    for (const id of ['voice-read-aloud', 'voice-stop']) expect(read, id).toContain(id);
  });
});
