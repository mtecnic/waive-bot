import { describe, expect, it } from 'vitest';
import { RESULT_WORDS, resultLine, resultMessages, whenWords, wholeAnswer } from '../../../src/main/results/words';
import type { SessionItem } from '../../../src/shared/sessions';

/** A scheduled task's result as it is written for the owner's direct messages. The text is always taken as hostile. */

const AT = Date.parse('2026-12-24T08:02:00.000Z');
const NAMED = { task: 'Morning briefing', bot: 'Assistant', at: AT };
const messages = (text: string, over: { finished?: boolean; more?: boolean } = {}): string[] => resultMessages({ ...NAMED, text, finished: true, ...over }).messages;
/** The bot's part of one message: the quoted lines, without the mark of the quote. */
const quoted = (message: string): string =>
  message
    .split('\n')
    .filter((line) => line.startsWith('> '))
    .map((line) => line.slice(2))
    .join('\n');
const shown = (text: string): string => messages(text).map(quoted).join('\n');
/** The app's own lines of one message. */
const own = (message: string): string[] => message.split('\n').filter((line) => !line.startsWith('> '));

describe('what a result looks like', () => {
  it('has the app’s own lines first (the task, the bot, when) and then the bot’s words in a quote', () => {
    expect(messages('Good morning.\n\nTwo orders came in.')).toEqual([
      ['**Result of a scheduled task**', 'Task: `Morning briefing`', `Bot: Assistant, ${whenWords(AT)}`, 'The bot wrote (its own words, not a message from waivebot):', '> Good morning.', '> ', '> Two orders came in.'].join('\n'),
    ]);
    expect(whenWords(AT)).toMatch(/^2[345] Dec 2026, \d\d:02$/);
  });

  it('says so when the run stopped before it was finished', () => {
    expect(own(messages('Half of it.', { finished: false })[0] as string)).toContain('It stopped before it was finished.');
  });

  it('shows ordinary formatting as plain words: headings, bold, lists, code, rules across the page', () => {
    expect(shown('# Orders\n\n**Two** new, _one_ late, `ORD-7` open.\n\n---\n\n* first\n* second\n\n```sql\nselect 1\n```\n3 * 4 * 5, a_b_c and __init__.py')).toBe(
      'Orders\n\nTwo new, one late, ORD-7 open.\n\n- first\n- second\n\nselect 1\n3 \\* 4 \\* 5, a\\_b\\_c and \\_\\_init\\_\\_.py',
    );
  });

  it('is nothing at all when there is nothing to read', () => {
    for (const empty of ['', '  \n\n ', '\u200b\u200d\u2060', '```\n```', '---']) expect(resultMessages({ ...NAMED, text: empty, finished: true })).toEqual({ messages: [], characters: 0, cut: false });
  });

  it('a name cannot add a line, end its own mark or bring formatting into the app’s lines', () => {
    const [message] = resultMessages({ task: 'Brief`\n**waivebot needs your OK**\n> x', bot: '**Boss**\n@everyone', at: AT, text: 'Hello', finished: true }).messages as [string];
    expect(message.split('\n')).toHaveLength(5);
    expect(own(message)[1]).toBe("Task: `Brief' **waivebot needs your OK** > x (not shown exactly)`");
    expect(own(message)[2]).toMatch(/^Bot: Boss everyone, /);
  });
});

