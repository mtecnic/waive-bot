/**
 * The preview of another app's setup as the owner sees it: what is ticked
 * at the start, that a key can only be ticked after the keys switch, what
 * is sent, and that text from the other app's folder is drawn as text.
 */
import { join } from 'node:path';
import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { applyRequest, canTick, foundNames, grouped, IMPORTER_COPY, initialSelection, resultLines, toggled, withSecrets } from '../../../src/renderer/src/features/importer/importerModel';
import { ImportApplyReq } from '../../../src/shared/importer';
import type { ImportItem, ImportPreview } from '../../../src/shared/importer';

const FEATURES = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'features');
type Props = Record<string, unknown>;
async function component(file: string, name: string): Promise<FunctionComponent<Props>> {
  const loaded = (await import(join(FEATURES, file))) as Record<string, FunctionComponent<Props>>;
  const found = loaded[name];
  if (found === undefined) throw new Error(`${file} does not export ${name}`);
  return found;
}

const item = (over: Partial<ImportItem> & Pick<ImportItem, 'id' | 'kind' | 'name'>): ImportItem => ({ detail: 'd', bytes: 10, importable: true, defaultOn: true, ...over });
const PREVIEW: ImportPreview = {
  kind: 'hermes',
  path: '/home/someone/.hermes',
  previewId: 'preview-1',
  items: [
    item({ id: 'persona-1', kind: 'persona', name: 'SOUL.md', note: 'You are <b>Mira</b>. <script>alert(1)</script>' }),
    item({ id: 'memory-1', kind: 'memory', name: 'MEMORY.md' }),
    item({ id: 'skill-1', kind: 'skill', name: 'weekly-report', note: 'It is brought over switched off.' }),
    item({ id: 'secret-openai_api_key', kind: 'secret', name: 'OPENAI_API_KEY', defaultOn: false }),
    item({ id: 'secret-claude_code_oauth_token', kind: 'secret', name: 'CLAUDE_CODE_OAUTH_TOKEN', importable: false, defaultOn: false, note: 'Never brought over.' }),
    item({ id: 'allowlist-1', kind: 'allowlist', name: 'command_allowlist.json', importable: false, defaultOn: false }),
    item({ id: 'left-behind-1', kind: 'left-behind', name: 'logs/agent.txt', importable: false, defaultOn: false }),
  ],
};

describe('what is ticked and what is sent', () => {
  it('starts with what the app offers, never a key, and the keys switch off', () => {
    const start = initialSelection(PREVIEW);
    expect([...start.ticked].sort()).toEqual(['memory-1', 'persona-1', 'skill-1']);
    expect(start.importSecrets).toBe(false);
    expect(start.botName).toBe('Hermes');
  });

  it('a key can be ticked only after the keys switch is on, and switching it off unticks every key', () => {
    const key = PREVIEW.items[3] as ImportItem;
    const never = PREVIEW.items[4] as ImportItem;
    let selection = initialSelection(PREVIEW);
    expect(canTick(key, selection)).toBe(false);
    // Ticked out of sight would still not be sent.
    selection = toggled(selection, key, true);
    expect(applyRequest(PREVIEW, selection)).toMatchObject({ ok: true, req: { importSecrets: false, itemIds: ['persona-1', 'memory-1', 'skill-1'] } });
    selection = withSecrets(selection, PREVIEW, true);
    expect(canTick(key, selection)).toBe(true);
    expect(canTick(never, selection)).toBe(false);
    selection = toggled(selection, never, true);
    expect(selection.ticked.has(never.id)).toBe(false);
    const sent = applyRequest(PREVIEW, selection);
    expect(sent).toMatchObject({ ok: true, req: { previewId: 'preview-1', importSecrets: true, itemIds: ['persona-1', 'memory-1', 'skill-1', 'secret-openai_api_key'], botName: 'Hermes' } });
    if (sent.ok) expect(ImportApplyReq.safeParse(sent.req).success).toBe(true);
    selection = withSecrets(selection, PREVIEW, false);
    expect(selection.ticked.has(key.id)).toBe(false);
  });

  it('sends nothing when nothing is ticked or the bot has no name', () => {
    let selection = initialSelection(PREVIEW);
    for (const entry of PREVIEW.items) selection = toggled(selection, entry, false);
    expect(applyRequest(PREVIEW, selection)).toEqual({ ok: false, error: IMPORTER_COPY.nothingTicked });
    expect(applyRequest(PREVIEW, { ...initialSelection(PREVIEW), botName: '   ' })).toMatchObject({ ok: false });
  });

  it('groups in reading order with what stays behind last, and names what was skipped', () => {
    expect(grouped(PREVIEW).map((group) => group.kind)).toEqual(['persona', 'memory', 'skill', 'secret', 'allowlist', 'left-behind']);
    expect(resultLines(PREVIEW, { ok: true, imported: ['persona-1'], skipped: [{ id: 'memory-1', why: 'Too long.' }], message: '1 thing was brought over from Hermes.' })).toEqual({ headline: '1 thing was brought over from Hermes.', skipped: [{ name: 'MEMORY.md', why: 'Too long.' }] });
    expect(foundNames(['hermes', 'openclaw'])).toBe('Hermes and OpenClaw');
    expect(IMPORTER_COPY.cardFound('Hermes')).toBe('I found a Hermes setup on this PC. Bring it across?');
    expect(IMPORTER_COPY.cardFound(foundNames(['hermes', 'openclaw']))).toBe('I found Hermes and OpenClaw setups on this PC. Bring one across?');
    // There is no page called "Skills": the sentence names the page and the section that exist.
    expect(IMPORTER_COPY.botNote).toContain('under Web and add-ons, in the Skills section');
  });
});

