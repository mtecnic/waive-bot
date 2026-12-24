import type { AuditInput } from '../../shared/audit';
import type { MailGrant, MailSettings, SendRule } from '../../shared/mail';

const USES = ['read', 'draft', 'organise', 'send'] as const;

function grantsOf(mail: MailSettings): Map<string, MailGrant> {
  const out = new Map<string, MailGrant>();
  for (const mailbox of mail.mailboxes) for (const grant of mailbox.grants) out.set(`${mailbox.id}\n${grant.botId}`, grant);
  return out;
}

function ruleDetail(rule: SendRule): string {
  const conditions = [rule.replyInThread ? 'reply-in-thread' : '', rule.recipientsKnown ? 'known-recipients' : '', rule.recipientsOwnDomain ? 'own-domain' : ''].filter((word) => word !== '');
  return `rule ${rule.id}; daily cap ${String(rule.dailyCap)}${conditions.length > 0 ? `; ${conditions.join(', ')}` : ''}`;
}

/**
 * The activity-log lines for a change of the mail settings (requirement
 * E18): one line for every use of a mailbox a bot was given or lost, for a
 * change of its calendar level, and for every standing send rule that was
 * made, removed, switched or changed. Giving a bot a mailbox is a settings
 * edit like any other, so without this the log showed each use of a
 * credential and never who had been allowed to use it, or since when.
 *
 * Pure: identifiers and levels only, never an address or a message.
 */
export function mailAccessChanges(before: MailSettings, after: MailSettings): AuditInput[] {
  const out: AuditInput[] = [];
  const was = grantsOf(before);
  const now = grantsOf(after);
  for (const key of new Set([...was.keys(), ...now.keys()])) {
    const [mailboxId = '', botId = ''] = key.split('\n');
    const old = was.get(key);
    const next = now.get(key);
    const resource = `mailbox ${mailboxId}`;
    for (const use of USES) {
      const had = old?.[use] === true;
      const has = next?.[use] === true;
      if (had !== has) out.push({ kind: 'grant', botId, action: `mail-${use}`, status: has ? 'granted' : 'revoked', resource });
    }
    const hadCalendar = old?.calendar ?? 'none';
    const hasCalendar = next?.calendar ?? 'none';
    if (hadCalendar !== hasCalendar) {
      out.push({ kind: 'grant', botId, action: 'calendar', status: hasCalendar === 'none' ? 'revoked' : 'granted', resource, detail: `calendar ${hadCalendar} -> ${hasCalendar}` });
    }
    const hadContacts = old?.contacts ?? 'none';
    const hasContacts = next?.contacts ?? 'none';
    if (hadContacts !== hasContacts) out.push({ kind: 'grant', botId, action: 'contacts', status: hasContacts === 'none' ? 'revoked' : 'granted', resource });
  }

  const rulesWas = new Map(before.sendRules.map((rule) => [rule.id, rule]));
  const rulesNow = new Map(after.sendRules.map((rule) => [rule.id, rule]));
  for (const id of new Set([...rulesWas.keys(), ...rulesNow.keys()])) {
    const old = rulesWas.get(id);
    const next = rulesNow.get(id);
    const rule = next ?? old;
    if (rule === undefined) continue;
    const base = { kind: 'grant' as const, botId: rule.botId, action: 'mail-send-rule', resource: `mailbox ${rule.mailboxId}` };
    if (old === undefined) out.push({ ...base, status: next?.enabled === false ? 'created-off' : 'granted', detail: ruleDetail(rule) });
    else if (next === undefined) out.push({ ...base, status: 'revoked', detail: `rule ${id} removed` });
    else if (old.enabled !== next.enabled) out.push({ ...base, status: next.enabled ? 'granted' : 'revoked', detail: `${ruleDetail(next)}; switched ${next.enabled ? 'on' : 'off'}` });
    else if (JSON.stringify(old) !== JSON.stringify(next)) out.push({ ...base, status: 'changed', detail: ruleDetail(next) });
  }
  return out;
}
