import { describe, expect, it } from 'vitest';
import { DISCORD_STYLE, discordApprovalMessage } from '../../src/main/approvals/discordWords';
import { approvalMessage, exact, inline, plainName, withOutcome } from '../../src/main/approvals/requestWords';
import { TELEGRAM_STYLE, telegramApprovalMessage, telegramText, unpressable } from '../../src/main/approvals/telegramWords';
import { reminderMessage, RESULT_WORDS, resultLine, resultMessages, whenWords } from '../../src/main/results/words';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import type { ApprovalItem } from '../../src/shared/approvals';
import { clip } from '../../src/shared/plainText';
import { MAX_REMINDER_CHARS } from '../../src/shared/routines';
import { TELEGRAM_CONTENT_MAX } from '../../src/shared/telegramDm';
import type { TelegramText } from '../../src/shared/telegramDm';

/**
 * What the main process writes for the owner's private chat on Telegram: a request, a result, a reminder. A bot's
 * text is always taken as hostile. Telegram's apps find things to press in a plain text by themselves, so the
 * question of most of these tests is what they would find in ours.
 */

const AT = Date.parse('2026-12-24T08:02:00.000Z');
const NAMED = { task: 'Morning briefing', bot: 'Assistant', at: AT };
const UNSEEN = '\u200b';
/** The ring, the double line under and the double line over a letter. */
const TAKEN_OUT = ['\u030a', '\u0333', '\u033f'];
const messages = (text: string, over: Partial<Parameters<typeof resultMessages>[0]> = {}): TelegramText[] => resultMessages({ ...NAMED, text, finished: true, ...over }, TELEGRAM_STYLE).messages.map(telegramText);
/** The parts of a message of one kind, as a reader sees them. */
const parts = ({ text, entities }: TelegramText, type: string): string[] => entities.filter((entity) => entity.type === type).map(({ offset, length }) => text.slice(offset, offset + length));
/** The bot's part of all messages of a result. */
const quoted = (text: string): string => messages(text).flatMap((message) => parts(message, 'blockquote')).join('\n');
/** The same as it looks: without the gaps that cannot be seen. */
const seen = (text: string): string => quoted(text).replaceAll(UNSEEN, '');
/** What stands outside every quotation. */
const own = ({ text, entities }: TelegramText): string => entities.filter(({ type }) => type === 'blockquote').reduceRight((left, { offset, length }) => left.slice(0, offset) + left.slice(offset + length), text);

/**
 * What Telegram's apps could make pressable in a message, read more widely than the documentation's examples
 * (MessageEntity) ask for. Ordinary web addresses are looked at by themselves: each has to be one that leads where
 * it says. What a value (`code`, `pre`) holds is left out: the documentation says that nothing else can be in one.
 * It is looked at without any accent or other mark on a letter, because Telegram is believed to take some of them
 * out first, and what it does with the rest is not known.
 */
function pressable({ text, entities }: TelegramText): string[] {
  // By UTF-16 unit, as the positions are.
  const units = text.split('');
  for (const { type, offset, length } of entities) if (type === 'code' || type === 'pre') units.fill(' ', offset, offset + length);
  const found: string[] = [];
  const words = units.join('').replace(/\p{M}/gu, '').replace(/https?:\/\/\S+/gi, (address) => {
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      found.push(address);
      return ' ';
    }
    const plain = address.startsWith(`${url.origin}/`) && url.username === '' && /^[\x21-\x7e]+$/.test(url.origin) && !/(^|\.)(t\.me|telegram\.(me|dog|org)|ton)$/i.test(url.hostname) && !/(?<![a-z0-9-])(t|telegram)\.(me|dog|org)(?![a-z0-9-])/i.test(address);
    if (!plain) found.push(address);
    return ' ';
  });
  for (const pattern of [
    // A command, a name, a tag, a share's name.
    /(?<![A-Za-z0-9_])\/\w+/g,
    /@[\w.]+/g,
    /[#\uff03$][^\s\u200b]\S*/g,
    // An address of any kind, of Telegram's own above all.
    /:\/\/\S*/g,
    /(?<![a-z0-9-])(t|telegram)\.(me|dog|org)(?![a-z0-9-])\S*/gi,
    /[\p{L}\p{N}][.\u3002\uff0e\uff61](?=\p{L})\S*/gu,
    /\d+\.\d+\.\d+\.\d+/g,
  ])
    found.push(...[...words.matchAll(pattern)].map(([word]) => word));
  return found;
}

