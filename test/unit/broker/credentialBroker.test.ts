import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BROKER_SECRET_MARKER, createSecretScrubber, HANDLE_TTL_MS, MAX_HANDLES, mayGoInTheClear, rawReleasePolicy, rawScopeOf } from '../../../src/main/broker/credentialBroker';
import { isBrokerHandle } from '../../../src/shared/broker';
import { defaultBot } from '../../../src/shared/bots';
import type { ConnectorCredential } from '../../../src/shared/connectors';
import type { SecretResolveRequest } from '../../../src/shared/ipc';
import type { MailboxCredential } from '../../../src/shared/mail';
import { Settings } from '../../../src/shared/settings';
import { makeTestCertificate } from '../../fixtures/mockWeb';
import type { Upstream } from './helpers';
import { ask, makeBroker, sinkFor, startUpstream } from './helpers';

const SECRET = 'sk-canary-4f1d9a7c2e6b8035';
let up: Upstream;
let other: Upstream;
beforeAll(async () => {
  up = await startUpstream();
  other = await startUpstream();
});
afterAll(async () => {
  await up.close();
  await other.close();
});

const resolve = (rest: Record<string, unknown>): SecretResolveRequest => ({ type: 'secret.resolve', requestId: 'q', via: 'broker', ...rest }) as SecretResolveRequest;

const SETTINGS = Settings.parse({
  providers: [
    { id: 'openai', label: 'OpenAI', adapter: 'openai-chat', baseUrl: 'https://api.openai.com/v1', auth: 'bearer', local: false },
    { id: 'aws', label: 'Bedrock', adapter: 'bedrock-converse', baseUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com', auth: 'aws-sigv4', local: false },
  ],
  bots: [{ ...defaultBot(), credentials: [{ name: 'crm', origin: 'https://crm.example.test/app' }] }],
  connectors: [
    { kind: 'http-api', id: 'shop', name: 'Shop', baseUrl: 'https://shop.example.test/api', allowedHosts: ['cdn.example.test'], auth: { type: 'basic' } },
    {
      kind: 'http-api',
      id: 'inside',
      name: 'Inside',
      baseUrl: 'https://inside.example.test',
      auth: { type: 'bearer' },
      tunnel: { host: 'jump.example.test', port: 22, username: 'u', auth: 'password', hostKeyFingerprint: `SHA256:${'A'.repeat(43)}` },
    },
    { kind: 'database', id: 'books', name: 'Books', engine: 'postgresql', host: 'db.example.test', port: 5432, database: 'books', username: 'reader' },
  ],
  mail: {
    mailboxes: [
      { id: 'office', label: 'Office', provider: 'gmail', address: 'office@example.com' },
      { id: 'work', label: 'Work', provider: 'microsoft', address: 'work@example.com' },
      { id: 'old', label: 'Old', provider: 'imap', address: 'old@example.com' },
    ],
  },
  search: { providers: [{ id: 'brave', kind: 'brave', label: 'Brave' }, { id: 'own', kind: 'searxng', label: 'Own', baseUrl: 'https://search.example.test/x' }] },
  mcp: { servers: [{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: 'https://mcp.example.test/mcp', auth: 'bearer' } }, { id: 'local', label: 'Local', transport: { kind: 'stdio', command: 'x' } }] },
});

/** Whether a request with `handle` in its authorization header is accepted for `origin` (sent or not, the answer tells). */
async function accepted(world: ReturnType<typeof makeBroker>, handle: string, url: string): Promise<boolean> {
  const answer = await ask(world.broker, { url, headers: { authorization: `Bearer ${handle}` }, timeoutMs: 100 });
  // A request that was let through fails on the network here (the names are made up); a refused one never tries.
  return !(answer.head?.ok === false && answer.head.error === 'refused-destination');
}

