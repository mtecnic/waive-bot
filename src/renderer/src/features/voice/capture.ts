import { MAX_VOICE_AUDIO_BYTES } from '../../../../shared/voice';
import type { VoiceTranscript } from '../../../../shared/voice';

/**
 * Recording for push-to-talk, behind a small interface so the logic around
 * it can be tested without a microphone.
 *
 * The microphone is opened when the owner starts holding and released the
 * moment they let go: between recordings the app holds no microphone at
 * all. The sound lives in memory for one request and is then dropped; it is
 * never written anywhere.
 *
 * NOT VERIFIED HERE: `createMediaRecorderCapture` needs a real microphone
 * and has not been run in this container. `createTalkController` is tested
 * with a scripted capture.
 */
export interface Recording {
  mime: string;
  bytes: Uint8Array;
}

export interface AudioCapture {
  /** Asks for the microphone and starts recording. Rejects with a plain sentence when it cannot. */
  start(): Promise<void>;
  /** Stops, releases the microphone and hands over what was recorded. Null when nothing was. */
  stop(): Promise<Recording | null>;
  /** Stops and throws the recording away. */
  cancel(): void;
}

export const CAPTURE_COPY = {
  noMicrophone: 'This computer has no microphone the app can use.',
  denied: 'The app was not allowed to use the microphone. Check that voice is switched on in Settings and that your system lets this app use the microphone.',
  failed: 'The recording did not work. Try again.',
  tooLong: 'That was too long for one recording. Try a shorter one.',
  tooShort: 'That was too short to hear anything. Hold the button while you talk.',
  holding: 'Listening… let go when you are done.',
  sending: 'Turning what you said into text…',
  done: 'What you said is in the message box. Read it, then send it yourself.',
  idle: 'Hold to talk. Nothing is sent until you send it.',
} as const;

/**
 * The parts of the browser that are used, described by shape so a test can
 * stand in for them (and so this file needs nothing of the browser to be read).
 */
export interface StreamLike {
  getTracks(): { stop(): void }[];
}
export interface RecorderLike {
  readonly mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  start(timesliceMs?: number): void;
  stop(): void;
}
export interface CaptureEnv {
  /** Sound only: there is no way to ask for a camera through this. */
  openMicrophone(): Promise<StreamLike>;
  createRecorder(stream: StreamLike): RecorderLike;
}

export function createMediaRecorderCapture(env: CaptureEnv | null): AudioCapture {
  let stream: StreamLike | null = null;
  let recorder: RecorderLike | null = null;
  let chunks: Blob[] = [];

  const release = (): void => {
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = null;
    recorder = null;
  };

  return {
    async start() {
      if (env === null) throw new Error(CAPTURE_COPY.noMicrophone);
      release();
      chunks = [];
      try {
        stream = await env.openMicrophone();
      } catch (err) {
        const name = err instanceof Error ? err.name : '';
        throw new Error(name === 'NotFoundError' || name === 'OverconstrainedError' ? CAPTURE_COPY.noMicrophone : CAPTURE_COPY.denied, { cause: err });
      }
      try {
        recorder = env.createRecorder(stream);
        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) chunks.push(event.data);
        };
        recorder.start(250);
      } catch {
        release();
        throw new Error(CAPTURE_COPY.failed);
      }
    },
    stop() {
      const current = recorder;
      if (current === null) {
        release();
        return Promise.resolve(null);
      }
      return new Promise<Recording | null>((resolve) => {
        const finish = async (): Promise<void> => {
          const mime = (current.mimeType || 'audio/webm').split(';')[0] ?? 'audio/webm';
          const parts = chunks;
          chunks = [];
          release();
          try {
            const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
            resolve(bytes.byteLength > 0 ? { mime, bytes } : null);
          } catch {
            resolve(null);
          }
        };
        current.onstop = () => void finish();
        try {
          current.stop();
        } catch {
          void finish();
        }
      });
    },
    cancel() {
      const current = recorder;
      chunks = [];
      if (current !== null) {
        current.ondataavailable = null;
        current.onstop = null;
        try {
          current.stop();
        } catch {
          // Already stopped.
        }
      }
      release();
    },
  };
}

export type TalkState = 'idle' | 'starting' | 'recording' | 'sending';

