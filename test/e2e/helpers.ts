import { expect } from '@playwright/test';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MockLlmServer, RecordedRequest } from '../fixtures/mockLlmServer';
import { readUnlocked } from '../fixtures/platform';
import { SLOW_MACHINE } from '../fixtures/waits';

export function chatRequests(server: MockLlmServer): RecordedRequest[] {
  return server.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/chat/completions'));
}

/**
 * Stands still before a check that something did NOT happen in the running app (no window shown, no notice, no
 * further request to the model): the app offers nothing later to wait for that would show it. A real wait,
 * twice as long on a slow machine (a hosted runner, or Windows anywhere). Say at the call what would have
 * happened. What is expected to happen is never waited for this way: that is an `expect(...)` or an
 * `expect.poll(...)`, which end the moment it has.
 */
export function stillFor(page: Page, ms: number): Promise<void> {
  return page.waitForTimeout(SLOW_MACHINE ? ms * 2 : ms);
}

export async function send(page: Page, text: string): Promise<void> {
  await page.getByTestId('chat-input').fill(text);
  await page.getByTestId('send-button').click();
}

export function assistantText(page: Page, index: number): Locator {
  return page.getByTestId('message-assistant').nth(index).locator('.message-text');
}

export function hostPids(app: ElectronApplication): Promise<number[]> {
  return app.evaluate(({ app: electronApp }) =>
    electronApp
      .getAppMetrics()
      .filter((m) => m.type === 'Utility' && (m.serviceName === 'waivebot-agent-host' || m.name === 'waivebot-agent-host'))
      .map((m) => m.pid),
  );
}

export async function killHost(app: ElectronApplication): Promise<number> {
  const pids = await hostPids(app);
  expect(pids).toHaveLength(1);
  process.kill(pids[0]!, 'SIGKILL');
  return pids[0]!;
}

export async function waitForNewHost(app: ElectronApplication, oldPid: number): Promise<void> {
  await expect
    .poll(async () => {
      const now = await hostPids(app);
      return now.length === 1 && now[0] !== oldPid;
    }, { timeout: 15_000 })
    .toBe(true);
}

/**
 * How long the model list may take to arrive. A first listing that fails or comes back empty is asked for again
 * by the app after 0.5 s, 1 s, 2 s and 4 s (src/renderer/src/state/modelListRetry.ts), so the wait has to cover
 * those seven and a half seconds and the answers themselves. Doubled on a hosted runner, like every other limit.
 */
const PICKER_WAIT_MS = 12_000 * (process.env.CI ? 2 : 1);

export async function waitForPicker(page: Page, ref: string): Promise<void> {
  await expect(page.getByTestId('model-picker').locator(`option[value="${ref}"]`)).toHaveText(/mock-model$/, { timeout: PICKER_WAIT_MS });
}

/**
 * Picks a model in the chat's picker and waits until the choice counts. The picker shows what is saved (or pinned
 * to the conversation), not what was clicked, so it only has the new value once the app has taken it. A message
 * sent before that goes to the model that was chosen before: a person cannot be that quick, a test can.
 */
export async function pickModel(page: Page, model: string | { index: number }): Promise<string> {
  const picker = page.getByTestId('model-picker');
  const value = typeof model === 'string' ? model : ((await picker.locator('option').nth(model.index).getAttribute('value')) ?? '');
  expect(value, 'the model to pick').not.toBe('');
  await picker.selectOption(value);
  await expect(picker).toHaveValue(value);
  return value;
}

/**
 * Replaces the system-browser call with a recorder: the test machine has no
 * browser, and a test must not open pages on a developer's machine either.
 */
export async function recordExternalLinks(app: ElectronApplication): Promise<() => Promise<string[]>> {
  // The recorder itself is put in by launch(), for every test; here the list starts again from empty.
  await app.evaluate(() => {
    (globalThis as unknown as { __opened: string[] }).__opened.length = 0;
  });
  return () => app.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened);
}

