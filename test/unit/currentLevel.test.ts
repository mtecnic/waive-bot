import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approvalsAtCurrentLevel, createLevelChanges } from '../../src/agent-host/loop/currentLevel';
import type { HostServices } from '../../src/agent-host/contracts';
import { ApprovalInbox } from '../../src/main/approvals/inbox';
import { mustAlwaysAsk } from '../../src/main/approvals/rules';
import { asksAtEveryLevel } from '../../src/shared/approvalCard';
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
 * A level the owner chooses while a request waits for them counts for that request. Tested against the real inbox
 * of the main process, joined the way the app joins them: withdrawing is `cancel`, asking is `request`.
 */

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
    let count = 0;
    const link: HostServices['approvals'] = {
      request: (input, stop, onWaiting) => {
        const ref = `ref-${String((count += 1))}`;
        stop.addEventListener('abort', () => inbox.cancel(ref), { once: true });
        return inbox.request(input, ref, onWaiting);
      },
      redeem: (token, payload) => inbox.redeem(token, payload),
      cancelRun: (runId) => inbox.cancelRun(runId),
    };
    approvals = approvalsAtCurrentLevel(
      link,
      () => {
        const level = levelInForce(botLevel, chosen, false);
        return { level, ...(level !== botLevel ? { chatPreset: level } : {}) };
      },
      changes,
    );
  });
  afterEach(async () => {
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

  it('a command with a warning sign goes on asking at every level, and only the owner\'s answer lets it run', async () => {
    const decision = approvals.request(ask({ ...COMMAND, findings: ['destructive'] }), signal, (id) => shown.push(id));
    let item = await waitingItem();
    for (const level of ['auto', 'trusted', 'full'] as const) {
      choose(level);
      item = await waitingItem(item.id);
      expect(item.chatPreset).toBe(level);
      expect(asksAtEveryLevel(item)).toBe(true);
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

  it('a stop ends the wait and nothing is asked again', async () => {
    const stop = new AbortController();
    const decision = approvals.request(ask(), stop.signal);
    await waitingItem();
    stop.abort();
    expect(await decision).toEqual({ outcome: 'cancelled' });
    choose('auto');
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
  it('for exactly the commands the table asks about at "Full auto" because of what they are', () => {
    for (const finding of ShellFinding.options) {
      const request = ask({ ...COMMAND, findings: [finding] });
      expect(mustAlwaysAsk(request, 'full'), finding).not.toBeNull();
      expect(asksAtEveryLevel(request), finding).toBe(true);
    }
    const outside = ask({ ...COMMAND, findings: [], facts: { outsideContainer: true } });
    expect(mustAlwaysAsk(outside, 'full')).toBe('outside-container');
    expect(asksAtEveryLevel(outside)).toBe(true);
    for (const plain of [ask({ ...COMMAND, findings: [] }), ask()]) {
      expect(mustAlwaysAsk(plain, 'full')).toBeNull();
      expect(asksAtEveryLevel(plain)).toBe(false);
    }
  });
});
