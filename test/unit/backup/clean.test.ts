import { describe, expect, it } from 'vitest';
import { cleanFile, cleanSettings, isEdited } from '../../../src/main/backup/clean';
import { secretOwner, secretParts, travels } from '../../../src/main/backup/secrets';
import { Settings } from '../../../src/shared/settings';
import { makePc, dropPc, oldSettings } from './fixture';

describe('settings on their way', () => {
  const pc = makePc('clean');
  const settings = oldSettings(pc);
  dropPc(pc);

  it('lose every standing yes, and say which', () => {
    const clean = cleanSettings(settings);
    expect(clean.again).toEqual([
      { what: 'mail-rules', names: ['Books: office@example.com'], count: 1 },
      { what: 'sheet-ticks', names: ['Income'], count: 1 },
      { what: 'risk', names: ['Books', 'Helper'], count: 2 },
      { what: 'uncontained', names: ['Tools'], count: 1 },
      { what: 'sites', names: ['shop.example.com'], count: 1 },
    ]);
    expect(clean.settings.browser.allowedHosts).toEqual([]);
    const text = JSON.stringify(clean.settings);
    for (const word of ['addRowsUnasked', 'acceptsGateRisk', '"allowRiskyCombination":true', '"runUncontained":true']) expect(text).not.toContain(word);
    expect(clean.settings.mail.sendRules).toEqual([{ ...settings.mail.sendRules[0], enabled: false }]);
    // Everything else stays, the levels among it: they are shown before anything changes.
    expect(clean.settings.bots.find((bot) => bot.id === 'books')?.preset).toBe('full');
    expect(clean.settings.bots.map((bot) => bot.tools)).toEqual(settings.bots.map((bot) => bot.tools));
    // Twice is the same as once.
    expect(cleanSettings(clean.settings)).toEqual({ settings: clean.settings, again: [] });
  });
});

describe('files on their way', () => {
  it('lose what was given for a moment, and one that cannot be read is left out', () => {
    expect(cleanFile('sessions/a.state.json', '{"frozenPrompt":"x","a":1}')).toBe('{"a":1}\n');
    expect(cleanFile('sessions/a.state.json', '{"controls":{"permissionMode":"locked"}}')).toBe('{"controls":{"permissionMode":"locked"}}\n');
    expect(cleanFile('sessions/a.state.json', '{"controls":{"permissionMode":"trusted","x":1}}')).toBe('{"controls":{"x":1,"permissionMode":"ask"}}\n');
    expect(cleanFile('sessions/a.state.json', '{"controls":{"permissionMode":"something new"}}')).toBe('{"controls":{"permissionMode":"ask"}}\n');
    expect(cleanFile('sessions/a.state.json', 'half a fi')).toBeNull();
    expect(cleanFile('results/telegram.json', '{"waiting":[1],"choices":[2]}')).toBe('{"waiting":[],"choices":[2],"heldBack":null}\n');
    // A package that is on would be started, and switch its server on again, at the next start. One that was stopped stays so.
    expect(cleanFile('plugins/installed.json', '{"version":1,"plugins":[{"name":"a","state":"enabled"},{"name":"b","state":"blocked"}]}')).toBe('{"version":1,"plugins":[{"name":"a","state":"installed"},{"name":"b","state":"blocked"}]}\n');
    expect(cleanFile('plugins/installed.json', '{"version":1}')).toBe('{"version":1}\n');
    expect(cleanFile('memory/a/MEMORY.md', 'any text')).toBe('any text');
    expect(isEdited('sessions/a.jsonl')).toBe(false);
  });
});

describe('secrets on their way', () => {
  it('are known to the activity log in all their parts', () => {
    expect(secretParts('sk-just-a-key')).toEqual([]);
    expect(secretParts('{"kind":"password","username":"me","password":"pw-1","tls":{"clientKey":"pw-2"},"list":[{"token":"pw-3"}]}')).toEqual(['pw-1', 'pw-2', 'pw-3']);
  });

  it('do not include a pairing, and are named by what they are for', () => {
    expect(travels('relay:device')).toBe(false);
    expect(travels('openai')).toBe(true);
    const settings = Settings.parse({ bots: [{ id: 'books', name: 'Books' }], search: { providers: [] } });
    expect(secretOwner(settings, 'botsecret:books:shop')).toBe('Books');
    expect(secretOwner(settings, 'integration:telegram')).toBe('Telegram');
    expect(secretOwner(settings, 'mailbox:gone')).toBe('gone');
  });
});
