import { describe, expect, it } from 'vitest';
import { isPlainName, NameBook } from '../../../src/main/backup/names';

describe('names in a backup', () => {
  it.each(['data/settings.json', 'bots/0/Rechnungen 2026/März (1).pdf', 'bots/0/.gitignore', 'bots/0/a', 'bots/0/...x', 'bots/0/日本語.txt'])('takes %s', (name) => expect(isPlainName(name)).toBe(true));

  it.each([
    '',
    '/etc/passwd',
    'data/../settings.json',
    '..',
    './a',
    'data//a',
    'data/',
    'C:/Windows/a',
    'C:a',
    'data\\a',
    'bots/0/file.txt:stream',
    'bots/0/con',
    'bots/0/NUL.txt',
    'bots/0/Com1',
    'bots/0/lpt9.tar.gz',
    'bots/0/name.',
    'bots/0/name ',
    'bots/0/folder./a',
    'bots/0/a\u0000b',
    'bots/0/a\nb',
    'bots/0/a\u007fb',
    'bots/0/what?',
    'bots/0/a*b',
    'bots/0/"a"',
    'bots/0/a|b',
    'bots/0/<a>',
    'bots/0/\ud800',
    `bots/0/${'a'.repeat(300)}`,
    `bots/${'a/'.repeat(60)}b`,
    'a'.repeat(2000),
  ])('refuses %j', (name) => expect(isPlainName(name)).toBe(false));

  it('refuses names that would be one file on another system', () => {
    const book = new NameBook();
    expect(book.add('bots/0/Notes.txt')).toBe(true);
    expect(book.add('bots/0/notes.TXT')).toBe(false);
    expect(book.add('bots/0/Notes.txt')).toBe(false);
    // The same letter, typed in two ways.
    expect(book.add('bots/0/M\u00e4rz')).toBe(true);
    expect(book.add('bots/0/Ma\u0308rz')).toBe(false);
    // A file where a folder is, and the other way round.
    expect(book.add('bots/0/notes.txt/inner')).toBe(false);
    expect(book.add('bots/0/folder/inner')).toBe(true);
    expect(book.add('bots/0/FOLDER')).toBe(false);
  });

  it('takes a name again once its file was taken back', () => {
    const book = new NameBook();
    expect(book.add('data/a')).toBe(true);
    book.forget('data/a');
    expect(book.add('data/a')).toBe(true);
  });
});
