import { useEffect, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent, RefObject } from 'react';
import type { ApprovalChoice, ApprovalItem } from '../../../../shared/approvals';
import { useAppStore } from '../../state/appStore';
import { chatInputState, focusChatInput } from '../chat/chatInput';
import { KEYS_ARM_DELAY_MS, cardKeyAction, mayTakeFocus } from './cardKeys';
import type { FocusSnapshot } from './cardKeys';

/** Whether at least part of the card is where the owner can see it: inside the window, and inside the list that scrolls it. */
function inView(card: HTMLElement): boolean {
  const rect = card.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  const frame = card.closest('.message-list')?.getBoundingClientRect();
  const top = Math.max(0, frame?.top ?? 0);
  const bottom = Math.min(window.innerHeight, frame?.bottom ?? window.innerHeight);
  return rect.bottom > top && rect.top < bottom;
}

/** The page as it is right now, for the rule in cardKeys.ts. */
function focusSnapshot(card: HTMLElement): FocusSnapshot {
  const input = chatInputState();
  const active = document.activeElement;
  const app = useAppStore.getState();
  return {
    windowFocused: document.hasFocus(),
    chatInFront: app.view === 'chat' && !app.settingsOpen,
    cardInView: inView(card),
    active: active === null || active === document.body ? 'nothing' : active === input.element ? 'chat-input' : 'other',
    inputText: input.text,
    inputComposing: input.composing,
    sinceTypingMs: input.sinceTypingMs,
  };
}

interface CardKeys {
  ref: RefObject<HTMLDivElement | null>;
  /** Enter and Esc are live: the card has the focus and is listening. The hint is shown exactly then. */
  armed: boolean;
  handlers: {
    onKeyDown(event: KeyboardEvent<HTMLDivElement>): void;
    onFocus(event: FocusEvent<HTMLDivElement>): void;
    onBlur(event: FocusEvent<HTMLDivElement>): void;
  };
}

/**
 * The keyboard for one approval card: Enter allows once and Esc does not
 * allow, while the card itself has the focus. The rules, and why each is
 * there, are in cardKeys.ts; this hook only applies them to the page.
 *
 * `takeFocus` asks for the focus when the card appears. It is given only
 * where no keystroke can be taken from somebody typing, and a card that got
 * the focus this way does not listen for a moment.
 */
export function useCardKeys(item: ApprovalItem, busy: boolean, decide: (choice: ApprovalChoice) => void, takeFocus: boolean): CardKeys {
  const ref = useRef<HTMLDivElement | null>(null);
  const [armed, setArmed] = useState(false);
  /** True only while this hook is itself moving the focus to the card. */
  const given = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const asking = item.state === 'pending';

  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    if (!takeFocus || !asking) return;
    const card = ref.current;
    if (card === null || !mayTakeFocus(focusSnapshot(card))) return;
    given.current = true;
    try {
      // Already in view (that was checked): the conversation is not scrolled under the owner's eyes.
      card.focus({ preventScroll: true });
    } finally {
      given.current = false;
    }
  }, [takeFocus, asking, item.id]);

  return {
    ref,
    armed,
    handlers: {
      onFocus: (event) => {
        if (event.target !== event.currentTarget) return;
        clearTimeout(timer.current);
        if (given.current) {
          // The owner did not come here: whatever key is on its way down was not meant for this card.
          setArmed(false);
          timer.current = setTimeout(() => setArmed(true), KEYS_ARM_DELAY_MS);
        } else {
          setArmed(true);
        }
      },
      onBlur: (event) => {
        if (event.target !== event.currentTarget) return;
        clearTimeout(timer.current);
        setArmed(false);
      },
      onKeyDown: (event) => {
        const action = cardKeyAction(
          { key: event.key, repeat: event.repeat, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey, composing: event.nativeEvent.isComposing },
          { onCard: event.target === event.currentTarget, armed, busy, asking },
        );
        if (action === null) return;
        if (action === 'type') {
          // Somebody is typing a message. The key is not stopped: with the focus moved, the letter lands in the box.
          focusChatInput();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        decide(action === 'allow-once' ? { decision: 'allow', scope: 'allow-once' } : { decision: 'deny' });
      },
    },
  };
}
