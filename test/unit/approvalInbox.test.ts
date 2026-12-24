import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calendarChangeRuleKey, calendarRuleKey } from '../../src/agent-host/calendar/ruleKey';
import { forgetWithCalendars, forgetWithConnections } from '../../src/main/approvals/connectionGrants';
import { payloadHash } from '../../src/main/approvals/hash';
import { ApprovalInbox, QUEUED_LIFETIME_MS, TOKEN_LIFETIME_MS } from '../../src/main/approvals/inbox';
import type { ApprovalInboxDeps } from '../../src/main/approvals/inbox';
import { grantWords } from '../../src/shared/approvalCard';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import { OWNER_DM_WAIT_MS } from '../../src/shared/discordApprovals';
import type { ApprovalItem, ApprovalToken } from '../../src/shared/approvals';
import type { AuditInput } from '../../src/shared/audit';
import { defaultBot } from '../../src/shared/bots';
import { sheetRuleKey } from '../../src/shared/googleSheets';
import { HOME_SECURE_WAIT_MS } from '../../src/shared/homeAssistant';
import { Settings } from '../../src/shared/settings';
import { removeTempDirAsync } from '../fixtures/platform';
import { WAIT, WAIT_MS } from '../fixtures/waits';

function request(over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput {
  return ApprovalRequestInput.parse({
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'assistant',
    sessionId: 'chat-1',
    kind: 'tool-call',
    action: 'write',
    ruleKey: 'tool:write_file',
    summary: 'Write notes.txt',
    payload: { path: 'notes.txt', content: 'hello' },
    reason: 'Saving the notes',
    unattended: false,
    alwaysAllowOffered: true,
    ...over,
  });
}

const command = (text: string, over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput =>
  request({ kind: 'command', action: 'shell', ruleKey: `shell:${text.split(' ').slice(0, 2).join(' ')}`, summary: `Run ${text}`, payload: { command: text }, ...over });

interface Rig {
  inbox: ApprovalInbox;
  audit: AuditInput[];
  clock: { now: number };
  state: { settings: Settings; contained: boolean };
}

const clock = { now: 0 };

async function rig(dir: string, over: Partial<ApprovalInboxDeps> = {}): Promise<Rig> {
  const audit: AuditInput[] = [];
  const state = { settings: Settings.parse({}), contained: true };
  const inbox = new ApprovalInbox({
    dir,
    settings: () => state.settings,
    audit: {
      append: (entry) => {
        audit.push(entry);
        return Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' });
      },
    },
    commandsContained: () => state.contained,
    now: () => new Date(clock.now),
    onChange: () => undefined,
    ...over,
  });
  await inbox.load();
  made.push(inbox);
  return { inbox, audit, clock, state };
}

/** Every inbox a test made. A test that ends with a save still under way must not have its folder removed under that save. */
const made: ApprovalInbox[] = [];
async function removeWhenQuiet(dir: string): Promise<void> {
  for (const inbox of made.splice(0)) await inbox.settled();
  await removeTempDirAsync(dir);
}

/** Waits for the list to hold that many. The limit is for a failure: it returns the moment the list does. */
async function waiting(inbox: ApprovalInbox, count: number): Promise<ApprovalItem[]> {
  for (const deadline = Date.now() + WAIT_MS; ; ) {
    const items = inbox.list();
    if (items.length === count) return items;
    if (Date.now() > deadline) throw new Error(`expected ${count} waiting, have ${items.length}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Asks, waits for the item to show, answers it, and returns the decision. */
async function ask(inbox: ApprovalInbox, input: ApprovalRequestInput, choice: Parameters<ApprovalInbox['decide']>[1], ref = 'ref') {
  const before = inbox.list().length;
  const pending = inbox.request(input, ref);
  const items = await waiting(inbox, before + 1);
  const item = items[items.length - 1] as ApprovalItem;
  expect(await inbox.decide(item.id, choice)).toBe(true);
  return { decision: await pending, item };
}

describe('ApprovalInbox', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-inbox-'));
    clock.now = Date.parse('2026-03-01T22:00:00.000Z');
  });
  afterEach(async () => {
    // The inbox saves in the background after some answers: wait for those before the folder goes.
    await removeWhenQuiet(dir);
  });

  describe('rules first', () => {
    it('answers what the preset allows without asking, with a single-use token', async () => {
      const { inbox } = await rig(dir);
      const input = request({ action: 'read', ruleKey: 'tool:read_file', payload: { path: 'a.txt' } });
      const decision = await inbox.request(input, 'r1');
      expect(decision).toMatchObject({ outcome: 'approved', via: 'rule', token: { scope: 'allow-once', botId: 'assistant', taskId: 'task-1', payloadHash: payloadHash(input.payload) } });
      expect(inbox.list()).toEqual([]);
    });

    it('refuses what the preset refuses, with the reason code', async () => {
      const { inbox, state } = await rig(dir);
      expect(await inbox.request(request({ action: 'outside-workspace' }), 'r1')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'preset-ask' });
      state.settings = Settings.parse({ bots: [{ ...defaultBot(), preset: 'locked' }] });
      expect(await inbox.request(request(), 'r2')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'preset-locked' });
      expect(inbox.list()).toEqual([]);
    });

    it('reads the preset from settings on every request, never from the asker', async () => {
      const { inbox, state } = await rig(dir);
      state.settings = Settings.parse({ bots: [{ ...defaultBot(), preset: 'auto' }] });
      expect(await inbox.request(request(), 'r1')).toMatchObject({ outcome: 'approved', via: 'rule' });
      state.settings = Settings.parse({});
      void inbox.request(request(), 'r2');
      expect(await waiting(inbox, 1)).toHaveLength(1);
      inbox.cancel('r2');
    });
  });

  describe('the five levels', () => {
    const fetch = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput =>
      request({ kind: 'network-request', action: 'network', ruleKey: 'net:example.com', summary: 'Fetch example.com', payload: { url: 'https://example.com/' }, ...over });
    const change = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput =>
      request({ kind: 'connector-call', action: 'connector-write', ruleKey: 'connector:crm__update', summary: 'Update a customer', payload: { id: 7 }, alwaysAllowOffered: false, ...over });
    const clean = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => command('ls -la', { findings: [], ...over });
    const small = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput =>
      request({ kind: 'delete', action: 'delete', ruleKey: 'tool:delete_file', summary: 'Delete old.txt', payload: { path: 'old.txt' }, facts: { fileCount: 1, totalBytes: 12, isWorkspaceRoot: false, isTrash: false, trashFailed: false }, ...over });
    const at = (preset: string, more: Record<string, unknown> = {}): Settings => Settings.parse({ bots: [{ ...defaultBot(), preset, ...more }] });
    /** Whether the request is answered at once by the level's own rule; otherwise it is left waiting and withdrawn. */
    async function runs(inbox: ApprovalInbox, input: ApprovalRequestInput): Promise<boolean> {
      const before = inbox.list().length;
      const ref = `ref-${Math.random()}`;
      const pending = inbox.request(input, ref);
      const first = await Promise.race([pending, waiting(inbox, before + 1).then(() => null)]);
      if (first !== null) return first.outcome === 'approved' && first.via === 'rule';
      inbox.cancel(ref);
      await pending;
      return false;
    }

    it('"auto" runs file changes, small moves to the trash and clean contained commands, and asks before going online', async () => {
      const { inbox, state } = await rig(dir);
      state.settings = at('auto');
      expect(await runs(inbox, request())).toBe(true);
      expect(await runs(inbox, small())).toBe(true);
      expect(await runs(inbox, clean())).toBe(true);
      expect(await runs(inbox, fetch())).toBe(false);
      expect(await runs(inbox, change())).toBe(false);
      // The same command with a warning sign, without a container, or never classified: asked.
      expect(await runs(inbox, clean({ findings: ['network'] }))).toBe(false);
      expect(await runs(inbox, command('ls -la'))).toBe(false);
      state.contained = false;
      expect(await runs(inbox, clean())).toBe(false);
      // A delete past the limits is asked about whatever the level.
      expect(await runs(inbox, small({ facts: { fileCount: 201, totalBytes: 12 } }))).toBe(false);
    });

    it('lets a command run by its level only where the container also keeps it from reading protected places', async () => {
      const held = { value: false };
      const { inbox, state } = await rig(dir, { commandsFullyContained: () => held.value });
      state.settings = at('full');
      expect(await runs(inbox, clean())).toBe(false);
      held.value = true;
      expect(await runs(inbox, clean())).toBe(true);
      // Never without the container itself, whatever the second answer says.
      state.contained = false;
      expect(await runs(inbox, clean())).toBe(false);
    });

    it('"ask" runs none of those, as before', async () => {
      const { inbox } = await rig(dir);
      for (const input of [request(), small(), clean(), fetch(), change()]) expect(await runs(inbox, input), input.ruleKey).toBe(false);
    });

    it('"trusted" also goes online and uses add-ons, and still asks before it changes something outside', async () => {
      const { inbox, state, audit } = await rig(dir);
      state.settings = at('trusted');
      expect(await runs(inbox, fetch())).toBe(true);
      expect(await runs(inbox, request({ kind: 'mcp-call', action: 'mcp-call', ruleKey: 'mcp:notes/add' }))).toBe(true);
      expect(await runs(inbox, request({ action: 'handoff', ruleKey: 'tool:hand_off' }))).toBe(true);
      expect(await runs(inbox, change())).toBe(false);
      expect(await runs(inbox, request({ kind: 'mail-send', action: 'send', ruleKey: 'mail:send:shop', alwaysAllowOffered: false }))).toBe(false);
      // The record of a yes given by a level names the level.
      expect(audit.find((entry) => entry.status === 'allowed-by-rule')?.detail).toMatch(/^preset trusted; approval /);
    });

    it('"full" also changes things through a connection, and still asks before a message is sent', async () => {
      const { inbox, state } = await rig(dir);
      state.settings = at('full');
      expect(await runs(inbox, change())).toBe(true);
      expect(await runs(inbox, request({ kind: 'db-statement', action: 'db-write', ruleKey: 'db:books', alwaysAllowOffered: false }))).toBe(true);
      expect(await runs(inbox, request({ kind: 'mail-send', action: 'send', ruleKey: 'mail:send:shop', alwaysAllowOffered: false }))).toBe(false);
      expect(await runs(inbox, clean({ ruleKey: 'shell:outside-container:git push', facts: { outsideContainer: true }, alwaysAllowOffered: false }))).toBe(false);
    });

    it('the level in force is the chat\'s own when one was chosen there, looser or stricter, and a read-only bot stays read only', async () => {
      const { inbox, state } = await rig(dir);
      // The bot asks for everything; this chat was set to "Trusted".
      expect(await runs(inbox, fetch({ chatPreset: 'trusted' }))).toBe(true);
      expect(await runs(inbox, fetch())).toBe(false);
      // The bot is at "Full auto"; this chat was turned down.
      state.settings = at('full');
      expect(await runs(inbox, change())).toBe(true);
      expect(await runs(inbox, change({ chatPreset: 'trusted' }))).toBe(false);
      expect(await runs(inbox, request({ chatPreset: 'ask' }))).toBe(false);
      state.settings = at('locked');
      expect(await inbox.request(request({ chatPreset: 'full' }), 'r-locked')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'preset-locked' });
    });

    it('with nobody present a looser level chosen in the chat does not count, and a stricter one does', async () => {
      const { inbox, state } = await rig(dir);
      const alone = { unattended: true, runId: 'run-later' } as const;
      // The bot asks for everything; the owner turned this chat up while sitting there.
      for (const chatPreset of ['trusted', 'full'] as const) {
        expect(await runs(inbox, fetch({ chatPreset })), chatPreset).toBe(true);
        expect((await inbox.request(fetch({ ...alone, chatPreset }), 'a')).outcome, chatPreset).toBe('queued');
      }
      expect((await inbox.request(change({ ...alone, chatPreset: 'full' }), 'b')).outcome).toBe('queued');
      // In between: what the bot's own level allows runs, what only the chat's would allow does not.
      state.settings = at('trusted');
      expect(await inbox.request(fetch({ ...alone, chatPreset: 'full' }), 'c')).toMatchObject({ outcome: 'approved', via: 'rule' });
      expect((await inbox.request(change({ ...alone, chatPreset: 'full' }), 'd')).outcome).toBe('queued');
      // Turned down in the chat: that holds as well, and "Read only" there refuses.
      state.settings = at('full');
      expect((await inbox.request(change({ ...alone, chatPreset: 'trusted' }), 'e')).outcome).toBe('queued');
      expect(await inbox.request(request({ ...alone, chatPreset: 'locked' }), 'f')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'preset-locked' });
    });

    it('an unattended run follows the bot\'s level for what it allows, and whatever would ask is queued as before', async () => {
      const { inbox, state } = await rig(dir);
      const night = { runId: 'routine-run-1', taskId: 'routine-task-1', sessionId: 'routine-1', unattended: true } as const;
      state.settings = at('trusted');
      expect(await inbox.request(fetch(night), 'a')).toMatchObject({ outcome: 'approved', via: 'rule' });
      expect(await inbox.request(clean(night), 'b')).toMatchObject({ outcome: 'approved', via: 'rule' });
      expect(await inbox.request(change(night), 'c')).toMatchObject({ outcome: 'queued' });
      expect(inbox.list().map((item) => item.state)).toEqual(['queued']);
      state.settings = at('full');
      expect(await inbox.request(change({ ...night, runId: 'routine-run-2' }), 'd')).toMatchObject({ outcome: 'approved', via: 'rule' });
      // A message still waits for the owner, and a command outside the container is refused, not left waiting.
      expect(await inbox.request(request({ ...night, kind: 'mail-send', action: 'send', ruleKey: 'mail:send:shop', alwaysAllowOffered: false }), 'e')).toMatchObject({ outcome: 'queued' });
      expect(await inbox.request(clean({ ...night, ruleKey: 'shell:outside-container:git push', facts: { outsideContainer: true } }), 'f')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'outside-container-unattended' });
    });

    describe('the owner\'s home', () => {
      const act = (action: 'home-control' | 'home-switch' | 'home-secure', over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => {
        const [ruleKey, id] = { 'home-control': ['connector:home:set_light', 'light.hall'], 'home-switch': ['connector:home:set_switch:switch.heater', 'switch.heater'], 'home-secure': ['connector:home:set_lock', 'lock.front_door'] }[action] as [string, string];
        return request({ kind: 'connector-call', action, ruleKey, summary: id, payload: { body: { entity_id: id } }, alwaysAllowOffered: action !== 'home-secure', ...over });
      };

      it('lights run from "Trusted" on, a plug asks at every level, and a lock asks at every level', async () => {
        const { inbox, state } = await rig(dir);
        const seen: Record<string, boolean[]> = {};
        for (const level of ['ask', 'auto', 'trusted', 'full']) {
          state.settings = at(level);
          seen[level] = [await runs(inbox, act('home-control')), await runs(inbox, act('home-switch')), await runs(inbox, act('home-secure'))];
        }
        expect(seen).toEqual({ ask: [false, false, false], auto: [false, false, false], trusted: [true, false, false], full: [true, false, false] });
        state.settings = at('locked');
        for (const action of ['home-control', 'home-switch', 'home-secure'] as const) expect(await inbox.request(act(action), action)).toMatchObject({ outcome: 'denied' });
      });

      it('"always" for one plug covers that plug and no other, also at night; a lock takes no "always" and no "for this task"', async () => {
        const { inbox, state } = await rig(dir);
        state.settings = at('full');
        expect((await ask(inbox, act('home-switch'), { decision: 'allow', scope: 'always-allow' })).decision).toMatchObject({ outcome: 'approved', token: { scope: 'always-allow' } });
        const night = { unattended: true, runId: 'routine-run-1' } as const;
        expect(await inbox.request(act('home-switch', night), 'same')).toMatchObject({ outcome: 'approved', via: 'grant' });
        expect(await inbox.request(act('home-switch', { ...night, ruleKey: 'connector:home:set_switch:switch.pump' }), 'other')).toMatchObject({ outcome: 'queued' });
        for (const scope of ['always-allow', 'allow-for-task'] as const) {
          await ask(inbox, act('home-secure'), { decision: 'allow', scope }, scope);
          expect(await runs(inbox, act('home-secure'))).toBe(false);
        }
      });

      it('a lock is never left waiting for later: with nobody there it is refused', async () => {
        const { inbox, state, audit } = await rig(dir, { ownerAtMessaging: () => false });
        state.settings = at('full');
        expect(await inbox.request(act('home-secure', { unattended: true }), 'night')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'home-secure-unattended' });
        expect(await inbox.request(act('home-secure', { sessionId: 'discord-123' }), 'chat')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'home-secure-unattended' });
        expect(inbox.list()).toEqual([]);
        expect(audit.at(-1)).toMatchObject({ status: 'denied-by-policy', detail: 'home-secure-unattended', resource: 'connector:home:set_lock' });
      });

      it('people on a messaging platform cannot use the owner\'s "always"; the owner in their own messages can, and is asked about a lock there', async () => {
        let owner = false;
        const { inbox, state } = await rig(dir, { ownerAtMessaging: () => owner });
        state.settings = at('trusted');
        await ask(inbox, act('home-switch'), { decision: 'allow', scope: 'always-allow' });
        const chat = { sessionId: 'discord-123', runId: 'run-chat' } as const;
        expect(await inbox.request(act('home-switch', chat), 'stranger')).toMatchObject({ outcome: 'queued' });
        expect(await inbox.request(act('home-control', chat), 'stranger-light')).toMatchObject({ outcome: 'queued' });
        owner = true;
        expect(await inbox.request(act('home-switch', chat), 'owner')).toMatchObject({ outcome: 'approved', via: 'grant' });
        expect(await runs(inbox, act('home-secure', chat))).toBe(false);
      });

      it('a lock is asked about in an ordinary chat and in the owner\'s own direct messages only, whatever the asker says about somebody being there', async () => {
        const { inbox, state, audit } = await rig(dir, { ownerAtMessaging: () => true });
        state.settings = at('full');
        // A goal says for days that somebody is there, and so do its helpers and a helper of any other work.
        const away: Partial<ApprovalRequestInput>[] = [
          { sessionId: 'task-goal-1' },
          { sessionId: 'sub-goal-1-2' },
          { sessionId: 'sub-helper-1' },
          { sessionId: 'routine-morning-1' },
          { sessionId: 'flow-run-1' },
          { sessionId: 'group-1' },
          { sessionId: undefined },
          { delegated: { goalId: 'goal-1', goalTitle: 'Close up', chain: [] } as unknown as ApprovalRequestInput['delegated'] },
        ];
        for (const from of away) {
          expect(await inbox.request(act('home-secure', from), 'away'), JSON.stringify(from)).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'home-secure-unattended' });
        }
        expect(inbox.list()).toEqual([]);
        expect(audit.filter((entry) => entry.status === 'asked')).toEqual([]);
        // Everything else a goal asks about is still waited for, a plug among it.
        void inbox.request(act('home-switch', { sessionId: 'task-goal-1' }), 'plug');
        expect((await waiting(inbox, 1))[0]?.state).toBe('pending');
        for (const sessionId of ['chat-1', '3f0c1a', 'discord-123', 'telegram-123']) {
          void inbox.request(act('home-secure', { sessionId, runId: `run-${sessionId}` }), sessionId);
        }
        expect((await waiting(inbox, 5)).filter((item) => item.action === 'home-secure').map((item) => item.state)).toEqual(['pending', 'pending', 'pending', 'pending']);
      });

      it('a lock waits five minutes at most, whatever the owner set, in a chat and in their own messages; other requests keep the setting', async () => {
        const lasts = (item: ApprovalItem | undefined): number => Date.parse(item?.expiresAt ?? '') - Date.parse(item?.createdAt ?? '');
        const { inbox, state } = await rig(dir, { ownerAtMessaging: () => true });
        state.settings = Settings.parse({ ...at('full'), approvals: { expiryMinutes: 7 * 24 * 60 } });
        const answer = inbox.request(act('home-secure'), 'lock');
        const [lock] = await waiting(inbox, 1);
        expect(HOME_SECURE_WAIT_MS).toBe(5 * 60_000);
        expect(lasts(lock)).toBe(HOME_SECURE_WAIT_MS);
        void inbox.request(act('home-secure', { sessionId: 'discord-123' }), 'message');
        expect(lasts((await waiting(inbox, 2)).find((item) => item.sessionId === 'discord-123'))).toBe(HOME_SECURE_WAIT_MS);
        void inbox.request(act('home-switch'), 'plug');
        expect(lasts((await waiting(inbox, 3)).find((item) => item.action === 'home-switch'))).toBe(7 * 24 * 60 * 60_000);
        // A yes that comes a moment too late opens nothing.
        clock.now += HOME_SECURE_WAIT_MS;
        expect(await inbox.decide(lock?.id ?? '', { decision: 'allow' })).toBe(false);
        expect(await answer).toEqual({ outcome: 'expired' });
      });

      it('while the rule on risky combinations holds the bot, no "always" works the home, and none is offered', async () => {
        const { inbox, state, audit } = await rig(dir);
        // Reads the web and its own files, so it has all three; the same bot offline has not.
        const online = (preset: string): Settings => at(preset, { network: { mode: 'unrestricted' }, tools: ['web_fetch', 'read_file'] });
        const offline = (preset: string): Settings => at(preset, { network: { mode: 'off' }, tools: ['web_fetch', 'read_file'] });
        state.settings = offline('ask');
        for (const action of ['home-control', 'home-switch'] as const) {
          await ask(inbox, act(action), { decision: 'allow', scope: 'always-allow' }, action);
          expect(await inbox.request(act(action), 'again')).toMatchObject({ outcome: 'approved', via: 'grant' });
        }
        for (const preset of ['ask', 'auto', 'trusted', 'full']) {
          state.settings = online(preset);
          for (const action of ['home-control', 'home-switch'] as const) {
            const pending = inbox.request(act(action), `held-${preset}-${action}`);
            const [item] = await waiting(inbox, 1);
            expect(item, `${preset} ${action}`).toMatchObject({ alwaysAllowOffered: false, facts: { safetyGate: true } });
            expect(await inbox.decide(item?.id ?? '', { decision: 'allow', scope: 'always-allow' })).toBe(true);
            expect(await pending).toMatchObject({ outcome: 'approved', via: 'user', token: { scope: 'allow-once' } });
          }
        }
        expect(audit.filter((entry) => entry.status === 'asked').at(-1)?.detail).toContain('held by the rule on risky combinations');
        // A lock asks every time as it is: the card does not name the rule as the reason.
        void inbox.request(act('home-secure'), 'lock');
        expect((await waiting(inbox, 1))[0]?.facts?.safetyGate).toBeUndefined();
        inbox.cancel('lock');
        await waiting(inbox, 0);
        // The permissions are not gone: they answer again once the rule no longer holds the bot.
        state.settings = offline('ask');
        expect(await inbox.request(act('home-switch'), 'free')).toMatchObject({ outcome: 'approved', via: 'grant' });
      });

      describe('when the connection is removed or its address changes', () => {
        const home = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ kind: 'http-api', id: 'home', name: 'Home', baseUrl: 'http://home.lan:8123/api', allowedHosts: ['home.lan:8123'], preset: 'home-assistant', ...over });
        /** A settings store as the inbox's listener sees it. */
        const store = (first: Settings): { get(): Settings; onChange(cb: (settings: Settings) => void): () => void; save(next: Settings): void } => {
          let current = first;
          const listeners = new Set<(settings: Settings) => void>();
          return { get: () => current, onChange: (cb) => (listeners.add(cb), () => void listeners.delete(cb)), save: (next) => ((current = next), listeners.forEach((cb) => cb(next))) };
        };
        const withHomes = (...connectors: Record<string, unknown>[]): Settings => Settings.parse({ ...at('ask'), connectors });

        const prepared = async (): Promise<{ made: Rig; saved: ReturnType<typeof store>; waits: Promise<unknown> }> => {
          const made = await rig(dir);
          made.state.settings = withHomes(home(), home({ id: 'home-2', name: 'Cabin' }));
          const saved = store(made.state.settings);
          forgetWithConnections(saved, made.inbox);
          await ask(made.inbox, act('home-switch'), { decision: 'allow', scope: 'always-allow' }, 'always');
          await ask(made.inbox, act('home-control'), { decision: 'allow', scope: 'allow-for-task' }, 'task');
          await ask(made.inbox, act('home-switch', { ruleKey: 'connector:home-2:set_switch:switch.heater' }), { decision: 'allow', scope: 'always-allow' }, 'cabin');
          await made.inbox.request(act('home-switch', { unattended: true, ruleKey: 'connector:home:set_switch:switch.pump' }), 'night');
          expect(await made.inbox.decide(made.inbox.list()[0]?.id ?? '', { decision: 'allow', scope: 'allow-once' })).toBe(true);
          expect(made.inbox.grants().map((grant) => grant.scope).sort()).toEqual(['allow-for-task', 'always-allow', 'always-allow', 'next-run']);
          await made.inbox.request(act('home-switch', { unattended: true, ruleKey: 'connector:home:set_switch:switch.fridge' }), 'queued');
          const waits = made.inbox.request(act('home-secure'), 'lock');
          await waiting(made.inbox, 2);
          return { made, saved, waits };
        };

        it.each([
          ['removed', 'connection-removed', [home({ id: 'home-2', name: 'Cabin' })]],
          ['pointed at another address', 'connection-moved', [home({ baseUrl: 'http://other.lan:8123/api', allowedHosts: ['other.lan:8123'] }), home({ id: 'home-2', name: 'Cabin' })]],
        ])('%s: every permission for it goes, what waits is closed, and the other home keeps its own', async (_how, why, left) => {
          const { made, saved, waits } = await prepared();
          const { inbox, audit } = made;
          made.state.settings = withHomes(...left);
          saved.save(made.state.settings);
          await inbox.settled();
          expect(inbox.grants().map((grant) => grant.ruleKey)).toEqual(['connector:home-2:set_switch:switch.heater']);
          expect(inbox.list()).toEqual([]);
          expect(await waits).toEqual({ outcome: 'denied', by: 'policy', reasonCode: why });
          expect(audit.filter((entry) => entry.status === 'revoked').map((entry) => entry.detail?.split('; ')[1])).toEqual([why, why, why]);
          expect(audit.filter((entry) => entry.status === 'cancelled' && entry.detail?.includes(why) === true)).toHaveLength(2);
          // Gone from the file as well: the next start of the app does not bring them back.
          expect(await readFile(join(dir, 'grants.json'), 'utf8')).not.toContain('connector:home:');
          // The next connection gets the freed id, and starts with nothing allowed.
          made.state.settings = withHomes(home({ baseUrl: 'https://elsewhere.example.com/api' }));
          saved.save(made.state.settings);
          expect(await runs(inbox, act('home-switch'))).toBe(false);
        });

        it('a change that leaves it where it is takes nothing away', async () => {
          const { made, saved } = await prepared();
          saved.save(withHomes(home({ name: 'Our house', enabled: false }), home({ id: 'home-2', name: 'Cabin' })));
          await made.inbox.settled();
          expect(made.inbox.grants()).toHaveLength(4);
          expect(made.inbox.list()).toHaveLength(2);
        });

        it('what an earlier start left behind for a connection that is gone is dropped at the next one', async () => {
          const { made } = await prepared();
          await made.inbox.settled();
          const next = await rig(dir);
          expect(next.inbox.grants()).toHaveLength(3);
          forgetWithConnections(store(withHomes(home({ id: 'home-2', name: 'Cabin' }))), next.inbox);
          await next.inbox.settled();
          expect(next.inbox.grants().map((grant) => grant.ruleKey)).toEqual(['connector:home-2:set_switch:switch.heater']);
        });
      });
    });

    describe('a Google spreadsheet', () => {
      const ORDERS = 'made-up-orders-sheet';
      const STOCK = 'made-up-stock-sheet';
      const write = (operation: 'add_rows' | 'change_cells', sheet = ORDERS, over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput =>
        request({ kind: 'connector-call', action: 'sheet-write', ruleKey: sheetRuleKey('sheets', operation, sheet), summary: 'Change a spreadsheet', payload: { operation, sheet }, alwaysAllowOffered: true, ...over });
      const connected = (over: Record<string, unknown> = {}, preset = 'ask', bot: Record<string, unknown> = {}): Settings =>
        Settings.parse({ ...at(preset, bot), connectors: [{ kind: 'google-sheets', id: 'sheets', name: 'Sheets', allowChanges: true, spreadsheets: [{ id: ORDERS, name: 'Orders' }, { id: STOCK, name: 'Stock' }], ...over }] });

      it('is asked about at every level but Full auto, and never changed at "Read only"', async () => {
        const { inbox, state } = await rig(dir);
        const seen: Record<string, boolean> = {};
        for (const level of ['ask', 'auto', 'trusted', 'full']) {
          state.settings = connected({}, level);
          seen[level] = await runs(inbox, write('change_cells'));
        }
        expect(seen).toEqual({ ask: false, auto: false, trusted: false, full: true });
        state.settings = connected({}, 'locked');
        expect(await inbox.request(write('change_cells'), 'locked')).toMatchObject({ outcome: 'denied' });
      });

      it('there is no "always" and no "for this task" for one: either is a yes for this one change', async () => {
        const { inbox, state } = await rig(dir);
        for (const preset of ['ask', 'auto', 'trusted']) {
          state.settings = connected({}, preset);
          for (const scope of ['always-allow', 'allow-for-task'] as const) {
            // The asker claims that "always" may be offered: the stored request says it may not.
            const { decision, item } = await ask(inbox, write('add_rows'), { decision: 'allow', scope });
            expect(item.alwaysAllowOffered, preset).toBe(false);
            expect(decision, preset).toMatchObject({ outcome: 'approved', via: 'user', token: { scope: 'allow-once' } });
            expect(inbox.grants(), preset).toEqual([]);
            expect(await runs(inbox, write('add_rows')), preset).toBe(false);
          }
        }
      });

      it('an "always" that an early build saved answers nothing at any level, and is taken out at the next start', async () => {
        const old = (operation: 'add_rows' | 'change_cells') => ({ id: `old-${operation}`, botId: 'assistant', ruleKey: sheetRuleKey('sheets', operation, ORDERS), scope: 'always-allow', createdAt: '2026-01-01T00:00:00.000Z' });
        const { inbox, state } = await rig(dir);
        await ask(inbox, fetch({ ruleKey: 'net:kept.example.com' }), { decision: 'allow', scope: 'always-allow' });
        await inbox.settled();
        const file = (await readdir(dir)).find((name) => name.includes('grants'))!;
        const saved = JSON.parse(await readFile(join(dir, file), 'utf8')) as { grants: unknown[] };
        await writeFile(join(dir, file), JSON.stringify({ ...saved, grants: [...saved.grants, old('add_rows'), old('change_cells')] }));

        const next = await rig(dir);
        expect(next.inbox.grants()).toHaveLength(3);
        for (const preset of ['ask', 'auto', 'trusted']) {
          next.state.settings = connected({}, preset);
          for (const operation of ['add_rows', 'change_cells'] as const) expect(await runs(next.inbox, write(operation)), `${preset} ${operation}`).toBe(false);
        }
        // At Full auto the level answers, and not the old yes; where the rule on risky combinations holds the bot, neither does.
        next.state.settings = connected({}, 'full');
        expect(await next.inbox.request(write('change_cells'), 'full')).toMatchObject({ outcome: 'approved', via: 'rule' });
        next.state.settings = connected({}, 'full', { network: { mode: 'unrestricted' }, tools: ['web_fetch', 'read_file', 'sheets__read', 'sheets__add_rows'] });
        expect(await runs(next.inbox, write('add_rows'))).toBe(false);

        state.settings = connected();
        forgetWithConnections({ get: () => state.settings, onChange: () => () => undefined }, next.inbox);
        await next.inbox.settled();
        expect(next.inbox.grants().map((grant) => grant.ruleKey)).toEqual(['net:kept.example.com']);
        expect(next.audit.filter((entry) => entry.kind === 'grant' && JSON.stringify(entry).includes('not-given-any-more'))).toHaveLength(2);
      });

      it('while the rule on risky combinations holds the bot, every change asks, at Full auto too', async () => {
        const { inbox, state } = await rig(dir);
        // Reads what others write into the sheets, holds the owner's own data in them, and may use the network.
        for (const preset of ['ask', 'auto', 'trusted', 'full']) {
          state.settings = connected({}, preset, { network: { mode: 'unrestricted' }, tools: ['web_fetch', 'read_file', 'sheets__read', 'sheets__add_rows'] });
          void inbox.request(write('add_rows'), preset);
          const [item] = await waiting(inbox, 1);
          expect(item, preset).toMatchObject({ alwaysAllowOffered: false });
          // The card says that it is this rule where the level alone would have let it through.
          expect(item?.facts?.safetyGate === true, preset).toBe(preset === 'full');
          inbox.cancel(preset);
          await waiting(inbox, 0);
        }
      });

      it.each([
        ['one spreadsheet is taken off the list', { spreadsheets: [{ id: STOCK, name: 'Stock' }] }, [sheetRuleKey('sheets', 'add_rows', STOCK)], 'connection-narrowed'],
        ['changes are switched off', { allowChanges: false }, [], 'connection-narrowed'],
        ['the connection is replaced by one of another name', { id: 'sheets-2' }, [], 'connection-removed'],
        ['a spreadsheet only gets another name', { spreadsheets: [{ id: ORDERS, name: 'Sales' }, { id: STOCK, name: 'Stock' }] }, [sheetRuleKey('sheets', 'add_rows', ORDERS), sheetRuleKey('sheets', 'add_rows', STOCK)], null],
      ] as const)('when %s, exactly the permissions and requests for what is gone go too', async (_how, over, left, why) => {
        const { inbox, state } = await rig(dir);
        let current = connected();
        const listeners = new Set<(settings: Settings) => void>();
        forgetWithConnections({ get: () => current, onChange: (cb: (settings: Settings) => void) => (listeners.add(cb), () => void listeners.delete(cb)) }, inbox);
        state.settings = current;
        // Asked for with nobody there and allowed later: the one kind of permission there is for a spreadsheet, a yes for the next time.
        for (const sheet of [ORDERS, STOCK]) {
          expect(await inbox.request(write('add_rows', sheet, { unattended: true, sessionId: 'routine-1' }), sheet)).toMatchObject({ outcome: 'queued' });
          expect(await inbox.decide((await waiting(inbox, 1))[0]!.id, { decision: 'allow' })).toBe(true);
          await waiting(inbox, 0);
        }
        expect(inbox.grants().map((grant) => grant.scope)).toEqual(['next-run', 'next-run']);
        const waits = inbox.request(write('change_cells'), 'waits');
        await waiting(inbox, 1);
        current = connected(over);
        state.settings = current;
        listeners.forEach((cb) => cb(current));
        await inbox.settled();
        expect(inbox.grants().map((grant) => grant.ruleKey).sort()).toEqual([...left].sort());
        if (why === null) expect(inbox.list()).toHaveLength(1);
        else expect(await waits).toEqual({ outcome: 'denied', by: 'policy', reasonCode: why });
      });
    });

    describe('a yes for one calendar of a password mailbox', () => {
      const FAMILY = 'https://dav.shop.example/dav/family/';
      const WORK = 'https://dav.shop.example/dav/work/';
      const keyOf = (href: string): string => calendarRuleKey('post', { address: href, name: '' });
      const chosen = (...hrefs: string[]): Settings =>
        Settings.parse({
          ...at('ask'),
          mail: {
            mailboxes: [
              { id: 'post', label: 'Post', provider: 'imap', address: 'owner@shop.example', ...(hrefs.length > 0 ? { dav: { calendarUrl: 'https://dav.shop.example/', calendars: hrefs.map((href) => ({ href, name: 'x' })) } } : {}) },
              { id: 'shop', label: 'Shop', provider: 'gmail', address: 'shop@shop.example' },
            ],
          },
        });
      const entry = (ruleKey: string, over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => request({ kind: 'calendar-event', action: 'calendar-write', ruleKey, summary: 'Add an entry', payload: { title: 'Dentist' }, facts: { hasAttendees: false }, ...over });

      it('answers for that calendar only, and goes for good when the owner takes the calendar away', async () => {
        const { inbox, state, audit } = await rig(dir);
        state.settings = chosen(FAMILY, WORK);
        const listeners = new Set<(settings: Settings) => void>();
        const save = (next: Settings): void => ((state.settings = next), listeners.forEach((cb) => cb(next)));
        forgetWithCalendars({ get: () => state.settings, onChange: (cb) => (listeners.add(cb), () => void listeners.delete(cb)) }, inbox);
        for (const key of [keyOf(FAMILY), calendarRuleKey('shop')]) await ask(inbox, entry(key), { decision: 'allow', scope: 'always-allow' }, key);
        expect(await inbox.request(entry(keyOf(FAMILY)), 'a')).toMatchObject({ outcome: 'approved', via: 'grant' });
        expect(await inbox.request(entry(keyOf(WORK), { unattended: true }), 'b')).toMatchObject({ outcome: 'queued' });
        const change = calendarChangeRuleKey('update', 'post', { address: FAMILY, name: '' });
        const waits = inbox.request(entry(change, { alwaysAllowOffered: false }), 'c');
        await waiting(inbox, 2);

        // Another choice that keeps it changes nothing.
        save(chosen(WORK, FAMILY));
        await inbox.settled();
        expect([inbox.grants().length, inbox.list().length]).toEqual([2, 2]);

        save(chosen(WORK));
        expect(await waits).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'calendar-removed' });
        await inbox.settled();
        expect(inbox.grants().map((grant) => grant.ruleKey)).toEqual(['calendar_create:shop']);
        expect(inbox.list().map((item) => item.ruleKey)).toEqual([keyOf(WORK)]);
        expect(audit.filter((line) => line.status === 'revoked').map((line) => line.detail?.split('; ')[1])).toEqual(['calendar-removed']);
        // Chosen once more, it starts with nothing allowed. Without any calendar, or without the mailbox, nothing waits either.
        save(chosen(FAMILY, WORK));
        expect(await inbox.request(entry(keyOf(FAMILY), { unattended: true }), 'd')).toMatchObject({ outcome: 'queued' });
        save(chosen());
        await inbox.settled();
        expect(inbox.list()).toEqual([]);
        save(Settings.parse(at('ask')));
        await inbox.settled();
        expect(inbox.grants()).toEqual([]);
      });

      it('is listed in words that say it is for one calendar', () => {
        expect(grantWords(keyOf(FAMILY))).toBe('Add entries that invite nobody to one calendar of the mailbox \u201cpost\u201d, the one the request named');
        expect(grantWords(calendarRuleKey('shop'))).toBe('Add entries that invite nobody to the calendar of the mailbox \u201cshop\u201d');
      });
    });

    it('a level gives a turn on a messaging platform nothing it did not have before', async () => {
      const { inbox, state, audit } = await rig(dir);
      state.settings = at('full');
      for (const sessionId of ['discord-123', 'telegram-123', 'slack-123']) {
        const there = { sessionId, runId: `run-${sessionId}`, unattended: true } as const;
        // A file change in the folder ran before the levels, at "auto", and still does.
        expect(await inbox.request(request(there), 'a')).toMatchObject({ outcome: 'approved', via: 'rule' });
        // Everything the levels added waits for the owner: the web, a connection, a command, a delete.
        for (const input of [fetch(there), change(there), clean(there), small(there)]) expect((await inbox.request(input, 'b')).outcome, `${sessionId}: ${input.ruleKey}`).toBe('queued');
      }
      expect(audit.find((entry) => entry.status === 'allowed-by-rule')?.detail).toMatch(/^preset full \(messaging\); approval /);
      // The same bot in its own chat is at "Full auto".
      expect(await inbox.request(change({ runId: 'run-chat' }), 'c')).toMatchObject({ outcome: 'approved', via: 'rule' });
    });

    it('"always allow" and "for this task" answer as before at every level', async () => {
      const { inbox, state } = await rig(dir);
      state.settings = at('auto');
      const first = await ask(inbox, fetch(), { decision: 'allow', scope: 'always-allow' });
      expect(first.decision).toMatchObject({ outcome: 'approved', via: 'user', token: { scope: 'always-allow' } });
      expect(await inbox.request(fetch({ runId: 'run-2' }), 'r2')).toMatchObject({ outcome: 'approved', via: 'grant' });
      const task = await ask(inbox, request({ action: 'handoff', ruleKey: 'tool:hand_off' }), { decision: 'allow', scope: 'allow-for-task' });
      expect(task.decision).toMatchObject({ outcome: 'approved', token: { scope: 'allow-for-task' } });
      expect(await inbox.request(request({ action: 'handoff', ruleKey: 'tool:hand_off', payload: { to: 'other' } }), 'r3')).toMatchObject({ outcome: 'approved', via: 'grant' });
      // At "full" a change through a connection runs by the level; no "always" is ever stored for one.
      state.settings = at('trusted');
      const asked = await ask(inbox, change({ alwaysAllowOffered: true }), { decision: 'allow', scope: 'always-allow' });
      expect(asked.decision).toMatchObject({ outcome: 'approved', token: { scope: 'allow-once' } });
      expect(inbox.grants().some((grant) => grant.ruleKey === 'connector:crm__update')).toBe(false);
    });

    it('drops a "held by the rule on risky combinations" mark the asker put on its own request', async () => {
      const { inbox } = await rig(dir);
      const pending = inbox.request(request({ facts: { safetyGate: true, fileCount: 2 } }), 'r1');
      const [item] = await waiting(inbox, 1);
      expect(item?.facts).toEqual({ fileCount: 2 });
      inbox.cancel('r1');
      await pending;
    });
  });

  describe('scopes', () => {
    it('allow once: a token for this request and no grant', async () => {
      const { inbox } = await rig(dir);
      const { decision, item } = await ask(inbox, request(), { decision: 'allow' });
      expect(decision).toMatchObject({ outcome: 'approved', via: 'user', token: { approvalId: item.id, payloadHash: item.payloadHash, scope: 'allow-once', botId: 'assistant', taskId: 'task-1' } });
      expect(inbox.grants()).toEqual([]);
      // The same thing again asks again.
      void inbox.request(request(), 'r2');
      expect(await waiting(inbox, 1)).toHaveLength(1);
      inbox.cancel('r2');
    });

    it('allow for this task: resolves the same run\'s other open requests with the same rule key, and only those (P-228)', async () => {
      const { inbox, audit } = await rig(dir);
      const first = inbox.request(request({ payload: { path: '1.txt' } }), 'r1');
      const sameKey = inbox.request(request({ payload: { path: '2.txt' } }), 'r2');
      const otherKey = inbox.request(request({ action: 'edit', ruleKey: 'tool:edit_file', payload: { path: '1.txt' } }), 'r3');
      const otherRun = inbox.request(request({ runId: 'run-2', taskId: 'task-2', payload: { path: '3.txt' } }), 'r4');
      const items = await waiting(inbox, 4);
      expect(await inbox.decide(items[0]?.id ?? '', { decision: 'allow', scope: 'allow-for-task' })).toBe(true);

      expect(await first).toMatchObject({ outcome: 'approved', via: 'user', token: { scope: 'allow-for-task' } });
      expect(await sameKey).toMatchObject({ outcome: 'approved', via: 'grant', token: { scope: 'allow-for-task', approvalId: items[1]?.id, payloadHash: items[1]?.payloadHash } });
      const left = inbox.list();
      expect(left.map((item) => item.ruleKey).sort()).toEqual(['tool:edit_file', 'tool:write_file']);
      expect(left.find((item) => item.ruleKey === 'tool:write_file')?.runId).toBe('run-2');
      expect(audit.map((e) => e.status)).toContain('allowed-for-task');
      expect(audit.map((e) => e.status)).toContain('allowed-by-grant');

      // Later in the same task the same key no longer asks; another task still does.
      expect(await inbox.request(request({ payload: { path: '4.txt' } }), 'r5')).toMatchObject({ outcome: 'approved', via: 'grant' });
      void inbox.request(request({ taskId: 'task-9', payload: { path: '5.txt' } }), 'r6');
      expect(await waiting(inbox, 3)).toHaveLength(3);
      for (const ref of ['r3', 'r4', 'r6']) inbox.cancel(ref);
      await Promise.all([otherKey, otherRun]);
    });

    it('allow for this task is for the time the owner is there: a turn the app starts later in the same task, or a job handed out in it, is asked about', async () => {
      const { inbox } = await rig(dir);
      await ask(inbox, request(), { decision: 'allow', scope: 'allow-for-task' });
      await ask(inbox, command('npm test && npm run lint', { ruleKey: 'shell:compound', alwaysAllowOffered: false }), { decision: 'allow', scope: 'allow-for-task' });
      const compound = command('npm test && npm run lint', { ruleKey: 'shell:compound', alwaysAllowOffered: false });

      // Another turn of the owner's in that task: nothing is asked twice.
      expect(await inbox.request(request({ runId: 'run-2', payload: { path: '2.txt' } }), 'r2')).toMatchObject({ outcome: 'approved', via: 'grant' });
      expect(await inbox.request({ ...compound, runId: 'run-2' }, 'r3')).toMatchObject({ outcome: 'approved', via: 'grant' });
      // The same bot, the same conversation, the same task, and nobody there: both are left for the owner.
      expect(await inbox.request(request({ runId: 'run-3', unattended: true, payload: { path: '3.txt' } }), 'r4')).toMatchObject({ outcome: 'queued' });
      expect(await inbox.request({ ...compound, runId: 'run-3', unattended: true }, 'r5')).toMatchObject({ outcome: 'queued' });
      // The yes itself is untouched by that.
      expect(await inbox.request(request({ runId: 'run-4', payload: { path: '4.txt' } }), 'r6')).toMatchObject({ outcome: 'approved', via: 'grant' });
    });

    it('allow for this task does not sweep in a request that must always be asked', async () => {
      const { inbox } = await rig(dir);
      const del = (path: string, fileCount: number): ApprovalRequestInput => request({ kind: 'delete', action: 'delete', ruleKey: 'tool:delete_file', payload: { path }, facts: { fileCount } });
      const small = inbox.request(del('one.txt', 1), 'r1');
      const huge = inbox.request(del('everything', 9000), 'r2');
      const items = await waiting(inbox, 2);
      await inbox.decide(items[0]?.id ?? '', { decision: 'allow', scope: 'allow-for-task' });
      expect((await small).outcome).toBe('approved');
      expect(inbox.list().map((item) => item.id)).toEqual([items[1]?.id]);
      // And on the always-asked card itself it is a plain yes for that one action.
      await inbox.decide(items[1]?.id ?? '', { decision: 'allow', scope: 'allow-for-task' });
      expect(await huge).toMatchObject({ outcome: 'approved', token: { scope: 'allow-once' } });
      const third = inbox.request(del('everything-else', 9000), 'r3');
      expect(await waiting(inbox, 1)).toHaveLength(1);
      inbox.cancel('r3');
      // Waited for: the cancel saves in the background, and the folder is removed when the test ends.
      expect(await third).toMatchObject({ outcome: 'cancelled' });
    });

    it('always allow: a lasting grant for exactly that key (P-229, X-38)', async () => {
      const { inbox } = await rig(dir);
      const { decision } = await ask(inbox, command('git status'), { decision: 'allow', scope: 'always-allow' });
      expect(decision).toMatchObject({ outcome: 'approved', token: { scope: 'always-allow' } });
      expect(inbox.grants()).toMatchObject([{ botId: 'assistant', ruleKey: 'shell:git status', scope: 'always-allow' }]);

      expect(await inbox.request(command('git status --short', { taskId: 'task-2' }), 'r2')).toMatchObject({ outcome: 'approved', via: 'grant' });
      // Another command, another tool and another bot's same command all still ask.
      const others = [command('git push', { taskId: 'task-2' }), request({ taskId: 'task-2' }), request({ taskId: 'task-2', kind: 'network-request', action: 'network', ruleKey: 'net:example.com', payload: { url: 'https://example.com/' } })];
      const asked = others.map((input, i) => inbox.request(input, `o${i}`));
      expect(await waiting(inbox, 3)).toHaveLength(3);
      others.forEach((_, i) => inbox.cancel(`o${i}`));
      // Waited for: each cancel saves in the background, and the folder is removed when the test ends.
      for (const answer of await Promise.all(asked)) expect(answer).toMatchObject({ outcome: 'cancelled' });
    });

    it('always allow is not created where it was not offered', async () => {
      const { inbox } = await rig(dir);
      const { decision } = await ask(inbox, command('a && b', { ruleKey: 'shell:compound', alwaysAllowOffered: false }), { decision: 'allow', scope: 'always-allow' });
      expect(decision).toMatchObject({ outcome: 'approved', token: { scope: 'allow-once' } });
      expect(inbox.grants()).toEqual([]);
    });

    it('always allow is not created for a command with a finding, and an earlier grant does not cover one', async () => {
      const { inbox } = await rig(dir);
      await ask(inbox, command('rm notes.txt', { ruleKey: 'shell:rm' }), { decision: 'allow', scope: 'always-allow' });
      expect(inbox.grants()).toHaveLength(1);
      const risky = command('rm -rf .', { ruleKey: 'shell:rm', findings: ['destructive'] });
      const { decision } = await ask(inbox, risky, { decision: 'allow', scope: 'always-allow' }, 'r2');
      expect(decision).toMatchObject({ token: { scope: 'allow-once' } });
      expect(inbox.grants()).toHaveLength(1);
    });

    it('a grant can be revoked, and then the bot asks again', async () => {
      const { inbox, audit } = await rig(dir);
      await ask(inbox, request(), { decision: 'allow', scope: 'always-allow' });
      const [grant] = inbox.grants();
      await inbox.revokeGrant(grant?.id ?? '');
      await inbox.revokeGrant('no-such-grant');
      expect(inbox.grants()).toEqual([]);
      expect(audit.filter((e) => e.kind === 'grant').map((e) => e.status)).toEqual(['revoked']);
      void inbox.request(request(), 'r2');
      expect(await waiting(inbox, 1)).toHaveLength(1);
      inbox.cancel('r2');
    });

    it('an "always" for a command stops counting when commands are no longer contained', async () => {
      const { inbox, state } = await rig(dir);
      await ask(inbox, command('git status'), { decision: 'allow', scope: 'always-allow' });
      state.contained = false;
      void inbox.request(command('git status'), 'r2');
      expect(await waiting(inbox, 1)).toHaveLength(1);
      inbox.cancel('r2');
    });
  });

  describe('unattended runs (P-232, X-29)', () => {
    const nightly = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => command('git push', { runId: 'routine-run-1', taskId: 'routine-task-1', sessionId: 'routine-1', unattended: true, ...over });

    it('never waits: the answer is "queued" at once and nothing was approved', async () => {
      const { inbox, audit } = await rig(dir);
      const started = Date.now();
      const decision = await inbox.request(nightly(), 'r1');
      expect(Date.now() - started).toBeLessThan(1000);
      const [item] = inbox.list();
      expect(decision).toEqual({ outcome: 'queued', approvalId: item?.id });
      expect(item?.state).toBe('queued');
      expect(audit.map((e) => e.status)).toEqual(['queued']);
      // What a rule allows still runs unattended, and what a rule refuses is still refused.
      expect(await inbox.request(nightly({ kind: 'tool-call', action: 'read', ruleKey: 'tool:read_file' }), 'r2')).toMatchObject({ outcome: 'approved', via: 'rule' });
      expect(await inbox.request(nightly({ action: 'outside-workspace' }), 'r3')).toMatchObject({ outcome: 'denied', by: 'policy' });
    });

    it('a request raised at night is still there in the morning, after a restart, and has not run', async () => {
      const first = await rig(dir);
      await first.inbox.request(nightly(), 'r1');
      // Ten hours and an app restart later.
      clock.now += 10 * 60 * 60 * 1000;
      const { inbox, audit } = await rig(dir);
      const [item] = inbox.list();
      expect(item).toMatchObject({ state: 'queued', ruleKey: 'shell:git push', botName: 'Assistant', sessionId: 'routine-1' });
      expect(JSON.parse(item?.payloadText ?? '')).toEqual({ command: 'git push' });
      expect(audit.some((e) => e.status.startsWith('allowed'))).toBe(false);
      expect(inbox.grants()).toEqual([]);
    });

    it('allowing it later runs nothing now: it lets that exact action through once, for that bot, next time', async () => {
      const { inbox, audit } = await rig(dir);
      await inbox.request(nightly(), 'r1');
      const [item] = inbox.list();
      expect(await inbox.decide(item?.id ?? '', { decision: 'allow' })).toBe(true);
      expect(inbox.list()).toEqual([]);
      const [grant] = inbox.grants();
      expect(grant).toMatchObject({ scope: 'next-run', botId: 'assistant', ruleKey: 'shell:git push', payloadHash: item?.payloadHash });
      expect(Date.parse(grant?.expiresAt ?? '') - clock.now).toBe(QUEUED_LIFETIME_MS);
      expect(audit.map((e) => e.status)).toEqual(['queued', 'allowed-next-run']);

      // A different command under the same key is not what the user saw.
      expect(await inbox.request(nightly({ payload: { command: 'git push --force' } }), 'r2')).toMatchObject({ outcome: 'queued' });
      // The next run asks for exactly it: allowed, once.
      expect(await inbox.request(nightly({ runId: 'routine-run-2', taskId: 'routine-task-2' }), 'r3')).toMatchObject({ outcome: 'approved', via: 'grant', token: { scope: 'allow-once', payloadHash: item?.payloadHash } });
      expect(inbox.grants()).toEqual([]);
      expect(await inbox.request(nightly({ runId: 'routine-run-3', taskId: 'routine-task-3' }), 'r4')).toMatchObject({ outcome: 'queued' });
    });

    it('the next-run permission survives a restart and expires after seven days', async () => {
      const first = await rig(dir);
      await first.inbox.request(nightly(), 'r1');
      await first.inbox.decide(first.inbox.list()[0]?.id ?? '', { decision: 'allow' });
      const second = await rig(dir);
      expect(second.inbox.grants()).toMatchObject([{ scope: 'next-run' }]);
      clock.now += QUEUED_LIFETIME_MS + 1;
      expect(second.inbox.grants()).toEqual([]);
      expect(await second.inbox.request(nightly(), 'r2')).toMatchObject({ outcome: 'queued' });
    });

    it('allowing what a bot left while it carried on by itself in a chat is for its next try there, whether the owner is back or not, and once', async () => {
      const { inbox } = await rig(dir);
      const left = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => request({ sessionId: 'chat-1', unattended: true, ...over });
      for (const unattended of [true, false]) {
        await inbox.request(left(), 'r1');
        expect(await inbox.decide(inbox.list()[0]?.id ?? '', { decision: 'allow' })).toBe(true);
        // Anything else than what was shown is asked about.
        expect(await inbox.request(left({ payload: { path: 'other.txt' } }), 'r2')).toMatchObject({ outcome: 'queued' });
        expect(await inbox.decide(inbox.list()[0]?.id ?? '', { decision: 'deny' })).toBe(true);
        expect(await inbox.request(left({ runId: 'run-next', unattended }), 'r3')).toMatchObject({ outcome: 'approved', via: 'grant', token: { scope: 'allow-once' } });
        expect(inbox.grants()).toEqual([]);
      }
    });

    it('a scheduled task that writes different content each time can be given a standing permission from the queued card', async () => {
      const save = (content: string, run: string): ApprovalRequestInput =>
        request({ kind: 'tool-call', action: 'write', ruleKey: 'tool:write_file', summary: 'Write summary.txt', payload: { path: 'summary.txt', content }, runId: `run-${run}`, taskId: `task-${run}`, sessionId: 'routine-1', unattended: true });
      const { inbox, audit } = await rig(dir);
      expect(await inbox.request(save('Summary for run 1', '1'), 'r1')).toMatchObject({ outcome: 'queued' });

      // "Allow next time" is for exactly what was shown, so the next run, with new content, waits again.
      expect(await inbox.decide(inbox.list()[0]?.id ?? '', { decision: 'allow' })).toBe(true);
      expect(await inbox.request(save('Summary for run 2', '2'), 'r2')).toMatchObject({ outcome: 'queued' });

      // "Always allow" from the queued card: nothing runs now, and from the next run on this kind of action is let through.
      expect(await inbox.decide(inbox.list()[0]?.id ?? '', { decision: 'allow', scope: 'always-allow' })).toBe(true);
      expect(inbox.list()).toEqual([]);
      expect(inbox.grants().map((grant) => grant.scope).sort()).toEqual(['always-allow', 'next-run']);
      expect(audit.map((e) => e.status)).toEqual(['queued', 'allowed-next-run', 'queued', 'allowed-always']);
      expect(await inbox.request(save('Summary for run 3', '3'), 'r3')).toMatchObject({ outcome: 'approved', via: 'grant', token: { scope: 'always-allow' } });
      expect(await inbox.request(save('Summary for run 4', '4'), 'r4')).toMatchObject({ outcome: 'approved', via: 'grant' });
      // It survives a restart, like any standing permission.
      const again = await rig(dir);
      expect(await again.inbox.request(save('Summary for run 5', '5'), 'r5')).toMatchObject({ outcome: 'approved', via: 'grant' });
    });

    it('"always" from a queued card is only what the request offered: a command with a warning sign stays a one-off', async () => {
      const { inbox } = await rig(dir);
      await inbox.request(nightly({ findings: ['publishes', 'network'], alwaysAllowOffered: false }), 'r1');
      const [item] = inbox.list();
      expect(await inbox.decide(item?.id ?? '', { decision: 'allow', scope: 'always-allow' })).toBe(true);
      expect(inbox.grants()).toMatchObject([{ scope: 'next-run', payloadHash: item?.payloadHash }]);
    });

    it('dismissing it leaves no permission behind', async () => {
      const { inbox, audit } = await rig(dir);
      await inbox.request(nightly(), 'r1');
      expect(await inbox.decide(inbox.list()[0]?.id ?? '', { decision: 'deny' })).toBe(true);
      expect(inbox.list()).toEqual([]);
      expect(inbox.grants()).toEqual([]);
      expect(audit.map((e) => e.status)).toEqual(['queued', 'dismissed']);
    });

    it('a routine asking for the same thing again is one line in the inbox, and stopping its run leaves it there', async () => {
      const { inbox } = await rig(dir);
      const a = await inbox.request(nightly(), 'r1');
      const b = await inbox.request(nightly({ runId: 'routine-run-2' }), 'r2');
      expect(b).toEqual(a);
      expect(inbox.list()).toHaveLength(1);
      inbox.cancelRun('routine-run-1');
      inbox.cancel('r1');
      // Both are steps in the inbox's own queue: when it has run them all, they have done whatever they do.
      await inbox.settled();
      expect(inbox.list()).toHaveLength(1);
    });
  });

  describe('tokens (X-28)', () => {
    it('verifies once, for the exact payload, before it expires', async () => {
      const { inbox } = await rig(dir);
      const input = request();
      const { decision } = await ask(inbox, input, { decision: 'allow' });
      if (decision.outcome !== 'approved') throw new Error('expected an approval');
      const token = decision.token;
      expect(Date.parse(token.expiresAt ?? '') - Date.parse(token.grantedAt)).toBe(TOKEN_LIFETIME_MS);

      // One changed byte is another action.
      expect(inbox.verify(token, { path: 'notes.txt', content: 'hellp' })).toBe(false);
      expect(inbox.verify(token, { path: 'notes.txt' })).toBe(false);
      // A token that was edited is not the one that was issued.
      expect(inbox.verify({ ...token, scope: 'always-allow' }, input.payload)).toBe(false);
      expect(inbox.verify({ ...token, botId: 'other' }, input.payload)).toBe(false);
      expect(inbox.verify({ ...token, expiresAt: '2099-01-01T00:00:00.000Z' }, input.payload)).toBe(false);
      expect(inbox.verify({ ...token, approvalId: 'made-up' }, input.payload)).toBe(false);
      expect(inbox.verify({ nonsense: true } as unknown as ApprovalToken, input.payload)).toBe(false);

      // Key order does not matter; the content does.
      expect(inbox.verify(token, { content: 'hello', path: 'notes.txt' })).toBe(true);
      // Single use.
      expect(inbox.verify(token, input.payload)).toBe(false);
    });

    it('does not verify after it expires', async () => {
      const { inbox } = await rig(dir);
      const input = request();
      const { decision } = await ask(inbox, input, { decision: 'allow' });
      if (decision.outcome !== 'approved') throw new Error('expected an approval');
      clock.now += TOKEN_LIFETIME_MS + 1;
      expect(inbox.verify(decision.token, input.payload)).toBe(false);
    });

    it('a token from before a restart is unknown', async () => {
      const first = await rig(dir);
      const input = request();
      const { decision } = await ask(first.inbox, input, { decision: 'allow' });
      if (decision.outcome !== 'approved') throw new Error('expected an approval');
      const second = await rig(dir);
      expect(second.inbox.verify(decision.token, input.payload)).toBe(false);
    });
  });

  describe('storage', () => {
    it('writes inbox.json and grants.json with a version, atomically, and leaves no temp files', async () => {
      const { inbox } = await rig(dir);
      await ask(inbox, request(), { decision: 'allow', scope: 'always-allow' });
      await inbox.request(command('git push', { unattended: true }), 'r2');
      const inboxFile = JSON.parse(await readFile(join(dir, 'inbox.json'), 'utf8')) as { version: number; items: ApprovalItem[] };
      const grantsFile = JSON.parse(await readFile(join(dir, 'grants.json'), 'utf8')) as { version: number; grants: unknown[] };
      expect(inboxFile.version).toBe(1);
      expect(inboxFile.items.map((item) => item.state)).toEqual(['queued']);
      expect(grantsFile).toMatchObject({ version: 1, grants: [{ scope: 'always-allow', ruleKey: 'tool:write_file' }] });
      expect((await readdir(dir)).sort()).toEqual(['grants.json', 'inbox.json']);
    });

    it('at start, a request that was waiting on a person is cancelled; always-allow grants are kept; task grants are not', async () => {
      const first = await rig(dir);
      await ask(first.inbox, request(), { decision: 'allow', scope: 'always-allow' });
      await ask(first.inbox, request({ action: 'edit', ruleKey: 'tool:edit_file' }), { decision: 'allow', scope: 'allow-for-task' }, 'r2');
      void first.inbox.request(command('git push'), 'r3');
      await waiting(first.inbox, 1);
      expect(first.inbox.grants()).toHaveLength(2);
      // The waiting request is in the list before its file is written. The app is closed after that write here:
      // what is tested is what the next start does with a request it finds on disk, not which of the two wins a race
      // (on Windows the write is the slower one).
      await first.inbox.settled();

      const second = await rig(dir);
      expect(second.inbox.list()).toEqual([]);
      expect(second.audit.map((e) => e.status)).toEqual(['cancelled']);
      expect(second.inbox.grants().map((grant) => grant.scope)).toEqual(['always-allow']);
      expect(JSON.parse(await readFile(join(dir, 'inbox.json'), 'utf8'))).toEqual({ version: 1, items: [] });
    });

    it('sets aside a file it cannot use and starts with nothing waiting and nothing granted', async () => {
      await writeFile(join(dir, 'grants.json'), JSON.stringify({ version: 1, grants: [{ id: 'x', botId: 'assistant', ruleKey: '*', scope: 'everything', createdAt: '' }] }));
      await writeFile(join(dir, 'inbox.json'), '{ not json');
      const { inbox } = await rig(dir);
      expect(inbox.grants()).toEqual([]);
      expect(inbox.list()).toEqual([]);
      expect((await readdir(dir)).sort()).toEqual(['grants.json.bad-1', 'inbox.json.bad-1']);
      void inbox.request(request(), 'r1');
      expect(await waiting(inbox, 1)).toHaveLength(1);
      inbox.cancel('r1');
    });

    it('does not trust a newer file version, a stored hash or a stored state', async () => {
      await writeFile(join(dir, 'grants.json'), JSON.stringify({ version: 2, grants: [] }));
      const stored = { ...request({ unattended: true }), id: 'ap-1', botName: 'Assistant', payloadText: 'harmless', payloadHash: 'a'.repeat(64), createdAt: new Date(clock.now).toISOString(), state: 'queued' };
      await writeFile(join(dir, 'inbox.json'), JSON.stringify({ version: 1, items: [stored, { ...stored, id: 'ap-2', state: 'approved' }] }));
      const { inbox } = await rig(dir);
      // The first item's hash does not match its payload, and the file as a whole names a state that cannot be stored.
      expect(inbox.list()).toEqual([]);
      expect(inbox.grants()).toEqual([]);
    });

    it('drops a queued item whose stored hash does not match its payload', async () => {
      const first = await rig(dir);
      await first.inbox.request(command('git push', { unattended: true }), 'r1');
      const file = JSON.parse(await readFile(join(dir, 'inbox.json'), 'utf8')) as { version: number; items: ApprovalItem[] };
      (file.items[0] as ApprovalItem).payload = { command: 'git push --force' };
      await writeFile(join(dir, 'inbox.json'), JSON.stringify(file));
      const second = await rig(dir);
      expect(second.inbox.list()).toEqual([]);
      expect(second.audit.map((e) => e.status)).toEqual(['discarded']);
    });
  });

  describe('telling the asker that a person is being asked', () => {
    it('says so once, with the id the request waits under, after the request is listed and recorded', async () => {
      const listed: string[][] = [];
      const { inbox, audit } = await rig(dir, { onChange: (items) => listed.push(items.map((item) => item.id)) });
      const told: { id: string; listedThen: string[]; recordedThen: string[] }[] = [];
      const pending = inbox.request(request({ callId: 'call-7' }), 'r1', (id) => told.push({ id, listedThen: inbox.list().map((item) => item.id), recordedThen: audit.map((entry) => entry.status) }));
      const [item] = await waiting(inbox, 1);
      // The word goes out after the request is listed and recorded, so a moment after it shows in the list.
      await vi.waitFor(() => expect(told).toHaveLength(1), WAIT);
      // Whoever shows "waiting" on this word shows something a person can really answer: it is in the list, and on record.
      expect(told[0]).toEqual({ id: item?.id, listedThen: [item?.id], recordedThen: ['asked'] });
      expect(listed.at(-1)).toEqual([item?.id]);
      // The label of the call that asked travels with the request to the page. It is not part of what is approved.
      expect(item).toMatchObject({ callId: 'call-7', sessionId: 'chat-1', state: 'pending', payloadHash: payloadHash(request().payload) });
      expect(await inbox.decide(item?.id as string, { decision: 'allow', scope: 'allow-once' })).toBe(true);
      expect(await pending).toMatchObject({ outcome: 'approved', via: 'user', token: { approvalId: item?.id, payloadHash: payloadHash(request().payload) } });
      expect(told).toHaveLength(1);
    });

    it('says nothing for a request that is answered at once: allowed by a rule or a standing permission, refused, or queued', async () => {
      const { inbox, state } = await rig(dir);
      const told: string[] = [];
      const note = (id: string): void => void told.push(id);
      // Allowed by the bot's mode.
      expect(await inbox.request(request({ action: 'read', ruleKey: 'tool:read_file' }), 'r1', note)).toMatchObject({ outcome: 'approved', via: 'rule' });
      // Refused by it.
      expect(await inbox.request(request({ action: 'outside-workspace' }), 'r2', note)).toMatchObject({ outcome: 'denied', by: 'policy' });
      // Left for later by a run with nobody there.
      expect(await inbox.request(request({ unattended: true }), 'r3', note)).toMatchObject({ outcome: 'queued' });
      expect(told).toEqual([]);
      // Asked once and allowed for good: the same kind of request is then let through by that permission, unannounced.
      const first = await ask(inbox, request({ runId: 'run-2', taskId: 'task-2' }), { decision: 'allow', scope: 'always-allow' }, 'r4');
      expect(first.decision).toMatchObject({ outcome: 'approved', via: 'user' });
      expect(await inbox.request(request({ runId: 'run-3', taskId: 'task-3', payload: { path: 'other.txt', content: 'x' } }), 'r5', note)).toMatchObject({ outcome: 'approved', via: 'grant' });
      expect(told).toEqual([]);
      state.settings = Settings.parse({});
    });

    it('a listener that throws changes nothing about the request or its answer', async () => {
      const { inbox } = await rig(dir);
      const pending = inbox.request(request(), 'r1', () => {
        throw new Error('the page is gone');
      });
      const [item] = await waiting(inbox, 1);
      expect(await inbox.decide(item?.id as string, { decision: 'deny' })).toBe(true);
      expect(await pending).toEqual({ outcome: 'denied', by: 'user', reasonCode: 'user-denied' });
    });

    it('refuses a request whose label is not a label, like any other malformed request', async () => {
      const { inbox } = await rig(dir);
      expect(await inbox.request({ ...request(), callId: 'x'.repeat(201) }, 'r1')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'malformed-request' });
      expect(inbox.list()).toEqual([]);
    });
  });

  describe('where an answer was given, and telling whoever listens', () => {
    it('tells a listener when a request starts waiting and how it ended, with where the answer came from', async () => {
      const waitingIds: string[] = [];
      const endings: string[] = [];
      const { inbox, audit } = await rig(dir, {
        onWaiting: (item) => void waitingIds.push(item.id),
        onSettled: (item, how) => void endings.push(`${item.summary}: ${how.outcome}${how.origin !== undefined ? ` (${how.origin})` : ''}${how.scope !== undefined ? ` ${how.scope}` : ''}`),
        expiryMsOverride: 60_000,
      });
      // Answered at once, or left for later: nobody is waited on, so nobody is told.
      await inbox.request(request({ action: 'read', ruleKey: 'tool:read_file' }), 'r0');
      await inbox.request(request({ unattended: true, summary: 'left for later' }), 'r0b');
      expect(waitingIds).toEqual([]);

      const app = await ask(inbox, request({ summary: 'in the app' }), { decision: 'allow', scope: 'allow-once' }, 'r1');
      expect(waitingIds).toEqual([app.item.id]);
      const pending = inbox.request(request({ summary: 'on discord' }), 'r2');
      await vi.waitFor(() => expect(waitingIds).toHaveLength(2), WAIT);
      expect(await inbox.decide(waitingIds[1] as string, { decision: 'deny' }, 'discord')).toBe(true);
      expect(await pending).toEqual({ outcome: 'denied', by: 'user', reasonCode: 'user-denied' });
      const withdrawn = inbox.request(request({ summary: 'withdrawn' }), 'r3');
      await vi.waitFor(() => expect(waitingIds).toHaveLength(3), WAIT);
      inbox.cancel('r3');
      expect((await withdrawn).outcome).toBe('cancelled');
      expect(endings).toEqual(['in the app: approved (app) allow-once', 'on discord: denied (discord)', 'withdrawn: cancelled']);
      // "For this task", given on Discord: the answered request says what it covers; the run's other request, which
      // that answer covered, ends as allowed from the same place and names no scope of its own.
      const first = inbox.request(request({ summary: 'first of a task', runId: 'run-t', taskId: 'task-t' }), 'r4');
      const second = inbox.request(request({ summary: 'second of a task', runId: 'run-t', taskId: 'task-t', payload: { path: 'two.txt', content: 'two' } }), 'r5');
      await vi.waitFor(() => expect(waitingIds).toHaveLength(5), WAIT);
      expect(await inbox.decide(waitingIds[3] as string, { decision: 'allow', scope: 'allow-for-task' }, 'discord')).toBe(true);
      expect((await first).outcome).toBe('approved');
      expect((await second).outcome).toBe('approved');
      expect(endings.slice(3)).toEqual(['first of a task: approved (discord) allow-for-task', 'second of a task: approved (discord)']);
      // Only the answer given on Discord says so in the record.
      expect(audit.filter((entry) => entry.status === 'allowed-once').map((entry) => entry.detail)).toEqual([`approval ${app.item.id}`]);
      expect(audit.filter((entry) => entry.status === 'denied-by-user').map((entry) => entry.detail)).toEqual([`approval ${waitingIds[1] as string}; answered from Discord`]);
    });

    it('an answer from Discord to a request that was left for later is "allow this, as shown" or "dismiss", never "always", and whoever listens is told of the request', async () => {
      const queuedIds: string[] = [];
      const told: string[] = [];
      const { inbox, audit } = await rig(dir, { onQueued: (item) => void queuedIds.push(item.id), onQueuedApproved: (item) => void told.push(`approved ${item.kind}`), onQueuedDenied: (item) => void told.push(`denied ${item.kind}`) });
      expect(await inbox.request(request({ unattended: true }), 'r1')).toMatchObject({ outcome: 'queued' });
      // The same request asked again by the next run is the same line in the inbox, and nobody is told twice.
      expect(await inbox.request(request({ unattended: true, runId: 'run-2' }), 'r1b')).toMatchObject({ outcome: 'queued' });
      const [queued] = inbox.list();
      expect(queuedIds).toEqual([(queued as ApprovalItem).id]);
      // "Always" from there is taken as a yes to exactly this, for the next run: no standing permission is made.
      expect(await inbox.decide((queued as ApprovalItem).id, { decision: 'allow', scope: 'always-allow', learn: 'exact' }, 'discord')).toBe(true);
      expect(inbox.list()).toEqual([]);
      expect(inbox.grants()).toMatchObject([{ scope: 'next-run', payloadHash: (queued as ApprovalItem).payloadHash }]);
      expect(audit.filter((entry) => entry.status === 'allowed-always')).toEqual([]);
      expect(audit.find((entry) => entry.status === 'allowed-next-run')?.detail).toContain('; answered from Discord');
      // In the window the same answer makes the standing permission, as it always did.
      expect(await inbox.request(request({ unattended: true, payload: { path: 'other.txt', content: 'x' } }), 'r2')).toMatchObject({ outcome: 'queued' });
      expect(await inbox.decide(inbox.list()[0]?.id ?? '', { decision: 'allow', scope: 'always-allow' })).toBe(true);
      expect(inbox.grants().map((grant) => grant.scope).sort()).toEqual(['always-allow', 'next-run']);
      // A message that waited is carried out on a yes from there, and told not to go on a no, as from the window.
      const send = (text: string) => request({ unattended: true, kind: 'mail-send', action: 'send', ruleKey: 'mail:send:shop', alwaysAllowOffered: false, payload: { to: ['a@b.test'], text } });
      await inbox.request(send('one'), 'r3');
      expect(await inbox.decide(inbox.list()[0]?.id ?? '', { decision: 'allow' }, 'discord')).toBe(true);
      await inbox.request(send('two'), 'r4');
      expect(await inbox.decide(inbox.list()[0]?.id ?? '', { decision: 'deny' }, 'discord')).toBe(true);
      expect(told).toEqual(['approved mail-send', 'denied mail-send']);
      expect(audit.find((entry) => entry.status === 'dismissed')?.detail).toContain('; answered from Discord');
    });

    it('a turn on a messaging platform is waited on only where the main process agrees that the owner is at the other end, and then for a bounded time', async () => {
      const asked: string[] = [];
      let there = false;
      const { inbox } = await rig(dir, { ownerAtMessaging: (input) => (asked.push(input.sessionId ?? ''), there), expiryMsOverride: 60 * 60_000 });
      // The host says somebody is there; the main process does not agree: left for later.
      expect(await inbox.request(request({ sessionId: 'discord-500000000000000001' }), 'r1')).toMatchObject({ outcome: 'queued' });
      expect(inbox.list().map((item) => [item.state, item.unattended])).toEqual([['queued', true]]);
      // It agrees: the request waits, and for no longer than such a turn waits, whatever the setting for requests in the app says.
      there = true;
      const waitingOn = inbox.request(request({ sessionId: 'discord-500000000000000001', payload: { path: 'two.txt', content: 'x' } }), 'r2');
      const items = await waiting(inbox, 2);
      const pendingItem = items.find((item) => item.state === 'pending') as ApprovalItem;
      expect(Date.parse(pendingItem.expiresAt ?? '') - Date.parse(pendingItem.createdAt)).toBe(OWNER_DM_WAIT_MS);
      expect(await inbox.decide(pendingItem.id, { decision: 'deny' })).toBe(true);
      expect((await waitingOn).outcome).toBe('denied');
      // Nobody is asked about a conversation in the app, or about a turn that says nobody is there.
      const chat = inbox.request(request({ payload: { path: 'three.txt', content: 'x' } }), 'r3');
      const chatItem = (await waiting(inbox, 2)).find((item) => item.state === 'pending') as ApprovalItem;
      expect(Date.parse(chatItem.expiresAt ?? '') - Date.parse(chatItem.createdAt)).toBe(60 * 60_000);
      inbox.cancel('r3');
      await chat;
      await inbox.request(request({ sessionId: 'discord-500000000000000001', unattended: true, payload: { path: 'four.txt', content: 'x' } }), 'r4');
      expect(asked).toEqual(['discord-500000000000000001', 'discord-500000000000000001']);
    });

    it('a listener that throws changes nothing about the request or its answer', async () => {
      const { inbox } = await rig(dir, {
        onWaiting: () => {
          throw new Error('no connection');
        },
        onSettled: () => {
          throw new Error('no connection');
        },
      });
      const { decision } = await ask(inbox, request(), { decision: 'allow', scope: 'allow-once' });
      expect(decision).toMatchObject({ outcome: 'approved', via: 'user' });
    });
  });

  it('refuses to hold more than 500 open requests', async () => {
    const { inbox } = await rig(dir);
    for (let i = 0; i < 500; i++) await inbox.request(command(`job ${i}`, { unattended: true, ruleKey: `shell:job-${i}` }), `r${i}`);
    expect(inbox.list()).toHaveLength(500);
    expect(await inbox.request(command('one more', { unattended: true }), 'last')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'inbox-full' });
    // 500 requests, each saved to disk: 4 to 14 seconds on the hosted Windows machine, which 30 left too little room for.
  }, 90_000);
});

describe('ApprovalInbox: sending, send rules and requests carried out later (phase 1c)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-inbox-1c-'));
    clock.now = Date.parse('2026-03-01T22:00:00.000Z');
  });
  afterEach(async () => {
    await removeWhenQuiet(dir);
  });

  const PAYLOAD = { mailboxId: 'shop', from: 'shop@example.test', to: ['a@x.test'], cc: [], bcc: [], subject: 'Re: order', text: 'Thanks.', attachments: [] };
  const send = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput =>
    request({ kind: 'mail-send', action: 'send', ruleKey: 'mail:send:shop', summary: 'Send "Re: order" to a@x.test', payload: PAYLOAD, alwaysAllowOffered: false, facts: { mail: { replyInThread: true, autoSubmittedThread: false } }, ...over });

  interface Gate {
    verdict: { allow: true; ruleId: string } | { allow: false; reason: string } | 'throw';
    evaluated: ApprovalRequestInput[];
    noted: ApprovalRequestInput[];
  }
  const gate = (verdict: Gate['verdict']): Gate & { deps: Pick<ApprovalInboxDeps, 'sendRules'> } => {
    const g: Gate = { verdict, evaluated: [], noted: [] };
    return Object.assign(g, {
      deps: {
        sendRules: {
          evaluate: (req: ApprovalRequestInput) => {
            g.evaluated.push(req);
            if (g.verdict === 'throw') throw new Error('rule engine fault');
            return g.verdict;
          },
          noteSend: (req: ApprovalRequestInput) => {
            g.noted.push(req);
            return Promise.resolve();
          },
        },
      },
    });
  };

  it('asks the owner for every send when no rule covers it, and never offers anything wider than this one message', async () => {
    const g = gate({ allow: false, reason: 'recipient-unknown' });
    const { inbox, audit } = await rig(dir, g.deps);
    const { decision, item } = await ask(inbox, send({ alwaysAllowOffered: true }), { decision: 'allow', scope: 'always-allow' });
    expect(g.evaluated).toHaveLength(1);
    // "Always" was asked for and refused: the yes is for exactly this payload, once.
    expect(decision).toMatchObject({ outcome: 'approved', via: 'user', token: { scope: 'allow-once', payloadHash: payloadHash(PAYLOAD) } });
    expect(inbox.grants()).toEqual([]);
    expect(audit.map((a) => a.status)).toEqual(['asked', 'allowed-once']);
    expect(audit[0]?.detail).toContain('send-needs-approval');
    expect(item.payloadText).toContain('a@x.test');
  });

  it('lets a send through without asking when a send rule covers it, names the rule in the record, and issues a single-use token', async () => {
    const g = gate({ allow: true, ruleId: 'replies-to-customers' });
    const { inbox, audit } = await rig(dir, g.deps);
    const input = send();
    const decision = await inbox.request(input, 'r1');
    expect(decision).toMatchObject({ outcome: 'approved', via: 'rule', token: { scope: 'allow-once', payloadHash: payloadHash(PAYLOAD) } });
    expect(inbox.list()).toEqual([]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ kind: 'approval', status: 'allowed-by-send-rule', action: 'send', payloadHash: payloadHash(PAYLOAD) });
    expect(audit[0]?.detail).toContain('send rule replies-to-customers');
    // The rule saw the request exactly as it arrived, facts included.
    expect(g.evaluated[0]).toMatchObject({ botId: 'assistant', payload: PAYLOAD, facts: { mail: { replyInThread: true } } });
    if (decision.outcome !== 'approved') throw new Error('unreachable');
    // Not for an edited message.
    expect(inbox.verify(decision.token, { ...PAYLOAD, text: 'Thanks!' })).toBe(false);
    expect(g.noted).toEqual([]);
    expect(inbox.verify(decision.token, PAYLOAD)).toBe(true);
    expect(inbox.verify(decision.token, PAYLOAD)).toBe(false);
  });

  it('counts a send once, when its token is redeemed, whether a rule or the owner allowed it', async () => {
    const g = gate({ allow: true, ruleId: 'r' });
    const { inbox } = await rig(dir, g.deps);
    const byRule = await inbox.request(send(), 'r1');
    if (byRule.outcome !== 'approved') throw new Error('expected approval');
    expect(g.noted).toHaveLength(0);
    inbox.verify(byRule.token, PAYLOAD);
    inbox.verify(byRule.token, PAYLOAD);
    expect(g.noted).toHaveLength(1);
    g.verdict = { allow: false, reason: 'cap-reached' };
    const { decision } = await ask(inbox, send(), { decision: 'allow' });
    if (decision.outcome !== 'approved') throw new Error('expected approval');
    inbox.verify(decision.token, PAYLOAD);
    expect(g.noted).toHaveLength(2);
    // Other kinds of action are not sends and are not counted.
    const write = await inbox.request(request({ action: 'read', ruleKey: 'tool:read_file' }), 'r3');
    if (write.outcome !== 'approved') throw new Error('expected approval');
    inbox.verify(write.token, { path: 'notes.txt', content: 'hello' });
    expect(g.noted).toHaveLength(2);
  });

  it('never consults a rule for a read-only bot, and treats a fault in the rules as "no rule matched"', async () => {
    const g = gate({ allow: true, ruleId: 'r' });
    const { inbox, state } = await rig(dir, g.deps);
    state.settings = Settings.parse({ bots: [{ ...defaultBot(), preset: 'locked' }] });
    expect(await inbox.request(send(), 'r1')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'preset-locked' });
    expect(g.evaluated).toEqual([]);

    state.settings = Settings.parse({});
    g.verdict = 'throw';
    const pending = inbox.request(send(), 'r2');
    const [item] = await waiting(inbox, 1);
    expect(item?.state).toBe('pending');
    await inbox.decide((item as ApprovalItem).id, { decision: 'deny' });
    expect(await pending).toMatchObject({ outcome: 'denied', by: 'user' });
  });

  it('applies a rule only to a send: no other action is ever waved through by it', async () => {
    const g = gate({ allow: true, ruleId: 'r' });
    const { inbox } = await rig(dir, g.deps);
    const pending = inbox.request(request({ kind: 'connector-call', action: 'connector-write', ruleKey: 'connector:crm__update', alwaysAllowOffered: false }), 'r1');
    const [item] = await waiting(inbox, 1);
    expect(g.evaluated).toEqual([]);
    await inbox.decide((item as ApprovalItem).id, { decision: 'deny' });
    await pending;
  });

  it('tells the host when the owner allows a queued send, after saving a permission for exactly that payload', async () => {
    const approved: ApprovalItem[] = [];
    const denied: ApprovalItem[] = [];
    let grantsWhenTold = -1;
    const holder: { inbox?: ApprovalInbox } = {};
    const { inbox } = await rig(dir, {
      onQueuedApproved: (item) => {
        grantsWhenTold = holder.inbox?.grants().length ?? -1;
        approved.push(item);
      },
      onQueuedDenied: (item) => denied.push(item),
    });
    holder.inbox = inbox;
    const queued = await inbox.request(send({ unattended: true, alwaysAllowOffered: true }), 'r1');
    expect(queued.outcome).toBe('queued');
    const [item] = inbox.list();
    // Even "always" from the page is a yes to this one message.
    expect(await inbox.decide((item as ApprovalItem).id, { decision: 'allow', scope: 'always-allow' })).toBe(true);
    expect(approved.map((i) => i.id)).toEqual([(item as ApprovalItem).id]);
    expect(approved[0]).toMatchObject({ kind: 'mail-send', payload: PAYLOAD, payloadHash: payloadHash(PAYLOAD) });
    expect(grantsWhenTold).toBe(1);
    expect(inbox.grants()).toMatchObject([{ scope: 'next-run', payloadHash: payloadHash(PAYLOAD), ruleKey: 'mail:send:shop' }]);
    expect(denied).toEqual([]);

    // The host asks again with the same payload and is let through once; an edited message asks afresh.
    const again = await inbox.request(send({ unattended: true }), 'r2');
    expect(again).toMatchObject({ outcome: 'approved', via: 'grant', token: { scope: 'allow-once' } });
    expect(inbox.grants()).toEqual([]);
    expect((await inbox.request(send({ unattended: true }), 'r3')).outcome).toBe('queued');
  });

  it('tells the host when the owner dismisses a queued send or event, and says nothing for other kinds or for a live request', async () => {
    const approved: string[] = [];
    const denied: string[] = [];
    const { inbox } = await rig(dir, { onQueuedApproved: (item) => approved.push(item.kind), onQueuedDenied: (item) => denied.push(item.kind) });
    await inbox.request(send({ unattended: true }), 'r1');
    await inbox.request(request({ kind: 'calendar-event', action: 'calendar-write', ruleKey: 'calendar:office', unattended: true, payload: { title: 'Review' }, facts: { hasAttendees: true } }), 'r2');
    await inbox.request(request({ unattended: true, payload: { path: 'a.txt', content: 'x' } }), 'r3');
    for (const item of inbox.list()) await inbox.decide(item.id, { decision: 'deny' });
    expect(denied.sort()).toEqual(['calendar-event', 'mail-send']);

    // An ordinary queued write that is allowed is not one of the kinds the host carries out later.
    await inbox.request(request({ unattended: true, payload: { path: 'b.txt', content: 'y' } }), 'r4');
    const [write] = inbox.list();
    await inbox.decide((write as ApprovalItem).id, { decision: 'allow' });
    // A send answered while the bot waits is answered to the bot directly.
    await ask(inbox, send(), { decision: 'deny' });
    await ask(inbox, send(), { decision: 'allow' });
    expect(approved).toEqual([]);
    expect(denied.sort()).toEqual(['calendar-event', 'mail-send']);
  });

  it('a listener that throws changes nothing about the answer', async () => {
    const { inbox } = await rig(dir, {
      onQueuedApproved: () => {
        throw new Error('host link down');
      },
    });
    await inbox.request(send({ unattended: true }), 'r1');
    const [item] = inbox.list();
    expect(await inbox.decide((item as ApprovalItem).id, { decision: 'allow' })).toBe(true);
    expect(inbox.grants()).toHaveLength(1);
  });
});
