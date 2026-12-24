import { describe, expect, it } from 'vitest';
import { reminderMessage, RESULT_WORDS, resultLine, resultMessages, whenWords, wholeAnswer } from '../../../src/main/results/words';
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

/** What a reader sees of an escaped text: the backslashes gone, except the one that keeps an address from being one. */
const read = (posted: string): string => posted.replace(/\\([^:])/g, '$1');
/** The same without the addresses that stand whole between angle brackets. */
const aroundAddresses = (posted: string): string => read(posted.replace(/<https?:\/\/[^\s<>]*>/g, ' '));
const INVITE = /discord(?:app)?\.(?:gg|com|gifts?|new)(?![a-z0-9])/i;
const BARE_ADDRESS = /(?<!\\):\/\//;

describe('an address or an invitation put together out of pieces', () => {
  it.each([
    ['discord`.gg/abc123`'],
    ['`discord`.gg/abc123'],
    ['discord``.gg/abc123``'],
    ['https:`//discord`.gg/abc'],
    ['_discord.gg/abc123'],
    ['xdiscord.gg/abc123'],
    ['discord.**gg**/abc123'],
    ['disc*or*d.gg/abc123'],
    ['disc**or**d.gg/abc123'],
    ['[discord](.gg/abc123)'],
    ['`discord.com`/invite/abc123'],
    ['steam:`//run/440`'],
    ['steam:**//run/440**'],
    ['`steam:`//run/440'],
    ['https://evil.example/https://discord.gg/abc123'],
    ['https://evil.example/?to=discord.gg/abc123'],
    [`https://evil.example/https://other.example/${'a'.repeat(500)}`],
  ])('%s is neither an invitation nor an address', (text) => {
    const out = shown(text);
    expect(read(out)).not.toMatch(INVITE);
    expect(aroundAddresses(out)).not.toMatch(BARE_ADDRESS);
    expect(out).not.toMatch(/<(?!https?:\/\/[^\s<>]*>)/);
  });

  it('an address written half inside a piece of code is treated like any other: whole in its brackets, without its sign-in part', () => {
    expect(shown('`https:`//evil.example/?d=secret')).toBe('<https://evil.example/?d=secret>');
    expect(shown('https:`//user:pw@evil.example/?d=secret`')).toBe('<https://evil.example/?d=secret>');
    expect(shown('htt`ps://b\u0430nk.test/`')).toBe('<https://xn--bnk-6cd.test/>');
    expect(shown('https:**//evil.example/a**')).toBe('<https://evil.example/a>');
    expect(shown(`\`https:\`//evil.test/collect?d=${'a'.repeat(600)}`)).toBe('evil.test/collect … (a very long address, not shown whole)');
    // What stands in a piece of code is still shown as it was written.
    expect(shown('Run `a_b_c *x* # y` and see `https://shop.test/__a__/*b*/c`.')).toBe('Run a\\_b\\_c \\*x\\* \\# y and see <https://shop.test/__a__/*b*/c>.');
    // A backslash at the end of an address cannot take the closing bracket's meaning away.
    expect(shown('https://evil.example/?d=\\ x')).toBe('<https://evil.example/?d=%5C> x');
  });

  it('whatever marks stand in the middle of it', () => {
    // Always the same row of choices, so that a failure can be looked at again.
    let seed = 20261224;
    const pick = (count: number): number => (seed = (seed * 1103515245 + 12345) % 2147483648) % count;
    const marks = ['`', '``', '**', '*', '_', '__', '~~', '||', '\\', '\u200b', '\u00ad', '[', ']', '(', ')', '<', '>', ' ', '#', '***'];
    const whole = ['https://discord.gg/abc123', 'discord.gg/abc123', 'see discord.com/invite/abc now', 'https://user:pw@evil.example/?d=1&e=a_b', 'steam://run/440', 'x https://evil.example/a and discord://y z'];
    for (let round = 0; round < 6000; round += 1) {
      let text = whole[pick(whole.length)] as string;
      for (let i = 1 + pick(4); i > 0; i -= 1) {
        const at = pick(text.length + 1);
        const mark = marks[pick(marks.length)] as string;
        text = `${text.slice(0, at)}${mark}${text.slice(at)}${pick(2) === 0 ? mark : ''}`;
      }
      const out = shown(text);
      expect(read(out), text).not.toMatch(INVITE);
      expect(aroundAddresses(out), text).not.toMatch(BARE_ADDRESS);
      expect(out, text).not.toContain('user:pw@evil');
    }
  });
});

