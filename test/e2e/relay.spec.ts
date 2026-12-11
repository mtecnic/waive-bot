import { expect, test } from '@playwright/test';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { b64u, generateDeviceKeys, signDetached } from '../../src/main/relay/crypto';
import { sealEnvelope } from '../../src/main/relay/protocol';
import { startMockRelay } from '../fixtures/mockRelay';
import { closeCurrent, launch, onClose } from './harness';
import { auditLines, openPlace, send, turnOver, waitForPicker } from './helpers';
import { launchWithMail, rawMail, signIn, startMailWorld, waitForMail } from './mailWorld';

// A MOCK RELAY ON THIS COMPUTER ONLY (test/fixtures/mockRelay.ts, through WAIVEBOT_TEST_RELAY). No relay service
// exists; the wire format has only ever met this mock, and nothing here was reviewed by a cryptographer.

test.afterEach(closeCurrent);

const POWER_UI = { ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } };
const issuer = generateDeviceKeys();
const LICENCE_KEY = Buffer.from(issuer.signPublic).toString('hex');
function licence(): string {
  const body = b64u(Buffer.from(JSON.stringify({ v: 1, tier: 'pro', licenceId: 'lic-e2e', issuedAt: '2026-11-01T00:00:00.000Z' }), 'utf8'));
  return `wbl1.${body}.${b64u(signDetached(issuer.signPrivate, Buffer.from(`wbl1.${body}`, 'utf8')))}`;
}

/** The mock stands in for a build whose relay can pass on mail hints and webhooks. Answers to approvals cannot be named here at all. */
const relayEnv = (url: string): Record<string, string> => ({ WAIVEBOT_TEST_RELAY: JSON.stringify({ url, licenceKeys: [LICENCE_KEY], features: { mailPush: true, inboundWebhooks: true } }) });

interface Diagnostics {
  dropped: Record<string, number>;
  handled: Record<string, number>;
}

const relayLines = (dir: string): Record<string, unknown>[] => auditLines(dir).filter((line) => line['kind'] === 'relay');

