import { describe, expect, it } from 'vitest';
import { cleanFile, cleanSettings, isEdited, isSettled, settleFile } from '../../../src/main/backup/clean';
import { OpenedSecrets, secretOwner, secretParts, travels } from '../../../src/main/backup/secrets';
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
    // Everything else stays, the levels among it: they are taken back when it is opened, so that each can be named (switches.ts).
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
    // Whether a conversation has read other people's words is not said by the file. Without a word about it, it counts as having.
    expect(cleanFile('sessions/a.state.json', '{"takenIn":[],"a":1}')).toBe('{"a":1}\n');
    expect(cleanFile('sessions/a.state.json', 'half a fi')).toBeNull();
    expect(cleanFile('results/telegram.json', '{"waiting":[1],"choices":[2]}')).toBe('{"waiting":[],"choices":[2],"heldBack":null}\n');
    // A package that is on would be started, and switch its server on again, at the next start. One that was stopped stays so.
    expect(cleanFile('plugins/installed.json', '{"version":1,"plugins":[{"name":"a","state":"enabled"},{"name":"b","state":"blocked"}]}')).toBe('{"version":1,"plugins":[{"name":"a","state":"installed"},{"name":"b","state":"blocked"}]}\n');
    expect(cleanFile('plugins/installed.json', '{"version":1}')).toBe('{"version":1}\n');
    // Reminders that came due would be in the bar as soon as the app opens. They wait for Resume, in both directions and however often.
    const waiting = '{"version":1,"due":[],"held":[{"id":"a"},{"id":"b"}]}\n';
    expect(cleanFile('reminders/due.json', '{"version":1,"due":[{"id":"b"}],"held":[{"id":"a"}]}')).toBe(waiting);
    expect(cleanFile('reminders/due.json', waiting)).toBe(waiting);
    expect(cleanFile('reminders/due.json', '{"version":1,"due":"no list"}')).toBe('{"version":1,"due":[],"held":[]}\n');
    expect(cleanFile('memory/a/MEMORY.md', 'any text')).toBe('any text');
    expect(isEdited('sessions/a.jsonl')).toBe(false);
  });
});

describe('files of an opened backup', () => {
  const settle = (path: string, value: unknown) => {
    const { text, again } = settleFile(path, JSON.stringify(value), (id) => (id === 'daily' ? 'Daily report' : id));
    return { value: text === null ? null : (JSON.parse(text) as unknown), again };
  };

  it('bring no skill that counts as read, and say which ones did', () => {
    const skill = (state: string) => ({ name: 'x', path: 'x', state, hash: 'a'.repeat(64), pinnedHash: 'a'.repeat(64), reviewedAt: '2026-12-01T00:00:00.000Z' });
    const { value, again } = settle('skills/manifest.json', { version: 1, skills: { read: skill('reviewed'), waiting: skill('quarantined'), stopped: skill('blocked'), withdrawn: skill('revoked'), odd: 5 } });
    const after = (state: string) => ({ name: 'x', path: 'x', state, hash: '0'.repeat(64) });
    expect(value).toEqual({ version: 1, skills: { read: after('quarantined'), waiting: after('quarantined'), stopped: after('blocked'), withdrawn: after('revoked') } });
    expect(again).toEqual([{ what: 'skills', names: ['read'], count: 1 }]);
    expect(settle('skills/manifest.json', { version: 1, skills: [] })).toEqual({ value: { version: 1, skills: {} }, again: [] });
  });

  it('send no result anywhere, and say which tasks did', () => {
    const { value, again } = settle('results/telegram.json', { version: 1, choices: [{ routineId: 'daily', to: 'owner' }, { routineId: 'gone' }, 5], reminders: { to: 'owner' }, waiting: [] });
    expect(value).toEqual({ version: 1, choices: [], reminders: null, waiting: [] });
    expect(again).toEqual([{ what: 'results-chosen', names: ['Daily report', 'gone', 'Your reminders'], count: 3 }]);
    expect(settle('results/state.json', { version: 1, choices: [], reminders: null }).again).toEqual([]);
  });

  it('are left alone where nothing in them is a yes, and left out where they cannot be read', () => {
    expect([isSettled('memory/a/MEMORY.md'), isSettled('skills/installed/x/SKILL.md'), isSettled('results/state.json')]).toEqual([false, false, true]);
    expect(settleFile('memory/a/MEMORY.md', 'any text', String)).toEqual({ text: 'any text', again: [] });
    expect(settleFile('skills/manifest.json', 'half a fi', String).text).toBeNull();
  });
});

describe('secrets on their way', () => {
  it('are known to the activity log in all their parts', () => {
    expect(secretParts('sk-just-a-key')).toEqual([]);
    expect(secretParts('{"kind":"password","username":"me","password":"pw-1","tls":{"clientKey":"pw-2"},"list":[{"token":"pw-3"}]}')).toEqual(['pw-1', 'pw-2', 'pw-3']);
  });

  it('of an opened file are remembered for the activity log, a limited number of them, and no plain words', () => {
    const inFile = new OpenedSecrets();
    for (const word of ['send_mail', 'allowed', 'read-file', '']) inFile.add(word);
    expect(inFile.values()).toEqual([]);
    for (let n = 0; n < 2000; n += 1) inFile.add(`sk-made-up-${n}`);
    expect([inFile.values().length, inFile.values()[0]]).toEqual([500, 'sk-made-up-0']);
    inFile.forget();
    expect(inFile.values()).toEqual([]);
  });

  it('do not include a pairing, and are named by what they are for', () => {
    expect(travels('relay:device')).toBe(false);
    // Whoever knows it can start that task.
    expect(travels('webhook:orders')).toBe(false);
    expect(travels('openai')).toBe(true);
    const settings = Settings.parse({ bots: [{ id: 'books', name: 'Books' }], search: { providers: [] } });
    expect(secretOwner(settings, 'botsecret:books:shop')).toBe('Books');
    expect(secretOwner(settings, 'integration:telegram')).toBe('Telegram');
    expect(secretOwner(settings, 'mailbox:gone')).toBe('gone');
  });
});