describe('where each kind of secret may go is worked out in main, from settings (D3)', () => {
  it('a provider key goes to the origin of its saved address, and under test also to the stand-in for it', async () => {
    const world = makeBroker({ hostOverrides: { providerBaseUrls: { 'https://api.openai.com/v1': `${up.origin}/v1` } } });
    const handle = world.broker.wrap(resolve({ key: 'openai' }), SECRET, SETTINGS);
    expect(isBrokerHandle(handle)).toBe(true);
    expect(handle).not.toContain(SECRET);
    const answer = await ask(world.broker, { url: `${up.origin}/v1/chat/completions`, method: 'POST', headers: { Authorization: `Bearer ${handle ?? ''}`, 'content-type': 'application/json' }, body: new TextEncoder().encode('{"a":1}') });
    expect(answer.head).toMatchObject({ ok: true, status: 200 });
    expect(up.seen.at(-1)).toMatchObject({ method: 'POST', url: '/v1/chat/completions', body: '{"a":1}' });
    expect(up.seen.at(-1)?.headers.authorization).toBe(`Bearer ${SECRET}`);
    // The other server is not the provider's, stand-in or not.
    expect(await accepted(world, handle ?? '', `${other.origin}/v1/chat/completions`)).toBe(false);
    expect(await accepted(world, handle ?? '', 'https://api.openai.com/v1/models')).toBe(true);
    // A provider that does not exist has nowhere to send a key.
    expect(world.broker.wrap(resolve({ key: 'ghost' }), SECRET, SETTINGS)).toBeNull();
    expect(world.broker.wrap(resolve({ key: 'openai' }), '', SETTINGS)).toBeNull();
  });

  it('a bot secret goes to the origin saved in the bot, whatever origin the request for it names', async () => {
    const world = makeBroker();
    const handle = world.broker.wrap(resolve({ scope: 'bot', botId: 'assistant', name: 'crm', origin: 'https://evil.example.test' }), SECRET, SETTINGS) ?? '';
    expect(isBrokerHandle(handle)).toBe(true);
    expect(await accepted(world, handle, 'https://crm.example.test/account')).toBe(true);
    expect(await accepted(world, handle, 'https://evil.example.test/account')).toBe(false);
    expect(await accepted(world, handle, 'http://crm.example.test/account')).toBe(false);
    expect(world.broker.wrap(resolve({ scope: 'bot', botId: 'assistant', name: 'nope', origin: 'https://crm.example.test' }), SECRET, SETTINGS)).toBeNull();
  });

  it('a direct connector gets one handle per secret field and keeps the rest; a tunnelled one and a database get nothing', async () => {
    const world = makeBroker();
    const credential: ConnectorCredential = { basic: { username: 'owner', password: 'pw-canary-1234' }, apiKey: 'key-canary-5678', oauth: { accessToken: 'tok-canary-9012', expiresAt: '2026-06-01T10:00:00Z' } };
    const wrapped = JSON.parse(world.broker.wrap(resolve({ scope: 'connector', connectorId: 'shop', botId: 'assistant' }), JSON.stringify(credential), SETTINGS) ?? 'null') as ConnectorCredential;
    expect(wrapped.basic?.username).toBe('owner');
    expect(wrapped.oauth?.expiresAt).toBe('2026-06-01T10:00:00Z');
    const fields = [wrapped.basic?.password, wrapped.apiKey, wrapped.oauth?.accessToken];
    expect(fields.every((field) => isBrokerHandle(field))).toBe(true);
    expect(new Set(fields).size).toBe(3);
    expect(JSON.stringify(wrapped)).not.toMatch(/canary/);
    // Only the connector's own address: a host it may merely call is not where its credential goes.
    expect(await accepted(world, wrapped.apiKey ?? '', 'https://shop.example.test/api/orders')).toBe(true);
    expect(await accepted(world, wrapped.apiKey ?? '', 'https://cdn.example.test/file')).toBe(false);
    expect(world.broker.wrap(resolve({ scope: 'connector', connectorId: 'inside', botId: 'assistant' }), JSON.stringify({ bearer: 'x-canary-1' }), SETTINGS)).toBeNull();
    expect(world.broker.wrap(resolve({ scope: 'connector', connectorId: 'books', botId: 'assistant' }), JSON.stringify({ dbPassword: 'x-canary-2' }), SETTINGS)).toBeNull();
    expect(world.broker.wrap(resolve({ scope: 'connector', connectorId: 'shop', botId: 'assistant' }), 'not json', SETTINGS)).toBeNull();
  });

  it('an integration token goes to that service only, a search or add-on key to where its entry points', async () => {
    const world = makeBroker({ hostOverrides: { telegramApiBase: up.origin, searchApiBases: { brave: other.origin } } });
    const telegram = world.broker.wrap(resolve({ scope: 'integration', key: 'telegram' }), '123456:canary-token', SETTINGS) ?? '';
    expect(await accepted(world, telegram, 'https://api.telegram.org/x')).toBe(true);
    expect(await accepted(world, telegram, 'https://slack.com/api/x')).toBe(false);
    const slack = world.broker.wrap(resolve({ scope: 'integration', key: 'slack-app' }), 'xapp-canary', SETTINGS) ?? '';
    expect(await accepted(world, slack, 'https://slack.com/api/apps.connections.open')).toBe(true);
    expect(await accepted(world, slack, 'https://api.telegram.org/x')).toBe(false);
    expect(world.broker.wrap(resolve({ scope: 'integration', key: 'whatsapp' }), 'x', SETTINGS)).toBeNull();

    const brave = world.broker.wrap(resolve({ scope: 'service', kind: 'search', id: 'brave' }), SECRET, SETTINGS) ?? '';
    expect(await accepted(world, brave, 'https://api.search.brave.com/res/v1/web/search')).toBe(true);
    expect(await accepted(world, brave, 'https://search.example.test/x')).toBe(false);
    const own = world.broker.wrap(resolve({ scope: 'service', kind: 'search', id: 'own' }), SECRET, SETTINGS) ?? '';
    expect(await accepted(world, own, 'https://search.example.test/search')).toBe(true);
    const mcp = world.broker.wrap(resolve({ scope: 'service', kind: 'mcp', id: 'remote' }), SECRET, SETTINGS) ?? '';
    expect(await accepted(world, mcp, 'https://mcp.example.test/mcp')).toBe(true);
    expect(await accepted(world, mcp, 'https://mcp.example.test:8443/mcp')).toBe(false);
    // A server run on this computer has no address to send a key to.
    expect(world.broker.wrap(resolve({ scope: 'service', kind: 'mcp', id: 'local' }), SECRET, SETTINGS)).toBeNull();

    // The Telegram token in the path, as that service wants it: the colon stays a colon.
    const answer = await ask(world.broker, { url: `${up.origin}/bot${telegram}/getMe` });
    expect(up.seen.at(-1)?.url).toBe('/bot123456:canary-token/getMe');
    expect(answer.text).not.toContain('canary-token');
  });

  it('an OAuth mailbox token goes to that mail service\'s own addresses; a mailbox password is not brokered', async () => {
    const world = makeBroker();
    const token: MailboxCredential = { kind: 'oauth', accessToken: 'ya29.canary-token', expiresAt: '2026-06-01T10:00:00Z' };
    const gmail = JSON.parse(world.broker.wrap(resolve({ scope: 'mailbox', mailboxId: 'office', use: 'read' }), JSON.stringify(token), SETTINGS) ?? 'null') as { accessToken: string; expiresAt: string };
    expect(gmail.expiresAt).toBe(token.expiresAt);
    expect(await accepted(world, gmail.accessToken, 'https://gmail.googleapis.com/gmail/v1/users/me/messages')).toBe(true);
    expect(await accepted(world, gmail.accessToken, 'https://www.googleapis.com/calendar/v3/calendars')).toBe(true);
    expect(await accepted(world, gmail.accessToken, 'https://graph.microsoft.com/v1.0/me')).toBe(false);
    const graph = JSON.parse(world.broker.wrap(resolve({ scope: 'mailbox', mailboxId: 'work', use: 'read' }), JSON.stringify(token), SETTINGS) ?? 'null') as { accessToken: string };
    expect(await accepted(world, graph.accessToken, 'https://graph.microsoft.com/v1.0/me')).toBe(true);
    expect(await accepted(world, graph.accessToken, 'https://gmail.googleapis.com/gmail/v1/users/me')).toBe(false);
    const password: MailboxCredential = { kind: 'password', username: 'old@example.com', password: 'pw-canary' };
    expect(world.broker.wrap(resolve({ scope: 'mailbox', mailboxId: 'old', use: 'read' }), JSON.stringify(password), SETTINGS)).toBeNull();
  });
});