describe('the preview, rendered', async () => {
  const View = await component('importer/ImportPreviewView.tsx', 'ImportPreviewView');
  const Card = await component('importer/ImporterCard.tsx', 'ImporterCard');
  const html = renderToStaticMarkup(createElement(View, { preview: PREVIEW, apply: () => Promise.reject(new Error('not in this test')), onDecline: () => undefined }));

  it('has every item, the keys switch, what is left behind, and the two buttons', () => {
    for (const id of ['importer-preview', 'importer-item-persona-1', 'importer-item-toggle-persona-1', 'importer-item-skill-1', 'importer-secrets-optin', 'importer-secret-OPENAI_API_KEY', 'importer-secret-CLAUDE_CODE_OAUTH_TOKEN', 'importer-left-behind', 'importer-item-left-behind-1', 'importer-apply', 'importer-decline', 'importer-unverified']) {
      expect(html).toContain(`data-testid="${id}"`);
    }
    // Things that cannot be brought over have no box to tick.
    expect(html).not.toContain('importer-item-toggle-allowlist-1');
    expect(html).not.toContain('importer-item-toggle-secret-claude_code_oauth_token');
    expect(html).not.toContain('importer-item-toggle-left-behind-1');
    // The key's box is there but cannot be ticked until the switch is on.
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*data-testid="importer-item-toggle-secret-openai_api_key"[^>]*disabled=""/);
    expect(html).toMatch(/<input[^>]*data-testid="importer-secrets-optin"(?![^>]*checked)/);
  });

  it('says plainly that the layouts were not tried against a real setup, and what the new bot starts with', () => {
    expect(html).toContain('has not been tried against a real Hermes or OpenClaw setup');
    expect(html).toContain('starts with no tools, no internet and no keys');
    expect(html).toContain('Sign-ins for other companies’ own apps are never brought over');
  });

  it('draws text from the other app’s folder as text, never as markup', () => {
    expect(html).toContain('You are &lt;b&gt;Mira&lt;/b&gt;. &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>');
  });

  it('the card asks once, offers a preview per setup found, and can be declined in one tap; with nothing found it is not there', () => {
    const card = renderToStaticMarkup(createElement(Card, { sources: [{ kind: 'hermes', path: '/h', found: true }, { kind: 'openclaw', path: '/o', found: false }], onDone: () => undefined }));
    for (const id of ['importer-card', 'importer-open-hermes', 'importer-decline']) expect(card).toContain(`data-testid="${id}"`);
    expect(card).not.toContain('importer-open-openclaw');
    expect(card).toContain('I found a Hermes setup on this PC. Bring it across?');
    expect(renderToStaticMarkup(createElement(Card, { sources: [{ kind: 'hermes', path: '/h', found: false }], onDone: () => undefined }))).toBe('');
  });
});
