import { expect, test } from '@playwright/test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { startMockLlmServer } from '../fixtures/mockLlmServer';
import { plantedPrograms } from '../fixtures/plantedPrograms';
import { closeCurrent, launch, onClose } from './harness';
import { assistantText, BRIDGE_MEMBERS, chatRequests, send } from './helpers';

import { deflateSync } from 'node:zlib';
import { shopConnectorFor, startMockApi } from '../fixtures/mockApi';
import { MOCK_CLIENT_ID } from '../fixtures/mockOAuth';
import { startMockPostgres } from '../fixtures/mockPostgres';
import { startMockSsh } from '../fixtures/mockSsh';
import { auditLines, transcriptRecords, transcriptText, turnOver } from './helpers';
import { IMAP_PASSWORD, IMAP_USER, READER_REPLY, connectImap, everyFile, grantMail, hasTools, isReader, mailLaunchOptions, rawMail, signIn, startImapWorld, startMailWorld, waitForMail } from './mailWorld';
import { makeTempDir, removeTempDir } from '../fixtures/platform';

/** Made-up secrets, each unlike anything else the app writes, so a search for them proves something. */
const CANARY = { clientSecret: 'canary-client-secret-5f1e9a', connectorKey: 'canary-connector-key-83b2d7', dbPassword: 'canary-db-password-c41f06' };

function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** A real PNG with a colour gradient, large enough that the app has to scale it. */
function makeGradientPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x += 1) {
      row[1 + x * 3] = (x * 255) / width;
      row[2 + x * 3] = (y * 255) / height;
      row[3 + x * 3] = 128;
    }
    rows.push(row);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

test.afterEach(closeCurrent);

test('an existing profile opens on the normal chat, not the first-run guide', async () => {
  const { page } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  await expect(page.getByTestId('guide')).toHaveCount(0);
  await expect(page.getByTestId('empty-state')).toHaveCount(0);
  const status = await page.evaluate('window.waivebot.settings.get().then((s) => s.onboarding.status)');
  expect(status).toBe('done');
});

test('a new profile opens on the guide, and skipping it leaves a working app', async () => {
  const { page, dir } = await launch({ fresh: true });
  await expect(page.getByTestId('guide')).toBeVisible();
  await expect(page.getByTestId('empty-state')).toHaveCount(0);
  // Nothing is blocked while the guide is up.
  await expect(page.getByTestId('open-settings')).toBeEnabled();

  await page.getByTestId('guide-skip').click();
  await expect(page.getByTestId('guide')).toHaveCount(0);
  await expect(page.getByTestId('empty-state')).toBeVisible();
  const saved = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { onboarding: { status: string } };
  expect(saved.onboarding.status).toBe('skipped');
});

test('only allowlisted https pages can be opened in the browser', async () => {
  const { app, page } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  // Record instead of opening: the test machine has no browser to hand the URL to.
  await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as unknown as { __opened: string[] }).__opened = opened;
    shell.openExternal = (url: string) => {
      opened.push(url);
      return Promise.resolve();
    };
  });

  const results = (await page.evaluate(`Promise.all([
    'https://discord.com/developers/applications',
    'https://platform.openai.com/api-keys',
    'http://discord.com/developers/applications',
    'https://discord.com.evil.example/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    42,
  ].map((url) => window.waivebot.app.openExternal(url)))`)) as boolean[];
  expect(results).toEqual([true, true, false, false, false, false, false]);

  const opened = await app.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened);
  expect(opened).toEqual(['https://discord.com/developers/applications', 'https://platform.openai.com/api-keys']);
});

test('a page is opened with the owner’s xdg-open, not with a file of that name in a bot’s folder that comes first on PATH', async () => {
  test.skip(process.platform !== 'linux', 'only there is the program that opens a page looked for on PATH');
  const [workspaceDir, tools] = [makeTempDir('waivebot-ws-'), makeTempDir('waivebot-tools-')];
  onClose(() => [workspaceDir, tools].forEach(removeTempDir));
  const planted = plantedPrograms(join(tools, 'started.txt'));
  const ofBot = join(workspaceDir, 'node_modules', '.bin');
  planted.plant(ofBot, 'xdg-open');
  const owners = planted.plant(tools, 'xdg-open');
  const { page } = await launch({ workspaceDir, opensPages: true, env: { PATH: [ofBot, tools, process.env['PATH'] ?? ''].join(delimiter) } });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  expect(await page.evaluate(`window.waivebot.app.openExternal('https://discord.com/developers/applications')`)).toBe(true);
  await expect.poll(() => planted.started()).toEqual([owners]);
});

