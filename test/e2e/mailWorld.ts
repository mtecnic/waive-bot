import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startMockGoogle } from '../fixtures/mockGoogle';
import type { MockGoogle } from '../fixtures/mockGoogle';
import { startMockGraph } from '../fixtures/mockGraph';
import type { MockGraph } from '../fixtures/mockGraph';
import { startMockMail } from '../fixtures/mockImapSmtp';
import type { MockMail, MockMailOptions } from '../fixtures/mockImapSmtp';
import { MOCK_CLIENT_ID, startMockOAuth } from '../fixtures/mockOAuth';
import type { MockOAuth } from '../fixtures/mockOAuth';
import { makeTestCertificate } from '../fixtures/mockWeb';
import type { TestCertificate } from '../fixtures/mockWeb';
import { launch, onClose } from './harness';
import type { Harness, LaunchOptions } from './harness';

/**
 * The mail side of the world for an end-to-end test: one sign-in server and
 * the two mail services, all on loopback, all strict about tokens. Nothing in
 * here reaches a real provider.
 */
export interface MailWorld {
  oauth: MockOAuth;
  google: MockGoogle;
  graph: MockGraph;
}

export const OWNER = 'owner@shop.example';

export interface RawMailInput {
  from: string;
  to?: string;
  subject: string;
  text?: string;
  html?: string;
  messageId?: string;
  inReplyTo?: string;
  date?: Date;
  headers?: string[];
}

let rawCounter = 0;

/** One message as it travels: headers, a blank line, the body. */
export function rawMail(input: RawMailInput): string {
  rawCounter += 1;
  const id = input.messageId ?? `<e2e-${rawCounter}-${Date.now()}@mail.example>`;
  const lines = [
    `From: ${input.from}`,
    `To: ${input.to ?? OWNER}`,
    `Subject: ${input.subject}`,
    `Date: ${(input.date ?? new Date()).toUTCString()}`,
    `Message-ID: ${id}`,
    ...(input.inReplyTo !== undefined ? [`In-Reply-To: ${input.inReplyTo}`, `References: ${input.inReplyTo}`] : []),
    ...(input.headers ?? []),
    'MIME-Version: 1.0',
    `Content-Type: ${input.html !== undefined ? 'text/html' : 'text/plain'}; charset=utf-8`,
    '',
    input.html ?? input.text ?? '',
  ];
  return lines.join('\r\n');
}

export async function startMailWorld(): Promise<MailWorld> {
  const oauth = await startMockOAuth();
  const google = await startMockGoogle({ oauth, emailAddress: OWNER });
  const graph = await startMockGraph({ oauth });
  onClose(async () => {
    await google.stop();
    await graph.stop();
    await oauth.stop();
  });
  return { oauth, google, graph };
}

/** Launch options that point the app's sign-in and its mail calls at the stand-ins. */
export function mailLaunchOptions(world: MailWorld, more: LaunchOptions = {}): LaunchOptions {
  return {
    ...more,
    oauth: { endpoints: { google: world.oauth.endpoints, microsoft: world.oauth.microsoftEndpoints }, browser: 'fetch' },
    hostOverrides: {
      mailPollMs: 300,
      ...more.hostOverrides,
      mailApiBases: { gmail: world.google.gmailBase, googleCalendar: world.google.calendarBase, graph: world.graph.base },
    },
    settings: {
      integrations: { oauth: { google: { clientId: MOCK_CLIENT_ID }, microsoft: { clientId: MOCK_CLIENT_ID } } },
      ...more.settings,
    },
  };
}

export async function launchWithMail(world: MailWorld, more: LaunchOptions = {}): Promise<Harness> {
  return launch(mailLaunchOptions(world, more));
}

export async function openMailTab(page: Page, tab: 'mailboxes' | 'messages' | 'drafts' | 'access' | 'rules'): Promise<void> {
  await page.getByTestId('nav-mail').click();
  await expect(page.getByTestId('mail-view')).toBeVisible();
  await page.getByTestId(`mail-tab-${tab}`).click();
  await expect(page.getByTestId(`mail-panel-${tab}`)).toBeVisible();
}

