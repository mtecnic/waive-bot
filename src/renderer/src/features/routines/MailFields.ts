import { createElement as h } from 'react';
import type { ReactElement } from 'react';
import { senderCheckAvailable } from '../../../../shared/mail';
import type { MailboxConfig } from '../../../../shared/mail';
import type { MailWhen } from './schedule';
import { toolLabel } from './toolWords';

/**
 * Whether "Only from these people" can work on a mailbox. It rests on the
 * mail service confirming who sent a message; where that cannot be had, the
 * form says so instead of saving a task that would silently ignore everybody.
 */
export type SenderCheck = 'ok' | 'not-available' | 'needs-server-name';

export function senderCheckOf(mailbox: Pick<MailboxConfig, 'provider' | 'imap'>): SenderCheck {
  if (!senderCheckAvailable(mailbox.provider)) return 'not-available';
  if (mailbox.provider === 'imap' && (mailbox.imap?.authservId ?? '').trim() === '') return 'needs-server-name';
  return 'ok';
}

export interface MailFieldsProps {
  mail: MailWhen;
  patch(change: Partial<MailWhen>): void;
  mailboxes: readonly { id: string; label: string; address: string; enabled: boolean; senderCheck?: SenderCheck }[];
  /** The tools of the bot this task belongs to: a trusted sender can be given some of these, never more. */
  botTools: readonly string[];
  maxRuns: number;
  setMaxRuns(value: number): void;
  /** The bot the task belongs to, and whether it may read the chosen mailbox. Without that, mail never starts the task. */
  bot?: { name: string; canRead: boolean };
  /** Gives the bot "Read" on the chosen mailbox. */
  onAllowRead?(): void;
}

/** What the owner is told, kept in one place so the words can be read and checked without the markup around them. */
export const MAIL_FIELDS_COPY = {
  legend: 'Which mail starts this task',
  noMailbox: 'No mailbox is connected yet. Connect one under Mail first, then come back to Scheduled tasks. What you have typed here is kept while you do that.',
  any: 'Leave a field empty to mean \u201cany\u201d. Every field you fill in must match. Only mail that arrives from now on counts, never mail that is already there.',
  safety:
    'The bot is given the sender, the subject and a short summary of each message, never the message itself. Sign-in codes, password resets and security alerts are never passed on. Mail beyond the hourly limit waits its turn, and you are told.',
  trustedTitle: 'Only from these people',
  trustedWhy:
    'Switch this on to give the bot work by sending it an email. Then only mail from the addresses below starts this task, and what they write is the job. The app accepts a message only when your own mail service confirms it really came from that address, because a sender line by itself is easy to fake. Everything else is ignored and noted in the activity log.',
  trustedTools:
    'What a run started this way may use. Leave everything unticked and it can only answer in its report. An email can never approve anything or change a setting: whatever needs your yes still waits for you in Approvals.',
  noTools: 'This bot has no tools switched on.',
  noRead: (bot: string): string => `${bot} is not allowed to read this mailbox yet, so new mail could not start this task.`,
  allowRead: (bot: string): string => `Let ${bot} read this mailbox`,
  trustedNotAvailable:
    'Not available yet for Microsoft 365 and Outlook mailboxes: this app cannot yet be certain who really sent a message there. A task for all mail, or for mail matching the fields above, works as usual.',
  trustedNeedsServerName:
    'Not available for this mailbox yet. First fill in “How your mail server signs its sender checks” on this mailbox’s card under Mail, then Mailboxes. Without it nobody could be accepted.',
  trustedCannotWork: 'As this mailbox is set up now, nobody on this list can be accepted, so this task will not start. Untick this, or see the note below.',
} as const;

/**
 * The fields of "When mail arrives": which mailbox, which messages, and who
 * may give the bot work by mail. Written without JSX so the unit tests,
 * which are checked as plain TypeScript, can render it.
 */