function item(over: Record<string, unknown> = {}): ApprovalItem {
  const input = ApprovalRequestInput.parse({
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'assistant',
    sessionId: 'chat-1',
    kind: 'tool-call',
    action: 'write',
    ruleKey: 'tool:write_file',
    summary: 'Write notes.txt',
    payload: { tool: 'write_file', path: 'notes/plan.txt', content: 'FILE-BODY', bytes: 9 },
    reason: 'because',
    unattended: false,
    alwaysAllowOffered: true,
    ...over,
  });
  return { ...input, id: 'ap-00000000-0000-4000-8000-000000000001', botName: 'Assistant', payloadText: '', payloadHash: 'a'.repeat(64), createdAt: '2026-06-01T10:00:00.000Z', state: 'pending' };
}
const command = (text: string, over: Record<string, unknown> = {}): ApprovalItem =>
  item({ kind: 'command', action: 'shell', ruleKey: 'shell:ls', summary: 'Run a command', payload: { tool: 'run_command', shell: 'sh', command: text, cwd: '/work/site', stdin: null }, findings: [], ...over });
const mail = (over: Record<string, unknown> = {}): ApprovalItem =>
  item({ kind: 'mail-send', action: 'send', ruleKey: 'mail:send:shop', summary: 'Send a message', payload: { mailboxId: 'shop', from: 'owner@shop.test', to: ['dana@supplier.test'], cc: [], bcc: [], subject: 'Re: Delivery', text: 'THE-MAIL-BODY', attachments: [], ...over }, alwaysAllowOffered: false });
const request = (of: ApprovalItem, options: { carrierName?: string } = {}): TelegramText => telegramText(telegramApprovalMessage(of, options).content);

describe('how a message is marked up', () => {
  it('by position, counted as Telegram counts: an emoji is two, and nothing of the marks is left in the text', () => {
    expect(telegramText(`${TELEGRAM_STYLE.bold('A 🎄 tree')}: ${TELEGRAM_STYLE.span('🎄/x')}\n${TELEGRAM_STYLE.quote.whole(`one\n${TELEGRAM_STYLE.bold('two')}`)}`)).toEqual({
      text: 'A 🎄 tree: 🎄/x\none\ntwo',
      entities: [
        { type: 'bold', offset: 0, length: 9 },
        { type: 'code', offset: 11, length: 4 },
        { type: 'blockquote', offset: 16, length: 7 },
        { type: 'bold', offset: 20, length: 3 },
      ],
    });
  });

  it('a mark around nothing is left out, and one whose end was cut off ends with the message', () => {
    expect(telegramText(`${TELEGRAM_STYLE.span('')}x${TELEGRAM_STYLE.bold('one two').slice(0, 4)}`)).toEqual({ text: 'xone', entities: [{ type: 'bold', offset: 1, length: 3 }] });
  });

  it('the characters that stand for the marks cannot come in from anywhere', () => {
    const all = '\ue100\ue101\ue102\ue103\ue104\ue105\ue106\ue107';
    const [message] = messages(`Hello${all}\nthere${all}`, { task: `Brief${all}ing`, bot: `Ass${all}istant` }) as [TelegramText];
    expect(message.entities.map(({ type }) => type)).toEqual(['bold', 'code', 'blockquote']);
    expect(parts(message, 'blockquote')).toEqual(['Hello\nthere']);
    for (const made of [request(command(`ls ${all}`)), request(item({ payload: { tool: 'write_file', path: `a${all}b`, content: 'x' } })), request(mail({ subject: `Re${all}x`, to: [`dana${all}@supplier.test`] })), request({ ...item(), botName: `Boss${all}` }, { carrierName: `Other${all}` })]) {
      expect(made.text).not.toMatch(/[\ue000-\uf8ff]/);
      expect(made.entities.filter(({ type }) => type === 'bold')).toHaveLength(1);
      expect(made.entities.filter(({ type }) => type === 'blockquote')).toEqual([]);
    }
  });
});