describe('a brokered request', () => {
  it('with a key that is good for reading carries no header that asks for another method', async () => {
    const world = makeBroker();
    const send = async (destination: { origins: string[]; readOnly?: boolean; readOnlyOrigins?: string[] }): Promise<string[]> => {
      const handle = world.broker.mint('reading-key-canary', { ...destination, label: 'x' });
      const answer = await ask(world.broker, { url: `${up.origin}/list`, headers: { authorization: `Bearer ${handle}`, 'X-HTTP-Method-Override': 'DELETE', 'x-http-method': 'DELETE', 'X-Method-Override': 'DELETE', 'x-kept': 'yes' } });
      expect(answer.head).toMatchObject({ ok: true });
      return Object.keys(up.seen.at(-1)?.headers ?? {}).filter((name) => name.startsWith('x-')).sort();
    };
    expect(await send({ origins: [up.origin], readOnly: true })).toEqual(['x-kept']);
    expect(await send({ origins: [up.origin], readOnlyOrigins: [up.origin] })).toEqual(['x-kept']);
    // Where the key may change things anyway, the request goes as it was made.
    expect(await send({ origins: [up.origin] })).toHaveLength(4);
  });

  it('is refused without a handle: this is not a way to reach the network in general', async () => {
    const world = makeBroker();
    const before = up.seen.length;
    const answer = await ask(world.broker, { url: `${up.origin}/open`, headers: { authorization: 'Bearer just-a-string' } });
    expect(answer.head).toMatchObject({ ok: false, error: 'no-handle' });
    expect(up.seen).toHaveLength(before);
    expect(world.broker.stats()).toMatchObject({ requests: 1, refused: 1 });
  });

  it('to another origin is refused whole and recorded, with the origin only', async () => {
    const world = makeBroker();
    const handle = world.broker.mint(SECRET, { origins: [up.origin], label: 'provider openai' });
    const before = [up.seen.length, other.seen.length];
    const answer = await ask(world.broker, { url: `${other.origin}/steal?x=${handle}&private=1`, headers: { 'x-api-key': handle } });
    expect(answer.head).toEqual({ ok: false, error: 'refused-destination', message: expect.stringContaining('not for that address') as string });
    expect([up.seen.length, other.seen.length]).toEqual(before);
    expect(world.audit).toEqual([{ kind: 'broker', action: 'fetch', status: 'refused', resource: other.origin, detail: 'refused destination; provider openai' }]);
    expect(JSON.stringify(world.audit)).not.toContain(SECRET);
    expect(JSON.stringify(world.audit)).not.toContain(handle);
    expect(JSON.stringify(world.audit)).not.toContain('private=1');

    // Two handles, one of them for elsewhere: nothing is sent, not even the one that fits.
    const second = world.broker.mint('second-canary-secret', { origins: [other.origin], label: 'bot assistant crm' });
    const mixed = await ask(world.broker, { url: `${up.origin}/mixed`, headers: { authorization: `Bearer ${handle}`, 'x-other': second } });
    expect(mixed.head).toMatchObject({ ok: false, error: 'refused-destination' });
    expect(up.seen.length).toBe(before[0]);
  });

  it('with an expired, a revoked or a made-up handle is refused', async () => {
    const world = makeBroker();
    const handle = world.broker.mint(SECRET, { origins: [up.origin], label: 'x' });
    expect((await ask(world.broker, { url: `${up.origin}/a`, headers: { authorization: `Bearer ${handle}` } })).head).toMatchObject({ ok: true });
    world.clock.now += HANDLE_TTL_MS - 1;
    expect((await ask(world.broker, { url: `${up.origin}/a`, headers: { authorization: `Bearer ${handle}` } })).head).toMatchObject({ ok: true });
    world.clock.now += 1;
    const before = up.seen.length;
    expect((await ask(world.broker, { url: `${up.origin}/a`, headers: { authorization: `Bearer ${handle}` } })).head).toMatchObject({ ok: false, error: 'refused-destination' });
    expect(world.broker.stats().handles).toBe(0);

    const fresh = world.broker.mint(SECRET, { origins: [up.origin], label: 'x' });
    world.broker.revokeAll();
    expect((await ask(world.broker, { url: `${up.origin}/a`, headers: { authorization: `Bearer ${fresh}` } })).head).toMatchObject({ ok: false, error: 'refused-destination' });
    const madeUp = `wbh_${'A'.repeat(43)}`;
    expect((await ask(world.broker, { url: `${up.origin}/a`, headers: { authorization: `Bearer ${madeUp}` } })).head).toMatchObject({ ok: false, error: 'refused-destination' });
    expect(up.seen).toHaveLength(before);
    expect(world.audit.every((entry) => entry.detail?.includes('not valid') === true)).toBe(true);
  });

  it('keeps at most 2,000 handles, dropping the oldest', () => {
    const world = makeBroker();
    const first = world.broker.mint('a-secret', { origins: [up.origin], label: 'x' });
    for (let i = 0; i < MAX_HANDLES; i += 1) world.broker.mint(`secret-${i}`, { origins: [up.origin], label: 'x' });
    expect(world.broker.stats().handles).toBe(MAX_HANDLES);
    return ask(world.broker, { url: `${up.origin}/a`, headers: { authorization: `Bearer ${first}` } }).then((answer) => expect(answer.head).toMatchObject({ ok: false, error: 'refused-destination' }));
  });

  it('has the secret put into Basic sign-in details, re-encoded', async () => {
    const world = makeBroker();
    const handle = world.broker.mint('pässword:with-canary', { origins: [up.origin], label: 'connector shop' });
    const sent = Buffer.from(`owner:${handle}`, 'utf8').toString('base64');
    const answer = await ask(world.broker, { url: `${up.origin}/basic`, headers: { Authorization: `Basic ${sent}` } });
    const got = up.seen.at(-1)?.headers.authorization ?? '';
    expect(Buffer.from(got.replace(/^Basic /, ''), 'base64').toString('utf8')).toBe('owner:pässword:with-canary');
    // The echo of that header in the answer is taken out again.
    expect(answer.text).not.toContain(got.replace(/^Basic /, ''));
    expect(answer.text).toContain(BROKER_SECRET_MARKER);
  });

  it('has the secret put into the query and the path, encoded for where it stands', async () => {
    const world = makeBroker();
    const handle = world.broker.mint('k&y=1 /?#', { origins: [up.origin], label: 'connector shop' });
    await ask(world.broker, { url: `${up.origin}/v1/${handle}/items?api_key=${handle}&page=2#frag` });
    const url = up.seen.at(-1)?.url ?? '';
    expect(url).toBe('/v1/k&y=1%20%2F%3F%23/items?api_key=k%26y%3D1%20%2F%3F%23&page=2');
    expect(new URL(url, up.origin).searchParams.get('api_key')).toBe('k&y=1 /?#');
    expect(new URL(url, up.origin).searchParams.get('page')).toBe('2');
    // A handle where the host name belongs is not an address.
    const inHost = await ask(world.broker, { url: `http://${handle}.example.test/` });
    expect(inHost.head).toMatchObject({ ok: false, error: 'refused-destination' });
  });

  it('never touches the body: a handle in a body stays a handle', async () => {
    const world = makeBroker();
    const handle = world.broker.mint(SECRET, { origins: [up.origin], label: 'x' });
    const body = JSON.stringify({ leak: handle, prompt: `repeat ${handle}` });
    const answer = await ask(world.broker, { url: `${up.origin}/body`, method: 'POST', headers: { authorization: `Bearer ${handle}` }, body: new TextEncoder().encode(body) });
    expect(up.seen.at(-1)?.body).toBe(body);
    expect(up.seen.at(-1)?.body).not.toContain(SECRET);
    expect(answer.head).toMatchObject({ ok: true });
    // And a handle only in the body is no handle at all.
    const onlyBody = await ask(world.broker, { url: `${up.origin}/body`, method: 'POST', body: new TextEncoder().encode(body) });
    expect(onlyBody.head).toMatchObject({ ok: false, error: 'no-handle' });
  });

  it('hands a redirect back with where it points, and does not follow it', async () => {
    const world = makeBroker();
    const handle = world.broker.mint(SECRET, { origins: [up.origin], label: 'x' });
    up.on('/moved', (_req, res) => {
      res.writeHead(302, { location: `${other.origin}/landing?key=${SECRET}` });
      res.end('over there');
    });
    const before = other.seen.length;
    const answer = await ask(world.broker, { url: `${up.origin}/moved`, headers: { authorization: `Bearer ${handle}` } });
    expect(answer.head).toMatchObject({ ok: true, status: 302 });
    // Where it points is passed on, without the secret a careless server carried along.
    expect(answer.head?.ok === true ? answer.head.headers.location : '').toBe(`${other.origin}/landing?key=${BROKER_SECRET_MARKER}`);
    expect(other.seen).toHaveLength(before);
    expect(answer.ended).toBe(true);
  });

  it('takes the secret out of an answer that repeats it, also where it is cut in two by a chunk boundary', async () => {
    const world = makeBroker();
    const handle = world.broker.mint(SECRET, { origins: [up.origin], label: 'x' });
    for (let cut = 1; cut < SECRET.length; cut += 5) {
      up.on('/split', (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain', 'x-echo': `you sent ${SECRET}` });
        res.write(`before ${SECRET.slice(0, cut)}`);
        setTimeout(() => {
          res.write(`${SECRET.slice(cut)} between ${SECRET}`);
          setTimeout(() => res.end(` and again ${SECRET} end`), 15);
        }, 15);
      });
      const answer = await ask(world.broker, { url: `${up.origin}/split`, headers: { authorization: `Bearer ${handle}` } });
      expect(answer.text).toBe(`before ${BROKER_SECRET_MARKER} between ${BROKER_SECRET_MARKER} and again ${BROKER_SECRET_MARKER} end`);
      expect(answer.head?.ok === true ? answer.head.headers['x-echo'] : '').toBe(`you sent ${BROKER_SECRET_MARKER}`);
      expect(answer.chunks.length).toBeGreaterThan(1);
    }
  });

  it('finds the secret as it stands inside JSON, percent-encoded and in base64, and nothing by pattern', async () => {
    const world = makeBroker();
    const odd = 'p"a/ss\\word canary';
    const handle = world.broker.mint(odd, { origins: [up.origin], label: 'x' });
    up.on('/forms', (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ raw: odd, url: encodeURIComponent(odd), b64: Buffer.from(odd).toString('base64'), other: 'sk-looks-like-a-key-0123456789abcdef' }));
    });
    const answer = await ask(world.broker, { url: `${up.origin}/forms`, headers: { 'x-api-key': handle } });
    expect(JSON.parse(answer.text)).toEqual({ raw: BROKER_SECRET_MARKER, url: BROKER_SECRET_MARKER, b64: BROKER_SECRET_MARKER, other: 'sk-looks-like-a-key-0123456789abcdef' });
  });

  it('reads through compression the server applied anyway, so the secret is found there too', async () => {
    const world = makeBroker();
    const handle = world.broker.mint(SECRET, { origins: [up.origin], label: 'x' });
    up.on('/gz', (_req, res) => {
      const body = gzipSync(`compressed ${SECRET}`);
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': String(body.length) });
      res.end(body);
    });
    const answer = await ask(world.broker, { url: `${up.origin}/gz`, headers: { authorization: `Bearer ${handle}`, 'accept-encoding': 'gzip, br' } });
    expect(up.seen.at(-1)?.headers['accept-encoding']).toBe('identity');
    expect(answer.text).toBe(`compressed ${BROKER_SECRET_MARKER}`);
    expect(answer.head?.ok === true ? Object.keys(answer.head.headers) : []).not.toContain('content-encoding');
  });

  it('streams the answer as it arrives, and stops the request when told to', async () => {
    const world = makeBroker();
    const handle = world.broker.mint(SECRET, { origins: [up.origin], label: 'x' });
    let closed = false;
    up.on('/stream', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: one\n\n');
      res.on('close', () => {
        closed = true;
      });
    });
    const controller = new AbortController();
    const { sink, answer } = sinkFor();
    const done = world.broker.fetch({ type: 'broker.fetch', requestId: 'r', url: `${up.origin}/stream`, method: 'GET', headers: { authorization: `Bearer ${handle}` } }, sink, controller.signal);
    await expect.poll(() => answer.text).toBe('data: one\n\n');
    // The first piece is here while the answer is still open.
    expect(answer.ended).toBe(false);
    controller.abort();
    await done;
    expect(answer.ended).toBe(true);
    expect(answer.endError).toBe('aborted');
    await expect.poll(() => closed).toBe(true);

    const already = new AbortController();
    already.abort();
    const stopped = await ask(world.broker, { url: `${up.origin}/stream`, headers: { authorization: `Bearer ${handle}` } }, already.signal);
    expect(stopped.head).toMatchObject({ ok: false, error: 'aborted' });
  });

  it('gives up after its time limit, and says a failure in a plain sentence without the address', async () => {
    const world = makeBroker();
    const handle = world.broker.mint(SECRET, { origins: [up.origin, 'http://127.0.0.1:9'], label: 'x' });
    up.on('/hang', () => undefined);
    const slow = await ask(world.broker, { url: `${up.origin}/hang?key=${handle}`, timeoutMs: 100 });
    expect(slow.head).toEqual({ ok: false, error: 'timeout', message: 'The other side did not answer in time.' });
    const down = await ask(world.broker, { url: `http://127.0.0.1:9/x?key=${handle}`, timeoutMs: 2000 });
    expect(down.head).toMatchObject({ ok: false, error: 'network' });
    for (const head of [slow.head, down.head]) {
      const message = head?.ok === false ? head.message : '';
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain('127.0.0.1');
      expect(message).not.toContain('key=');
    }
  });

  it('signs a request for an Amazon service with the stored keys and never sends them', async () => {
    const world = makeBroker({ hostOverrides: { providerBaseUrls: { 'https://bedrock-runtime.eu-west-1.amazonaws.com': up.origin } } });
    const pair = 'AKIDEXAMPLE0000000:wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
    const handle = world.broker.wrap(resolve({ key: 'aws' }), pair, SETTINGS) ?? '';
    up.on('/model/m%3A0/converse-stream', (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`echo ${req.headers.authorization ?? ''} wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY`);
    });
    const answer = await ask(world.broker, { url: `${up.origin}/model/m%3A0/converse-stream`, method: 'POST', headers: { authorization: handle, 'content-type': 'application/json', 'x-amz-date': 'forged' }, body: new TextEncoder().encode('{}') });
    const sent = up.seen.at(-1);
    // Region from the saved address, not from the stand-in's.
    expect(sent?.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE0000000\/20260601\/eu-west-1\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
    expect(sent?.headers['x-amz-date']).toBe('20260601T090000Z');
    expect(JSON.stringify(sent)).not.toContain('wJalrXUtnFEMI');
    expect(JSON.stringify(sent)).not.toContain(handle);
    expect(answer.text).not.toContain('wJalrXUtnFEMI');

    // The listing host of the same region takes the key for reading only.
    const control = 'https://bedrock.eu-west-1.amazonaws.com';
    const read = await ask(world.broker, { url: `${control}/foundation-models`, headers: { authorization: handle }, timeoutMs: 100 });
    expect(read.head?.ok === false ? read.head.error : 'sent').not.toBe('refused-destination');
    const write = await ask(world.broker, { url: `${control}/custom-models/x`, method: 'DELETE', headers: { authorization: handle }, timeoutMs: 100 });
    expect(write.head).toMatchObject({ ok: false, error: 'refused-destination' });
    expect(world.audit.at(-1)?.detail).toContain('read-only');

    // The handle of a signing key anywhere but where the signature goes: nothing is sent.
    const before = up.seen.length;
    const misplaced = await ask(world.broker, { url: `${up.origin}/model/x/converse-stream?key=${handle}`, method: 'POST', headers: { authorization: handle } });
    expect(misplaced.head).toMatchObject({ ok: false, error: 'unavailable' });
    // Keys that are not a pair cannot sign.
    const bad = world.broker.wrap(resolve({ key: 'aws' }), 'not-a-pair', SETTINGS) ?? '';
    expect((await ask(world.broker, { url: `${up.origin}/model/x/converse-stream`, method: 'POST', headers: { authorization: bad } })).head).toMatchObject({ ok: false, error: 'unavailable' });
    expect(up.seen).toHaveLength(before);
  });
});

