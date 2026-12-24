import { describe, expect, it } from 'vitest';
import { KEYS_ARM_DELAY_MS, TYPING_QUIET_MS, cardKeyAction, mayTakeFocus } from '../../../src/renderer/src/features/approvals/cardKeys';
import type { CardKey, CardKeyState, FocusSnapshot } from '../../../src/renderer/src/features/approvals/cardKeys';
import { fromCarryingOn } from '../../../src/renderer/src/features/approvals/describe';
import { elsewhereWords, outcomeWords } from '../../../src/renderer/src/features/approvals/outcomes';

/**
 * The keyboard on an approval card. The rule being tested from every side: a key that was meant for something
 * else must never answer a request.
 */

const key = (name: string, over: Partial<CardKey> = {}): CardKey => ({ key: name, repeat: false, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, composing: false, ...over });
const ready: CardKeyState = { onCard: true, armed: true, busy: false, asking: true };

describe('keys on an approval card', () => {
  it('Enter allows once and Esc does not allow, while the card itself has the focus and is listening', () => {
    expect(cardKeyAction(key('Enter'), ready)).toBe('allow-once');
    expect(cardKeyAction(key('Escape'), ready)).toBe('deny');
  });

  it('a key on something inside the card is not the card\'s: Enter on "Don\'t allow" must stay that button\'s Enter', () => {
    for (const name of ['Enter', 'Escape', ' ', 'a']) expect(cardKeyAction(key(name), { ...ready, onCard: false })).toBeNull();
  });

  it('a card the app gave the focus to does not answer until it is listening', () => {
    expect(cardKeyAction(key('Enter'), { ...ready, armed: false })).toBeNull();
    expect(cardKeyAction(key('Escape'), { ...ready, armed: false })).toBeNull();
    // Longer than a double tap of Enter, and short enough not to be in anyone's way.
    expect(KEYS_ARM_DELAY_MS).toBeGreaterThanOrEqual(400);
    expect(KEYS_ARM_DELAY_MS).toBeLessThanOrEqual(1000);
  });

  it('a key held down, a key with a modifier and a key of an input method answer nothing', () => {
    for (const over of [{ repeat: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { composing: true }] as Partial<CardKey>[]) {
      expect(cardKeyAction(key('Enter', over), ready), JSON.stringify(over)).toBeNull();
      expect(cardKeyAction(key('Escape', over), ready), JSON.stringify(over)).toBeNull();
    }
  });

  it('answers nothing while an answer is already on its way, or for a request that is not being asked now', () => {
    expect(cardKeyAction(key('Enter'), { ...ready, busy: true })).toBeNull();
    expect(cardKeyAction(key('Enter'), { ...ready, asking: false })).toBeNull();
    expect(cardKeyAction(key('Escape'), { ...ready, asking: false })).toBeNull();
  });

  it('a letter is somebody typing a message: it is handed to the message box, whatever state the card is in', () => {
    for (const state of [ready, { ...ready, armed: false }, { ...ready, busy: true }, { ...ready, asking: false }]) {
      expect(cardKeyAction(key('a'), state)).toBe('type');
      expect(cardKeyAction(key('A', { shiftKey: true }), state)).toBe('type');
      expect(cardKeyAction(key(' '), state)).toBe('type');
      expect(cardKeyAction(key('é'), state)).toBe('type');
    }
    // A shortcut is not typing, and neither is composing.
    expect(cardKeyAction(key('c', { ctrlKey: true }), ready)).toBeNull();
    expect(cardKeyAction(key('v', { metaKey: true }), ready)).toBeNull();
    expect(cardKeyAction(key('a', { composing: true }), ready)).toBeNull();
  });

  it('every other key is left to the page', () => {
    for (const name of ['Tab', 'ArrowDown', 'PageDown', 'Backspace', 'F5', 'Shift', 'Home']) expect(cardKeyAction(key(name), ready), name).toBeNull();
  });
});

describe('whether a card that has just appeared may take the focus', () => {
  const idle: FocusSnapshot = { windowFocused: true, chatInFront: true, cardInView: true, active: 'nothing', inputText: '', inputComposing: false, sinceTypingMs: Number.POSITIVE_INFINITY };

  it('takes it when nothing has it', () => {
    expect(mayTakeFocus(idle)).toBe(true);
  });

  it('takes it from the message box only when the box is empty and nobody is typing in it', () => {
    const box: FocusSnapshot = { ...idle, active: 'chat-input' };
    expect(mayTakeFocus(box)).toBe(true);
    // Text in the box: the next Enter is that message's.
    expect(mayTakeFocus({ ...box, inputText: 'one more thing' })).toBe(false);
    expect(mayTakeFocus({ ...box, inputText: ' ' })).toBe(false);
    // Composing a character: the box can look empty and still be in use.
    expect(mayTakeFocus({ ...box, inputComposing: true })).toBe(false);
    // A key a moment ago (typed and deleted, or still thinking): not yet.
    expect(mayTakeFocus({ ...box, sinceTypingMs: TYPING_QUIET_MS - 1 })).toBe(false);
    expect(mayTakeFocus({ ...box, sinceTypingMs: TYPING_QUIET_MS })).toBe(true);
  });

  it('never takes it from anything else a person could be using', () => {
    expect(mayTakeFocus({ ...idle, active: 'other' })).toBe(false);
  });

  it('never takes it out of sight: Enter must not answer what the owner cannot see', () => {
    expect(mayTakeFocus({ ...idle, cardInView: false })).toBe(false);
    expect(mayTakeFocus({ ...idle, chatInFront: false })).toBe(false);
    expect(mayTakeFocus({ ...idle, windowFocused: false })).toBe(false);
  });
});

describe('how an answer is said where the request was', () => {
  const asked = { state: 'pending', kind: 'tool-call' } as const;
  it('says which answer it was, in the words of the button', () => {
    expect(outcomeWords(asked, { decision: 'allow', scope: 'allow-once' })).toBe('You allowed this once.');
    expect(outcomeWords(asked, { decision: 'allow' })).toBe('You allowed this once.');
    expect(outcomeWords(asked, { decision: 'allow', scope: 'allow-for-task' })).toBe('You allowed this for the rest of this task.');
    expect(outcomeWords(asked, { decision: 'allow', scope: 'always-allow' })).toBe('You allowed this, and this kind of action from now on.');
    expect(outcomeWords(asked, { decision: 'deny' })).toBe('You did not allow this.');
  });

  it('never says something was done for a request that was only left for later', () => {
    const left = { state: 'queued', kind: 'tool-call' } as const;
    expect(outcomeWords(left, { decision: 'allow', scope: 'allow-once' })).toBe('You allowed this for the next time it runs.');
    expect(outcomeWords(left, { decision: 'allow', scope: 'always-allow' })).toContain('Nothing was done this time');
    expect(outcomeWords(left, { decision: 'deny' })).toContain('Nothing was done');
  });

  it('says what has to happen next for a request the bot left while it carried on by itself in a conversation', () => {
    const left = { state: 'queued', kind: 'tool-call', unattended: true, sessionId: 'chat-1' } as const;
    expect(fromCarryingOn(left)).toBe(true);
    // Not a request somebody is being asked about right now, nor one from a scheduled run, a background task or a messaging platform.
    expect(fromCarryingOn({ ...left, state: 'pending' })).toBe(false);
    for (const sessionId of ['routine-1', 'task-1', 'discord-1', 'group-1', undefined]) expect(fromCarryingOn({ ...left, sessionId })).toBe(false);
    expect(outcomeWords(left, { decision: 'allow', scope: 'allow-once' })).toBe('You allowed this, once, for the next time the bot tries. Nothing was done yet: to let it go on now, write to it in that conversation.');
    expect(outcomeWords(left, { decision: 'deny' })).toBe('You dismissed this. Nothing was done.');
    // A message is sent by the app the moment it is allowed: nobody is told that nothing was done.
    expect(outcomeWords({ ...left, kind: 'mail-send' }, { decision: 'allow', scope: 'allow-once' })).toBe('You allowed this. It is being done now.');
  });

  it('an answer given on Discord is said in the same words, with where it was given', () => {
    expect(elsewhereWords({ kind: 'tool-call', state: 'pending', choice: { decision: 'allow', scope: 'allow-once' } })).toBe('You allowed this once. Answered from Discord.');
    expect(elsewhereWords({ kind: 'command', state: 'pending', choice: { decision: 'allow', scope: 'allow-for-task' } })).toBe('You allowed this for the rest of this task. Answered from Discord.');
    expect(elsewhereWords({ kind: 'tool-call', state: 'pending', choice: { decision: 'allow', scope: 'always-allow' } })).toBe('You allowed this, and this kind of action from now on. Answered from Discord.');
    expect(elsewhereWords({ kind: 'plan', state: 'pending', choice: { decision: 'deny' } })).toBe('You did not allow this plan. Answered from Discord.');
    // A request that had been left for later: nothing is said to have been done.
    expect(elsewhereWords({ kind: 'tool-call', state: 'queued', choice: { decision: 'allow' } })).toBe('You allowed this for the next time it runs. Answered from Discord.');
    expect(elsewhereWords({ kind: 'tool-call', state: 'queued', choice: { decision: 'deny' } })).toBe('You dismissed this. Nothing was done. Answered from Discord.');
  });

  it('names a plan as a plan', () => {
    expect(outcomeWords({ state: 'pending', kind: 'plan' }, { decision: 'allow', scope: 'allow-once' })).toBe('You allowed this plan.');
    expect(outcomeWords({ state: 'pending', kind: 'plan' }, { decision: 'deny' })).toBe('You did not allow this plan.');
  });
});
