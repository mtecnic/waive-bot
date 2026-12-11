import { describe, expect, it } from 'vitest';
import { cardProblem, EMPTY_FORM, initialForm, offeredTemplates, paramsFor, watcherBotId } from '../../../src/renderer/src/features/workflows/model';
import { Settings } from '../../../src/shared/settings';
import { applyWorkflow, GOALS_BUILT, WORKFLOW_TEMPLATES } from '../../../src/shared/workflows';

const empty = Settings.parse({});
const full = Settings.parse({
  mail: { mailboxes: [{ id: 'office', label: 'Office', provider: 'imap', address: 'office@example.com' }] },
  connectors: [{ kind: 'database', id: 'books', name: 'Bookkeeping', engine: 'sqlite', file: '/data/books.db' }],
});

describe('the gallery of ready-made helpers', () => {
  it('draws a card only for helpers whose goal is marked as built', () => {
    expect(offeredTemplates(['chat', 'discord'])).toEqual([]);
    expect(offeredTemplates(['chat', 'inbox']).map((t) => t.id)).toEqual(['inbox-triage', 'morning-briefing']);
    expect(offeredTemplates(['inbox', 'documents', 'monitor', 'data'])).toHaveLength(WORKFLOW_TEMPLATES.length);
    expect(offeredTemplates().every((t) => GOALS_BUILT.includes(t.goal))).toBe(true);
  });

  it('fills in the only mailbox or connection only where the helper needs one: Paperwork starts at "No mailbox"', () => {
    const template = (id: string) => WORKFLOW_TEMPLATES.find((t) => t.id === id) ?? { needs: [] };
    expect(initialForm(template('inbox-triage'), full).mailboxId).toBe('office');
    expect(initialForm(template('morning-briefing'), full).mailboxId).toBe('office');
    expect(initialForm(template('ask-data'), full).connectorId).toBe('books');
    // Mail is an optional extra here: reading the owner's mailbox has to be their own choice.
    expect(initialForm(template('paperwork'), full)).toEqual(EMPTY_FORM);
    const params = paramsFor('paperwork', { ...initialForm(template('paperwork'), full), folder: '/docs' }, full, null, 'UTC');
    expect(params).toEqual({ folder: '/docs' });
    const result = applyWorkflow(full, 'paperwork', params);
    if (!result.ok) throw new Error(result.message);
    expect(result.settings.mail.mailboxes[0]?.grants).toEqual([]);
    expect(result.settings.bots.find((bot) => bot.id === 'paperwork')?.tools).not.toContain('mail_read');
    expect(initialForm(template('watcher'), full)).toEqual(EMPTY_FORM);
    expect(initialForm(template('inbox-triage'), empty)).toEqual(EMPTY_FORM);
  });

  it('says what is missing before the button does anything', () => {
    expect(cardProblem('inbox-triage', EMPTY_FORM, empty, null)).toMatch(/Connect a mailbox under Mail first/);
    expect(cardProblem('inbox-triage', EMPTY_FORM, full, null)).toMatch(/Choose the mailbox/);
    expect(cardProblem('inbox-triage', { ...EMPTY_FORM, mailboxId: 'office' }, full, null)).toBeNull();
    expect(cardProblem('paperwork', EMPTY_FORM, full, null)).toMatch(/Choose the folder/);
    expect(cardProblem('paperwork', { ...EMPTY_FORM, folder: '/x' }, empty, null)).toBeNull();
    expect(cardProblem('watcher', EMPTY_FORM, empty, null)).toMatch(/Enter the address/);
    expect(cardProblem('watcher', { ...EMPTY_FORM, url: 'compost' }, empty, null)).toMatch(/does not look like a page address/);
    expect(cardProblem('watcher', { ...EMPTY_FORM, url: 'shop.example.com' }, empty, 'https://shop.example.com')).toBeNull();
    expect(cardProblem('ask-data', EMPTY_FORM, empty, null)).toMatch(/under Your data first/);
    expect(cardProblem('ask-data', { ...EMPTY_FORM, connectorId: 'books' }, full, null)).toBeNull();
  });

  it('turns a filled card into a helper the shared function accepts', () => {
    const url = 'https://shop.example.com/compost';
    const watcher = applyWorkflow(full, 'watcher', paramsFor('watcher', { ...EMPTY_FORM, url, lookFor: ' Price: ', every: 'day' }, full, url, 'Europe/Berlin'));
    expect(watcher).toMatchObject({ ok: true, botId: 'watcher', routine: { trigger: { timezone: 'Europe/Berlin' } } });
    expect(applyWorkflow(full, 'morning-briefing', paramsFor('morning-briefing', { ...EMPTY_FORM, mailboxId: 'office' }, full, null, 'UTC')).ok).toBe(true);
    expect(applyWorkflow(full, 'paperwork', paramsFor('paperwork', { ...EMPTY_FORM, folder: '/x', mailboxId: 'office' }, full, null, 'UTC'))).toMatchObject({ ok: true, botId: 'paperwork' });
    expect(applyWorkflow(full, 'ask-data', paramsFor('ask-data', { ...EMPTY_FORM, connectorId: 'books' }, full, null, 'UTC')).ok).toBe(true);
  });

  it('gives a page on another site its own Watcher, so the first keeps the one site it may reach', () => {
    const first = applyWorkflow(full, 'watcher', { url: 'https://shop.example.com/compost' });
    if (!first.ok) throw new Error(first.message);
    expect(watcherBotId(full, 'https://shop.example.com/compost')).toBe('watcher');
    // The same site again: the same Watcher.
    expect(watcherBotId(first.settings, 'https://shop.example.com/soil')).toBe('watcher');
    expect(watcherBotId(first.settings, 'https://other.example.org/news')).toBe('watcher-2');
    const second = applyWorkflow(first.settings, 'watcher', paramsFor('watcher', { ...EMPTY_FORM, url: 'other.example.org/news' }, first.settings, 'https://other.example.org/news', 'UTC'));
    if (!second.ok) throw new Error(second.message);
    expect(second.settings.bots.filter((b) => b.id.startsWith('watcher')).map((b) => [b.id, b.network])).toEqual([
      ['watcher', { mode: 'allowlist', hosts: ['shop.example.com'] }],
      ['watcher-2', { mode: 'allowlist', hosts: ['other.example.org'] }],
    ]);
    expect(watcherBotId(second.settings, 'https://third.example.net/')).toBe('watcher-3');
  });
});
