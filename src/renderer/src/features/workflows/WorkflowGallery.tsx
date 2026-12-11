import { useState } from 'react';
import type { OnboardingGoal, Settings } from '../../../../shared/settings';
import { applyWorkflow, workflowGaps } from '../../../../shared/workflows';
import type { WorkflowId, WorkflowTemplate } from '../../../../shared/workflows';
import { useAppStore } from '../../state/appStore';
import { featureChange } from '../mailboxes/mailboxCopy';
import { updateMailbox } from '../mailboxes/settingsActions';
import { normaliseAddress } from '../onboarding/guideMachine';
import { cardProblem, initialForm, offeredTemplates, paramsFor } from './model';
import type { CardForm } from './model';
import './workflows.css';

export interface WorkflowGalleryProps {
  /** Called once a ready-made helper has been switched on. */
  onApplied?: (id: WorkflowId, botId: string) => void;
  /** The goals whose helpers are drawn. Unset: the ones marked as built (GOALS_BUILT). Tests pass their own. */
  goals?: readonly OnboardingGoal[];
}

const RHYTHMS: readonly { value: CardForm['every']; label: string }[] = [
  { value: 'hour', label: 'Every hour' },
  { value: 'six-hours', label: 'Every six hours' },
  { value: 'day', label: 'Once a day' },
];

function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

type CardNote = { ok: boolean; text: string };

function Card({ template, settings, onApplied }: { template: WorkflowTemplate; settings: Settings; onApplied?: (id: WorkflowId, botId: string) => void }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [form, setForm] = useState<CardForm>(() => initialForm(template, settings));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<CardNote | null>(null);
  const id = template.id;
  const url = normaliseAddress(form.url);
  const problem = cardProblem(id, form, settings, url);
  const setView = useAppStore((s) => s.setView);
  const chosenMailbox = settings.mail.mailboxes.find((mailbox) => mailbox.id === form.mailboxId);
  // What the card promises that this mailbox cannot give yet (labelling, the calendar).
  const gaps = workflowGaps(id, chosenMailbox);
  const switchOn = (feature: 'organise' | 'calendar'): void => {
    if (chosenMailbox === undefined) return;
    const change = featureChange(chosenMailbox, feature, true);
    // A mailbox signed in through Google or Microsoft has to be signed in again for a wider permission; that is done on its own card.
    if (change.kind !== 'save') return setView('mail');
    void updateMailbox(chosenMailbox.id, (current) => ({ ...current, features: change.features }));
  };
  const edit = (patch: Partial<CardForm>): void => {
    setForm((current) => ({ ...current, ...patch }));
    setNote(null);
  };

  const pickFolder = async (): Promise<void> => {
    try {
      // From the system's own picker, so the page never names a path.
      const folder = await window.waivebot.app.pickFolder('workspace');
      if (folder !== null) edit({ folder });
    } catch {
      setNote({ ok: false, text: 'The folder could not be chosen. Please try again.' });
    }
  };

  const take = async (): Promise<void> => {
    setBusy(true);
    setNote(null);
    try {
      const current = useAppStore.getState().settings;
      if (current === null) return;
      const result = applyWorkflow(current, id, paramsFor(id, form, current, url, localTimezone()));
      if (!result.ok) {
        setNote({ ok: false, text: result.message });
        return;
      }
      if (!(await saveSettings(result.settings))) {
        setNote({ ok: false, text: 'The helper could not be saved. Please try again.' });
        return;
      }
      // After the settings: a task for a bot that does not exist yet would be refused.
      if (result.routine !== undefined) await window.waivebot.routines.save(result.routine);
      const name = result.settings.bots.find((bot) => bot.id === result.botId)?.name ?? template.botName;
      const taken = workflowGaps(id, result.settings.mail.mailboxes.find((mailbox) => mailbox.id === form.mailboxId));
      const limit = taken.some((gap) => gap.feature === 'calendar') ? ', for your mail only (no calendar)' : taken.some((gap) => gap.feature === 'organise') ? ', for drafts only (no labelling yet)' : '';
      setNote({
        ok: true,
        text: `${name} is ready${limit}.${result.routine !== undefined ? ' Its task is under Scheduled tasks and runs while waivebot is open.' : ' Choose it in the chat to use it.'}`,
      });
      onApplied?.(id, result.botId);
    } catch {
      setNote({ ok: false, text: 'The helper was saved, but its scheduled task could not be. Add the task under Scheduled tasks, or try again.' });
    } finally {
      setBusy(false);
    }
  };

  const needs = template.needs;
  return (
    <li className="workflow-card" data-testid={`workflow-card-${id}`}>
      <h4>{template.title}</h4>
      <p className="muted">{template.summary}</p>

      {(needs.includes('mailbox') || (id === 'paperwork' && settings.mail.mailboxes.length > 0)) && settings.mail.mailboxes.length > 0 && (
        <label className="workflow-field">
          <span>{id === 'paperwork' ? 'Also read attachments from (optional)' : 'Mailbox'}</span>
          <select data-testid={`workflow-mailbox-${id}`} value={form.mailboxId} onChange={(e) => edit({ mailboxId: e.target.value })}>
            <option value="">{id === 'paperwork' ? 'No mailbox' : 'Choose a mailbox'}</option>
            {settings.mail.mailboxes.map((mailbox) => (
              <option key={mailbox.id} value={mailbox.id}>
                {mailbox.label === mailbox.address ? mailbox.address : `${mailbox.label} (${mailbox.address})`}
              </option>
            ))}
          </select>
        </label>
      )}

      {needs.includes('folder') && (
        <div className="workflow-field">
          <button type="button" data-testid={`workflow-folder-${id}`} onClick={() => void pickFolder()}>
            {form.folder === '' ? 'Choose the folder' : 'Choose another folder'}
          </button>
          {form.folder !== '' && <span className="muted workflow-folder">{form.folder}</span>}
        </div>
      )}

      {needs.includes('web') && (
        <>
          <label className="workflow-field">
            <span>Page address</span>
            <input type="text" data-testid={`workflow-url-${id}`} placeholder="www.example.com/product" value={form.url} onChange={(e) => edit({ url: e.target.value })} />
          </label>
          <label className="workflow-field">
            <span>What to look for (optional)</span>
            <input type="text" data-testid={`workflow-look-for-${id}`} maxLength={500} placeholder="the price of the 5 kg bag" value={form.lookFor} onChange={(e) => edit({ lookFor: e.target.value })} />
          </label>
          <label className="workflow-field">
            <span>How often</span>
            <select data-testid={`workflow-every-${id}`} value={form.every} onChange={(e) => edit({ every: e.target.value as CardForm['every'] })}>
              {RHYTHMS.map((rhythm) => (
                <option key={rhythm.value} value={rhythm.value}>
                  {rhythm.label}
                </option>
              ))}
            </select>
          </label>
        </>
      )}

      {needs.includes('connector') && settings.connectors.some((c) => c.enabled) && (
        <label className="workflow-field">
          <span>Answer from</span>
          <select data-testid={`workflow-connector-${id}`} value={form.connectorId} onChange={(e) => edit({ connectorId: e.target.value })}>
            <option value="">Choose a connection</option>
            {settings.connectors
              .filter((connector) => connector.enabled)
              .map((connector) => (
                <option key={connector.id} value={connector.id}>
                  {connector.name}
                </option>
              ))}
          </select>
        </label>
      )}

      {gaps.map((gap) => (
        <div key={gap.feature} className="banner banner-warn workflow-gap" role="status" data-testid={`workflow-gap-${id}`} data-feature={gap.feature}>
          <p>{gap.text}</p>
          {gap.available && chosenMailbox !== undefined && (
            <button type="button" data-testid={`workflow-gap-fix-${id}`} onClick={() => switchOn(gap.feature)}>
              {featureChange(chosenMailbox, gap.feature, true).kind === 'save' ? (gap.feature === 'organise' ? 'Switch on Tidy up' : 'Switch on Calendar') : 'Open Mailboxes'}
            </button>
          )}
        </div>
      ))}
      {problem !== null && (
        <p className="muted" data-testid={`workflow-needs-${id}`}>
          {problem}
        </p>
      )}
      <button type="button" className="primary" data-testid={`workflow-take-${id}`} disabled={busy || problem !== null} onClick={() => void take()}>
        {busy ? 'Setting up…' : 'Take this helper'}
      </button>
      {note !== null && (
        <p className={note.ok ? 'banner banner-ok' : 'banner banner-warn'} role="status" data-testid={`workflow-result-${id}`} data-ok={note.ok}>
          {note.text}
        </p>
      )}
    </li>
  );
}

