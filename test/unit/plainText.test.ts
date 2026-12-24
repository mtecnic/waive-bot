import { describe, expect, it } from 'vitest';
import { DISCORD_STYLE } from '../../src/main/approvals/discordWords';
import { approvalMessage, exact, inline } from '../../src/main/approvals/requestWords';
import { TELEGRAM_STYLE } from '../../src/main/approvals/telegramWords';
import { reminderMessage, resultMessages } from '../../src/main/results/words';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import type { ApprovalItem } from '../../src/shared/approvals';
import { clip, wholeEnd, withoutHidden } from '../../src/shared/plainText';
import { reminderName, reminderText } from '../../src/shared/routines';

/** Characters that are drawn as nothing and are no format characters: what Unicode calls "default ignorable" beside those. */
const UNSEEN = {
  'the combining grapheme joiner': '\u034f',
  'a variation selector': '\ufe00',
  'the one that asks for a coloured emoji': '\ufe0f',
  'a variation selector of the second block': '\u{e0100}',
  'the last of those': '\u{e01ef}',
  'a Mongolian variation selector': '\u180b',
  'another of those': '\u180f',
  'a Khmer vowel that is not drawn': '\u17b4',
  'the other one': '\u17b5',
  'a Hangul filler': '\u3164',
  'one for a first letter': '\u115f',
  'one for a vowel': '\u1160',
  'a half-width one': '\uffa0',
};
const HEART = '\u2764\ufe0f';

function command(text: string): ApprovalItem {
  const input = ApprovalRequestInput.parse({
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'assistant',
    sessionId: 'chat-1',
    kind: 'command',
    action: 'shell',
    ruleKey: 'shell:ls',
    summary: 'Run a command',
    payload: { tool: 'run_command', shell: 'sh', command: text, cwd: '/work/site', stdin: null },
    findings: [],
    reason: 'because',
    unattended: false,
    alwaysAllowOffered: true,
  });
  return { ...input, id: 'ap-00000000-0000-4000-8000-000000000001', botName: 'Assistant', payloadText: '', payloadHash: 'a'.repeat(64), createdAt: '2026-06-01T10:00:00.000Z', state: 'pending' };
}

describe('characters that cannot be seen', () => {
  it.each(Object.entries(UNSEEN))('%s in a value: it was not shown exactly, on Discord and on Telegram', (_what, unseen) => {
    for (const style of [DISCORD_STYLE, TELEGRAM_STYLE]) {
      expect(approvalMessage(style, command('rm ab')).answers).toContain('once');
      expect(approvalMessage(style, command(`rm a${unseen}b`)).answers).toEqual(['deny']);
      expect(exact(style, `rm a${unseen}b`, 100)).toEqual({ text: style.block('rm a … (cut)'), whole: false });
      expect(inline(style, `a${unseen}b`, 100, true).whole).toBe(false);
      expect(inline(style, `a${unseen}b`).whole).toBe(false);
    }
  });

  it.each(Object.entries(UNSEEN))('%s in words that are only read: it is taken out', (_what, unseen) => {
    expect(withoutHidden(`Call${unseen} Ada${unseen}${unseen}`)).toBe('Call Ada');
    expect(reminderText(unseen)).toBe('');
  });

  it('behind an emoji the one that asks for its colour stays, once, where words are read; a value with it can still only be declined', () => {
    expect(withoutHidden(`With ${HEART}, \u2600\ufe0f and \u{1f3f7}\ufe0f, key 1\ufe0f\u20e3`)).toBe(`With ${HEART}, \u2600\ufe0f and \u{1f3f7}\ufe0f, key 1\ufe0f\u20e3`);
    expect(withoutHidden(`${HEART}\ufe0f\ufe0f x\ufe0f 1\ufe0f ${HEART}\u{e0100}`)).toBe(`${HEART} x 1 ${HEART}`);
    for (const style of [DISCORD_STYLE, TELEGRAM_STYLE]) {
      expect(approvalMessage(style, command(`echo ${HEART}`)).answers).toEqual(['deny']);
      // The name of a task, a subject: ordinary writing, shown whole.
      expect(inline(style, `${HEART} Morning`)).toEqual({ text: style.span(`${HEART} Morning`), whole: true });
      expect(resultMessages({ task: `${HEART} Morning`, bot: 'Assistant', at: 0, text: `All is well ${HEART}`, finished: true }, style).messages[0]).toMatch(/\u2764\ufe0f Morning[^]*All is well \u2764\ufe0f/);
      expect(reminderMessage({ bot: 'Assistant', at: 0, by: 'owner', late: false, text: `Flowers ${HEART}` }, style)?.message).toContain(`Flowers ${HEART}`);
    }
  });

  it('a secret is found also where one of them stands in it', () => {
    const secret = 'Kx7-paper';
    for (const unseen of Object.values(UNSEEN))
      for (const style of [DISCORD_STYLE, TELEGRAM_STYLE]) {
        const hidden = `Kx7-${unseen}paper`;
        const made = resultMessages({ task: hidden, bot: 'Assistant', at: 0, text: `It is ${hidden}`, finished: true, secrets: [secret] }, style).messages.join('');
        expect(made).not.toMatch(/Kx7|paper/);
      }
  });
});

describe('cutting a text', () => {
  it('leaves no half of a character that has two', () => {
    const text = 'ab\u{1f384}cd';
    expect([0, 1, 2, 3, 4, 5, 6, 9].map((end) => clip(text, end))).toEqual(['', 'a', 'ab', 'ab', 'ab\u{1f384}', 'ab\u{1f384}c', text, text]);
    expect(wholeEnd('\u{1f384}', 1)).toBe(0);
    // Two halves that do not belong together are nobody's character.
    expect(wholeEnd('\ud83c\ud83c', 1)).toBe(1);
    expect(reminderName(`${'x'.repeat(78)}${'\u{1f384}'.repeat(4)}`)).toBe(`${'x'.repeat(78)}…`);
  });
});
