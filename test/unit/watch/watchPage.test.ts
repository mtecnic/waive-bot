import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { OfferCtx, ToolOutput, ToolRunContext } from '../../../src/agent-host/contracts';
import { coerceArgs } from '../../../src/agent-host/tools/argShape';
import { createWatchPageTool, WATCH_CHANGED, WATCH_FIRST, WATCH_SAME, WATCH_UNREACHABLE, watchPageTool } from '../../../src/agent-host/tools/builtin/watchPage';
import { createWebFetchTool } from '../../../src/agent-host/tools/builtin/webFetch';
import { RefusedBeforeAsking } from '../../../src/agent-host/tools/refusals';
import { WATCH_FILE_NAME, WATCH_FILE_VERSION } from '../../../src/agent-host/watch/store';
import { FetchFailedError } from '../../../src/agent-host/web/fetch';
import { setSsrfTestHosts } from '../../../src/agent-host/web/ssrf';
import { defaultBot } from '../../../src/shared/bots';
import type { NetworkPolicy, SandboxPolicy } from '../../../src/shared/sandbox';
import type { MockWeb } from '../../fixtures/mockWeb';
import { startMockWeb } from '../../fixtures/mockWeb';

let web: MockWeb;
let base: string;
let now: Date;
let price: string;
let footer: string;

const filler = 'Our compost is made on the farm and sold by the bag all year round. '.repeat(4);
const shopPage = (): string =>
  `<html><head><title>Compost</title></head><body><main><h1>Compost 5 kg</h1><p>${filler}</p><p>Price: ${price}</p><p>${footer}</p></main></body></html>`;

beforeAll(async () => {
  web = await startMockWeb();
  // Made-up names stand for public sites, as in the web_fetch tests.
  setSsrfTestHosts({ 'shop.test': web.address, 'other.test': web.address });
  web.route('/compost', () => ({ body: shopPage() }));
});
afterAll(async () => {
  setSsrfTestHosts({});
  await web.close();
});
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'wb-watchpage-'));
  now = new Date('2026-06-01T09:00:00Z');
  price = '10.00 EUR';
  footer = 'Updated in spring.';
  web.requests.length = 0;
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

function context(network: NetworkPolicy, botId = 'watcher'): ToolRunContext {
  const policy = { botId, workspaceRoot: join(base, 'ws'), stateDir: join(base, 'profile', 'workspaces', botId), scratchDir: join(base, 'profile', 'scratch', 's1'), network } as unknown as SandboxPolicy;
  return {
    botId,
    bot: { ...defaultBot(), id: botId, network },
    runId: 'run-1',
    taskId: 'task-1',
    sessionId: 's1',
    turnId: 'turn-1',
    signal: new AbortController().signal,
    policy,
    services: {},
    noteSecret: () => undefined,
    emit: () => undefined,
  } as unknown as ToolRunContext;
}

const tool = createWatchPageTool({ now: () => now });
const SHOP_ONLY: NetworkPolicy = { mode: 'allowlist', hosts: ['shop.test'] };
const URL_ = 'http://shop.test/compost';

type Approval = Awaited<ReturnType<NonNullable<typeof tool.approval>>>;
async function call(raw: unknown, ctx: ToolRunContext, t = tool): Promise<ToolOutput & { approval: Approval }> {
  const parsed = coerceArgs(t.schema, raw);
  if (!parsed.ok) throw new Error(parsed.error);
  let approval: Approval;
  try {
    approval = (await t.approval?.(parsed.args, ctx)) ?? null;
  } catch (err) {
    if (err instanceof RefusedBeforeAsking) return { ...err.output, approval: null };
    throw err;
  }
  return { ...(await t.run(parsed.args, ctx)), approval };
}

const listFile = (): string => join(base, 'profile', 'watch', WATCH_FILE_NAME);
const stored = async (): Promise<{ version: number; entries: Record<string, { value: string; kind: string; checkedAt: string; changedAt: string }> }> =>
  JSON.parse(await readFile(listFile(), 'utf8')) as never;

