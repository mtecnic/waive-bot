import { MAX_TTS_CHARS, MAX_TTS_PARTS } from '../../../../shared/voice';
import type { VoiceSpeech } from '../../../../shared/voice';

/**
 * Reading a reply aloud. The sound arrives as bytes over the bridge and is
 * decoded and played through an audio context; no address is ever loaded,
 * so the page's content policy stays as strict as it was.
 *
 * A text is read a sentence at a time: each sentence is one request to the
 * speech service, so a long reply starts after its first sentence instead
 * of after all of it, and no single request has to finish a whole reply
 * within the service's time limit. The next sentence is asked for while the
 * current one plays.
 *
 * NOT VERIFIED HERE: there are no speakers in this container. The logic is
 * tested with a scripted audio context.
 */
export interface PlayerAudio {
  decode(bytes: ArrayBuffer): Promise<unknown>;
  /** Starts playing; calls `onEnded` when it finishes by itself. Returns how to stop it. */
  play(decoded: unknown, onEnded: () => void): () => void;
}

export const PLAYBACK_COPY = {
  noSound: 'This computer cannot play sound from the app.',
  badSound: 'The speech service sent something that could not be played.',
  nothing: 'There is nothing to read aloud.',
} as const;

export type PlayerState = 'idle' | 'loading' | 'playing';

export interface SpeechPlayer {
  state(): PlayerState;
  /** Never rejects. Resolves once playing has started, or with why it did not. */
  play(text: string): Promise<{ ok: true } | { ok: false; message: string }>;
  stop(): void;
}

/** A long reply is read from the start; the service has its own limit on how much it takes at once. */
export function textToRead(text: string): string {
  return text.trim().slice(0, MAX_TTS_CHARS);
}

export function createSpeechPlayer(deps: { speak(text: string, part: number): Promise<VoiceSpeech>; audio: PlayerAudio | null; onChange(state: PlayerState): void }): SpeechPlayer {
  let state: PlayerState = 'idle';
  let stopSound: (() => void) | null = null;
  let generation = 0;

  const set = (next: PlayerState): void => {
    if (state === next) return;
    state = next;
    deps.onChange(next);
  };

  const stop = (): void => {
    generation += 1;
    const halt = stopSound;
    stopSound = null;
    halt?.();
    set('idle');
  };

  return {
    state: () => state,
    async play(text) {
      stop();
      const words = textToRead(text);
      if (words === '') return { ok: false, message: PLAYBACK_COPY.nothing };
      if (deps.audio === null) return { ok: false, message: PLAYBACK_COPY.noSound };
      const audio = deps.audio;
      const mine = generation;
      set('loading');

      type Fetched = { ok: true; decoded: unknown; more: boolean } | { ok: false; message: string };
      const fetchPart = async (part: number): Promise<Fetched> => {
        let speech: VoiceSpeech;
        try {
          speech = await deps.speak(words, part);
        } catch {
          speech = { ok: false, message: PLAYBACK_COPY.badSound };
        }
        if (!speech.ok) return speech;
        // Stopped meanwhile: nothing is decoded that will not be played.
        if (mine !== generation) return { ok: false, message: '' };
        try {
          // A copy: decoding takes the buffer away from whoever held it.
          return { ok: true, decoded: await audio.decode(new Uint8Array(speech.audio).buffer), more: speech.more === true };
        } catch {
          return { ok: false, message: PLAYBACK_COPY.badSound };
        }
      };

      const first = await fetchPart(0);
      // Stopped, or asked for something else, while the sound was being made.
      if (mine !== generation) return { ok: true };
      if (!first.ok) {
        set('idle');
        return { ok: false, message: first.message };
      }

      const playFrom = (part: number, ready: { decoded: unknown; more: boolean }): void => {
        // Asked for now, so it is there when this sentence ends.
        const next = ready.more && part + 1 < MAX_TTS_PARTS ? fetchPart(part + 1) : null;
        stopSound = audio.play(ready.decoded, () => {
          if (mine !== generation) return;
          stopSound = null;
          if (next === null) {
            set('idle');
            return;
          }
          void next.then((following) => {
            if (mine !== generation) return;
            // A later sentence that cannot be made ends the reading there; what was read was read.
            if (!following.ok) set('idle');
            else playFrom(part + 1, following);
          });
        });
      };
      playFrom(0, first);
      set('playing');
      return { ok: true };
    },
    stop,
  };
}
