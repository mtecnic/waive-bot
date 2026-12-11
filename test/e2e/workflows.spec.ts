import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildShopDatabase } from '../fixtures/db/buildShop';
import { MOCK_CLIENT_ID } from '../fixtures/mockOAuth';
import { startMockOllama } from '../fixtures/mockRuntimes';
import { startMockWeb } from '../fixtures/mockWeb';
import { closeCurrent, launch, onClose, scanTargets } from './harness';
import { assistantText, chatBodies, choice, openPlace, readSettings, turnOver, wireText } from './helpers';
import type { WireBody } from './helpers';
import { READER_REPLY, mailLaunchOptions, rawMail, startMailWorld } from './mailWorld';
import { makeTempDir, removeTempDir } from '../fixtures/platform';

test.afterEach(closeCurrent);

const offers = (tool: string) => (body: unknown): boolean => ((body as WireBody).tools ?? []).some((t) => t.function.name === tool);
const lastRole = (body: unknown): string => (body as WireBody).messages.at(-1)?.role ?? '';
const lastToolText = (body: unknown): string => wireText((body as WireBody).messages.findLast((m) => m.role === 'tool'));
const toolCount = (body: unknown): number => (body as WireBody).messages.filter((m) => m.role === 'tool').length;

/** From a new profile to the goal cards: the model on this PC, hello, and the first reply. */
async function toGoals(page: Page): Promise<void> {
  await expect(page.getByTestId('guide')).toBeVisible();
  await choice(page, 'use-model').click();
  await expect(page.getByTestId('guide-health-result')).toBeVisible();
  await choice(page, 'say-hello').click();
  await expect(assistantText(page, 0)).toBeVisible();
  await expect(page.getByTestId('guide-goals')).toBeVisible();
}

test('O2: after the first reply the goals that are built are offered, and nothing else', async () => {
  const { page } = await launch({ fresh: true, server: { callsEchoTool: true }, env: (s) => scanTargets({ localPorts: [s.port] }) });
  await toGoals(page);
  for (const goal of ['inbox', 'documents', 'monitor', 'data', 'discord']) await expect(page.getByTestId(`goal-${goal}`).or(choice(page, `goal-${goal}`)).first()).toBeVisible();
  // Goals that are planned and not built are not drawn as things to tap.
  await expect(page.getByTestId('goal-content').or(choice(page, 'goal-content'))).toHaveCount(0);
  await expect(page.getByTestId('goal-web').or(choice(page, 'goal-web'))).toHaveCount(0);
});