test('Pro relay groundwork: pairing shows six digits and stores the device only after the owner confirms; a hint from it starts a mail check; a relayed webhook is judged by its own signature; an answer to an approval is written down and changes nothing; strangers and replays are dropped', async () => {
  const relay = await startMockRelay();
  onClose(() => relay.close());
  const world = await startMailWorld();
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'First', text: 'Hello.' }) }, false);
  const { app, page, dir, workspaceDir } = await launchWithMail(world, {
    env: relayEnv(relay.url),
    // Mail is otherwise looked at every ten minutes here, so a check soon after a hint is the hint's doing.
    hostOverrides: { mailPollMs: 600_000, schedulerTickMs: 100 },
    bot: { preset: 'ask' },
    settings: { ...POWER_UI, webhooks: { enabled: true, port: 0 } },
    server: { script: [{ toolCalls: [{ name: 'write_file', args: { path: 'note.txt', content: 'written after a yes' } }] }, { text: 'It was not written.' }, { text: 'The other app wrote to us.', repeat: 5 }] },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const mailboxId = await signIn(page, 'gmail');
  await waitForMail(page, mailboxId, 1);
  const diagnostics = (): Promise<Diagnostics> => app.evaluate(() => (globalThis as unknown as { __waivebotRelay: { diagnostics(): Diagnostics } }).__waivebotRelay.diagnostics());

  // ----- Pairing ---------------------------------------------------------------------------------------------
  await page.getByTestId('nav-power').click();
  await expect(page.getByTestId('relay-panel')).toBeVisible();
  await page.getByTestId('relay-licence').fill(licence());
  await page.getByTestId('relay-licence-save').click();
  // Each box is saved as a setting before it shows as ticked.
  await page.getByTestId('relay-enable').click();
  await expect(page.getByTestId('relay-enable')).toBeChecked();
  await expect(page.getByTestId('relay-status')).toHaveAttribute('data-state', 'online', { timeout: 10_000 });
  for (const feature of ['mailPush', 'inboundWebhooks']) {
    await page.getByTestId(`relay-feature-${feature}`).click();
    await expect(page.getByTestId(`relay-feature-${feature}`)).toBeChecked();
  }
  // Answering approvals from another device can be ticked and stays inactive: this version has no such thing.
  await page.getByTestId('relay-feature-remoteApprovals').click();
  await expect(page.getByTestId('relay-feature-remoteApprovals')).toBeChecked();
  await expect(page.locator('.relay-features li').filter({ has: page.getByTestId('relay-feature-remoteApprovals') })).toContainText('not active');
  expect(((await page.evaluate('window.waivebot.relay.status()')) as { features: Record<string, boolean> }).features).toEqual({ push: false, mailPush: true, inboundWebhooks: true, remoteApprovals: false });
  await page.getByTestId('relay-pair').click();
  const code = (await page.getByTestId('relay-code').textContent()) ?? '';
  await expect(page.getByTestId('relay-sas')).toHaveCount(0);
  relay.phone.join(code, 'Ana phone');
  await expect(page.getByTestId('relay-sas')).toHaveText(/^\d{6}$/);
  expect(await page.getByTestId('relay-sas').textContent()).toBe(relay.phone.sas());
  // Shown, compared, but not confirmed yet: nothing is stored and the device is not listed.
  await expect(page.getByTestId('relay-peer')).toHaveCount(0);
  const vaultNames = (): string[] => (existsSync(join(dir, 'vault.json')) ? Object.keys(JSON.parse(readFileSync(join(dir, 'vault.json'), 'utf8')) as Record<string, unknown>) : []);
  expect(vaultNames().filter((name) => name.startsWith('relay:peer'))).toEqual([]);
  await page.getByTestId('relay-confirm').click();
  await expect(page.getByTestId('relay-peer')).toHaveCount(1);
  await expect(page.getByTestId('relay-peer')).toContainText('Ana phone');
  await relay.waitFor(() => relay.phone.paired());
  expect(vaultNames().filter((name) => name.startsWith('relay:peer'))).toHaveLength(1);
  // The relay only ever carried sealed payloads: no device name and no mailbox in what passed through it.
  expect(JSON.stringify(relay.frames)).not.toContain('Ana phone');

  // ----- A message from a key that was never paired, and a replay --------------------------------------------
  const computer = relay.hellos[0] ?? '';
  const stranger = relay.otherPhone();
  relay.deliver(sealEnvelope({ secret: randomBytes(32), from: stranger.id, to: computer, kind: 'mail-hint', payload: { mailboxId }, seq: 1, now: new Date() }));
  world.google.addMessage({ id: 'g2', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Second', text: 'Hello again.' }) });
  const mailCalls = (): number => world.google.requestsTo(/\/messages|\/history/).length;
  const quiet = mailCalls();

  // ----- An answer to an approval from the paired device ----------------------------------------------------
  await openPlace(page, 'chat');
  await send(page, 'Write the note.');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await openPlace(page, 'approvals');
  const approvalId = (await page.getByTestId('approval-item').first().getAttribute('data-approval-id')) ?? '';
  expect(approvalId.length).toBeGreaterThan(4);
  relay.phone.send('approval-answer', { requestId: approvalId.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 96), decision: 'approve' });
  await expect.poll(() => relayLines(dir).filter((line) => line['action'] === 'approval-answer').length, { timeout: 10_000 }).toBe(1);
  expect(relayLines(dir).find((line) => line['action'] === 'approval-answer')).toMatchObject({ status: 'received-not-applied' });
  // The stranger's message was counted as from nobody we know, and started no mail check.
  expect((await diagnostics()).dropped).toEqual({ unpaired: 1 });
  expect(mailCalls()).toBe(quiet);
  // The approval is exactly where it was: still waiting, nothing written, no standing permission.
  await expect(page.getByTestId('approval-item')).toHaveCount(1);
  await expect(page.getByTestId('approval-item').first()).toHaveAttribute('data-approval-state', 'pending');
  expect(existsSync(join(workspaceDir, 'note.txt'))).toBe(false);
  expect(await page.evaluate('window.waivebot.approvals.grants()')).toEqual([]);
  await page.getByTestId('approval-item').first().getByTestId('approval-deny').click();
  await openPlace(page, 'chat');
  await turnOver(page);
  expect(existsSync(join(workspaceDir, 'note.txt'))).toBe(false);

  // ----- A hint from the paired device, then the same message again -----------------------------------------
  const hint = relay.phone.send('mail-hint', { mailboxId });
  await waitForMail(page, mailboxId, 2);
  const afterHint = mailCalls();
  expect(afterHint).toBeGreaterThan(quiet);
  relay.deliver(hint);
  // A hint for a mailbox that does not exist names nothing the app will act on.
  relay.phone.send('mail-hint', { mailboxId: 'no-such-mailbox' });

  // ----- A relayed webhook --------------------------------------------------------------------------------
  const SECRET = 'relay-e2e-webhook-secret-0123456789';
  await page.evaluate(
    `(async () => { await window.waivebot.webhooks.setSecret('orders-in', ${JSON.stringify(SECRET)}); await window.waivebot.routines.save(${JSON.stringify({ id: 'orders-in', name: 'Orders in', enabled: true, botId: 'assistant', rateCap: { maxRuns: 6, perMs: 3_600_000 }, tokenBudget: 200_000, heartbeat: false, trigger: { kind: 'webhook', hookId: 'orders-hook-0001' }, prompt: 'Say what the other app sent.' })}); })()`,
  );
  const history = (): Promise<{ status: string }[]> => page.evaluate(`window.waivebot.routines.history('orders-in', 20)`) as Promise<{ status: string }[]>;
  const body = JSON.stringify({ order: 17 });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signed = `sha256=${createHmac('sha256', SECRET).update(`${timestamp}.${body}`).digest('hex')}`;
  const relayed = (signature: string): void => {
    relay.phone.send('webhook', { hookId: 'orders-hook-0001', headers: { 'x-waivebot-timestamp': timestamp, 'x-waivebot-signature': signature }, body: b64u(Buffer.from(body, 'utf8')) });
  };
  // A wrong signature starts nothing, however it arrived: the relay vouches for nothing.
  relayed(`sha256=${'0'.repeat(64)}`);
  await expect.poll(() => auditLines(dir).filter((line) => line['kind'] === 'webhook' && line['status'] !== 'accepted' && line['status'] !== 'ok').length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
  expect(await history()).toEqual([]);
  // The replayed hint and the hint for an unknown mailbox were dropped for what they were and started no mail check.
  expect((await diagnostics()).dropped).toMatchObject({ unpaired: 1, replay: 1, 'unknown-mailbox': 1 });
  expect((await diagnostics()).handled).toMatchObject({ 'mail-hint': 1, 'approval-answer-not-applied': 1, 'webhook-refused': 1 });
  expect(mailCalls()).toBe(afterHint);
  // The same request with the routine's own signature starts exactly one run.
  relayed(signed);
  await expect.poll(async () => (await history()).filter((run) => run.status !== 'running').length, { timeout: 20_000 }).toBe(1);
  expect(JSON.stringify(auditLines(dir))).not.toContain(SECRET);

  // Unpairing forgets the device and its key.
  await page.getByTestId('nav-power').click();
  await page.getByTestId('relay-unpair').click();
  await expect(page.getByTestId('relay-peer')).toHaveCount(0);
  await expect.poll(() => vaultNames().filter((name) => name.startsWith('relay:peer'))).toEqual([]);
});

test('Pro relay groundwork: with the shipped switches a paired device\'s hint starts nothing, even with a licence and every box ticked', async () => {
  const relay = await startMockRelay();
  onClose(() => relay.close());
  const world = await startMailWorld();
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'First', text: 'Hello.' }) }, false);
  const { app, page, dir } = await launchWithMail(world, {
    // No `features`: the client runs on the build's own switches, which are all off.
    env: { WAIVEBOT_TEST_RELAY: JSON.stringify({ url: relay.url, licenceKeys: [LICENCE_KEY] }) },
    hostOverrides: { mailPollMs: 600_000 },
    settings: { ...POWER_UI, relay: { enabled: true, features: { push: true, mailPush: true, inboundWebhooks: true, remoteApprovals: true } } },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const mailboxId = await signIn(page, 'gmail');
  await waitForMail(page, mailboxId, 1);
  expect(((await page.evaluate(`window.waivebot.relay.setLicence(${JSON.stringify(licence())})`)) as { tier: string }).tier).toBe('pro');
  const status = (await page.evaluate('window.waivebot.relay.status()')) as { features: Record<string, boolean> };
  expect(status.features).toEqual({ push: false, mailPush: false, inboundWebhooks: false, remoteApprovals: false });
  await page.getByTestId('nav-power').click();
  await expect(page.getByTestId('relay-status')).toHaveAttribute('data-state', 'online', { timeout: 10_000 });
  await page.getByTestId('relay-pair').click();
  relay.phone.join((await page.getByTestId('relay-code').textContent()) ?? '');
  await expect(page.getByTestId('relay-sas')).toHaveText(/^\d{6}$/);
  await page.getByTestId('relay-confirm').click();
  await relay.waitFor(() => relay.phone.paired());

  world.google.addMessage({ id: 'g2', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Second', text: 'Hello again.' }) });
  const before = world.google.requestsTo(/\/messages|\/history/).length;
  relay.phone.send('mail-hint', { mailboxId });
  // An answer to an approval is the next message: once its line is written, the hint before it has been dealt with.
  relay.phone.send('approval-answer', { requestId: 'req-1', decision: 'approve' });
  await expect.poll(() => relayLines(dir).filter((line) => line['action'] === 'approval-answer').length, { timeout: 10_000 }).toBe(1);
  expect(world.google.requestsTo(/\/messages|\/history/).length).toBe(before);
  const seen = await app.evaluate(() => (globalThis as unknown as { __waivebotRelay: { diagnostics(): Diagnostics } }).__waivebotRelay.diagnostics());
  expect(seen.dropped).toEqual({ 'feature-off': 1 });
});

test('Pro relay groundwork: without the test relay the panel says the service does not exist yet, and nothing connects', async () => {
  const relay = await startMockRelay();
  onClose(() => relay.close());
  // The owner's settings ask for everything; there is still no address to connect to.
  const { page, dir } = await launch({ settings: { ...POWER_UI, relay: { enabled: true, features: { push: true, mailPush: true, inboundWebhooks: true, remoteApprovals: true } } } });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-power').click();
  await expect(page.getByTestId('relay-unavailable')).toContainText('There is no relay service yet');
  await expect(page.getByTestId('relay-status')).toHaveAttribute('data-state', 'unavailable');
  for (const id of ['relay-pair', 'relay-enable', 'relay-licence']) await expect(page.getByTestId(id)).toHaveCount(0);
  expect(await page.evaluate('window.waivebot.relay.startPairing()')).toMatchObject({ ok: false });
  expect(relay.connections()).toBe(0);
  expect(existsSync(join(dir, 'relay'))).toBe(false);
});
