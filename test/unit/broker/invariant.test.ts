import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultBot } from '../../../src/shared/bots';
import type { HostTestOverrides, MainToHostMessage } from '../../../src/shared/ipc';
import { Settings } from '../../../src/shared/settings';
import { makeTestCertificate } from '../../fixtures/mockWeb';
import type { TestCertificate } from '../../fixtures/mockWeb';
import type { Upstream } from './helpers';
import { makeBroker, startUpstream } from './helpers';
import { WAIT } from '../../fixtures/waits';

/**
 * The invariant the broker exists for (D3, SEC4; do-not-copy entry X-04):
 * with every kind of credential in use, nothing the main process posts to
 * the agent host contains a secret. Checked at the one place every such
 * message passes, the supervisor's tap, with the real broker behind it and
 * real servers in front of it.
 */

class FakeChild extends EventEmitter {
  posted: MainToHostMessage[] = [];
  postMessage(message: MainToHostMessage): void {
    this.posted.push(message);
  }
  kill(): void {
    /* nothing to stop */
  }
  say(message: unknown): void {
    this.emit('message', message);
  }
}

const electron = vi.hoisted(() => ({ children: [] as unknown[] }));
vi.mock('electron', () => ({
  utilityProcess: {
    fork: () => {
      const child = new FakeChild();
      electron.children.push(child);
      return child;
    },
  },
  MessageChannelMain: class {
    port1 = {};
    port2 = {};
  },
}));

const CANARY = {
  provider: 'canary-provider-key-9d2f41c07a',
  aws: 'AKIDEXAMPLE0000000:canaryAwsSecret/K7MDENG+bPxRfiCYEXAMPLEKEY',
  bot: 'canary-bot-login-5510ce83ab',
  connectorKey: 'canary-connector-key-0be7f2',
  connectorPassword: 'canary-connector-password-71',
  telegram: '123456:canary-telegram-token-AAbbCCddEEffGGhh',
  slack: 'xoxb-canary-slack-token-19c2',
  discord: 'canary-discord-token-88d0',
  search: 'canary-search-key-5be1c8',
  mcp: 'canary-mcp-key-c41a09',
  mailToken: 'ya29.canary-mail-token-3f6a',
  mailPassword: 'canary-imap-password-27',
  dbPassword: 'canary-db-password-64',
  sheetsToken: 'ya29.canary-sheets-token-9d2e',
  quickbooksToken: 'canary-quickbooks-token-51f8',
};
/** Every form a canary could be found in. The Amazon pair is looked for by its secret half. */
const NEEDLES = [...Object.values(CANARY).filter((value) => value !== CANARY.aws), 'canaryAwsSecret', Buffer.from(`owner:${CANARY.connectorPassword}`).toString('base64'), Buffer.from(`old@example.com:${CANARY.mailPassword}`).toString('base64')];

let up: Upstream;
let site: Upstream | null = null;
let certificate: TestCertificate | null = null;
let dir: string;
beforeAll(async () => {
  up = await startUpstream();
  certificate = makeTestCertificate(['crm.example.test']);
  if (certificate !== null) site = await startUpstream({ key: certificate.key, cert: certificate.cert });
});
afterAll(async () => {
  await up.close();
  await site?.close();
  certificate?.remove();
});
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-invariant-'));
  electron.children.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** Everything main posted, as text, with streamed bytes decoded: a secret in a body counts as much as one in a field. */
function everything(tapped: MainToHostMessage[]): string {
  return tapped.map((message) => (message.type === 'broker.chunk' ? `chunk:${Buffer.from(message.bytes).toString('utf8')}` : JSON.stringify(message))).join('\n');
}