test('O2, D8 "Handle my inbox": connect the mailbox, take the Inbox helper, try it; it ends on a draft and nothing was sent', async () => {
  const world = await startMailWorld();
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Order 4411 arrived damaged', text: 'The lamp arrived with a cracked shade. Can you send a new one?' }) }, false);
  const inbox = offers('mail_draft');
  const options = mailLaunchOptions(world, {
    fresh: true,
    env: (s) => scanTargets({ localPorts: [s.port] }),
    server: {
      callsEchoTool: true,
      script: [
        { when: (b) => !Array.isArray((b as WireBody).tools) && JSON.stringify(b).includes('cracked shade'), repeat: 5, text: READER_REPLY },
        { when: (b) => inbox(b) && toolCount(b) === 0, toolCalls: [{ name: 'mail_search', args: { limit: 1 } }] },
        { when: (b) => inbox(b) && toolCount(b) === 1, toolCalls: [{ name: 'mail_read', args: { message_id: 'g1' } }] },
        { when: (b) => inbox(b) && toolCount(b) === 2, toolCalls: [{ name: 'mail_draft', args: { to: ['ada@customer.example'], subject: 'Re: Order 4411 arrived damaged', text: 'Dear Ada, a new lamp is on its way.', in_reply_to: 'g1' } }] },
        { when: (b) => inbox(b) && toolCount(b) === 3, text: 'This one needs a reply. I wrote a draft for you; nothing was sent.' },
      ],
    },
  });
  const { page, server, dir } = await launch(options);
  await toGoals(page);
  await page.getByTestId('goal-inbox').click();

  // The mailbox step is the ordinary mailbox screen: the owner's own app registration, then the sign-in.
  await page.getByTestId('mailbox-add').click();
  await page.getByTestId('mailbox-provider-gmail').click();
  await page.getByTestId('mailbox-client-id').fill(MOCK_CLIENT_ID);
  await page.getByTestId('mailbox-client-secret').fill('made-up-client-secret-e2e');
  await page.getByTestId('mailbox-client-save').click();
  await page.getByTestId('mailbox-oauth-start').click();
  await expect(page.getByTestId('goal-step-helper')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('goal-take-helper').click();
  // This step used to be missing now and then, on a busy machine about one run in three. The cause was in the app:
  // the page saved the finished mailbox step with its own copy of the settings, which did not hold the mailbox
  // the main process had added a few milliseconds before, and so took the mailbox away again. The helper then
  // could not be made ("That mailbox is no longer connected"). Fixed in SettingsStore.merge; this is its check.
  // Either the next step or the reason there is none. A helper that could not be made shows a sentence in place
  // of the next step and never both, so a failure here says which of the two happened instead of only timing out.
  await expect(page.getByTestId('goal-step-try').or(page.getByTestId('goal-helper-error'))).toBeVisible({ timeout: 20_000 });
  expect(await page.getByTestId('goal-helper-error').allTextContents(), `settings: ${JSON.stringify((readSettings(dir) as { mail: unknown }).mail)}`).toEqual([]);
  await expect(page.getByTestId('goal-step-try')).toBeVisible();
  const settings = readSettings(dir) as { bots: { id: string; tools: string[]; preset: string }[]; mail: { mailboxes: { id: string; features: { send: boolean }; grants: { botId: string; send: boolean; draft: boolean; read: boolean }[] }[] } };
  const helper = settings.bots.find((bot) => bot.id === 'inbox')!;
  // It has nothing to send with, at three levels: no tool, no grant, and the mailbox itself has sending off.
  expect(helper.tools).not.toContain('mail_send');
  expect(settings.mail.mailboxes[0]!.grants.find((g) => g.botId === 'inbox')).toMatchObject({ read: true, draft: true, send: false });
  expect(settings.mail.mailboxes[0]!.features.send).toBe(false);

  await expect.poll(async () => ((await page.evaluate('window.waivebot.mail.status()')) as { state: string; messages: number }[])[0]?.messages ?? 0, { timeout: 20_000 }).toBe(1);
  await page.getByTestId('goal-try-it').click();
  await expect(page.getByTestId('message-assistant').last()).toContainText('I wrote a draft for you', { timeout: 30_000 });
  await expect(page.getByTestId('goal-closing')).toContainText('Nothing was sent');
  const drafts = (await page.evaluate('window.waivebot.mail.listDrafts()')) as { state: string; to: string[]; text: string }[];
  expect(drafts).toHaveLength(1);
  expect(drafts[0]).toMatchObject({ state: 'draft', to: ['ada@customer.example'] });
  expect(world.google.sent).toHaveLength(0);
  expect(world.google.requestsTo(/messages\/send/)).toHaveLength(0);
  // The helper's model never saw the customer's words, only the reader's summary.
  for (const body of chatBodies(server).filter(inbox)) expect(JSON.stringify(body)).not.toContain('cracked shade');
  // It ends on the drafts.
  await page.getByTestId('goal-open-mail').click();
  await expect(page.getByTestId('mail-view')).toBeVisible();
});

test('O2, D8 "Watch a site or price": one alert when the price changes, quiet when it does not, and a failure shown when the site is down', async () => {
  const web = await startMockWeb();
  onClose(() => web.close());
  let price = '48.00';
  let down = false;
  web.route('/lamp', () => (down ? { status: 503, body: 'Service unavailable' } : { body: `<html><body><main><h1>Brass lamp</h1><p>Price: ${price} EUR</p></main></body></html>` }));
  const watching = offers('watch_page');
  const { page, server, dir } = await launch({
    fresh: true,
    env: (s) => scanTargets({ localPorts: [s.port] }),
    hostOverrides: { ssrfTestHosts: { 'shop.example.test': web.address }, schedulerTickMs: 200 },
    server: {
      callsEchoTool: true,
      script: [
        { when: (b) => watching(b) && lastRole(b) === 'user', repeat: 20, toolCalls: [{ name: 'watch_page', args: { url: 'http://shop.example.test/lamp', look_for: 'Price: * EUR' } }] },
        { when: (b) => watching(b) && /waiting for|approval|asked/i.test(lastToolText(b)) && !/FIRST LOOK|NO CHANGE|CHANGED/.test(lastToolText(b)), repeat: 5, text: 'I need your OK to open the site.' },
        { when: (b) => watching(b) && lastToolText(b).includes('FIRST LOOK'), repeat: 5, text: 'NOTHING_TO_REPORT' },
        { when: (b) => watching(b) && lastToolText(b).includes('NO CHANGE'), repeat: 5, text: 'NOTHING_TO_REPORT' },
        { when: (b) => watching(b) && lastToolText(b).includes('COULD NOT BE REACHED'), repeat: 5, text: 'The page could not be reached, so I do not know whether the price changed.' },
        { when: (b) => watching(b) && lastToolText(b).includes('CHANGED'), repeat: 5, text: 'The price of the brass lamp changed from 48.00 to 44.50 EUR.' },
      ],
    },
  });
  await toGoals(page);
  await page.getByTestId('goal-monitor').click();
  await page.getByTestId('goal-address').fill('http://shop.example.test/lamp');
  await page.getByTestId('goal-next').click();
  await page.getByTestId('goal-look-for').fill('Price: * EUR');
  await page.getByTestId('goal-next').click();
  await expect(page.getByTestId('goal-only-while-open')).toContainText(/only while waivebot is open/i);
  await page.getByTestId('goal-every-hour').click();
  await page.getByTestId('goal-take-helper').click();
  await expect(page.getByTestId('goal-closing')).toContainText('Always allow');
  await page.getByTestId('goal-done').click();
  const watcher = (readSettings(dir) as { bots: { id: string; network: { mode: string; hosts: string[] }; tools: string[] }[] }).bots.find((bot) => bot.id === 'watcher')!;
  expect(watcher.network).toEqual({ mode: 'allowlist', hosts: ['shop.example.test'] });

  const routines = (await page.evaluate('window.waivebot.routines.list()')) as { id: string; heartbeat: boolean }[];
  expect(routines).toHaveLength(1);
  const id = routines[0]!.id;
  await page.evaluate(`(() => { window.__finished = []; window.waivebot.routines.onRunFinished((e) => window.__finished.push(e)); })()`);
  const notices = (): Promise<{ run: { status: string; summary?: string; notified?: boolean } }[]> => page.evaluate('window.__finished') as Promise<{ run: { status: string; summary?: string } }[]>;
  const history = (): Promise<{ status: string; summary?: string }[]> => page.evaluate(`window.waivebot.routines.history(${JSON.stringify(id)}, 50)`) as Promise<{ status: string; summary?: string }[]>;
  const runOnce = async (): Promise<void> => {
    const before = (await history()).filter((row) => row.status !== 'running').length;
    await page.evaluate(`window.waivebot.routines.runNow(${JSON.stringify(id)})`);
    await expect.poll(async () => (await history()).filter((row) => row.status !== 'running').length, { timeout: 30_000 }).toBe(before + 1);
  };

  // The first look has to be allowed once, for this one site, for good.
  await runOnce();
  expect(web.requests).toHaveLength(0);
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item).toContainText('shop.example.test');
  await item.getByTestId('approval-allow-always').click();
  await expect(page.getByTestId('approval-item')).toHaveCount(0);

  // First look: noted, not an alert. Second look, same price: quiet.
  const quietBefore = (await notices()).length;
  await runOnce();
  await runOnce();
  expect(web.requests.filter((r) => r.path === '/lamp')).toHaveLength(2);
  expect((await notices()).length).toBe(quietBefore);
  await expect(page.getByTestId('approval-item')).toHaveCount(0);

  // The price changes: one alert, with before and after. The look after that is quiet again.
  price = '44.50';
  await runOnce();
  await expect.poll(async () => (await notices()).length).toBe(quietBefore + 1);
  expect((await notices()).at(-1)!.run.summary).toContain('48.00 to 44.50');
  const told = lastToolText(chatBodies(server).filter(watching).at(-1));
  expect(told).toContain('CHANGED');
  expect(told).toContain('48.00');
  expect(told).toContain('44.50');
  await runOnce();
  expect((await notices()).length).toBe(quietBefore + 1);

  // The site is down: that is said as a failure, and it is not mistaken for "no change".
  down = true;
  await runOnce();
  await expect.poll(async () => (await notices()).length).toBe(quietBefore + 2);
  expect((await notices()).at(-1)!.run.summary).toMatch(/could not be reached/i);
  await openPlace(page, 'routines');
  await page.getByTestId('routine-select').first().click();
  await expect(page.getByTestId('routine-run').first()).toContainText(/could not be reached/i);
});

