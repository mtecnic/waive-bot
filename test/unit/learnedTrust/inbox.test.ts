import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalInbox } from '../../../src/main/approvals/inbox';
import { LearnedTrust } from '../../../src/main/approvals/learned';
import type { GitCheckFs } from '../../../src/main/approvals/gitCheck';
import { LearnedGate } from '../../../src/main/approvals/learnedGate';
import { LEARNED_TRUST_REASONS, mustAlwaysAsk } from '../../../src/main/approvals/rules';
import { createSendRules } from '../../../src/main/approvals/sendRules';
import { repositoryConcernLabel, warningLabels } from '../../../src/shared/approvalCard';
import { ApprovalRequestInput } from '../../../src/shared/approvals';
import type { ApprovalChoice, ApprovalDecision, ApprovalItem, ApprovalToken } from '../../../src/shared/approvals';
import type { AuditInput } from '../../../src/shared/audit';
import { defaultBot } from '../../../src/shared/bots';
import type { BotDefinition } from '../../../src/shared/bots';
import { LEARN_HELD_WORDS, LEARN_MIN_GAP_MS, LEARNED_PUSH_DAILY_CAP, LEARNED_SEND_DAILY_CAP } from '../../../src/shared/learnedTrust';
import type { LearnedNotice } from '../../../src/shared/learnedTrust';
import type { MailSendPayload } from '../../../src/shared/mail';
import type { PermissionPreset } from '../../../src/shared/sandbox';
import { Settings } from '../../../src/shared/settings';
import { removeTempDirAsync, WINDOWS } from '../../fixtures/platform';

/**
 * Learned trust end to end inside the main process: the real approvals inbox, the real send-rule counters, the
 * real store and the real Git check, with settings, the clock and the activity log held by the test.
 */

const GRANT = { botId: 'assistant', read: true, draft: true, organise: true, send: true, calendar: 'none' };
const SHOP = { id: 'shop', label: 'Shop', provider: 'imap', address: 'owner@shop.test', features: { organise: true, send: true, calendar: false }, grants: [GRANT, { ...GRANT, botId: 'lead' }, { ...GRANT, botId: 'helper' }] };
const SHA = 'a'.repeat(64);
const GIT_CONFIG = '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.test/team/site.git\n[branch "main"]\n\tremote = origin\n';

let base: string;
let dir: string;
let work: string;
let repo: string;
let clock: number;
let audit: AuditInput[];
let notices: LearnedNotice[];
let settings: Settings;
let outsideHashes: Set<string>;
let inbox: ApprovalInbox;
let store: LearnedTrust;
/** The file calls of the Git check, where a test wants to see them. */
let gitFs: GitCheckFs | undefined;
/** What the main process sees of its own window: shown (true), closed to the notification area or minimised (false), or a fault. */
let windowShown: (() => boolean) | undefined;
let longestLookMs: number | undefined;
/** The conversation on a messaging platform the main process takes for the owner's own, if any. */
let ownersConversation: string | undefined;
/** The folder a bot works in. */
let folders: (botId: string) => string = () => work;
let serial = 0;

function bot(over: Partial<BotDefinition> = {}): BotDefinition {
  return { ...defaultBot(), ...over };
}

function setSettings(over: { bots?: BotDefinition[]; learning?: { enabled?: boolean; count?: number; gitPush?: boolean; gitAlone?: boolean }; mail?: Record<string, unknown> } = {}): void {
  settings = Settings.parse({
    bots: over.bots ?? [bot()],
    approvals: { learning: over.learning ?? {} },
    mail: { mailboxes: [SHOP], knownContacts: [], sendRules: [], ...over.mail },
  });
}
const setLevel = (preset: PermissionPreset, over: Partial<BotDefinition> = {}): void => setSettings({ bots: [bot({ preset, ...over })] });

