import { speechParts } from '../../../../shared/speechText';
import { PLAYBACK_COPY } from './playback';
import type { PlayerState, SpeechPlayer } from './playback';

/**
 * Reading a reply with the voices the computer brings along (on Windows, the
 * ones under Settings > Time & language > Speech). No service, no key, and
 * the text stays on this computer: only voices that say they work here are
 * offered, and one of them is always named, so the browser part of the app
 * can never pick one that would send the text away.
 */
export interface ComputerVoice {
  name: string;
  lang: string;
  /** The one the system uses itself. */
  usual: boolean;
}

export interface ComputerSpeech {
  /** The voices that work on this computer. Can be empty at first: the system tells later (see `onVoices`). */
  voices(): ComputerVoice[];
  onVoices(changed: () => void): () => void;
  /** Speaks one sentence. Exactly one of `ended` and `failed` is called, unless it is stopped. Returns how to stop it. */
  say(sentence: string, how: { voice: string; rate: number }, on: { started(): void; ended(): void; failed(): void }): () => void;
}

/** As much as a long briefing. A service is asked for less, because each sentence there is a request. */
export const COMPUTER_READS = { chars: 20_000, parts: 400 } as const;

export const COMPUTER_VOICE_COPY = {
  none: 'This computer has no voice of its own that the app can use.',
  failed: 'This computer’s voice did not speak. Check that sound works in other apps.',
} as const;

/** The voice the owner chose, if it is still there; else the system's usual one; else any. */
export function pickVoice(voices: readonly ComputerVoice[], chosen: string | undefined): ComputerVoice | null {
  return voices.find((voice) => voice.name === chosen) ?? voices.find((voice) => voice.usual) ?? voices[0] ?? null;
}

/** The same controls as reading with a service (./playback), so the button does not know the difference. */
export function createComputerReader(deps: { speech: ComputerSpeech | null; how(): { voice?: string | undefined; rate: number }; onChange(state: PlayerState): void }): SpeechPlayer {
  let state: PlayerState = 'idle';
  let halt: (() => void) | null = null;
  /** Answers whoever pressed the button, once: speaking has begun, could not begin, or was stopped before. */
  let answer: ((result: { ok: true } | { ok: false; message: string }) => void) | null = null;
  let generation = 0;

  const set = (next: PlayerState): void => {
    if (state === next) return;
    state = next;
    deps.onChange(next);
  };
  const stop = (): void => {
    generation += 1;
    const now = halt;
    halt = null;
    now?.();
    set('idle');
    answer?.({ ok: true });
    answer = null;
  };

  return {
    state: () => state,
    play(text) {
      stop();
      // A heading or a line of a list has no full stop, and would run into the next one.
      const parts = speechParts(text, COMPUTER_READS).flatMap((part) => part.split(/\s*\n+\s*/)).filter((part) => part !== '');
      if (parts.length === 0) return Promise.resolve({ ok: false, message: PLAYBACK_COPY.nothing });
      const { speech } = deps;
      const { voice: chosen, rate } = deps.how();
      const voice = speech === null ? null : pickVoice(speech.voices(), chosen);
      if (speech === null || voice === null) return Promise.resolve({ ok: false, message: COMPUTER_VOICE_COPY.none });
      const mine = generation;
      set('loading');
      return new Promise((resolve) => {
        answer = resolve;
        const sayFrom = (at: number): void => {
          const sentence = parts[at];
          if (sentence === undefined) {
            halt = null;
            set('idle');
            resolve({ ok: true });
            return;
          }
          halt = speech.say(sentence, { voice: voice.name, rate }, {
            started: () => {
              if (mine !== generation) return;
              set('playing');
              resolve({ ok: true });
            },
            ended: () => {
              if (mine === generation) sayFrom(at + 1);
            },
            failed: () => {
              if (mine !== generation) return;
              halt = null;
              set('idle');
              resolve({ ok: false, message: COMPUTER_VOICE_COPY.failed });
            },
          });
        };
        sayFrom(0);
      });
    },
    stop,
  };
}

/** What is used of the browser's own speech, described by shape so a test can stand in for it. */
interface VoiceLike {
  name: string;
  lang: string;
  default: boolean;
  localService: boolean;
}
interface WordsLike {
  voice: VoiceLike | null;
  lang: string;
  rate: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
}
export interface SpeechEnv {
  speechSynthesis?: {
    getVoices(): VoiceLike[];
    speak(words: WordsLike): void;
    cancel(): void;
    addEventListener(event: 'voiceschanged', listener: () => void): void;
    removeEventListener(event: 'voiceschanged', listener: () => void): void;
  };
  SpeechSynthesisUtterance?: new (text: string) => WordsLike;
}

/** The browser's own speech, behind the interface above. */
export function browserSpeech(env: SpeechEnv = globalThis as unknown as SpeechEnv): ComputerSpeech | null {
  const { speechSynthesis: synth, SpeechSynthesisUtterance: Words } = env;
  if (synth === undefined || Words === undefined) return null;
  const here = (): VoiceLike[] => synth.getVoices().filter((voice) => voice.localService);
  return {
    voices: () => here().map((voice) => ({ name: voice.name, lang: voice.lang, usual: voice.default })),
    onVoices(changed) {
      synth.addEventListener('voiceschanged', changed);
      return () => synth.removeEventListener('voiceschanged', changed);
    },
    say(sentence, how, on) {
      const voice = here().find((candidate) => candidate.name === how.voice);
      if (voice === undefined) {
        on.failed();
        return () => undefined;
      }
      const words = new Words(sentence);
      words.voice = voice;
      words.lang = voice.lang;
      words.rate = how.rate;
      words.onstart = () => on.started();
      words.onend = () => on.ended();
      words.onerror = () => on.failed();
      synth.speak(words);
      return () => {
        words.onstart = words.onend = words.onerror = null;
        synth.cancel();
      };
    },
  };
}