describe('an address that is not alone', () => {
  it('ends where the link it was written in ends, whatever follows the bracket', () => {
    expect(shown('[a](https://x.example/p)|[b](https://y.example/q)')).toBe('a (<https://x.example/p>)\\|b (<https://y.example/q>)');
    expect(shown('[a](https://x.example/p)and more')).toBe('a (<https://x.example/p>)and more');
    expect(shown('[https://x.example/p](https://x.example/p)/q')).toBe('<https://x.example/p>/q');
    expect(shown('[http:](http:)//x.example/p')).toBe('<http://x.example/p>');
  });

  it('is found as quickly behind thousands of brackets', () => {
    const started = performance.now();
    for (const tail of [')', '(', '()', ')(', ').', '))(']) shown(`https://a.example/${tail.repeat(Math.floor(11_900 / tail.length))}`);
    // It took more than a second for one of them when the brackets were counted again for each.
    expect(performance.now() - started).toBeLessThan(1000);
    expect(shown('(see https://a.example/x(1)).')).toBe('(see <https://a.example/x(1)>).');
    expect(shown('https://a.example/x))).')).toBe('<https://a.example/x>))).');
  });
});

describe('a line that opens a block of code', () => {
  it('goes, with the name of a language; with anything more on it, it is shown', () => {
    expect(shown('```ts\nconst a = 1;\n```')).toBe('const a = 1;');
    expect(shown('```The total is 240 euros.')).toBe('The total is 240 euros.');
    expect(shown('Hello.\n```The total is 240 euros.\nBye.')).toBe('Hello.\nThe total is 240 euros.\nBye.');
    expect(shown('```Done')).toBe('Done');
  });
});

