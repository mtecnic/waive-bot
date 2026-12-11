/** The words and small decisions of the folder list and the "how soon does mail arrive" line on the mailbox card (E3). */
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { folderLabel, folderOptions } from '../../../src/renderer/src/features/mail/mailLogic';
import { folderChoices, FOLDERS_COPY, foldersSummary, MAX_KEPT_FOLDERS, pushStatusWords, withFolder } from '../../../src/renderer/src/features/mailboxes/mailboxCopy';
import { MailboxConfig } from '../../../src/shared/mail';
import type { MailFolderInfo } from '../../../src/shared/mail';

const mailbox = (over: Record<string, unknown> = {}): MailboxConfig =>
  MailboxConfig.parse({ id: 'shop', label: 'Shop', provider: 'imap', address: 'owner@shop.example.test', imap: { host: 'i.example.test', port: 993, security: 'tls', smtpHost: 's.example.test', smtpPort: 465, smtpSecurity: 'tls', username: 'owner' }, ...over });

const LISTED: MailFolderInfo[] = [
  { name: 'INBOX', special: 'inbox', selectable: true },
  { name: 'Customers', selectable: true },
  { name: 'Junk', special: 'junk', selectable: true },
  { name: 'Lists', selectable: false },
  { name: 'Trash', special: 'trash', selectable: true },
  { name: 'Проекты', selectable: true },
];

describe('E3 the folder list on the mailbox card', () => {
  it('offers what the server has except the inbox (always kept) and folders that only hold folders; Junk and Trash say they are not kept unless ticked', () => {
    const choices = folderChoices(LISTED, ['Customers']);
    expect(choices.map((choice) => choice.name)).toEqual(['Customers', 'Junk', 'Trash', 'Проекты']);
    expect(choices.filter((choice) => choice.checked).map((choice) => choice.name)).toEqual(['Customers']);
    expect(choices.find((choice) => choice.name === 'Junk')?.hint).toBe('Spam. Not kept unless you tick it.');
    expect(choices.find((choice) => choice.name === 'Trash')?.hint).toBe('Deleted mail. Not kept unless you tick it.');
    expect(FOLDERS_COPY.heading).toBe('Folders to keep on this computer');
    expect(FOLDERS_COPY.intro).toContain('Junk and Trash are never kept unless you tick them here');
    expect(FOLDERS_COPY.intro).toContain('still start for the inbox only');
  });

  it('a folder ticked earlier that the server no longer lists stays visible so it can be unticked; before the server was asked, only the ticked ones show', () => {
    expect(folderChoices(LISTED, ['Old project'])).toContainEqual({ name: 'Old project', hint: 'No longer on the mail server', checked: true, missing: true });
    expect(folderChoices(null, ['Customers', 'Old project'])).toEqual([
      { name: 'Customers', checked: true, missing: false },
      { name: 'Old project', checked: true, missing: false },
    ]);
    expect(folderChoices(null, [])).toEqual([]);
  });

  it('ticking adds a folder once, unticking removes it, the inbox cannot be added, and no more than the limit can be kept', () => {
    const none = mailbox();
    const one = withFolder(none, 'Customers', true);
    expect(one?.folders).toEqual(['Customers']);
    expect(withFolder(one as MailboxConfig, 'Customers', true)).toBe(one);
    expect(withFolder(one as MailboxConfig, 'Customers', false)?.folders).toEqual([]);
    expect(withFolder(none, 'Nothing', false)).toBe(none);
    expect(withFolder(none, 'inbox', true)).toBeNull();
    const full = mailbox({ folders: Array.from({ length: MAX_KEPT_FOLDERS }, (_, i) => `F${i}`) });
    expect(withFolder(full, 'One more', true)).toBeNull();
    expect(MailboxConfig.safeParse(withFolder(none, 'Проекты', true)).success).toBe(true);
    expect(foldersSummary(none)).toBe('Only the inbox is kept.');
    expect(foldersSummary(one as MailboxConfig)).toBe('The inbox and 1 other folder are kept.');
    expect(foldersSummary(full)).toBe('The inbox and 20 other folders are kept.');
  });

  it('says how soon new mail shows up without claiming what the page cannot know', () => {
    expect(pushStatusWords(mailbox())).toBe('New mail arrives at once when your mail server can announce it. If it cannot, or the connection drops, the app looks every 5 minutes instead.');
    expect(pushStatusWords(mailbox({ idle: false, pollMinutes: 1 }))).toBe('The app looks for new mail every minute.');
    expect(pushStatusWords(mailbox({ provider: 'gmail', imap: undefined, pollMinutes: 10 }))).toBe('The app looks for new mail every 10 minutes.');
    expect(pushStatusWords(mailbox({ enabled: false }))).toBe('This mailbox is switched off, so no new mail is fetched.');
  });

  it('the Mail page can narrow its list to the inbox or a kept folder, for a password mailbox only', () => {
    expect(folderOptions(mailbox({ folders: ['Customers', 'INBOX', 'Customers', 'Проекты'] }))).toEqual(['INBOX', 'Customers', 'Проекты']);
    expect(folderOptions(mailbox())).toEqual(['INBOX']);
    expect(folderOptions({ provider: 'gmail', folders: ['Customers'] })).toEqual(['INBOX']);
    expect(folderOptions(undefined)).toEqual(['INBOX']);
    expect(folderLabel('INBOX')).toBe('Inbox');
    expect(folderLabel('Customers')).toBe('Customers');
  });
});

describe('E3 the folder list as drawn', () => {
  // A .tsx file: loaded by path at run time, because the type check of the tests has no JSX setting.
  let FolderPicker: FunctionComponent<{ mailbox: MailboxConfig }>;
  beforeAll(async () => {
    const path = '../../../src/renderer/src/features/mailboxes/MailboxesPanel';
    FolderPicker = ((await import(/* @vite-ignore */ path)) as { FolderPicker: FunctionComponent<{ mailbox: MailboxConfig }> }).FolderPicker;
  });

  it('before the mail server is asked, shows the heading, what is kept, the rule for Junk and Trash, and a tick box per kept folder', () => {
    const markup = renderToStaticMarkup(createElement(FolderPicker, { mailbox: mailbox({ folders: ['Customers', 'Проекты'] }) }));
    expect(markup).toContain('data-testid="mailbox-folders"');
    expect(markup).toContain('Folders to keep on this computer');
    expect(markup).toContain('The inbox and 2 other folders are kept.');
    expect(markup).toContain('Junk and Trash are never kept unless you tick them here');
    expect(markup).toMatch(/data-testid="mailbox-folder-0" data-folder="Customers" checked=""/);
    expect(markup).toMatch(/data-testid="mailbox-folder-1" data-folder="Проекты" checked=""/);
    expect(markup).not.toContain('mailbox-folder-2');
    // Nothing is claimed about a real provider.
    expect(markup).toContain('Tried with a stand-in mail server only');
  });

  it('with nothing kept besides the inbox, says so and draws no tick box until the list is opened', () => {
    const markup = renderToStaticMarkup(createElement(FolderPicker, { mailbox: mailbox() }));
    expect(markup).toContain('Only the inbox is kept.');
    expect(markup).not.toContain('mailbox-folder-0');
  });
});