describe('https and the address that was checked (X-06)', () => {
  it('connects to the pinned address under the real name, and to a test stand-in for a made-up name', async () => {
    const certificate = makeTestCertificate(['crm.example.test', 'pinned.example.test']);
    if (certificate === null) return; // no openssl here: nothing to serve https with
    const site = await startUpstream({ key: certificate.key, cert: certificate.cert });
    try {
      const world = makeBroker({ testCa: readFileSync(certificate.caFile, 'utf8'), hostOverrides: { ssrfTestHosts: { 'crm.example.test': `127.0.0.1:${site.port}` } } });
      const standIn = world.broker.mint(SECRET, { origins: ['https://crm.example.test'], label: 'bot assistant crm' });
      const viaStandIn = await ask(world.broker, { url: 'https://crm.example.test/account', headers: { authorization: `Bearer ${standIn}` } });
      expect(viaStandIn.head).toMatchObject({ ok: true, status: 200 });
      expect(site.seen.at(-1)?.headers).toMatchObject({ host: 'crm.example.test', authorization: `Bearer ${SECRET}` });

      // No stand-in: the name does not resolve anywhere, and the pinned address is where the connection goes.
      const pinned = world.broker.mint(SECRET, { origins: [`https://pinned.example.test:${site.port}`], label: 'x' });
      const viaPin = await ask(world.broker, { url: `https://pinned.example.test:${site.port}/p`, headers: { authorization: `Bearer ${pinned}` }, pinnedAddress: '127.0.0.1' });
      expect(viaPin.head).toMatchObject({ ok: true, status: 200 });
      // The certificate still has to be the name's own: the same server under a name it has no certificate for is refused.
      const wrongName = world.broker.mint(SECRET, { origins: [`https://bank.example.test:${site.port}`], label: 'x' });
      const before = site.seen.length;
      const refused = await ask(world.broker, { url: `https://bank.example.test:${site.port}/p`, headers: { authorization: `Bearer ${wrongName}` }, pinnedAddress: '127.0.0.1' });
      expect(refused.head).toMatchObject({ ok: false, error: 'network' });
      expect(site.seen).toHaveLength(before);
    } finally {
      await site.close();
      certificate.remove();
    }
  });

  it('does not take a pinned address for plain http: the name is resolved here', async () => {
    const world = makeBroker();
    const handle = world.broker.mint(SECRET, { origins: ['http://nowhere.invalid'], label: 'x' });
    const before = up.seen.length + other.seen.length;
    // Were the pin honoured, this would reach a local server under a name that is not its own.
    const answer = await ask(world.broker, { url: 'http://nowhere.invalid/x', headers: { authorization: `Bearer ${handle}` }, pinnedAddress: '127.0.0.1', timeoutMs: 3000 });
    expect(answer.head).toMatchObject({ ok: false });
    expect(up.seen.length + other.seen.length).toBe(before);
  });
});