async function start(enforce: 'all' | undefined) {
  const { AgentHostSupervisor } = await import('../../../src/main/agentHostSupervisor');
  const overrides: HostTestOverrides = {
    providerBaseUrls: { 'https://api.openai.com/v1': `${up.origin}/v1`, 'https://bedrock-runtime.us-east-1.amazonaws.com': up.origin },
    telegramApiBase: up.origin,
    slackApiBase: up.origin,
    discordApiBase: up.origin,
    searchApiBases: { brave: up.origin },
    mailApiBases: { gmail: up.origin },
    ...(site !== null ? { ssrfTestHosts: { 'crm.example.test': `127.0.0.1:${site.port}` } } : {}),
  };
  const settings = Settings.parse({
    providers: [
      { id: 'openai', label: 'OpenAI', adapter: 'openai-chat', baseUrl: 'https://api.openai.com/v1', auth: 'bearer', local: false },
      { id: 'aws', label: 'Bedrock', adapter: 'bedrock-converse', baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com', auth: 'aws-sigv4', local: false },
    ],
    bots: [{ ...defaultBot(), credentials: [{ name: 'crm', origin: 'https://crm.example.test' }] }],
    connectors: [
      { kind: 'http-api', id: 'shop', name: 'Shop', baseUrl: `${up.origin}/api`, auth: { type: 'basic' } },
      { kind: 'http-api', id: 'keyed', name: 'Keyed', baseUrl: `${up.origin}/api`, auth: { type: 'api-key', in: 'query', name: 'api_key' } },
      { kind: 'database', id: 'books', name: 'Books', engine: 'postgresql', host: 'db.example.test', port: 5432, database: 'books', username: 'reader' },
      { kind: 'google-sheets', id: 'sheets', name: 'Google Sheets', spreadsheets: [{ id: 'made-up-orders-sheet', name: 'Orders' }] },
      { kind: 'quickbooks', id: 'ledger', name: 'Ledger', clientId: 'made-up-client-id' },
    ],
    mail: { mailboxes: [{ id: 'office', label: 'Office', provider: 'gmail', address: 'office@example.com' }, { id: 'old', label: 'Old', provider: 'imap', address: 'old@example.com', dav: { calendarUrl: 'https://crm.example.test/dav', calendars: [{ href: 'https://crm.example.test/dav/a/', name: 'A' }] }, grants: [{ botId: 'assistant', calendar: 'read' }] }] },
    search: { providers: [{ id: 'brave', kind: 'brave', label: 'Brave' }] },
    mcp: { servers: [{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: `${up.origin}/mcp`, auth: 'bearer' } }] },
  });
  const world = makeBroker({ hostOverrides: overrides, settings: () => settings, ...(enforce !== undefined ? { enforce } : {}), ...(certificate !== null ? { testCa: readFileSync(certificate.caFile, 'utf8') } : {}) });
  const tapped: MainToHostMessage[] = [];
  const vault = {
    getSecret: (key: string) => Promise.resolve(key === 'openai' ? CANARY.provider : key === 'aws' ? CANARY.aws : null),
    getIntegrationSecret: (id: string) => Promise.resolve(id === 'telegram' ? CANARY.telegram : id === 'slack-bot' ? CANARY.slack : id === 'discord' ? CANARY.discord : null),
    getScopedSecret: (ns: string) => Promise.resolve(ns === 'search' ? CANARY.search : ns === 'mcp' ? CANARY.mcp : null),
  };
  const supervisor = new AgentHostSupervisor({
    store: { get: () => settings, set: () => Promise.resolve(settings), onChange: () => () => undefined } as never,
    vault: vault as never,
    userDataDir: dir,
    approvals: { cancel: () => undefined, cancelRun: () => undefined } as never,
    audit: {} as never,
    botSecrets: { resolve: () => Promise.resolve(CANARY.bot) } as never,
    mailboxSecrets: {
      resolve: (ask: { mailboxId: string }) =>
        Promise.resolve({ value: ask.mailboxId === 'office' ? { kind: 'oauth', accessToken: CANARY.mailToken, expiresAt: '2026-06-01T10:00:00Z' } : { kind: 'password', username: 'old@example.com', password: CANARY.mailPassword } }),
    } as never,
    connectorSecrets: {
      resolve: (id: string) =>
        Promise.resolve({ value: id === 'shop' ? { basic: { username: 'owner', password: CANARY.connectorPassword } } : id === 'keyed' ? { apiKey: CANARY.connectorKey } : id === 'sheets' ? { oauth: { accessToken: CANARY.sheetsToken, expiresAt: '2026-06-01T10:00:00Z' } } : id === 'ledger' ? { oauth: { accessToken: CANARY.quickbooksToken, expiresAt: '2026-06-01T10:00:00Z', company: '9130350000000001' } } : { dbPassword: CANARY.dbPassword } }),
    } as never,
    parser: {} as never,
    images: {} as never,
    policyEnv: { platform: process.platform, homeDir: join(dir, 'home'), documentsDir: join(dir, 'docs'), userDataDir: dir, tempDir: tmpdir(), env: {} },
    broker: world.broker,
    browser: {} as never,
    skills: {} as never,
    trust: {} as never,
    hardware: () => Promise.resolve({ platform: 'linux', arch: 'x64', ramBytes: 16e9, cpuCores: 8, gpus: [] }),
    onPostToHost: (message) => tapped.push(message),
    desktop: { command: () => Promise.resolve({ ok: false, reason: 'unavailable', message: 'Not available.' }) },
    signIn: { accessToken: () => Promise.resolve(null) },
    mcpAuth: { accessToken: () => Promise.resolve(null) },
  });
  supervisor.start();
  const child = electron.children.at(-1) as FakeChild;
  child.emit('spawn');
  child.say({ type: 'ready' });
  let next = 0;
  /** Asks for a secret the way the host does and returns what main answered. */
  const secret = async (rest: Record<string, unknown>): Promise<string | null> => {
    const requestId = `s${(next += 1)}`;
    child.say({ type: 'secret.resolve', requestId, ...rest });
    await vi.waitFor(() => expect(child.posted.some((m) => m.type === 'secret.resolved' && m.requestId === requestId)).toBe(true), WAIT);
    const answer = child.posted.find((m) => m.type === 'secret.resolved' && m.requestId === requestId);
    return answer !== undefined && answer.type === 'secret.resolved' ? answer.value : null;
  };
  /** Has main make a request and waits for the whole answer. */
  const request = async (url: string, headers: Record<string, string>, method = 'GET', body?: string): Promise<void> => {
    const requestId = `f${(next += 1)}`;
    child.say({ type: 'broker.fetch', requestId, url, method, headers, ...(body !== undefined ? { body: new TextEncoder().encode(body) } : {}) });
    await vi.waitFor(() => expect(child.posted.some((m) => m.type === 'broker.end' && m.requestId === requestId)).toBe(true), WAIT);
  };
  return { child, tapped, world, secret, request, stop: () => supervisor.stop() };
}

