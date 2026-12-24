/**
 * "Folders of spreadsheets and files" on the "Your data" page: which bot
 * may do what is read from and written to the bot's own tool list, and the
 * section says what is not built.
 */
import { join } from 'node:path';
import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { addFolder, botAccess, filesConnectors, folderName, newFilesConnector, saveFiles, SHEETS_COPY, withAppend, withBotAccess, withoutFolder } from '../../../src/renderer/src/features/sheets/sheetsModel';
import { connectorToolNames } from '../../../src/shared/connectorTools';
import { Settings } from '../../../src/shared/settings';

const FEATURES = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'features');
type Props = Record<string, unknown>;
async function component(file: string, name: string): Promise<FunctionComponent<Props>> {
  const loaded = (await import(join(FEATURES, file))) as Record<string, FunctionComponent<Props>>;
  const found = loaded[name];
  if (found === undefined) throw new Error(`${file} does not export ${name}`);
  return found;
}

const base = (): Settings => Settings.parse({ bots: [{ id: 'assistant', name: 'Assistant', tools: ['read_file'] }, { id: 'books', name: 'Books', tools: [] }] });
const toolsOf = (settings: Settings, botId: string): string[] => settings.bots.find((bot) => bot.id === botId)?.tools ?? [];

describe('shared folders: the decisions', () => {
  it('a new group is named after its folder, is read-only, and no bot is given it', () => {
    const settings = base();
    const connector = newFilesConnector(settings, 'C:\\Users\\Sam\\Documents\\Orders 2026');
    expect(connector).toEqual({ kind: 'files', id: 'files-orders-2026', name: 'Orders 2026', enabled: true, folders: [{ path: 'C:\\Users\\Sam\\Documents\\Orders 2026', append: false }] });
    expect(folderName('/home/sam/Orders/')).toBe('Orders');
    const saved = saveFiles(settings, connector);
    expect(Settings.safeParse(saved).success).toBe(true);
    expect(filesConnectors(saved)).toHaveLength(1);
    expect(saved.bots).toEqual(settings.bots);
    // A second group for a folder of the same name gets its own id.
    expect(newFilesConnector(saved, '/elsewhere/Orders 2026').id).toBe('files-orders-2026-2');
  });

  it('gives and takes "Read files" and "Add rows" through the bot’s own tool list, and keeps its other tools', () => {
    let settings = saveFiles(base(), withAppend(newFilesConnector(base(), '/data/Orders'), 0, true));
    const connector = filesConnectors(settings)[0];
    if (connector === undefined) throw new Error('fixture');
    settings = withBotAccess(settings, connector.id, 'assistant', { read: true, append: false });
    expect(toolsOf(settings, 'assistant')).toEqual(['read_file', 'files-orders__list', 'files-orders__read', 'files-orders__query']);
    expect(botAccess(settings.bots[0] ?? { tools: [] }, connector)).toEqual({ read: true, append: false });
    // "Add rows" implies reading.
    settings = withBotAccess(settings, connector.id, 'books', { read: false, append: true });
    expect(toolsOf(settings, 'books')).toEqual(connectorToolNames(connector));
    settings = withBotAccess(settings, connector.id, 'assistant', { read: false, append: false });
    expect(toolsOf(settings, 'assistant')).toEqual(['read_file']);
    expect(withBotAccess(settings, 'no-such', 'assistant', { read: true, append: true })).toBe(settings);
  });

  it('takes "Add rows" from every bot when no folder allows it any more, so switching it back on hands it to nobody', () => {
    let settings = saveFiles(base(), withAppend(newFilesConnector(base(), '/data/Orders'), 0, true));
    const connector = filesConnectors(settings)[0];
    if (connector === undefined) throw new Error('fixture');
    settings = withBotAccess(settings, connector.id, 'books', { read: true, append: true });
    settings = saveFiles(settings, withAppend(connector, 0, false));
    expect(toolsOf(settings, 'books')).toEqual(['files-orders__list', 'files-orders__read', 'files-orders__query']);
    settings = saveFiles(settings, withAppend(connector, 0, true));
    expect(toolsOf(settings, 'books')).not.toContain('files-orders__append');
  });

  it('adds folders up to eight, never the same one twice, and removing the last one removes the group and its tools', () => {
    let connector = newFilesConnector(base(), '/data/a');
    expect(addFolder(connector, '/data/a')).toEqual({ ok: false, message: SHEETS_COPY.duplicate });
    for (const name of ['b', 'c', 'd', 'e', 'f', 'g', 'h']) {
      const next = addFolder(connector, `/data/${name}`);
      if (!next.ok) throw new Error('fixture');
      connector = next.connector;
    }
    expect(connector.folders).toHaveLength(8);
    expect(addFolder(connector, '/data/i')).toEqual({ ok: false, message: SHEETS_COPY.full });

    let settings = saveFiles(base(), newFilesConnector(base(), '/data/Orders'));
    const one = filesConnectors(settings)[0];
    if (one === undefined) throw new Error('fixture');
    settings = withBotAccess(settings, one.id, 'assistant', { read: true, append: false });
    settings = withoutFolder(settings, one, 0);
    expect(filesConnectors(settings)).toEqual([]);
    expect(toolsOf(settings, 'assistant')).toEqual(['read_file']);
  });
});

describe('shared folders: the section, rendered', async () => {
  const SheetsSection = await component('sheets/SheetsSection.tsx', 'SheetsSection');
  const save = (): Promise<boolean> => Promise.resolve(true);

  it('with nothing shared: the add button and what is not built, in plain words', () => {
    const html = renderToStaticMarkup(createElement(SheetsSection, { settings: base(), saveSettings: save }));
    for (const id of ['sheets-section', 'files-connector-add', 'files-xlsx-note', 'files-none']) expect(html).toContain(`data-testid="${id}"`);
    expect(html).toContain('Excel files (.xlsx) can be read but not changed');
    expect(html).toContain('Spreadsheets in Google Sheets are a connection of their own');
    expect(html).not.toContain('not available in this version yet.');
  });

  it('with folders shared: each folder, its switch, the picker and who may do what', () => {
    let settings = saveFiles(base(), { kind: 'files', id: 'files-orders', name: 'Orders', enabled: true, folders: [{ path: '/data/Orders', append: false }, { path: '/data/Log', append: true }] });
    settings = withBotAccess(settings, 'files-orders', 'assistant', { read: true, append: true });
    const html = renderToStaticMarkup(createElement(SheetsSection, { settings, saveSettings: save }));
    for (const id of ['files-connector', 'files-folder-1', 'files-folder-2', 'files-allow-append-1', 'files-allow-append-2', 'files-folder-pick', 'files-bot-read', 'files-bot-append', 'files-connector-remove']) expect(html).toContain(`data-testid="${id}"`);
    expect(html).toContain('/data/Orders');
    expect(html).toMatch(/<input[^>]*data-testid="files-allow-append-2"[^>]*checked=""/);
    expect(html).not.toMatch(/<input[^>]*data-testid="files-allow-append-1"[^>]*checked=""/);
    expect(html).toMatch(/<input[^>]*data-testid="files-bot-append"[^>]*data-bot="assistant"[^>]*checked=""/);
    expect(html).not.toMatch(/<input[^>]*data-testid="files-bot-append"[^>]*data-bot="books"[^>]*checked=""/);
    expect(html).toContain('get your yes, every single time');
  });
});