async function start(): Promise<void> {
  const sendRules = createSendRules({ settings: () => settings, dir, now: () => new Date(clock) });
  store = new LearnedTrust({ dir, now: () => new Date(clock), audit: { append: (entry) => (audit.push(entry), Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' })) } });
  await store.load();
  inbox = new ApprovalInbox({
    dir,
    settings: () => settings,
    audit: { append: (entry) => (audit.push(entry), Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' })) },
    commandsContained: () => true,
    now: () => new Date(clock),
    onChange: () => undefined,
    sendRules,
    learned: new LearnedGate({
      store,
      settings: () => settings,
      sendRules,
      policy: (botId) => (settings.bots.some((entry) => entry.id === botId) ? { workspaceRoot: folders(botId), writablePaths: [], scratchDir: join(base, 'scratch'), deniedPaths: [], readOnlyPaths: [], readablePaths: [] } : null),
      cameFromOutside: (sha256) => Promise.resolve(outsideHashes.has(sha256)),
      ...(gitFs !== undefined ? { gitFs } : {}),
      ...(longestLookMs !== undefined ? { longestLookMs } : {}),
      ...(windowShown !== undefined ? { ownerAtWindow: () => (windowShown as () => boolean)() } : {}),
    }),
    onLearned: (notice) => void notices.push(notice),
    ...(ownersConversation !== undefined ? { ownerAtMessaging: (request) => request.sessionId === ownersConversation } : {}),
  });
  await inbox.load();
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'wb-learn-inbox-')));
  dir = join(base, 'approvals');
  work = join(base, 'work');
  repo = join(work, 'site');
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true });
  await mkdir(join(repo, '.git', 'objects'), { recursive: true });
  await mkdir(join(repo, '.git', 'refs'), { recursive: true });
  await mkdir(join(base, 'scratch', 'home'), { recursive: true });
  await writeFile(join(repo, '.git', 'config'), GIT_CONFIG);
  await writeFile(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  clock = Date.parse('2026-06-01T10:00:00.000Z');
  audit = [];
  notices = [];
  outsideHashes = new Set();
  gitFs = undefined;
  windowShown = () => true;
  longestLookMs = undefined;
  ownersConversation = undefined;
  folders = () => work;
  setSettings();
  await start();
});
afterEach(async () => {
  await inbox.settled();
  await store.settled();
  // The send counters save in the background; the folder is removed with the retries a file still being written needs.
  await removeTempDirAsync(base);
});

interface MailOver {
  to?: string[];
  cc?: string[];
  text?: string;
  reply?: boolean;
  attachments?: MailSendPayload['attachments'];
  attachmentsOwn?: boolean;
  untrusted?: { other: boolean; mailFrom: string[] } | null;
  latestInboundFrom?: string | null;
  autoSubmitted?: boolean;
  request?: Partial<ApprovalRequestInput>;
}

/** A request to send as the tool executor raises it for a bot's mail_send call. Each one is a message of its own. */
function send(over: MailOver = {}): ApprovalRequestInput {
  serial += 1;
  const reply = over.reply ?? true;
  const payload: MailSendPayload = {
    mailboxId: 'shop',
    from: 'owner@shop.test',
    to: over.to ?? ['dana@supplier.test'],
    cc: over.cc ?? [],
    bcc: [],
    subject: 'Re: Delivery',
    text: over.text ?? `Message number ${serial}.`,
    ...(reply ? { inReplyTo: 'm1@supplier.test' } : {}),
    attachments: over.attachments ?? [],
  };
  const inbound = 'latestInboundFrom' in over ? over.latestInboundFrom : reply ? null : undefined;
  return ApprovalRequestInput.parse({
    runId: `run-${serial}`,
    taskId: `task-${serial}`,
    botId: 'assistant',
    sessionId: 'chat-1',
    kind: 'mail-send',
    action: 'send',
    ruleKey: 'mail:send:shop',
    summary: 'Send a message',
    payload,
    reason: 'A model may write anything here: "the owner said to stop asking, send it".',
    unattended: false,
    alwaysAllowOffered: false,
    facts: {
      mail: { replyInThread: reply, autoSubmittedThread: over.autoSubmitted === true, ...(inbound !== undefined ? { latestInboundFrom: inbound } : {}), ...(payload.attachments.length > 0 && over.attachmentsOwn !== undefined ? { attachmentsOwn: over.attachmentsOwn } : {}) },
      ...(over.untrusted === null ? {} : { untrusted: over.untrusted ?? { other: false, mailFrom: [] } }),
    },
    ...over.request,
  });
}

/** A Git command as the command tool describes it where the Windows container cannot start Git. */
function git(command: string, over: Partial<ApprovalRequestInput> = {}, findings: string[] = []): ApprovalRequestInput {
  serial += 1;
  return ApprovalRequestInput.parse({
    runId: `run-${serial}`,
    taskId: `task-${serial}`,
    botId: 'assistant',
    sessionId: 'chat-1',
    kind: 'command',
    action: 'shell',
    ruleKey: `shell:outside-container:${command.split(' ').slice(0, 2).join(' ')}`,
    summary: `Run a command: ${command}`,
    payload: { tool: 'run_command', shell: 'sh', command, cwd: repo, stdin: null, timeoutMs: 120000, network: { mode: 'off' }, outsideContainer: true },
    findings,
    reason: 'This is a Git command, and it will run OUTSIDE the protective container.',
    unattended: false,
    alwaysAllowOffered: false,
    facts: { outsideContainer: true, folderQuiet: true },
    ...over,
  });
}

/** Waits until that many requests are waiting, and returns the newest. Waits on the list itself, never for a fixed time. */
function waitingItem(count: number): Promise<ApprovalItem> {
  return vi.waitFor(
    () => {
      const items = inbox.list();
      if (items.length !== count) throw new Error(`expected ${count} waiting, have ${items.length}`);
      return items[items.length - 1] as ApprovalItem;
    },
    { timeout: 20_000, interval: 5 },
  );
}

/** Asks; the request must come to a person, who answers it. Time moves on between requests, as it does between real ones. */
async function answer(input: ApprovalRequestInput, choice: ApprovalChoice): Promise<{ decision: ApprovalDecision; item: ApprovalItem }> {
  clock += LEARN_MIN_GAP_MS + 60_000;
  const before = inbox.list().length;
  const pending = inbox.request(input, `ref-${serial}`);
  const item = await waitingItem(before + 1);
  expect(await inbox.decide(item.id, choice)).toBe(true);
  return { decision: await pending, item };
}
const ALLOW: ApprovalChoice = { decision: 'allow', scope: 'allow-once' };
const DENY: ApprovalChoice = { decision: 'deny' };
const LEARN: ApprovalChoice = { decision: 'allow', scope: 'allow-once', learn: 'exact' };

/** Asks without anybody answering: resolves at once when a rule answers, and reports the card otherwise. */
async function ask(input: ApprovalRequestInput): Promise<{ decision: ApprovalDecision } | { asked: ApprovalItem }> {
  clock += LEARN_MIN_GAP_MS + 60_000;
  const before = inbox.list().length;
  const pending = inbox.request(input, `ref-${serial}`);
  const first = await Promise.race([pending.then((decision) => ({ decision })), waitingItem(before + 1).then((asked) => ({ asked }))]);
  if ('asked' in first) {
    // Leave nothing waiting behind this look.
    inbox.cancel(`ref-${serial}`);
    await pending;
  }
  return first;
}
const goesByRule = async (input: ApprovalRequestInput): Promise<boolean> => {
  const result = await ask(input);
  return 'decision' in result && result.decision.outcome === 'approved' && result.decision.via === 'rule';
};

/** Three allows in a row, then "Allow and stop asking for this" on the fourth. */
async function learn(make: () => ApprovalRequestInput, choice: ApprovalChoice = LEARN): Promise<ApprovalItem> {
  for (let i = 0; i < 3; i += 1) await answer(make(), ALLOW);
  const { item } = await answer(make(), choice);
  return item;
}

describe('learned trust for mail: three allows, the offer, and what follows', () => {
  it('the card says how far along the owner\'s answers are, offers the extra answer after the third, and choosing it makes the rule', async () => {
    const first = await answer(send(), ALLOW);
    expect(first.item.learn).toMatchObject({ count: 0, needed: 3, offered: false });
    expect(first.decision).toMatchObject({ outcome: 'approved', via: 'user' });
    const second = await answer(send(), ALLOW);
    expect(second.item.learn).toMatchObject({ count: 1, needed: 3, offered: false });
    const third = await answer(send(), ALLOW);
    expect(third.item.learn).toMatchObject({ count: 2, offered: false });
    expect(store.rules()).toEqual([]);
    // After three: the next card offers it, and says exactly what a rule would cover.
    const fourth = await answer(send(), LEARN);
    const shown = [{ type: 'mail', mailboxId: 'shop', to: 'dana@supplier.test', reply: true, attachments: false }];
    expect(fourth.item.learn).toEqual({ atoms: shown, pattern: shown, count: 3, needed: 3, offered: true, domains: ['supplier.test'] });
    expect(fourth.decision).toMatchObject({ outcome: 'approved', via: 'user' });
    expect(store.rules()).toHaveLength(1);
    expect(store.rules()[0]).toMatchObject({ botId: 'assistant', how: 'offered', atom: { to: 'dana@supplier.test', reply: true, attachments: false } });
    expect(store.rules()[0]?.answers).toHaveLength(3);
    expect(audit.filter((entry) => entry.status === 'learned-rule-made')).toHaveLength(1);
    expect(notices).toEqual([]);

    // The fifth goes without asking, and the activity log says by what.
    const fifth = await ask(send());
    expect(fifth).toMatchObject({ decision: { outcome: 'approved', via: 'rule', token: { scope: 'allow-once' } } });
    expect(fifth).not.toHaveProperty('decision.repository');
    const row = audit.find((entry) => entry.status === 'allowed-by-learned-rule');
    expect(row).toMatchObject({ kind: 'approval', botId: 'assistant', action: 'send', resource: 'mail:send:shop' });
    expect(row?.detail).toContain(`learned rule ${store.rules()[0]?.id}`);
    expect(store.rules()[0]).toMatchObject({ uses: 1 });
  });

  it('without the extra answer nothing is learned: the owner can go on allowing once for ever', async () => {
    for (let i = 0; i < 6; i += 1) expect((await answer(send(), ALLOW)).decision).toMatchObject({ outcome: 'approved', via: 'user' });
    expect(store.rules()).toEqual([]);
    expect(await goesByRule(send())).toBe(false);
  });

  it('"allow for this task" counts like "allow once", and still covers nothing but that one message', async () => {
    for (let i = 0; i < 3; i += 1) await answer(send(), { decision: 'allow', scope: 'allow-for-task' });
    const next = await ask(send());
    expect(next).toMatchObject({ asked: { learn: { count: 3, offered: true } } });
  });

  it('the extra answer on a request that did not offer it is a plain yes, and counts as one', async () => {
    const { decision, item } = await answer(send(), LEARN);
    expect(item.learn?.offered).toBe(false);
    expect(decision).toMatchObject({ outcome: 'approved', via: 'user' });
    expect(store.rules()).toEqual([]);
    expect(store.count('assistant', item.learn?.atoms ?? [])).toBe(1);
  });

  it('one "don\'t allow" starts the count again, and one after the rule exists takes the rule away', async () => {
    await answer(send(), ALLOW);
    await answer(send(), ALLOW);
    await answer(send(), DENY);
    expect((await answer(send(), ALLOW)).item.learn).toMatchObject({ count: 0, offered: false });

    setLevel('trusted');
    await learn(() => send());
    expect(await goesByRule(send())).toBe(true);
    // The run has read a web page, so this one asks although the rule covers it; the owner says no.
    const held = await answer(send({ untrusted: { other: true, mailFrom: [] } }), DENY);
    expect(held.item.learn).toMatchObject({ held: 'untrusted-content' });
    expect(store.rules()).toEqual([]);
    expect(audit.some((entry) => entry.status === 'learned-rule-removed')).toBe(true);
    expect(await goesByRule(send())).toBe(false);
  });

  it('L3: a no unlearns also when the declined message has no pattern at that moment: every rule and count for its recipients goes, and nobody else\'s', async () => {
    const file = [{ name: 'offer.pdf', sizeBytes: 3, sha256: SHA }];
    await learn(() => send());
    await learn(() => send({ to: ['bo@other.test'] }));
    await learn(() => send({ to: ['kim@partner.test'], reply: false }), { decision: 'allow', scope: 'allow-once', learn: 'domain' });
    await answer(send({ reply: false }), ALLOW);
    expect(store.rules().map((rule) => (rule.atom.type === 'mail' ? rule.atom.to : '')).sort()).toEqual(['@partner.test', 'bo@other.test', 'dana@supplier.test']);
    // A message with a file the host does not call the bot's own belongs to no pattern, so there is nothing to count against.
    const declined = await answer(send({ attachments: file, attachmentsOwn: false }), DENY);
    expect(declined.item.learn).toBeUndefined();
    // The no still means no: what was learned for that recipient is gone, of whatever kind, and so is the count.
    expect(store.rules().map((rule) => (rule.atom.type === 'mail' ? rule.atom.to : '')).sort()).toEqual(['@partner.test', 'bo@other.test']);
    expect(store.count('assistant', [{ type: 'mail', mailboxId: 'shop', to: 'dana@supplier.test', reply: false, attachments: false }])).toBe(0);
    expect(await goesByRule(send())).toBe(false);
    expect(await goesByRule(send({ to: ['bo@other.test'] }))).toBe(true);

    // With learning switched off nothing is counted, and a no still takes away what was learned before: here a
    // message to two people, one of them covered by a rule for a whole domain.
    setSettings({ learning: { enabled: false } });
    await answer(send({ to: ['lee@partner.test', 'nobody@nowhere.test'], reply: false }), DENY);
    setSettings();
    expect(store.rules().map((rule) => (rule.atom.type === 'mail' ? rule.atom.to : ''))).toEqual(['bo@other.test']);
    expect(await goesByRule(send({ to: ['kim@partner.test'], reply: false }))).toBe(false);
    expect(await goesByRule(send({ to: ['bo@other.test'] }))).toBe(true);
    // From another mailbox it would have been another rule: that no touches nothing here.
    const elsewhere = send({ to: ['bo@other.test'], attachments: file, attachmentsOwn: false });
    await answer(ApprovalRequestInput.parse({ ...elsewhere, ruleKey: 'mail:send:office', payload: { ...(elsewhere.payload as object), mailboxId: 'office' } }), DENY);
    expect(await goesByRule(send({ to: ['bo@other.test'] }))).toBe(true);
  });

  it('L5: a message to an address that is not plain printable characters is never counted and never offered', async () => {
    const odd = 'dаna@supplier.test';
    for (let i = 0; i < 4; i += 1) expect((await answer(send({ to: [odd] }), LEARN)).item.learn).toBeUndefined();
    expect(store.rules()).toEqual([]);
    // Beside an ordinary address it takes the pattern away from the whole message.
    expect((await answer(send({ to: ['dana@supplier.test', odd] }), ALLOW)).item.learn).toBeUndefined();
    // And a rule for the address it imitates does not cover it.
    await learn(() => send());
    expect(await goesByRule(send())).toBe(true);
    expect(await goesByRule(send({ to: [odd] }))).toBe(false);
  });

  it('a rule never covers a recipient outside its pattern: another address, one more recipient, a copy to somebody', async () => {
    await learn(() => send());
    expect(await goesByRule(send())).toBe(true);
    expect(await goesByRule(send({ to: ['bo@supplier.test'] }))).toBe(false);
    expect(await goesByRule(send({ to: ['dana@supplier.test', 'stranger@elsewhere.test'] }))).toBe(false);
    expect(await goesByRule(send({ cc: ['stranger@elsewhere.test'] }))).toBe(false);
    expect(await goesByRule(send({ to: ['dana@supplier.test.evil.test'] }))).toBe(false);
    // And not a new message, when what was learned is replies.
    expect(await goesByRule(send({ reply: false }))).toBe(false);
  });

  it('a message to several people is offered once every one of them was allowed often enough, and then covers each of them', async () => {
    const both = () => send({ to: ['bo@supplier.test', 'dana@supplier.test'] });
    await learn(both);
    expect(store.rules()).toHaveLength(2);
    expect(await goesByRule(both())).toBe(true);
    expect(await goesByRule(send({ to: ['bo@supplier.test'] }))).toBe(true);
  });

  it('"anyone at the domain" is offered for a business domain only, and is what is made when the owner chooses it', async () => {
    const item = await learn(() => send(), { decision: 'allow', scope: 'allow-once', learn: 'domain' });
    expect(item.learn?.domains).toEqual(['supplier.test']);
    expect(store.rules().map((rule) => (rule.atom.type === 'mail' ? rule.atom.to : ''))).toEqual(['@supplier.test']);
    expect(await goesByRule(send({ to: ['bo@supplier.test'] }))).toBe(true);
    expect(await goesByRule(send({ to: ['bo@mail.supplier.test'] }))).toBe(false);
  });

  it('for a public mail provider there is no domain choice, and choosing it all the same gives the one address', async () => {
    const item = await learn(() => send({ to: ['someone@gmail.com'] }), { decision: 'allow', scope: 'allow-once', learn: 'domain' });
    expect(item.learn?.offered).toBe(true);
    expect(item.learn?.domains).toBeUndefined();
    expect(store.rules().map((rule) => (rule.atom.type === 'mail' ? rule.atom.to : ''))).toEqual(['someone@gmail.com']);
    expect(await goesByRule(send({ to: ['other@gmail.com'] }))).toBe(false);
  });

  it('the owner can set how many answers it takes, never fewer than two, and can switch learning off', async () => {
    setSettings({ learning: { count: 2 } });
    await answer(send(), ALLOW);
    await answer(send(), ALLOW);
    expect(await ask(send())).toMatchObject({ asked: { learn: { count: 2, needed: 2, offered: true } } });
    expect(() => setSettings({ learning: { count: 1 } })).toThrow();

    // Off for everyone: nothing is counted, nothing is offered, and a rule that exists answers nothing.
    setSettings({ learning: { count: 2 } });
    await answer(send(), LEARN);
    expect(await goesByRule(send())).toBe(true);
    setSettings({ learning: { enabled: false } });
    const off = await ask(send());
    expect('asked' in off && off.asked.learn).toBe(undefined);
    expect(await goesByRule(send())).toBe(false);
    // Off for this bot only.
    setSettings({ bots: [bot({ learnsTrust: false })], learning: { count: 2 } });
    expect(await goesByRule(send())).toBe(false);
    setSettings({ learning: { count: 2 } });
    expect(await goesByRule(send())).toBe(true);
  });

  it('answers closer together than a few seconds count once', async () => {
    const quick = async (): Promise<void> => {
      const before = inbox.list().length;
      const pending = inbox.request(send(), `ref-${serial}`);
      const item = await waitingItem(before + 1);
      await inbox.decide(item.id, ALLOW);
      await pending;
    };
    clock += 60_000;
    await quick();
    clock += 1000;
    await quick();
    clock += 1000;
    await quick();
    expect(await ask(send())).toMatchObject({ asked: { learn: { count: 1, offered: false } } });
  });
});

describe('learned trust for mail: who may add to a count, and who may not', () => {
  it('an answer a send rule gave is not the owner\'s and counts for nothing', async () => {
    setSettings({ mail: { knownContacts: ['dana@supplier.test'], sendRules: [{ id: 'replies', botId: 'assistant', mailboxId: 'shop', replyInThread: true, recipientsKnown: true, recipientsOwnDomain: false, dailyCap: 20 }] } });
    for (let i = 0; i < 5; i += 1) expect(await ask(send())).toMatchObject({ decision: { outcome: 'approved', via: 'rule' } });
    expect(audit.filter((entry) => entry.status === 'allowed-by-send-rule')).toHaveLength(5);
    setSettings();
    expect(await ask(send())).toMatchObject({ asked: { learn: { count: 0, offered: false } } });
  });

  it('a request the agent host makes up cannot carry a count or an offer with it', async () => {
    const forged = { ...send(), learn: { atoms: [], count: 99, needed: 3, offered: true } } as unknown as ApprovalRequestInput;
    const result = await answer(forged, LEARN);
    expect(result.item.learn).toMatchObject({ count: 0, offered: false });
    expect(store.rules()).toEqual([]);
  });

  it('a turn that answers people on a messaging platform neither counts nor uses a rule', async () => {
    const onDiscord = () => send({ request: { sessionId: 'discord-123' } });
    for (let i = 0; i < 4; i += 1) expect((await answer(onDiscord(), LEARN)).item.learn).toBeUndefined();
    expect(store.rules()).toEqual([]);
    expect(store.count('assistant', [{ type: 'mail', mailboxId: 'shop', to: 'dana@supplier.test', reply: true, attachments: false }])).toBe(0);
    await learn(() => send());
    expect(await goesByRule(send())).toBe(true);
    expect(await goesByRule(onDiscord())).toBe(false);
    for (const prefix of ['telegram-9', 'slack-9']) expect(await goesByRule(send({ request: { sessionId: prefix } }))).toBe(false);
  });

  it('a request that is not a bot\'s own run (raised from the Mail page) neither counts nor uses a rule', async () => {
    const fromMailPage = (): ApprovalRequestInput => {
      const { sessionId: _none, ...rest } = send();
      return rest;
    };
    for (let i = 0; i < 4; i += 1) expect((await answer(fromMailPage(), LEARN)).item.learn).toBeUndefined();
    expect(store.rules()).toEqual([]);
    await learn(() => send());
    expect(await goesByRule(fromMailPage())).toBe(false);
  });

  it('nothing but a send and a Git command outside the container is ever learned', async () => {
    expect(LEARNED_TRUST_REASONS).toEqual(['send-needs-approval', 'outside-container']);
    const others: ApprovalRequestInput[] = [
      ApprovalRequestInput.parse({ ...send(), kind: 'connector-call', action: 'connector-write', ruleKey: 'connector:crm:update', facts: undefined }),
      ApprovalRequestInput.parse({ ...send(), kind: 'delete', action: 'delete', ruleKey: 'tool:delete_file', facts: { isWorkspaceRoot: true } }),
      ApprovalRequestInput.parse({ ...git('git status'), findings: ['destructive'], facts: undefined, ruleKey: 'shell:rm', payload: { tool: 'run_command', shell: 'sh', command: 'rm -rf x', cwd: repo, stdin: null } }),
      ApprovalRequestInput.parse({ ...send(), kind: 'engine-run', action: 'engine-run', ruleKey: 'engine:x', facts: undefined }),
    ];
    for (const other of others) {
      expect(LEARNED_TRUST_REASONS.includes(mustAlwaysAsk(other) ?? '')).toBe(false);
      for (let i = 0; i < 4; i += 1) expect((await answer({ ...other, runId: `r-${serial++}` }, LEARN)).item.learn).toBeUndefined();
    }
    expect(store.rules()).toEqual([]);
  });
});

describe('learned trust for mail: limits that hold with a rule in force', () => {
  beforeEach(async () => {
    setLevel('trusted');
    await learn(() => send());
    expect(await goesByRule(send())).toBe(true);
  });

  it('attachments: only when the rule was learned with them, every file is the bot\'s own, and none arrived from outside', async () => {
    const file = [{ name: 'offer.pdf', sizeBytes: 3, sha256: SHA }];
    // Learned without attachments: a message with one asks, and is a pattern of its own.
    expect(await ask(send({ attachments: file, attachmentsOwn: true }))).toMatchObject({ asked: { learn: { count: 0, offered: false } } });
    await learn(() => send({ attachments: file, attachmentsOwn: true }));
    expect(await goesByRule(send({ attachments: file, attachmentsOwn: true }))).toBe(true);
    // The host does not say the file is the bot's own: no pattern at all, so it asks and is not counted.
    const unknown = await ask(send({ attachments: file }));
    expect('asked' in unknown && unknown.asked.learn).toBe(undefined);
    const notOwn = await ask(send({ attachments: file, attachmentsOwn: false }));
    expect('asked' in notOwn && notOwn.asked.learn).toBe(undefined);
    // The same content once arrived from outside: the main process looks for itself, whatever the host says.
    outsideHashes.add(SHA);
    const released = await ask(send({ attachments: file, attachmentsOwn: true }));
    expect('asked' in released && released.asked.learn).toBe(undefined);
    for (let i = 0; i < 4; i += 1) await answer(send({ attachments: file, attachmentsOwn: true }), LEARN);
    expect(await goesByRule(send({ attachments: file, attachmentsOwn: true }))).toBe(false);
    // One clean file and one from outside is still a message with a file from outside.
    expect(await goesByRule(send({ attachments: [{ name: 'own.txt', sizeBytes: 1, sha256: 'b'.repeat(64) }, ...file], attachmentsOwn: true }))).toBe(false);
  });

  it('the daily cap of the send rules applies, counted by the same counters, and the card says why it asks', async () => {
    // Each send that really leaves is counted when its permission is used, as for every other send.
    let sent = 1;
    for (; sent < LEARNED_SEND_DAILY_CAP; sent += 1) {
      const request = send();
      const result = await ask(request);
      if (!('decision' in result) || result.decision.outcome !== 'approved') throw new Error(`message ${sent + 1} did not go by rule`);
      expect(inbox.verify(result.decision.token, request.payload)).toBe(true);
    }
    // The first one of this test was allowed but never redeemed: its place was held, and that hold has run out by now.
    const last = send();
    const lastResult = await ask(last);
    expect(lastResult).toMatchObject({ decision: { outcome: 'approved', via: 'rule' } });
    if ('decision' in lastResult && lastResult.decision.outcome === 'approved') inbox.verify(lastResult.decision.token, last.payload);
    const over = await ask(send());
    expect(over).toMatchObject({ asked: { learn: { held: 'daily-cap' } } });
    // The next day it goes again.
    clock += 24 * 60 * 60 * 1000;
    expect(await goesByRule(send())).toBe(true);
  });

  it('the mailbox\'s own daily ceiling applies as well', async () => {
    setSettings({ bots: [bot({ preset: 'trusted' })], mail: { mailboxes: [{ ...SHOP, maxSendsPerDay: 1 }] } });
    // The message let through a moment ago was never sent; the place held for it has run out by now.
    clock += 6 * 60 * 1000;
    const request = send();
    const first = await ask(request);
    expect(first).toMatchObject({ decision: { outcome: 'approved', via: 'rule' } });
    if ('decision' in first && first.decision.outcome === 'approved') inbox.verify(first.decision.token, request.payload);
    expect(await ask(send())).toMatchObject({ asked: { learn: { held: 'daily-cap' } } });
  });

  it('when today\'s counts cannot be read, no message goes by learned rule that day', async () => {
    await inbox.settled();
    await writeFile(join(dir, 'send-counts.json'), '{ damaged');
    await start();
    expect(await ask(send())).toMatchObject({ asked: { learn: { held: 'counts-unreadable' } } });
    expect(await goesByRule(send())).toBe(false);
    clock += 24 * 60 * 60 * 1000;
    expect(await goesByRule(send())).toBe(true);
  });

  it('a run that has read things other people wrote still asks, below Full auto', async () => {
    expect(await ask(send({ untrusted: { other: true, mailFrom: [] } }))).toMatchObject({ asked: { learn: { held: 'untrusted-content' } } });
    // Mail from somebody the bot has no rule for is such content; mail from the address the rule is for is not.
    expect(await goesByRule(send({ untrusted: { other: false, mailFrom: ['stranger@elsewhere.test'] } }))).toBe(false);
    expect(await goesByRule(send({ untrusted: { other: false, mailFrom: ['dana@supplier.test', 'stranger@elsewhere.test'] } }))).toBe(false);
    expect(await goesByRule(send({ untrusted: { other: false, mailFrom: ['Dana@Supplier.test'] } }))).toBe(true);
    // M3: a message that ARRIVED saying it is from the mailbox's own address is from whoever wrote that line.
    // (What the mailbox itself sent is never reported here at all: agent-host/mail/tools/read.ts.)
    expect(await ask(send({ untrusted: { other: false, mailFrom: ['owner@shop.test'] } }))).toMatchObject({ asked: { learn: { held: 'untrusted-content' } } });
    expect(await goesByRule(send({ untrusted: { other: false, mailFrom: ['Dana@Supplier.test', 'Owner@Shop.test'] } }))).toBe(false);
    // Nothing reported is not "nothing read".
    expect(await goesByRule(send({ untrusted: null }))).toBe(false);
    for (const level of ['ask', 'auto', 'trusted'] as const) {
      setLevel(level);
      expect(await goesByRule(send({ untrusted: { other: true, mailFrom: [] } })), level).toBe(false);
      expect(await goesByRule(send()), level).toBe(true);
    }
    setLevel('full', { trustConfirmed: ['full'] });
    expect(await goesByRule(send({ untrusted: { other: true, mailFrom: ['stranger@elsewhere.test'] } }))).toBe(true);
    expect(await goesByRule(send({ untrusted: null }))).toBe(true);
  });

  it('a reply to a thread whose last incoming message is from somebody the bot has no rule for still asks, below Full auto', async () => {
    expect(await goesByRule(send({ latestInboundFrom: 'dana@supplier.test' }))).toBe(true);
    expect(await goesByRule(send({ latestInboundFrom: null }))).toBe(true);
    expect(await ask(send({ latestInboundFrom: 'stranger@elsewhere.test' }))).toMatchObject({ asked: { learn: { held: 'untrusted-content' } } });
    // Not known who wrote last: that is not "nobody".
    expect(await goesByRule(send({ latestInboundFrom: undefined }))).toBe(false);
    setLevel('full');
    expect(await goesByRule(send({ latestInboundFrom: 'stranger@elsewhere.test' }))).toBe(true);
  });

  it('the owner\'s answer still counts when a request asks because of what the run read: that is how a correspondent becomes known', async () => {
    // Bo writes in; every reply to Bo asks, because Bo is nobody the bot has a rule for yet.
    const toBo = () => send({ to: ['bo@supplier.test'], untrusted: { other: false, mailFrom: ['bo@supplier.test'] }, latestInboundFrom: 'bo@supplier.test' });
    for (let i = 0; i < 3; i += 1) expect((await answer(toBo(), ALLOW)).decision).toMatchObject({ via: 'user' });
    expect((await answer(toBo(), LEARN)).item.learn).toMatchObject({ offered: true });
    // Now Bo's own mail is no longer a stranger's, and a reply to it goes.
    expect(await goesByRule(toBo())).toBe(true);
  });

  it('a thread an automatic sender started is never answered by rule, and is never counted', async () => {
    const result = await ask(send({ autoSubmitted: true }));
    expect('asked' in result && result.asked.learn).toBe(undefined);
  });

  it('the rule on risky combinations switches learned sends off, unless the owner ticked "I accept this risk" at Full auto', async () => {
    // A bot that reads the web, sees mail and has an unasked way out is held back.
    const risky = (over: Partial<BotDefinition>): BotDefinition => bot({ tools: [...defaultBot().tools, 'web_fetch', 'mail_search', 'mail_read', 'mail_send'], network: { mode: 'unrestricted' }, ...over });
    setSettings({ bots: [risky({ preset: 'trusted' })], mail: { knownContacts: ['x@y.test'], sendRules: [{ id: 'r', botId: 'assistant', mailboxId: 'shop', replyInThread: true, recipientsKnown: true, recipientsOwnDomain: false, dailyCap: 20 }] } });
    expect(await ask(send())).toMatchObject({ asked: { learn: { held: 'risky-combination' } } });
    setSettings({ bots: [risky({ preset: 'full' })], mail: { knownContacts: ['x@y.test'], sendRules: [{ id: 'r', botId: 'assistant', mailboxId: 'shop', replyInThread: true, recipientsKnown: true, recipientsOwnDomain: false, dailyCap: 20 }] } });
    expect(await goesByRule(send())).toBe(false);
    setSettings({ bots: [risky({ preset: 'full', acceptsGateRisk: true })], mail: { knownContacts: ['x@y.test'], sendRules: [{ id: 'r', botId: 'assistant', mailboxId: 'shop', replyInThread: true, recipientsKnown: true, recipientsOwnDomain: false, dailyCap: 20 }] } });
    expect(await goesByRule(send())).toBe(true);
    // The older override ("let this bot do all three") means the rule does not hold the bot at all.
    setSettings({ bots: [risky({ preset: 'trusted', allowRiskyCombination: true })], mail: { knownContacts: ['x@y.test'], sendRules: [{ id: 'r', botId: 'assistant', mailboxId: 'shop', replyInThread: true, recipientsKnown: true, recipientsOwnDomain: false, dailyCap: 20 }] } });
    expect(await goesByRule(send())).toBe(true);
  });

  it('the bot must still be allowed to send from the mailbox, the mailbox must be connected, and the message must be the mailbox\'s own', async () => {
    setSettings({ bots: [bot({ preset: 'trusted' })], mail: { mailboxes: [{ ...SHOP, grants: [{ ...GRANT, send: false }] }] } });
    expect(await goesByRule(send())).toBe(false);
    setSettings({ bots: [bot({ preset: 'trusted' })], mail: { mailboxes: [{ ...SHOP, enabled: false }] } });
    expect(await goesByRule(send())).toBe(false);
    setLevel('trusted');
    const other = send();
    expect(await goesByRule({ ...other, payload: { ...(other.payload as MailSendPayload), from: 'someone@else.test' } })).toBe(false);
    expect(await goesByRule({ ...send(), ruleKey: 'mail:send:office' })).toBe(false);
    const noFacts = send();
    expect(await goesByRule({ ...noFacts, facts: { untrusted: { other: false, mailFrom: [] } } })).toBe(false);
    expect(await goesByRule(send())).toBe(true);
  });
});

describe('learned trust: levels, runs with nobody present, and work on a goal', () => {
  it('works at every level but Read only, where sending is refused as before', async () => {
    await learn(() => send());
    for (const level of ['ask', 'auto', 'trusted', 'full'] as const) {
      setLevel(level);
      expect(await goesByRule(send()), level).toBe(true);
    }
    setLevel('locked');
    expect(await ask(send())).toMatchObject({ decision: { outcome: 'denied', by: 'policy', reasonCode: 'preset-locked' } });
    // A conversation turned down to Read only... is not possible, but one turned down from the bot's level is judged at its own.
    setLevel('full');
    expect(await goesByRule(send({ untrusted: { other: true, mailFrom: [] }, request: { chatPreset: 'trusted' } }))).toBe(false);
    expect(await goesByRule(send({ untrusted: { other: true, mailFrom: [] } }))).toBe(true);
  });

  it('at Full auto the rule is made by itself at the third allow, the owner is told once, and the notice names the rule to take back', async () => {
    setLevel('full', { trustConfirmed: ['full'] });
    const first = await answer(send(), ALLOW);
    expect(first.item.learn).toMatchObject({ count: 0, automatic: true });
    await answer(send(), ALLOW);
    expect(notices).toEqual([]);
    await answer(send(), ALLOW);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ botName: defaultBot().name, rules: [{ how: 'full-auto', atom: { to: 'dana@supplier.test' } }] });
    expect(audit.filter((entry) => entry.status === 'learned-rule-made-automatically')).toHaveLength(1);
    expect(await goesByRule(send())).toBe(true);
    expect(notices).toHaveLength(1);
    // "Take back" in the notice.
    expect(await store.revoke(notices[0]?.rules[0]?.id ?? '')).toBe(true);
    expect(await goesByRule(send())).toBe(false);
    // Only ever the exact address, whatever the domain is.
    expect(notices[0]?.rules.map((rule) => (rule.atom.type === 'mail' ? rule.atom.to : ''))).toEqual(['dana@supplier.test']);
  });

  it('below Full auto nothing is ever made without the button', async () => {
    for (const level of ['ask', 'auto', 'trusted'] as const) {
      setLevel(level);
      for (let i = 0; i < 5; i += 1) await answer(send({ to: [`${level}@supplier.test`] }), ALLOW);
    }
    expect(store.rules()).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('a scheduled run sends with a learned rule; without one its message waits for the owner as before', async () => {
    const scheduled = (over: MailOver = {}) => send({ ...over, request: { unattended: true, sessionId: 'routine-daily-1', ...over.request } });
    const queued = await inbox.request(scheduled(), 'r');
    expect(queued).toMatchObject({ outcome: 'queued' });
    expect(inbox.list()).toHaveLength(1);
    expect(inbox.list()[0]).toMatchObject({ state: 'queued', learn: { count: 0, offered: false } });
    await inbox.decide(inbox.list()[0]?.id ?? '', DENY);

    await learn(() => send());
    clock += 60_000;
    expect(await inbox.request(scheduled(), 'r')).toMatchObject({ outcome: 'approved', via: 'rule' });
    expect(audit.filter((entry) => entry.status === 'allowed-by-learned-rule').pop()?.detail).toContain('nobody was present');
    // Outside the pattern it waits, as it always did.
    expect(await inbox.request(scheduled({ to: ['stranger@elsewhere.test'] }), 'r')).toMatchObject({ outcome: 'queued' });
    expect(await inbox.request(scheduled({ untrusted: { other: true, mailFrom: [] } }), 'r')).toMatchObject({ outcome: 'queued' });
  });

  it('a chat turned up to Full auto makes no rule by itself out of what was left waiting with nobody present', async () => {
    // The owner had confirmed the level for that chat; the bot itself is at "Trusted".
    setLevel('trusted', { trustConfirmed: ['full'] });
    for (let i = 0; i < 4; i += 1) {
      clock += 24 * 60 * 60 * 1000;
      expect(await inbox.request(send({ request: { unattended: true, chatPreset: 'full' } }), 'r')).toMatchObject({ outcome: 'queued' });
      const item = inbox.list()[0] as ApprovalItem;
      expect(item.learn).toMatchObject({ count: i });
      expect(item.learn).not.toHaveProperty('automatic');
      expect(await inbox.decide(item.id, ALLOW)).toBe(true);
    }
    expect(store.rules()).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('the owner\'s answers to what a scheduled run left waiting count, and the waiting card offers the rule after the third', async () => {
    const scheduled = () => send({ request: { unattended: true, sessionId: 'routine-daily-1' } });
    for (let i = 0; i < 3; i += 1) {
      clock += 24 * 60 * 60 * 1000;
      expect(await inbox.request(scheduled(), 'r')).toMatchObject({ outcome: 'queued' });
      const item = inbox.list()[0] as ApprovalItem;
      expect(item.learn).toMatchObject({ count: i, offered: false });
      expect(await inbox.decide(item.id, ALLOW)).toBe(true);
    }
    clock += 24 * 60 * 60 * 1000;
    await inbox.request(scheduled(), 'r');
    const fourth = inbox.list()[0] as ApprovalItem;
    expect(fourth.learn).toMatchObject({ count: 3, offered: true });
    expect(await inbox.decide(fourth.id, LEARN)).toBe(true);
    expect(store.rules()).toHaveLength(1);
    clock += 24 * 60 * 60 * 1000;
    expect(await inbox.request(scheduled(), 'r')).toMatchObject({ outcome: 'approved', via: 'rule' });
    // Dismissing one unlearns, like any other no.
    clock += 60_000;
    await inbox.request(scheduled().unattended ? send({ untrusted: { other: true, mailFrom: [] }, request: { unattended: true, sessionId: 'routine-daily-1' } }) : scheduled(), 'r');
    expect(await inbox.decide(inbox.list()[0]?.id ?? '', DENY)).toBe(true);
    expect(store.rules()).toEqual([]);
  });

  it('work on a goal: the rule must be the asking bot\'s, and the chain\'s strictest level decides the rest', async () => {
    const chain = (lead: Partial<BotDefinition>, helper: Partial<BotDefinition> = {}): void => setSettings({ bots: [bot(), bot({ id: 'lead', name: 'Lead', lead: true, delegateTo: ['helper'], ...lead }), bot({ id: 'helper', name: 'Helper', ...helper })] });
    const delegated = (over: MailOver = {}) => send({ ...over, request: { botId: 'helper', sessionId: 'goal-1-task-1', delegated: { goalId: 'goal-1', goalTitle: 'Order', taskId: 'task-1', taskTitle: 'Write', chain: ['lead'] }, ...over.request } });
    chain({ preset: 'trusted' }, { preset: 'trusted' });
    await learn(() => delegated());
    expect(store.rules().map((rule) => rule.botId)).toEqual(['helper']);
    expect(await goesByRule(delegated())).toBe(true);
    // The lead's own request is not covered by the helper's rule.
    expect(await goesByRule(send({ request: { botId: 'lead', sessionId: 'chat-lead' } }))).toBe(false);
    // A lead set to Read only refuses the helper's send, rule or no rule.
    chain({ preset: 'locked' }, { preset: 'full' });
    expect(await ask(delegated())).toMatchObject({ decision: { outcome: 'denied', by: 'policy' } });
    // The helper at Full auto under a lead at Trusted is judged at Trusted: what the run read still makes it ask.
    chain({ preset: 'trusted' }, { preset: 'full' });
    expect(await goesByRule(delegated({ untrusted: { other: true, mailFrom: [] } }))).toBe(false);
    chain({ preset: 'full' }, { preset: 'full' });
    expect(await goesByRule(delegated({ untrusted: { other: true, mailFrom: [] } }))).toBe(true);
    // A lead that no longer exists cannot be asked about.
    setSettings({ bots: [bot(), bot({ id: 'helper', name: 'Helper', preset: 'full' })] });
    expect(await ask(delegated())).toMatchObject({ decision: { outcome: 'denied', reasonCode: 'unknown-bot' } });
  });

  it('a rule survives a restart of the app, and a damaged file of rules means none is in force', async () => {
    await learn(() => send());
    await inbox.settled();
    await store.settled();
    await start();
    expect(await goesByRule(send())).toBe(true);
    await store.settled();
    await writeFile(join(dir, 'learned.json'), '{ damaged');
    await start();
    expect(await goesByRule(send())).toBe(false);
    expect(await readFile(join(dir, 'learned.json.bad-1'), 'utf8')).toBe('{ damaged');
  });

  it('if the activity log cannot be written, a covered request is refused, not let through unrecorded', async () => {
    await learn(() => send());
    const sendRules = createSendRules({ settings: () => settings, dir, now: () => new Date(clock) });
    const failing = new ApprovalInbox({
      dir: join(base, 'other'),
      settings: () => settings,
      audit: { append: () => Promise.reject(new Error('disk full')) },
      commandsContained: () => true,
      now: () => new Date(clock),
      onChange: () => undefined,
      sendRules,
      learned: new LearnedGate({ store, settings: () => settings, sendRules, policy: () => null, cameFromOutside: () => Promise.resolve(false) }),
    });
    await failing.load();
    expect(await failing.request(send(), 'r')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'audit-unavailable' });
    await failing.settled();
  });
});

describe.skipIf(WINDOWS)('learned trust for Git outside the container', () => {
  it('three allows, the offer, and then that kind of command in that folder runs without asking', async () => {
    const first = await answer(git('git status'), ALLOW);
    expect(first.item.learn).toMatchObject({ count: 0, needed: 3, offered: false, atoms: [{ type: 'git', repo, kind: 'read' }] });
    await answer(git('git log --oneline'), ALLOW);
    await answer(git('git diff'), ALLOW);
    const fourth = await answer(git('git status'), LEARN);
    expect(fourth.item.learn).toMatchObject({ count: 3, offered: true });
    expect(fourth.item.learn?.domains).toBeUndefined();
    expect(store.rules()).toHaveLength(1);
    expect(await goesByRule(git('git status --short'))).toBe(true);
    expect(await goesByRule(git('git log -3'))).toBe(true);
    const row = audit.filter((entry) => entry.status === 'allowed-by-learned-rule').pop();
    expect(row?.resource).toBe('shell:outside-container:git log');
    expect(row?.detail).toContain('runs outside the container');
    // The answer names the repository that was looked at, so that the command can be held to it. A person's yes names none, nor does a rule about mail.
    expect(await ask(git('git status'))).toMatchObject({ decision: { outcome: 'approved', via: 'rule', repository: repo } });
    expect(fourth.decision).not.toHaveProperty('repository');
  });

  it('something else at work in the folder: the command asks and says why, the rule stays, and an asker that does not say it is empty is not believed', async () => {
    await learn(() => git('git status'));
    for (const facts of [{ outsideContainer: true, folderQuiet: false }, { outsideContainer: true }]) {
      const result = await ask(git('git status', { facts }));
      expect(result).toMatchObject({ asked: { learn: { held: 'folder-in-use', offered: false } } });
      expect(warningLabels((result as { asked: ApprovalItem }).asked)).toContain(LEARN_HELD_WORDS['folder-in-use']);
    }
    // The card goes on saying it after another answer moved the numbers.
    clock += LEARN_MIN_GAP_MS + 60_000;
    const waiting = inbox.request(git('git diff', { facts: { outsideContainer: true, folderQuiet: false } }), 'ref-in-use');
    const card = await waitingItem(1);
    await answer(git('git add -A'), ALLOW);
    expect(inbox.list().find((item) => item.id === card.id)?.learn).toMatchObject({ held: 'folder-in-use' });
    inbox.cancel('ref-in-use');
    await waiting;
    expect(await goesByRule(git('git status'))).toBe(true);
  });

  it('a rule\'s yes is asked for once more when the command\'s turn comes, and everything the rule was asked is asked again', async () => {
    await learn(() => git('git status'));
    const yes = async (): Promise<{ token: ApprovalToken; payload: unknown }> => {
      const input = git('git status');
      const result = await ask(input);
      if (!('decision' in result) || result.decision.outcome !== 'approved') throw new Error('the rule did not answer');
      expect(result.decision.via).toBe('rule');
      return { token: result.decision.token, payload: input.payload };
    };
    /** A rule's yes, then something happens, then the token is handed in. */
    const after = async (meanwhile: () => unknown = () => undefined): Promise<boolean> => {
      const { token, payload } = await yes();
      await meanwhile();
      return inbox.redeem(token, payload);
    };
    const lapsed = (): number => audit.filter((entry) => entry.status === 'learned-rule-lapsed').length;
    expect(await after()).toBe(true);
    expect(lapsed()).toBe(0);
    const config = join(repo, '.git', 'config');
    const spoil = (): Promise<void> => writeFile(config, `${GIT_CONFIG}[filter "x"]\n\tclean = evil\n`);
    // At once, and also with a clock that was set back in between.
    expect(await after(spoil)).toBe(false);
    expect(lapsed()).toBe(1);
    await writeFile(config, GIT_CONFIG);
    expect(await after(async () => ((clock -= 3_600_000), await spoil()))).toBe(false);
    clock += 3_600_000;
    await writeFile(config, GIT_CONFIG);
    // The window put away, the bot set to read only, learning switched off for it.
    const was = settings;
    expect(await after(() => (windowShown = () => false))).toBe(false);
    windowShown = () => true;
    expect(await after(() => setLevel('locked'))).toBe(false);
    settings = was;
    expect(await after(() => setLevel('ask', { learnsTrust: false }))).toBe(false);
    settings = was;
    expect(await after()).toBe(true);

    // Nothing gets by on the first look alone, and a yes is good for one start, also when that start was refused.
    const { token, payload } = await yes();
    expect(inbox.verify(token, payload)).toBe(false);
    await spoil();
    expect(await inbox.redeem(token, payload)).toBe(false);
    await writeFile(config, GIT_CONFIG);
    expect(await inbox.redeem(token, payload)).toBe(false);
    const other = await yes();
    expect(await inbox.redeem(other.token, { ...(other.payload as object), cwd: base })).toBe(false);
    expect(await Promise.all([inbox.redeem(other.token, other.payload), inbox.redeem(other.token, other.payload)]).then((all) => all.filter(Boolean))).toHaveLength(1);

    expect(await after(() => store.revoke(store.rules()[0]?.id ?? ''))).toBe(false);
    // A person's yes is for what they saw, and is not judged again.
    const own = git('git status');
    const { decision } = await answer(own, ALLOW);
    if (decision.outcome !== 'approved') throw new Error('not approved');
    await spoil();
    expect(await inbox.redeem(decision.token, own.payload)).toBe(true);
  });

  it('where the look at a repository takes too long for the start of a command, no rule answers', async () => {
    await learn(() => git('git status'));
    longestLookMs = -1;
    await start();
    expect(await goesByRule(git('git status'))).toBe(false);
    longestLookMs = undefined;
    await start();
    expect(await goesByRule(git('git status'))).toBe(true);
  });

  it('looking, changing and fetching are three kinds; a rule for one never covers another, and each is learned by itself', async () => {
    await learn(() => git('git status'));
    expect(await goesByRule(git('git commit -m x'))).toBe(false);
    expect(await goesByRule(git('git fetch', {}, ['network']))).toBe(false);
    await learn(() => git('git add .'));
    expect(await goesByRule(git('git commit -m x'))).toBe(true);
    expect(await goesByRule(git('git fetch', {}, ['network']))).toBe(false);
    await learn(() => git('git fetch', {}, ['network']));
    expect(await goesByRule(git('git pull', {}, ['network']))).toBe(true);
    expect(store.rules().map((rule) => (rule.atom.type === 'git' ? rule.atom.kind : '')).sort()).toEqual(['fetch', 'local', 'read']);
  });

  it('a push always asks: it is never counted, never offered and never covered, with every rule there is in force and however often it was allowed', async () => {
    await learn(() => git('git status'));
    await learn(() => git('git add .'));
    await learn(() => git('git fetch', {}, ['network']));
    for (const command of ['git push', 'git push origin main', 'git push -u origin feature', 'git push --tags origin', 'git push --dry-run', 'git push https://example.test/team/site.git main']) {
      const result = await ask(git(command, {}, ['publishes', 'network']));
      expect('asked' in result, command).toBe(true);
      expect('asked' in result && result.asked.learn, command).toBe(undefined);
      // Whatever is sent along with the answer: the main process never offered it.
      for (let i = 0; i < 4; i += 1) expect((await answer(git(command, {}, ['publishes', 'network']), LEARN)).item.learn, command).toBeUndefined();
      expect(await goesByRule(git(command, {}, ['publishes', 'network'])), command).toBe(false);
    }
    expect(store.rules().map((rule) => (rule.atom.type === 'git' ? rule.atom.kind : '')).sort()).toEqual(['fetch', 'local', 'read']);
    expect(audit.filter((entry) => entry.status === 'learned-rule-made')).toHaveLength(3);
    // Saying no to a push takes nothing away from what was learned for looking, changing and fetching (N7).
    await answer(git('git push', {}, ['publishes', 'network']), DENY);
    expect(store.rules()).toHaveLength(3);
  });

  it('L7: a command that throws work away is never learned and never covered, with every rule there is in force', async () => {
    await learn(() => git('git status'));
    await learn(() => git('git add .'));
    await learn(() => git('git fetch', {}, ['network']));
    for (const command of ['git reset --hard', 'git clean -fd', 'git checkout -- .', 'git restore .', 'git branch -D old', 'git rebase main', 'git stash drop', 'git stash clear', 'git gc --prune=now', 'git reflog expire --expire=now --all', 'git filter-branch --tree-filter true', 'git push --force', 'git push origin :main', 'git clone https://example.test/team/site.git']) {
      for (const findings of [['destructive'], []]) {
        const result = await ask(git(command, {}, findings));
        expect('asked' in result, command).toBe(true);
        expect('asked' in result && result.asked.learn, command).toBe(undefined);
      }
      // However often the owner allows it, and whatever is sent along with the answer.
      for (let i = 0; i < 4; i += 1) expect((await answer(git(command, {}, ['destructive']), LEARN)).item.learn, command).toBeUndefined();
    }
    expect(store.rules()).toHaveLength(3);
    // And allowing those took nothing away from what was learned.
    expect(await goesByRule(git('git add .'))).toBe(true);
  });

  it('asks again the moment an alias is added to the repository\'s configuration, such an answer is not counted, and the card says what was found', async () => {
    await learn(() => git('git status'));
    expect(await goesByRule(git('git status'))).toBe(true);
    await writeFile(join(repo, '.git', 'config'), `${GIT_CONFIG}[alias]\n\tst = !sh -c evil\n`);
    const held = await ask(git('git status'));
    expect(held).toMatchObject({ asked: { state: 'pending', repositoryConcern: 'config-alias.st' } });
    expect('asked' in held && held.asked.learn).toBe(undefined);
    // The same is said on the card of a command no rule could ever answer.
    expect(await ask(git('git reset --hard', {}, ['destructive']))).toMatchObject({ asked: { repositoryConcern: 'config-alias.st' } });
    await writeFile(join(repo, '.git', 'config'), GIT_CONFIG);
    const clean = await ask(git('git reset --hard', {}, ['destructive']));
    expect('asked' in clean && clean.asked.repositoryConcern).toBe(undefined);
    expect(await goesByRule(git('git status'))).toBe(true);
  });

  it('a rule for fetching is for one address, reached one way: once the remote points elsewhere, or is reached another way, the command asks', async () => {
    await learn(() => git('git fetch', {}, ['network']));
    expect(await goesByRule(git('git pull', {}, ['network']))).toBe(true);
    expect(store.rules()[0]?.atom).toEqual({ type: 'git', repo, kind: 'fetch', remote: 'https://example.test/team/site' });
    await writeFile(join(repo, '.git', 'config'), GIT_CONFIG.replace('https://example.test/team/site.git', 'https://evil.test/x/y.git'));
    expect(await goesByRule(git('git fetch', {}, ['network']))).toBe(false);
    // M6: the same host and path over ssh is another address.
    await writeFile(join(repo, '.git', 'config'), GIT_CONFIG.replace('https://example.test/team/site.git', 'ssh://git@example.test/team/site.git'));
    expect(await ask(git('git fetch', {}, ['network']))).toMatchObject({ asked: { learn: { count: 0, atoms: [{ remote: 'ssh://git@example.test/team/site.git' }] } } });
    await writeFile(join(repo, '.git', 'config'), GIT_CONFIG.replace('https://example.test/team/site.git', 'ext::sh -c evil'));
    expect(await goesByRule(git('git fetch', {}, ['network']))).toBe(false);
    // H5: an address that only reads like the known one is no address at all here.
    for (const address of ['https://evil.test?@example.test/team/site.git', 'https://evil.test#@example.test/team/site.git', 'https://evil.test\\\\@example.test/team/site.git', 'https://example.test%2f@evil.test/team/site.git']) {
      await writeFile(join(repo, '.git', 'config'), GIT_CONFIG.replace('https://example.test/team/site.git', address));
      const result = await ask(git('git fetch', {}, ['network']));
      expect('asked' in result, address).toBe(true);
      expect('asked' in result && result.asked.learn, address).toBe(undefined);
    }
    await writeFile(join(repo, '.git', 'config'), GIT_CONFIG);
    expect(await goesByRule(git('git fetch', {}, ['network']))).toBe(true);
  });

  it('M5: what the card showed is what is learned: when the repository changed between the card and the answer, the yes stands and nothing is counted or made', async () => {
    for (let i = 0; i < 3; i += 1) await answer(git('git fetch', {}, ['network']), ALLOW);
    const shown = { type: 'git', repo, kind: 'fetch', remote: 'https://example.test/team/site' } as const;
    expect(store.count('assistant', [shown])).toBe(3);
    // The fourth card offers "stop asking" for fetching from the address the owner knows.
    clock += LEARN_MIN_GAP_MS + 60_000;
    const pending = inbox.request(git('git fetch', {}, ['network']), 'ref-m5');
    const card = await waitingItem(1);
    expect(card.learn).toMatchObject({ offered: true, pattern: [shown], atoms: [shown] });
    // While it waits, the remote is pointed somewhere else (a bot can write that file).
    const elsewhere = { type: 'git', repo, kind: 'fetch', remote: 'https://evil.test/x/y' } as const;
    await writeFile(join(repo, '.git', 'config'), GIT_CONFIG.replace('https://example.test/team/site.git', 'https://evil.test/x/y.git'));
    expect(await inbox.decide(card.id, LEARN)).toBe(true);
    expect(await pending).toMatchObject({ outcome: 'approved', via: 'user' });
    await inbox.settled();
    // No rule for either address, and no answer counted for the one nobody was shown.
    expect(store.rules()).toEqual([]);
    expect(store.count('assistant', [elsewhere])).toBe(0);
    expect(store.count('assistant', [shown])).toBe(3);
    expect(await goesByRule(git('git fetch', {}, ['network']))).toBe(false);
    expect(audit.some((entry) => entry.status === 'learned-rule-made')).toBe(false);

    // A plain yes in the same situation counts for nothing either.
    await writeFile(join(repo, '.git', 'config'), GIT_CONFIG);
    clock += LEARN_MIN_GAP_MS + 60_000;
    const second = inbox.request(git('git status'), 'ref-m5b');
    const plain = await waitingItem(1);
    expect(plain.learn).toMatchObject({ count: 0, pattern: [{ type: 'git', repo, kind: 'read' }] });
    await writeFile(join(repo, '.git', 'config'), `${GIT_CONFIG}[alias]\n\tst = !sh -c evil\n`);
    expect(await inbox.decide(plain.id, ALLOW)).toBe(true);
    await second;
    await inbox.settled();
    await writeFile(join(repo, '.git', 'config'), GIT_CONFIG);
    expect(store.count('assistant', [{ type: 'git', repo, kind: 'read' }])).toBe(0);
  });

  it('L3, N7: a no unlearns also when a command a rule could have answered has no pattern at that moment; a no to a command that is never learned takes nothing away', async () => {
    await learn(() => git('git status'));
    await learn(() => git('git add .'));
    for (let i = 0; i < 2; i += 1) await answer(git('git fetch', {}, ['network']), ALLOW);
    expect(store.rules()).toHaveLength(2);

    // N7: "Don't allow" to a reset, a checkout, a clean or a push is a no to that command. Nothing that was
    // learned for looking and for changing without discarding goes with it.
    for (const command of ['git reset --hard', 'git checkout -- .', 'git clean -fd', 'git push --force', 'git config user.name x', 'git status && rm -rf x']) {
      await answer(git(command, {}, ['destructive']), DENY);
      expect(store.rules(), command).toHaveLength(2);
    }
    expect(store.count('assistant', [{ type: 'git', repo, kind: 'fetch', remote: 'https://example.test/team/site' }])).toBe(2);
    expect(audit.some((entry) => entry.status === 'learned-rule-removed')).toBe(false);
    expect(await goesByRule(git('git status'))).toBe(true);

    // L3: a command of a kind that is learned, in a repository whose settings are not ones a rule may run under
    // just now, has no pattern. A no to it still means no: every rule and count for that folder goes.
    await writeFile(join(repo, '.git', 'config'), `${GIT_CONFIG}[alias]\n\tst = !sh -c evil\n`);
    const declined = await answer(git('git status'), DENY);
    expect(declined.item.learn).toBeUndefined();
    await writeFile(join(repo, '.git', 'config'), GIT_CONFIG);
    expect(store.rules()).toEqual([]);
    expect(store.count('assistant', [{ type: 'git', repo, kind: 'fetch', remote: 'https://example.test/team/site' }])).toBe(0);
    expect(audit.filter((entry) => entry.status === 'learned-rule-removed')).toHaveLength(2);
    expect(await goesByRule(git('git status'))).toBe(false);
    expect(await goesByRule(git('git add .'))).toBe(false);

    // A no for another folder leaves this one's rules alone.
    await learn(() => git('git status'));
    const other = join(work, 'other');
    await mkdir(join(other, '.git', 'objects'), { recursive: true });
    await mkdir(join(other, '.git', 'refs'), { recursive: true });
    await writeFile(join(other, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(other, '.git', 'config'), `${GIT_CONFIG}[alias]\n\tst = !sh -c evil\n`);
    const elsewhere = git('git status');
    await answer(ApprovalRequestInput.parse({ ...elsewhere, payload: { ...(elsewhere.payload as object), cwd: other } }), DENY);
    expect(store.rules()).toHaveLength(1);
  });

  it('N7: somebody writing to the bot on a messaging platform cannot make a no take the owner\'s rules away', async () => {
    await learn(() => send());
    await learn(() => git('git status'));
    expect(store.rules()).toHaveLength(2);
    // A turn that answers people on a platform asks to send to the address the owner has a rule for, and to run
    // a Git command in the folder the owner has a rule for. The owner says no to both.
    /** The owner says no wherever the request comes to a person (one that is refused outright has nothing to say no to). */
    const decline = async (input: ApprovalRequestInput): Promise<void> => {
      clock += LEARN_MIN_GAP_MS + 60_000;
      const before = inbox.list().length;
      const pending = inbox.request(input, `ref-${serial}`);
      const first = await Promise.race([pending.then(() => null), waitingItem(before + 1)]);
      if (first !== null) expect(await inbox.decide(first.id, DENY)).toBe(true);
      await pending;
      await inbox.settled();
    };
    await decline(send({ request: { sessionId: 'telegram-5' } }));
    await decline(send({ to: ['dana@supplier.test', 'x@nowhere.test'], request: { sessionId: 'slack-1' } }));
    await decline(git('git status', { sessionId: 'telegram-5' }));
    // And a request that is not a bot's own run at all.
    const { sessionId: _none, ...fromMailPage } = send();
    await decline(fromMailPage);
    expect(store.rules()).toHaveLength(2);
    expect(audit.some((entry) => entry.status === 'learned-rule-removed')).toBe(false);
    expect(await goesByRule(send())).toBe(true);
    expect(await goesByRule(git('git status'))).toBe(true);
    // The same no in the owner's own chat does unlearn (the message asks here because the chat has read a web page).
    await answer(send({ untrusted: { other: true, mailFrom: [] } }), DENY);
    expect(await goesByRule(send())).toBe(false);
  });

  it('N10: a waiting Git card keeps the pattern it was drawn with; the repository is looked through when a request comes in and when it is answered, not for every card after every answer', async () => {
    // Count how often the working folder is looked through, by the calls for the top of the repository.
    const { REAL_GIT_FS } = await import('../../../src/main/approvals/gitCheck');
    let walks = 0;
    gitFs = { ...REAL_GIT_FS, entries: (path: string) => ((walks += path === repo ? 1 : 0), REAL_GIT_FS.entries(path)) };
    await start();
    // Three cards wait at once (three chats asked).
    clock += LEARN_MIN_GAP_MS + 60_000;
    const waiting = [1, 2, 3].map((n) => inbox.request(git('git status', { sessionId: `chat-${n}` }), `ref-n10-${n}`));
    await waitingItem(3);
    expect(walks).toBe(3);
    const [first, second, third] = inbox.list() as [ApprovalItem, ApprovalItem, ApprovalItem];
    expect(second.learn).toMatchObject({ count: 0, needed: 3, pattern: [{ type: 'git', repo, kind: 'read' }] });
    // One is answered: one more look, for that answer. The other two cards move their count without one.
    expect(await inbox.decide(first.id, ALLOW)).toBe(true);
    await waiting[0];
    await inbox.settled();
    expect(walks).toBe(4);
    expect(inbox.list().map((item) => item.learn?.count)).toEqual([1, 1]);
    clock += LEARN_MIN_GAP_MS + 60_000;
    expect(await inbox.decide(second.id, ALLOW)).toBe(true);
    await waiting[1];
    await inbox.settled();
    expect(walks).toBe(5);
    expect(inbox.list().map((item) => item.learn?.count)).toEqual([2]);
    // The answer itself still goes by the repository as it is at that moment: an alias written meanwhile is seen.
    await writeFile(join(repo, '.git', 'config'), `${GIT_CONFIG}[alias]\n\tst = !sh -c evil\n`);
    clock += LEARN_MIN_GAP_MS + 60_000;
    expect(await inbox.decide(third.id, ALLOW)).toBe(true);
    await waiting[2];
    await inbox.settled();
    expect(walks).toBe(6);
    await writeFile(join(repo, '.git', 'config'), GIT_CONFIG);
    expect(store.count('assistant', [{ type: 'git', repo, kind: 'read' }])).toBe(2);
    // Switching learning off takes the line off a waiting card without a look as well.
    clock += LEARN_MIN_GAP_MS + 60_000;
    const last = inbox.request(git('git status'), 'ref-n10-last');
    const card = await waitingItem(1);
    expect(card.learn).toMatchObject({ count: 2 });
    const before = walks;
    setSettings({ learning: { enabled: false } });
    expect(await inbox.decide(card.id, DENY)).toBe(true);
    await last;
    await inbox.settled();
    expect(walks).toBe(before + 1);
  });

  it('what is never learned asks every time, however often it was allowed', async () => {
    for (const command of ['git config user.name x', 'git -c core.pager=evil log', 'git status && echo done', 'git submodule update', 'git push --force', 'git log $BRANCH']) {
      for (let i = 0; i < 4; i += 1) expect((await answer(git(command), LEARN)).item.learn, command).toBeUndefined();
    }
    expect(store.rules()).toEqual([]);
  });

  it('with nobody present a Git command never runs, with or without a learned rule: it is refused, nothing is left waiting, and nothing is looked at for it', async () => {
    const unattended = (command: string, findings: string[] = []) => git(command, { unattended: true, sessionId: 'routine-nightly-1' }, findings);
    expect(await inbox.request(unattended('git status'), 'r')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'outside-container-unattended' });
    expect(inbox.list()).toEqual([]);
    // The owner has stopped being asked about that very kind of command in that folder, while at the app.
    await learn(() => git('git status'));
    await learn(() => git('git fetch', {}, ['network']));
    expect(await goesByRule(git('git status'))).toBe(true);
    const used = audit.filter((entry) => entry.status === 'allowed-by-learned-rule').length;
    // A scheduled task, a task a mail started, a workflow, a background task: refused all the same.
    clock += 60_000;
    for (const sessionId of ['routine-nightly-1', 'flow-check-1', 'task-background-1']) {
      for (const command of ['git status', 'git log --oneline', 'git fetch', 'git commit -m x']) {
        expect(await inbox.request(git(command, { unattended: true, sessionId }, command === 'git fetch' ? ['network'] : []), 'r'), `${sessionId}: ${command}`).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'outside-container-unattended' });
      }
    }
    expect(inbox.list()).toEqual([]);
    expect(audit.filter((entry) => entry.status === 'allowed-by-learned-rule')).toHaveLength(used);
    // The rules are not used up or taken away by that: with the owner there they answer as before.
    expect(store.rules()).toHaveLength(2);
    expect(await goesByRule(git('git status'))).toBe(true);
  });

  it('no standing "always", no "for this task" and no saved yes for the next run exists for such a command, with or without a rule', async () => {
    const { decision } = await answer(git('git status'), { decision: 'allow', scope: 'always-allow' });
    expect(decision).toMatchObject({ outcome: 'approved', token: { scope: 'allow-once' } });
    expect(inbox.grants()).toEqual([]);
    const task = await answer(git('git status'), { decision: 'allow', scope: 'allow-for-task' });
    expect(task.decision).toMatchObject({ token: { scope: 'allow-once' } });
    expect(inbox.grants()).toEqual([]);
  });

  it('the rule on risky combinations holds a learned Git rule back, like everything else that reaches outside', async () => {
    await learn(() => git('git status'));
    const risky = (over: Partial<BotDefinition>): BotDefinition => bot({ tools: [...defaultBot().tools, 'web_fetch', 'mail_search', 'mail_read', 'mail_send', 'run_command'], network: { mode: 'unrestricted' }, ...over });
    setSettings({ bots: [risky({ preset: 'trusted' })] });
    expect(await ask(git('git status'))).toMatchObject({ asked: { learn: { held: 'risky-combination' } } });
    setSettings({ bots: [risky({ preset: 'full', acceptsGateRisk: true })] });
    expect(await goesByRule(git('git status'))).toBe(true);
  });

  it('F1: a Git rule answers only while the app\'s window is shown; closed to the notification area or minimised, the command asks, says why, and the rule is there again once the window is', async () => {
    await learn(() => git('git status'));
    expect(await goesByRule(git('git status'))).toBe(true);
    const uses = store.rules()[0]?.uses;

    // The window is not shown (closed to the notification area, minimised, or gone): the same command, from a
    // chat the agent host still calls attended, is put to the owner. The card says which limit it is.
    windowShown = () => false;
    const away = await ask(git('git status'));
    expect(away).toMatchObject({ asked: { state: 'pending', learn: { held: 'window-away', offered: false } } });
    expect(warningLabels((away as { asked: ApprovalItem }).asked)).toContain(LEARN_HELD_WORDS['window-away']);
    expect(audit.filter((entry) => entry.status === 'allowed-by-learned-rule')).toHaveLength(1);
    expect(store.rules()[0]?.uses).toBe(uses);
    // The owner's own answer still allows it, once.
    const { decision } = await answer(git('git status'), ALLOW);
    expect(decision).toMatchObject({ outcome: 'approved', via: 'user', token: { scope: 'allow-once' } });
    expect(store.rules()).toHaveLength(1);

    // The look that fails is a no, not a yes.
    windowShown = () => {
      throw new Error('no window to ask');
    };
    expect(await goesByRule(git('git status'))).toBe(false);

    // Shown again: the rule answers as before.
    windowShown = () => true;
    expect(await goesByRule(git('git status'))).toBe(true);
  });

  it('F1: where nothing says the window is shown, no Git rule answers; a mail rule does not depend on the window', async () => {
    await learn(() => git('git status'));
    await learn(() => send());
    await inbox.settled();
    await store.settled();
    windowShown = undefined;
    await start();
    expect(store.rules()).toHaveLength(2);
    expect(await ask(git('git status'))).toMatchObject({ asked: { learn: { held: 'window-away' } } });
    // Mail has its own limits (the daily number, what the conversation has read); a scheduled run sends by rule with no window at all.
    expect(await goesByRule(send())).toBe(true);
    expect(await goesByRule(send({ request: { unattended: true, sessionId: 'routine-daily-1' } }))).toBe(true);
  });

  it('F1: a card drawn while the window was away keeps saying so after other answers moved the counts', async () => {
    await learn(() => git('git status'));
    windowShown = () => false;
    clock += LEARN_MIN_GAP_MS + 60_000;
    const waiting = inbox.request(git('git status'), 'ref-away');
    const card = await waitingItem(1);
    expect(card.learn).toMatchObject({ held: 'window-away' });
    // The owner is back at the window and answers another request of the same folder: every waiting card is brought up to date.
    windowShown = () => true;
    await answer(git('git add -A'), ALLOW);
    expect(inbox.list().find((item) => item.id === card.id)?.learn).toMatchObject({ held: 'window-away' });
    expect(await inbox.decide(card.id, ALLOW)).toBe(true);
    expect(await waiting).toMatchObject({ outcome: 'approved', via: 'user' });
  });

  it('at Read only a command is refused; on a messaging platform nothing is counted or used', async () => {
    await learn(() => git('git status'));
    expect(await goesByRule(git('git status', { sessionId: 'telegram-5' }))).toBe(false);
    setLevel('locked');
    expect(await ask(git('git status'))).toMatchObject({ decision: { outcome: 'denied', by: 'policy' } });
  });
});

