import { join } from 'node:path';
import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { copy } from '../../../src/renderer/src/features/onboarding/copy';
import { GOAL_STEPS, HELPER_GOALS } from '../../../src/renderer/src/features/onboarding/guideMachine';
import type { GoalData, GoalStepName, GuideState, HelperGoal } from '../../../src/renderer/src/features/onboarding/guideMachine';
import { Settings } from '../../../src/shared/settings';

// The goal steps and the gallery as markup. Clicking through them in the running app is an e2e job
// that integration adds when each goal is marked as built.

// The node type check does not read .tsx files, so the components are loaded by path, as the other page tests do.
const FEATURES = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'features');
async function component<Props>(file: string, name: string): Promise<FunctionComponent<Props>> {
  const loaded = (await import(join(FEATURES, file))) as Record<string, FunctionComponent<Props>>;
  const found = loaded[name];
  if (found === undefined) throw new Error(`${file} does not export ${name}`);
  return found;
}
interface GoalStepsProps {
  state: Goal;
  settings: Settings;
  dispatch: () => void;
  cannotUseTools?: boolean;
}
const GoalSteps = await component<GoalStepsProps>('onboarding/GoalSteps.tsx', 'GoalSteps');
const WorkflowGalleryView = await component<{ settings: Settings; goals: string[] }>('workflows/WorkflowGallery.tsx', 'WorkflowGalleryView');

const settings = Settings.parse({
  roles: { main: 'ollama/qwen' },
  mail: { mailboxes: [{ id: 'office', label: 'Office', provider: 'imap', address: 'office@example.com' }] },
  connectors: [
    { kind: 'database', id: 'books', name: 'Bookkeeping', engine: 'sqlite', file: '/data/books.db' },
    { kind: 'database', id: 'old', name: 'Old books', engine: 'sqlite', file: '/data/old.db', enabled: false },
  ],
});

type Goal = Extract<GuideState, { step: 'goal' }>;
function render(goal: HelperGoal, at: GoalStepName | 'finish', data: GoalData = {}, extra: Partial<Goal> = {}): string {
  const state: Goal = { step: 'goal', goal, at, data, ...extra };
  return renderToStaticMarkup(createElement(GoalSteps, { state, settings, dispatch: () => undefined }));
}