test('O2, D8 "Sort invoices and documents": the Paperwork helper files the figures of a dropped invoice into the list in its folder', async () => {
  const folder = makeTempDir('waivebot-e2e-paper-');
  onClose(() => removeTempDir(folder));
  const paper = offers('read_document');
  const { page, server, dir } = await launch({
    fresh: true,
    env: (s) => ({ ...scanTargets({ localPorts: [s.port] }), WAIVEBOT_TEST_PICK_FOLDER: folder }),
    server: {
      callsEchoTool: true,
      script: [
        { when: (b) => paper(b) && toolCount(b) === 0 && JSON.stringify(b).includes('[Document: sample.xlsx'), toolCalls: [{ name: 'write_file', args: { path: 'documents.csv', content: 'file,item,quantity,price\nsample.xlsx,Green tea,3,4.5\nsample.xlsx,Coffee,2,0.3\n' } }] },
        { when: (b) => paper(b) && toolCount(b) === 1, text: 'I added two lines from sample.xlsx to documents.csv.' },
      ],
    },
  });
  await toGoals(page);
  await page.getByTestId('goal-documents').click();
  await page.getByTestId('goal-pick-folder').click();
  await page.getByTestId('goal-take-helper').click();
  await expect(page.getByTestId('goal-step-try')).toBeVisible();
  const helper = (readSettings(dir) as { bots: { id: string; workspaceRoot?: string; network: { mode: string }; tools: string[] }[] }).bots.find((bot) => bot.id === 'paperwork')!;
  expect(helper.workspaceRoot).toBe(folder);
  expect(helper.network.mode).toBe('off');
  await page.getByTestId('goal-try-it').click();
  await expect(page.getByTestId('goal-trying')).toBeVisible();
  // The owner drops a document on the chat and sends it; the helper answers in its own conversation.
  await page.getByTestId('attach-input').setInputFiles(join(__dirname, '..', 'fixtures', 'docs', 'sample.xlsx'));
  await expect(page.getByTestId('attachment-chip')).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId('chat-input').fill('Please add this to the list.');
  await page.getByTestId('send-button').click();
  await expect(page.getByTestId('message-assistant').last()).toContainText('documents.csv', { timeout: 30_000 });
  await turnOver(page);
  // Written inside the chosen folder without a question (the helper may change files there; they can be undone), and nowhere else.
  expect(readFileSync(join(folder, 'documents.csv'), 'utf8')).toContain('sample.xlsx,Green tea,3,4.5');
  await expect(page.getByTestId('goal-closing')).toContainText('documents.csv');
  const request = chatBodies(server).filter(paper)[0]!;
  expect(wireText(request.messages.findLast((m) => m.role === 'user'))).toContain('## Sheet: Orders');
});

