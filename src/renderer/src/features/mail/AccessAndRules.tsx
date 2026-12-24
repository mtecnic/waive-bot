import { useState } from 'react';
import type { MailGrant, SendRule } from '../../../../shared/mail';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { CALENDAR_GRANT_COPY, grantOf } from '../mailboxes/mailboxCopy';
import { addKnownContact, applyGrant, FLAG_COPY, grantBlocked, grantFlagsFor, greyedReasons, newSendRule, NOTHING_WITHOUT_YES, RULE_LIMITS, ruleProblem, ruleSentence, ruleTargets, withoutRule, withRule } from './mailLogic';
import type { GrantFlag, GrantValue } from './mailLogic';
import { changeSettings } from './settingsActions';

const CALENDAR_LEVELS: readonly MailGrant['calendar'][] = ['none', 'read', 'write'];

/**
 * One table: bots down, mailboxes across, a box for each thing a bot may do.
 * Ticking a box also puts the matching tools on the bot (and unticking the
 * last one takes them off), so there is one place to decide.
 */
export function AccessSection(props: { settings: Settings }) {
  const { settings } = props;
  const [failed, setFailed] = useState(false);
  const openMail = useAppStore((s) => s.openMail);
  const { mailboxes } = settings.mail;

  const set = (botId: string, mailboxId: string, flag: GrantFlag, value: GrantValue): void => {
    void changeSettings((current) => applyGrant(current, botId, mailboxId, flag, value)).then((ok) => setFailed(!ok));
  };

  const greyed = greyedReasons(mailboxes, settings.bots);
  const flags = grantFlagsFor(mailboxes);

  if (mailboxes.length === 0) return <p className="muted">Connect a mailbox first. You can then say here which bot may do what with it.</p>;

  return (
    <div className="mail-access">
      <p className="muted">Nothing is allowed until you tick it here. A bot sees only the mail tools for what is ticked, and only for these mailboxes.</p>
      {failed && (
        <p className="mail-notice" role="alert">
          That change could not be saved.
        </p>
      )}
      <div className="mail-table-wrap">
        <table className="mail-table" data-testid="mail-access-table">
          <thead>
            <tr>
              <th scope="col">Bot</th>
              <th scope="col">Mailbox</th>
              {flags.map((flag) => (
                <th key={flag} scope="col" title={FLAG_COPY[flag].help}>
                  {FLAG_COPY[flag].head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {settings.bots.flatMap((bot) =>
              mailboxes.map((mailbox) => {
                const grant = grantOf(mailbox, bot.id);
                return (
                  <tr key={`${bot.id}:${mailbox.id}`} data-testid={`mail-grant-row-${bot.id}-${mailbox.id}`}>
                    <th scope="row">{bot.name}</th>
                    <td>
                      {/* A mailbox that was never renamed is called by its address: said once, not twice. */}
                      {mailbox.label} {mailbox.label !== mailbox.address && <span className="muted">({mailbox.address})</span>}
                    </td>
                    {flags.map((flag) => {
                      const blocked = grantBlocked(mailbox, bot, flag);
                      const testId = `mail-grant-${bot.id}-${mailbox.id}-${flag}`;
                      const label = `${bot.name}: ${FLAG_COPY[flag].head} in ${mailbox.label}`;
                      return (
                        <td key={flag} title={blocked ?? FLAG_COPY[flag].help}>
                          {flag === 'calendar' ? (
                            <select data-testid={testId} aria-label={label} value={blocked !== null ? 'none' : grant.calendar} disabled={blocked !== null} onChange={(e) => set(bot.id, mailbox.id, flag, e.target.value as MailGrant['calendar'])}>
                              {CALENDAR_LEVELS.map((level) => (
                                <option key={level} value={level}>
                                  {CALENDAR_GRANT_COPY[level]}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input type="checkbox" data-testid={testId} aria-label={label} checked={blocked === null && (flag === 'contacts' ? grant.contacts === 'read' : grant[flag])} disabled={blocked !== null} onChange={(e) => set(bot.id, mailbox.id, flag, e.target.checked)} />
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              }),
            )}
          </tbody>
        </table>
      </div>
      {greyed.reasons.length > 0 && (
        <div className="mail-greyed" data-testid="mail-grant-greyed" role="note">
          <p>Why some boxes are greyed out:</p>
          <ul>
            {greyed.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
          {greyed.fixUnderMailboxes && (
            <button type="button" data-testid="mail-grant-open-mailboxes" onClick={() => openMail('mailboxes')}>
              Open Mailboxes
            </button>
          )}
        </div>
      )}
      <dl className="mail-legend">
        {flags.map((flag) => (
          <div key={flag}>
            <dt>{FLAG_COPY[flag].head}</dt>
            <dd className="muted">{FLAG_COPY[flag].help}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function RuleCard(props: { rule: SendRule; settings: Settings; onFailed: (failed: boolean) => void }) {
  const { rule, settings, onFailed } = props;
  const targets = ruleTargets(settings);
  const bot = settings.bots.find((entry) => entry.id === rule.botId);
  const mailbox = settings.mail.mailboxes.find((entry) => entry.id === rule.mailboxId);
  const problem = ruleProblem(rule, settings);
  const save = (next: SendRule): void => void changeSettings((current) => withRule(current, next)).then((ok) => onFailed(!ok));
  const tick = (key: 'enabled' | 'replyInThread' | 'recipientsKnown' | 'recipientsOwnDomain', label: string) => (
    <label className="mail-check">
      <input type="checkbox" data-testid={`mail-rule-${key}-${rule.id}`} checked={rule[key]} onChange={(e) => save({ ...rule, [key]: e.target.checked })} />
      <span>{label}</span>
    </label>
  );
  const target = `${rule.botId}|${rule.mailboxId}`;

  return (
    <li className="card mail-rule" data-testid={`mail-rule-${rule.id}`}>
      <p data-testid={`mail-rule-sentence-${rule.id}`}>{ruleSentence(rule, { bot: bot?.name ?? 'A bot that no longer exists', mailbox: mailbox?.label ?? 'a mailbox that is no longer connected' })}</p>
      {problem !== null && (
        <p className="mail-notice" data-testid={`mail-rule-problem-${rule.id}`}>
          {problem}
        </p>
      )}
      <label className="mail-field">
        <span>For</span>
        <select
          data-testid={`mail-rule-target-${rule.id}`}
          value={target}
          onChange={(e) => {
            const [botId, mailboxId] = e.target.value.split('|');
            if (botId !== undefined && mailboxId !== undefined) save({ ...rule, botId, mailboxId });
          }}
        >
          {!targets.some((entry) => `${entry.botId}|${entry.mailboxId}` === target) && <option value={target}>(no longer allowed)</option>}
          {targets.map((entry) => (
            <option key={`${entry.botId}|${entry.mailboxId}`} value={`${entry.botId}|${entry.mailboxId}`}>
              {entry.botName} sending from {entry.mailboxLabel}
            </option>
          ))}
        </select>
      </label>
      {tick('enabled', 'This rule is switched on')}
      <fieldset className="mail-conditions">
        <legend>Every condition that is ticked must hold</legend>
        {tick('replyInThread', 'It is an answer in a conversation, and everyone it goes to was already part of that conversation')}
        {tick('recipientsKnown', 'Everyone it goes to is on your list of known contacts, or inside your business')}
        {tick('recipientsOwnDomain', 'Everyone it goes to has an address at your own business')}
      </fieldset>
      <label className="mail-field mail-narrow">
        <span>At most this many a day</span>
        <input
          type="number"
          min={1}
          max={500}
          data-testid={`mail-rule-cap-${rule.id}`}
          value={rule.dailyCap}
          onChange={(e) => {
            const cap = Number(e.target.value);
            if (Number.isInteger(cap) && cap >= 1 && cap <= 500) save({ ...rule, dailyCap: cap });
          }}
        />
      </label>
      <div className="row">
        <span className="spacer" />
        <button type="button" className="danger" data-testid={`mail-rule-remove-${rule.id}`} onClick={() => void changeSettings((current) => withoutRule(current, rule.id)).then((ok) => onFailed(!ok))}>
          Remove this rule
        </button>
      </div>
    </li>
  );
}

/** The only way mail leaves without a yes: rules the owner writes here, checked by the app against the finished message. */
export function RulesSection(props: { settings: Settings }) {
  const { settings } = props;
  const [failed, setFailed] = useState(false);
  const [typed, setTyped] = useState('');
  const [contactMessage, setContactMessage] = useState<string | null>(null);
  const fresh = newSendRule(settings);

  const addContact = (): void => {
    const result = addKnownContact(settings.mail.knownContacts, typed);
    if (!result.ok) {
      setContactMessage(result.message);
      return;
    }
    setContactMessage(null);
    setTyped('');
    void changeSettings((current) => {
      const again = addKnownContact(current.mail.knownContacts, typed);
      return again.ok ? { ...current, mail: { ...current.mail, knownContacts: again.contacts } } : current;
    }).then((ok) => setFailed(!ok));
  };

  return (
    <div className="mail-rules">
      <p className="mail-promise" data-testid="mail-rules-promise">
        {NOTHING_WITHOUT_YES}
      </p>
      <p className="muted">{RULE_LIMITS}</p>
      {failed && (
        <p className="mail-notice" role="alert">
          That change could not be saved.
        </p>
      )}
      <ul className="card-list">
        {settings.mail.sendRules.map((rule) => (
          <RuleCard key={rule.id} rule={rule} settings={settings} onFailed={setFailed} />
        ))}
      </ul>
      {settings.mail.sendRules.length === 0 && (
        <p className="muted" data-testid="mail-rules-empty">
          There are no rules, so every message a bot wants to send comes to you first.
        </p>
      )}
      <div className="row">
        <button
          type="button"
          data-testid="mail-rule-add"
          disabled={fresh === null || settings.mail.sendRules.length >= 64}
          title={fresh === null ? 'First allow a bot to ask to send from a mailbox, under "Who can do what".' : undefined}
          onClick={() => fresh !== null && void changeSettings((current) => { const rule = newSendRule(current); return rule === null ? current : withRule(current, rule); }).then((ok) => setFailed(!ok))}
        >
          Add a rule
        </button>
        {fresh === null && <span className="muted">First allow a bot to ask to send from a mailbox, under "Who can do what".</span>}
      </div>

      <h3>Known contacts</h3>
      <p className="muted">Addresses a rule may treat as known. Add only people you really write to. Addresses at your own business count as known without being listed.</p>
      <div className="row">
        <input data-testid="mail-contact-input" value={typed} maxLength={320} placeholder="name@example.com" onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addContact()} />
        <button type="button" data-testid="mail-contact-add" onClick={addContact}>
          Add contact
        </button>
      </div>
      {contactMessage !== null && (
        <p className="mail-notice" data-testid="mail-contact-message">
          {contactMessage}
        </p>
      )}
      <ul className="mail-contacts" data-testid="mail-contacts">
        {settings.mail.knownContacts.map((address) => (
          <li key={address}>
            <span>{address}</span>
            <button
              type="button"
              className="ghost"
              aria-label={`Remove ${address}`}
              onClick={() => void changeSettings((current) => ({ ...current, mail: { ...current.mail, knownContacts: current.mail.knownContacts.filter((entry) => entry !== address) } })).then((ok) => setFailed(!ok))}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
