/**
 * The scheduled-task form's two new choices: "When another app calls in"
 * and "When a new file arrives in a shared folder". The decisions are
 * tested as functions; the fields are rendered to markup. Clicking through
 * the form in the running app is an e2e job.
 */
import { join } from 'node:path';
import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { describeTrigger, EMPTY_WHEN, fromTrigger, isTimed, parseSuffixes, toFolderTrigger, toTrigger, toWebhookTrigger } from '../../../src/renderer/src/features/routines/schedule';
import { RoutineTrigger } from '../../../src/shared/routines';

const now = new Date('2026-12-05T12:00:00Z');
const FEATURES = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'features');
type Props = Record<string, unknown>;
async function component(file: string, name: string): Promise<FunctionComponent<Props>> {
  const loaded = (await import(join(FEATURES, file))) as Record<string, FunctionComponent<Props>>;
  const found = loaded[name];
  if (found === undefined) throw new Error(`${file} does not export ${name}`);
  return found;
}

describe('routine form: "When another app calls in"', () => {
  it('needs an address, always writes the tools out, and never lists one twice', () => {
    expect(toTrigger({ ...EMPTY_WHEN, kind: 'webhook' }, 'UTC', now)).toMatchObject({ ok: false });
    expect(toWebhookTrigger({ hookId: 'not a hook id', tools: [] })).toMatchObject({ ok: false });
    const made = toWebhookTrigger({ hookId: 'hook-1', tools: ['read_file', 'read_file', 'notes'] });
    expect(made).toEqual({ ok: true, trigger: { kind: 'webhook', hookId: 'hook-1', tools: ['read_file', 'notes'] } });
    if (made.ok) expect(RoutineTrigger.safeParse(made.trigger).success).toBe(true);
    // No tools ticked is said as "none", not left unsaid.
    expect(toWebhookTrigger({ hookId: 'hook-1', tools: [] })).toEqual({ ok: true, trigger: { kind: 'webhook', hookId: 'hook-1', tools: [] } });
  });

  it('opens a saved task with its address and tools, and saving it again gives the same trigger', () => {
    const trigger = RoutineTrigger.parse({ kind: 'webhook', hookId: 'hook-abc', tools: ['notes'] });
    const form = fromTrigger(trigger);
    expect(form).toMatchObject({ kind: 'webhook', webhook: { hookId: 'hook-abc', tools: ['notes'] } });
    expect(toTrigger(form, 'UTC', now)).toEqual({ ok: true, trigger });
    expect(describeTrigger(trigger, 'UTC')).toBe('When another app calls in');
    expect(isTimed(trigger)).toBe(false);
  });
});