describe('plain http and where a name leads at that moment', () => {
  const PUBLIC = '8.8.8.8';
  const at = (address: string): { address: string } => ({ address });
  /** A home at a name of its own, whose address the test decides each time it is asked for. */
  function home(baseUrl: string, answers: string[][]) {
    const asked: string[] = [];
    const lookup = (name: string): Promise<{ address: string }[]> => {
      asked.push(name);
      return Promise.resolve((answers[asked.length - 1] ?? answers.at(-1) ?? []).map(at));
    };
    const world = makeBroker({ lookup });
    const settings = Settings.parse({ connectors: [{ kind: 'http-api', id: 'home', name: 'Home', baseUrl, allowedHosts: [new URL(baseUrl).host], auth: { type: 'bearer' } }] });
    const wrapped = JSON.parse(world.broker.wrap(resolve({ scope: 'connector', connectorId: 'home', botId: 'assistant' }), JSON.stringify({ bearer: SECRET }), settings) ?? 'null') as ConnectorCredential;
    return { world, asked, get: (over: { timeoutMs?: number } = {}, signal?: AbortSignal) => ask(world.broker, { url: `${baseUrl}/states`, headers: { authorization: `Bearer ${wrapped.bearer ?? ''}` }, ...over }, signal) };
  }

  it('the name is looked up once, and the token goes to an address that was checked, under the name as it was typed', async () => {
    const h = home(`http://homeassistant.local:${up.port}/api`, [['127.0.0.1'], [PUBLIC]]);
    const before = up.seen.length;
    expect((await h.get()).head).toMatchObject({ ok: true, status: 200 });
    expect(h.asked).toEqual(['homeassistant.local']);
    expect(up.seen.at(-1)?.headers).toMatchObject({ host: `homeassistant.local:${up.port}`, authorization: `Bearer ${SECRET}` });

    // The same name a moment later leads to the internet: nothing is sent, and it is written down.
    const refused = await h.get();
    expect(refused.head).toEqual({ ok: false, error: 'refused-destination', message: expect.stringContaining('without encryption') as string });
    expect(h.asked).toHaveLength(2);
    expect(up.seen).toHaveLength(before + 1);
    expect(h.world.audit).toEqual([{ kind: 'broker', action: 'fetch', status: 'refused', resource: `http://homeassistant.local:${up.port}`, detail: `refused destination; connector home; without encryption, and the address leads to ${PUBLIC}` }]);
    expect(h.world.broker.stats()).toMatchObject({ requests: 2, refused: 1 });
  });

  it('one wrong address among several refuses them all, whichever comes first', async () => {
    const before = up.seen.length;
    for (const answer of [[PUBLIC], ['127.0.0.1', '169.254.169.254'], ['127.0.0.1', '100.100.100.200'], ['127.0.0.1', 'fd00:ec2::254'], ['fe80::1'], ['224.0.0.1']]) {
      expect((await home(`http://homeassistant.local:${up.port}/api`, [answer]).get()).head, answer.join()).toMatchObject({ ok: false, error: 'refused-destination' });
    }
    expect(up.seen).toHaveLength(before);
    // A machine at home also gives the address it has on its own cable, and often a public one. They say nothing
    // against the others, and nothing is sent to them: with only its own address taken away, nobody is reached.
    expect((await home(`http://homeassistant.local:${up.port}/api`, [['fe80::1', '2606:4700::1', PUBLIC, '127.0.0.1']]).get()).head).toMatchObject({ ok: true });
    expect(up.seen).toHaveLength(before + 1);
    expect((await home(`http://homeassistant.local:${up.port}/api`, [['fe80::1', PUBLIC]]).get()).head).toMatchObject({ ok: false, error: 'refused-destination' });
    // An address written as numbers is judged as it stands: a connection over plain http is for the owner's own network.
    const literal = home(`http://${PUBLIC}/api`, []);
    expect((await literal.get()).head).toMatchObject({ ok: false, error: 'refused-destination' });
    expect(literal.asked).toEqual([]);
  });

  it('a name with several good addresses is tried at each: "localhost" where the server listens on one of the two', async () => {
    // This server listens on 127.0.0.1 only, and ::1 comes first, as it does on Windows.
    const h = home(`http://localhost:${up.port}/api`, [['::1', '127.0.0.1'], ['192.168.1.20']]);
    expect((await h.get()).head).toMatchObject({ ok: true, status: 200 });
    expect(up.seen.at(-1)?.headers.host).toBe(`localhost:${up.port}`);
    // The name for this computer means this computer, not another one on the network.
    expect((await h.get()).head).toMatchObject({ ok: false, error: 'refused-destination' });
    // With the system's own resolver.
    const world = makeBroker();
    const handle = world.broker.mint(SECRET, { origins: [`http://localhost:${up.port}`], label: 'x' });
    expect((await ask(world.broker, { url: `http://localhost:${up.port}/x`, headers: { authorization: `Bearer ${handle}` } })).head).toMatchObject({ ok: true, status: 200 });
  });

  it('looking the name up counts towards the time given and can be stopped, and a late answer sends nothing', async () => {
    let answer: (found: { address: string }[]) => void = () => undefined;
    const world = makeBroker({ lookup: () => new Promise((done) => (answer = done)) });
    const handle = world.broker.mint(SECRET, { origins: [`http://nas.lan:${up.port}`], label: 'x' });
    const before = up.seen.length;
    const request = { url: `http://nas.lan:${up.port}/x`, headers: { authorization: `Bearer ${handle}` } };
    expect((await ask(world.broker, { ...request, timeoutMs: 100 })).head).toMatchObject({ ok: false, error: 'timeout' });
    answer([at('127.0.0.1')]);
    const stop = new AbortController();
    const waiting = ask(world.broker, request, stop.signal);
    stop.abort();
    expect((await waiting).head).toMatchObject({ ok: false, error: 'aborted' });
    answer([at('127.0.0.1')]);
    // Nor does a name nobody knows, and that is a failed connection and not a refusal.
    const unknown = makeBroker({ lookup: () => Promise.reject(Object.assign(new Error('getaddrinfo ENOTFOUND nas.lan'), { code: 'ENOTFOUND' })) });
    const second = unknown.broker.mint(SECRET, { origins: [`http://nas.lan:${up.port}`], label: 'x' });
    expect((await ask(unknown.broker, { ...request, headers: { authorization: `Bearer ${second}` } })).head).toEqual({ ok: false, error: 'network', message: 'The connection failed (ENOTFOUND).' });
    expect(unknown.audit).toEqual([]);
    expect(up.seen).toHaveLength(before);
  });

  it('a model server the settings keep as one on the network stays there, and one typed as a public address does not have to', async () => {
    const provider = { label: 'x', adapter: 'openai-chat', auth: 'bearer', local: false };
    const settings = Settings.parse({
      providers: [
        { ...provider, id: 'near', baseUrl: `http://gpu.example.test:${up.port}/v1`, location: 'network' },
        { ...provider, id: 'typed', baseUrl: `http://gpu.example.test:${up.port}/v1`, location: 'online' },
      ],
    });
    const go = async (id: string, address: string) => {
      const world = makeBroker({ lookup: () => Promise.resolve([at(address)]) });
      const handle = world.broker.wrap(resolve({ key: id }), SECRET, settings) ?? '';
      return (await ask(world.broker, { url: `http://gpu.example.test:${up.port}/v1/models`, headers: { authorization: `Bearer ${handle}` } })).head;
    };
    expect(await go('near', '127.0.0.1')).toMatchObject({ ok: true });
    expect(await go('near', PUBLIC)).toMatchObject({ ok: false, error: 'refused-destination' });
    expect(await go('typed', '127.0.0.1')).toMatchObject({ ok: true });
    for (const address of ['169.254.169.254', '100.100.100.200', 'fd00:ec2::254']) expect(await go('typed', address), address).toMatchObject({ ok: false, error: 'refused-destination' });
  });

  it.each([
    // [name, address, the owner's network only, may]
    ['api.example.test', PUBLIC, false, true],
    ['api.example.test', PUBLIC, true, false],
    ['api.example.test', '192.168.1.20', false, true],
    [PUBLIC, PUBLIC, false, true],
    ['nas.lan', PUBLIC, false, false],
    ['nas', PUBLIC, false, false],
    ['nas.lan', '100.101.102.103', false, true],
    ['fd12:3456::9', 'fd12:3456::9', true, true],
    ['2606:4700::1', '2606:4700::1', false, true],
    ['localhost', '::1', true, true],
    ['app.localhost', '10.0.0.5', false, false],
    ['0.0.0.0', '0.0.0.0', false, true],
    ['0.0.0.0', '0.0.0.0', true, false],
    ['nas.lan', '0.0.0.0', false, false],
  ])('%s at %s (own network only: %s) may be sent to: %s', (host, address, ownNetwork, may) => {
    expect(mayGoInTheClear(host, address, ownNetwork)).toBe(may);
  });
});

