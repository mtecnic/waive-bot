import { afterEach, describe, expect, it } from 'vitest';
import { routineDraftStore } from '../../../src/renderer/src/features/routines/draftStore';
import type { Draft } from '../../../src/renderer/src/features/routines/draftStore';
import { MAIL_FIELDS_COPY } from '../../../src/renderer/src/features/routines/MailFields';
import { EMPTY_WHEN } from '../../../src/renderer/src/features/routines/schedule';

const draft = (over: Partial<Draft> = {}): Draft => ({ id: null, saveId: 'r1', name: 'New invoices', prompt: 'Read the new file and add its total to the sheet.', botId: 'assistant', heartbeat: false, when: { ...EMPTY_WHEN, kind: 'folder' }, maxRunsPerHour: 10, ...over });

afterEach(() => routineDraftStore.getState().setDraft(null));

describe('a half-written scheduled task', () => {
  it('is held outside the page, so leaving the page and coming back does not lose it', () => {
    // The page writes to the store; nothing about the page itself has to stay alive for the draft to.
    routineDraftStore.getState().setDraft(draft());
    expect(routineDraftStore.getState().draft).toMatchObject({ name: 'New invoices', prompt: 'Read the new file and add its total to the sheet.' });
    // Changed the way the form changes it: from what is there now.
    routineDraftStore.getState().setDraft((current) => (current === null ? current : { ...current, name: 'Invoices' }));
    expect(routineDraftStore.getState().draft?.name).toBe('Invoices');
    expect(routineDraftStore.getState().draft?.when.kind).toBe('folder');
    // Saving or cancelling clears it.
    routineDraftStore.getState().setDraft(null);
    expect(routineDraftStore.getState().draft).toBeNull();
  });

  it('the form says so where it sends the owner to another page', () => {
    expect(MAIL_FIELDS_COPY.noMailbox).toContain('What you have typed here is kept');
  });
});