test('system info, the network scan, the health check and Discord status answer through the bridge', async () => {
  const { page } = await launch({
    env: { WAIVEBOT_TEST_SCAN_TARGETS: JSON.stringify({ subnets: [], extraHosts: [], ports: [] }) },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();

  const info = (await page.evaluate('window.waivebot.app.systemInfo()')) as Record<string, unknown>;
  expect(typeof info.platform).toBe('string');
  expect(typeof info.arch).toBe('string');
  expect(info.totalMemoryGb).toBeGreaterThan(0);
  expect(Array.isArray(info.gpuNames)).toBe(true);

  const scan = (await page.evaluate(`(async () => {
    const progress = [];
    const off = window.waivebot.providers.onScanProgress((p) => progress.push(p));
    const runtimes = await window.waivebot.providers.scanNetwork();
    // Progress is pushed on a different channel from the result: wait for its last word, not for a length of time.
    for (const deadline = Date.now() + 10000; progress.at(-1)?.phase !== 'done' && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 20));
    off();
    return { runtimes, progress };
  })()`)) as { runtimes: unknown[]; progress: { phase: string }[] };
  expect(Array.isArray(scan.runtimes)).toBe(true);
  expect(scan.progress.at(-1)?.phase).toBe('done');

  // Servers remembered from an earlier look are re-checked on request, and can be forgotten.
  expect(await page.evaluate('window.waivebot.providers.revalidate()')).toEqual([]);
  expect(await page.evaluate('window.waivebot.providers.forgetScan()')).toBeUndefined();

  const report = (await page.evaluate(`window.waivebot.providers.healthCheck('mock/mock-model')`)) as {
    problems: unknown[];
  };
  expect(Array.isArray(report.problems)).toBe(true);
  const gone = (await page.evaluate(`window.waivebot.providers.healthCheck('removed/model')`)) as {
    ok: boolean;
    problems: { code: string; fix?: string }[];
  };
  expect(gone.ok).toBe(false);
  expect(gone.problems[0]?.fix).toBeTruthy();

  const discord = (await page.evaluate(`(async () => ({
    status: await window.waivebot.discord.status(),
    hasToken: await window.waivebot.discord.hasToken(),
    junk: await window.waivebot.discord.checkToken('nope'),
  }))()`)) as { status: { state: string }; hasToken: boolean; junk: { ok: boolean; error?: string } };
  expect(discord.status.state).toBe('off');
  expect(discord.hasToken).toBe(false);
  expect(discord.junk.ok).toBe(false);
  expect(discord.junk.error).toContain('bot token');
});

test('the Discord token cannot be reached through the provider key calls', async () => {
  const { page } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const result = (await page.evaluate(`(async () => {
    const w = window.waivebot;
    const out = {};
    for (const key of ['integration:discord', 'discord']) {
      try { out['has ' + key] = await w.vault.hasSecret(key); } catch { out['has ' + key] = 'refused'; }
    }
    try { await w.vault.setSecret('integration:discord', 'planted'); out.set = 'accepted'; } catch { out.set = 'refused'; }
    try { await w.vault.deleteSecret('integration:discord'); out.del = 'accepted'; } catch { out.del = 'refused'; }
    return out;
  })()`)) as Record<string, unknown>;
  expect(result).toEqual({ 'has integration:discord': 'refused', 'has discord': false, set: 'refused', del: 'refused' });
});

test('the bridge exposes exactly the documented members and nothing of Electron or Node', async () => {
  const { page } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const shape = (await page.evaluate(`Object.fromEntries(
    Object.entries(window.waivebot).map(([group, members]) => [
      group,
      Object.entries(members).map(([name, value]) => (typeof value === 'function' ? name : name + ':' + typeof value)).sort(),
    ]),
  )`)) as Record<string, string[]>;
  expect(shape).toEqual(BRIDGE_MEMBERS);

  const leaks = (await page.evaluate(`({
    require: typeof require,
    process: typeof process,
    ipcRenderer: typeof ipcRenderer,
    electron: typeof window.electron,
    module: typeof module,
  })`)) as Record<string, string>;
  expect(leaks).toEqual({
    require: 'undefined',
    process: 'undefined',
    ipcRenderer: 'undefined',
    electron: 'undefined',
    module: 'undefined',
  });
});

test('every new channel refuses a malformed payload', async () => {
  const { page } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  // One call per channel, each with something the schema must not let through.
  const outcomes = (await page.evaluate(`(async () => {
    const w = window.waivebot;
    const long = 'x'.repeat(2049);
    const calls = {
      'sessions.read': () => w.sessions.read('../escape'),
      'sessions.remove': () => w.sessions.remove(''),
      'approvals.decide': () => w.approvals.decide('some-id', { decision: 'maybe' }),
      'approvals.revokeGrant': () => w.approvals.revokeGrant(42),
      'approvals.revokeLearned': () => w.approvals.revokeLearned(42),
      // The one word that may go with an allow is one of two; anything else is refused whole, never read as a plain yes.
      'approvals.decide (learn)': () => w.approvals.decide('some-id', { decision: 'allow', learn: 'everything' }),
      'audit.list': () => w.audit.list({ limit: 9999 }),
      'botSecrets.set': () => w.botSecrets.set('assistant', 'crm', 'http://insecure.example', 'value'),
      'botSecrets.has': () => w.botSecrets.has('Bad Bot', 'crm'),
      'botSecrets.remove': () => w.botSecrets.remove('assistant', 'Bad Name'),
      'backup.make': () => w.backup.make({ password: 'short', botFiles: false }),
      'backup.make (no answer about the files)': () => w.backup.make({ password: 'a long enough password' }),
      'backup.open': () => w.backup.open({ password: '' }),
      // What is put in place is named by the number the app gave it, never by a path.
      'backup.apply': () => w.backup.apply({ id: '../0123456789abcd', accept: [] }),
      'backup.apply (a path as a place)': () => w.backup.apply({ id: '0123456789abcdef', accept: ['/etc'] }),
      'memory.list': () => w.memory.list('../escape'),
      'memory.read': () => w.memory.read('shared', '../../vault.json'),
      'memory.write': () => w.memory.write('shared', 'MEMORY.md', 42),
      'memory.reset': () => w.memory.reset(''),
      'memory.exportTo': () => w.memory.exportTo('Bad Scope'),
      'memory.search': () => w.memory.search('shared', ''),
      'memory.applyProposal': () => w.memory.applyProposal('', []),
      'memory.rejectProposal': () => w.memory.rejectProposal({}),
      // The model for finding by meaning is a setting: what the page saves for it is checked like the rest.
      'settings.set (memory model)': async () => { const s = await w.settings.get(); await w.settings.set({ ...s, roles: { ...s.roles, memory: 'no-slash' } }); },
      'settings.set (memory model, no text)': async () => { const s = await w.settings.get(); await w.settings.set({ ...s, roles: { ...s.roles, memory: { url: 'http://127.0.0.1:1' } } }); },
      'routines.save': () => w.routines.save({ id: 'r1', prompt: '' }),
      'routines.remove': () => w.routines.remove(''),
      'routines.history': () => w.routines.history('r1', 0),
      'routines.runNow': () => w.routines.runNow(null),
      'reminders.done': () => w.reminders.done(''),
      'reminders.later': () => w.reminders.later('r1', 0),
      'reminders.setToDiscord': () => w.reminders.setToDiscord('yes'),
      'reminders.setToTelegram': () => w.reminders.setToTelegram('yes'),
      'runs.stop': () => w.runs.stop(''),
      'files.recentlyDeleted': () => w.files.recentlyDeleted('Bad Bot'),
      'files.restoreDeleted': () => w.files.restoreDeleted('assistant', ''),
      'files.taskChanges': () => w.files.taskChanges(''),
      'files.undoTask': () => w.files.undoTask(5),
      'providers.identify': () => w.providers.identify(long),
      'app.pickFolder': () => w.app.pickFolder('anywhere'),
      'app.botFolder': () => w.app.botFolder({ botId: 'Bad Bot' }),
      'providers.contextFixOffer': () => w.providers.contextFixOffer('no-slash'),
      'providers.applyContextFix': () => w.providers.applyContextFix(7),
      // Only a row of the app's own list can be asked for: no model by its name, and nothing beside the row.
      'providers.startModelDownload': () => w.providers.startModelDownload({ offerId: 'qwen3.5:9b' }),
      'providers.startModelDownload (address)': () => w.providers.startModelDownload({ offerId: 'qwen3.5-9b', rootUrl: 'http://127.0.0.1:1' }),
      'mail.connectOAuth': () => w.mail.connectOAuth({ provider: 'yahoo', features: { organise: false, send: false, calendar: false } }),
      'mail.setOAuthClient': () => w.mail.setOAuthClient('gmail', 42),
      'mail.hasOAuthClientSecret': () => w.mail.hasOAuthClientSecret('yahoo'),
      'mail.disconnect': () => w.mail.disconnect('Bad Id', { purge: 'yes' }),
      'mail.saveDav': () => w.mail.saveDav({ mailboxId: 'inbox', calendars: 'all', addressBooks: [] }),
      'mail.removeDav': () => w.mail.removeDav('Bad Id'),
      'mail.syncNow': () => w.mail.syncNow('../escape'),
      'mail.purge': () => w.mail.purge(''),
      'mail.listMessages': () => w.mail.listMessages({ mailboxId: 'inbox', limit: 9999 }),
      'mail.readMessage': () => w.mail.readMessage('inbox', ''),
      'mail.saveDraft': () => w.mail.saveDraft({ mailboxId: 'inbox', to: ['not an address'], subject: 's', text: 't' }),
      'mail.discardDraft': () => w.mail.discardDraft('../escape'),
      'mail.requestSend': () => w.mail.requestSend(''),
      'mail.previewAttachment': () => w.mail.previewAttachment('inbox', 'm1', ''),
      'mail.releaseAttachment': () => w.mail.releaseAttachment('inbox', 'm1', 'a1', 'Bad Bot'),
      'attachments.extract': () => w.attachments.extract('a.pdf', 'not bytes'),
      'attachments.preview': () => w.attachments.preview('', new Uint8Array([1])),
      'attachments.previewWorkspaceFile': () => w.attachments.previewWorkspaceFile('Bad Bot', 'a.pdf'),
      'attachments.prepareImage': () => w.attachments.prepareImage('a.png', new Uint8Array(0)),
      'connectors.setSecret': () => w.connectors.setSecret('crm', 'assistant', { apiKey: '' }),
      'connectors.hasSecret': () => w.connectors.hasSecret('Bad Id', 'assistant'),
      'connectors.removeSecret': () => w.connectors.removeSecret('crm', 'Bad Bot'),
      'connectors.connectOAuth': () => w.connectors.connectOAuth('a-connector-id-that-is-far-too-long', 'assistant'),
      'connectors.pickFile': () => w.connectors.pickFile('anything'),
      'connectors.importOpenApi': () => w.connectors.importOpenApi(''),
      'connectors.testCall': () => w.connectors.testCall({ connectorId: 'crm', botId: 'assistant', tool: '', args: {} }),
      'connectors.verify': () => w.connectors.verify('crm', ''),
      'connectors.dbSchema': () => w.connectors.dbSchema('', 'assistant'),
      'connectors.probeHostKey': () => w.connectors.probeHostKey('host name', 22),
      'runtime.install': () => w.runtime.install({ modelId: '', quant: 'q4' }),
      'traces.list': () => w.traces.list(0),
      'traces.read': () => w.traces.read('not-a-trace-id'),
      'fleet.startTask': () => w.fleet.startTask({ toBotId: 'Bad Bot', title: 't', prompt: 'x'.repeat(40) }),
      'fleet.stopTask': () => w.fleet.stopTask(''),
      'fleet.dismissInbox': () => w.fleet.dismissInbox(7),
      'gateway.checkToken': () => w.gateway.checkToken('whatsapp', { bot: 'x' }),
      'gateway.connect': () => w.gateway.connect('telegram', { bot: '' }),
      'gateway.reconnect': () => w.gateway.reconnect('whatsapp'),
      'gateway.disconnect': () => w.gateway.disconnect('slack', 'yes'),
      'gateway.hasToken': () => w.gateway.hasToken('whatsapp'),
      'gateway.approvePairing': () => w.gateway.approvePairing('telegram', 'ABCD-1234', 'owner'),
      'gateway.denyPairing': () => w.gateway.denyPairing('telegram', ''),
      'browser.show': () => w.browser.show('Bad Bot'),
      'browser.hide': () => w.browser.hide(''),
      'browser.close': () => w.browser.close(42),
      'search.test': () => w.search.test('Bad Id'),
      'serviceSecrets.set': () => w.serviceSecrets.set('search', 'brave', ''),
      'serviceSecrets.has': () => w.serviceSecrets.has('provider', 'brave'),
      'serviceSecrets.remove': () => w.serviceSecrets.remove('mcp', '../escape'),
      'mcp.reconnect': () => w.mcp.reconnect('Bad Id'),
      'plugins.install': () => w.plugins.install(''),
      'plugins.setEnabled': () => w.plugins.setEnabled('a-plugin', 'yes'),
      'plugins.remove': () => w.plugins.remove('Bad Name'),
      'skills.review': () => w.skills.review('../escape'),
      'skills.approve': () => w.skills.approve('Bad Name'),
      'skills.block': () => w.skills.block(''),
      'skills.remove': () => w.skills.remove(7),
      'skills.applyProposal': () => w.skills.applyProposal(''),
      'skills.rejectProposal': () => w.skills.rejectProposal({}),
      'trust.decide': () => w.trust.decide('/some/folder', 'not-a-digest', 'trust'),
      'trust.revoke': () => w.trust.revoke(''),
      'importer.preview': () => w.importer.preview('chatgpt'),
      'importer.apply': () => w.importer.apply({ previewId: 'p1', itemIds: 'all', importSecrets: false, botName: 'Helper' }),
      'importer.exportBot': () => w.importer.exportBot('Bad Bot'),
      'webhooks.newSecret': () => w.webhooks.newSecret(''),
      'webhooks.setSecret': () => w.webhooks.setSecret('routine-1', 'too-short'),
      'webhooks.hasSecret': () => w.webhooks.hasSecret('bad id with spaces'),
    };
    const out = {};
    for (const [name, call] of Object.entries(calls)) {
      try { await call(); out[name] = 'accepted'; } catch { out[name] = 'refused'; }
    }
    return out;
  })()`)) as Record<string, string>;
  expect(Object.values(outcomes).filter((v) => v !== 'refused')).toEqual([]);
  expect(Object.keys(outcomes)).toHaveLength(112);

  // Connecting a mailbox with bad details is answered, not thrown: the form shows the sentence.
  const imap = (await page.evaluate(`window.waivebot.mail.connectImap({ label: '', address: 'nobody', imap: {}, password: '', features: {} })`)) as { ok: boolean; code?: string };
  expect(imap).toMatchObject({ ok: false, code: 'invalid' });
  // So is an address for the calendar that cannot be used.
  const dav = (await page.evaluate(`window.waivebot.mail.checkDav({ mailboxId: 'inbox', calendarUrl: 'http://dav.shop.example/' })`)) as { ok: boolean; message: string };
  expect(dav.ok).toBe(false);
  expect(dav.message).toContain('https://');

  // Those that travel over the chat port are dropped by the agent host; the chat still works after them.
  await page.evaluate(`(() => {
    window.waivebot.chat.steer('no-such-turn', '');
    window.waivebot.chat.steer('', 'x');
    window.waivebot.chat.typing('../escape');
    window.waivebot.chat.typing({ sessionId: 'session', text: 'x' });
    window.waivebot.chat.setControls('../escape', { permissionMode: 'auto' });
    window.waivebot.chat.setControls('session', { permissionMode: 'everything' });
    // A group that is not an id, and a side chat of a conversation whose id could be a path.
    window.waivebot.chat.send({ turnId: 't-bad-1', sessionId: 'group-x', model: 'mock/mock-model', text: 'hi', groupId: 'Not An Id' });
    window.waivebot.chat.send({ turnId: 't-bad-2', sessionId: 'side-x', model: 'mock/mock-model', text: 'hi', sideOf: { sessionId: '../escape' } });
  })()`);
  await send(page, 'still here?');
  await expect(assistantText(page, 0)).toHaveText('You said: still here?');
});

test('the new calls answer through the bridge, and none of them returns a secret', async () => {
  const { page, server, dir } = await launch({ env: { WAIVEBOT_TEST_PICK_FOLDER: '/tmp/picked-by-the-test' } });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const answers = (await page.evaluate(`(async () => {
    const w = window.waivebot;
    return {
      approvals: await w.approvals.list(),
      grants: await w.approvals.grants(),
      audit: await w.audit.list({ limit: 10 }),
      verify: await w.audit.verify(),
      notices: await w.app.startupNotices(),
      picked: await w.app.pickFolder('workspace'),
      sessions: await w.sessions.list(),
      runs: await w.runs.list(),
      routines: await w.routines.list(),
      scheduler: await w.routines.status(),
      runner: await w.exec.status(),
      hasSecret: await w.botSecrets.has('assistant', 'crm'),
      memory: await w.memory.list('shared'),
      meaning: await w.memory.meaning(),
      meaningModels: await w.memory.meaningModels(),
      usage: await w.usage.summary(),
      settings: await w.settings.get(),
    };
  })()`)) as Record<string, unknown>;
  expect(answers.approvals).toEqual([]);
  expect(answers.grants).toEqual([]);
  expect(Array.isArray(answers.audit)).toBe(true);
  expect(answers.verify).toEqual({ ok: true });
  expect(answers.notices).toEqual([]);
  expect(answers.picked).toBe('/tmp/picked-by-the-test');
  expect(answers.sessions).toEqual([]);
  expect(answers.runs).toEqual([]);
  expect(answers.routines).toEqual([]);
  // The schedule's database opened inside the real agent-host process: SQLite is there in this Electron.
  expect(answers.scheduler).toEqual({ available: true, onlyWhileOpen: true });
  expect(existsSync(join(dir, 'scheduler', 'scheduler.sqlite'))).toBe(true);
  // What the command runner can really do is reported as it is; its shape is all this test knows.
  expect(typeof (answers.runner as { available: unknown }).available).toBe('boolean');
  expect(typeof (answers.runner as { note: unknown }).note).toBe('string');
  expect(answers.hasSecret).toBe(false);
  expect(Array.isArray(answers.memory)).toBe(true);
  // Finding by meaning is off until the owner picks a model.
  expect(answers.meaning).toEqual({ model: null, looked: false, lines: 0, ready: 0, leftOut: 0, skipped: 0, saved: true, trouble: null, passedOnBy: null });
  expect(answers.meaningModels).toEqual({ models: [], silent: [], ollamaHere: false });
  expect(answers.usage).toMatchObject({ byBot: {} });

  // The seeded version 1 file was upgraded on load and gained the roster and the limits.
  const settings = answers.settings as { version: number; bots: { id: string }[]; limits: { stepBudget: number } };
  expect(settings.version).toBe(8);
  expect(settings.bots.map((b) => b.id)).toEqual(['assistant']);
  expect(settings.limits.stepBudget).toBe(50);

  // A conversation appears in the list once it has happened, and can be read back and removed.
  await send(page, 'keep this');
  await expect(assistantText(page, 0)).toHaveText('You said: keep this');
  await expect
    .poll(async () => ((await page.evaluate('window.waivebot.sessions.list()')) as unknown[]).length)
    .toBe(1);
  const stored = (await page.evaluate(`(async () => {
    const [summary] = await window.waivebot.sessions.list();
    const view = await window.waivebot.sessions.read(summary.id);
    await window.waivebot.sessions.remove(summary.id);
    return { summary, view, after: await window.waivebot.sessions.list() };
  })()`)) as { summary: { title: string; kind: string }; view: { items: { type: string; text: string }[] }; after: unknown[] };
  expect(stored.summary).toMatchObject({ title: 'keep this', kind: 'chat' });
  const spoken = stored.view.items.filter((item) => item.type === 'user' || item.type === 'assistant');
  expect(spoken.map((item) => [item.type, item.text])).toEqual([
    ['user', 'keep this'],
    ['assistant', 'You said: keep this'],
  ]);
  expect(stored.after).toEqual([]);
  expect(chatRequests(server)).toHaveLength(1);
});

test('the mail, attachment and connector calls answer through the bridge, refuse in plain words what cannot be done, and return no credential', async () => {
  const dir = makeTempDir('waivebot-e2e-pick-');
  onClose(() => removeTempDir(dir));
  const keyFile = join(dir, 'id_test');
  writeFileSync(keyFile, 'NOT-A-REAL-KEY picked-file-text');
  const { page, dir: profile } = await launch({
    env: { WAIVEBOT_TEST_PICK_FILE: keyFile },
    settings: {
      connectors: [
        { kind: 'database', id: 'books', name: 'Books', engine: 'postgresql', host: 'db.example.test', database: 'books', username: 'reader' },
        { kind: 'http-api', id: 'crm', name: 'CRM', baseUrl: 'https://crm.example.test', auth: { type: 'bearer' }, operations: [{ name: 'list_customers', description: 'Lists customers.', method: 'GET', path: '/customers', access: 'read' }] },
      ],
    },
    bot: { tools: ['read_file', 'books__query', 'crm__list_customers'] },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const SECRETS = ['db-pass-93f1c0', 'bearer-7d2a55e1', 'client-secret-41bb'];
  const answers = (await page.evaluate(`(async () => {
    const w = window.waivebot;
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const out = {};
    out.status = await w.mail.status();
    out.drafts = await w.mail.listDrafts();
    out.oauth = await w.mail.connectOAuth({ provider: 'gmail', features: { organise: false, send: false, calendar: false } });
    await w.mail.setOAuthClient('gmail', 'client-id-for-the-test', 'client-secret-41bb');
    out.hasClientSecret = await w.mail.hasOAuthClientSecret('gmail');
    // With a client id the sign-in really waits for the browser; the owner's Cancel ends it.
    const waiting = w.mail.connectOAuth({ provider: 'gmail', features: { organise: false, send: false, calendar: false } });
    out.busy = await w.mail.connectOAuth({ provider: 'gmail', features: { organise: false, send: false, calendar: false } });
    out.cancel = await w.mail.cancelOAuth();
    out.oauthWithClient = await waiting;
    out.imap = await w.mail.connectImap({
      label: 'Shop', address: 'shop@example.test', password: 'imap-pass-not-kept',
      imap: { host: 'imap.example.test', port: 993, security: 'tls', smtpHost: 'smtp.example.test', smtpPort: 465, smtpSecurity: 'tls', username: 'shop@example.test' },
      features: { organise: false, send: false, calendar: false },
    });
    out.messages = await w.mail.listMessages({ mailboxId: 'shop', limit: 10 });
    out.message = await w.mail.readMessage('shop', 'm1');
    out.send = await w.mail.requestSend('d1');
    out.preview = await w.mail.previewAttachment('shop', 'm1', 'a1');
    out.release = await w.mail.releaseAttachment('shop', 'm1', 'a1', 'assistant');
    out.disconnect = await w.mail.disconnect('shop', { purge: true });
    out.extract = await w.attachments.extract('note.pdf', png);
    out.filePreview = await w.attachments.preview('note.pdf', png);
    out.workspacePreview = await w.attachments.previewWorkspaceFile('assistant', 'note.pdf');
    out.image = await w.attachments.prepareImage('pic.png', png);
    await w.connectors.setSecret('books', 'assistant', { dbPassword: 'db-pass-93f1c0' });
    await w.connectors.setSecret('crm', 'assistant', { bearer: 'bearer-7d2a55e1' });
    out.hasBooks = await w.connectors.hasSecret('books', 'assistant');
    out.hasCrm = await w.connectors.hasSecret('crm', 'assistant');
    out.hasOther = await w.connectors.hasSecret('crm', 'someone-else');
    out.picked = await w.connectors.pickFile('ssh-key');
    out.pickedDb = await w.connectors.pickFile('sqlite');
    out.openapi = await w.connectors.importOpenApi('openapi: 3.0.0');
    out.test = await w.connectors.testCall({ connectorId: 'crm', botId: 'assistant', tool: 'crm__list_customers', args: {} });
    out.verify = await w.connectors.verify('books', 'assistant');
    out.schema = await w.connectors.dbSchema('books', 'assistant');
    out.hostKey = await w.connectors.probeHostKey('ssh.example.test', 22);
    out.signIn = await w.connectors.connectOAuth('crm', 'assistant');
    out.fixOffer = await w.providers.contextFixOffer('mock/mock-model');
    out.fix = await w.providers.applyContextFix('mock/mock-model');
    out.download = await w.providers.modelDownload();
    out.downloadCancel = await w.providers.cancelModelDownload();
    out.settings = await w.settings.get();
    await w.connectors.removeSecret('books', 'assistant');
    out.hasBooksAfter = await w.connectors.hasSecret('books', 'assistant');
    return out;
  })()`)) as Record<string, unknown>;

  // Nothing is connected in this profile, and each call says so instead of pretending.
  expect(answers.status).toEqual([]);
  expect(answers.drafts).toEqual([]);
  expect(answers.oauth).toMatchObject({ ok: false, code: 'no-client-id' });
  expect(answers.hasClientSecret).toBe(true);
  expect(answers.busy).toMatchObject({ ok: false, code: 'busy' });
  expect(answers.oauthWithClient).toMatchObject({ ok: false, code: 'cancelled' });
  expect(answers.imap).toMatchObject({ ok: false });
  expect(answers.messages).toEqual([]);
  expect(answers.message).toBeNull();
  expect(answers.send).toMatchObject({ state: 'refused' });
  expect(answers.preview).toMatchObject({ ok: false });
  expect(answers.release).toMatchObject({ ok: false });
  // The reader goes by content, not by name: eight bytes of a picture called note.pdf are reported as a picture whose name lies.
  expect(answers.extract).toMatchObject({ ok: true, format: 'png', sniff: { mismatch: true } });
  expect(answers.filePreview).toMatchObject({ ok: true, doc: { format: 'png' } });
  expect(answers.workspacePreview).toMatchObject({ ok: false });
  expect(answers.image).toMatchObject({ ok: false });
  expect(answers.openapi).toMatchObject({ ok: false });
  expect(answers.test).toMatchObject({ ok: false });
  expect(answers.verify).toMatchObject({ ok: false });
  expect(answers.schema).toMatchObject({ ok: false });
  expect(answers.hostKey).toMatchObject({ ok: false });
  expect(answers.signIn).toMatchObject({ ok: false });
  expect(answers.fixOffer).toBeNull();
  expect(answers.fix).toMatchObject({ ok: false });
  // Nothing is downloaded that was not asked for, and stopping nothing is no fault.
  expect(answers.download).toEqual({ state: 'none' });
  expect(answers.downloadCancel ?? null).toBeNull();

  // What is real already: secrets go in per connector and per bot, and only "is one saved" comes back.
  expect(answers.hasBooks).toBe(true);
  expect(answers.hasCrm).toBe(true);
  expect(answers.hasOther).toBe(false);
  expect(answers.hasBooksAfter).toBe(false);
  // The file dialog is main's own; a key's text is handed back once (the page passes it straight to setSecret), a database is only named.
  expect(answers.picked).toEqual({ path: keyFile, text: 'NOT-A-REAL-KEY picked-file-text' });
  expect(answers.pickedDb).toEqual({ path: keyFile });

  // The client id is a setting; the client secret, the passwords and the tokens are nowhere in anything the page can read.
  const settings = answers.settings as { version: number; integrations: { oauth: { google: { clientId?: string } } }; mail: { mailboxes: unknown[] } };
  expect(settings.integrations.oauth.google.clientId).toBe('client-id-for-the-test');
  expect(settings.mail.mailboxes).toEqual([]);
  const everything = JSON.stringify(answers);
  for (const secret of [...SECRETS, 'imap-pass-not-kept']) expect(everything).not.toContain(secret);
  // No answer has the shape of a credential: no access token, no password, no key.
  expect(everything).not.toMatch(/"(accessToken|refreshToken|password|apiKey|bearer|dbPassword|tunnelKey|tunnelPassphrase|tunnelPassword|clientSecret)"\s*:/);
  // On disk the secrets are in the vault file only, and not in the settings file.
  expect(readFileSync(join(profile, 'settings.json'), 'utf8')).not.toContain('client-secret-41bb');
  const vault = JSON.parse(readFileSync(join(profile, 'vault.json'), 'utf8')) as Record<string, unknown>;
  expect(Object.keys(vault).sort()).toEqual(['connector:crm:assistant', 'oauthclient:google']);
});

test('the team, messaging, web, add-on, skill, import and webhook calls answer through the bridge; what is not set up refuses in plain words; a key goes in and nothing returns one', async () => {
  const CANARY_SEARCH = 'canary-search-key-41c7e2';
  const picked = makeTempDir('waivebot-picked-');
  onClose(() => removeTempDir(picked));
  // Nothing in this test may leave the computer: the messaging services point at a port nobody listens on.
  const { page, dir } = await launch({
    env: { WAIVEBOT_TEST_PICK_FOLDER: picked, WAIVEBOT_TEST_PICK_FILE: join(picked, 'llama-server') },
    hostOverrides: { telegramApiBase: 'http://127.0.0.1:9', slackApiBase: 'http://127.0.0.1:9', searchApiBases: { brave: 'http://127.0.0.1:9' } },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const answers = (await page.evaluate(`(async () => {
    const w = window.waivebot;
    const telegram = { bot: '123456789:' + 'A'.repeat(35) };
    const refused = async (call) => { try { await call(); return 'accepted'; } catch { return 'refused'; } };
    const before = await w.settings.get();
    await w.settings.set({ ...before, search: { providers: [{ id: 'brave', kind: 'brave', label: 'Brave', enabled: true }] } });
    const out = {
      runtime: await w.runtime.status(),
      hardware: await w.runtime.hardware(),
      catalogue: await w.runtime.catalogue(),
      pickedBinary: await w.runtime.pickBinary(),
      pickedModel: await w.runtime.pickModel(),
      install: await w.runtime.install({ modelId: 'some-model', quant: 'q4' }),
      start: await w.runtime.start(),
      repairs: await w.insights.repairCounts(),
      readiness: await w.insights.readiness(),
      traces: await w.traces.list(10),
      board: await w.fleet.board(),
      task: await w.fleet.startTask({ toBotId: 'assistant', title: 'Tidy', prompt: 'Sort the invoices in the folder by month and list what is missing.' }),
      stopped: await w.fleet.stopTask('task-1'),
      gateway: await w.gateway.status(),
      check: await w.gateway.checkToken('telegram', telegram),
      wrongShape: await w.gateway.checkToken('slack', { bot: 'xoxb-0123456789-fake' }),
      connect: await w.gateway.connect('telegram', telegram),
      hasToken: await w.gateway.hasToken('telegram'),
      approved: await w.gateway.approvePairing('telegram', 'ABCD-1234', 'act'),
      browser: await w.browser.status(),
      shown: await w.browser.show('assistant'),
      searchTest: await w.search.test('brave'),
      keyForNothing: await refused(() => w.serviceSecrets.set('search', 'no-such-provider', 'x')),
      keySaved: await w.serviceSecrets.set('search', 'brave', '${CANARY_SEARCH}').then(() => w.serviceSecrets.has('search', 'brave')),
      keyElsewhere: await w.serviceSecrets.has('mcp', 'brave'),
      mcp: await w.mcp.status(),
      plugins: await w.plugins.list(),
      pluginPreview: await w.plugins.pickAndPreview(),
      pluginInstall: await w.plugins.install('no-such-preview'),
      skills: await w.skills.list(),
      skillInstall: await w.skills.pickAndInstall(),
      skillApprove: await w.skills.approve('weekly-report'),
      proposals: await w.skills.proposals(),
      trustPending: await w.trust.pending(),
      trustDecide: await w.trust.decide('/some/folder', '${'a'.repeat(64)}', 'trust'),
      trusted: await w.trust.list(),
      importFound: await w.importer.detect(),
      importPreview: await w.importer.preview('hermes'),
      importApply: await w.importer.apply({ previewId: 'p1', itemIds: [], importSecrets: true, botName: 'Helper' }),
      exported: await w.importer.exportBot('assistant'),
      hooks: await w.webhooks.status(),
      hookSecret: await w.webhooks.newSecret('routine-1'),
      hookHas: await w.webhooks.hasSecret('routine-1'),
      hookOther: await w.webhooks.hasSecret('routine-2'),
    };
    out.settings = await w.settings.get();
    return out;
  })()`)) as Record<string, unknown>;

  // The model runner, the counts and the board: there, and honest about what is not set up.
  expect(answers.runtime).toEqual({ state: 'not-set-up', restarts: 0 });
  expect(answers.hardware).toMatchObject({ platform: process.platform, arch: process.arch });
  expect((answers.hardware as { ramBytes: number }).ramBytes).toBeGreaterThan(0);
  expect(answers.catalogue).toMatchObject({ models: [] });
  // The file dialog is main's own: the page gets back what was picked there and cannot name a file itself.
  expect(answers.pickedBinary).toBe(join(picked, 'llama-server'));
  expect(answers.pickedModel).toBe(join(picked, 'llama-server'));
  expect(answers.install).toMatchObject({ ok: false });
  expect((answers.install as { message: string }).message).toContain('not available in this version');
  expect(answers.start).toMatchObject({ state: 'failed' });
  expect((answers.start as { error: string }).error).toContain('No model runner has been chosen');
  expect([answers.repairs, answers.traces]).toEqual([[], []]);
  // One line per model role, without the owner asking for a check.
  expect((answers.readiness as { role: string; model: string }[]).map((row) => [row.role, row.model])).toEqual([['main', 'mock/mock-model'], ['planner', 'mock/mock-model'], ['fast', 'mock/mock-model'], ['vision', 'mock/mock-model']]);
  expect(answers.board).toMatchObject({ bots: [{ botId: 'assistant', state: 'idle', runs: [] }], tasks: [], inbox: [], recent: [] });
  // A task from the app's own window starts at once and answers with its id; an id nobody has stops nothing.
  expect(answers.task).toMatchObject({ ok: true, task: { toBotId: 'assistant', title: 'Tidy', sessionId: expect.stringMatching(/^task-/) } });
  expect(answers.stopped).toBe(false);

  // Messaging: three platforms, all off. Tokens of the right shape are checked, refused and not kept.
  expect((answers.gateway as { platform: string; state: string }[]).map((s) => [s.platform, s.state])).toEqual([['discord', 'off'], ['telegram', 'off'], ['slack', 'off']]);
  expect(answers.check).toMatchObject({ ok: false });
  expect((answers.wrongShape as { error: string }).error).toContain('two tokens');
  expect(answers.connect).toMatchObject({ platform: 'telegram', state: 'error' });
  expect(answers.hasToken).toBe(false);
  expect(answers.approved).toBe(false);
  const settings = answers.settings as { integrations: { telegram: { enabled: boolean; senders: unknown[]; allowTools: boolean } }; mcp: { servers: unknown[] } };
  expect(settings.integrations.telegram).toMatchObject({ enabled: false, senders: [], allowTools: false });

  // The browser, search and add-ons.
  expect([answers.browser, answers.shown]).toEqual([[], false]);
  expect(answers.searchTest).toMatchObject({ ok: false });
  expect(answers.keyForNothing).toBe('refused');
  expect(answers.keySaved).toBe(true);
  expect(answers.keyElsewhere).toBe(false);
  expect([answers.mcp, answers.plugins, answers.skills, answers.proposals, answers.trustPending, answers.trusted]).toEqual([[], [], [], [], [], []]);
  // Both kinds of earlier setup are looked for, and neither is on this computer.
  expect((answers.importFound as { kind: string; found: boolean }[]).map((source) => [source.kind, source.found])).toEqual([['hermes', false], ['openclaw', false]]);
  expect(answers.pluginPreview).toMatchObject({ signature: 'missing' });
  expect((answers.pluginPreview as { refused?: string }).refused).toContain('not an add-on package');
  for (const key of ['pluginInstall', 'skillInstall', 'skillApprove', 'importApply']) expect(answers[key], key).toMatchObject({ ok: false });
  // A copy of a bot goes only into the folder main's own dialog returned, and says that no key is in it.
  expect(answers.exported).toMatchObject({ ok: true, folder: join(picked, 'waivebot-assistant') });
  expect((answers.exported as { message: string }).message).toContain('No key or password');
  // Nothing was waiting to be trusted, so there was nothing to say yes to.
  expect(answers.trustDecide).toBe(false);
  expect(answers.importPreview).toBeNull();

  // Webhooks: off, and a new secret is made, kept and put on the clipboard without ever being returned.
  expect(answers.hooks).toEqual({ enabled: false, listening: false });
  expect(answers.hookSecret).toEqual({ ok: true });
  expect([answers.hookHas, answers.hookOther]).toEqual([true, false]);

  const everything = JSON.stringify(answers);
  expect(everything).not.toContain(CANARY_SEARCH);
  expect(everything).not.toMatch(/"(token|secret|apiKey|password|bearer)"\s*:/i);
  const vault = JSON.parse(readFileSync(join(dir, 'vault.json'), 'utf8')) as Record<string, { data: string; boundTo?: string }>;
  expect(Object.keys(vault).sort()).toEqual(['search:brave', 'webhook:routine-1']);
  expect(vault['search:brave']?.boundTo).toBe('search|brave|https://api.search.brave.com');
  // What was put on the clipboard is not in anything the page was told.
  // (The test vault stores each value as base64, twice over.)
  const stored = vault['webhook:routine-1']?.data ?? '';
  const hookSecret = Buffer.from(Buffer.from(stored, 'base64').toString('utf8'), 'base64').toString('utf8');
  expect(hookSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(everything).not.toContain(hookSecret);
  expect(everything).not.toContain(stored);
  // Settings hold the provider and never its key.
  expect(readFileSync(join(dir, 'settings.json'), 'utf8')).not.toContain(CANARY_SEARCH);

  // Removing the provider takes its saved key with it.
  await page.evaluate(`window.waivebot.settings.get().then((s) => window.waivebot.settings.set({ ...s, search: { providers: [] } }))`);
  await expect.poll(() => Object.keys(JSON.parse(readFileSync(join(dir, 'vault.json'), 'utf8')) as Record<string, unknown>).sort()).toEqual(['webhook:routine-1']);
});

test('phase 3: reviews, coding programs, workflows, the desktop, voice, the relay, sign-ins and the file panel answer through the bridge; with none of it set up each says so truthfully, refuses a malformed payload and returns no secret', async () => {
  const CANARY_VOICE = 'canary-voice-key-7731aa';
  const picked = makeTempDir('waivebot-picked-');
  onClose(() => removeTempDir(picked));
  const { page, dir, workspaceDir } = await launch({ env: { WAIVEBOT_TEST_PICK_FILE: join(picked, 'codex') } });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const answers = (await page.evaluate(`(async () => {
    const w = window.waivebot;
    const refused = async (call) => { try { await call(); return 'accepted'; } catch { return 'refused'; } };
    const before = await w.settings.get();
    // A speech service with an address, so that a key has somewhere it belongs. Voice itself stays switched off.
    await w.settings.set({ ...before, voice: { ...before.voice, stt: { ...before.voice.stt, baseUrl: 'http://127.0.0.1:9' } } });
    const malformed = {
      'review.read': () => w.review.read('../escape'),
      'review.decide': () => w.review.decide('review-1', []),
      'review.decide path': () => w.review.decide('review-1', [{ path: '', accept: true }]),
      'review.discard': () => w.review.discard(''),
      'engines.pickBinary': () => w.engines.pickBinary('cursor'),
      'flows.read': () => w.flows.read(''),
      'flows.estimate': () => w.flows.estimate('Bad Id!'),
      'flows.start': () => w.flows.start('weekly', 5),
      'flows.stop': () => w.flows.stop(null),
      'flows.resume': () => w.flows.resume({}),
      'voice.transcribe': () => w.voice.transcribe({ mime: 'text/html', bytes: new Uint8Array([1]) }),
      'voice.transcribe empty': () => w.voice.transcribe({ mime: 'audio/webm', bytes: new Uint8Array(0) }),
      'voice.speak': () => w.voice.speak({ text: '' }),
      'voice.test': () => w.voice.test('both'),
      'relay.confirmPairing': () => w.relay.confirmPairing('12345'),
      'relay.unpair': () => w.relay.unpair('not-a-device'),
      'relay.setLicence': () => w.relay.setLicence(42),
      'signIn.status': () => w.signIn.status('claude'),
      'signIn.start': () => w.signIn.start('google'),
      'signIn.signOut': () => w.signIn.signOut(''),
      'mcp.signIn': () => w.mcp.signIn('Bad Id'),
      'mcp.signOut': () => w.mcp.signOut(''),
      'mcp.authStatus': () => w.mcp.authStatus(7),
      'connectors.setOAuthClientSecret': () => w.connectors.setOAuthClientSecret('Bad Id', 'long-enough-secret'),
      'connectors.hasOAuthClientSecret': () => w.connectors.hasOAuthClientSecret(''),
      'connectors.sheetsSignIn': () => w.connectors.sheetsSignIn('Bad Id'),
      'connectors.sheetsSignOut': () => w.connectors.sheetsSignOut(''),
      'connectors.sheetsLookUp': () => w.connectors.sheetsLookUp('sheets', { link: 'x' }),
      'connectors.sheetsLetAddRows (a word for yes)': () => w.connectors.sheetsLetAddRows('sheets', 'made-up-orders-sheet', 'yes'),
      'connectors.sheetsLetAddRows (not an id)': () => w.connectors.sheetsLetAddRows('sheets', '../other', true),
      'connectors.quickbooksSignIn': () => w.connectors.quickbooksSignIn('Bad Id'),
      'connectors.quickbooksSignInEnds': () => w.connectors.quickbooksSignInEnds('../x'),
      'connectors.quickbooksPaste': () => w.connectors.quickbooksPaste('books', { address: 'x' }),
      'connectors.quickbooksCancel': () => w.connectors.quickbooksCancel('Bad Id'),
      'connectors.quickbooksSignOut': () => w.connectors.quickbooksSignOut(''),
      'connectors.quickbooksStatus': () => w.connectors.quickbooksStatus(7),
      'mail.listFolders': () => w.mail.listFolders('Bad Id'),
      'files.readText': () => w.files.readText('Bad Bot', 'a.md'),
      'files.revisions': () => w.files.revisions('assistant', ''),
      'files.revisionText': () => w.files.revisionText('assistant', ''),
      'files.restoreRevision': () => w.files.restoreRevision('', 'rev-1'),
      'files.saveText': () => w.files.saveText('assistant', 'a.md', 'x', 'not-a-hash'),
      'files.saveReply': () => w.files.saveReply('assistant', '../a.md', 'x'),
      'insights.friction': () => w.insights.friction(0),
    };
    const refusals = {};
    for (const [name, call] of Object.entries(malformed)) refusals[name] = await refused(call);
    const out = {
      refusals,
      reviewStatus: await w.review.status(),
      reviews: await w.review.list(),
      review: await w.review.read('review-1'),
      decided: await w.review.decide('review-1', [{ path: 'a.ts', accept: true, content: 'smuggled' }, { path: 'b.ts', accept: false }]),
      engines: await w.engines.status(),
      detected: await w.engines.detect(),
      pickedEngine: await w.engines.pickBinary('codex'),
      flowRuns: await w.flows.runs(),
      flowRun: await w.flows.read('run-1'),
      estimate: await w.flows.estimate('weekly'),
      flowStart: await w.flows.start('weekly', 'this week'),
      flowStop: await w.flows.stop('run-1'),
      flowResume: await w.flows.resume('run-1'),
      desktop: await w.desktop.status(),
      voice: await w.voice.status(),
      heard: await w.voice.transcribe({ mime: 'audio/webm', bytes: new Uint8Array([1, 2, 3]) }),
      spoken: await w.voice.speak({ text: 'hello' }),
      voiceTest: await w.voice.test('stt'),
      relay: await w.relay.status(),
      pairing: await w.relay.startPairing(),
      confirm: await w.relay.confirmPairing('123456'),
      licence: await w.relay.setLicence('anything at all'),
      plan: await w.relay.planLines(),
      signIn: await w.signIn.status('chatgpt'),
      signInStart: await w.signIn.start('chatgpt'),
      mcpAuth: await w.mcp.authStatus('remote'),
      mcpSignIn: await w.mcp.signIn('remote'),
      folders: await w.mail.listFolders('office'),
      file: await w.files.readText('assistant', 'a.md'),
      revisions: await w.files.revisions('assistant', 'a.md'),
      saved: await w.files.saveText('assistant', 'a.md', 'x', '${'a'.repeat(64)}'),
      savedReply: await w.files.saveReply('assistant', 'Note.md', 'x'),
      friction: await w.insights.friction(30),
      voiceKeySaved: await w.serviceSecrets.set('voice', 'stt', '${CANARY_VOICE}').then(() => w.serviceSecrets.has('voice', 'stt')),
      // The other half of voice has no address, and "microphone" is not a half of voice: neither can hold a key.
      voiceKeyOther: await w.serviceSecrets.has('voice', 'tts'),
      voiceKeyNowhere: await refused(() => w.serviceSecrets.set('voice', 'tts', 'x')),
      voiceKeyBad: await refused(() => w.serviceSecrets.set('voice', 'microphone', 'x')),
      oauthSecretForNothing: await refused(() => w.connectors.setOAuthClientSecret('no-such', 'long-enough-secret')),
      hasOAuthSecret: await w.connectors.hasOAuthClientSecret('no-such'),
      sheets: [await w.connectors.sheetsSignIn('no-such'), await w.connectors.sheetsLookUp('no-such', 'https://docs.google.com/spreadsheets/d/made-up-orders-sheet/edit'), await w.connectors.sheetsLetAddRows('no-such', 'made-up-orders-sheet', true)].map((answer) => [answer.ok, Object.keys(answer).sort().join()]),
      books: [await w.connectors.quickbooksSignIn('no-such'), await w.connectors.quickbooksPaste('no-such', 'https://developer.intuit.com/v2/OAuth2Playground/RedirectUrl?code=x&state=y&realmId=1'), await w.connectors.quickbooksSignOut('no-such')].map((answer) => [answer.ok, Object.keys(answer).sort().join()]),
      booksStatus: [await w.connectors.quickbooksStatus('no-such'), await w.connectors.quickbooksSignInEnds('no-such')],
    };
    out.settings = await w.settings.get();
    return out;
  })()`)) as Record<string, unknown>;

  for (const [name, outcome] of Object.entries(answers.refusals as Record<string, string>)) expect(outcome, name).toBe('refused');

  // Reviews: Git is on this computer, so a review could be made; none exists, and a decision about one that does
  // not exist applies nothing. What the page smuggled in a decision went nowhere.
  expect(answers.reviewStatus).toMatchObject({ git: true });
  expect([answers.reviews, answers.review]).toEqual([[], null]);
  expect(answers.decided).toMatchObject({ applied: [], rejected: [] });
  expect((answers.decided as { skipped: { path: string; reason: string }[] }).skipped.map((entry) => entry.path)).toEqual(['a.ts']);
  // Coding programs: whether one is installed depends on the computer the test runs on; none is switched on, and
  // looking for one starts no task. The file dialog is main's own.
  for (const rows of [answers.engines, answers.detected]) expect((rows as { id: string; found: boolean; enabled: boolean }[]).map((row) => [row.id, row.enabled])).toEqual([['claude-code', false], ['codex', false], ['copilot', false]]);
  expect(answers.pickedEngine).toBe(join(picked, 'codex'));
  // Workflows: none is saved, so nothing can be estimated, started, stopped or carried on.
  expect([answers.flowRuns, answers.flowRun, answers.flowStop]).toEqual([[], null, false]);
  expect(answers.estimate).toMatchObject({ agentRuns: { min: 0, max: 0 } });
  expect(answers.flowStart).toMatchObject({ ok: false });
  expect(answers.flowResume).toMatchObject({ ok: false });
  // The desktop: there is no driver in this build.
  expect(answers.desktop).toMatchObject({ available: false, apps: [] });
  expect((answers.desktop as { reason: string }).reason).toContain('not available in this version');
  // Voice: switched off, so the page may not use the microphone, and nothing is heard or read aloud. The half with
  // an address reports that it has one; that alone starts nothing.
  expect(answers.voice).toEqual({ stt: false, tts: false, micAllowed: false });
  for (const key of ['heard', 'spoken', 'voiceTest']) expect(answers[key], key).toMatchObject({ ok: false });
  // The relay: there is none. Every feature is off whatever is asked, and a licence changes nothing.
  expect(answers.relay).toMatchObject({ available: false, state: 'unavailable', peers: [], features: { push: false, mailPush: false, inboundWebhooks: false, remoteApprovals: false }, licence: { tier: 'free', valid: true } });
  expect(answers.pairing).toMatchObject({ ok: false });
  expect(answers.confirm).toMatchObject({ ok: false });
  expect(answers.licence).toMatchObject({ tier: 'free' });
  // The plan table is generated from one list of limits; the free plan's are what applies.
  expect((answers.plan as { key: string; used: number; grandfathered: boolean }[]).length).toBe(4);
  for (const line of answers.plan as { key: string; used: number; grandfathered: boolean }[]) expect(line).toMatchObject({ used: 0, grandfathered: false });
  // Sign-ins: not set up, nobody is signed in, and starting one opens nothing.
  expect(answers.signIn).toMatchObject({ route: 'chatgpt', configured: false, signedIn: false });
  expect(answers.signInStart).toMatchObject({ ok: false });
  expect(answers.mcpAuth).toMatchObject({ id: 'remote', needed: false, signedIn: false });
  expect(answers.mcpSignIn).toMatchObject({ ok: false });
  // Mail folders, the file panel and the friction report.
  expect([answers.folders, answers.revisions]).toEqual([[], []]);
  // There is no such file to open or to save over. A reply is saved only on a click, as a new file under replies/.
  for (const key of ['file', 'saved']) expect(answers[key], key).toMatchObject({ ok: false });
  expect(answers.savedReply).toMatchObject({ ok: true, path: 'replies/Note.md' });
  expect(readFileSync(join(workspaceDir, 'replies', 'Note.md'), 'utf8')).toBe('x');
  expect(answers.friction).toMatchObject({ toolCalls: 0, harnessErrors: 0, commandFailures: 0, errorRate: 0, byKind: [], byTool: [] });
  // Keys go in; nothing returns one.
  expect(answers.voiceKeySaved).toBe(true);
  expect(answers.voiceKeyOther).toBe(false);
  expect([answers.voiceKeyNowhere, answers.voiceKeyBad, answers.oauthSecretForNothing]).toEqual(['refused', 'refused', 'refused']);
  expect(answers.hasOAuthSecret).toBe(false);
  // Google Sheets: without such a connection no browser opens and nothing is looked up; the answer is a no and a sentence.
  expect(answers.sheets).toEqual([[false, 'message,ok'], [false, 'message,ok'], [false, 'message,ok']]);
  // QuickBooks: the same, and an address that nobody waits for is taken by nobody.
  expect(answers.books).toEqual([[false, 'message,ok'], [false, 'message,ok'], [false, 'message,ok']]);
  expect(answers.booksStatus).toEqual([{ signedIn: false }, null]);
  const everything = JSON.stringify(answers);
  expect(everything).not.toContain(CANARY_VOICE);
  expect(everything).not.toContain('smuggled');
  expect(everything).not.toMatch(/"(token|accessToken|refreshToken|secret|apiKey|password|bearer)"\s*:/i);

  // Everything of phase 3 is still off in settings: answering these calls switched nothing on.
  const settings = answers.settings as { version: number; engines: unknown; desktop: unknown; relay: unknown; flows: unknown[]; voice: { enabled: boolean }; integrations: { signIn: unknown }; bots: { review: string; allowRiskyCombination: boolean; tools: string[] }[] };
  expect(settings.version).toBe(8);
  expect(settings.engines).toEqual({ entries: {}, requireReview: true });
  expect(settings.desktop).toEqual({ enabled: false, apps: [] });
  expect(settings.relay).toEqual({ enabled: false, features: { push: false, mailPush: false, inboundWebhooks: false, remoteApprovals: false } });
  expect(settings.flows).toEqual([]);
  expect(settings.voice.enabled).toBe(false);
  expect(settings.integrations.signIn).toEqual({ chatgpt: { enabled: false, adapter: 'openai-responses', scopes: [] } });
  expect(settings.bots.map((bot) => [bot.review, bot.allowRiskyCombination])).toEqual([['off', false]]);
  for (const tool of ['calendar_update', 'calendar_cancel', 'run_engine', 'desktop_look', 'desktop_act', 'research', 'research_checkpoint']) expect(settings.bots[0]?.tools).not.toContain(tool);

  // The key is in the vault under its own name, bound to where that speech service is now; settings never hold it.
  const vault = JSON.parse(readFileSync(join(dir, 'vault.json'), 'utf8')) as Record<string, { data: string; boundTo?: string }>;
  expect(Object.keys(vault)).toEqual(['voice:stt']);
  expect(vault['voice:stt']?.boundTo).toBe('voice|stt|http://127.0.0.1:9');
  expect(readFileSync(join(dir, 'settings.json'), 'utf8')).not.toContain(CANARY_VOICE);
  // Taking the address away takes the key with it.
  await page.evaluate(`window.waivebot.settings.get().then((s) => window.waivebot.settings.set({ ...s, voice: { ...s.voice, stt: { flavor: 'auto' } } }))`);
  await expect.poll(() => Object.keys(JSON.parse(readFileSync(join(dir, 'vault.json'), 'utf8')) as Record<string, unknown>)).toEqual([]);
  // No relay folder, no review and no workflow run was written for a profile that used none of it.
  for (const folder of ['relay', 'reviews', 'flows', 'signin']) expect(existsSync(join(dir, folder)), folder).toBe(false);
});

test('phase 3 stays out of the way: simple mode shows none of Workflows, Power tools or Review, and with simple mode off each new place opens and says what it needs', async () => {
  const { page, server } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  // No bot of this profile browses, so nothing was checked at start-up and there is nothing to say.
  await expect(page.getByTestId('startup-notice')).toHaveCount(0);
  // Simple mode (the default here): no new place in the rail, no file pane, and no microphone beside the message box.
  for (const place of ['review', 'flows', 'power']) await expect(page.getByTestId(`nav-${place}`)).toHaveCount(0);
  await expect(page.getByTestId('canvas-pane')).toHaveCount(0);
  await expect(page.getByTestId('voice-talk')).toHaveCount(0);
  await page.getByTestId('open-settings').click();
  // Voice is the one new thing Settings shows in simple mode: switched off, with what it needs.
  await expect(page.getByTestId('settings-voice')).toHaveCount(1);
  await expect(page.getByTestId('voice-enable')).not.toBeChecked();
  for (const panel of ['engines', 'desktop', 'signin', 'relay', 'flows']) await expect(page.getByTestId(`${panel}-view`)).toHaveCount(0);
  // The self-check table has a line for the bots' browser, checked by the main process for real.
  await page.getByTestId('self-check-run').click();
  const browserRow = page.locator('[data-testid="self-check-row"][data-service="browser"]');
  await expect(browserRow).toHaveAttribute('data-state', 'pass', { timeout: 30_000 });
  await expect(browserRow).toContainText('browser');
  await page.getByTestId('close-settings').click();

  await page.evaluate(`window.waivebot.settings.get().then((s) => window.waivebot.settings.set({ ...s, ui: { ...s.ui, simpleMode: false } }))`);
  await page.getByTestId('nav-flows').click();
  await expect(page.getByTestId('flows-view').getByRole('heading', { name: 'Workflows' })).toBeVisible();
  await expect(page.getByTestId('flow-new')).toBeVisible();
  await expect(page.getByTestId('flow-item')).toHaveCount(0);
  await page.getByTestId('nav-power').click();
  await expect(page.getByTestId('power-view').getByRole('heading', { name: 'Power tools' })).toBeVisible();
  for (const panel of ['engines-view', 'desktop-panel', 'signin-panel', 'relay-panel']) await expect(page.getByTestId(panel)).toBeVisible();
  // No coding program is switched on, and the page says none was ever run against the real thing.
  for (const engine of ['claude-code', 'codex', 'copilot']) await expect(page.getByTestId(`engine-enable-${engine}`)).not.toBeChecked();
  await expect(page.getByTestId('engines-untested')).toBeVisible();
  await expect(page.getByTestId('desktop-unavailable')).toContainText('not available in this version');
  await expect(page.getByTestId('signin-unavailable')).toContainText('An API key works for every provider');
  await expect(page.getByTestId('relay-unavailable')).toContainText('There is no relay service yet');
  // Nothing waits for review and no bot is reviewed, so that place is still not listed.
  await expect(page.getByTestId('nav-review')).toHaveCount(0);
  await page.getByTestId('nav-chat').click();

  // The seven new tools are built, so each has a box to tick, unticked; the "review changes first" switch is there too.
  await page.getByTestId('nav-bots').click();
  await expect(page.getByTestId('bots-view')).toBeVisible();
  await page.getByTestId('bot-row').first().click();
  for (const tool of ['read_file', 'calendar_update', 'calendar_cancel', 'run_engine', 'desktop_look', 'desktop_act', 'research', 'research_checkpoint']) await expect(page.getByTestId(`bot-tool-${tool}`)).toHaveCount(1);
  for (const tool of ['calendar_update', 'calendar_cancel', 'run_engine', 'desktop_look', 'desktop_act', 'research', 'research_checkpoint']) await expect(page.getByTestId(`bot-tool-${tool}`)).not.toBeChecked();
  await expect(page.getByTestId('bot-review-toggle')).not.toBeChecked();
  // Back in simple mode the tools that belong to Power tools are not listed, and neither is the review switch.
  await page.evaluate(`window.waivebot.settings.get().then((s) => window.waivebot.settings.set({ ...s, ui: { ...s.ui, simpleMode: true } }))`);
  for (const tool of ['run_engine', 'desktop_look', 'desktop_act']) await expect(page.getByTestId(`bot-tool-${tool}`)).toHaveCount(0);
  await expect(page.getByTestId('bot-review-toggle')).toHaveCount(0);
  await expect(page.getByTestId('bot-trifecta-warning')).toHaveCount(0);

  // A chat still works with all of it in place, and the model was offered none of the new tools.
  await page.getByTestId('nav-chat').click();
  await send(page, 'hello');
  await expect(assistantText(page, 0)).toHaveText('You said: hello');
  const offered = ((chatRequests(server)[0]?.body as { tools?: { function: { name: string } }[] }).tools ?? []).map((tool) => tool.function.name);
  for (const tool of ['calendar_update', 'calendar_cancel', 'run_engine', 'desktop_look', 'desktop_act', 'research', 'research_checkpoint']) expect(offered).not.toContain(tool);
});

test('Settings lists where the app connects, and the new places open from the left rail', async () => {
  const { page } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  await page.getByTestId('open-settings').click();
  // The one provider of this profile is the mock model on this computer: it is listed, and said to be local.
  const list = page.getByTestId('egress-list');
  await expect(list.locator('li')).toHaveCount(1);
  await expect(list.locator('li').first()).toContainText('127.0.0.1');
  await expect(list.locator('li').first()).toContainText('this computer');
  await expect(page.getByTestId('egress-local-only')).toBeVisible();
  for (const section of ['settings-runtime', 'settings-insights', 'settings-importer']) await expect(page.getByTestId(section)).toBeVisible();
  // Something on another machine appears as soon as it is set up, with what it is for.
  await page.evaluate(`window.waivebot.settings.get().then((s) => window.waivebot.settings.set({ ...s, integrations: { ...s.integrations, telegram: { ...s.integrations.telegram, enabled: true } } }))`);
  await expect(page.getByTestId('egress-api.telegram.org')).toContainText('Telegram');
  await expect(page.getByTestId('egress-local-only')).toHaveCount(0);
  await page.getByTestId('close-settings').click();

  await page.getByTestId('nav-tools').click();
  await expect(page.getByTestId('web-view')).toBeVisible();
  await expect(page.getByTestId('skills-view')).toBeVisible();
  // Servers and packages are left out of the simple view.
  await expect(page.getByTestId('mcp-view')).toHaveCount(0);
  await expect(page.getByTestId('plugins-view')).toHaveCount(0);
  await page.evaluate(`window.waivebot.settings.get().then((s) => window.waivebot.settings.set({ ...s, ui: { ...s.ui, simpleMode: false } }))`);
  await expect(page.getByTestId('mcp-view')).toBeVisible();
  await expect(page.getByTestId('plugins-view')).toBeVisible();
  await page.getByTestId('nav-fleet').click();
  await expect(page.getByTestId('fleet-view').getByRole('heading', { name: 'Team' })).toBeVisible();
  await page.getByTestId('nav-gateway').click();
  // Each platform's card carries its own line of the summary; the list that repeated the cards above them is gone.
  await expect(page.getByTestId('gateway-summary').locator('li')).toHaveCount(0);
  await expect(page.getByTestId('gateway-summary').getByTestId('gateway-summary-telegram')).toHaveText('Answered by Assistant; 0 people allowed; tools for people there off');
  // Each new tool has a box of its own on the bot's page, and none is ticked for a bot the owner did not tick it for.
  await page.getByTestId('nav-bots').click();
  await expect(page.getByTestId('bots-view')).toBeVisible();
  for (const tool of ['web_search', 'browser_open', 'use_skill', 'hand_off']) {
    await expect(page.getByTestId(`bot-tool-${tool}`)).toHaveCount(1);
    await expect(page.getByTestId(`bot-tool-${tool}`)).not.toBeChecked();
  }
});

test('without SQLite the schedule says it is unavailable and the rest of the app still works', async () => {
  const { page } = await launch({ hostOverrides: { disableSqlite: true } });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const status = (await page.evaluate('window.waivebot.routines.status()')) as { available: boolean; reason?: string; onlyWhileOpen: boolean };
  expect(status.available).toBe(false);
  expect(status.onlyWhileOpen).toBe(true);
  expect(status.reason).toBeTruthy();
  await send(page, 'hello');
  await expect(assistantText(page, 0)).toHaveText('You said: hello');
});

test('the host keeps the history: the page sends only the new message', async () => {
  const { page, server } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  await send(page, 'first');
  await expect(assistantText(page, 0)).toHaveText('You said: first');
  await send(page, 'second');
  await expect(assistantText(page, 1)).toHaveText('You said: second');
  const bodies = chatRequests(server).map((r) =>
    (r.body as { messages: { role: string }[] }).messages.filter((m) => m.role !== 'system'),
  );
  expect(bodies[1]).toEqual([
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'You said: first' },
    { role: 'user', content: 'second' },
  ]);
});

test('the left rail opens each place and coming back to the chat loses nothing', async () => {
  const { page } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  await page.getByTestId('chat-input').fill('half-typed');
  for (const place of ['approvals', 'bots', 'fleet', 'routines', 'mail', 'gateway', 'connectors', 'tools', 'memory', 'activity']) {
    await page.getByTestId(`nav-${place}`).click();
    await expect(page.getByTestId(`${place}-view`)).toBeVisible();
    await expect(page.getByTestId(`${place}-view`).getByRole('heading').first()).toBeVisible();
    await expect(page.getByTestId('chat-input')).toBeHidden();
  }
  // Nothing is waiting, so there is no badge to worry anyone.
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  await page.getByTestId('nav-chat').click();
  await expect(page.getByTestId('chat-input')).toHaveValue('half-typed');
  await expect(page.getByTestId('send-button')).toBeVisible();
  await expect(page.getByTestId('new-chat')).toBeVisible();
  await expect(page.getByTestId('model-picker')).toBeVisible();
  await expect(page.getByTestId('open-settings')).toBeVisible();
});

test('a settings file that cannot be used is set aside, and the user is told once', async () => {
  const dir = makeTempDir('waivebot-e2e-bad-');
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ version: 2, bots: 'none', providers: 7 }));
  // A profile with a file already in it: `reuse` starts the app on it as it is.
  const server = await startMockLlmServer();
  const workspaceDir = makeTempDir('waivebot-ws-bad-');
  onClose(() => removeTempDir(workspaceDir));
  const { page } = await launch({ reuse: { server, dir, workspaceDir } });

  const notice = page.getByTestId('startup-notice');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('settings.json.bad-1');
  await expect(notice).toContainText('Nothing was deleted');
  expect(readFileSync(join(dir, 'settings.json.bad-1'), 'utf8')).toContain('"bots":"none"');
  // The app is usable: it starts as a new profile would.
  await expect(page.getByTestId('guide')).toBeVisible();
  await page.getByTestId('startup-notice-dismiss').click();
  await expect(notice).toHaveCount(0);
});

test('the picture worker is a window with nothing in it: no app bridge, no Node, no network; the page reaches it and the document reader only through the checked attachment calls', async () => {
  const { app, page } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  expect(app.windows()).toHaveLength(1);
  // A picture large enough to need scaling makes the app open its hidden worker.
  const big = makeGradientPng(2400, 1800);
  const prepared = (await page.evaluate(`window.waivebot.attachments.prepareImage('shelf.png', new Uint8Array(${JSON.stringify([...big])}))`)) as { ok: boolean; image?: { mediaType: string } };
  expect(prepared.ok).toBe(true);
  await expect.poll(() => app.windows().length).toBe(2);
  const worker = app.windows().find((win) => win !== page)!;
  const inside = (await worker.evaluate(`(async () => {
    const tryFetch = async (url) => { try { await fetch(url); return 'reached'; } catch { return 'blocked'; } };
    return {
      bridge: typeof window.waivebot,
      require: typeof window.require,
      process: typeof window.process,
      members: Object.keys(window.imageWorker ?? {}).sort(),
      web: await tryFetch('https://example.com/'),
      loopback: await tryFetch('http://127.0.0.1:9/'),
    };
  })()`)) as { bridge: string; require: string; process: string; members: string[]; web: string; loopback: string };
  expect(inside).toEqual({ bridge: 'undefined', require: 'undefined', process: 'undefined', members: ['onJob', 'sendResult'], web: 'blocked', loopback: 'blocked' });
  const hidden = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((win) => !win.isVisible()).length);
  expect(hidden).toBe(1);
  // What the worker sends back is checked again by main: a forged "result" for a job that does not exist changes nothing.
  await worker.evaluate(`window.imageWorker.sendResult({ id: 'no-such-job', ok: true, mediaType: 'image/png', bytes: new Uint8Array([1, 2, 3]), width: 1, height: 1 })`);
  const again = (await page.evaluate(`window.waivebot.attachments.prepareImage('tiny.png', new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]))`)) as { ok: boolean };
  expect(again.ok).toBe(false);
  // The page has no way to the reader or the worker but the four attachment calls, each of which checks its input.
  const reach = (await page.evaluate(`({ attachments: Object.keys(window.waivebot.attachments).sort(), ipc: typeof window.ipcRenderer, electron: typeof window.electron, parser: typeof window.waivebot.parser, images: typeof window.waivebot.images })`)) as Record<string, unknown>;
  expect(reach).toEqual({ attachments: ['extract', 'prepareImage', 'preview', 'previewWorkspaceFile'], ipc: 'undefined', electron: 'undefined', parser: 'undefined', images: 'undefined' });
  // And the app is still whole.
  await send(page, 'still there?');
  await expect(assistantText(page, 0)).toHaveText('You said: still there?');
});

test('X-04, X-07: after mail, a web service, a database and a tunnel were all used, no token, password or key is in any file the app wrote, any request a model received, the page, the bridge or the console', async () => {
  const world = await startMailWorld();
  const imap = await startImapWorld();
  const api = await startMockApi({ requireKey: { value: CANARY.connectorKey, in: 'bearer' } });
  const ssh = await startMockSsh();
  const pg = await startMockPostgres({ auth: 'scram', user: 'reader', password: CANARY.dbPassword, database: 'books' });
  pg.on(/select 42/i, { columns: ['n'], rows: [['42']] });
  onClose(async () => {
    await api.close();
    await ssh.close();
    await pg.close();
  });
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Order 4411', text: 'Is it on its way?' }) }, false);
  imap.mail.addMessage('INBOX', rawMail({ from: 'carol@customer.example', to: IMAP_USER, subject: 'Opening hours', text: 'Are you open on the 27th?' }));
  const tunnelled = { ...shopConnectorFor(api), id: 'tunnelled', name: 'Tunnelled shop', tunnel: { host: '127.0.0.1', port: ssh.port, username: ssh.username, auth: 'key', hostKeyFingerprint: ssh.fingerprint } };
  const books = { kind: 'database', id: 'books', name: 'Books', engine: 'postgresql', host: '127.0.0.1', port: pg.port, database: 'books', username: 'reader', tls: 'off' };
  const options = mailLaunchOptions(world, {
    hostOverrides: { ...imap.overrides },
    settings: { connectors: [shopConnectorFor(api), tunnelled, books] },
    bot: { tools: ['read_file', 'shop__list_products', 'tunnelled__list_products', 'books__query'] },
    server: {
      script: [
        { when: isReader, repeat: 10, text: READER_REPLY },
        { when: hasTools, toolCalls: [{ name: 'mail_search', args: {} }] },
        { when: hasTools, toolCalls: [{ name: 'shop__list_products', args: {} }] },
        { when: hasTools, toolCalls: [{ name: 'tunnelled__list_products', args: {} }] },
        { when: hasTools, toolCalls: [{ name: 'books__query', args: { sql: 'SELECT 42' } }] },
        { when: hasTools, toolCalls: [{ name: 'mail_draft', args: { to: ['ada@customer.example'], subject: 'Re: Order 4411', text: 'It is on its way.' } }] },
        { when: hasTools, text: 'Everything was looked up.' },
      ],
    },
  });
  // The settings seed above carries the sign-in client ids as well.
  (options.settings as Record<string, unknown>).integrations = { oauth: { google: { clientId: MOCK_CLIENT_ID }, microsoft: { clientId: MOCK_CLIENT_ID } } };
  const { app, page, server, dir } = await launch(options);
  let consoleText = '';
  app.process().stdout?.on('data', (chunk: Buffer) => (consoleText += chunk.toString('utf8')));
  app.process().stderr?.on('data', (chunk: Buffer) => (consoleText += chunk.toString('utf8')));
  await expect(page.getByTestId('chat-input')).toBeVisible();

  // Every kind of credential goes in the way the owner enters it.
  await page.evaluate(`window.waivebot.mail.setOAuthClient('gmail', ${JSON.stringify(MOCK_CLIENT_ID)}, ${JSON.stringify(CANARY.clientSecret)})`);
  const gmail = await signIn(page, 'gmail');
  const shop = await connectImap(page);
  await page.evaluate(`(async () => {
    const w = window.waivebot;
    await w.connectors.setSecret('shop', 'assistant', { bearer: ${JSON.stringify(CANARY.connectorKey)} });
    await w.connectors.setSecret('tunnelled', 'assistant', { bearer: ${JSON.stringify(CANARY.connectorKey)}, tunnelKey: ${JSON.stringify(ssh.clientKey)} });
    await w.connectors.setSecret('books', 'assistant', { dbPassword: ${JSON.stringify(CANARY.dbPassword)} });
  })()`);
  await waitForMail(page, gmail, 1);
  await waitForMail(page, shop, 1);
  await grantMail(page, gmail, 'assistant', { read: true, draft: true }, ['mail_search', 'mail_read', 'mail_draft']);
  await page.getByTestId('nav-chat').click();
  await send(page, 'Look everything up.');
  await expect(assistantText(page, 0)).toContainText('Everything was looked up.', { timeout: 30_000 });
  await turnOver(page);

  // Each one was really used: the mail services, the web service (directly and through the tunnel), and the database.
  expect(world.google.requests.length).toBeGreaterThan(0);
  expect(imap.mail.credentials.some((entry) => entry.ok)).toBe(true);
  expect(api.requests.filter((r) => r.path === '/api/products' && r.headers.authorization === `Bearer ${CANARY.connectorKey}`)).toHaveLength(2);
  expect(ssh.connections.some((connection) => connection.authenticated)).toBe(true);
  expect(pg.sessions.some((session) => session.signedIn)).toBe(true);
  expect(pg.received.some((sql) => /select 42/i.test(sql))).toBe(true);
  const tools = transcriptRecords(dir).filter((r) => r.kind === 'tool') as unknown as { ok: boolean; name: string }[];
  expect(tools.map((t) => [t.name, t.ok])).toEqual([['mail_search', true], ['shop__list_products', true], ['tunnelled__list_products', true], ['books__query', true], ['mail_draft', true]]);

  // The canaries: what was typed in, and what the sign-in server handed out.
  const sshKeyLines = ssh.clientKey.split('\n').filter((line) => line.length >= 40 && !line.startsWith('-----'));
  const accessTokens = [...world.google.requests, ...world.graph.requests].map((r) => (r.headers.authorization ?? '').replace(/^Bearer /i, '')).filter((token) => token !== '');
  const canaries = [...new Set([CANARY.clientSecret, CANARY.connectorKey, CANARY.dbPassword, IMAP_PASSWORD, ...world.oauth.liveRefreshTokens(), ...accessTokens, ...sshKeyLines])];
  expect(world.oauth.liveRefreshTokens().length).toBeGreaterThan(0);
  expect(accessTokens.length).toBeGreaterThan(0);
  expect(sshKeyLines.length).toBeGreaterThan(0);

  const files = everyFile(dir);
  const modelRequests = JSON.stringify(server.requests.map((r) => [r.path, r.headers, r.body]));
  const html = await page.content();
  const bridge = JSON.stringify(
    await page.evaluate(`(async () => {
      const w = window.waivebot;
      return [
        await w.settings.get(), await w.mail.status(), await w.mail.listDrafts(), await w.mail.listMessages({ mailboxId: ${JSON.stringify(gmail)}, limit: 50 }),
        await w.audit.list({}).catch(() => null), await w.sessions.list(), await w.approvals.list(), await w.approvals.grants(),
        await w.connectors.hasSecret('shop', 'assistant'), await w.connectors.verify('books', 'assistant'), await w.connectors.dbSchema('books', 'assistant'),
        await w.connectors.testCall({ connectorId: 'shop', botId: 'assistant', tool: 'shop__list_products', args: {} }),
        await w.connectors.testCall({ connectorId: 'tunnelled', botId: 'assistant', tool: 'tunnelled__list_products', args: {} }),
        await w.mail.hasOAuthClientSecret('gmail'), await w.vault.hasSecret('mock').catch(() => null),
      ];
    })()`),
  );
  for (const canary of canaries) {
    // The vault file is the one place a credential lives. (The test vault is not encrypted; a real one is.)
    expect(files.filter((entry) => !/^vault\.json/.test(entry.file) && entry.text.includes(canary)).map((entry) => entry.file)).toEqual([]);
    expect(modelRequests).not.toContain(canary);
    expect(transcriptText(dir)).not.toContain(canary);
    expect(JSON.stringify(auditLines(dir))).not.toContain(canary);
    expect(html).not.toContain(canary);
    expect(bridge).not.toContain(canary);
    expect(consoleText).not.toContain(canary);
  }
  // The control: the same search does find them in the vault file, so it would have found them elsewhere.
  // (The test vault stores each value as base64, twice over; a real one encrypts with the operating system's key store.)
  const stored = JSON.parse(readFileSync(join(dir, 'vault.json'), 'utf8')) as Record<string, { data: string }>;
  const unwrap = (data: string): string => Buffer.from(Buffer.from(data, 'base64').toString('utf8'), 'base64').toString('utf8');
  const vaultText = Object.values(stored).map((entry) => unwrap(entry.data)).join('\n');
  for (const canary of [CANARY.connectorKey, CANARY.dbPassword, CANARY.clientSecret, IMAP_PASSWORD, ...world.oauth.liveRefreshTokens()]) expect(vaultText).toContain(canary);
  // Neither form of what the vault holds is anywhere else on disk.
  for (const entry of Object.values(stored)) {
    expect(files.filter((file) => !/^vault\.json/.test(file.file) && (file.text.includes(entry.data) || file.text.includes(Buffer.from(entry.data, 'base64').toString('utf8')))).map((file) => file.file)).toEqual([]);
  }
  // E7, X-30: with no sending rule and no approval, nothing left any mailbox during all of that.
  expect(world.google.sent).toHaveLength(0);
  expect(world.graph.sent).toHaveLength(0);
  expect(imap.mail.delivered).toHaveLength(0);
});
