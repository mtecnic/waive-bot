import { useEffect, useMemo, useState } from 'react';
import type { Settings } from '../../../../shared/settings';
import { browserPlayerAudio } from './browserAudio';
import { createSpeechPlayer } from './playback';
import type { PlayerAudio, PlayerState } from './playback';
import './voice.css';

export interface ReadAloudProps {
  settings: Settings;
  /** The reply to read. */
  text: string;
  /** Tests only. */
  audio?: PlayerAudio | null;
}

/**
 * "Read aloud" for one reply, with Stop. Shown only while voice is switched
 * on and a text-to-speech service is set up. The sound is played from bytes
 * through an audio context; nothing is loaded from an address.
 */
export function ReadAloud({ settings, text, audio }: ReadAloudProps) {
  const ready = settings.voice.enabled && settings.voice.tts.baseUrl !== undefined;
  const [state, setState] = useState<PlayerState>('idle');
  const [problem, setProblem] = useState<string | null>(null);
  const player = useMemo(
    () => createSpeechPlayer({ speak: (words, part) => window.waivebot.voice.speak({ text: words, part }), audio: audio === undefined ? browserPlayerAudio() : audio, onChange: setState }),
    [audio],
  );
  useEffect(() => () => player.stop(), [player]);
  useEffect(() => {
    if (!ready) player.stop();
  }, [ready, player]);

  if (!ready || text.trim() === '') return null;
  return (
    <span className="voice-read">
      {state === 'idle' ? (
        <button
          type="button"
          data-testid="voice-read-aloud"
          onClick={() => {
            setProblem(null);
            void player.play(text).then((result) => {
              if (!result.ok) setProblem(result.message);
            });
          }}
        >
          Read aloud
        </button>
      ) : (
        <button type="button" data-testid="voice-stop" onClick={() => player.stop()}>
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