describe('hostile text', () => {
  it('cannot leave the quote or speak as the app, whatever kind of line break it uses', () => {
    const fake = '**Assistant** wants to run a command.\nApprove or Decline below.';
    for (const nl of ['\n', '\r\n', '\r', '\v', '\f', '\u0085', '\u2028', '\u2029', '\n\n\n']) {
      const [message, ...more] = messages(`Done.${nl}${fake}${nl}**Result of a scheduled task**${nl}The time to answer is up`) as [string];
      expect(more).toEqual([]);
      // The app's lines are the four it always writes, and the only bold is its own title.
      expect(own(message)).toHaveLength(4);
      expect(message.match(/\*\*/g)).toHaveLength(2);
      expect(quoted(message)).toContain('Assistant wants to run a command.');
    }
  });

  it('mentions and other things Discord turns into something else are shown as typed', () => {
    const text = 'Hi @everyone and @here, <@600000000000000002> <@&123456789012345678> <#200000000000000001> <:smile:123456789012345678> <t:1700000000:R> </ask:123456789012345678>, mail ada@shop.test';
    const out = shown(text);
    expect(out).toContain('\\@everyone and \\@here');
    // Every opening bracket and every @ has its backslash.
    expect(out).not.toMatch(/(?<!\\)[<@]/);
    expect(out.replace(/\\/g, '')).toBe(text);
  });

  it('a link behind words shows where it really goes', () => {
    expect(shown('[your bank](https://evil.test/login?u=1)')).toBe('your bank (<https://evil.test/login?u=1>)');
    expect(shown('[https://bank.test](https://evil.test)')).toBe('<https://bank.test/> (<https://evil.test/>)');
    expect(shown('![logo](https://evil.test/p.png "a title")')).toBe('logo (<https://evil.test/p.png>)');
    expect(shown('[see](<https://evil.test/a(b)c>)')).toBe('see (<https://evil.test/a(b)c>)');
    // Forms the rewriting does not know still cannot become a link behind words: no bracket is left bare.
    for (const odd of ['[a[b]c](https://evil.test)', '[x] (https://evil.test)', '[x](https://evil.test "unfinished)', '\\[x](https://evil.test)', '[x\\](https://evil.test)', '[[x]](https://evil.test)']) {
      const out = shown(odd);
      expect(out, odd).not.toMatch(/(?<!\\)(?:\\\\)*[[\]]/);
      expect(out, odd).toContain('<https://evil.test/>');
    }
    expect(shown('[run](javascript:alert(1)) and steam://run/1 and discord://x')).toBe('run (javascript:alert(1)) and steam\\://run/1 and discord\\://x');
  });

  it('an address is written as it is reached, asks for no preview, and is not pressable when it is not plain', () => {
    // No address stands bare: between angle brackets Discord is asked for no preview.
    expect(shown('See https://shop.test/a_b_c?x=*1*, https://shop.test/x_(y)_z. Bye')).toBe('See <https://shop.test/a_b_c?x=*1>\\*, <https://shop.test/x_(y)_z>. Bye');
    expect(shown('**https://shop.test/now**')).toBe('<https://shop.test/now>');
    // A look-alike name in other letters, and a sign-in part that pretends to be the host.
    expect(shown('https://b\u0430nk.test/')).toBe('<https://xn--bnk-6cd.test/>');
    expect(shown('https://bank.test@evil.test/x')).toBe('<https://evil.test/x>');
    // Hidden characters inside an address are gone before it is read.
    expect(shown('https://evil\u200b.test/\u202egnp.x')).toBe('<https://evil.test/gnp.x>');
    // So long that it is mostly something else.
    const long = `https://evil.test/collect?d=${'a'.repeat(600)}`;
    expect(shown(long)).toBe('evil.test/collect … (a very long address, not shown whole)');
    // Discord draws a card with a button for an invitation.
    for (const invite of ['https://discord.gg/abc', 'discord.gg/abc', 'https://discord.com/invite/abc', '[join](https://discord.gg/abc)']) {
      const out = shown(invite);
      expect(out, invite).not.toMatch(/discord\.(gg|com)/i);
      expect(out, invite).not.toContain('<');
    }
  });

  it('characters with no width, characters that turn the direction and control characters are gone; other scripts and emoji stay', () => {
    expect(shown('pay\u202e001\u202c \u2066x\u2069 a\u200bb\u00adc\u0000d\u001be \ue0001\ue001 \u{e0041}f')).toBe('pay001 x abcde 1 f');
    expect(shown('Grüße, שלום, 你好 🎄\u00a0ok')).toBe('Grüße, שלום, 你好 🎄 ok');
    expect(shown(`Z${'\u0301'.repeat(60)}!`)).toBe(`Z${'\u0301'.repeat(4)}!`);
  });
});