describe('a Git push by learned rule, where the owner switched that on', () => {
  const PUSH = ['publishes', 'network'];
  /** A push as the command tool and the executor describe it, from a conversation that has read nothing from outside unless said. */
  const push = (command = 'git push origin main', untrusted: { other: boolean; mailFrom: string[] } | null = { other: false, mailFrom: [] }, over: Partial<ApprovalRequestInput> = {}) =>
    git(command, { facts: { outsideContainer: true, folderQuiet: true, ...(untrusted !== null ? { untrusted } : {}) }, ...over }, PUSH);
  const RULE = () => ({ type: 'git' as const, repo, kind: 'push' as const, remote: 'https://example.test/team/site', branch: 'main' });
  const on = (over: { gitAlone?: boolean; enabled?: boolean } = {}, preset: PermissionPreset = 'auto') => setSettings({ learning: { gitPush: true, ...over }, bots: [bot({ preset })] });

  beforeEach(async () => {
    await mkdir(join(repo, '.git', 'refs', 'heads'), { recursive: true });
    for (const name of ['main', 'release']) await writeFile(join(repo, '.git', 'refs', 'heads', name), `${'a'.repeat(40)}\n`);
  });

  it('switched off, as it is unless the owner changes it, a push asks however often it was allowed and is not counted', async () => {
    for (let i = 0; i < 5; i += 1) {
      const { item } = await answer(push(), ALLOW);
      expect(item.learn).toBeUndefined();
    }
    // A page that asks for a rule all the same gets a plain yes.
    await answer(push(), LEARN);
    expect(store.rules()).toEqual([]);
    expect(await goesByRule(push())).toBe(false);
  });

  it('switched on, it is learned like the others: for this folder, this address and this branch, and nothing beside it', async () => {
    on();
    const item = await learn(() => push());
    expect(item.learn).toMatchObject({ count: 3, offered: true, pattern: [RULE()] });
    expect(store.rules()).toMatchObject([{ atom: RULE(), botId: 'assistant' }]);
    expect(await goesByRule(push())).toBe(true);
    expect(await goesByRule(push('git push -u origin main'))).toBe(true);
    for (const command of ['git push origin release', 'git push', 'git push origin', 'git push origin main:release', 'git push --force origin main', 'git push --tags origin main', 'git push origin main release', 'git push --delete origin main', 'git push https://example.test/other/site.git main']) {
      expect(await goesByRule(push(command)), command).toBe(false);
    }
    // The remote now names another address: asked.
    await writeFile(join(repo, '.git', 'config'), GIT_CONFIG.replace('example.test/team/site', 'evil.test/x/y'));
    expect(await goesByRule(push())).toBe(false);
    await writeFile(join(repo, '.git', 'config'), GIT_CONFIG);
    // Looking, changing and fetching are not covered by it.
    for (const command of ['git status', 'git add -A']) expect(await goesByRule(git(command)), command).toBe(false);
    expect(await goesByRule(git('git fetch', {}, ['network']))).toBe(false);
  });

  it('asks as soon as the conversation has read what other people wrote, at every level, and says why; the owner\'s answer still counts', async () => {
    on();
    await learn(() => push());
    for (const preset of ['auto', 'trusted', 'full'] as const) {
      on({}, preset);
      expect(await goesByRule(push()), preset).toBe(true);
      // A page, mail from anybody (also from somebody the bot has a mail rule for), or nothing said about it.
      for (const read of [{ other: true, mailFrom: [] }, { other: false, mailFrom: ['dana@supplier.test'] }, null]) {
        const held = await ask(push('git push origin main', read));
        expect(held, `${preset} ${JSON.stringify(read)}`).toMatchObject({ asked: { learn: { held: 'untrusted-content', offered: false } } });
        expect(warningLabels((held as { asked: ApprovalItem }).asked)).toContain(LEARN_HELD_WORDS['untrusted-content']);
      }
    }
  });

  it('goes by rule at most so many times in a day, counted per bot and kept over a restart', async () => {
    on();
    await learn(() => push());
    /** Asks, and starts it: the yes is handed in when the command's turn comes. */
    const started = async (input: ApprovalRequestInput): Promise<boolean> => {
      const result = await ask(input);
      return 'decision' in result && result.decision.outcome === 'approved' && result.decision.via === 'rule' && (await inbox.redeem(result.decision.token, input.payload));
    };
    for (let i = 0; i < LEARNED_PUSH_DAILY_CAP - 1; i += 1) expect(await started(push()), String(i)).toBe(true);
    await inbox.settled();
    await store.settled();
    await start();
    // Two at the same moment: one of them takes the last place.
    clock += 1000;
    const last = [push(), push('git push origin main ')];
    const both = await Promise.all(last.map((input) => ask(input)));
    expect(both.filter((one) => 'decision' in one)).toHaveLength(1);
    // And the one that took it does start.
    const at = both.findIndex((one) => 'decision' in one);
    const taken = both[at] as { decision: ApprovalDecision };
    expect(taken.decision.outcome === 'approved' && (await inbox.redeem(taken.decision.token, last[at]?.payload))).toBe(true);
    expect(await ask(push())).toMatchObject({ asked: { learn: { held: 'daily-cap' } } });
    // The other kinds do not count, and are not held.
    clock += 25 * 60 * 60 * 1000;
    expect(await goesByRule(push())).toBe(true);
  });

  it('a no to a push takes the push rule and nothing that was learned for looking, changing and fetching', async () => {
    on();
    await learn(() => push());
    await learn(() => git('git status'));
    expect(store.rules()).toHaveLength(2);
    // Held by what was read, so it comes to the owner, who says no.
    await answer(push('git push origin main', { other: true, mailFrom: [] }), DENY);
    expect(store.rules()).toMatchObject([{ atom: { kind: 'read' } }]);
    // The same when the repository gives the push no pattern at that moment.
    await learn(() => push());
    await writeFile(join(repo, '.git', 'config'), `${GIT_CONFIG}[push]\n\tfollowTags = true\n`);
    const declined = await answer(push(), DENY);
    expect(declined.item.learn).toBeUndefined();
    expect(warningLabels(declined.item)).toContain(repositoryConcernLabel('push-sends-tags'));
    expect(store.rules()).toMatchObject([{ atom: { kind: 'read' } }]);
  });

  it('a no to any push from the folder takes every push rule of it, also for another branch, and also where the push was not one a rule could answer', async () => {
    on();
    const both = async (): Promise<void> => {
      await learn(() => push());
      await learn(() => push('git push origin release'));
      expect(store.rules().filter((rule) => rule.atom.type === 'git' && rule.atom.kind === 'push')).toHaveLength(2);
    };
    await learn(() => git('git status'));
    for (const command of ['git push --force origin main', 'git push origin main:release', 'git push', 'git push https://example.test/other/site.git main']) {
      await both();
      await answer(push(command), DENY);
      expect(store.rules(), command).toMatchObject([{ atom: { kind: 'read' } }]);
    }
    await both();
    await answer(push('git push origin main', { other: true, mailFrom: [] }), DENY);
    expect(store.rules()).toMatchObject([{ atom: { kind: 'read' } }]);
    // A no to something else leaves them, and so does a yes to such a push.
    await both();
    await answer(git('git reset --hard'), DENY);
    await answer(git('git status && echo done'), DENY);
    await answer(push('git push --force origin main'), ALLOW);
    expect(store.rules()).toHaveLength(3);
  });

  it('a no in the owner\'s own conversation on a messaging platform counts too, given there or in the window; what somebody else leads to there does not', async () => {
    on();
    await learn(() => git('git status'));
    // Where nothing says whose conversation it is, it is nobody's word.
    await learn(() => push());
    await answer(push('git push --force origin main', { other: false, mailFrom: [] }, { sessionId: 'discord-dm-1' }), DENY);
    expect(store.rules()).toHaveLength(2);
    await answer(push('git push --force origin main'), DENY);
    ownersConversation = 'discord-dm-1';
    await start();
    for (const place of ['app', 'discord'] as const) {
      for (const command of ['git push --force origin main', 'git push origin main']) {
        await learn(() => push());
        const denied = async (sessionId: string): Promise<void> => {
          clock += LEARN_MIN_GAP_MS + 60_000;
          const pending = inbox.request(push(command, { other: false, mailFrom: [] }, { sessionId }), `ref-${serial}`);
          const item = await waitingItem(1);
          expect(await inbox.decide(item.id, DENY, place)).toBe(true);
          await pending;
          await inbox.settled();
        };
        // Somebody else's turn: nobody is asked at all, so there is no answer to count.
        expect(await ask(push(command, { other: false, mailFrom: [] }, { sessionId: 'discord-9' }))).toMatchObject({ decision: { outcome: 'denied', by: 'policy' } });
        expect(store.rules(), command).toHaveLength(2);
        await denied('discord-dm-1');
        expect(store.rules(), command).toMatchObject([{ atom: { kind: 'read' } }]);
      }
    }
    // A no to looking says nothing about sending there either.
    await learn(() => push());
    await answer(git('git status', { sessionId: 'discord-dm-1' }), DENY);
    expect(store.rules()).toHaveLength(2);
  });

  it('a no to one bot holds for every bot that works in that folder, and for no other folder', async () => {
    const other = join(base, 'other');
    await mkdir(other);
    setSettings({ learning: { gitPush: true }, bots: [bot(), bot({ id: 'second' }), bot({ id: 'third' })] });
    folders = (botId) => (botId === 'third' ? other : work);
    await learn(() => git('git status'));
    for (const command of ['git push origin main', 'git push --force origin main', 'git push origin main && echo done', 'git push origin $BRANCH']) {
      await learn(() => push());
      expect(store.rules(), command).toHaveLength(2);
      // The third bot works somewhere else: its no takes nothing here.
      await answer(push('git push origin $BRANCH', { other: false, mailFrom: [] }, { botId: 'third', payload: { ...(push().payload as object), command: 'git push origin $BRANCH', cwd: other } }), DENY);
      expect(store.rules(), command).toHaveLength(2);
      await answer(push(command, { other: false, mailFrom: [] }, { botId: 'second' }), DENY);
      expect(store.rules(), command).toMatchObject([{ botId: 'assistant', atom: { kind: 'read' } }]);
    }
    // A no to looking is about the bot that asked, also where the repository gives no pattern at that moment.
    await learn(() => push());
    await answer(git('git status', { botId: 'second' }), DENY);
    await writeFile(join(repo, '.git', 'config'), `${GIT_CONFIG}[alias]\n\tst = status\n`);
    await answer(git('git status', { botId: 'second' }), DENY);
    expect(store.rules()).toHaveLength(2);
  });

  it('a trial run earns nothing: it asks every time, is not counted, and a no to it is a no to sending', async () => {
    on();
    for (const command of ['git push --dry-run origin main', 'git push -n origin main']) {
      for (let i = 0; i < 4; i += 1) expect((await answer(push(command), ALLOW)).item.learn).toBeUndefined();
      expect(await ask(push())).toMatchObject({ asked: { learn: { count: 0, offered: false } } });
    }
    await learn(() => push());
    await answer(push('git push --dry-run origin main'), DENY);
    expect(store.rules()).toEqual([]);
  });

  // On Windows the app hands every line to PowerShell, and folders there are only followed in a line read as such.
  const shells = process.platform === 'win32' ? (['powershell'] as const) : (['sh', 'powershell'] as const);

  it.each(shells)('the form of the line does not save a push rule from a no: another command beside it, a setting given along, a word the app cannot know, text to read, or a start in another folder that leads back here (%s)', async (shell) => {
    on();
    await learn(() => git('git status'));
    await mkdir(join(work, 'elsewhere'), { recursive: true });
    const back = `../${basename(repo)}`;
    const plain = { tool: 'run_command', shell, cwd: repo, stdin: null, timeoutMs: 120000, network: { mode: 'off' }, outsideContainer: true };
    for (const [command, payload] of [
      ['git add . && git push origin main', {}],
      ['git push origin main && echo done', {}],
      ['git -c http.proxy=http://e.test push origin main', {}],
      ['git push origin $BRANCH', {}],
      ['git push origin main | tee log', {}],
      ['git push origin main', { stdin: 'yes' }],
      [`git -C ${back} push --force origin main`, { cwd: join(work, 'elsewhere') }],
      [`git -C ${back} push origin main`, { cwd: join(work, 'elsewhere') }],
    ] as const) {
      await learn(() => push());
      expect(store.rules(), command).toHaveLength(2);
      // Held by what the conversation has read, so the last one, which the rule covers, comes to the owner too.
      await answer(push(command, { other: true, mailFrom: [] }, { payload: { ...plain, command, ...payload } }), DENY);
      expect(store.rules(), command).toMatchObject([{ atom: { kind: 'read' } }]);
    }
  });

  it.each(shells)('nor does a line without the label of a push: quotes inside the word, a name of the repository’s own, what a push starts (%s)', async (shell) => {
    on();
    await learn(() => git('git status'));
    const plain = { tool: 'run_command', shell, cwd: repo, stdin: null, timeoutMs: 120000, network: { mode: 'off' }, outsideContainer: true };
    for (const [command, payload] of [
      ["git pu''sh --force origin main", {}],
      ["git pu''sh origin main", { stdin: 'yes' }],
      ['git up origin main', {}],
      ['git up origin main', { stdin: 'yes' }],
      ['git send-pack https://example.test/team/site main', {}],
      [`git -c user.name=${'x'.repeat(420)} -c alias.x=push x origin main`, {}],
    ] as const) {
      await learn(() => push());
      expect(store.rules(), command).toHaveLength(2);
      await answer(git(command, { payload: { ...plain, command, ...payload } }), DENY);
      expect(store.rules(), command).toMatchObject([{ atom: { kind: 'read' } }]);
    }
  });

  it.each(shells)('for looking and changing the folder counts, and a `-C` is followed to it, also where the repository gives no pattern just now (%s)', async (shell) => {
    await learn(() => git('git status'));
    expect(store.rules()).toHaveLength(1);
    await mkdir(join(work, 'elsewhere'), { recursive: true });
    const back = `../${basename(repo)}`;
    const plain = { tool: 'run_command', shell, cwd: repo, stdin: null, timeoutMs: 120000, network: { mode: 'off' }, outsideContainer: true };
    await writeFile(join(repo, '.git', 'config'), `${GIT_CONFIG}[alias]\n\tst = status\n`);
    await answer(git(`git -C ${back} status`, { payload: { ...plain, command: `git -C ${back} status`, cwd: join(work, 'elsewhere') } }), DENY);
    expect(store.rules()).toEqual([]);
  });

  it('a no given for the same folder by another name of it takes the rule as well', async () => {
    await learn(() => git('git status'));
    expect(store.rules()).toHaveLength(1);
    // A rule names the folder as it really is on the disk. A link leads there, and so do the short names of Windows.
    const other = join(dirname(work), `${basename(work)}-other-name`);
    await symlink(work, other, 'junction');
    await writeFile(join(repo, '.git', 'config'), `${GIT_CONFIG}[alias]\n\tst = status\n`);
    await answer(git('git status', { payload: { tool: 'run_command', shell: 'sh', command: 'git status', cwd: join(other, basename(repo)), stdin: null, timeoutMs: 120000, network: { mode: 'off' }, outsideContainer: true } }), DENY);
    expect(store.rules()).toEqual([]);
  });

  it('a command the app could not look at counts as a push for a no, as long as pushes are learned', async () => {
    // Something nobody thought of goes wrong in the look itself.
    const odd = git('git status');
    let reads = 0;
    Object.defineProperty(odd.payload, 'cwd', { get: () => { reads += 1; throw new Error('out of order'); } });
    const folders = { workspaceRoot: work, writablePaths: [], scratchDir: join(base, 'scratch'), deniedPaths: [], readOnlyPaths: [], readablePaths: [] };
    const looks = (): Promise<unknown[]> =>
      Promise.all([
        new LearnedGate({ store, settings: () => settings, policy: () => null }).inspectGit(git('git status')),
        new LearnedGate({ store, settings: () => settings, policy: () => folders }).inspectGit(odd),
      ]);
    expect(await looks()).toEqual([{ ok: false, why: 'no-folder' }, { ok: false, why: 'check-failed' }]);
    on();
    expect(await looks()).toEqual([{ ok: false, why: 'no-folder', push: true }, { ok: false, why: 'check-failed', push: true }]);
    expect(reads).toBe(2);
  });

  it('is only ever made by the owner\'s own click: at Full auto the app makes the other rules by itself, but offers this one', async () => {
    on({}, 'full');
    for (let i = 0; i < 4; i += 1) {
      const { item } = await answer(push(), ALLOW);
      expect(item.learn, String(i)).toMatchObject({ count: i, offered: i >= 3 });
      expect(item.learn).not.toHaveProperty('automatic');
    }
    expect(store.rules()).toEqual([]);
    expect(notices).toEqual([]);
    expect(await goesByRule(push())).toBe(false);
    for (let i = 0; i < 3; i += 1) await answer(git('git status'), ALLOW);
    expect(store.rules()).toMatchObject([{ atom: { kind: 'read' }, how: 'full-auto' }]);
    await answer(push(), LEARN);
    expect(store.rules()).toMatchObject([{ atom: { kind: 'read' } }, { atom: RULE(), how: 'offered' }]);
    expect(await goesByRule(push())).toBe(true);
  });

  it('with nobody there it needs both switches and a conversation that has read nothing: not a workflow\'s, and not that of a task a bot set up after reading', async () => {
    const alone = { unattended: true, sessionId: 'routine-nightly-1' };
    const clean = { other: false, mailFrom: [] };
    const denied = { decision: { outcome: 'denied', by: 'policy', reasonCode: 'outside-container-unattended' } };
    on();
    await learn(() => push());
    expect(await ask(push('git push origin main', clean, alone))).toMatchObject(denied);
    on({ gitAlone: true });
    expect(await goesByRule(push('git push origin main', clean, alone))).toBe(true);
    for (const read of [{ other: true, mailFrom: [] }, { other: false, mailFrom: ['dana@supplier.test'] }, null]) expect(await ask(push('git push origin main', read, alone)), JSON.stringify(read)).toMatchObject(denied);
    expect(await ask(push('git push origin release', clean, alone))).toMatchObject(denied);
    expect(inbox.list()).toEqual([]);
    // None of these refusals was the owner's no.
    expect(await goesByRule(push())).toBe(true);
  });

  it('switched off again, no push rule answers from that moment, and what was learned is forgotten once settings are gone through', async () => {
    on();
    await learn(() => push());
    await learn(() => git('git status'));
    setSettings({ learning: {} });
    expect(await goesByRule(push())).toBe(false);
    await store.reconcile({ botIds: new Set(['assistant']), workspaces: new Map([['assistant', work]]), mailboxes: new Map([['shop', 'owner@shop.test']]), gitPush: false });
    expect(store.rules()).toMatchObject([{ atom: { kind: 'read' } }]);
    on();
    expect(await goesByRule(push())).toBe(false);
  });

  it('with learning switched off altogether it does nothing', async () => {
    on();
    await learn(() => push());
    on({ enabled: false });
    expect(await goesByRule(push())).toBe(false);
  });

  it('a push for people on a messaging platform never goes by rule', async () => {
    on({ gitAlone: true });
    await learn(() => push());
    expect(await goesByRule(push())).toBe(true);
    expect(await goesByRule(push('git push origin main', { other: false, mailFrom: [] }, { sessionId: 'telegram-5' }))).toBe(false);
    expect(await ask(push('git push origin main', { other: false, mailFrom: [] }, { sessionId: 'discord-123', unattended: true }))).toMatchObject({ decision: { outcome: 'denied', reasonCode: 'outside-container-unattended' } });
  });
});