describe('nothing main posts to the agent host holds a secret (D3, X-04)', () => {
  it('with every brokered kind in use: the servers get the real values, the host gets handles and scrubbed answers', async () => {
    const w = await start('all');
    const sentBefore = up.seen.length;

    // A provider key, as a bearer header. The server repeats what it was sent, as a careless one might.
    const provider = (await w.secret({ key: 'openai', via: 'broker' })) ?? '';
    await w.request(`${up.origin}/v1/chat/completions`, { authorization: `Bearer ${provider}`, 'content-type': 'application/json' }, 'POST', '{"messages":[]}');
    expect(up.seen.at(-1)?.headers.authorization).toBe(`Bearer ${CANARY.provider}`);

    // An Amazon key pair: used to sign, never sent.
    const aws = (await w.secret({ key: 'aws', via: 'broker' })) ?? '';
    await w.request(`${up.origin}/model/m/converse-stream`, { authorization: aws, 'content-type': 'application/json' }, 'POST', '{}');
    expect(up.seen.at(-1)?.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE0000000\//);

    // Messaging tokens: Telegram's in the path, Slack's as a header.
    const telegram = (await w.secret({ scope: 'integration', key: 'telegram', via: 'broker' })) ?? '';
    await w.request(`${up.origin}/bot${telegram}/getMe`, {});
    expect(up.seen.at(-1)?.url).toBe(`/bot${CANARY.telegram}/getMe`);
    const slack = (await w.secret({ scope: 'integration', key: 'slack-bot', via: 'broker' })) ?? '';
    await w.request(`${up.origin}/api/auth.test`, { authorization: `Bearer ${slack}` }, 'POST', '');
    expect(up.seen.at(-1)?.headers.authorization).toBe(`Bearer ${CANARY.slack}`);

    // A search key and an add-on server's key.
    const search = (await w.secret({ scope: 'service', kind: 'search', id: 'brave', via: 'broker' })) ?? '';
    await w.request(`${up.origin}/res/v1/web/search?q=x`, { 'x-subscription-token': search });
    expect(up.seen.at(-1)?.headers['x-subscription-token']).toBe(CANARY.search);
    const mcp = (await w.secret({ scope: 'service', kind: 'mcp', id: 'remote', via: 'broker' })) ?? '';
    await w.request(`${up.origin}/mcp`, { authorization: `Bearer ${mcp}` }, 'POST', '{"jsonrpc":"2.0"}');
    expect(up.seen.at(-1)?.headers.authorization).toBe(`Bearer ${CANARY.mcp}`);

    // Connectors: a password inside Basic, a key in the query.
    const shop = JSON.parse((await w.secret({ scope: 'connector', connectorId: 'shop', botId: 'assistant', via: 'broker' })) ?? '{}') as { basic: { username: string; password: string } };
    await w.request(`${up.origin}/api/orders`, { authorization: `Basic ${Buffer.from(`${shop.basic.username}:${shop.basic.password}`).toString('base64')}` });
    expect(Buffer.from((up.seen.at(-1)?.headers.authorization ?? '').replace('Basic ', ''), 'base64').toString('utf8')).toBe(`owner:${CANARY.connectorPassword}`);
    const keyed = JSON.parse((await w.secret({ scope: 'connector', connectorId: 'keyed', botId: 'assistant', via: 'broker' })) ?? '{}') as { apiKey: string };
    await w.request(`${up.origin}/api/items?api_key=${keyed.apiKey}`, {});
    expect(up.seen.at(-1)?.url).toBe(`/api/items?api_key=${CANARY.connectorKey}`);

    // An OAuth mailbox's access token.
    const mail = JSON.parse((await w.secret({ scope: 'mailbox', mailboxId: 'office', use: 'read', via: 'broker' })) ?? '{}') as { accessToken: string };
    await w.request(`${up.origin}/gmail/v1/users/me/messages`, { authorization: `Bearer ${mail.accessToken}` });
    expect(up.seen.at(-1)?.headers.authorization).toBe(`Bearer ${CANARY.mailToken}`);

    // A bot's saved login, over https to its own site (needs openssl for the test certificate).
    const bot = (await w.secret({ scope: 'bot', botId: 'assistant', name: 'crm', origin: 'https://crm.example.test', via: 'broker' })) ?? '';
    expect(bot).toMatch(/^wbh_/);
    if (site !== null) {
      await w.request('https://crm.example.test/account', { authorization: `Bearer ${bot}` });
      expect(site.seen.at(-1)?.headers.authorization).toBe(`Bearer ${CANARY.bot}`);
    }

    // The calendar of a password mailbox: inside Basic, over https only, and never as it is, closed or not.
    const calendar = { scope: 'mailbox', mailboxId: 'old', botId: 'assistant', use: 'calendar-read' };
    const dav = JSON.parse((await w.secret({ ...calendar, via: 'broker' })) ?? '{}') as { username: string; password: string };
    expect(dav.password).toMatch(/^wbh_/);
    expect(await w.secret(calendar)).toBeNull();
    if (site !== null) {
      await w.request('https://crm.example.test/dav/a/', { authorization: `Basic ${Buffer.from(`${dav.username}:${dav.password}`).toString('base64')}` }, 'REPORT', '<?xml version="1.0" encoding="utf-8"?>\n<c:calendar-query xmlns:c="urn:ietf:params:xml:ns:caldav"/>');
      expect(Buffer.from((site.seen.at(-1)?.headers.authorization ?? '').replace('Basic ', ''), 'base64').toString('utf8')).toBe(`old@example.com:${CANARY.mailPassword}`);
    }

    // What cannot be brokered is not handed over in a handle's place, and with every kind closed it is not handed over raw either.
    expect(await w.secret({ scope: 'mailbox', mailboxId: 'old', use: 'read', via: 'broker' })).toBeNull();
    expect(await w.secret({ scope: 'connector', connectorId: 'books', botId: 'assistant', via: 'broker' })).toBeNull();
    for (const raw of [{ key: 'openai' }, { scope: 'integration', key: 'telegram' }, { scope: 'service', kind: 'search', id: 'brave' }, { scope: 'bot', botId: 'assistant', name: 'crm', origin: 'https://crm.example.test' }, { scope: 'connector', connectorId: 'shop', botId: 'assistant' }]) {
      expect(await w.secret(raw)).toBeNull();
    }
    await settle();

    expect(up.seen.length - sentBefore).toBe(9);
    // The answers really came back through the tap (each is an echo of the request, secret included at the server).
    expect(w.tapped.filter((m) => m.type === 'broker.chunk').length).toBeGreaterThanOrEqual(9);
    const all = everything(w.tapped);
    for (const needle of NEEDLES) expect(all).not.toContain(needle);
    expect(all).toContain('[credential removed]');
    // Not one raw release was counted.
    expect(w.world.broker.stats().rawReleases).toEqual({});
    expect(w.world.broker.stats().refused).toBe(0);
    w.stop();
  });

  it('what still leaves main raw is exactly the kinds no proxy can carry, and they are counted', async () => {
    const w = await start('all');
    expect(await w.secret({ scope: 'integration', key: 'discord' })).toBe(CANARY.discord);
    expect(await w.secret({ scope: 'mailbox', mailboxId: 'old', use: 'read' })).toContain(CANARY.mailPassword);
    expect(await w.secret({ scope: 'mailbox', mailboxId: 'office', use: 'read' })).toContain(CANARY.mailToken);
    expect(await w.secret({ scope: 'connector', connectorId: 'books', botId: 'assistant' })).toContain(CANARY.dbPassword);
    expect(w.world.broker.stats().rawReleases).toEqual({ 'integration-discord': 1, 'mailbox-password': 1, 'mailbox-oauth': 1, 'connector-database': 1 });
    w.stop();
  });

  it.each([['Google Sheets', 'sheets', CANARY.sheetsToken], ['QuickBooks', 'ledger', CANARY.quickbooksToken]])('the token for %s only ever leaves main as a handle, whether or not the other kinds are closed', async (_name, connectorId, token) => {
    for (const enforce of ['all', undefined] as const) {
      const w = await start(enforce);
      expect(await w.secret({ scope: 'connector', connectorId, botId: 'assistant' })).toBeNull();
      const given = (await w.secret({ scope: 'connector', connectorId, botId: 'assistant', via: 'broker' })) ?? '';
      expect((JSON.parse(given) as { oauth: { accessToken: string } }).oauth.accessToken).toMatch(/^wbh_/);
      expect(everything(w.tapped)).not.toContain(token);
      expect(w.world.broker.stats().rawReleases).toEqual({});
      w.stop();
    }
  });

  it('a handle is worth nothing to the next host process', async () => {
    const w = await start('all');
    const provider = (await w.secret({ key: 'openai', via: 'broker' })) ?? '';
    w.child.emit('exit', 1);
    expect(w.world.broker.stats().handles).toBe(0);
    const { sink, answer } = (await import('./helpers')).sinkFor();
    await w.world.broker.fetch({ type: 'broker.fetch', requestId: 'late', url: `${up.origin}/v1/models`, method: 'GET', headers: { authorization: `Bearer ${provider}` } }, sink, new AbortController().signal);
    expect(answer.head).toMatchObject({ ok: false, error: 'refused-destination' });
    w.stop();
  });
});