describe('routine form: "When a new file arrives in a shared folder"', () => {
  it('needs shared folders, and tidies the file endings', () => {
    expect(toTrigger({ ...EMPTY_WHEN, kind: 'folder' }, 'UTC', now)).toEqual({ ok: false, error: 'Choose which shared folders this task watches. You add them under “Your data”.' });
    expect(parseSuffixes('csv, .XLSX; *.pdf  .csv')).toEqual({ suffixes: ['.csv', '.xlsx', '.pdf'], bad: [] });
    expect(parseSuffixes('.tar.gz, a/b')).toEqual({ suffixes: [], bad: ['.tar.gz', 'a/b'] });
    expect(toFolderTrigger({ connectorId: 'files-orders', suffixes: '' })).toEqual({ ok: true, trigger: { kind: 'folder', connectorId: 'files-orders' } });
    const some = toFolderTrigger({ connectorId: 'files-orders', suffixes: 'csv, .xlsx' });
    expect(some).toEqual({ ok: true, trigger: { kind: 'folder', connectorId: 'files-orders', suffixes: ['.csv', '.xlsx'] } });
    if (some.ok) expect(RoutineTrigger.safeParse(some.trigger).success).toBe(true);
    expect(toFolderTrigger({ connectorId: 'files-orders', suffixes: 'not/an/ending' })).toMatchObject({ ok: false, error: expect.stringContaining('not a file ending') as string });
    expect(toFolderTrigger({ connectorId: 'files-orders', suffixes: 'a b c d e f g h i' })).toMatchObject({ ok: false, error: expect.stringContaining('At most 8') as string });
  });

  it('opens a saved task with its fields, and names the folders in the list', () => {
    const trigger = RoutineTrigger.parse({ kind: 'folder', connectorId: 'files-orders', suffixes: ['.csv'] });
    const form = fromTrigger(trigger);
    expect(form).toMatchObject({ kind: 'folder', folder: { connectorId: 'files-orders', suffixes: '.csv' } });
    expect(toTrigger(form, 'UTC', now)).toEqual({ ok: true, trigger });
    expect(describeTrigger(trigger, 'UTC')).toBe('When a new .csv file arrives in a shared folder');
    expect(describeTrigger(trigger, 'UTC', undefined, (id) => (id === 'files-orders' ? 'Orders' : undefined))).toBe('When a new .csv file arrives in the shared folders “Orders”');
    expect(describeTrigger({ kind: 'folder', connectorId: 'x' }, 'UTC')).toBe('When a new file arrives in a shared folder');
    expect(isTimed(trigger)).toBe(false);
  });

  it('shows the folder picker, the endings field and what the bot is told; says when nothing is shared or the bot cannot read', async () => {
    const FolderFields = await component('routines/FolderFields.tsx', 'FolderFields');
    const base = { onChange: () => undefined, botName: 'Assistant', onOpenData: () => undefined };
    const none = renderToStaticMarkup(createElement(FolderFields, { ...base, folder: { connectorId: '', suffixes: '' }, connectors: [{ id: 'old', name: 'Old', enabled: false, folders: 1 }], botTools: [] }));
    expect(none).toContain('data-testid="routine-folder-none"');
    expect(none).toContain('No folders are shared yet');
    const some = renderToStaticMarkup(createElement(FolderFields, { ...base, folder: { connectorId: 'files-orders', suffixes: '.csv' }, connectors: [{ id: 'files-orders', name: 'Orders', enabled: true, folders: 2 }], botTools: ['read_file'] }));
    for (const id of ['routine-folder-fields', 'routine-folder-connector', 'routine-folder-suffixes', 'routine-folder-safety', 'routine-folder-cannot-read']) expect(some).toContain(`data-testid="${id}"`);
    expect(some).toContain('Orders (2 folders)');
    expect(some).toContain('can never approve anything');
    const can = renderToStaticMarkup(createElement(FolderFields, { ...base, folder: { connectorId: 'files-orders', suffixes: '' }, connectors: [{ id: 'files-orders', name: 'Orders', enabled: true, folders: 1 }], botTools: ['files-orders__read'] }));
    expect(can).not.toContain('routine-folder-cannot-read');
    const gone = renderToStaticMarkup(createElement(FolderFields, { ...base, folder: { connectorId: 'removed', suffixes: '' }, connectors: [{ id: 'files-orders', name: 'Orders', enabled: true, folders: 1 }], botTools: [] }));
    expect(gone).toContain('Folders that are no longer shared');
  });
});