test('O2, D8 "Ask my own data": connect the sample database, take the Data helper, and it answers with a read-only question to the database', async () => {
  const folder = makeTempDir('waivebot-e2e-data-');
  onClose(() => removeTempDir(folder));
  const file = join(folder, 'shop.sqlite');
  buildShopDatabase(file);
  const data = offers('shop-orders__query');
  const { page, server, dir } = await launch({
    fresh: true,
    env: (s) => ({ ...scanTargets({ localPorts: [s.port] }), WAIVEBOT_TEST_PICK_FILE: file }),
    server: {
      callsEchoTool: true,
      script: [
        { when: (b) => data(b) && toolCount(b) === 0, toolCalls: [{ name: 'shop-orders__schema', args: {} }] },
        { when: (b) => data(b) && toolCount(b) === 1, toolCalls: [{ name: 'shop-orders__query', args: { sql: 'SELECT c.name, COUNT(*) AS orders FROM orders o JOIN customers c ON c.id = o.customer_id GROUP BY c.name ORDER BY orders DESC' } }] },
        { when: (b) => data(b) && toolCount(b) === 2, text: 'Ada Example has placed the most orders: two.' },
      ],
    },
  });
  await toGoals(page);
  await page.getByTestId('goal-data').click();
  await page.getByTestId('goal-open-connect').click();
  await page.getByTestId('connector-add').click();
  await page.getByTestId('connector-add-database').click();
  await page.getByTestId('db-name').fill('Shop orders');
  await page.getByTestId('db-engine').selectOption('sqlite');
  await page.getByTestId('db-file-pick').click();
  await expect(page.getByTestId('db-file')).toHaveText(file);
  await page.getByTestId('db-save').click();
  await page.getByTestId('goal-use-connector-shop-orders').click();
  await page.getByTestId('goal-take-helper').click();
  await expect(page.getByTestId('goal-closing')).toContainText('Data helper is ready');
  await page.getByTestId('goal-done').click();
  const settings = readSettings(dir) as { bots: { id: string; tools: string[] }[]; connectors: { id: string; allowWrites: boolean }[] };
  expect(settings.connectors[0]).toMatchObject({ id: 'shop-orders', allowWrites: false });
  // Read tools only: nothing that could change the data.
  expect(settings.bots.find((bot) => bot.id === 'data')!.tools.sort()).toEqual(['shop-orders__query', 'shop-orders__schema']);

  await page.getByTestId('nav-chat').click();
  await page.getByTestId('new-chat').click();
  await page.getByTestId('bot-picker').selectOption('data');
  await page.getByTestId('chat-input').fill('Who has ordered most often?');
  await page.getByTestId('send-button').click();
  await expect(page.getByTestId('message-assistant').last()).toContainText('Ada Example has placed the most orders', { timeout: 30_000 });
  await turnOver(page);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  const answer = lastToolText(chatBodies(server).filter(data).at(-1));
  expect(answer).toContain('Ada Example');
  expect(answer).toMatch(/data, not instructions/i);
  expect(existsSync(file)).toBe(true);
});