export interface TalkControllerDeps {
  capture: AudioCapture;
  transcribe(recording: Recording): Promise<VoiceTranscript>;
  /** The words, for the message box. This is the only thing a recording can lead to. */
  onText(text: string): void;
  onChange(state: TalkState, message: string, isError: boolean): void;
  /** A recording is cut off after this long, so a stuck key cannot record for ever. */
  maxMs?: number;
  setTimer?(run: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

export interface TalkController {
  state(): TalkState;
  /** The owner started holding. */
  press(): Promise<void>;
  /** The owner let go. */
  release(): Promise<void>;
  /** The page is going away, or the conversation can no longer be written to. */
  abort(): void;
}

export const MAX_RECORDING_MS = 2 * 60 * 1000;
/** Smaller than this is a tap, not speech. */
export const MIN_RECORDING_BYTES = 200;

export function createTalkController(deps: TalkControllerDeps): TalkController {
  const setTimer = deps.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let state: TalkState = 'idle';
  let watchdog: unknown = null;
  /** Let go while the microphone was still being opened. */
  let releasedEarly = false;
  let generation = 0;

  const set = (next: TalkState, message: string, isError = false): void => {
    state = next;
    deps.onChange(next, message, isError);
  };

  const stopWatchdog = (): void => {
    if (watchdog !== null) clearTimer(watchdog);
    watchdog = null;
  };

  const release = async (): Promise<void> => {
    if (state === 'starting') {
      releasedEarly = true;
      return;
    }
    if (state !== 'recording') return;
    stopWatchdog();
    const mine = generation;
    set('sending', CAPTURE_COPY.sending);
    let recording: Recording | null;
    try {
      recording = await deps.capture.stop();
    } catch {
      recording = null;
    }
    if (mine !== generation) return;
    if (recording === null || recording.bytes.byteLength < MIN_RECORDING_BYTES) return set('idle', CAPTURE_COPY.tooShort, true);
    if (recording.bytes.byteLength > MAX_VOICE_AUDIO_BYTES) return set('idle', CAPTURE_COPY.tooLong, true);
    let result: VoiceTranscript;
    try {
      result = await deps.transcribe(recording);
    } catch {
      result = { ok: false, message: CAPTURE_COPY.failed };
    }
    if (mine !== generation) return;
    if (!result.ok) return set('idle', result.message, true);
    // Into the message box, and that is all. Nothing here can send it, and nothing here answers an approval.
    deps.onText(result.text);
    set('idle', CAPTURE_COPY.done);
  };

  return {
    state: () => state,
    async press() {
      if (state !== 'idle') return;
      generation += 1;
      const mine = generation;
      releasedEarly = false;
      set('starting', CAPTURE_COPY.holding);
      try {
        await deps.capture.start();
      } catch (err) {
        if (mine === generation) set('idle', err instanceof Error && err.message !== '' ? err.message : CAPTURE_COPY.failed, true);
        return;
      }
      if (mine !== generation) {
        deps.capture.cancel();
        return;
      }
      if (releasedEarly) {
        // A tap: the microphone is let go again and nothing is sent anywhere.
        deps.capture.cancel();
        set('idle', CAPTURE_COPY.tooShort, true);
        return;
      }
      set('recording', CAPTURE_COPY.holding);
      watchdog = setTimer(() => {
        watchdog = null;
        void release();
      }, deps.maxMs ?? MAX_RECORDING_MS);
    },
    release,
    abort() {
      generation += 1;
      stopWatchdog();
      if (state === 'idle') return;
      deps.capture.cancel();
      set('idle', CAPTURE_COPY.idle);
    },
  };
}

/**
 * Whether a key event is the configured push-to-talk key, written the way
 * Electron names shortcuts ("F9", "Control+Shift+K"). Modifiers must match
 * exactly, so the key cannot be triggered by something that merely contains it.
 */
export function matchesKey(event: { key: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }, accelerator: string): boolean {
  const parts = accelerator.split('+').filter((part) => part !== '');
  const key = parts.at(-1);
  if (key === undefined) return false;
  const mods = new Set(parts.slice(0, -1).map((part) => part.toLowerCase()));
  const want = {
    ctrl: mods.has('control') || mods.has('ctrl') || mods.has('commandorcontrol') || mods.has('cmdorctrl'),
    shift: mods.has('shift'),
    alt: mods.has('alt') || mods.has('option'),
    meta: mods.has('super') || mods.has('meta') || mods.has('command') || mods.has('cmd'),
  };
  if (event.ctrlKey !== want.ctrl || event.shiftKey !== want.shift || event.altKey !== want.alt || event.metaKey !== want.meta) return false;
  const pressed = event.key === ' ' ? 'space' : event.key.toLowerCase();
  return pressed === key.toLowerCase();
}