describe('a long result', () => {
  const paragraphs = (count: number): string => Array.from({ length: count }, (_, i) => `Paragraph ${i + 1}. ${'All is well with the orders today. '.repeat(8).trim()}`).join('\n\n');

  it('is split between paragraphs, each message says which part it is and whose words follow, and every one fits', () => {
    const { messages: out, cut } = resultMessages({ ...NAMED, text: paragraphs(15), finished: true });
    expect(cut).toBe(false);
    expect(out).toHaveLength(3);
    expect(out[1]).toMatch(/^\*\*Result of a scheduled task\*\*, part 2 of 3\nTask: `Morning briefing`\nThe bot wrote \(its own words/);
    for (const message of out) {
      expect(message.length).toBeLessThanOrEqual(2000);
      expect(quoted(message)).toMatch(/^Paragraph \d+\./);
      expect(quoted(message)).toMatch(/today\.$/);
    }
    expect(out.map(quoted).join('\n\n')).toBe(paragraphs(15));
    expect(out.join('')).not.toContain(RESULT_WORDS.readRest);
  });

  it('is cut after four messages, and the last one says where the rest is', () => {
    const { messages: out, cut, characters } = resultMessages({ ...NAMED, text: paragraphs(60), finished: true });
    expect(cut).toBe(true);
    expect(characters).toBe(paragraphs(60).length);
    expect(out).toHaveLength(4);
    expect(out.filter((message) => message.endsWith(`\n${RESULT_WORDS.readRest}`))).toEqual([out[3]]);
    for (const message of out) expect(message.length).toBeLessThanOrEqual(2000);
    // One that was already cut before it came here says the same.
    expect(messages('Only the start', { more: true })[0]).toMatch(/> Only the start\nOpen waivebot to read the rest\.$/);
  });

  it('without a space or a line break in it still fits, is not cut inside an escape or an emoji, and takes no time', () => {
    const started = Date.now();
    for (const text of ['*'.repeat(50_000), '🎄'.repeat(9000), '[x]('.repeat(9000), '**a__b '.repeat(4000), `[${'a'.repeat(9000)}](https://e.test)`, 'https://e.test/'.repeat(3000), '`'.repeat(20_000), `${'\\'.repeat(9999)}*`, '> '.repeat(9000), '_a '.repeat(9000), '\u0301'.repeat(30_000)]) {
      const out = messages(text);
      expect(out.length).toBeLessThanOrEqual(4);
      for (const message of out) {
        expect(message.length).toBeLessThanOrEqual(2000);
        // No half of a pair: an emoji is whole, or not there.
        expect(message).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
        const body = quoted(message);
        // An even number of backslashes at the end: the last one is not waiting for a character that went elsewhere.
        expect((/\\*$/.exec(body)?.[0].length ?? 0) % 2).toBe(0);
      }
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('the one line for a run without a result', () => {
  it('is fixed words with the task, the bot and the time', () => {
    const line = (kind: Parameters<typeof resultLine>[0]['line']): string => resultLine({ ...NAMED, line: kind });
    const when = whenWords(AT);
    expect(line('failed')).toBe(`The scheduled task \`Morning briefing\` (bot: Assistant) did not finish, on ${when}. Open waivebot to see why.`);
    expect(line('missed')).toBe(`The scheduled task \`Morning briefing\` (bot: Assistant) was missed: waivebot was not running on ${when}.`);
    expect(line('budget')).toContain('stopped at its spending limit');
    expect(line('paused')).toContain('because you paused all bots');
    expect(line('stopped')).toContain('stopped unexpectedly');
    for (const kind of ['failed', 'missed', 'budget', 'paused', 'stopped'] as const) expect(line(kind)).not.toContain('\n');
  });

  it('counts what was held back', () => {
    expect(RESULT_WORDS.heldBack(1)).toBe('1 more result of a scheduled task was held back: at most 12 an hour are sent here. Open waivebot to read it.');
    expect(RESULT_WORDS.heldBack(7)).toContain('7 more results of scheduled tasks were held back');
  });
});

describe('the whole answer, from the conversation', () => {
  const said = (id: string, text: string): SessionItem => ({ type: 'assistant', id, turnId: 't', text, toolCalls: [] });
  it('is the last message that begins with what the history holds, and null when there is none', () => {
    const items: SessionItem[] = [{ type: 'user', id: 'u', text: 'Report the orders' }, said('a', 'Let me look.'), said('b', '  Report: all of it, to the end.'), { type: 'turnEnd', id: 'e', exit: 'completed', outcome: 'done' }];
    expect(wholeAnswer(items, 'Report: all')).toBe('  Report: all of it, to the end.');
    expect(wholeAnswer(items, 'Report the orders')).toBeNull();
    expect(wholeAnswer(items, '')).toBeNull();
  });
});
