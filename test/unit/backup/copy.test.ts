import { describe, expect, it } from 'vitest';
import { addressText, againText, backupCopy, botFilesText, chatText, insideText, leftOutText, madeText, morePlacesText, moreText, passwordProblem, placeHere, placeText, sizeText, startText } from '../../../src/renderer/src/features/backup/copy';
import { BACKUP_TEXTS, BACKUP_WINDOWS, DoAgain, RESTORE_ASK, RESTORE_STUCK } from '../../../src/shared/backup';
import type { BackupMade, PlaceOffer } from '../../../src/shared/backup';

const MADE: BackupMade = { name: 'a.waivebackup', bytes: 5_000_000, conversations: 1, secrets: 3, leftOut: { names: [], count: 0 }, secretsLeftOut: [] };

describe('the words about backups', () => {
  it('are plain: no jargon, no dashes, and nobody who says "we"', () => {
    const again = DoAgain.shape.what.options.flatMap((what) => [againText({ what }).text, againText({ what, names: ['x'], count: 3 }).text]);
    const all = [...Object.values(backupCopy), ...Object.values(BACKUP_TEXTS), ...Object.values(BACKUP_WINDOWS), ...Object.values(RESTORE_STUCK), JSON.stringify(RESTORE_ASK), ...again];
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

  it('say what is in a backup, and never pass over that a folder has the same path here', () => {
    const contents = { id: '', madeAt: '', system: 'windows' as const, appVersion: '1.0.0', bots: [], conversations: 2, mailboxes: 1, secrets: 0, secretsKept: true, starts: { rows: [], more: 0 }, chats: [], addresses: { rows: [], more: 0 }, places: { rows: [], more: 0 }, again: [] };
    expect(insideText(contents, 'today')).toBe("Made today on a Windows PC with waivebot 1.0.0. 0 bots, 2 conversations, 1 mailbox, 0 saved keys and passwords. The files in the bots' folders are not in it.");
    const place: PlaceOffer = { id: 'p0', what: 'bot-folder', owner: 'Books', was: 'C:\\A' };
    expect(placeText(place)).toBe('Books, the folder it works in');
    expect(placeHere(place)).toContain('choose it again');
    expect(placeHere({ ...place, here: 'C:\\A', exists: true })).toContain('The same place as before, on this PC. This folder is already on this PC, with what is in it now.');
    expect(placeHere({ ...place, here: 'C:\\B' })).toBe('C:\\B (was C:\\A). It does not exist yet and is made when it is needed.');
  });

  it('say what would be started, connected to, and who counts as the owner in a chat', () => {
    expect((['server', 'package', 'engine', 'docker'] as const).map((what) => startText({ what, name: 'x' }))).toEqual(['add-on server', 'add-on package', 'coding program', 'the Docker image commands run in']);
    expect((['model', 'mail'] as const).map((what) => addressText({ what, name: 'x', address: 'y' }))).toEqual(['Model service', 'Mail server of']);
    expect(chatText({ platform: 'telegram', owner: { id: '7', name: 'Sam' }, others: 1, places: 2 })).toEqual({ platform: 'Telegram', owner: 'Sam', ownerId: 'account number 7', rest: '. 1 other person can write to it, and it answers in 2 channels and groups' });
    expect(chatText({ platform: 'discord', others: 0, places: 0 })).toEqual({ platform: 'Discord', owner: null, ownerId: 'no account counts as you', rest: '' });
    expect(chatText({ platform: 'slack', owner: { id: '7' }, others: 0, places: 0 }).owner).toBe('an account without a name');
    expect([moreText(3), morePlacesText(3)]).toEqual(['and 3 more', 'There are 3 more than can be shown here. They are left out, and you choose them again.']);
  });

  it('list what is to be done again with names, and how many more there are', () => {
    expect(againText({ what: 'bot-folder', names: ['Books: C:\\A'], count: 3 })).toEqual({ text: 'Choose a folder for these bots. Until then they cannot work with files or commands:', names: ['Books: C:\\A', 'and 2 more'] });
    expect(againText({ what: 'devices' })).toEqual({ text: 'Pair your phone and other devices again.', names: [] });
    expect(againText({ what: 'drafts', count: 2 }).text).toMatch(/\(2\)\.$/);
  });
});