describe('watch_page: what it is and how it goes out', () => {
  it('is a read tool that reaches the network, frames its content as external, and is not offered to a bot with no network', () => {
    expect([watchPageTool.name, watchPageTool.category, watchPageTool.effect, watchPageTool.network, watchPageTool.contentKind]).toEqual(['watch_page', 'watch', 'read', 'egress', 'external']);
    const offer = (network: NetworkPolicy): OfferCtx => ({ bot: { ...defaultBot(), network } }) as OfferCtx;
    expect(watchPageTool.available?.(offer({ mode: 'off' }))).toBe(false);
    expect(watchPageTool.available?.(offer(SHOP_ONLY))).toBe(true);
  });

  it('asks under the same rule key as web_fetch, so one "always allow" for a site covers both', async () => {
    const ctx = context(SHOP_ONLY);
    const fetchTool = createWebFetchTool({ archiveDir: () => join(base, 'archive') });
    const fetchApproval = await fetchTool.approval?.({ url: URL_ }, ctx);
    const watchApproval = await tool.approval?.({ url: URL_ }, ctx);
    expect(watchApproval).toMatchObject({ kind: 'network-request', action: 'network', ruleKey: 'net:shop.test', alwaysAllowOffered: true });
    expect([watchApproval?.kind, watchApproval?.action, watchApproval?.ruleKey]).toEqual([fetchApproval?.kind, fetchApproval?.action, fetchApproval?.ruleKey]);
    expect(watchApproval?.payload).toEqual({ tool: 'watch_page', method: 'GET', url: URL_ });
  });

  it.each([
    ['a bot with no network', { mode: 'off' } as NetworkPolicy, URL_, 'no network access'],
    ['a site that is not on the list', SHOP_ONLY, 'http://other.test/compost', 'not on the list'],
    ['an address that is not a web address', SHOP_ONLY, 'file:///etc/passwd', 'Only http and https'],
    ['an address with a password in it', SHOP_ONLY, 'http://user:pw@shop.test/compost', 'user name or password'],
  ])('refuses %s before asking the owner or the network, as web_fetch does', async (_name, network, url, words) => {
    const ctx = context(network);
    const out = await call({ url }, ctx);
    expect(out.ok).toBe(false);
    expect(out.status).toBe('policy_refused');
    expect(out.modelText).toContain(words);
    expect(out.approval).toBeNull();
    expect(web.requests).toHaveLength(0);
    // The same address is refused by web_fetch with the same status.
    const fetchTool = createWebFetchTool({ archiveDir: () => join(base, 'archive') });
    await expect(fetchTool.approval?.({ url }, ctx)).rejects.toBeInstanceOf(RefusedBeforeAsking);
  });

  it('refuses a private address through the same guarded fetch', async () => {
    const out = await call({ url: 'http://127.0.0.1:9/compost' }, context({ mode: 'unrestricted' }));
    expect(out).toMatchObject({ ok: false, status: 'policy_refused' });
  });
});