/**
 * The ready-made helpers an owner can switch on in one step: inbox triage,
 * a morning briefing, paperwork sorting, a page watcher, questions about
 * their own data. The same helpers the first-run guide offers, made by the
 * same function, so a helper is what its card says wherever it was taken.
 *
 * Only helpers whose goal is marked as built are drawn; with none, nothing is.
 */
export function WorkflowGallery({ onApplied, goals }: WorkflowGalleryProps) {
  const settings = useAppStore((s) => s.settings);
  if (settings === null) return null;
  return <WorkflowGalleryView settings={settings} {...(goals !== undefined ? { goals } : {})} {...(onApplied !== undefined ? { onApplied } : {})} />;
}

/** The gallery itself, given the settings it reads. */
export function WorkflowGalleryView({ settings, onApplied, goals }: WorkflowGalleryProps & { settings: Settings }) {
  const templates = offeredTemplates(goals);
  if (templates.length === 0) return null;
  return (
    <section className="workflow-gallery" data-testid="workflow-gallery" aria-label="Ready-made helpers">
      <h3>Ready-made helpers</h3>
      <p className="muted">Each one is a bot set up for one job, with only the access that job needs. You can change it afterwards like any other bot.</p>
      <ul className="workflow-cards">
        {templates.map((template) => (
          <Card key={template.id} template={template} settings={settings} {...(onApplied !== undefined ? { onApplied } : {})} />
        ))}
      </ul>
    </section>
  );
}