export interface InputCounter {
  /** Clicks made through `tap`. */
  taps(): number;
  tap(target: Locator): Promise<void>;
  /** What the page itself saw: real clicks on controls, and keys pressed. */
  seen(): Promise<{ clicks: number; keys: number }>;
}

/**
 * Counts what the user had to do. The page-side counters are independent of
 * the test's own bookkeeping, so a click or keystroke the test forgot to
 * count still shows up.
 */
export async function countInput(page: Page): Promise<InputCounter> {
  await page.evaluate(`(() => {
    const seen = { clicks: 0, keys: 0 };
    window.__seen = seen;
    document.addEventListener('click', (e) => { if (e.isTrusted) seen.clicks += 1; }, true);
    document.addEventListener('keydown', (e) => { if (e.isTrusted) seen.keys += 1; }, true);
  })()`);
  let taps = 0;
  return {
    taps: () => taps,
    async tap(target) {
      await target.click();
      taps += 1;
    },
    seen: () => page.evaluate('window.__seen') as Promise<{ clicks: number; keys: number }>,
  };
}

/** Records every step the guide passes through, including ones too short to catch by polling. */
export async function recordGuideSteps(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(`(() => {
    const steps = [];
    window.__guideSteps = steps;
    const note = () => {
      const step = document.querySelector('[data-testid="guide"]')?.getAttribute('data-guide-step');
      if (step && steps.at(-1) !== step) steps.push(step);
    };
    note();
    new MutationObserver(note).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-guide-step'] });
  })()`);
  return () => page.evaluate('window.__guideSteps') as Promise<string[]>;
}

export function guideStep(page: Page, step: string): Locator {
  return page.locator(`[data-testid="guide"][data-guide-step="${step}"]`);
}

export function choice(page: Page, id: string): Locator {
  return page.getByTestId(`guide-choice-${id}`).first();
}

export function readSettings(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as Record<string, unknown>;
}

/** Every transcript line written so far, as raw text. */
export function transcriptText(dir: string): string {
  const sessions = join(dir, 'sessions');
  if (!existsSync(sessions)) return '';
  return readdirSync(sessions)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => readFileSync(join(sessions, f), 'utf8'))
    .join('\n');
}

/** Drops files onto the chat the way a drag from the file manager does. */
export async function dropFiles(page: Page, files: { name: string; type: string; text: string }[]): Promise<void> {
  await page.evaluate(
    `((files) => {
      const data = new DataTransfer();
      for (const f of files) data.items.add(new File([f.text], f.name, { type: f.type }));
      const target = document.querySelector('[data-testid="chat-drop"]');
      for (const type of ['dragenter', 'dragover', 'drop']) {
        target.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }));
      }
    })(${JSON.stringify(files)})`,
  );
}

