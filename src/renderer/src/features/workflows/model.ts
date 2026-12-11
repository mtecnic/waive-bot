import type { OnboardingGoal, Settings } from '../../../../shared/settings';
import { GOALS_BUILT, WORKFLOW_TEMPLATES, watchHostOf, workflowTemplate } from '../../../../shared/workflows';
import type { WorkflowId, WorkflowParams, WorkflowTemplate } from '../../../../shared/workflows';

// What the gallery of ready-made helpers decides, kept apart from its drawing so it can be tested without a browser.

/** The helpers offered: those whose goal is built and tested end to end. No card for something that does not work yet. */
export function offeredTemplates(built: readonly OnboardingGoal[] = GOALS_BUILT): WorkflowTemplate[] {
  return WORKFLOW_TEMPLATES.filter((template) => built.includes(template.goal));
}

/** What a card's form holds. */
export interface CardForm {
  mailboxId: string;
  connectorId: string;
  folder: string;
  url: string;
  lookFor: string;
  every: NonNullable<WorkflowParams['every']>;
}

export const EMPTY_FORM: CardForm = { mailboxId: '', connectorId: '', folder: '', url: '', lookFor: '', every: 'hour' };

/**
 * The form a card starts with. With one mailbox or one connection there is
 * nothing to choose, so it is filled in, but only where the helper needs it:
 * on the Paperwork card mail is an optional extra, and a helper described as
 * reading "documents in one folder" must not be handed the owner's whole
 * mailbox because it happened to be the only one.
 */
export function initialForm(template: Pick<WorkflowTemplate, 'needs'>, settings: Settings): CardForm {
  const enabled = settings.connectors.filter((connector) => connector.enabled);
  return {
    ...EMPTY_FORM,
    mailboxId: template.needs.includes('mailbox') && settings.mail.mailboxes.length === 1 ? (settings.mail.mailboxes[0]?.id ?? '') : '',
    connectorId: template.needs.includes('connector') && enabled.length === 1 ? (enabled[0]?.id ?? '') : '',
  };
}

/** What must be chosen or connected before the card's button does anything, as a sentence; null when it is ready. */
export function cardProblem(id: WorkflowId, form: CardForm, settings: Settings, url: string | null): string | null {
  const template = workflowTemplate(id);
  if (template.needs.includes('mailbox')) {
    if (settings.mail.mailboxes.length === 0) return 'Connect a mailbox under Mail first.';
    if (form.mailboxId === '') return 'Choose the mailbox it should work in.';
  }
  if (template.needs.includes('folder') && form.folder === '' && settings.bots.find((bot) => bot.id === 'paperwork')?.workspaceRoot === undefined) {
    return 'Choose the folder your documents are in.';
  }
  if (template.needs.includes('web') && url === null) return form.url.trim() === '' ? 'Enter the address of the page to watch.' : 'That does not look like a page address. Copy it from the top of your browser.';
  if (template.needs.includes('connector')) {
    if (!settings.connectors.some((connector) => connector.enabled)) return 'Connect a database or a web service under Your data first.';
    if (form.connectorId === '') return 'Choose what it should answer from.';
  }
  return null;
}

/**
 * A Watcher watches one page, on one site. A second page on another site is
 * a second Watcher ("watcher-2"), so the first keeps the one site it may
 * reach. The same site again updates the Watcher that already has it.
 */
export function watcherBotId(settings: Settings, url: string): string {
  const host = watchHostOf(url);
  const watchers = settings.bots.filter((bot) => /^watcher(-\d+)?$/.test(bot.id));
  const sameSite = watchers.find((bot) => bot.network.mode === 'allowlist' && bot.network.hosts.length === 1 && bot.network.hosts[0] === host);
  if (sameSite !== undefined) return sameSite.id;
  if (!watchers.some((bot) => bot.id === 'watcher')) return 'watcher';
  for (let n = 2; ; n += 1) {
    const id = `watcher-${String(n)}`;
    if (!settings.bots.some((bot) => bot.id === id)) return id;
  }
}

/** The form as the parameters applyWorkflow takes. `url` is the address already made whole. */
export function paramsFor(id: WorkflowId, form: CardForm, settings: Settings, url: string | null, timezone: string): WorkflowParams {
  switch (id) {
    case 'inbox-triage':
    case 'morning-briefing':
      return { mailboxId: form.mailboxId, timezone };
    case 'paperwork':
      return { ...(form.folder !== '' ? { folder: form.folder } : {}), ...(form.mailboxId !== '' ? { mailboxId: form.mailboxId } : {}) };
    case 'watcher':
      return {
        ...(url !== null ? { url, botId: watcherBotId(settings, url) } : {}),
        ...(form.lookFor.trim() !== '' ? { lookFor: form.lookFor.trim() } : {}),
        every: form.every,
        timezone,
      };
    case 'ask-data':
      return { connectorId: form.connectorId };
  }
}
