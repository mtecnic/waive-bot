import { EventEmitter } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApprovalsClient } from '../../src/agent-host/approvalsClient';
import { approvalsAtCurrentLevel, createLevelChanges } from '../../src/agent-host/loop/currentLevel';
import type { HostServices } from '../../src/agent-host/contracts';
import { MainLink } from '../../src/agent-host/mainLink';
import { AgentHostSupervisor } from '../../src/main/agentHostSupervisor';
import { ApprovalInbox } from '../../src/main/approvals/inbox';
import { mustAlwaysAsk } from '../../src/main/approvals/rules';
import { EVERY_LEVEL_NOTE, levelNote } from '../../src/shared/approvalCard';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import type { ApprovalItem } from '../../src/shared/approvals';
import type { AuditInput } from '../../src/shared/audit';
import { levelInForce } from '../../src/shared/sandbox';
import type { PermissionPreset } from '../../src/shared/sandbox';
import { Settings } from '../../src/shared/settings';
import { ShellFinding } from '../../src/shared/tools';
import { removeTempDirAsync } from '../fixtures/platform';
import { WAIT } from '../fixtures/waits';

/**
 * A level the owner chooses while a request waits for them counts for that request. Tested with the parts of the
 * app on both sides: the turn's approvals, the agent host's link, the main process's end of it and the real inbox.
 * Between the two processes a message takes its time, which is where an answer and a change of level can cross.
 */

/** The agent host as the main process sees it. What it is sent reaches the link a moment later, or when let go. */
class Wire extends EventEmitter {
  held: (() => void)[] | null = null;
  private toHost: ((event: { data: unknown; ports: never[] }) => void) | undefined;
  readonly port = {
    on: (_event: 'message', listener: (event: { data: unknown; ports: never[] }) => void) => (this.toHost = listener),
    postMessage: (message: unknown) => void setImmediate(() => this.emit('message', structuredClone(message))),
  };
  /** Main to host. */
  postMessage(message: unknown): void {
    const copy = structuredClone(message);
    const deliver = (): void => this.toHost?.({ data: copy, ports: [] });
    if (this.held !== null) this.held.push(deliver);
    else setImmediate(deliver);
  }
  kill(): void {}
  /** Keeps back what main sends from now on. */
  hold(): void {
    this.held = [];
  }
  release(): void {
    const held = this.held ?? [];
    this.held = null;
    for (const deliver of held) deliver();
  }
}

const electron = vi.hoisted(() => ({ child: undefined as unknown }));
vi.mock('electron', () => ({ utilityProcess: { fork: () => electron.child }, MessageChannelMain: class {} }));

const ask = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput =>
  ApprovalRequestInput.parse({ runId: 'run-1', taskId: 'task-1', botId: 'assistant', sessionId: 'chat-1', kind: 'tool-call', action: 'write', ruleKey: 'tool:write_file', summary: 'Write notes.txt', payload: { path: 'notes.txt', content: 'hello' }, reason: 'Saving', unattended: false, alwaysAllowOffered: true, ...over });

const COMMAND = { kind: 'command', action: 'shell', ruleKey: 'shell:Remove-Item notes.txt', summary: 'Run a command', payload: { command: 'Remove-Item notes.txt' } } as const;

