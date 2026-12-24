import { createHash } from 'node:crypto';
import type { CalendarChangeInput, CalendarPlace } from '../../shared/calendar';

/**
 * The key a "yes" to a calendar entry is remembered under. A standing yes
 * answers for exactly one key, so the key says all that the yes was about:
 * the kind of change, the mailbox, and in a mailbox with several calendars
 * which one of them. The main process reads the same keys, to take a yes
 * back when its calendar is no longer in use (main/approvals/connectionGrants.ts).
 */

/** A calendar's address as a short, fixed text. The address itself stays out of the key, and so out of the audit log: it can hold an account number. */
export const placeKey = (address: string): string => createHash('sha256').update(address, 'utf8').digest('hex').slice(0, 16);

const withPlace = (key: string, place: CalendarPlace | undefined): string => (place === undefined ? key : `${key}:${placeKey(place.address)}`);

/** Made from the entry alone, so it is the same when the entry is asked about again. */
export const calendarRuleKey = (mailboxId: string, place?: CalendarPlace): string => withPlace(`calendar_create:${mailboxId}`, place);

export const calendarChangeRuleKey = (op: CalendarChangeInput['op'], mailboxId: string, place?: CalendarPlace): string => withPlace(`calendar_${op}:${mailboxId}`, place);

/** What such a key is about, or null for any other key. An id holds no colon (shared/ids.ts). */
export function calendarOfRuleKey(ruleKey: string): { mailboxId: string; place?: string } | null {
  const found = /^calendar_(?:create|update|cancel):([^:]+)(?::([0-9a-f]{16}))?$/.exec(ruleKey);
  return found?.[1] === undefined ? null : { mailboxId: found[1], ...(found[2] !== undefined ? { place: found[2] } : {}) };
}
