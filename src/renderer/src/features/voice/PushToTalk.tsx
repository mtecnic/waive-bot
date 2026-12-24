import { useEffect, useMemo, useRef, useState } from 'react';
import type { Settings } from '../../../../shared/settings';
import { browserCaptureEnv } from './browserAudio';
import { stopReading } from './reading';
import { CAPTURE_COPY, createMediaRecorderCapture, createTalkController, matchesKey } from './capture';
import type { AudioCapture, TalkState } from './capture';
import './voice.css';

export interface PushToTalkProps {
  settings: Settings;
  /** The conversation cannot be written to (a read-only one, or one running elsewhere). */
  disabled: boolean;
  /** What was heard, as text, for the message box. It is never sent from here: the owner reads it and presses send. */
  onText(text: string): void;
  /** Tests only: a recorder that is not a microphone. */
  capture?: AudioCapture;
}

/**
 * The push-to-talk control beside the message box. Records only while held
 * (the button, or the configured key while this window is in front), hands
 * the recording to the speech service once, and puts the text into the
 * message box. Shown only while voice is switched on and set up.
 *
 * There is deliberately nothing here that sends a message, and nothing that
 * can answer an approval: speech becomes a draft and stops there.
 */
export function PushToTalk({ settings, disabled, onText, capture }: PushToTalkProps) {
  const ready = settings.voice.enabled && settings.voice.stt.baseUrl !== undefined;
  const [state, setState] = useState<TalkState>('idle');
  const [message, setMessage] = useState<{ text: string; error: boolean }>({ text: CAPTURE_COPY.idle, error: false });
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const controller = useMemo(
    () =>
      createTalkController({
        capture: capture ?? createMediaRecorderCapture(browserCaptureEnv()),
        transcribe: (recording) => window.waivebot.voice.transcribe({ mime: recording.mime, bytes: recording.bytes }),
        onText: (text) => onTextRef.current(text),
        onChange: (next, text, error) => {
          // Before the microphone opens, or it would hear the reply that is being read.
          if (next === 'starting') stopReading();
          setState(next);
          setMessage({ text, error });
        },
      }),
    [capture],
  );

  // Leaving the page, switching voice off or losing the conversation lets go of the microphone at once.
  useEffect(() => {
    if (!ready || disabled) controller.abort();
    return () => controller.abort();
  }, [controller, ready, disabled]);

  const key = settings.voice.pushToTalkKey;
  useEffect(() => {
    if (!ready || disabled) return undefined;
    const down = (event: KeyboardEvent): void => {
      if (event.repeat || !matchesKey(event, key)) return;
      event.preventDefault();
      void controller.press();
    };
    const up = (event: KeyboardEvent): void => {
      // Letting go of the key itself ends it, whatever happened to the modifiers meanwhile.
      const name = key.split('+').at(-1)?.toLowerCase();
      if ((event.key === ' ' ? 'space' : event.key.toLowerCase()) !== name) return;
      void controller.release();
    };
    const blur = (): void => void controller.release();
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, [controller, ready, disabled, key]);

  if (!ready) return null;
  const busy = state === 'sending';
  return (
    <div className="voice-talk-row" data-testid="voice-talk-row">
      <button
        type="button"
        className="voice-talk"
        data-testid="voice-talk"
        data-state={state}
        aria-pressed={state === 'recording' || state === 'starting'}
        disabled={disabled || busy}
        title={`Hold to talk (or hold ${key}). What you say goes into the message box; nothing is sent until you send it.`}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture?.(event.pointerId);
          void controller.press();
        }}
        onPointerUp={() => void controller.release()}
        onPointerCancel={() => void controller.release()}
        onKeyDown={(event) => {
          if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) {
            event.preventDefault();
            void controller.press();
          }
        }}
        onKeyUp={(event) => {
          if (event.key === ' ' || event.key === 'Enter') {
            event.preventDefault();
            void controller.release();
          }
        }}
      >
        {state === 'recording' || state === 'starting' ? 'Listening…' : busy ? 'Working…' : 'Hold to talk'}
      </button>
      <span role="status" aria-live="polite" data-testid="voice-status" className={message.error ? 'voice-problem' : 'muted'}>
        {message.text}
      </span>
    </div>
  );
}