describe('watch_page: the four answers', () => {
  it('saves a baseline on the first look and says it is not a change', async () => {
    const out = await call({ url: URL_, look_for: 'Price:' }, context(SHOP_ONLY));
    expect(out.ok).toBe(true);
    expect(out.modelText.startsWith(`${WATCH_FIRST}:`)).toBe(true);
    expect(out.modelText).toContain('not a change');
    expect(out.modelText).toContain('"Price: 10.00 EUR"');
    const file = await stored();
    expect(file.version).toBe(WATCH_FILE_VERSION);
    expect(Object.values(file.entries).map((e) => [e.kind, e.value])).toEqual([['match', 'Price: 10.00 EUR']]);
  });

  it('gives one alert per change and none without: a price that moves between looks', async () => {
    const ctx = context(SHOP_ONLY);
    const look = (): Promise<ToolOutput> => call({ url: URL_, look_for: 'Price: * EUR' }, ctx);
    expect((await look()).modelText).toContain(WATCH_FIRST);

    now = new Date('2026-06-01T10:00:00Z');
    const same = await look();
    expect(same.ok).toBe(true);
    expect(same.modelText.startsWith(`${WATCH_SAME} since 2026-06-01 09:00 UTC`)).toBe(true);

    // Something else on the page changes: with a value to look for, that is not a change.
    footer = 'Updated in summer.';
    now = new Date('2026-06-01T11:00:00Z');
    expect((await look()).modelText).toContain(WATCH_SAME);

    price = '12.50 EUR';
    now = new Date('2026-06-01T12:00:00Z');
    const changed = await look();
    expect(changed.ok).toBe(true);
    expect(changed.modelText.startsWith(`${WATCH_CHANGED}:`)).toBe(true);
    expect(changed.modelText).toContain('Before (as last seen 2026-06-01 11:00 UTC): "Price: 10.00 EUR"');
    expect(changed.modelText).toContain('Now: "Price: 12.50 EUR"');
    expect(changed.summary).toBe('shop.test changed');

    // The same new price at the next look is no longer news.
    now = new Date('2026-06-01T13:00:00Z');
    const after = await look();
    expect(after.modelText.startsWith(`${WATCH_SAME} since 2026-06-01 12:00 UTC`)).toBe(true);
    expect(web.requests).toHaveLength(5);
  });

  it('never reads the saved copy web_fetch keeps: every look asks the site', async () => {
    const ctx = context(SHOP_ONLY);
    const fetchTool = createWebFetchTool({ now: () => now });
    await fetchTool.run({ url: URL_ }, ctx);
    await call({ url: URL_, look_for: 'Price:' }, ctx);
    price = '11.00 EUR';
    expect((await call({ url: URL_, look_for: 'Price:' }, ctx)).modelText).toContain(WATCH_CHANGED);
  });

  it('reports a page that cannot be reached as a failure, never as "no change", and keeps what it had (P-321)', async () => {
    const ctx = context(SHOP_ONLY);
    await call({ url: URL_, look_for: 'Price:' }, ctx);
    const before = await readFile(listFile(), 'utf8');

    const outages: [string, ReturnType<typeof createWatchPageTool>, () => void][] = [
      ['the site is down', createWatchPageTool({ now: () => now, fetch: () => Promise.reject(new FetchFailedError('connection', 'ECONNREFUSED 127.0.0.1')) }), () => undefined],
      ['the site does not answer', createWatchPageTool({ now: () => now, fetch: () => Promise.reject(new FetchFailedError('timeout', 'timed out')) }), () => undefined],
      ['no such site', createWatchPageTool({ now: () => now, fetch: () => Promise.reject(new FetchFailedError('no-address', 'ENOTFOUND')) }), () => undefined],
      ['the site answers with an error page', tool, () => web.route('/compost', { status: 503, body: '<html><body>Price: 0.00 EUR. Service unavailable.</body></html>' })],
    ];
    for (const [name, failing, arrange] of outages) {
      arrange();
      const out = await call({ url: URL_, look_for: 'Price:' }, ctx, failing);
      expect(out.ok, name).toBe(false);
      expect(out.modelText, name).toContain(`FAILED: ${WATCH_UNREACHABLE}`);
      expect(out.modelText, name).toContain('This is not "no change"');
      expect(out.modelText, name).not.toContain(WATCH_SAME);
      expect(out.modelText, name).not.toContain(WATCH_CHANGED);
      // Nothing a server or a socket said is passed on.
      expect(out.modelText, name).not.toMatch(/ECONNREFUSED|ENOTFOUND|127\.0\.0\.1|Service unavailable/);
      expect(await readFile(listFile(), 'utf8'), name).toBe(before);
    }

    // Back up with a new price: the change that happened during the outage is still reported, once.
    price = '9.00 EUR';
    web.route('/compost', () => ({ body: shopPage() }));
    const back = await call({ url: URL_, look_for: 'Price:' }, ctx);
    expect(back.modelText).toContain(WATCH_CHANGED);
    expect(back.modelText).toContain('"Price: 10.00 EUR"');
    expect((await call({ url: URL_, look_for: 'Price:' }, ctx)).modelText).toContain(WATCH_SAME);
  });

  it('marks a timeout as one', async () => {
    const failing = createWatchPageTool({ fetch: () => Promise.reject(new FetchFailedError('timeout', 'timed out')) });
    expect(await call({ url: URL_ }, context(SHOP_ONLY), failing)).toMatchObject({ ok: false, status: 'timeout' });
  });

  it('compares the whole page when nothing is named, and shows the lines that differ', async () => {
    const ctx = context(SHOP_ONLY);
    expect((await call({ url: URL_ }, ctx)).modelText).toContain(`${WATCH_FIRST}: ${URL_} is now being watched for the whole page text`);
    expect((await call({ url: URL_ }, ctx)).modelText).toContain(WATCH_SAME);
    footer = 'Closed on Mondays.';
    const changed = await call({ url: URL_ }, ctx);
    expect(changed.modelText).toContain(WATCH_CHANGED);
    expect(changed.modelText).toContain('"Updated in spring."');
    expect(changed.modelText).toContain('Now: "Closed on Mondays."');
  });

  it('saves nothing when what to look for is not on the page at the first look', async () => {
    const out = await call({ url: URL_, look_for: 'Discount:' }, context(SHOP_ONLY));
    expect(out).toMatchObject({ ok: false, status: 'invalid_args' });
    expect(out.modelText).toContain('Nothing was saved');
    await expect(readFile(listFile(), 'utf8')).rejects.toThrow();
  });

  it('reports once when a watched value disappears from the page, and once when it is back', async () => {
    const ctx = context(SHOP_ONLY);
    await call({ url: URL_, look_for: 'Price:' }, ctx);
    web.route('/compost', { body: `<html><body><main><p>${filler}</p><p>Sold out.</p></main></body></html>` });
    const gone = await call({ url: URL_, look_for: 'Price:' }, ctx);
    expect(gone.modelText).toContain(WATCH_CHANGED);
    expect(gone.modelText).toContain('Now: (it is no longer on the page)');
    expect((await call({ url: URL_, look_for: 'Price:' }, ctx)).modelText).toContain(WATCH_SAME);
    web.route('/compost', () => ({ body: shopPage() }));
    expect((await call({ url: URL_, look_for: 'Price:' }, ctx)).modelText).toContain('Before (as last seen 2026-06-01 09:00 UTC): (it was not on the page)');
  });

  it('keeps each bot, address and pattern its own baseline', async () => {
    await call({ url: URL_, look_for: 'Price:' }, context(SHOP_ONLY, 'watcher'));
    expect((await call({ url: URL_, look_for: 'Price:' }, context(SHOP_ONLY, 'second'))).modelText).toContain(WATCH_FIRST);
    expect((await call({ url: URL_, look_for: 'Price: *' }, context(SHOP_ONLY, 'watcher'))).modelText).toContain(WATCH_FIRST);
    expect((await call({ url: `${URL_}#top`, look_for: 'Price:' }, context(SHOP_ONLY, 'watcher'))).modelText).toContain(WATCH_SAME);
    expect(Object.keys((await stored()).entries)).toHaveLength(3);
  });

  it('will not watch a file that is not text', async () => {
    web.route('/logo', { headers: { 'content-type': 'image/png' }, body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]) });
    const out = await call({ url: 'http://shop.test/logo' }, context(SHOP_ONLY));
    expect(out.ok).toBe(false);
    expect(out.modelText).toContain('cannot be watched');
  });

  it('says it cannot compare when the list on disk is from a newer version, and leaves that list alone', async () => {
    const ctx = context(SHOP_ONLY);
    await call({ url: URL_, look_for: 'Price:' }, ctx);
    const newer = JSON.stringify({ version: WATCH_FILE_VERSION + 1, entries: {} });
    await writeFile(listFile(), newer);
    const out = await call({ url: URL_, look_for: 'Price:' }, ctx);
    expect(out.ok).toBe(false);
    expect(out.modelText).toContain('do not report a change or no change');
    expect(out.modelText).not.toContain(WATCH_FIRST);
    expect(await readFile(listFile(), 'utf8')).toBe(newer);
  });
});