export function MailFields({ mail, patch, mailboxes, botTools, maxRuns, setMaxRuns, bot, onAllowRead }: MailFieldsProps): ReactElement {
  const usable = mailboxes.filter((mailbox) => mailbox.enabled);
  const toggleTool = (name: string, on: boolean): void => patch({ trustedTools: on ? [...new Set([...mail.trustedTools, name])] : mail.trustedTools.filter((tool) => tool !== name) });
  const text = (label: string, testId: string, value: string, change: (value: string) => void, placeholder: string, maxLength: number): ReactElement =>
    h('label', { key: testId }, label, h('input', { 'data-testid': testId, value, maxLength, placeholder, spellCheck: false, onChange: (event: { target: { value: string } }) => change(event.target.value) }));

  const picker =
    usable.length === 0
      ? h('p', { key: 'none', className: 'routines-banner warn', 'data-testid': 'routine-mail-no-mailbox', role: 'status' }, MAIL_FIELDS_COPY.noMailbox)
      : h(
          'label',
          { key: 'mailbox' },
          'Mailbox',
          h(
            'select',
            { 'data-testid': 'routine-mail-mailbox', value: mail.mailboxId, onChange: (event: { target: { value: string } }) => patch({ mailboxId: event.target.value }) },
            h('option', { key: '', value: '' }, 'Choose a mailbox'),
            ...usable.map((mailbox) => h('option', { key: mailbox.id, value: mailbox.id }, mailbox.label === mailbox.address ? mailbox.address : `${mailbox.label} (${mailbox.address})`)),
            // A saved task whose mailbox has gone still shows what it is set to, so the owner can see why it does not start.
            mail.mailboxId !== '' && !usable.some((mailbox) => mailbox.id === mail.mailboxId) ? h('option', { key: 'gone', value: mail.mailboxId }, 'A mailbox that is no longer connected') : null,
          ),
        );

  const chosen = usable.find((mailbox) => mailbox.id === mail.mailboxId);
  const senderCheck: SenderCheck = chosen?.senderCheck ?? 'ok';
  const senderNote = senderCheck === 'not-available' ? MAIL_FIELDS_COPY.trustedNotAvailable : senderCheck === 'needs-server-name' ? MAIL_FIELDS_COPY.trustedNeedsServerName : null;

  const noRead =
    chosen !== undefined && bot !== undefined && !bot.canRead
      ? h(
          'div',
          { key: 'no-read', className: 'routines-banner warn', 'data-testid': 'routine-mail-no-read', role: 'status' },
          h('p', { key: 'text' }, MAIL_FIELDS_COPY.noRead(bot.name)),
          onAllowRead !== undefined ? h('button', { key: 'fix', type: 'button', 'data-testid': 'routine-mail-allow-read', onClick: onAllowRead }, MAIL_FIELDS_COPY.allowRead(bot.name)) : null,
        )
      : null;

  const trusted = h(
    'section',
    { key: 'trusted', className: 'routine-mail-trusted', 'data-testid': 'routine-mail-trusted' },
    h(
      'label',
      { key: 'on', className: 'routine-check' },
      // Where it cannot work it cannot be switched on; one that is already on can still be switched off.
      h('input', { type: 'checkbox', 'data-testid': 'routine-mail-trusted-on', checked: mail.trustedOn, disabled: senderNote !== null && !mail.trustedOn, onChange: (event: { target: { checked: boolean } }) => patch({ trustedOn: event.target.checked }) }),
      MAIL_FIELDS_COPY.trustedTitle,
    ),
    h('p', { key: 'why', className: 'muted' }, MAIL_FIELDS_COPY.trustedWhy),
    senderNote !== null && mail.trustedOn ? h('p', { key: 'cannot', className: 'routines-banner warn', 'data-testid': 'routine-mail-trusted-cannot', role: 'status' }, MAIL_FIELDS_COPY.trustedCannotWork) : null,
    senderNote !== null ? h('p', { key: 'unavailable', className: 'routines-banner warn', 'data-testid': 'routine-mail-trusted-unavailable', 'data-why': senderCheck, role: 'status' }, senderNote) : null,
    ...(mail.trustedOn
      ? [
          h(
            'label',
            { key: 'senders' },
            'Addresses (one per line)',
            h('textarea', { 'data-testid': 'routine-mail-trusted-senders', rows: 3, value: mail.trustedSenders, placeholder: 'you@example.com', spellCheck: false, onChange: (event: { target: { value: string } }) => patch({ trustedSenders: event.target.value }) }),
          ),
          h('p', { key: 'tools-why', className: 'muted' }, MAIL_FIELDS_COPY.trustedTools),
          botTools.length === 0
            ? h('p', { key: 'no-tools', className: 'muted' }, MAIL_FIELDS_COPY.noTools)
            : h(
                'ul',
                { key: 'tools', className: 'routine-mail-tools' },
                ...botTools.map((name) =>
                  h(
                    'li',
                    { key: name },
                    h(
                      'label',
                      { className: 'routine-check' },
                      h('input', { type: 'checkbox', 'data-testid': 'routine-mail-trusted-tool', 'data-tool': name, checked: mail.trustedTools.includes(name), onChange: (event: { target: { checked: boolean } }) => toggleTool(name, event.target.checked) }),
                      toolLabel(name),
                    ),
                  ),
                ),
              ),
        ]
      : []),
  );

  return h(
    'fieldset',
    { className: 'routine-mail', 'data-testid': 'routine-mail-fields' },
    h('legend', { key: 'legend' }, MAIL_FIELDS_COPY.legend),
    picker,
    noRead,
    h('p', { key: 'any', className: 'muted' }, MAIL_FIELDS_COPY.any),
    text('From', 'routine-mail-from', mail.from, (value) => patch({ from: value }), 'name@example.com or example.com', 200),
    text('Sent to', 'routine-mail-to', mail.to, (value) => patch({ to: value }), 'orders@example.com', 200),
    text('Subject contains', 'routine-mail-subject', mail.subject, (value) => patch({ subject: value }), 'invoice', 200),
    text('Label or folder', 'routine-mail-label', mail.label, (value) => patch({ label: value }), 'Suppliers', 100),
    h(
      'label',
      { key: 'attachment', className: 'routine-check' },
      h('input', { type: 'checkbox', 'data-testid': 'routine-mail-attachment', checked: mail.hasAttachment, onChange: (event: { target: { checked: boolean } }) => patch({ hasAttachment: event.target.checked }) }),
      'Only mail with an attachment',
    ),
    h(
      'label',
      { key: 'max' },
      'At most this many runs an hour',
      h('input', { type: 'number', 'data-testid': 'routine-mail-max-runs', min: 1, max: 1000, value: maxRuns, onChange: (event: { target: { value: string } }) => setMaxRuns(Number(event.target.value)) }),
    ),
    h('p', { key: 'safety', className: 'muted', 'data-testid': 'routine-mail-safety' }, MAIL_FIELDS_COPY.safety),
    trusted,
  );
}
