/**
 * The message box of the chat, for the few things outside it that have to
 * know about it: an approval card asks whether somebody is typing before it
 * takes the focus, and hands a stray letter back to the box. There is one
 * message box in the window; it registers itself here while it is on the page.
 */

let box: HTMLTextAreaElement | null = null;
let typedAt = Number.NEGATIVE_INFINITY;
let composing = false;

/** Called by the message box with itself when it appears and with null when it goes. */
export function registerChatInput(element: HTMLTextAreaElement | null): void {
  box = element;
  if (element === null) composing = false;
}

/** A key went down in the message box. */
export function noteTyping(now: number = Date.now()): void {
  typedAt = now;
}

/** An input method started or finished composing a character in the message box. */
export function noteComposing(active: boolean): void {
  composing = active;
}

export interface ChatInputState {
  /** The box itself, or null when it is not on the page. */
  element: HTMLTextAreaElement | null;
  text: string;
  composing: boolean;
  /** Milliseconds since the last key in the box; Infinity when there was none. */
  sinceTypingMs: number;
}

export function chatInputState(now: number = Date.now()): ChatInputState {
  return { element: box, text: box?.value ?? '', composing, sinceTypingMs: now - typedAt };
}

/**
 * Puts the focus in the message box so that the key being pressed lands
 * there. False when there is no box to type in.
 */
export function focusChatInput(): boolean {
  if (box === null || box.disabled || !box.isConnected) return false;
  box.focus();
  return document.activeElement === box;
}