/** Signs a mailbox in the way the owner does: Mail, add, the provider, Sign in. Returns the new mailbox's id. */
export async function signIn(page: Page, provider: 'gmail' | 'microsoft'): Promise<string> {
  await openMailTab(page, 'mailboxes');
  const ids = async (): Promise<string[]> => (await page.evaluate('window.waivebot.settings.get().then((s) => s.mail.mailboxes.map((m) => m.id))')) as string[];
  const before = await ids();
  await page.getByTestId('mailbox-add').click();
  await page.getByTestId(`mailbox-provider-${provider}`).click();
  await page.getByTestId('mailbox-oauth-start').click();
  // Once connected the page moves on to "Who can do what", so the mailbox is looked for in settings, not on the tab.
  await expect.poll(async () => (await ids()).length, { timeout: 15_000 }).toBe(before.length + 1);
  const id = (await ids()).find((entry) => !before.includes(entry)) ?? '';
  expect(id).not.toBe('');
  return id;
}

/** Changes settings through the page's own bridge, as the settings screens do. `change` is the body of a function of `s`. */
export async function changeSettings(page: Page, change: string): Promise<void> {
  await page.evaluate(`(async () => { const s = await window.waivebot.settings.get(); ${change}; await window.waivebot.settings.set(s); })()`);
}

export interface GrantInput {
  read?: boolean;
  draft?: boolean;
  organise?: boolean;
  send?: boolean;
  calendar?: 'none' | 'read' | 'write';
  contacts?: 'none' | 'read';
}

/**
 * Lets a bot use a mailbox, as the "Who can do what" table does: the grant on
 * the mailbox, the mailbox's own switches, and the tool names on the bot.
 */
export async function grantMail(page: Page, mailboxId: string, botId: string, grant: GrantInput, tools: string[]): Promise<void> {
  const full = { botId, read: false, draft: false, organise: false, send: false, calendar: 'none', contacts: 'none', ...grant };
  await changeSettings(
    page,
    `const box = s.mail.mailboxes.find((m) => m.id === ${JSON.stringify(mailboxId)});
     box.grants = [...box.grants.filter((g) => g.botId !== ${JSON.stringify(botId)}), ${JSON.stringify(full)}];
     box.features = { organise: box.features.organise || ${String(full.organise)}, send: box.features.send || ${String(full.send)}, calendar: box.features.calendar || ${String(full.calendar !== 'none')} };
     const bot = s.bots.find((b) => b.id === ${JSON.stringify(botId)});
     bot.tools = [...new Set([...bot.tools, ...${JSON.stringify(tools)}])];`,
  );
}

export async function mailStatus(page: Page): Promise<{ mailboxId: string; state: string; messages: number; withheld: number; message?: string }[]> {
  return (await page.evaluate('window.waivebot.mail.status()')) as { mailboxId: string; state: string; messages: number; withheld: number; message?: string }[];
}

/** Waits until the mailbox has fetched and holds at least `messages` messages. */
export async function waitForMail(page: Page, mailboxId: string, messages: number): Promise<void> {
  await expect
    .poll(async () => {
      const status = (await mailStatus(page)).find((entry) => entry.mailboxId === mailboxId);
      return status !== undefined && status.state === 'ok' && status.messages >= messages;
    }, { timeout: 20_000 })
    .toBe(true);
}

/** Every file under a folder, read as bytes-as-text, for canary searches. Large files included. */
export function everyFile(dir: string): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const file = join(dir, name);
    try {
      if (statSync(file).isFile()) out.push({ file: name, text: readFileSync(file, 'latin1') });
    } catch {
      /* removed while reading */
    }
  }
  return out;
}

/** Files under the profile that contain `needle`. The vault file is the one place a credential may be (the test vault is not encrypted). */
export function filesContaining(dir: string, needle: string, except: RegExp = /^vault\.json/): string[] {
  return everyFile(dir)
    .filter((entry) => !except.test(entry.file) && entry.text.includes(needle))
    .map((entry) => entry.file);
}

// ----- A mailbox on a mail server of the owner's own (IMAP and SMTP) --------------------------------------------

export const IMAP_USER = 'shop@example.test';
export const IMAP_PASSWORD = 'app-password';

