import { describe, expect, it } from 'vitest';
import { addressText, againGroups, againText, backupCopy, botFilesText, chatText, filesText, insideText, leftOutText, levelWas, madeText, morePlacesText, moreText, passwordProblem, placeHere, placeText, sizeText, startText, tasksText, taskText } from '../../../src/renderer/src/features/backup/copy';
import { BACKUP_TEXTS, BACKUP_WINDOWS, DoAgain, RESTORE_ASK, RESTORE_STUCK } from '../../../src/shared/backup';
import type { BackupMade, PlaceOffer } from '../../../src/shared/backup';

const MADE: BackupMade = { name: 'a.waivebackup', bytes: 5_000_000, conversations: 1, secrets: 3, leftOut: { names: [], count: 0 }, secretsLeftOut: [] };

describe('the words about backups', () => {
  it('are plain: no jargon, no dashes, and nobody who says "we"', () => {
    const again = DoAgain.shape.what.options.flatMap((what) => [againText({ what }).text, againText({ what, names: ['x'], count: 3 }).text]);
    const places = (['bot-folder', 'extra-folder', 'watched-folder', 'database', 'program'] as const).flatMap((what) => [false, true].map((changes) => placeText({ id: 'p0', what, owner: 'x', was: 'y', changes })));
    const lines = [
      ...againGroups(DoAgain.shape.what.options.map((what) => ({ what }))).map((group) => group.title),
      ...(['time', 'mail', 'file', 'web'] as const).map((starts) => taskText({ name: 'x', starts })),
      ...(['mail', 'model', 'connection', 'search'] as const).map((what) => addressText({ what, name: 'x', address: 'y' })),
      ...places,
      tasksText({ total: 3, reminders: 2, on: [{ name: 'x', starts: 'time' }] }),
      filesText({ bots: ['x'], was: 'y', files: 1, bytes: 1 }),
      filesText({ bots: ['x'], was: 'y', files: 2, bytes: 1, into: 'z' }),
      levelWas('Full auto'),
      moreText(1),
      morePlacesText(1),
    ];
    const all = [...lines, ...Object.values(backupCopy), ...Object.values(BACKUP_TEXTS), ...Object.values(BACKUP_WINDOWS), ...Object.values(RESTORE_STUCK), JSON.stringify(RESTORE_ASK), ...again];
    for (const text of all) {
      expect(text).not.toMatch(/[\u2013\u2014]/);
      expect(text).not.toMatch(/\b(we|our|us|encrypt\w*|cipher|vault|scrypt|AES|directory|payload)\b/i);
    }
  });

  it('say plainly that nobody can open the file without the password', () => {
    expect(backupCopy.passwordHint).toContain('nobody can open the file, not even the people who make waivebot');
  });

  it('name sizes, counts and what is missing', () => {
    expect([0, 900, 2048, 5_000_000, 3 * 1024 ** 3, 250 * 1024 ** 3].map(sizeText)).toEqual(['0 KB', '1 KB', '2 KB', '4.8 MB', '3.0 GB', '250 GB']);
    expect(madeText(MADE)).toBe('The backup is done: a.waivebackup, 4.8 MB. Inside are your bots and settings, memory and tasks, 1 conversation, 3 saved keys and passwords.');
    expect(madeText({ ...MADE, botFiles: { files: 2, bytes: 1 } })).toContain('2 files of your bots');
    expect(leftOutText(MADE)).toBeNull();
    expect(leftOutText({ ...MADE, leftOut: { names: ['a', 'b', 'c', 'd', 'e', 'f'], count: 9 }, secretsLeftOut: ['Telegram'] })).toMatch(/a, b, c, d, e and 4 more.*Telegram/);
    expect(botFilesText(null)).toBe(backupCopy.measuring);
    expect(botFilesText({ dataBytes: 2048, botFiles: { files: 1, bytes: 1024 } })).toBe('Adds 1 file, about 1 KB. Without them the backup is about 2 KB.');
  });

  it('say what is wrong with a password only once there is one', () => {
    expect(passwordProblem('', '')).toBeNull();
    expect(passwordProblem('short', '')).toBe('The password has 5 characters. It needs at least 12.');
    expect(passwordProblem('long enough for it', '')).toBeNull();
    expect(passwordProblem('long enough for it', 'long')).toBe('The two passwords are not the same.');
    expect(passwordProblem('p\u00e4ssword long enough', 'pa\u0308ssword long enough')).toBeNull();
  });

  it('say what is in a backup, and which place on this PC is meant', () => {
    const contents = { id: '', madeAt: '', system: 'windows' as const, appVersion: '1.0.0', bots: [], conversations: 2, mailboxes: 1, secrets: 0, secretsKept: true, tasks: { total: 0, reminders: 0, on: [] }, starts: { rows: [], more: 0 }, chats: [], addresses: [], places: { rows: [], more: 0 }, again: [] };
    expect(insideText(contents, 'today')).toBe("Made today on a Windows PC with waivebot 1.0.0. 0 bots, 2 conversations, 1 mailbox, 0 saved keys and passwords. The files in the bots' folders are not in it.");
    const place: PlaceOffer = { id: 'p0', what: 'bot-folder', owner: 'Books', was: 'C:\\A' };
    expect(placeText(place)).toBe('"Books", the folder it works in');
    expect(placeText({ ...place, what: 'extra-folder' })).toBe('"Books", another folder it may read');
    expect(placeText({ ...place, what: 'extra-folder', changes: true })).toBe('"Books", another folder it may read and change files in');
    expect(placeHere(place)).toBe('"C:\\A"');
    expect(placeHere({ ...place, here: 'C:\\A' })).toBe('C:\\A');
    expect(placeHere({ ...place, here: 'C:\\B' })).toBe('C:\\B (was "C:\\A")');
    // Every path of a program is said, and where a link leads.
    const program: PlaceOffer = { ...place, what: 'program', here: 'C:\\A', leads: 'D:\\A', also: [{ was: 'C:\\x.js', here: 'D:\\x.js', leads: 'E:\\x.js' }] };
    expect(placeText(program)).toBe('"Books", the program it starts, with the files it is given');
    expect(placeHere(program)).toBe('C:\\A, a link to D:\\A; D:\\x.js, a link to E:\\x.js (was "C:\\x.js")');
    expect(placeHere({ ...place, also: [{ was: 'C:\\x.js' }] })).toBe('"C:\\A"; "C:\\x.js"');
    // Nothing is ticked beforehand, and the words do not say otherwise.
    expect(backupCopy.placesHint).toContain('Nothing is put into them. Tick the ones your bots may use again.');
  });

  it('say how many tasks there are, what starts those that are on, and where files go', () => {
    const one = { name: 'x', starts: 'mail' } as const;
    expect([
      tasksText({ total: 0, reminders: 0, on: [] }),
      tasksText({ total: 1, reminders: 0, on: [one] }),
      tasksText({ total: 2, reminders: 1, on: [] }),
      tasksText({ total: 2, reminders: 0, on: [one, one] }),
      tasksText({ total: 5, reminders: 2, on: [one] }),
    ]).toEqual([
      'No scheduled tasks.',
      '1 scheduled task, and it is on.',
      '2 scheduled tasks, none of them on. 1 reminder will be shown to you at the right time.',
      '2 scheduled tasks, all of them on.',
      '5 scheduled tasks, 1 of them on. 2 reminders will be shown to you at the right time.',
    ]);
    expect(taskText(one)).toBe('started by a mail');
    expect(filesText({ bots: ['Books'], was: '/a', files: 2, bytes: 2048, into: '/new' })).toBe('2 files, 2 KB, to /new');
    expect(filesText({ bots: ['Books'], was: '/a', files: 2, bytes: 2048 })).toContain('They stay in the backup');
  });

  it('say what would be started, connected to, and who counts as the owner in a chat', () => {
    expect((['server', 'package', 'engine', 'docker'] as const).map((what) => startText({ what, name: 'x' }))).toEqual(['add-on server', 'add-on package', 'coding program', 'the Docker image commands run in']);
    expect((['model', 'mail', 'connection', 'search'] as const).map((what) => addressText({ what, name: 'x', address: 'y' }))).toEqual(['Model service', 'Mail server of', 'Connection', 'Web search']);
    expect(chatText({ platform: 'telegram', owner: { id: '7', name: 'Sam' }, others: 1, places: 2 })).toEqual({ platform: 'Telegram', owner: '"Sam"', ownerId: 'account number 7', rest: '. 1 other person can write to it, and it answers in 2 channels and groups' });
    expect(chatText({ platform: 'discord', others: 0, places: 0 })).toEqual({ platform: 'Discord', owner: null, ownerId: 'no account counts as you', rest: '' });
    expect(chatText({ platform: 'slack', owner: { id: '7' }, others: 0, places: 0 }).owner).toBe('an account without a name');
    expect([moreText(3), morePlacesText(3)]).toEqual(['and 3 more', 'There are 3 more than can be shown here. They are left out, and you choose them again.']);
  });

  it('put what is to be done again into groups, each thing in one of them', () => {
    const groups = againGroups(DoAgain.shape.what.options.map((what) => ({ what })));
    expect(groups.flatMap((group) => group.items.map((item) => item.what)).sort()).toEqual([...DoAgain.shape.what.options].sort());
    expect(againGroups([{ what: 'levels' }, { what: 'drafts' }, { what: 'risk' }]).map((group) => group.items.map((item) => item.what))).toEqual([['levels', 'risk'], ['drafts']]);
  });

  it('list what is to be done again with names, and how many more there are', () => {
    expect(againText({ what: 'bot-folder', names: ['Books: C:\\A'], count: 3 })).toEqual({ text: 'Choose a folder for these bots. Until then they cannot work with files or commands:', names: ['"Books: C:\\A"', 'and 2 more'] });
    expect(againText({ what: 'devices' })).toEqual({ text: 'Pair your phone and other devices again.', names: [] });
    expect(againText({ what: 'drafts', count: 2 }).text).toMatch(/\(2\)\.$/);
  });
});