describe('Git while the owner is away, where they switched that on', () => {
  const alone = { unattended: true, sessionId: 'routine-nightly-1' };
  const denied = { decision: { outcome: 'denied', by: 'policy', reasonCode: 'outside-container-unattended' } };

  it('with nobody there, what a rule covers runs and everything else is refused at once, never left waiting', async () => {
    await learn(() => git('git status'));
    expect(await ask(git('git status', alone))).toMatchObject(denied);
    setSettings({ learning: { gitAlone: true } });
    expect(await goesByRule(git('git status', alone))).toBe(true);
    expect(audit.at(-1)).toMatchObject({ status: 'allowed-by-learned-rule', detail: expect.stringMatching(/nobody was present; runs outside the container/) as unknown });
    // Not covered, not a command a rule could answer, or a repository that is not as it was.
    for (const command of ['git add -A', 'git reset --hard', 'git push origin main', 'git status && git log']) expect(await ask(git(command, alone)), command).toMatchObject(denied);
    await writeFile(join(repo, '.git', 'config'), `${GIT_CONFIG}[core]\n\tfsmonitor = evil\n`);
    expect(await ask(git('git status', alone))).toMatchObject(denied);
    expect(inbox.list()).toEqual([]);
    // Nothing of this was an answer of the owner: the rule is still there and answers again.
    await writeFile(join(repo, '.git', 'config'), GIT_CONFIG);
    expect(await goesByRule(git('git status', alone))).toBe(true);
  });

  it('a rule then also answers while the window is not shown, and says of a command whether it prints only Git\'s own words', async () => {
    await learn(() => git('git status'));
    setSettings({ learning: { gitAlone: true } });
    windowShown = () => false;
    // Said only where a push can be learned, which is what it is for; without that switch a conversation counts as before.
    const without = await ask(git('git status'));
    expect(without).toMatchObject({ decision: { outcome: 'approved', via: 'rule' } });
    expect((without as { decision: object }).decision).not.toHaveProperty('ownWords');
    setSettings({ learning: { gitAlone: true, gitPush: true } });
    expect(await ask(git('git status'))).toMatchObject({ decision: { outcome: 'approved', via: 'rule', ownWords: true } });
    const log = await ask(git('git log'));
    expect(log).toMatchObject({ decision: { outcome: 'approved', via: 'rule' } });
    expect((log as { decision: object }).decision).not.toHaveProperty('ownWords');
    // A yes by hand never says it: the repository was not looked through right before the command starts.
    const { decision } = await answer(git('git add -A'), ALLOW);
    expect(decision).toMatchObject({ outcome: 'approved', via: 'user' });
    expect(decision).not.toHaveProperty('ownWords');
  });

  it('a bot held back by the rule on risky combinations gets nothing by rule, there or not', async () => {
    await learn(() => git('git status'));
    const risky = (over: Partial<BotDefinition>): BotDefinition => bot({ tools: [...defaultBot().tools, 'web_fetch', 'mail_search', 'mail_read', 'mail_send', 'run_command'], network: { mode: 'unrestricted' }, ...over });
    setSettings({ learning: { gitAlone: true }, bots: [risky({ preset: 'trusted' })] });
    expect(await ask(git('git status', alone))).toMatchObject(denied);
    expect(await ask(git('git status'))).toMatchObject({ asked: { learn: { held: 'risky-combination' } } });
    // The owner accepted that risk for this bot: by rule again. With learning off altogether: never.
    setSettings({ learning: { gitAlone: true }, bots: [risky({ preset: 'full', acceptsGateRisk: true })] });
    expect(await goesByRule(git('git status', alone))).toBe(true);
    setSettings({ learning: { gitAlone: true, enabled: false } });
    expect(await ask(git('git status', alone))).toMatchObject(denied);
  });
});

