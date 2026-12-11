import type { MailboxConfig as MailboxConfigType, MailboxCredential, MailUse } from '../../../src/shared/mail';
import { MailboxConfig } from '../../../src/shared/mail';
import type { MailConnectorDeps, MimeCodec, ParsedMail } from '../../../src/agent-host/mail/types';

export const TOKEN = 'access-token-for-tests-0001';

/**
 * A stand-in for the message codec: reads To, Cc and Bcc from the header
 * block and nothing else. The connectors only ever ask it who a message is
 * visibly addressed to.
 */
export const fakeMime: MimeCodec = {
  parse(raw: Uint8Array): ParsedMail {
    const head = Buffer.from(raw).toString('utf8').split(/\r?\n\r?\n/)[0] ?? '';
    const list = (name: string) =>
      (new RegExp(`^${name}:(.*)$`, 'im').exec(head)?.[1] ?? '')
        .split(',')
        .map((address) => address.trim())
        .filter((address) => address !== '')
        .map((address) => ({ address }));
    return {
      messageId: '',
      references: [],
      from: { address: '' },
      to: list('To'),
      cc: list('Cc'),
      bcc: list('Bcc'),
      subject: '',
      date: '',
      headers: [],
      attachments: [],
      authResults: [],
      autoSubmitted: false,
    };
  },
  compose: () => {
    throw new Error('the connectors never compose');
  },
};

export function mailbox(provider: 'gmail' | 'microsoft', features: Partial<MailboxConfigType['features']> = {}): MailboxConfigType {
  return MailboxConfig.parse({ id: 'shop', label: 'Shop', provider, address: 'owner@shop.example', features });
}

export interface DepsRig {
  deps: MailConnectorDeps;
  /** Every use a credential was asked for, in order. */
  asked: MailUse[];
  /** What the next requests for a credential are answered with; the last one repeats. */
  tokens: string[];
  logs: string[];
}

export function connectorDeps(apiBase: string, tokens: string[] = [TOKEN]): DepsRig {
  const rig: DepsRig = {
    asked: [],
    tokens,
    logs: [],
    deps: {
      credentials: {
        get(use: MailUse): Promise<MailboxCredential> {
          rig.asked.push(use);
          const token = rig.tokens.length > 1 ? (rig.tokens.shift() as string) : (rig.tokens[0] as string);
          return Promise.resolve({ kind: 'oauth', accessToken: token, expiresAt: '2099-01-01T00:00:00.000Z' });
        },
      },
      mime: fakeMime,
      apiBase,
      now: () => new Date('2026-03-10T12:00:00.000Z'),
      log: (message) => void rig.logs.push(message),
    },
  };
  return rig;
}

export const never = new AbortController().signal;

export const rawMessage = (subject: string, extra = ''): string => `From: someone@else.example\r\nTo: owner@shop.example\r\n${extra}Subject: ${subject}\r\n\r\nBody of ${subject}\r\n`;

export const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8'));