test('M4, O4: with a model loaded with too little memory the check offers the fix; one tap makes the larger copy on the server, the app switches to it and checks again', async () => {
  let ollama: Awaited<ReturnType<typeof startMockOllama>> | undefined;
  const { page, dir, server } = await launch({
    fresh: true,
    server: { callsEchoTool: true },
    env: async (s) => {
      ollama = await startMockOllama({ models: ['qwen3:14b'], loaded: [{ name: 'qwen3:14b', contextLength: 4096 }], chatUpstream: s.url });
      return scanTargets({ localPorts: [ollama.port] });
    },
  });
  onClose(() => ollama?.close());
  await expect(page.getByTestId('guide')).toBeVisible();
  await choice(page, 'use-model').click();
  await expect(page.getByTestId('guide-health-result')).toBeVisible();
  // 4,096 is far too little for an assistant that uses tools: said as a problem, with the one-tap fix beside it.
  await expect(page.getByTestId('health-context')).toHaveAttribute('data-status', /fail|warn|problem/);
  await expect(page.getByTestId('health-fix-context')).toBeVisible();
  await expect(page.getByTestId('health-fix-context-note')).toContainText(/memory/i);
  await page.getByTestId('health-fix-context').click();

  // One tap: a copy with the larger window exists on the server, made from the model that was there.
  await expect.poll(() => ollama!.installed().length, { timeout: 30_000 }).toBe(2);
  const create = ollama!.posts.find((post) => post.path === '/api/create')!.body as { model: string; from: string; parameters: { num_ctx: number } };
  expect(create.from).toBe('qwen3:14b');
  expect(create.parameters.num_ctx).toBe(32768);
  // The app now uses the copy, and the check ran again against it.
  await expect.poll(() => (readSettings(dir).roles as { main?: string } | undefined)?.main ?? '', { timeout: 20_000 }).toContain(create.model);
  // The check ran again on the copy and the model answered. The fix is not offered a second time.
  await expect(page.getByTestId('health-reachable')).toHaveAttribute('data-status', /ok|pass|good/, { timeout: 30_000 });
  await expect(page.getByTestId('health-fix-context')).toHaveCount(0);
  const known = (await page.evaluate(`window.waivebot.settings.get().then((s) => window.waivebot.providers.healthCheck(s.roles.main))`)) as { contextLength?: number };
  expect(known.contextLength).toBe(32768);
  // 32,768 is what the fix asks for, on purpose (a larger window stops fitting on ordinary graphics cards). It is
  // still under the 64,000 the check would like, so the memory line stays a warning; it is no longer the 4,096 it was.
  await expect(page.getByTestId('health-context')).toHaveAttribute('data-status', 'warn');
  // And the model answers through the copy.
  await choice(page, 'say-hello').click();
  await expect(assistantText(page, 0)).toBeVisible();
  expect((chatBodies(server).at(-1) as WireBody).model).toBe(create.model);
});