describe('goal steps on screen', () => {
  it('every step of every goal draws under its own test id, numbered, with a way to skip it and a way back', () => {
    for (const goal of HELPER_GOALS) {
      GOAL_STEPS[goal].forEach((step, index) => {
        const html = render(goal, step, { botId: 'helper' });
        expect(html, `${goal}/${step}`).toContain(`data-testid="goal-step-${step}"`);
        expect(html, `${goal}/${step}`).toContain(copy.goalStepOf(index + 1, GOAL_STEPS[goal].length));
        expect(html, `${goal}/${step}`).toContain('data-testid="goal-skip-step"');
        expect(html, `${goal}/${step}`).toContain('data-testid="goal-back"');
      });
      const finish = render(goal, 'finish', { botId: 'helper' });
      expect(finish).toContain('data-testid="goal-step-finish"');
      expect(finish).toContain('data-testid="goal-done"');
    }
  });

  it('inbox: offers the mailbox that is already connected and the way to connect another', () => {
    const html = render('inbox', 'mailbox');
    expect(html).toContain('data-testid="goal-use-mailbox-office"');
    expect(html).toContain('Use Office');
    // The mailboxes panel itself is mounted in the step.
    expect(html).toMatch(/mailbox/i);
  });

  it('the helper cannot be taken without what it works on, and the step says what is missing', () => {
    const missing = render('inbox', 'helper');
    expect(missing).toContain(copy.goalHelperMissing.mailbox);
    expect(missing).toMatch(/data-testid="goal-take-helper"[^>]*disabled/);
    const ready = render('inbox', 'helper', { mailboxId: 'office' });
    expect(ready).not.toContain('goal-helper-missing');
    expect(ready).not.toMatch(/data-testid="goal-take-helper"[^>]*disabled/);
    expect(ready).toContain('cannot send mail');
    // While it is being saved the button cannot be pressed twice.
    expect(render('inbox', 'helper', { mailboxId: 'office' }, { phase: 'taking' })).toContain(copy.goalTaking);
    expect(render('data', 'helper', { connectorId: 'books' }, { error: '&quot;Bookkeeping&quot; is switched off.' })).toContain('goal-helper-error');
  });

  it('inbox: the try has its button, and the goal ends on the drafts with the sentence that nothing was sent', () => {
    const tryStep = render('inbox', 'try', { mailboxId: 'office', botId: 'inbox' });
    expect(tryStep).toContain('data-testid="goal-try-it"');
    expect(tryStep).toContain(copy.inboxTryButton);
    expect(render('inbox', 'try', { botId: 'inbox' }, { phase: 'trying' })).not.toContain('data-testid="goal-try-it"');
    const tried = render('inbox', 'finish', { botId: 'inbox' }, { tried: true });
    expect(tried).toContain('Nothing was sent');
    expect(tried).toContain('data-testid="goal-open-mail"');
    expect(render('inbox', 'finish', { botId: 'inbox' })).toContain('Nothing is sent');
    // With no helper there is nothing to try and no drafts to open.
    expect(render('inbox', 'try')).not.toContain('goal-try-it');
    expect(render('inbox', 'finish')).not.toContain('goal-open-mail');
  });

  it('documents: a folder button, then a try that waits for a dropped file', () => {
    expect(render('documents', 'folder')).toContain('data-testid="goal-pick-folder"');
    expect(render('documents', 'helper', { folder: '/x' })).toContain('later version');
    expect(render('documents', 'try', { botId: 'paperwork' })).toContain(copy.documentsTryButton);
    expect(render('documents', 'try', { botId: 'paperwork' }, { phase: 'trying' })).toContain(copy.documentsTryWaiting);
  });

  it('monitor: asks for the address, what to look for and how often, and says it runs only while the app is open', () => {
    expect(render('monitor', 'address', { url: 'https://shop.example.com/' })).toContain('value="https://shop.example.com/"');
    expect(render('monitor', 'look-for')).toContain('data-testid="goal-look-for"');
    const often = render('monitor', 'often');
    for (const every of ['hour', 'six-hours', 'day']) expect(often).toContain(`data-testid="goal-every-${every}"`);
    expect(often).toContain('only while waivebot is open');
    expect(render('monitor', 'finish', { botId: 'watcher' })).toContain('could not be reached');
  });

  it('data: offers what is connected and switched on, and opens the connector steps', () => {
    const html = render('data', 'connect');
    expect(html).toContain('data-testid="goal-use-connector-books"');
    expect(html).not.toContain('goal-use-connector-old');
    expect(html).toContain('data-testid="goal-open-connect"');
  });

  it('says first when the chosen model cannot carry out tasks', () => {
    expect(render('inbox', 'mailbox')).not.toContain('goal-needs-tools');
    const state: Goal = { step: 'goal', goal: 'inbox', at: 'mailbox', data: {} };
    const html = renderToStaticMarkup(createElement(GoalSteps, { state, settings, dispatch: () => undefined, cannotUseTools: true }));
    expect(html).toContain('data-testid="goal-needs-tools"');
    // Before the step itself, so nobody connects a mailbox and then learns the model cannot use it.
    expect(html.indexOf('goal-needs-tools')).toBeLessThan(html.indexOf('goal-step-mailbox'));
  });
});

describe('the gallery on the Bots page', () => {
  it('draws nothing while no helper goal is marked as built: no card for something that does not work yet', () => {
    expect(renderToStaticMarkup(createElement(WorkflowGalleryView, { settings, goals: ['chat', 'discord'] }))).toBe('');
  });

  it('draws one card per helper of a built goal, each saying what it needs', () => {
    const html = renderToStaticMarkup(createElement(WorkflowGalleryView, { settings, goals: ['inbox', 'documents', 'monitor', 'data'] }));
    for (const id of ['inbox-triage', 'morning-briefing', 'paperwork', 'watcher', 'ask-data']) {
      expect(html).toContain(`data-testid="workflow-card-${id}"`);
      expect(html).toContain(`data-testid="workflow-take-${id}"`);
    }
    // One mailbox and one connection that is on: both are chosen already, so those cards are ready.
    expect(html).not.toContain('workflow-needs-inbox-triage');
    expect(html).not.toContain('workflow-needs-ask-data');
    // The Watcher and Paperwork still need their answer, and their buttons wait for it.
    expect(html).toContain('Enter the address of the page to watch.');
    expect(html).toContain('Choose the folder your documents are in.');
    expect(html).toMatch(/data-testid="workflow-take-watcher"[^>]*disabled|disabled[^>]*data-testid="workflow-take-watcher"/);
    expect(html).toContain('only while waivebot is open');
  });

  it('with nothing connected, the mail and data cards say where to connect first', () => {
    const html = renderToStaticMarkup(createElement(WorkflowGalleryView, { settings: Settings.parse({}), goals: ['inbox', 'data'] }));
    expect(html).toContain('Connect a mailbox under Mail first.');
    expect(html).toContain('Connect a database or a web service under Your data first.');
  });
});