describe('routine form: "Send me the result"', () => {
  const field = async (over: Props = {}): Promise<string> => {
    const SendResultField = await component('routines/SendResultField.tsx', 'SendResultField');
    return renderToStaticMarkup(createElement(SendResultField, { toDiscord: false, onChange: () => undefined, problem: null, ownerName: 'Sam', onOpenMessaging: () => undefined, ...over }));
  };
  const radio = (markup: string, id: string): string => new RegExp(`<input[^>]*data-testid="${id}"[^>]*>`).exec(markup)?.[0] ?? '';

  it('is "in the app only" until the owner says otherwise, and says next to the choice that Discord keeps the text', async () => {
    const markup = await field();
    expect(radio(markup, 'routine-send-app')).toContain('checked');
    expect(radio(markup, 'routine-send-discord')).not.toContain('checked');
    expect(radio(markup, 'routine-send-discord')).not.toContain('disabled');
    expect(markup).toContain('goes through Discord, and Discord keeps it');
    expect(markup).toContain('It goes to Sam, the account you marked “This is me”, and to nobody else.');
    expect(markup).not.toContain('routine-send-needs');
  });

  it.each([
    ['not-connected', 'Discord is not connected'],
    ['no-owner', 'press “This is me”'],
  ])('cannot be switched on while something is missing (%s), and says what and where', async (problem, words) => {
    const markup = await field({ problem });
    expect(radio(markup, 'routine-send-discord')).toContain('disabled');
    expect(radio(markup, 'routine-send-app')).not.toContain('disabled');
    expect(markup).toContain(words);
    expect(markup).toContain('data-testid="routine-send-open-messaging"');
    expect(markup).not.toContain('Until then nothing');
    // Nothing is wrong yet, so it is not dressed as a warning.
    expect(markup).not.toContain('routines-banner');
    // One that is on already is shown as it is and can be switched off.
    const on = await field({ problem, toDiscord: true });
    expect(radio(on, 'routine-send-discord')).toContain('checked');
    expect(radio(on, 'routine-send-discord')).not.toContain('disabled');
    expect(on).toContain('Until then nothing of this task is sent.');
    expect(on).toContain('routines-banner warn');
  });

  it('has a tick of its own for Telegram, with its own name, account and what is missing there', async () => {
    const telegram = { on: false, onChange: () => undefined, problem: null, ownerName: 'Sam on Telegram' };
    const off = await field({ telegram });
    expect(radio(off, 'routine-send-app')).toContain('checked');
    for (const place of ['discord', 'telegram']) expect(radio(off, `routine-send-${place}`)).not.toMatch(/checked|disabled/);
    expect(off).toContain('goes through Telegram, and Telegram keeps it');
    expect(off).toContain('It goes to Sam on Telegram, the account you marked “This is me”, and to nobody else.');
    // One, the other or both: each says how it stands by itself.
    const both = await field({ toDiscord: true, telegram: { ...telegram, on: true } });
    expect(radio(both, 'routine-send-app')).not.toContain('checked');
    for (const place of ['discord', 'telegram']) expect(radio(both, `routine-send-${place}`)).toContain('checked');
    const only = await field({ telegram: { ...telegram, on: true } });
    expect(radio(only, 'routine-send-app')).not.toContain('checked');
    expect(radio(only, 'routine-send-discord')).not.toContain('checked');
    const missing = await field({ telegram: { ...telegram, on: true, problem: 'no-owner' } });
    expect(missing).toContain('waivebot does not know which Telegram account is yours');
    expect(missing).toContain('Until then nothing of this task is sent to Telegram.');
    expect(missing).toContain('data-testid="routine-send-telegram-needs"');
    expect(missing).not.toContain('data-testid="routine-send-needs"');
    expect(radio(await field({ telegram: { ...telegram, problem: 'not-connected' } }), 'routine-send-telegram')).toContain('disabled');
  });

  it('is said on the line of the task in the list', async () => {
    const { SEND_RESULT_COPY } = (await import(join(FEATURES, 'routines/SendResultField.tsx'))) as { SEND_RESULT_COPY: { inList(names: string[]): string } };
    expect(SEND_RESULT_COPY.inList(['Discord'])).toBe('result also sent to your Discord');
    expect(SEND_RESULT_COPY.inList(['Discord', 'Telegram'])).toBe('result also sent to your Discord and your Telegram');
  });
});

describe('the form offers both choices', () => {
  it('has the two options with their test ids, in the owner’s words', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(join(FEATURES, 'routines', 'RoutinesView.tsx'), 'utf8');
    expect(source).toMatch(/data-testid="routine-trigger-webhook">\s*When another app calls in/);
    expect(source).toMatch(/data-testid="routine-trigger-folder">\s*When a new file arrives in a shared folder/);
    // A task that another app starts is not saved, and not switched on, without its signing secret (X-32).
    expect(source).toContain('WEBHOOK_COPY.needsSecret');
    expect(source).toContain('WEBHOOK_COPY.needsSecretToEnable');
  });
});
