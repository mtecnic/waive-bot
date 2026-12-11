import { describe, expect, it } from 'vitest';
import { MAX_MENTIONS, parseMentions } from '../../src/shared/mentions';

const BOTS = [
  { id: 'assistant', name: 'Assistant' },
  { id: 'sales', name: 'Sales' },
  { id: 'sales-helper', name: 'Sales Helper' },
  { id: 'books', name: 'Buchhaltung Müller' },
];

describe('parseMentions', () => {
  it('finds a bot named with @ and takes the mention out of the text', () => {
    expect(parseMentions('@Sales what sold best last week?', BOTS)).toEqual({ botIds: ['sales'], stripped: 'what sold best last week?' });
    expect(parseMentions('What sold best, @Sales?', BOTS)).toEqual({ botIds: ['sales'], stripped: 'What sold best, ?' });
    expect(parseMentions('@Sales, what sold best?', BOTS)).toEqual({ botIds: ['sales'], stripped: 'what sold best?' });
  });

  it('matches without regard to case, by name or by id', () => {
    expect(parseMentions('@sales and @ASSISTANT: compare notes', BOTS).botIds).toEqual(['sales', 'assistant']);
    expect(parseMentions('@sales-helper please check', BOTS)).toEqual({ botIds: ['sales-helper'], stripped: 'please check' });
  });

  it('lets the longest name win', () => {
    expect(parseMentions('@Sales Helper draft the reply', BOTS)).toEqual({ botIds: ['sales-helper'], stripped: 'draft the reply' });
    expect(parseMentions('@Sales helps a lot', BOTS).botIds).toEqual(['sales']);
    expect(parseMentions('@Buchhaltung Müller bitte prüfen', BOTS)).toEqual({ botIds: ['books'], stripped: 'bitte prüfen' });
  });

  it('needs a word boundary on both sides', () => {
    // An address is not a mention, and neither is a longer word that starts with a name.
    expect(parseMentions('write to info@sales.example', BOTS).botIds).toEqual([]);
    expect(parseMentions('ask the @Salesman', BOTS)).toEqual({ botIds: [], stripped: 'ask the @Salesman' });
    expect(parseMentions('ask @Sales_2', BOTS).botIds).toEqual([]);
    expect(parseMentions('(@Sales) and "@Assistant".', BOTS).botIds).toEqual(['sales', 'assistant']);
    expect(parseMentions('@Müllerin', [{ id: 'm', name: 'Müller' }]).botIds).toEqual([]);
  });

  it('ignores anything inside a code span or a fenced block', () => {
    expect(parseMentions('run `notify @Sales` then ask @Assistant', BOTS)).toEqual({ botIds: ['assistant'], stripped: 'run `notify @Sales` then ask' });
    const fenced = 'look:\n```\n@Sales\n```\n@Assistant what is this?';
    expect(parseMentions(fenced, BOTS)).toEqual({ botIds: ['assistant'], stripped: 'look:\n```\n@Sales\n```\nwhat is this?' });
    expect(parseMentions('``a ` @Sales`` and\n~~~\n@Assistant\n~~~', BOTS).botIds).toEqual([]);
    // A fence that is never closed runs to the end.
    expect(parseMentions('@Sales see\n```js\nconst a = "@Assistant";', BOTS).botIds).toEqual(['sales']);
    // A lone backtick opens nothing.
    expect(parseMentions("it's a ` here, @Sales", BOTS).botIds).toEqual(['sales']);
  });

  it('names each bot once, in the order first named', () => {
    expect(parseMentions('@Sales @Assistant @sales again', BOTS)).toEqual({ botIds: ['sales', 'assistant'], stripped: 'again' });
  });

  it('names at most six bots and leaves a seventh mention in the text', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ id: `bot-${i}`, name: `Bot${i}` }));
    const text = many.map((bot) => `@${bot.name}`).join(' ') + ' go';
    const parsed = parseMentions(text, many);
    expect(parsed.botIds).toHaveLength(MAX_MENTIONS);
    expect(parsed.botIds).toEqual(many.slice(0, 6).map((bot) => bot.id));
    expect(parsed.stripped).toBe('@Bot6 @Bot7 go');
  });

  it('leaves text without a mention exactly as it is', () => {
    for (const text of ['', 'no mention here', '  spaced  ', 'an @ alone', '@Nobody hello']) {
      expect(parseMentions(text, BOTS)).toEqual({ botIds: [], stripped: text });
    }
    expect(parseMentions('@Sales hi', [])).toEqual({ botIds: [], stripped: '@Sales hi' });
  });
});