describe('a request that waits for the owner follows the level they choose', () => {
  let dir: string;
  let inbox: ApprovalInbox;
  let audit: AuditInput[];
  let botLevel: PermissionPreset;
  let chosen: PermissionPreset | undefined;
  const changes = createLevelChanges(() => undefined);
  let approvals: HostServices['approvals'];
  let shown: string[];
  let wire: Wire;
  let supervisor: AgentHostSupervisor;
  const signal = new AbortController().signal;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-level-'));
    audit = [];
    shown = [];
    botLevel = 'ask';
    chosen = undefined;
    const settings = (): Settings => {
      const base = Settings.parse({});
      return { ...base, bots: base.bots.map((bot) => ({ ...bot, preset: botLevel })) };
    };
    inbox = new ApprovalInbox({
      dir,
      settings,
      audit: { append: (entry) => (audit.push(entry), Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' })) },
      commandsContained: () => true,
      now: () => new Date(),
      onChange: () => undefined,
    });
    await inbox.load();
    wire = new Wire();
    electron.child = wire;
    supervisor = new AgentHostSupervisor({
      store: { get: settings, onChange: () => () => undefined },
      userDataDir: dir,
      approvals: inbox,
      broker: { revokeAll: () => undefined },
      policyEnv: { platform: process.platform, homeDir: dir, documentsDir: dir, userDataDir: dir, tempDir: tmpdir(), env: {} },
    } as never);
    supervisor.start();
    wire.emit('spawn');
    const link = new MainLink(wire.port, { onInit: () => undefined, onSettingsChanged: () => undefined, onClientPort: () => undefined, onRpc: () => Promise.resolve(null) });
    link.start();
    approvals = approvalsAtCurrentLevel(
      createApprovalsClient(link),
      () => {
        const level = levelInForce(botLevel, chosen, false);
        return { level, ...(level !== botLevel || level === chosen ? { chatPreset: level } : {}) };
      },
      changes,
    );
  });
  afterEach(async () => {
    supervisor.stop();
    await inbox.settled();
    await removeTempDirAsync(dir);
  });

  const choose = (level: PermissionPreset): void => {
    chosen = level;
    changes.changed();
  };
  const waitingItem = async (not?: string): Promise<ApprovalItem> => {
    await vi.waitFor(() => {
      expect(inbox.list().filter((item) => item.id !== not)).toHaveLength(1);
    }, WAIT);
    return inbox.list().find((item) => item.id !== not) as ApprovalItem;
  };
  const statuses = (): string[] => audit.map((line) => line.status);

  it('runs a file change without an answer once "Auto inside its folder" is chosen, by the rule and with its own token', async () => {
    const decision = approvals.request(ask(), signal, (id) => shown.push(id));
    const item = await waitingItem();
    // The request is listed a moment before the asker is told that it waits.
    await vi.waitFor(() => expect(shown).toEqual([item.id]), WAIT);
    choose('auto');
    const answer = await decision;
    expect(answer).toMatchObject({ outcome: 'approved', via: 'rule' });
    expect(inbox.list()).toEqual([]);
    expect(statuses()).toEqual(['asked', 'cancelled', 'allowed-by-rule']);
    if (answer.outcome !== 'approved') throw new Error('not approved');
    // Good for the action that was asked about and no other.
    expect(await approvals.redeem(answer.token, { path: 'other.txt', content: 'hello' })).toBe(false);
  });

  it('a command with a warning sign goes on asking at every level (but for the two kinds in folderWork.test.ts), and only the owner\'s answer lets it run', async () => {
    const decision = approvals.request(ask({ ...COMMAND, findings: ['destructive'] }), signal, (id) => shown.push(id));
    let item = await waitingItem();
    for (const level of ['auto', 'trusted', 'full'] as const) {
      choose(level);
      item = await waitingItem(item.id);
      expect(item.chatPreset).toBe(level);
      expect(levelNote(item)).toBe(EVERY_LEVEL_NOTE);
    }
    await vi.waitFor(() => expect(shown).toHaveLength(4), WAIT);
    expect(statuses()).not.toContain('allowed-by-rule');
    expect(await inbox.decide(item.id, { decision: 'deny' })).toBe(true);
    expect(await decision).toMatchObject({ outcome: 'denied', by: 'user' });
  });

  it('is refused once "Read only" is chosen', async () => {
    const decision = approvals.request(ask(), signal);
    await waitingItem();
    choose('locked');
    expect(await decision).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'preset-locked' });
  });

  it('follows the level saved on the bot\'s page too, unless the conversation has one of its own', async () => {
    chosen = 'ask';
    const held = approvals.request(ask(), signal);
    const first = await waitingItem();
    botLevel = 'auto';
    changes.changed();
    // The conversation is still at "Ask for everything": the same request goes on waiting, untouched.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(inbox.list().map((item) => item.id)).toEqual([first.id]);
    expect(await inbox.decide(first.id, { decision: 'allow', scope: 'allow-once' })).toBe(true);
    expect(await held).toMatchObject({ outcome: 'approved', via: 'user' });

    chosen = undefined;
    botLevel = 'ask';
    const followed = approvals.request(ask({ payload: { path: 'b.txt', content: 'b' } }), signal);
    await waitingItem();
    botLevel = 'auto';
    changes.changed();
    expect(await followed).toMatchObject({ outcome: 'approved', via: 'rule' });
  });

  it('asks at the level in force when it is asked, not at the one the step began with', async () => {
    chosen = 'auto';
    // Prepared while the conversation was at "Read only".
    expect(await approvals.request(ask({ chatPreset: 'locked' }), signal)).toMatchObject({ outcome: 'approved', via: 'rule' });
    chosen = 'locked';
    expect(await approvals.request(ask({ chatPreset: 'full' }), signal)).toMatchObject({ outcome: 'denied' });
    // Where the conversation has no level of its own, one from before is not sent along either.
    chosen = undefined;
    botLevel = 'auto';
    expect(await approvals.request(ask({ chatPreset: 'locked' }), signal)).toMatchObject({ outcome: 'approved', via: 'rule' });
  });

  it('an answer the owner gave in the moment the level changed counts: a no stays a no, a yes is not asked for twice', async () => {
    const refused = approvals.request(ask(), signal, (id) => shown.push(id));
    let item = await waitingItem();
    // Main has taken the answer; it is on its way when the looser level is chosen, at which a rule would say yes.
    wire.hold();
    expect(await inbox.decide(item.id, { decision: 'deny' })).toBe(true);
    choose('auto');
    await inbox.settled();
    wire.release();
    expect(await refused).toMatchObject({ outcome: 'denied', by: 'user' });
    expect(statuses()).toEqual(['asked', 'denied-by-user']);

    choose('ask');
    const command = ask({ ...COMMAND, findings: ['destructive'] });
    const allowed = approvals.request(command, signal);
    item = await waitingItem();
    wire.hold();
    expect(await inbox.decide(item.id, { decision: 'allow', scope: 'allow-once' })).toBe(true);
    choose('full');
    await inbox.settled();
    wire.release();
    const answer = await allowed;
    expect(answer).toMatchObject({ outcome: 'approved', via: 'user' });
    if (answer.outcome !== 'approved') throw new Error('not approved');
    expect(await approvals.redeem(answer.token, command.payload)).toBe(true);
    expect(inbox.list()).toEqual([]);
    expect(statuses().filter((status) => status === 'asked')).toHaveLength(2);
  });

  it('what a rule said at the level that was left counts only where the new level says the same', async () => {
    choose('auto');
    // A yes by the rules of "Auto" is on its way when "Read only" is chosen: judged again, and refused.
    wire.hold();
    const tightened = approvals.request(ask(), signal);
    await vi.waitFor(() => expect(statuses()).toEqual(['allowed-by-rule']), WAIT);
    choose('locked');
    wire.release();
    expect(await tightened).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'preset-locked' });

    // The refusal of "Read only" is on its way when "Auto" is chosen: judged again, and allowed.
    audit.length = 0;
    wire.hold();
    const loosened = approvals.request(ask(), signal);
    await vi.waitFor(() => expect(audit).toHaveLength(1), WAIT);
    choose('auto');
    wire.release();
    expect(await loosened).toMatchObject({ outcome: 'approved', via: 'rule' });

    // A looser level is no reason to keep a rule's yes either: main judges it, and may ask (risky combinations).
    audit.length = 0;
    wire.hold();
    const kept = approvals.request(ask(), signal);
    await vi.waitFor(() => expect(statuses()).toEqual(['allowed-by-rule']), WAIT);
    choose('trusted');
    wire.release();
    expect(await kept).toMatchObject({ outcome: 'approved', via: 'rule' });
    expect(statuses()).toEqual(['allowed-by-rule', 'allowed-by-rule']);

    // A refusal for another reason than the level stays one, whatever is chosen: here a bot that is gone.
    audit.length = 0;
    wire.hold();
    const gone = approvals.request(ask({ botId: 'deleted-bot' }), signal);
    await vi.waitFor(() => expect(audit).toHaveLength(1), WAIT);
    choose('full');
    wire.release();
    expect(await gone).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'unknown-bot' });
    expect(audit).toHaveLength(1);
  });

  it('something the owner allowed earlier is used once and not lost when the level changes, and not used at "Read only"', async () => {
    const always = approvals.request(ask(), signal);
    expect(await inbox.decide((await waitingItem()).id, { decision: 'allow', scope: 'always-allow' })).toBe(true);
    await always;
    for (const [level, expected] of [['trusted', { outcome: 'approved', via: 'grant' }], ['locked', { outcome: 'denied', by: 'policy' }]] as const) {
      choose('ask');
      audit.length = 0;
      wire.hold();
      const decision = approvals.request(ask(), signal);
      await vi.waitFor(() => expect(statuses()).toEqual(['allowed-by-grant']), WAIT);
      choose(level);
      wire.release();
      expect(await decision, level).toMatchObject(expected);
      // Used once, not once more for the change of level: a yes for one time would be gone by then.
      expect(statuses().filter((status) => status === 'allowed-by-grant'), level).toHaveLength(1);
    }
  });

  it('a stop ends the wait and nothing is asked again', async () => {
    const stop = new AbortController();
    const decision = approvals.request(ask(), stop.signal);
    await waitingItem();
    stop.abort();
    expect(await decision).toEqual({ outcome: 'cancelled' });
    choose('auto');
    await vi.waitFor(() => expect(statuses()).toContain('cancelled'), WAIT);
    await inbox.settled();
    expect(statuses()).toEqual(['asked', 'cancelled']);
  });

  it('nobody is left following once a request has its answer, and one that fails keeps no other from hearing', () => {
    const told: string[] = [];
    const logged: string[] = [];
    const list = createLevelChanges((message) => logged.push(message));
    const off = list.subscribe(() => {
      throw new Error('broken');
    });
    list.subscribe(() => told.push('second'));
    list.changed();
    off();
    list.changed();
    expect(told).toEqual(['second', 'second']);
    expect(logged).toHaveLength(1);
  });
});

describe('the card says when no level changes that it asks', () => {
  it('for the commands with a warning sign, which the table asks about at "Full auto" as well, and for no other', () => {
    for (const finding of ShellFinding.options) {
      const request = ask({ ...COMMAND, findings: [finding] });
      expect(mustAlwaysAsk(request, 'full'), finding).not.toBeNull();
      expect(levelNote(request), finding).toBe(EVERY_LEVEL_NOTE);
    }
    // A Git command outside the container asks too, but there the owner can teach the app to stop: not said of it.
    const outside = ask({ ...COMMAND, findings: ['publishes'], facts: { outsideContainer: true } });
    expect(mustAlwaysAsk(outside, 'full')).not.toBeNull();
    expect(levelNote(outside)).toBeNull();
    for (const plain of [ask({ ...COMMAND, findings: [] }), ask()]) {
      expect(mustAlwaysAsk(plain, 'full')).toBeNull();
      expect(levelNote(plain)).toBeNull();
    }
  });
});