/** A file in the bot's workspace as it is on disk now, or null when it does not exist. */
export function readWorkspaceFile(workspaceDir: string, relativePath: string): string | null {
  const file = join(workspaceDir, relativePath);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

/** The approvals inbox as stored by the main process, or null when nothing has been stored yet. */
export function approvalsFile(dir: string): unknown {
  const file = join(dir, 'approvals', 'inbox.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as unknown) : null;
}

/** Every line of the audit log written so far, parsed. */
export function auditLines(dir: string): Record<string, unknown>[] {
  const file = join(dir, 'audit', 'audit.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/**
 * The activity log, once it holds what is expected. The main process writes the log; many rows (a guard's, an
 * add-on's, the browser's, a goal's, mail's) it hears of from the agent host, which does not wait for the write
 * before it carries on. So such a row can land a moment after the page shows the work as done. Rows that are
 * expected are waited for with this; a check that something is NOT in the log reads `auditLines` afterwards.
 */
export async function auditOnce(dir: string, ready: (lines: Record<string, unknown>[]) => boolean, what: string): Promise<Record<string, unknown>[]> {
  await expect.poll(() => ready(auditLines(dir)), { message: `the activity log: ${what}` }).toBe(true);
  return auditLines(dir);
}

/** Every member the page can reach. A method added to the bridge must be added here on purpose. */
export const BRIDGE_MEMBERS: Record<string, string[]> = {
  settings: ['get', 'onChange', 'set'],
  vault: ['available', 'deleteSecret', 'hasSecret', 'onChanged', 'setSecret'],
  background: ['onNavigate', 'pendingPage', 'status'],
  updates: ['look', 'onChanged', 'open', 'status'],
  // The page starts a backup or a restore and is told how it goes. It names no file and is handed no secret.
  backup: ['apply', 'cancel', 'choose', 'discard', 'make', 'onChanged', 'open', 'restored', 'restoredSeen', 'sizes', 'status'],
  providers: [
    'applyContextFix',
    'cancelHealthCheck',
    // Added with the model download: the page names a row of the app's own list, never a model or an address.
    'cancelModelDownload',
    'contextFixOffer',
    'detect',
    'forgetScan',
    'healthCheck',
    'identify',
    'listModels',
    'modelDownload',
    'onHealthProgress',
    'onModelDownload',
    'onScanProgress',
    'revalidate',
    'scanNetwork',
    'selfCheck',
    'startModelDownload',
  ],
  app: ['botFolder', 'onHostReady', 'openExternal', 'pickFolder', 'startupNotices', 'systemInfo'],
  sessions: ['list', 'onChanged', 'read', 'remove'],
  // `learned`, `revokeLearned` and the two `onLearned…` came with learned trust: the page can list the learned
  // rules and take one back. Nothing here makes a rule or adds to a count.
  approvals: ['decide', 'grants', 'learned', 'list', 'onAnsweredElsewhere', 'onChanged', 'onLearnedChanged', 'onLearnedNotice', 'revokeGrant', 'revokeLearned'],
  audit: ['list', 'verify'],
  botSecrets: ['has', 'remove', 'set'],
  memory: [
    'applyProposal',
    'exportTo',
    'list',
    'meaning',
    'meaningModels',
    'onChanged',
    'onMeaning',
    'proposals',
    'read',
    'rejectProposal',
    'reset',
    'search',
    'write',
  ],
  reminders: ['done', 'due', 'later', 'onChanged', 'setToDiscord', 'setToTelegram', 'toDiscord', 'toTelegram'],
  routines: ['history', 'list', 'onChanged', 'onRunFinished', 'remove', 'runNow', 'save', 'status'],
  usage: ['onMeter', 'summary'],
  runs: ['list', 'onStatus', 'stop'],
  files: ['onChanged', 'readText', 'recentlyDeleted', 'restoreDeleted', 'restoreRevision', 'revisionText', 'revisions', 'saveReply', 'saveText', 'taskChanges', 'undoTask'],
  exec: ['status'],
  discord: ['approvePairing', 'checkToken', 'connect', 'denyPairing', 'disconnect', 'hasToken', 'onStatus', 'status'],
  mail: [
    'autodetect',
    'builtinOAuthClients',
    'cancelOAuth',
    'checkDav',
    'connectImap',
    'connectOAuth',
    'discardDraft',
    'disconnect',
    'hasOAuthClientSecret',
    'listDrafts',
    'listFolders',
    'listMessages',
    'onChanged',
    'onStatus',
    'previewAttachment',
    'purge',
    'readMessage',
    'releaseAttachment',
    'releaseHeld',
    'removeDav',
    'requestSend',
    'saveDav',
    'saveDraft',
    'setOAuthClient',
    'status',
    'syncNow',
  ],
  attachments: ['extract', 'prepareImage', 'preview', 'previewWorkspaceFile'],
  connectors: ['connectOAuth', 'dbSchema', 'hasOAuthClientSecret', 'hasSecret', 'importOpenApi', 'pickFile', 'probeHostKey', 'quickbooksCancel', 'quickbooksPaste', 'quickbooksSignIn', 'quickbooksSignInEnds', 'quickbooksSignOut', 'quickbooksStatus', 'removeSecret', 'setOAuthClientSecret', 'setSecret', 'sheetsLetAddRows', 'sheetsLookUp', 'sheetsSignIn', 'sheetsSignOut', 'testCall', 'verify'],
  runtime: ['cancelInstall', 'catalogue', 'hardware', 'install', 'onStatus', 'pickBinary', 'pickModel', 'remove', 'start', 'status', 'stop'],
  insights: ['friction', 'onReadiness', 'readiness', 'repairCounts'],
  traces: ['list', 'read'],
  fleet: ['board', 'dismissInbox', 'onChanged', 'startTask', 'stopTask'],
  gateway: ['approvePairing', 'checkToken', 'connect', 'denyPairing', 'disconnect', 'hasToken', 'onStatus', 'reconnect', 'status'],
  browser: ['close', 'hide', 'onStatus', 'show', 'status'],
  search: ['test'],
  serviceSecrets: ['has', 'remove', 'set'],
  mcp: ['authStatus', 'cancelSignIn', 'onStatus', 'reconnect', 'signIn', 'signOut', 'status'],
  plugins: ['install', 'list', 'onChanged', 'pickAndPreview', 'remove', 'setEnabled'],
  skills: ['applyProposal', 'approve', 'block', 'list', 'onChanged', 'pickAndInstall', 'proposals', 'rejectProposal', 'remove', 'review'],
  trust: ['decide', 'list', 'onChanged', 'pending', 'revoke'],
  importer: ['apply', 'chooseFolder', 'detect', 'exportBot', 'preview'],
  webhooks: ['hasSecret', 'newSecret', 'onStatus', 'setSecret', 'status'],
  // Phase 3.
  review: ['decide', 'discard', 'list', 'onChanged', 'read', 'status'],
  engines: ['detect', 'pickBinary', 'status'],
  flows: ['estimate', 'onChanged', 'read', 'resume', 'runs', 'start', 'stop'],
  goals: ['dismiss', 'list', 'onChanged', 'resume', 'start', 'stop', 'stopTask'],
  desktop: ['onStatus', 'status'],
  voice: ['onQuickEntry', 'speak', 'status', 'test', 'transcribe'],
  relay: ['cancelPairing', 'confirmPairing', 'onStatus', 'planLines', 'setLicence', 'startPairing', 'status', 'unpair'],
  signIn: ['cancel', 'signOut', 'start', 'status'],
  chat: ['abort', 'onEvent', 'send', 'setControls', 'steer', 'typing'],
};

export interface WireMessage {
  role: string;
  content: unknown;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface WireBody {
  model: string;
  messages: WireMessage[];
  tools?: { function: { name: string } }[];
  [key: string]: unknown;
}

/** The body of every chat request the mock model received, in order. */
export function chatBodies(server: MockLlmServer): WireBody[] {
  return chatRequests(server).map((r) => r.body as WireBody);
}

/** The text of a wire message, whether it was sent as a string or as parts. */
export function wireText(message: WireMessage | undefined): string {
  if (message === undefined) return '';
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return (message.content as { type?: string; text?: string }[]).map((part) => part.text ?? '').join('\n');
}

/** Every transcript record of every conversation, parsed, oldest file first. */
export function transcriptRecords(dir: string, prefix = ''): Record<string, unknown>[] {
  const sessions = join(dir, 'sessions');
  if (!existsSync(sessions)) return [];
  return readdirSync(sessions)
    .filter((f) => f.endsWith('.jsonl') && f.startsWith(prefix))
    .sort()
    .flatMap((f) =>
      readFileSync(join(sessions, f), 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    );
}

/** A tool card in the chat, by tool name. */
export function toolCard(page: Page, name: string): Locator {
  return page.locator(`[data-testid="tool-call"][data-tool-name="${name}"]`);
}

export async function openPlace(page: Page, place: 'chat' | 'approvals' | 'bots' | 'routines' | 'memory' | 'activity'): Promise<void> {
  await page.getByTestId(`nav-${place}`).click();
  if (place !== 'chat') await expect(page.getByTestId(`${place}-view`)).toBeVisible();
}

/**
 * Answers the first waiting approval the way a person would, in the approvals view, then returns to the chat.
 *
 * Returns only once the answered request has left the list. Without that, a second call made straight away can
 * find the request that was just answered still listed (the answer travels to the main process and back),
 * click it again, and return having answered nothing: the request that arrives next then waits for ever.
 */
export async function answerApproval(page: Page, choice: 'allow-once' | 'allow-task' | 'allow-always' | 'deny'): Promise<void> {
  await expect(page.getByTestId('approvals-badge')).toBeVisible();
  await openPlace(page, 'approvals');
  const first = page.getByTestId('approval-item').first();
  await expect(first).toBeVisible();
  const id = await first.getAttribute('data-approval-id');
  expect(id).not.toBeNull();
  const item = page.locator(`[data-testid="approval-item"][data-approval-id="${id ?? ''}"]`);
  await item.getByTestId(`approval-${choice}`).click();
  await expect(item).toHaveCount(0);
  await openPlace(page, 'chat');
}

/** A request shown where it belongs in the conversation: inside the card of the call that waits on it, or with the plan. */
export function inlineApproval(page: Page): Locator {
  return page.getByTestId('inline-approval');
}

/**
 * Answers the first approval waiting in the conversation the way a person would without leaving the chat: with the
 * buttons inside the call's own card. `within` narrows it to one card (one of two calls waiting in the same reply).
 *
 * Like `answerApproval`, it returns only once the answered request has left the conversation, so a second call made
 * straight away cannot click the request that was just answered.
 */
export async function answerApprovalInline(page: Page, choice: 'allow-once' | 'allow-task' | 'allow-always' | 'deny', within?: Locator): Promise<void> {
  const first = (within ?? page).getByTestId('inline-approval').first();
  await expect(first).toBeVisible();
  const id = await first.getAttribute('data-approval-id');
  expect(id).not.toBeNull();
  const card = page.locator(`[data-testid="inline-approval"][data-approval-id="${id ?? ''}"]`);
  await card.getByTestId(`approval-${choice}`).click();
  await expect(card).toHaveCount(0);
}

export interface SeenStates {
  /** Every status each tool card passed through, in order, as "tool:status". */
  tools(): Promise<string[]>;
  /** Every state the host reported for a running task, in order. */
  runs(): Promise<string[]>;
  /** Every page that was in front, in order, by the name on its menu entry. */
  pages(): Promise<string[]>;
}

/**
 * Records what the page showed, as it showed it: every status of every tool card, every state of a running task the
 * host reported, and every page that was in front. Kept by the page itself on every change it draws, so a state
 * that was on screen for one frame is in the list just as one that stayed. A test can then say "this was never
 * shown" without having to be looking at the right moment.
 */
export async function recordStates(page: Page): Promise<SeenStates> {
  await page.evaluate(`(() => {
    const seen = { tools: [], runs: [], pages: [] };
    window.__states = seen;
    const last = new WeakMap();
    const look = () => {
      for (const card of document.querySelectorAll('[data-testid="tool-call"]')) {
        const status = card.getAttribute('data-tool-status');
        if (last.get(card) === status) continue;
        last.set(card, status);
        seen.tools.push(card.getAttribute('data-tool-name') + ':' + status);
      }
      const current = document.querySelector('.nav-rail-current')?.getAttribute('data-testid');
      if (current && seen.pages.at(-1) !== current) seen.pages.push(current);
    };
    look();
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-tool-status', 'class'] });
    window.waivebot.runs.onStatus((runs) => {
      for (const run of runs) if (seen.runs.at(-1) !== run.state) seen.runs.push(run.state);
    });
  })()`);
  const read = (key: string) => (): Promise<string[]> => page.evaluate(`window.__states.${key}`) as Promise<string[]>;
  return { tools: read('tools'), runs: read('runs'), pages: read('pages') };
}

/** Waits until the turn is over and the composer is back. */
export async function turnOver(page: Page, timeout = 15_000): Promise<void> {
  await expect(page.getByTestId('send-button')).toBeVisible({ timeout });
  await expect(page.getByTestId('stop-button')).toHaveCount(0);
}

/** Add to `launch({ env })` so the main process keeps what it told the agent host (see src/main/hostTap.ts). */
export const HOST_TAP_ENV = { WAIVEBOT_TEST_HOST_TAP: '1' } as const;

interface HostTapGlobal {
  __waivebotHostTap?: { found(needles: readonly string[]): string[]; count(): number; broker(): { handles: number; requests: number; refused: number; rawReleases: Record<string, number> } };
}

/** Which of these texts appeared in any message main sent to the agent host. Needs HOST_TAP_ENV. */
export async function sentToHost(app: ElectronApplication, needles: readonly string[]): Promise<string[]> {
  return app.evaluate((_electron, list) => {
    const tap = (globalThis as HostTapGlobal).__waivebotHostTap;
    if (tap === undefined) throw new Error('the host tap is not on');
    // A tap that saw nothing proves nothing.
    if (tap.count() === 0) throw new Error('the host tap recorded no message');
    return tap.found(list);
  }, [...needles]);
}

/** What the credential broker did so far: requests it made, and how often each kind of secret left main as itself. */
export async function brokerStats(app: ElectronApplication): Promise<{ handles: number; requests: number; refused: number; rawReleases: Record<string, number> }> {
  return app.evaluate(() => {
    const tap = (globalThis as HostTapGlobal).__waivebotHostTap;
    if (tap === undefined) throw new Error('the host tap is not on');
    return tap.broker();
  });
}

/** Every text file the app wrote into its profile, except the vault (the one place a secret belongs). */
export function profileText(dir: string): string {
  const out: string[] = [];
  const walk = (folder: string, depth: number): void => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      const info = lstatSync(path);
      if (info.isDirectory()) {
        // Chromium's own folders (caches, its databases) are binary and written by the browser engine, not by the app.
        if (depth === 0 && /^(Cache|Code Cache|GPUCache|DawnCache|DawnGraphiteCache|DawnWebGPUCache|Dictionaries|Local Storage|Session Storage|Network|Partitions|Shared Dictionary|blob_storage|WebStorage|Crashpad|shared_proto_db|VideoDecodeStats|Service Worker)$/.test(name)) continue;
        walk(path, depth + 1);
      } else if (info.isFile() && info.size < 8_000_000 && !(depth === 0 && name === 'vault.json')) {
        // The app is still running: on Windows some of these files have bytes it has locked (see readUnlocked).
        out.push(readUnlocked(path));
      }
    }
  };
  walk(dir, 0);
  return out.join('\n');
}

/**
 * Waits until a settings change has reached the agent host. The settings file is written a moment before the host
 * is told, so a test that only watches the file can act too early. This waits for the main process to hold the
 * change (`holds` is the source of a function of the settings that returns true), then makes one call to the
 * host, which it answers only after everything sent before it, the new settings included.
 */
export async function settingsReachedHost(page: Page, holds = '() => true'): Promise<void> {
  await expect.poll(() => page.evaluate(`window.waivebot.settings.get().then((s) => (${holds})(s))`), { timeout: 10_000 }).toBe(true);
  await page.evaluate('window.waivebot.runs.list()');
}
