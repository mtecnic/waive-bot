import { useState } from 'react';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { contextNotice, parseTypedWindow, TYPED_WINDOW_MAX, TYPED_WINDOW_MIN, withTypedWindow } from './contextNotice';

/**
 * Models for which the owner chose to carry on with the guess. Kept for as
 * long as the app is open and not saved: the question comes back after a
 * restart, because the guess is still a guess.
 */
const keptGuess = new Set<string>();

/**
 * What the chat says about how much the everyday model can keep in mind:
 * too little for tools (with the fix for the program that runs it), short
 * for long jobs, or not known at all. For "not known" the owner can type the
 * real size or carry on with the app's guess; either way the page
 * says which of the two it is working with.
 */
export function ContextWarning({ settings }: { settings: Settings }) {
  const runtimes = useAppStore((s) => s.detect.runtimes);
  const models = useAppStore((s) => s.models);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [typed, setTyped] = useState('');
  const [invalid, setInvalid] = useState(false);
  // Changing this redraws the banner after "carry on"; the choice itself lives in `keptGuess`.
  const [, setKept] = useState(0);

  const notice = contextNotice({ settings, runtimes, models, keptGuess });
  if (notice === null) return null;

  if (notice.kind === 'small') {
    return (
      <div className="banner banner-warn" role="alert" data-testid="context-warning" data-kind="small">
        <p>{notice.problem}</p>
        <p data-testid="context-warning-fix">{notice.fix}</p>
      </div>
    );
  }
  if (notice.kind === 'short') {
    return (
      <div className="banner banner-warn" role="alert" data-testid="context-warning" data-kind="short">
        {notice.text}
      </div>
    );
  }

  const save = (): void => {
    const window = parseTypedWindow(typed);
    if (window === null) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    void saveSettings(withTypedWindow(settings, notice.providerId, notice.modelId, window));
  };
  return (
    <div className="banner banner-warn" role="status" data-testid="context-unknown">
      <p>{notice.text}</p>
      {notice.why !== '' && <p className="muted">{notice.why}</p>}
      <form
        className="settings-line"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label>
          If you know the size, type it here (in tokens):{' '}
          <input
            data-testid="context-size-input"
            inputMode="numeric"
            placeholder="for example 16384"
            value={typed}
            aria-invalid={invalid}
            onChange={(e) => {
              setTyped(e.target.value);
              setInvalid(false);
            }}
          />
        </label>
        <button type="submit" data-testid="context-size-save">
          Use this size
        </button>
        <button
          type="button"
          className="ghost"
          data-testid="context-guess-keep"
          onClick={() => {
            keptGuess.add(`${notice.providerId}/${notice.modelId}`);
            setKept((n) => n + 1);
          }}
        >
          Carry on with the guess
        </button>
      </form>
      {invalid && (
        <p className="inline-error" role="alert" data-testid="context-size-error">
          Type a whole number between {TYPED_WINDOW_MIN.toLocaleString('en-US')} and {TYPED_WINDOW_MAX.toLocaleString('en-US')}. You find it in the program that runs the model, as "context length" or "context size".
        </p>
      )}
    </div>
  );
}