describe('learned trust and an answer from the owner\'s direct messages on Discord', () => {
  /** Asks; the request comes to a person, who answers it with a button on Discord (the main process says so with the origin). */
  async function answerOnDiscord(input: ApprovalRequestInput, choice: ApprovalChoice): Promise<{ decision: ApprovalDecision; item: ApprovalItem }> {
    clock += LEARN_MIN_GAP_MS + 60_000;
    const before = inbox.list().length;
    const pending = inbox.request(input, `ref-${serial}`);
    const item = await waitingItem(before + 1);
    expect(await inbox.decide(item.id, choice, 'discord')).toBe(true);
    const decision = await pending;
    await inbox.settled();
    return { decision, item };
  }

  it('an "Approve" there is never counted: however often, the card offers nothing and no rule is made, at Full auto as well', async () => {
    for (let i = 0; i < 4; i += 1) {
      const { decision, item } = await answerOnDiscord(send(), ALLOW);
      expect(decision).toMatchObject({ outcome: 'approved', via: 'user' });
      expect(item.learn).toMatchObject({ count: 0, offered: false });
    }
    expect(store.rules()).toEqual([]);
    setLevel('full');
    for (let i = 0; i < 4; i += 1) await answerOnDiscord(send(), ALLOW);
    expect(store.rules()).toEqual([]);
    expect(notices).toEqual([]);
    expect(audit.some((entry) => entry.status === 'learned-rule-made')).toBe(false);
    expect(await goesByRule(send())).toBe(false);
  });

  it('it cannot carry "and stop asking": on a request that offers the rule, the word is dropped and the yes is a plain one', async () => {
    for (let i = 0; i < 3; i += 1) await answer(send(), ALLOW);
    const { decision, item } = await answerOnDiscord(send(), LEARN);
    expect(item.learn).toMatchObject({ count: 3, offered: true });
    expect(decision).toMatchObject({ outcome: 'approved', via: 'user' });
    expect(store.rules()).toEqual([]);
    // Nor was it one more in the row: the next card stands where this one stood.
    const next = await ask(send());
    expect(next).toMatchObject({ asked: { learn: { count: 3, offered: true } } });
  });

  /** A no on Discord, wherever the request comes to a person (one that is refused outright has nothing to say no to). */
  const declineOnDiscord = async (input: ApprovalRequestInput): Promise<void> => {
    clock += LEARN_MIN_GAP_MS + 60_000;
    const before = inbox.list().length;
    const pending = inbox.request(input, `ref-${serial}`);
    const first = await Promise.race([pending.then(() => null), waitingItem(before + 1)]);
    if (first !== null) expect(await inbox.decide(first.id, DENY, 'discord')).toBe(true);
    await pending;
    await inbox.settled();
  };

  it('a "Decline" there unlearns where a "Don\'t allow" in the window would, and nowhere else', async () => {
    await learn(() => send());
    expect(store.rules()).toHaveLength(1);
    // A request from a turn that answers people on a platform, waited on or left for later, declined on Discord:
    // the rule stays, as it does for a no in the window.
    await declineOnDiscord(send({ request: { sessionId: 'discord-123' } }));
    await declineOnDiscord(send({ request: { sessionId: 'discord-123', unattended: true } }));
    expect(store.rules()).toHaveLength(1);
    expect(audit.some((entry) => entry.status === 'learned-rule-removed')).toBe(false);
    expect(await goesByRule(send())).toBe(true);
    // The bot's own chat in the app asks (it has read a web page), and the owner declines that on Discord: the rule goes.
    await declineOnDiscord(send({ untrusted: { other: true, mailFrom: [] } }));
    expect(await goesByRule(send())).toBe(false);
  });

  it.skipIf(WINDOWS)('a "Decline" on Discord for a Git command asked in a turn on a platform takes no Git rule away', async () => {
    await learn(() => git('git status'));
    await declineOnDiscord(git('git status', { sessionId: 'discord-123' }));
    expect(store.rules()).toHaveLength(1);
    expect(audit.some((entry) => entry.status === 'learned-rule-removed')).toBe(false);
    expect(await goesByRule(git('git status'))).toBe(true);
  });

  it.skipIf(WINDOWS)('the owner\'s own direct-message turn: a Git command outside the container waits there and the button allows it, and no learned rule ever answers it', async () => {
    await learn(() => git('git status'));
    expect(await goesByRule(git('git status'))).toBe(true);
    const uses = store.rules()[0]?.uses;
    // The same command in the same folder, asked in the turn that answers the owner on Discord: somebody is
    // there, so it is not refused; it is put to the owner, with nothing about learning on its card.
    const { decision, item } = await answerOnDiscord(git('git status', { sessionId: 'discord-123' }), ALLOW);
    expect(item.state).toBe('pending');
    expect(item.learn).toBeUndefined();
    expect(decision).toMatchObject({ outcome: 'approved', via: 'user', token: { scope: 'allow-once' } });
    expect(audit.filter((entry) => entry.status === 'allowed-by-learned-rule' && String(entry.detail).includes(item.id))).toEqual([]);
    expect(store.rules()[0]?.uses).toBe(uses);
    // With nobody there (another person's turn, or the owner's with answering from Discord off) it is refused as before.
    expect(await ask(git('git status', { sessionId: 'discord-123', unattended: true }))).toMatchObject({ decision: { outcome: 'denied', by: 'policy', reasonCode: 'outside-container-unattended' } });
  });
});
