/**
 * The keyboard rules of an approval card, kept apart from the page so they
 * can be tested as plain logic. They exist to make one thing impossible: a
 * key that was meant for something else answering a request.
 *
 *   - Enter and Esc answer only while the card itself has the focus. On a
 *     button inside it they mean what they mean on any button.
 *   - A card the app gave the focus to (the owner did not move there) does
 *     not listen for a short while, so a key already on its way down when the
 *     card appeared does nothing.
 *   - A key held down, a key with a modifier and a key that belongs to an
 *     input method never answer.
 *   - A letter typed on a focused card is typing: it goes to the message box.
 */

/** How long a card that was given the focus ignores Enter and Esc. Longer than a double tap, shorter than reading a line. */
export const KEYS_ARM_DELAY_MS = 600;
/** How long after the last key in the message box the box still counts as being typed in. */
export const TYPING_QUIET_MS = 1500;

export interface CardKey {
  key: string;
  repeat: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  /** The key is part of composing a character with an input method. */
  composing: boolean;
}

export interface CardKeyState {
  /** The card itself has the focus, not something inside it. */
  onCard: boolean;
  /** The card is listening: the owner moved the focus here, or the wait after the app did has passed. */
  armed: boolean;
  /** An answer is already on its way to the main process. */
  busy: boolean;
  /** A person is being asked right now. A request left for later has no keys. */
  asking: boolean;
}

export type CardKeyAction = 'allow-once' | 'deny' | 'type' | null;

/** What a key pressed on an approval card does. Null: nothing, and the key is left to the page. */
export function cardKeyAction(key: CardKey, state: CardKeyState): CardKeyAction {
  if (!state.onCard) return null;
  if (key.composing || key.ctrlKey || key.metaKey || key.altKey) return null;
  // One character with no modifier is somebody typing a message, whatever the card is doing.
  if (key.key.length === 1) return 'type';
  if (!state.asking || !state.armed || state.busy || key.repeat || key.shiftKey) return null;
  if (key.key === 'Enter') return 'allow-once';
  if (key.key === 'Escape') return 'deny';
  return null;
}

/** What the page looks like at the moment a card would like the focus. */
export interface FocusSnapshot {
  /** The app's window is the one the keyboard is going to. */
  windowFocused: boolean;
  /** The conversation is the page in front and nothing is open over it. */
  chatInFront: boolean;
  /** At least part of the card is where the owner can see it. */
  cardInView: boolean;
  /** What has the focus now. 'other' is anything a person could be using: a field, a button, a list, another card. */
  active: 'nothing' | 'chat-input' | 'other';
  /** What is typed in the message box. */
  inputText: string;
  /** The message box is in the middle of composing a character. */
  inputComposing: boolean;
  /** Milliseconds since the last key in the message box; Infinity when there was none. */
  sinceTypingMs: number;
}

/**
 * Whether a card that has just appeared may take the focus.
 *
 * Only from nowhere, or from an empty message box that nobody is typing in.
 * Never from a box with text in it, never from any other control, never when
 * the card is out of sight or the window is not the one being typed into:
 * the owner must be able to see what Enter would answer before Enter answers.
 */
export function mayTakeFocus(now: FocusSnapshot): boolean {
  if (!now.windowFocused || !now.chatInFront || !now.cardInView) return false;
  if (now.active === 'nothing') return true;
  if (now.active !== 'chat-input') return false;
  return now.inputText === '' && !now.inputComposing && now.sinceTypingMs >= TYPING_QUIET_MS;
}
