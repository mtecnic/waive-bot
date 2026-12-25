import type { Settings } from '../../shared/settings';
import { providerForKey } from '../secretBinding';

/** What the app says and knows about a saved secret on its way: never its value. */

/**
 * Whether a secret goes into a backup, or comes out of one. A pairing with another device is between these two
 * devices and is made again. With the key of a task that another program starts, whoever knows it can start the
 * task: it is given again to the programs of this PC.
 */
export function travels(key: string): boolean {
  return !key.startsWith('relay:') && !key.startsWith('webhook:');
}

/** Names of the parts of a stored entry that are secrets themselves. */
const SECRET_PART = /password|token|secret|key|passphrase|bearer/i;

/**
 * The parts of an entry that could turn up in a log line by themselves. A
 * mailbox's or a connection's entry is JSON with several of them; the log
 * takes them out by exact match, so each has to be known to it.
 */
export function secretParts(value: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  const out: string[] = [];
  const look = (part: unknown, name: string, depth: number): void => {
    if (typeof part === 'string') {
      if (SECRET_PART.test(name)) out.push(part);
    } else if (typeof part === 'object' && part !== null && depth < 5) for (const [key, inner] of Object.entries(part)) look(inner, key, depth + 1);
  };
  look(parsed, '', 0);
  return out;
}

/** How many values of an opened file are remembered. */
const MAX_REMEMBERED = 500;
/** One word of letters, as a tool or a status is named. Hidden, it would only make holes in the activity log. */
const A_WORD = /^[a-z_-]*$/i;

/**
 * The secrets of the backup that is open, for the activity log to take out wherever they turn up, and for no longer
 * than it is open. They are kept apart from what the vault of this PC handed out: a file can hold any number of
 * them, and must not be able to push one of this PC's out of the vault's own list. A full list takes no more.
 */
export class OpenedSecrets {
  private readonly held = new Set<string>();

  add(value: string): void {
    if (this.held.size < MAX_REMEMBERED && !A_WORD.test(value)) this.held.add(value);
  }
  values(): readonly string[] {
    return [...this.held];
  }
  forget(): void {
    this.held.clear();
  }
}

const PLACES: Readonly<Record<string, string>> = { 'integration:discord': 'Discord', 'integration:telegram': 'Telegram', 'integration:slack-bot': 'Slack', 'integration:slack-app': 'Slack', 'voice:stt': 'Voice', 'voice:tts': 'Voice', 'signin:chatgpt': 'ChatGPT' };

/** What a secret is for, in the owner's own names. */
export function secretOwner(settings: Settings, key: string): string {
  const fixed = PLACES[key];
  if (fixed !== undefined) return fixed;
  const colon = key.indexOf(':');
  if (colon === -1) return providerForKey(settings, key)?.label ?? key;
  const ns = key.slice(0, colon);
  const id = key.slice(colon + 1).split(':')[0] ?? '';
  switch (ns) {
    case 'botsecret':
      return settings.bots.find((bot) => bot.id === id)?.name ?? id;
    case 'mailbox':
    case 'maildav':
      return settings.mail.mailboxes.find((mailbox) => mailbox.id === id)?.address ?? id;
    case 'connector':
    case 'connectoroauth':
      return settings.connectors.find((connector) => connector.id === id)?.name ?? id;
    case 'mcp':
    case 'mcpoauth':
      return settings.mcp.servers.find((server) => server.id === id)?.label ?? id;
    default:
      return id;
  }
}
