import type { MailboxConfig } from '../../../../shared/mail';
import { useAppStore } from '../../state/appStore';

// Saves run one after another: each reads the settings the previous one
// stored, so two quick ticks cannot overwrite each other.
let queue: Promise<unknown> = Promise.resolve();

/** Applies `change` to one mailbox and saves. False when nothing could be saved or the mailbox is gone. */
export function updateMailbox(mailboxId: string, change: (current: MailboxConfig) => MailboxConfig): Promise<boolean> {
  const job = async (): Promise<boolean> => {
    const app = useAppStore.getState();
    const settings = app.settings;
    if (settings === null) return false;
    const current = settings.mail.mailboxes.find((mailbox) => mailbox.id === mailboxId);
    if (current === undefined) return false;
    const next = change(current);
    if (next === current) return true;
    return app.saveSettings({ ...settings, mail: { ...settings.mail, mailboxes: settings.mail.mailboxes.map((mailbox) => (mailbox.id === mailboxId ? next : mailbox)) } });
  };
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}

/** The directory a Microsoft registration belongs to. Empty goes back to "any account". */
export function setMicrosoftTenant(tenant: string): Promise<boolean> {
  const job = async (): Promise<boolean> => {
    const app = useAppStore.getState();
    const settings = app.settings;
    if (settings === null) return false;
    const value = tenant.trim() === '' ? 'common' : tenant.trim();
    if (!/^[A-Za-z0-9.-]{1,64}$/.test(value)) return false;
    const oauth = settings.integrations.oauth;
    if (oauth.microsoft.tenant === value) return true;
    return app.saveSettings({ ...settings, integrations: { ...settings.integrations, oauth: { ...oauth, microsoft: { ...oauth.microsoft, tenant: value } } } });
  };
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}