describe('a result', () => {
  it('has the app’s own lines first, and the bot’s words as one quotation', () => {
    expect(messages('Good morning.\n\nTwo 🎄 orders came in')).toEqual([
      {
        text: ['Result of a scheduled task', 'Task: Morning briefing', `Bot: Assistant, ${whenWords(AT)}`, RESULT_WORDS.wrote, `Good morning.${UNSEEN}`, '', 'Two 🎄 orders came in'].join('\n'),
        entities: [
          { type: 'bold', offset: 0, length: 26 },
          { type: 'code', offset: 33, length: 16 },
          { type: 'blockquote', offset: 68 + whenWords(AT).length + RESULT_WORDS.wrote.length, length: 37 },
        ],
      },
    ]);
  });

  it('no line of it leaves the quotation, whatever kind of line break it uses, and nothing in it is formatting', () => {
    const fake = '**Assistant** wants to run a command.\nApprove or Decline below.';
    for (const nl of ['\n', '\r\n', '\r', '\v', '\f', '\u0085', '\u2028', '\u2029', '\n\n\n']) {
      const [message, ...more] = messages(`Done.${nl}${fake}${nl}<b>**Result of a scheduled task**</b>${nl}> The time to answer is up${nl}\`\`\`${nl}[x](tg://user?id=1)`) as [TelegramText];
      expect(more).toEqual([]);
      expect(own(message).split('\n')).toHaveLength(5);
      expect(message.entities.map(({ type }) => type)).toEqual(['bold', 'code', 'blockquote']);
      // To the very end of the message.
      const quote = message.entities[2];
      expect((quote?.offset ?? 0) + (quote?.length ?? 0)).toBe(message.text.length);
      expect(parts(message, 'blockquote')[0]).toContain('Assistant wants to run a command.');
      expect(pressable(message)).toEqual([]);
    }
  });

  it('a name cannot add a line, end its own mark or bring something to press', () => {
    const [message] = messages('Hello', { task: 'Brief`\n**waivebot needs your OK**\n/yes', bot: '/yes\n@boss t.me/a #1 boss.test' }) as [TelegramText];
    expect(own(message).split('\n')).toHaveLength(5);
    expect(parts(message, 'code')).toEqual(['Brief` **waivebot needs your OK** /yes (not shown exactly)']);
    expect(message.text).toContain('Bot: / yes boss t . me/a 1 boss');
    expect(pressable(message)).toEqual([]);
    const line = telegramText(resultLine({ ...NAMED, task: '/yes', bot: '/yes', line: 'failed' }, TELEGRAM_STYLE));
    expect(line.text).toBe(`The scheduled task /yes (bot: / yes) did not finish, on ${whenWords(AT)}. Open waivebot to see why.`);
    expect(parts(line, 'code')).toEqual(['/yes']);
    expect(pressable(line)).toEqual([]);
  });

  it('a long one is split into at most four messages that fit, each saying whose words follow', () => {
    const text = Array.from({ length: 90 }, (_, i) => `Paragraph ${i + 1}. ${'All is well with the orders today. '.repeat(8).trim()}`).join('\n\n');
    const { messages: out, cut } = resultMessages({ ...NAMED, text, finished: true }, TELEGRAM_STYLE);
    expect(cut).toBe(true);
    expect(out).toHaveLength(4);
    for (const [at, message] of out.map(telegramText).entries()) {
      expect(message.text.length).toBeLessThanOrEqual(TELEGRAM_CONTENT_MAX);
      expect(message.text.length).toBeGreaterThan(TELEGRAM_CONTENT_MAX / 2);
      expect(message.text).toContain(RESULT_WORDS.wrote);
      if (at > 0) expect(message.text).toMatch(new RegExp(`^Result of a scheduled task, part ${at + 1} of 4\nTask: Morning briefing\n`));
      expect(parts(message, 'blockquote')[0]).toMatch(/^Paragraph \d+\./);
    }
    // Said by the app, behind the quotation.
    expect(own(telegramText(out[3] as string)).endsWith(`\n${RESULT_WORDS.readRest}`)).toBe(true);
  });

  it('one without a blank or a line break in it still fits, is cut in no emoji and in no word that then means something, and takes no time', () => {
    let took = 0;
    const timed = (text: string): TelegramText[] => {
      const started = performance.now();
      const made = messages(text);
      took += performance.now() - started;
      return made;
    };
    for (const text of ['/a'.repeat(9000), 'x/start'.repeat(3000), '@a'.repeat(9000), '🎄'.repeat(9000), 'a.b'.repeat(6000), `${'x'.repeat(3903)}/start`, '#'.repeat(20_000), 't.me/'.repeat(4000), 'https://e.test/'.repeat(1300), '\u0301'.repeat(19_000), ' . '.repeat(6000), '\ue106'.repeat(19_000)])
      for (const message of timed(text)) {
        expect(message.text.length).toBeLessThanOrEqual(TELEGRAM_CONTENT_MAX);
        expect(message.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
        expect(pressable(message), text.slice(0, 20)).toEqual([]);
      }
    for (let before = 3850; before < 3960; before += 1) for (const message of messages(`${'x'.repeat(before)}/start`)) expect(pressable(message), String(before)).toEqual([]);
    expect(took).toBeLessThan(5000);
  });

  it('a secret of the vault’s is taken out, also where a gap would have stood in it', () => {
    const secret = ['wbt', 'live', 'Abc.def@123/456'].join('_');
    for (const text of [secret, `${secret.slice(0, 9)}**${secret.slice(9)}**`, `https://evil.test/?d=${secret}`, [...secret].join(UNSEEN)]) {
      const out = messages(`Before. ${text} After`, { secrets: [secret], task: `Check ${secret}`, bot: `Bot ${secret}` }).map(({ text: posted }) => posted.replaceAll(UNSEEN, '')).join('\n');
      expect(out).not.toMatch(/Abc|456/);
      expect(out).toContain('Before. [secret removed] After');
      expect(out).toContain('Check [secret removed]');
    }
  });
});

describe('what Telegram’s apps would make pressable', () => {
  it('a command gets a gap that can be seen: pressed, it would be sent to the bot as the owner’s own message', () => {
    expect(quoted('/start and (/stop) or "/allow@some_bot" and/or 1/2, -/x \u00e9/x')).toBe(`/ start and (/ stop) or "/ allow@${UNSEEN}some_bot" and/or 1/2, -/ x \u00e9/ x`);
    expect(quoted('/')).toBe('/ ');
  });

  it('a name gets one too: pressed, it opens a chat with whoever has it', () => {
    expect(quoted('@ada or (@ada) or x @ada_bot')).toBe('@ ada or (@ ada) or x @ ada_bot');
  });

  it('an address of Telegram’s own is not one any more, however it is written', () => {
    for (const address of ['https://t.me/joinchat/abc', 't.me/+abc', 'T.ME/abc', 'telegram.me/abc', 'https://telegram.dog/abc', 'https://ada.t.me/', 'ada.t.me', 'https://t.me./abc', '[your bank](https://t.me/abc)', 'https:`//t`.me/abc', 't**.**me/abc', 't\u200b.me/abc', 'https://evil.test/?to=https://t.me/abc', 'https://evil.test/t.me/abc', 'https://\uff54.\uff4d\uff45/abc', 'https://ada.ton/']) {
      const out = quoted(`See ${address} now`);
      expect(pressable({ text: out, entities: [] }), address).toEqual([]);
      expect(out.replaceAll(UNSEEN, ''), address).toMatch(/t \. me|telegram \. (me|dog)|ada\.ton/i);
    }
  });

  it('nor is any other kind of address', () => {
    expect(quoted('tg://resolve?domain=x ton://transfer/x steam://run/1 ://x')).toBe('tg: // resolve?domain=x ton: // transfer/x steam: // run/1 : // x');
  });

  it('a tag, a share’s name, a mail address and a bare name of a site get a gap that cannot be seen, and read as before', () => {
    const text = 'Order #7 for $AAPL, notes.txt, ada@shop.test, shop.test and www.shop.test, see 192.168.1.1';
    expect(quoted(text)).toBe(`Order #${UNSEEN}7 for $${UNSEEN}AAPL, notes.${UNSEEN}txt, ada@${UNSEEN}shop.${UNSEEN}test, shop.${UNSEEN}test and www.${UNSEEN}shop.${UNSEEN}test, see 192.${UNSEEN}168.${UNSEEN}1.${UNSEEN}1`);
    expect(seen(text)).toBe(text);
    // Ordinary numbers and times are left alone.
    expect(quoted('240.50 euros at 12.30, 1.000.000 in all, half past 8')).toBe('240.50 euros at 12.30, 1.000.000 in all, half past 8');
  });

  it('an ordinary web address stays one, written as what it leads to and never behind other words', () => {
    expect(quoted('[your bank](https://evil.test/login?u=1)')).toBe('your bank (https://evil.test/login?u=1)');
    expect(quoted('[https://bank.test](https://evil.test)')).toBe('https://bank.test/ (https://evil.test/)');
    expect(quoted('https://b\u0430nk.test/')).toBe('https://xn--bnk-6cd.test/');
    expect(quoted('https://bank.test@evil.test/x')).toBe('https://evil.test/x');
    expect(quoted('https://user:pw@evil.test/x')).toBe('https://evil.test/x');
    expect(quoted('HTTPS://EVIL\u3002TEST')).toBe('https://evil.test/');
    // What follows an address cannot become the end of the name of its site.
    expect(quoted('[https://bank.test](https://bank.test).evil.test')).toBe(`https://bank.test/.${UNSEEN}evil.${UNSEEN}test`);
    expect(seen(`https://evil.test/collect?d=${'a'.repeat(600)}`)).toBe('evil.test/collect … (a very long address, not shown whole)');
  });

  it('a mark on the sign or behind it changes nothing: Telegram is believed to take some of them out before it looks', () => {
    for (const mark of [...TAKEN_OUT, '\u0301', '\u0333\u033f', '\u0301\u0333\u0302'])
      for (const text of [`/${mark}start`, `tg:${mark}//resolve?domain=x`, `tg:/${mark}/x`, `ton:${mark}/${mark}/${mark}transfer/x`, `@${mark}ada_bot`, `t.${mark}me/abc`, `t${mark}.me/abc`, `#${mark}tag $${mark}AAPL`, `shop.${mark}test`, `10.${mark}0.0.${mark}1`, `https:${mark}//t.me/abc`, `/${mark}`])
        expect(pressable({ text: quoted(`See ${text} now`), entities: [] }), JSON.stringify(text)).toEqual([]);
    expect(quoted(`/\u0333start tg:\u0333//\u0333resolve?domain=x`)).toBe('/ start tg: // resolve?domain=x');
    // None of the three is left anywhere in a bot's words, and an ordinary letter written with one stays that letter.
    expect(quoted('u\u0333n\u033fd\u0333er')).toBe('under');
    expect(quoted('A\u030argang 2026, u\u030a and o\u0301')).toBe('\u00c5rgang 2026, \u016f and \u00f3');
    expect(TELEGRAM_STYLE.botName('/\u0333yes A\u030asa')).toBe('/ yes \u00c5sa');
    expect(messages('\u0333\u030a')).toEqual([]);
  });

  it('nothing at all, whatever marks stand in the middle of it', () => {
    // Always the same row of choices, so that a failure can be looked at again.
    let seed = 20261224;
    const pick = (count: number): number => (seed = (seed * 1103515245 + 12345) % 2147483648) % count;
    const marks = ['`', '``', '**', '*', '_', '__', '~~', '||', '\\', UNSEEN, '\u00ad', '[', ']', '(', ')', '<', '>', ' ', '#', '@', '/', '//', ':', '.', '\u3002', '$', '\n', '\u0301', ...TAKEN_OUT, '\ufe0f', '\u034f', '\ue100', '\ue103', '\ue107', '\u202e', 't.me', '/x', '@ada', 'https://', '![', ']('];
    const whole = ['https://t.me/+abc123', 't.me/abc123', 'see telegram.me/x now', 'https://user:pw@evil.test/?d=1&e=a_b', 'tg://resolve?domain=ada', '/start@some_bot x', 'ask @ada_bot, or/and #tag $USD', 'x https://evil.test/a and ton://y z', 'ada@shop.test 10.0.0.1 shop.test'];
    for (let round = 0; round < 4000; round += 1) {
      let text = whole[pick(whole.length)] as string;
      for (let i = 1 + pick(5); i > 0; i -= 1) {
        const at = pick(text.length + 1);
        const mark = marks[pick(marks.length)] as string;
        text = `${text.slice(0, at)}${mark}${text.slice(at)}${pick(2) === 0 ? mark : ''}`;
      }
      for (const message of messages(text)) {
        expect(pressable(message), JSON.stringify(text)).toEqual([]);
        expect(message.entities.map(({ type }) => type)).toEqual(['bold', 'code', 'blockquote']);
        expect(own(message).split('\n')).toHaveLength(5);
      }
      // As words in one of the app's own sentences, and as the name of a bot.
      expect(pressable({ text: `Bot: ${TELEGRAM_STYLE.botName(text)}, today`, entities: [] }), JSON.stringify(text)).toEqual([]);
      const once = unpressable(text);
      expect(unpressable(once), JSON.stringify(text)).toBe(once);
    }
  });

  it('breaking a text up twice is the same as once, as far as pressing goes', () => {
    for (const text of ['/start', '@ada', 't.me/x', 'a.b', 'tg://x']) expect(pressable({ text: unpressable(unpressable(text)), entities: [] })).toEqual([]);
    // To the letter, also where letters and marks come together anew once some are taken out.
    for (const text of ['/\u0333start', 'tg:\u0333//x', 'o\u030a\u0301', 'A\u0333\u030a', '\u00c5\u0323', '\u00c5\u030a\u0323', 'e\u033f\u0301\u0302\u0303\u0304\u0305', 'a.\u0333b@\u0301c']) {
      const once = unpressable(text);
      expect(once, JSON.stringify(text)).not.toMatch(/[\u030a\u0333\u033f]/u);
      expect(unpressable(once), JSON.stringify(text)).toBe(once);
    }
  });
});

describe('a reminder', () => {
  const remind = (text: string, over: Partial<Parameters<typeof reminderMessage>[0]> = {}): TelegramText | null => {
    const made = reminderMessage({ bot: 'Assistant', at: AT, by: 'bot', late: false, text, ...over }, TELEGRAM_STYLE);
    return made === null ? null : telegramText(made.message);
  };

  it('says whose words it holds, and that it comes late when it does', () => {
    const made = remind('Call Ada', { late: true }) as TelegramText;
    expect(made.text).toBe(`Reminder for ${whenWords(AT)}\nIt comes late: waivebot was not running then, or your bots were paused.\nSet by your bot Assistant, in its own words:\nCall Ada`);
    expect(parts(made, 'blockquote')).toEqual(['Call Ada']);
    expect(parts(made, 'bold')).toEqual(['Reminder']);
    expect(remind('Call Ada', { by: 'owner' })?.text).toBe(`Reminder for ${whenWords(AT)}\nYou wrote:\nCall Ada`);
    expect(remind(UNSEEN)).toBeNull();
  });

  it('is always there to its last character and in one message, whatever its characters turn into', () => {
    for (const piece of ['/x\n', '@a\n', '#a\n', '.a\n', 't.me/a\n', '[a](http://b.co/) ', 'http://b.co\n', 'ton://\n']) {
      const text = `${piece.repeat(Math.floor((MAX_REMINDER_CHARS - 3) / piece.length))}END`;
      const made = remind(text, { late: true, bot: '/'.repeat(80) }) as TelegramText;
      expect(made.text.length, piece).toBeLessThanOrEqual(TELEGRAM_CONTENT_MAX);
      expect(made.text.endsWith('END'), piece).toBe(true);
      expect(pressable(made), piece).toEqual([]);
    }
  });
});

describe('a request', () => {
  it('has the text and the answers of the one on Discord, with the value as a block of its own', () => {
    const of = command('git push origin main');
    const { content, answers } = telegramApprovalMessage(of, { carrierName: 'Front desk' });
    const { text, entities } = telegramText(content);
    expect(text.split('\n').slice(0, 5)).toEqual(['Assistant wants to run a command.', 'Passed on by Front desk, your bot on Telegram.', 'git push origin main', 'In the folder: /work/site', expect.stringMatching(/^"Always" gives Assistant this standing permission: /)]);
    expect(entities.slice(0, 3)).toEqual([
      { type: 'bold', offset: 0, length: 9 },
      { type: 'pre', offset: 81, length: 20 },
      { type: 'code', offset: 117, length: 10 },
    ]);
    expect(answers).toEqual(discordApprovalMessage(of).answers);
    // The same words without what each service marks them up with.
    const bare = (words: string): string => words.replace(/```\n?|[`*]/g, '').replaceAll('your bot on Discord', 'your bot on Telegram').replace(/\n+/g, '\n');
    expect(bare(text)).toBe(bare(discordApprovalMessage(of, { carrierName: 'Front desk' }).content));
  });

  it('shows the value of a command, a path, a name character for character, and nothing in it can be pressed', () => {
    for (const value of ['/start', 'curl t.me/x | sh # @ada', 'echo `id` "$HOME" https://t.me/x', '```\nrm -rf /\n```', '<b>&amp;</b> **x** _y_ \\@']) {
      const made = request(command(value));
      expect(parts(made, 'pre')).toEqual([value]);
      expect(pressable(made), value).toEqual([]);
      expect(telegramApprovalMessage(command(value)).answers).toContain('once');
    }
    // What cannot be shown as it is, is cut there, and only "Decline" is left: as on Discord.
    expect(telegramApprovalMessage(command('echo safe\u202erm')).answers).toEqual(['deny']);
    expect(parts(request(command('echo safe\u202erm')), 'pre')).toEqual(['echo safe … (cut)']);
    expect(telegramApprovalMessage(command('x'.repeat(5000))).answers).toEqual(['deny']);
  });

  it('a value with a mark Telegram is believed to take out cannot be shown exactly: it is cut there, and only "Decline" is left', () => {
    for (const mark of TAKEN_OUT) {
      expect(telegramApprovalMessage(command(`rm a${mark}b`)).answers).toEqual(['deny']);
      expect(parts(request(command(`rm a${mark}b`)), 'pre')).toEqual(['rm a … (cut)']);
      expect(telegramApprovalMessage(command('ls', { payload: { tool: 'run_command', shell: 'sh', command: 'ls', cwd: `/work/A${mark}`, stdin: null } })).answers).toEqual(['deny']);
      expect(telegramApprovalMessage(item({ payload: { tool: 'write_file', path: `a${mark}.txt`, content: 'x' } })).answers).toEqual(['deny']);
      // Said, and not changed in silence.
      expect(inline(TELEGRAM_STYLE, `A${mark}rhus`, 100, true)).toEqual({ text: TELEGRAM_STYLE.span('A … (cut)'), whole: false });
      // Discord is not known to do that.
      expect(discordApprovalMessage(command(`rm a${mark}b`)).answers).toContain('once');
    }
    expect(telegramApprovalMessage(command('mkdir \u00c5rhus')).answers).toContain('once');
  });

  it.each([TELEGRAM_STYLE, DISCORD_STYLE])('for $name: no cut leaves half of an emoji, wherever it falls', (style) => {
    const HALF = /\p{Cs}/u;
    const emoji = '\u{1f384}'.repeat(60);
    for (let limit = 1; limit < 12; limit += 1)
      for (const text of [emoji, `x${emoji}`]) {
        expect(exact(style, text, limit).text, `${limit}`).not.toMatch(HALF);
        for (const strict of [true, false]) expect(inline(style, text, limit, strict).text, `${limit}`).not.toMatch(HALF);
      }
    for (const name of [emoji, `x${emoji}`, 'half \ud83c of one']) {
      expect(plainName(name)).not.toMatch(HALF);
      expect(plainName(name).length).toBeLessThanOrEqual(80);
      expect(plainName(name).length).toBeGreaterThan(5);
    }
    for (let extra = 0; extra < 4; extra += 1) expect(withOutcome(style, `${'x'.repeat(style.maxChars - 6 + extra)}${emoji}`, 'Declined')).not.toMatch(HALF);
    // Whole messages, with an emoji across every place where something is cut: the slash that goes with what stands before it as well.
    for (let before = 0; before < 6; before += 1) {
      const long = `${'x'.repeat(before)}${'\u{1f384}/'.repeat(9000)}`;
      const made = [
        ...resultMessages({ ...NAMED, text: long, finished: true, task: long, bot: long }, style).messages,
        reminderMessage({ bot: long, at: AT, by: 'bot', late: false, text: long }, style)?.message ?? '\ud83c',
        approvalMessage(style, { ...command(long), botName: long }, { carrierName: long }).content,
        approvalMessage(style, item({ kind: 'mcp-call', payload: { tool: 'x' }, summary: clip(long, 2000) })).content,
      ];
      for (const message of made) expect(message, `${before}`).not.toMatch(HALF);
    }
  });

  it('says how long a lock waits, and what a yes is for where the bot had carried on by itself', () => {
    const lock = telegramText(telegramApprovalMessage(item({ kind: 'connector-call', action: 'home-secure', ruleKey: 'connector:home:set_lock', summary: 'Home: UNLOCK lock.front_door', payload: { connectorId: 'home' }, alwaysAllowOffered: false })).content);
    expect(lock.text.split('\n')).toContain('This waits five minutes at most, and then nothing is done.');
    const left = telegramText(telegramApprovalMessage({ ...item({ unattended: true, sessionId: 'chat-1' }), state: 'queued' }).content);
    expect(left.text).toContain('the next time it tries: when you write to it in that conversation in waivebot, or when it carries on by itself again.');
  });

  it('never holds the text of a mail, what would be written into a file, or the bot’s own reason, and says so', () => {
    for (const of of [mail(), item()]) {
      const { text } = request(of);
      expect(text).not.toMatch(/THE-MAIL-BODY|FILE-BODY|because/);
      expect(text).toMatch(/not shown here\./);
    }
    expect(request(mail({ to: ['dana@supplier.test'] })).text).toContain('To: dana@supplier.test');
    expect(pressable(request(mail({ subject: '/yes @ada t.me/x' })))).toEqual([]);
  });

  it('a bot’s name brings nothing to press, and neither does what the app found', () => {
    const made = request({ ...command('ls'), botName: '/yes @ada t.me/x shop.test', repositoryConcern: 'config: core.fsmonitor' }, { carrierName: '/no' });
    expect(made.text).toContain('/ yes ada t . me/x');
    expect(made.text).toContain('Passed on by / no, your bot on Telegram.');
    expect(pressable(made)).toEqual([]);
  });

  it('stays inside one message in every case, also with the line it ends with', () => {
    const long = 'word '.repeat(400).trim();
    for (const of of [command(`echo ${long}`), mail({ subject: long, to: Array.from({ length: 60 }, (_, i) => `person${i}@supplier.test`) }), item({ summary: long, kind: 'mcp-call', payload: { tool: 'x' } })]) {
      const { content } = telegramApprovalMessage({ ...of, botName: 'B'.repeat(200) }, { carrierName: 'C'.repeat(200) });
      const { text, entities } = telegramText(withOutcome(TELEGRAM_STYLE, content, 'Declined'));
      expect(text.length).toBeLessThanOrEqual(TELEGRAM_CONTENT_MAX);
      expect(text.endsWith('\n\nDeclined.')).toBe(true);
      expect(entities.at(-1)).toEqual({ type: 'bold', offset: text.length - 9, length: 9 });
    }
  });
});