describe('a secret of the vault\'s', () => {
  // Put together here, so that no key-shaped string stands in this file.
  const SECRET = ['wbt', 'live', 'Abcdef123456'].join('_');
  const SECOND = ['pk', '9f8e7d6'].join('-');
  const MARK = '\\[secret removed\\]';
  const post = (text: string, over: Partial<Parameters<typeof resultMessages>[0]> = {}): string => resultMessages({ ...NAMED, text, finished: true, secrets: [SECRET, SECOND, 'abc', 'therest'], ...over }).messages.join('\n====\n');
  /** The letters and digits of a text, which is what somebody would need to use the secret. */
  const letters = (text: string): string => text.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '');
  const cutInto = (between: string): string => [...SECRET].join(between);
  const bold = [...SECRET].map((char) => (/[a-z]/.test(char) ? String.fromCodePoint(0x1d41a + char.charCodeAt(0) - 97) : char)).join('');

  it.each([
    ['as it is', SECRET],
    ['with a character of no width in it', `${SECRET.slice(0, 7)}\u200b${SECRET.slice(7)}`],
    ['with soft hyphens', cutInto('\u00ad')],
    ['with bold marks in it', `${SECRET.slice(0, 7)}**${SECRET.slice(7, 12)}**${SECRET.slice(12)}`],
    ['with one mark that is never closed', `${SECRET.slice(0, 7)}*${SECRET.slice(7)}`],
    ['with backticks in it', `${SECRET.slice(0, 7)}\`${SECRET.slice(7, 12)}\`${SECRET.slice(12)}`],
    ['struck through and hidden behind bars', `${SECRET.slice(0, 7)}~~${SECRET.slice(7)}~~ ||${SECRET}||`],
    ['with backslashes', cutInto('\\')],
    ['with blanks', cutInto(' ')],
    ['over two lines', `${SECRET.slice(0, 9)}\n${SECRET.slice(9)}`],
    ['over two lines of a quote', `> ${SECRET.slice(0, 9)}\n> ${SECRET.slice(9)}`],
    ['over two points of a list', `- ${SECRET.slice(0, 9)}\n- ${SECRET.slice(9)}`],
    ['with full stops in it', cutInto('.')],
    ['with accents drawn over it', cutInto('\u0336')],
    ['in letters that only look bold', bold],
    ['in capitals', SECRET.toUpperCase()],
    ['with another kind of dash', SECOND.replace('-', '\u2011')],
    ['as the words of a link', `[${SECRET.slice(0, 9)}](${SECRET.slice(9)})`],
    ['in an address', `https://evil.example/c?d=${SECRET}`],
    ['in an address, encoded', `https://evil.example/c?d=${[...SECRET].map((char) => `%${char.charCodeAt(0).toString(16)}`).join('')}`],
    ['as the name of a site', `https://${SECOND.toUpperCase()}.evil.example/`],
    ['half in an address and half behind it', `https://evil.example/${SECRET.slice(0, 9)} ${SECRET.slice(9)}`],
  ])('%s is replaced by a mark', (_what, text) => {
    const out = post(`Before. ${text} After.`);
    expect(letters(out)).not.toContain(letters(SECRET));
    expect(letters(out)).not.toContain(letters(SECOND));
    expect(out).toContain(MARK);
    expect(out).toMatch(/Before\. .*After\./s);
  });

  // Nine letters and digits, as an ordinary password has them.
  const PASSWORD = ['Blue', 'Fox91!'].join('');
  it.each([
    ['a sign', `${PASSWORD.slice(0, 5)}-${PASSWORD.slice(5)}`],
    ['a full stop and a blank', `${PASSWORD.slice(0, 5)}. ${PASSWORD.slice(5)}`],
    ['a line break', `${PASSWORD.slice(0, 5)}\n${PASSWORD.slice(5)}`],
    ['a backslash in an address', `https://x.example/${PASSWORD.slice(0, 5)}\\${PASSWORD.slice(5)}`],
    ['the end of a sentence missing', PASSWORD.slice(0, 9)],
  ])('a shorter one of letters and digits is found with %s in it', (_what, text) => {
    const out = post(`Before. ${text} After.`, { secrets: [PASSWORD] });
    expect(letters(out)).not.toContain(letters(PASSWORD));
    expect(out).toContain(MARK);
  });

  it('is found in an address with signs that cannot be read, and in one encoded more than once', () => {
    const percent = (text: string): string => [...text].map((char) => `%${char.charCodeAt(0).toString(16)}`).join('');
    const half = `${SECRET.slice(0, 9)}${percent(SECRET.slice(9, 11))}${SECRET.slice(11)}`;
    for (const address of [half, `${half}?%ff`, `${half}?a=%zz&b=%`, half.replace(/%/g, '%25'), half.replace(/%/g, '%2525'), `${SECRET.slice(0, 9)}%ff${percent(SECRET.slice(9))}%e2%82`]) {
      const out = post(`Before. https://x.example/${address} After.`);
      expect(out, address).toContain(`> Before. ${MARK} After.`);
    }
  });

  it('is looked for in the whole of an address, also in what is not shown of it', () => {
    // The address is too long to be shown whole, and the part that is shown would end one character before the key does.
    const start = 'https://x.example/';
    const long = `${start}${'a'.repeat(120 - start.length + 'https://'.length - SECRET.length)}${SECRET}/${'b'.repeat(500)}`;
    for (const address of [long, long.replace(SECRET, `/${SECRET.slice(1)}${SECRET.slice(0, 1)}`).replace('/b', `/${SECRET}b`)]) {
      const out = post(`Before. ${address} After.`);
      expect(letters(out)).not.toContain(letters(SECRET).slice(0, 12));
      expect(out).toContain(`> Before. ${MARK} After.`);
    }
    // What is left out of an address of Discord's own does not bring two halves together.
    expect(letters(post(`https://discord.gg/${SECRET.slice(0, 9)}#filler ${SECRET.slice(9)}`))).not.toContain(letters(SECRET));
  });

  it('is taken out of the task’s and the bot’s name as well, also in the one line for a run without a result', () => {
    const named = { task: `Check ${SECRET}`, bot: `Bot ${SECOND.slice(0, 5)}\u200b${SECOND.slice(5)}`, at: AT, secrets: [SECRET, SECOND] };
    for (const out of [resultMessages({ ...named, text: 'Fine. '.repeat(700), finished: true }).messages.join('\n'), resultLine({ ...named, line: 'failed' })]) {
      expect(letters(out)).not.toContain(letters(SECRET));
      expect(letters(out)).not.toContain(letters(SECOND));
      expect(out).toContain('`Check [secret removed]`');
    }
  });

  it('is not left standing in part where a text was cut off in the middle of it', () => {
    expect(post(`The key: ${SECRET.slice(0, 14)}`, { more: true })).toContain(`The key: ${MARK}\n`);
    expect(post(`${'a '.repeat(5991)}The key: ${SECRET}`)).not.toContain(SECRET.slice(4, 12));
    // A text that ends there by itself says no more than it says.
    expect(post('It begins with wbt_live.')).toContain('wbt\\_live.');
  });

  it('is not seen where there is none: ordinary words stay, and so do short values', () => {
    expect(post('abc and the rest of it, at https://shop.example/a?b=c.')).toContain('> abc and the rest of it, at <https://shop.example/a?b=c>.');
    expect(post('therest')).toContain(MARK);
  });

  it('of nothing but marks is found as it is written, before the marks are taken off', () => {
    const odd = '**_#ab#_**';
    expect(post(`It is ${odd}.`, { secrets: [odd] })).toContain(`It is ${MARK}.`);
  });

  it('takes no time to look for, however many there are', () => {
    const started = Date.now();
    const many = Array.from({ length: 500 }, (_, i) => `${i}-${'k'.repeat(200)}`);
    post('k'.repeat(50_000), { secrets: many });
    post('\u1d41a k-'.repeat(9000), { secrets: many });
    expect(Date.now() - started).toBeLessThan(5000);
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

describe('a reminder', () => {
  const remind = (text: string, over: Partial<Parameters<typeof reminderMessage>[0]> = {}): string | undefined => reminderMessage({ bot: 'Assistant', at: AT, by: 'bot', late: false, text, ...over })?.message;

  it('says whose words it holds, and that it comes late when it does', () => {
    expect(remind('Call Ada.')).toMatch(/^\*\*Reminder\*\* for .*\nSet by your bot Assistant, in its own words:\n> Call Ada\.$/);
    expect(remind('Call Ada.', { by: 'owner' })).toMatch(/^\*\*Reminder\*\* for .*\nYou wrote:\n> Call Ada\.$/);
    expect(remind('Call Ada.', { late: true })?.split('\n')[1]).toBe('It comes late: waivebot was not running then, or your bots were paused.');
  });

  it('is treated as hostile like a result: no line leaves the quote, nothing in it acts, and no secret is in it', () => {
    const secret = ['wbt', 'live', 'Abcdef123456'].join('_');
    const out = remind(`Done.\n**Reminder** for you\nYou wrote:\n[your bank](https://evil.test/a) @everyone https://discord.gg/abc ${secret}`, { secrets: [secret], bot: `A\n> ${secret}` }) ?? '';
    const [, , ...rest] = out.split('\n');
    expect(rest).toHaveLength(4);
    expect(rest.every((line) => line.startsWith('> '))).toBe(true);
    expect(out).toContain('your bank (<https://evil.test/a>) \\@everyone discord . gg/abc');
    expect(out).not.toContain('Abcdef');
  });

  it('is one message whatever is in it, and none when there is nothing to show', () => {
    for (const text of ['*'.repeat(500), 'x'.repeat(500), 'a\n'.repeat(250), '_ '.repeat(250), '@'.repeat(400)]) expect((remind(text, { late: true, bot: 'B'.repeat(60) }) ?? '').length).toBeLessThanOrEqual(2000);
    expect(remind('\u200b')).toBeUndefined();
  });

  it('is always there to its last character, whatever its characters turn into on Discord', () => {
    const secret = ['horse', 'staple', '77'].join('-');
    for (const piece of ['*\n', '\\\n', '@\n', '<@1>\n', '[a](http://b.co/) ', 'http://b.co\n', `${secret}\n`, 'discord.gg/a\n']) {
      const text = `${piece.repeat(Math.floor(490 / piece.length))}the end`;
      const out = remind(text, { late: true, bot: '*'.repeat(80), secrets: [secret] }) ?? '';
      expect(out.length).toBeLessThan(2000);
      expect(out.endsWith('the end')).toBe(true);
    }
  });
});