export interface ImapWorld {
  mail: MockMail;
  certificate: TestCertificate;
  /** For `hostOverrides`: the made-up names mapped to the stand-in, and the test authority. */
  overrides: { mailTestHosts: Record<string, string>; mailTestCaFile: string; mailPollMs: number };
}

/**
 * One healthy mail server reached as mail.example.test on the usual ports (993 and 465), over TLS under a throwaway
 * authority. `alsoFor` puts more names into the certificate, for a stand-in of another kind that shares it.
 */
export async function startImapWorld(options: Partial<MockMailOptions> = {}, name = 'mail.example.test', alsoFor: readonly string[] = []): Promise<ImapWorld> {
  const certificate = makeTestCertificate([name, ...alsoFor]);
  if (certificate === null) throw new Error('the openssl program is needed for the mail tests');
  const mail = await startMockMail({ ...options, certificate });
  onClose(async () => {
    await mail.close();
    certificate.remove();
  });
  return {
    mail,
    certificate,
    overrides: { mailTestHosts: { [`${name}:993`]: `127.0.0.1:${mail.imapPort}`, [`${name}:465`]: `127.0.0.1:${mail.smtpPort}` }, mailTestCaFile: certificate.caFile, mailPollMs: 300 },
  };
}

/** Connects the stand-in mailbox through the page's own call, as the form does. Returns the mailbox id. */
export async function connectImap(page: Page, features: { organise?: boolean; send?: boolean } = {}, name = 'mail.example.test'): Promise<string> {
  const result = (await page.evaluate(
    `window.waivebot.mail.connectImap(${JSON.stringify({
      label: 'Shop',
      address: IMAP_USER,
      password: IMAP_PASSWORD,
      imap: { host: name, port: 993, security: 'tls', smtpHost: name, smtpPort: 465, smtpSecurity: 'tls', username: IMAP_USER },
      features: { organise: features.organise === true, send: features.send === true, calendar: false },
    })})`,
  )) as { ok: boolean; mailboxId?: string; message?: string };
  expect(result).toMatchObject({ ok: true });
  return result.mailboxId ?? '';
}

/** Switches a feature of a signed-in mailbox on, as the owner does: tick, then agree to the new sign-in it needs. */
export async function widen(page: Page, mailboxId: string, feature: 'send' | 'organise' | 'calendar'): Promise<void> {
  await openMailTab(page, 'mailboxes');
  await page.getByTestId(`mailbox-feature-${feature}-${mailboxId}`).click();
  await page.getByTestId(`mailbox-feature-confirm-${mailboxId}`).click();
  await expect
    .poll(() => page.evaluate(`window.waivebot.settings.get().then((s) => s.mail.mailboxes.find((m) => m.id === ${JSON.stringify(mailboxId)}).features[${JSON.stringify(feature)}])`), { timeout: 15_000 })
    .toBe(true);
}

export const READER_REPLY = JSON.stringify({
  category: 'needs-reply',
  summary: 'A customer says a lamp arrived damaged and asks for a replacement.',
  keyPoints: ['Order 4411'],
  questions: ['Can a new one be sent?'],
  requestedActions: [],
  amounts: [],
  dates: [],
  needsReply: true,
  suspicious: false,
  suspicionReasons: [],
  language: 'en',
});

/** True for a request that offers no tools: the reader, which is the only model that sees mail text. */
export const isReader = (body: unknown): boolean => !Array.isArray((body as { tools?: unknown[] }).tools);
export const hasTools = (body: unknown): boolean => !isReader(body);

/**
 * A scripted mail_send whose draft id is taken from what mail_draft answered
 * earlier in the same conversation: the id is made by the app, so a script
 * cannot know it in advance.
 */
export function sendLatestDraft(): { when(body: unknown): boolean; toolCalls: { name: string; args: unknown }[] } {
  const step = {
    toolCalls: [{ name: 'mail_send', args: {} as unknown }],
    when(body: unknown): boolean {
      if (!hasTools(body)) return false;
      const ids = [...JSON.stringify((body as { messages: unknown }).messages).matchAll(/Draft ([a-zA-Z0-9_.:-]{1,96}) for mailbox/g)].map((m) => m[1]);
      const id = ids.at(-1);
      if (id === undefined) return false;
      step.toolCalls[0]!.args = { draft_id: id };
      return true;
    },
  };
  return step;
}
