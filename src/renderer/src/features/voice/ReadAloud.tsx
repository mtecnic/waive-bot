import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Settings } from '../../../../shared/settings';
import { browserPlayerAudio } from './browserAudio';
import { browserSpeech, createComputerReader } from './computerVoice';
import type { ComputerSpeech } from './computerVoice';
import { createSpeechPlayer } from './playback';
import type { PlayerAudio, PlayerState, SpeechPlayer } from './playback';
import { forgetReader, readInTurn, readNow, readingEnded, stopReading } from './reading';
import './voice.css';

export interface ReadAloudProps {
  settings: Settings;
  /** The reply to read. */
  text: string;
  /** Set when this reply has just been finished in front of the owner: what is read by itself, if they chose that. */
  justFinished?: string | undefined;
  /** Tests only. */
  audio?: PlayerAudio | null;
  speech?: ComputerSpeech | null;
}

/** Whether this computer has a voice of its own. The system may tell only a moment after the app has started. */
export function useComputerVoices(speech: ComputerSpeech | null): ReturnType<ComputerSpeech['voices']> {
  const [voices, setVoices] = useState(() => speech?.voices() ?? []);
  useEffect(() => {
    if (speech === null) return undefined;
    const ask = (): void => setVoices(speech.voices());
    ask();
    return speech.onVoices(ask);
  }, [speech]);
  return voices;
}

let ofThisWindow: ComputerSpeech | null | undefined;
export const computerSpeech = (): ComputerSpeech | null => (ofThisWindow ??= browserSpeech());

/**
 * "Read aloud" for one reply, with Stop. Shown only while voice is switched
 * on and something can speak: the service whose address the owner entered,
 * or else the computer's own voice. A service's sound is played from bytes
 * through an audio context; nothing is loaded from an address.
 */
export function ReadAloud({ settings, text, justFinished, audio, speech = computerSpeech() }: ReadAloudProps) {
  const service = settings.voice.tts.baseUrl !== undefined;
  const voices = useComputerVoices(speech);
  const ready = settings.voice.enabled && (service || voices.length > 0);
  const [state, setState] = useState<PlayerState>('idle');
  const [problem, setProblem] = useState<string | null>(null);
  const how = useRef(settings.voice.computerVoice);
  how.current = settings.voice.computerVoice;
  const player = useMemo(() => {
    const onChange = (next: PlayerState): void => {
      setState(next);
      if (next === 'idle') readingEnded(made);
    };
    const made: SpeechPlayer = service
      ? createSpeechPlayer({ speak: (words, part) => window.waivebot.voice.speak({ text: words, part }), audio: audio === undefined ? browserPlayerAudio() : audio, onChange })
      : createComputerReader({ speech, how: () => how.current, onChange });
    return made;
  }, [service, audio, speech]);
  const read = useCallback(
    (words: string): void => {
      setProblem(null);
      void player.play(words).then((result) => {
        if (result.ok) return;
        setProblem(result.message);
        readingEnded(player);
      });
    },
    [player],
  );
  useEffect(() => () => forgetReader(player), [player]);
  useEffect(() => {
    if (!ready) forgetReader(player);
  }, [ready, player]);
  const byItself = useRef<((words: string) => void) | null>(null);
  byItself.current = ready && settings.voice.readReplies ? (words) => readInTurn(player, () => read(words)) : null;
  // Looked at once, when the reply is finished: a switch turned on later does not start reading what is there already.
  useEffect(() => {
    if (justFinished !== undefined && justFinished.trim() !== '') byItself.current?.(justFinished);
  }, [justFinished]);

  if (!ready || text.trim() === '') return null;
  return (
    <span className="voice-read">
      {state === 'idle' ? (
        <button
          type="button"
          data-testid="voice-read-aloud"
          onClick={() => readNow(player, () => read(text))}
        >
          Read aloud
        </button>
      ) : (
        <button type="button" data-testid="voice-stop" onClick={stopReading}>
          {state === 'loading' ? 'Stop (getting the sound…)' : 'Stop'}
        </button>
      )}
      {problem !== null && (
        <span role="status" data-testid="voice-read-problem" className="voice-problem">
          {problem}
        </span>
      )}
    </span>
  );
}