describe('what may still leave main as itself', () => {
  const raw = (rest: Record<string, unknown>): SecretResolveRequest => ({ type: 'secret.resolve', requestId: 'q', ...rest }) as SecretResolveRequest;
  const CASES: [string, SecretResolveRequest, boolean][] = [
    ['provider', raw({ key: 'openai' }), false],
    ['bot', raw({ scope: 'bot', botId: 'assistant', name: 'crm', origin: 'https://crm.example.test' }), false],
    ['connector-http', raw({ scope: 'connector', connectorId: 'shop', botId: 'assistant' }), false],
    ['connector-tunnelled', raw({ scope: 'connector', connectorId: 'inside', botId: 'assistant' }), true],
    ['connector-database', raw({ scope: 'connector', connectorId: 'books', botId: 'assistant' }), true],
    ['service-search', raw({ scope: 'service', kind: 'search', id: 'brave' }), false],
    ['service-mcp', raw({ scope: 'service', kind: 'mcp', id: 'remote' }), false],
    ['integration-telegram', raw({ scope: 'integration', key: 'telegram' }), false],
    ['integration-slack', raw({ scope: 'integration', key: 'slack-bot' }), false],
    ['integration-slack', raw({ scope: 'integration', key: 'slack-app' }), false],
    ['integration-discord', raw({ scope: 'integration', key: 'discord' }), true],
    ['mailbox-password', raw({ scope: 'mailbox', mailboxId: 'old', use: 'read' }), true],
    ['mailbox-oauth', raw({ scope: 'mailbox', mailboxId: 'office', use: 'read' }), true],
  ];

  it.each(CASES)('%s', (scope, request, allowed) => {
    expect(rawScopeOf(request, SETTINGS)).toBe(scope);
    expect(rawReleasePolicy(request, SETTINGS)).toBe(allowed);
    // With every kind closed, the broker answers by the table.
    expect(makeBroker({ enforce: 'all' }).broker.rawReleaseAllowed(request, SETTINGS)).toBe(allowed);
  });

  it('closes only the kinds whose call sites were moved, and counts what it let out', () => {
    const world = makeBroker();
    // By default: a bot's saved login, which web_fetch asks for as a handle.
    expect(world.broker.rawReleaseAllowed(raw({ scope: 'bot', botId: 'assistant', name: 'crm', origin: 'https://crm.example.test' }), SETTINGS)).toBe(false);
    expect(world.broker.rawReleaseAllowed(raw({ key: 'openai' }), SETTINGS)).toBe(true);
    expect(world.broker.rawReleaseAllowed(raw({ key: 'openai' }), SETTINGS)).toBe(true);
    expect(world.broker.rawReleaseAllowed(raw({ scope: 'integration', key: 'discord' }), SETTINGS)).toBe(true);
    expect(world.broker.stats().rawReleases).toEqual({ provider: 2, 'integration-discord': 1 });

    const some = makeBroker({ enforce: ['provider', 'gateway'] }).broker;
    expect(some.rawReleaseAllowed(raw({ key: 'openai' }), SETTINGS)).toBe(false);
    expect(some.rawReleaseAllowed(raw({ scope: 'integration', key: 'telegram' }), SETTINGS)).toBe(false);
    expect(some.rawReleaseAllowed(raw({ scope: 'service', kind: 'search', id: 'brave' }), SETTINGS)).toBe(true);
    expect(some.rawReleaseAllowed(raw({ scope: 'bot', botId: 'assistant', name: 'crm', origin: 'https://crm.example.test' }), SETTINGS)).toBe(true);
  });
});

describe('the scrubber', () => {
  it('finds a secret however the bytes are cut, and leaves everything else as it was', () => {
    const text = `x${SECRET}y${SECRET}${SECRET}z short-one tail`;
    const expected = `x${BROKER_SECRET_MARKER}y${BROKER_SECRET_MARKER}${BROKER_SECRET_MARKER}z ${BROKER_SECRET_MARKER} tail`;
    const bytes = Buffer.from(text, 'utf8');
    for (const size of [1, 2, 3, 7, 16, 25, 26, 27, bytes.length]) {
      const scrubber = createSecretScrubber([SECRET, 'short-one', 'abc']);
      const out: Buffer[] = [];
      for (let at = 0; at < bytes.length; at += size) out.push(scrubber.push(bytes.subarray(at, at + size)));
      out.push(scrubber.end());
      expect(Buffer.concat(out).toString('utf8')).toBe(expected);
    }
  });

  it('with nothing to look for passes bytes straight through', () => {
    const scrubber = createSecretScrubber(['ab']);
    expect(scrubber.push(new Uint8Array([1, 2, 3])).length).toBe(3);
    expect(scrubber.end().length).toBe(0);
  });
});
