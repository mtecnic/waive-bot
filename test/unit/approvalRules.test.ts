import { describe, expect, it } from 'vitest';
import { payloadHash } from '../../src/main/approvals/hash';
import { connectionOfRuleKey, GATE_HELD_CLASSES, grantCovers, LEARNED_TRUST_REASONS, levelForMessaging, levelUnderGate, mustAlwaysAsk, PRESET_RULES, resolveRequest, resolveRule, ruleFor } from '../../src/main/approvals/rules';
import type { RuleOutcome } from '../../src/main/approvals/rules';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import type { Grant, PermissionPreset } from '../../src/shared/approvals';
import { PermissionPreset as PresetEnum, TRUST_ORDER } from '../../src/shared/sandbox';
import { ActionClass, ShellFinding } from '../../src/shared/tools';

function request(over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput {
  return ApprovalRequestInput.parse({
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'assistant',
    kind: 'tool-call',
    action: 'write',
    ruleKey: 'tool:write_file',
    summary: 'Write notes.txt',
    payload: { path: 'notes.txt', content: 'hello' },
    reason: 'The file needs writing',
    unattended: false,
    alwaysAllowOffered: true,
    ...over,
  });
}

function grant(over: Partial<Grant> = {}): Grant {
  return { id: 'g1', botId: 'assistant', ruleKey: 'tool:write_file', scope: 'always-allow', createdAt: '2026-01-01T00:00:00.000Z', ...over };
}

const NOW = Date.parse('2026-01-02T00:00:00.000Z');
const resolve = (req: ApprovalRequestInput, grants: Grant[] = [], preset: PermissionPreset = 'ask', commandsContained = true) =>
  resolveRequest({ preset, request: req, commandsContained, grants, nowMs: NOW });

describe('preset rules (X-02: action classes, never risk tiers)', () => {
  // The whole table, written out: a change to any cell must be made here too.
  const TABLE: Record<PermissionPreset, Record<ActionClass, RuleOutcome>> = {
    locked: { read: 'allow', list: 'allow', search: 'allow', write: 'deny', edit: 'deny', delete: 'deny', shell: 'deny', network: 'deny', 'outside-workspace': 'deny', memory: 'deny', delegate: 'deny', schedule: 'deny', plan: 'deny', send: 'deny', 'mail-draft': 'deny', 'mail-organise': 'deny', 'calendar-write': 'deny', 'connector-write': 'deny', 'home-control': 'deny', 'home-switch': 'deny', 'home-secure': 'deny', 'sheet-write': 'deny', 'db-write': 'deny', 'browser-navigate': 'deny', 'browser-act': 'deny', 'mcp-call': 'deny', 'mcp-read': 'allow', handoff: 'deny', 'engine-run': 'deny', 'desktop-read': 'deny', 'desktop-act': 'deny' },
    ask: { read: 'allow', list: 'allow', search: 'allow', write: 'ask', edit: 'ask', delete: 'ask', shell: 'ask', network: 'ask', 'outside-workspace': 'deny', memory: 'allow', delegate: 'ask', schedule: 'ask', plan: 'ask', send: 'ask', 'mail-draft': 'allow', 'mail-organise': 'ask', 'calendar-write': 'ask', 'connector-write': 'ask', 'home-control': 'ask', 'home-switch': 'ask', 'home-secure': 'ask', 'sheet-write': 'ask', 'db-write': 'ask', 'browser-navigate': 'ask', 'browser-act': 'ask', 'mcp-call': 'ask', 'mcp-read': 'allow', handoff: 'ask', 'engine-run': 'ask', 'desktop-read': 'allow', 'desktop-act': 'ask' },
    auto: { read: 'allow', list: 'allow', search: 'allow', write: 'allow', edit: 'allow', delete: 'allow', shell: 'allow', network: 'ask', 'outside-workspace': 'deny', memory: 'allow', delegate: 'ask', schedule: 'ask', plan: 'ask', send: 'ask', 'mail-draft': 'allow', 'mail-organise': 'allow', 'calendar-write': 'ask', 'connector-write': 'ask', 'home-control': 'ask', 'home-switch': 'ask', 'home-secure': 'ask', 'sheet-write': 'ask', 'db-write': 'ask', 'browser-navigate': 'ask', 'browser-act': 'ask', 'mcp-call': 'ask', 'mcp-read': 'allow', handoff: 'ask', 'engine-run': 'ask', 'desktop-read': 'allow', 'desktop-act': 'ask' },
    trusted: { read: 'allow', list: 'allow', search: 'allow', write: 'allow', edit: 'allow', delete: 'allow', shell: 'allow', network: 'allow', 'outside-workspace': 'deny', memory: 'allow', delegate: 'allow', schedule: 'allow', plan: 'allow', send: 'ask', 'mail-draft': 'allow', 'mail-organise': 'allow', 'calendar-write': 'allow', 'connector-write': 'ask', 'home-control': 'allow', 'home-switch': 'ask', 'home-secure': 'ask', 'sheet-write': 'ask', 'db-write': 'ask', 'browser-navigate': 'allow', 'browser-act': 'ask', 'mcp-call': 'allow', 'mcp-read': 'allow', handoff: 'allow', 'engine-run': 'ask', 'desktop-read': 'allow', 'desktop-act': 'ask' },
    full: { read: 'allow', list: 'allow', search: 'allow', write: 'allow', edit: 'allow', delete: 'allow', shell: 'allow', network: 'allow', 'outside-workspace': 'deny', memory: 'allow', delegate: 'allow', schedule: 'allow', plan: 'allow', send: 'ask', 'mail-draft': 'allow', 'mail-organise': 'allow', 'calendar-write': 'allow', 'connector-write': 'allow', 'home-control': 'allow', 'home-switch': 'ask', 'home-secure': 'ask', 'sheet-write': 'allow', 'db-write': 'allow', 'browser-navigate': 'allow', 'browser-act': 'allow', 'mcp-call': 'allow', 'mcp-read': 'allow', handoff: 'allow', 'engine-run': 'allow', 'desktop-read': 'allow', 'desktop-act': 'allow' },
  };

  it('has the five levels, strictest first', () => {
    expect(PresetEnum.options).toEqual(['locked', 'ask', 'auto', 'trusted', 'full']);
    expect(TRUST_ORDER).toEqual(PresetEnum.options);
  });

  it('maps every action class under every level to allow, ask or deny', () => {
    for (const preset of PresetEnum.options) {
      for (const action of ActionClass.options) {
        const outcome = PRESET_RULES[preset][action];
        expect(['allow', 'ask', 'deny'], `${preset}/${action}`).toContain(outcome);
        expect(outcome, `${preset}/${action}`).toBe(TABLE[preset][action]);
      }
      expect(Object.keys(PRESET_RULES[preset]).sort()).toEqual([...ActionClass.options].sort());
      expect(Object.keys(TABLE[preset]).sort()).toEqual([...ActionClass.options].sort());
    }
    expect(Object.keys(PRESET_RULES).sort()).toEqual([...PresetEnum.options].sort());
  });

  it('a looser level never asks about, or refuses, something a stricter one lets through', () => {
    const rank: Record<RuleOutcome, number> = { deny: 0, ask: 1, allow: 2 };
    for (let i = 1; i < TRUST_ORDER.length; i += 1) {
      const stricter = TRUST_ORDER[i - 1] as PermissionPreset;
      const looser = TRUST_ORDER[i] as PermissionPreset;
      for (const action of ActionClass.options) expect(rank[PRESET_RULES[looser][action]], `${stricter} -> ${looser}: ${action}`).toBeGreaterThanOrEqual(rank[PRESET_RULES[stricter][action]]);
    }
  });

  it('has no level in which a message is sent, or a folder outside the workspace is reached, by the level alone', () => {
    for (const preset of PresetEnum.options) {
      expect(PRESET_RULES[preset].send, preset).not.toBe('allow');
      expect(PRESET_RULES[preset]['outside-workspace'], preset).toBe('deny');
    }
  });

  // What replaced "no preset lets a command or a delete run": the table may say allow from "auto" up, and these
  // are the commands and deletes that ask all the same, at every level.
  it('has no level in which an uncontained, unchecked or flagged command, or a delete that cannot be put back, runs without asking', () => {
    const command = (over: Partial<ApprovalRequestInput> = {}) => request({ kind: 'command', action: 'shell', ruleKey: 'shell:ls', payload: { command: 'ls' }, findings: [], ...over });
    const del = (facts: ApprovalRequestInput['facts']) => request({ kind: 'delete', action: 'delete', ruleKey: 'tool:delete_file', payload: { path: 'old' }, ...(facts !== undefined ? { facts } : {}) });
    const small = { fileCount: 3, totalBytes: 100 };
    for (const preset of ['ask', 'auto', 'trusted', 'full'] as const) {
      const rule = (req: ApprovalRequestInput, contained = true) => resolveRule({ preset, request: req, commandsContained: contained });
      const whole = (req: ApprovalRequestInput, contained = true) => resolve(req, [], preset, contained).outcome;
      for (const judge of [rule, whole]) {
        // Not held in a container: nothing keeps it inside the bot's folder.
        expect(judge(command(), false), `${preset}: uncontained`).toBe('ask');
        // Nobody classified it (a workflow's check command carries no list of findings at all).
        expect(judge(request({ kind: 'command', action: 'shell', ruleKey: 'shell:compound', payload: { command: 'make check' }, alwaysAllowOffered: false })), `${preset}: unchecked`).toBe('ask');
        for (const finding of ShellFinding.options) expect(judge(command({ findings: [finding] })), `${preset}: ${finding}`).toBe('ask');
        // The Git route on Windows: outside the container on the owner's yes, whatever the level.
        expect(judge(command({ ruleKey: 'shell:outside-container:git status', facts: { outsideContainer: true } })), `${preset}: outside the container`).toBe('ask');
        expect(judge(del({ ...small, isWorkspaceRoot: true })), `${preset}: whole folder`).toBe('ask');
        expect(judge(del({ ...small, isTrash: true })), `${preset}: from the trash`).toBe('ask');
        expect(judge(del({ ...small, trashFailed: true })), `${preset}: trash failed`).toBe('ask');
        expect(judge(del({ fileCount: 201, totalBytes: 100 })), `${preset}: many files`).toBe('ask');
        expect(judge(del({ fileCount: 3, totalBytes: 500 * 1024 * 1024 + 1 })), `${preset}: large`).toBe('ask');
        // A delete nobody measured is not known to be small.
        expect(judge(del(undefined)), `${preset}: unmeasured`).toBe('ask');
        // The original of a file a stranger sent, filed as a write.
        expect(judge(request({ ruleKey: 'mail:save-attachment:shop', facts: { releasesOutsideFile: true } })), `${preset}: attachment`).toBe('ask');
      }
      // And what does run from "auto" up: a contained command with no warning sign, and a small move to the trash.
      const expected = preset === 'ask' ? 'ask' : 'allow';
      expect(rule(command()), `${preset}: clean contained command`).toBe(expected);
      expect(rule(del(small)), `${preset}: small delete`).toBe(expected);
      expect(rule(del({ fileCount: 200, totalBytes: 500 * 1024 * 1024 })), `${preset}: delete at the limits`).toBe(expected);
    }
    for (const req of [command(), del(small)]) expect(resolve(req, [], 'locked').outcome).toBe('deny');
  });

  it('resolveRule follows the table, and a command without containment always asks', () => {
    expect(resolveRule({ preset: 'ask', request: request({ action: 'read' }), commandsContained: false })).toBe('allow');
    expect(resolveRule({ preset: 'ask', request: request(), commandsContained: false })).toBe('ask');
    expect(resolveRule({ preset: 'auto', request: request(), commandsContained: false })).toBe('allow');
    expect(resolveRule({ preset: 'locked', request: request(), commandsContained: true })).toBe('deny');
    const clean = request({ action: 'shell', kind: 'command', ruleKey: 'shell:git status', findings: [] });
    for (const preset of ['auto', 'trusted', 'full'] as const) {
      expect(resolveRule({ preset, request: clean, commandsContained: true })).toBe('allow');
      expect(resolveRule({ preset, request: clean, commandsContained: false })).toBe('ask');
    }
    expect(resolveRule({ preset: 'ask', request: clean, commandsContained: true })).toBe('ask');
  });

  it('a level lets a command run by itself only where the container also keeps it from reading protected places', () => {
    const clean = request({ action: 'shell', kind: 'command', ruleKey: 'shell:ls', findings: [] });
    const always = grant({ ruleKey: 'shell:ls' });
    for (const preset of ['auto', 'trusted', 'full'] as const) {
      const writesOnly = { preset, request: clean, commandsContained: true, commandsFullyContained: false };
      expect(resolveRule(writesOnly), preset).toBe('ask');
      expect(resolveRequest({ ...writesOnly, grants: [], nowMs: NOW }), preset).toEqual({ outcome: 'ask', mustAsk: null });
      // A standing yes the owner gave for this one program still answers there, as it did before the levels.
      expect(resolveRequest({ ...writesOnly, grants: [always], nowMs: NOW }), preset).toMatchObject({ outcome: 'allow', via: 'grant' });
      expect(resolveRule({ ...writesOnly, commandsFullyContained: true }), preset).toBe('allow');
      // Left out, it is the same answer as "contained".
      expect(resolveRule({ preset, request: clean, commandsContained: true }), preset).toBe('allow');
      // It never makes an uncontained command run.
      expect(resolveRule({ preset, request: clean, commandsContained: false, commandsFullyContained: true }), preset).toBe('ask');
    }
  });
});

describe('the five levels: what each adds, and what still asks', () => {
  const judge = (preset: PermissionPreset, over: Partial<ApprovalRequestInput>, grants: Grant[] = []) => resolve(request(over), grants, preset);
  const NETWORK = { kind: 'network-request', action: 'network', ruleKey: 'net:example.com' } as const;
  const SEARCH = { kind: 'network-request', action: 'network', ruleKey: 'web_search' } as const;
  const NAVIGATE = { kind: 'browser', action: 'browser-navigate', ruleKey: 'browser:example.com' } as const;
  const TYPE = { kind: 'browser', action: 'browser-act', ruleKey: 'browser:example.com', alwaysAllowOffered: false } as const;
  const MCP_CALL = { kind: 'mcp-call', action: 'mcp-call', ruleKey: 'mcp:notes/add_note' } as const;
  const HANDOFF = { kind: 'tool-call', action: 'handoff', ruleKey: 'tool:hand_off' } as const;
  const DELEGATE = { kind: 'tool-call', action: 'delegate', ruleKey: 'tool:delegate' } as const;
  const SCHEDULE = { kind: 'tool-call', action: 'schedule', ruleKey: 'tool:schedule_task', alwaysAllowOffered: false } as const;
  const PLAN = { kind: 'plan', action: 'plan', ruleKey: 'plan', alwaysAllowOffered: false } as const;
  const CONNECTOR = { kind: 'connector-call', action: 'connector-write', ruleKey: 'connector:crm__update', alwaysAllowOffered: false } as const;
  const DB = { kind: 'db-statement', action: 'db-write', ruleKey: 'db:books', alwaysAllowOffered: false } as const;
  const ENGINE = { kind: 'engine-run', action: 'engine-run', ruleKey: 'engine:codex', alwaysAllowOffered: false } as const;
  const DESKTOP = { kind: 'desktop', action: 'desktop-act', ruleKey: 'desktop:notes', alwaysAllowOffered: false } as const;
  const EVENT = { kind: 'calendar-event', action: 'calendar-write', ruleKey: 'calendar:office', facts: { hasAttendees: false } } as const;
  const INVITE = { kind: 'calendar-event', action: 'calendar-write', ruleKey: 'calendar:office', facts: { hasAttendees: true }, alwaysAllowOffered: false } as const;
  const SEND = { kind: 'mail-send', action: 'send', ruleKey: 'mail:send:shop', alwaysAllowOffered: false } as const;

  it('"auto" adds nothing that reaches outside the folder', () => {
    for (const over of [NETWORK, SEARCH, NAVIGATE, TYPE, MCP_CALL, HANDOFF, DELEGATE, SCHEDULE, PLAN, CONNECTOR, DB, ENGINE, DESKTOP, EVENT, INVITE, SEND]) {
      expect(judge('auto', over).outcome, over.ruleKey).toBe('ask');
      expect(judge('ask', over).outcome, over.ruleKey).toBe('ask');
    }
  });

  it('"trusted" reads the web, uses add-ons, hands work on, schedules and plans without asking', () => {
    for (const over of [NETWORK, SEARCH, NAVIGATE, MCP_CALL, HANDOFF, DELEGATE, SCHEDULE, PLAN, EVENT]) expect(judge('trusted', over), over.ruleKey).toEqual({ outcome: 'allow', via: 'rule' });
  });

  it('"trusted" still asks before anything that changes something outside the folder', () => {
    expect(judge('trusted', CONNECTOR)).toEqual({ outcome: 'ask', mustAsk: 'connector-write' });
    expect(judge('trusted', DB)).toEqual({ outcome: 'ask', mustAsk: 'db-write' });
    expect(judge('trusted', TYPE)).toEqual({ outcome: 'ask', mustAsk: 'browser-act' });
    expect(judge('trusted', ENGINE)).toEqual({ outcome: 'ask', mustAsk: 'engine-run' });
    expect(judge('trusted', DESKTOP)).toEqual({ outcome: 'ask', mustAsk: 'desktop-act' });
    expect(judge('trusted', INVITE)).toEqual({ outcome: 'ask', mustAsk: 'event-with-attendees' });
    expect(judge('trusted', SEND)).toEqual({ outcome: 'ask', mustAsk: 'send-needs-approval' });
  });

  it('"full" also changes what the owner gave it the means to change', () => {
    for (const over of [CONNECTOR, DB, TYPE, ENGINE, DESKTOP, INVITE, NETWORK, MCP_CALL]) expect(judge('full', over), over.ruleKey).toEqual({ outcome: 'allow', via: 'rule' });
  });

  it('"full" still asks before a message is sent, before Git outside the container, and before a coding program\'s own question', () => {
    expect(judge('full', SEND)).toEqual({ outcome: 'ask', mustAsk: 'send-needs-approval' });
    // A send filed under another class is still a send.
    expect(judge('full', { ...SEND, action: 'network' })).toEqual({ outcome: 'ask', mustAsk: 'send-needs-approval' });
    const git: Partial<ApprovalRequestInput> = { kind: 'command', action: 'shell', ruleKey: 'shell:outside-container:git push', findings: [], facts: { outsideContainer: true }, alwaysAllowOffered: false };
    expect(judge('full', git)).toEqual({ outcome: 'ask', mustAsk: 'outside-container' });
    // The program asked a person: the host takes only the owner's own yes, so the level must not answer in their place.
    expect(judge('full', { ...ENGINE, ruleKey: 'engine:codex:question' })).toEqual({ outcome: 'ask', mustAsk: 'engine-question' });
    expect(judge('trusted', { ...ENGINE, ruleKey: 'engine:codex:question' })).toEqual({ outcome: 'ask', mustAsk: 'engine-run' });
    // The two reasons a later change may answer from what the owner allowed before, named for it.
    expect(LEARNED_TRUST_REASONS).toEqual(['send-needs-approval', 'outside-container']);
  });

  it('keeps the protection for the lower levels: only the level in force is read, and none means the strictest', () => {
    for (const over of [CONNECTOR, DB, TYPE, ENGINE, DESKTOP, INVITE]) {
      const req = request(over);
      expect(mustAlwaysAsk(req), over.ruleKey).not.toBeNull();
      for (const level of ['locked', 'ask', 'auto', 'trusted'] as const) expect(mustAlwaysAsk(req, level), `${level}: ${over.ruleKey}`).not.toBeNull();
      expect(mustAlwaysAsk(req, 'full'), over.ruleKey).toBeNull();
    }
    // A request about another app filed under another class is still caught below "full".
    expect(mustAlwaysAsk(request({ kind: 'desktop', action: 'write', ruleKey: 'desktop:notes' }), 'trusted')).toBe('desktop-act');
    expect(mustAlwaysAsk(request({ kind: 'engine-run', action: 'write', ruleKey: 'engine:codex' }), 'trusted')).toBe('engine-run');
  });

  it('"always allow" and "for this task" keep working at every level, and still cover nothing that must be asked', () => {
    const always = grant({ ruleKey: 'net:example.com' });
    const forTask = grant({ id: 'g2', ruleKey: 'tool:hand_off', scope: 'allow-for-task', taskId: 'task-1' });
    for (const preset of ['ask', 'auto'] as const) {
      expect(judge(preset, NETWORK, [always])).toMatchObject({ outcome: 'allow', via: 'grant' });
      expect(judge(preset, HANDOFF, [forTask])).toMatchObject({ outcome: 'allow', via: 'grant' });
    }
    // Where the level asks, a grant still answers; where it must be asked, none does.
    for (const preset of ['ask', 'auto', 'trusted'] as const) {
      const offered = { ...CONNECTOR, alwaysAllowOffered: true };
      expect(judge(preset, offered, [grant({ ruleKey: CONNECTOR.ruleKey }), grant({ id: 'g3', ruleKey: CONNECTOR.ruleKey, scope: 'allow-for-task', taskId: 'task-1' })]).outcome, preset).toBe('ask');
    }
    for (const preset of ['ask', 'auto', 'trusted', 'full'] as const) {
      const offered = { ...SEND, alwaysAllowOffered: true };
      expect(judge(preset, offered, [grant({ ruleKey: SEND.ruleKey }), grant({ id: 'g3', ruleKey: SEND.ruleKey, scope: 'allow-for-task', taskId: 'task-1' })]).outcome, preset).toBe('ask');
    }
    // A grant never lifts "Read only".
    expect(judge('locked', NETWORK, [always])).toEqual({ outcome: 'deny', reasonCode: 'preset-locked' });
  });

  it('while the rule on risky combinations holds a bot, the classes that reach outside are judged as at "auto"', () => {
    expect([...GATE_HELD_CLASSES].sort()).toEqual(['browser-act', 'browser-navigate', 'calendar-write', 'connector-write', 'db-write', 'desktop-act', 'engine-run', 'home-control', 'mcp-call', 'mcp-read', 'network', 'sheet-write']);
    for (const action of ActionClass.options) {
      for (const level of PresetEnum.options) {
        const under = levelUnderGate(level, action);
        if (!GATE_HELD_CLASSES.has(action)) expect(under, `${level}/${action}`).toBe(level);
        else expect(under, `${level}/${action}`).toBe(level === 'trusted' || level === 'full' ? 'auto' : level);
      }
    }
    // Every class that "trusted" or "full" adds over "auto" is either held by the rule or stays on this computer.
    const staysHere: ActionClass[] = ['delegate', 'handoff', 'schedule', 'plan'];
    for (const action of ActionClass.options) {
      if (PRESET_RULES.full[action] === 'allow' && PRESET_RULES.auto[action] !== 'allow') expect(GATE_HELD_CLASSES.has(action) || staysHere.includes(action), action).toBe(true);
    }
  });

  it('a turn on a messaging platform gets no more than the fixed rules gave it: file changes in the folder at most', () => {
    expect(levelForMessaging('full')).toBe('auto');
    expect(levelForMessaging('trusted')).toBe('auto');
    expect(levelForMessaging('auto')).toBe('auto');
    expect(levelForMessaging('ask')).toBe('ask');
    expect(levelForMessaging('locked')).toBe('locked');
    // The table as it stood before the levels: what "auto" let through then.
    const BEFORE: Record<ActionClass, RuleOutcome> = { read: 'allow', list: 'allow', search: 'allow', write: 'allow', edit: 'allow', delete: 'ask', shell: 'ask', network: 'ask', 'outside-workspace': 'deny', memory: 'allow', delegate: 'ask', schedule: 'ask', plan: 'ask', send: 'ask', 'mail-draft': 'allow', 'mail-organise': 'allow', 'calendar-write': 'ask', 'connector-write': 'ask', 'home-control': 'ask', 'home-switch': 'ask', 'home-secure': 'ask', 'sheet-write': 'ask', 'db-write': 'ask', 'browser-navigate': 'ask', 'browser-act': 'ask', 'mcp-call': 'ask', 'mcp-read': 'allow', handoff: 'ask', 'engine-run': 'ask', 'desktop-read': 'allow', 'desktop-act': 'ask' };
    for (const level of ['auto', 'trusted', 'full'] as const) for (const action of ActionClass.options) expect(ruleFor(level, action, true), `${level}/${action}`).toBe(BEFORE[action]);
    for (const level of ['locked', 'ask'] as const) for (const action of ActionClass.options) expect(ruleFor(level, action, true), `${level}/${action}`).toBe(PRESET_RULES[level][action]);

    const clean = request({ kind: 'command', action: 'shell', ruleKey: 'shell:ls', findings: [] });
    const small = request({ kind: 'delete', action: 'delete', ruleKey: 'tool:delete_file', facts: { fileCount: 1, totalBytes: 1 } });
    for (const preset of ['auto', 'trusted', 'full'] as const) {
      const messaging = (req: ApprovalRequestInput) => resolveRequest({ preset, request: req, commandsContained: true, grants: [], nowMs: NOW, messaging: true });
      expect(messaging(clean).outcome, preset).toBe('ask');
      expect(messaging(small).outcome, preset).toBe('ask');
      expect(messaging(request(NETWORK)).outcome, preset).toBe('ask');
      expect(messaging(request(MCP_CALL)).outcome, preset).toBe('ask');
      expect(messaging(request(CONNECTOR))).toEqual({ outcome: 'ask', mustAsk: 'connector-write' });
      expect(messaging(request())).toEqual({ outcome: 'allow', via: 'rule' });
      expect(resolveRule({ preset, request: clean, commandsContained: true, messaging: true })).toBe('ask');
    }
  });
});

describe('mustAlwaysAsk (P-202)', () => {
  const del = (facts: ApprovalRequestInput['facts'], over: Partial<ApprovalRequestInput> = {}) =>
    request({ kind: 'delete', action: 'delete', ruleKey: 'tool:delete_file', payload: { path: 'old' }, ...(facts !== undefined ? { facts } : {}), ...over });

  it('names why a delete must be asked: a workspace root, the trash, too many files, too many bytes, a failed move to trash', () => {
    expect(mustAlwaysAsk(del({ fileCount: 1, totalBytes: 10 }))).toBeNull();
    expect(mustAlwaysAsk(del({ isWorkspaceRoot: true }))).toBe('delete-workspace-root');
    expect(mustAlwaysAsk(del({ isTrash: true }))).toBe('delete-from-trash');
    expect(mustAlwaysAsk(del({ trashFailed: true }))).toBe('trash-failed');
    expect(mustAlwaysAsk(del({ fileCount: 200 }))).toBeNull();
    expect(mustAlwaysAsk(del({ fileCount: 201 }))).toBe('delete-many-files');
    expect(mustAlwaysAsk(del({ totalBytes: 500 * 1024 * 1024 }))).toBeNull();
    expect(mustAlwaysAsk(del({ totalBytes: 500 * 1024 * 1024 + 1 }))).toBe('delete-large');
  });

  it('asks about any command with a finding, whichever finding it is', () => {
    const command = (findings: ShellFinding[]) => request({ kind: 'command', action: 'shell', ruleKey: 'shell:rm', payload: { command: 'rm -rf build' }, findings });
    expect(mustAlwaysAsk(command([]))).toBeNull();
    for (const finding of ShellFinding.options) expect(mustAlwaysAsk(command([finding])), finding).toBe('command-finding');
  });

  it('overrides an always-allow grant, a task grant and the auto preset', () => {
    const big = del({ fileCount: 5000 });
    const grants = [grant({ ruleKey: 'tool:delete_file' }), grant({ id: 'g2', ruleKey: 'tool:delete_file', scope: 'allow-for-task', taskId: 'task-1' })];
    expect(resolve(del({ fileCount: 3 }), grants)).toMatchObject({ outcome: 'allow', via: 'grant' });
    expect(resolve(big, grants)).toEqual({ outcome: 'ask', mustAsk: 'delete-many-files' });
    for (const preset of ['auto', 'trusted', 'full'] as const) expect(resolve(big, grants, preset)).toEqual({ outcome: 'ask', mustAsk: 'delete-many-files' });

    const risky = request({ kind: 'command', action: 'shell', ruleKey: 'shell:rm', payload: { command: 'rm -rf .' }, findings: ['destructive'] });
    expect(resolve(risky, [grant({ ruleKey: 'shell:rm' })], 'auto', true)).toEqual({ outcome: 'ask', mustAsk: 'command-finding' });
    // With "ask before delete", a shell command that deletes is not waved through as "just shell" (X-02).
    for (const command of ['Remove-Item -Recurse out', 'del /q out', 'rd /s out']) {
      const req = request({ kind: 'command', action: 'shell', ruleKey: 'shell:remove-item', payload: { command }, findings: ['destructive'] });
      for (const preset of ['ask', 'auto', 'trusted', 'full'] as const) expect(resolve(req, [], preset, true).outcome, command).toBe('ask');
      expect(resolve(req, [], 'locked', true).outcome).toBe('deny');
    }
  });

  it('lets through the one payload the user allowed from the inbox, even where it must otherwise be asked', () => {
    const big = del({ fileCount: 5000 });
    const seen = grant({ ruleKey: 'tool:delete_file', scope: 'next-run', payloadHash: payloadHash(big.payload), expiresAt: '2026-01-05T00:00:00.000Z' });
    expect(resolve(big, [seen])).toMatchObject({ outcome: 'allow', via: 'grant', grant: { id: 'g1' } });
    expect(resolve(del({ fileCount: 5000 }, { payload: { path: 'other' } }), [seen])).toEqual({ outcome: 'ask', mustAsk: 'delete-many-files' });
  });
});

describe('grants (P-229, P-234, X-38)', () => {
  it('no permission of any kind answers for a lock, not even one for exactly this payload', () => {
    for (const unattended of [false, true]) {
      const lock = request({ kind: 'connector-call', action: 'home-secure', ruleKey: 'connector:home:set_lock', payload: { body: { entity_id: 'lock.front_door' } }, unattended });
      const held = { ruleKey: lock.ruleKey, payloadHash: payloadHash(lock.payload) };
      const grants = [grant({ ...held, scope: 'next-run', expiresAt: '2026-02-01T00:00:00.000Z' }), grant({ ...held, id: 'g2', scope: 'allow-for-task', taskId: 'task-1' }), grant({ id: 'g3', ruleKey: lock.ruleKey })];
      for (const preset of ['ask', 'full'] as const) expect(resolve(lock, grants, preset)).toEqual({ outcome: 'ask', mustAsk: 'home-secure' });
      // The same permission does answer for a plug.
      const plug = request({ kind: 'connector-call', action: 'home-switch', ruleKey: 'connector:home:set_lock', payload: lock.payload, unattended });
      expect(resolve(plug, grants)).toMatchObject({ outcome: 'allow', via: 'grant', grant: { scope: 'next-run' } });
    }
  });

  it('a rule key names the connection it is for, whole, and no other key names one', () => {
    expect(['connector:home:set_light', 'connector:home:set_switch:switch.heater', 'database:books', 'files:papers'].map(connectionOfRuleKey)).toEqual(['home', 'home', 'books', 'papers']);
    expect(['connector:home', 'net:home', 'mcp:home/set_light', 'shell:connector:home:x', 'database:books:x'].map(connectionOfRuleKey)).toEqual([null, null, null, null, null]);
  });

  it('grant A, attempt B: B still asks', () => {
    const always = grant({ ruleKey: 'tool:write_file' });
    expect(resolve(request(), [always])).toMatchObject({ outcome: 'allow', via: 'grant' });
    expect(resolve(request({ action: 'edit', ruleKey: 'tool:edit_file' }), [always])).toEqual({ outcome: 'ask', mustAsk: null });
  });

  it('one "always" for one tool never lets a command or another tool through', () => {
    const always = grant({ ruleKey: 'mcp:files/read_note' });
    const sameTool = request({ ruleKey: 'mcp:files/read_note', action: 'network' });
    const otherTool = request({ ruleKey: 'mcp:files/delete_note', action: 'network' });
    const otherServer = request({ ruleKey: 'mcp:mail/read_note', action: 'network' });
    const command = request({ kind: 'command', action: 'shell', ruleKey: 'shell:git status', payload: { command: 'git status' } });
    expect(resolve(sameTool, [always]).outcome).toBe('allow');
    for (const other of [otherTool, otherServer, command]) expect(resolve(other, [always]).outcome).toBe('ask');
  });

  it('compares keys whole: no prefix, no wildcard, no other bot', () => {
    expect(grantCovers(grant({ ruleKey: 'shell:git status' }), request({ ruleKey: 'shell:git status' }))).toBe(true);
    for (const key of ['shell:git', 'shell:git status --short', 'shell:git push', 'shell:*', 'Shell:git status', 'net:example.com']) {
      expect(grantCovers(grant({ ruleKey: 'shell:git status' }), request({ ruleKey: key })), key).toBe(false);
    }
    expect(grantCovers(grant({ ruleKey: 'net:example.com' }), request({ ruleKey: 'net:example.com.evil.test' }))).toBe(false);
    expect(grantCovers(grant({ ruleKey: '*' }), request())).toBe(false);
    expect(grantCovers(grant({ botId: 'other' }), request())).toBe(false);
  });

  it('never applies an "always" where the request did not offer one', () => {
    const notOffered = request({ alwaysAllowOffered: false });
    expect(grantCovers(grant(), notOffered)).toBe(false);
    expect(resolve(notOffered, [grant()])).toEqual({ outcome: 'ask', mustAsk: null });
  });

  it('a task grant covers its task only, and only the same action where "always" was not offered', () => {
    const forTask = grant({ scope: 'allow-for-task', taskId: 'task-1' });
    expect(grantCovers(forTask, request())).toBe(true);
    expect(grantCovers(forTask, request({ taskId: 'task-2' }))).toBe(false);
    expect(grantCovers(grant({ scope: 'allow-for-task' }), request())).toBe(false);

    const compound = request({ kind: 'command', action: 'shell', ruleKey: 'shell:compound', payload: { command: 'a && b' }, alwaysAllowOffered: false });
    const narrow = grant({ scope: 'allow-for-task', taskId: 'task-1', ruleKey: 'shell:compound', payloadHash: payloadHash(compound.payload) });
    expect(grantCovers(narrow, compound)).toBe(true);
    expect(grantCovers(narrow, { ...compound, payload: { command: 'a && rm -rf c' } })).toBe(false);
    // Without the payload binding, a key such as "shell:compound" would be a blanket for the task.
    expect(grantCovers(grant({ scope: 'allow-for-task', taskId: 'task-1', ruleKey: 'shell:compound' }), compound)).toBe(false);
  });

  it('a task grant never answers a request made with nobody present, also not in its own task', () => {
    const forTask = grant({ scope: 'allow-for-task', taskId: 'task-1' });
    const exact = grant({ id: 'g2', scope: 'allow-for-task', taskId: 'task-1', payloadHash: payloadHash(request().payload) });
    const later = request({ unattended: true });
    for (const entry of [forTask, exact]) {
      expect(grantCovers(entry, request({ alwaysAllowOffered: true }))).toBe(true);
      expect(grantCovers(entry, later)).toBe(false);
      expect(resolve(later, [entry])).toEqual({ outcome: 'ask', mustAsk: null });
    }
    // The other two are what the owner said about later: they hold.
    expect(grantCovers(grant(), later)).toBe(true);
    expect(grantCovers(grant({ scope: 'next-run', payloadHash: payloadHash(later.payload) }), later)).toBe(true);
  });

  it('ignores an expired grant', () => {
    const old = grant({ expiresAt: '2026-01-01T12:00:00.000Z' });
    expect(grantCovers(old, request(), NOW)).toBe(false);
    expect(grantCovers(grant({ expiresAt: 'not a date' }), request(), NOW)).toBe(false);
    expect(grantCovers(grant({ expiresAt: '2026-01-03T00:00:00.000Z' }), request(), NOW)).toBe(true);
    expect(resolve(request(), [old]).outcome).toBe('ask');
  });

  it('resolves in order: task grant, then always grant, then the preset', () => {
    const always = grant({ id: 'always' });
    const forTask = grant({ id: 'task', scope: 'allow-for-task', taskId: 'task-1' });
    expect(resolve(request(), [always, forTask])).toMatchObject({ grant: { id: 'task' } });
    expect(resolve(request({ taskId: 'task-2' }), [always, forTask])).toMatchObject({ grant: { id: 'always' } });
    expect(resolve(request(), [])).toEqual({ outcome: 'ask', mustAsk: null });
    expect(resolve(request(), [], 'auto')).toEqual({ outcome: 'allow', via: 'rule' });
    expect(resolve(request({ action: 'read', ruleKey: 'tool:read_file' }), [])).toEqual({ outcome: 'allow', via: 'rule' });
  });

  it('a grant never lifts a preset that refuses', () => {
    const grants = [grant(), grant({ id: 'g2', scope: 'allow-for-task', taskId: 'task-1' }), grant({ id: 'g3', scope: 'next-run', payloadHash: payloadHash(request().payload) })];
    expect(resolve(request(), grants, 'locked')).toEqual({ outcome: 'deny', reasonCode: 'preset-locked' });
    expect(resolve(request({ action: 'outside-workspace' }), grants, 'auto')).toEqual({ outcome: 'deny', reasonCode: 'preset-auto' });
  });

  it('does not honour an "always" for a command while commands are not contained', () => {
    const command = request({ kind: 'command', action: 'shell', ruleKey: 'shell:git status', payload: { command: 'git status' } });
    const always = grant({ ruleKey: 'shell:git status' });
    expect(resolve(command, [always], 'ask', true)).toMatchObject({ outcome: 'allow', via: 'grant' });
    expect(resolve(command, [always], 'ask', false)).toEqual({ outcome: 'ask', mustAsk: null });
  });
});

describe('mail, calendar and connector actions (phase 1c)', () => {
  const NOW = Date.parse('2026-01-02T00:00:00.000Z');
  const SEND = { kind: 'mail-send', action: 'send', ruleKey: 'mail:send:shop', summary: 'Send a message', payload: { mailboxId: 'shop', to: ['a@x.test'], subject: 's', text: 't' }, alwaysAllowOffered: false } as const;
  const resolve1c = (req: ApprovalRequestInput, grants: Grant[] = [], preset: PermissionPreset = 'ask') =>
    resolveRequest({ preset, request: req, commandsContained: true, grants, nowMs: NOW });

  it('names the reason each of them is always put to the owner', () => {
    expect(mustAlwaysAsk(request(SEND))).toBe('send-needs-approval');
    // The kind alone is enough: a send filed under another action class is still a send.
    expect(mustAlwaysAsk(request({ ...SEND, action: 'network' }))).toBe('send-needs-approval');
    expect(mustAlwaysAsk(request({ kind: 'connector-call', action: 'connector-write' }))).toBe('connector-write');
    expect(mustAlwaysAsk(request({ kind: 'connector-call', action: 'sheet-write' }))).toBe('sheet-write');
    expect(mustAlwaysAsk(request({ kind: 'connector-call', action: 'sheet-write' }), 'full')).toBeNull();
    expect(mustAlwaysAsk(request({ kind: 'db-statement', action: 'db-write' }))).toBe('db-write');
    expect(mustAlwaysAsk(request({ kind: 'calendar-event', action: 'calendar-write', facts: { hasAttendees: true } }))).toBe('event-with-attendees');
    expect(mustAlwaysAsk(request({ kind: 'calendar-event', action: 'calendar-write', facts: { hasAttendees: false } }))).toBeNull();
    expect(mustAlwaysAsk(request({ kind: 'calendar-event', action: 'calendar-write' }))).toBeNull();
    // Copying a stranger's attachment into a bot's folder is filed as a write; the fact or the rule key alone is enough.
    expect(mustAlwaysAsk(request({ kind: 'tool-call', action: 'write', ruleKey: 'mail:save-attachment:shop' }))).toBe('attachment-release');
    expect(mustAlwaysAsk(request({ kind: 'tool-call', action: 'write', ruleKey: 'tool:other', facts: { releasesOutsideFile: true } }))).toBe('attachment-release');
    expect(mustAlwaysAsk(request({ kind: 'tool-call', action: 'write', ruleKey: 'tool:write_file' }))).toBeNull();
    expect(mustAlwaysAsk(request({ kind: 'mail-change', action: 'mail-organise' }))).toBeNull();
    expect(mustAlwaysAsk(request({ kind: 'tool-call', action: 'mail-draft' }))).toBeNull();
  });

  it.each(['ask', 'auto', 'trusted'] as const)('under "%s" no standing permission ever covers a send, a connector write, a changed spreadsheet, a database write or an invitation', (preset) => {
    const cases = [
      request(SEND),
      request({ kind: 'connector-call', action: 'connector-write', ruleKey: 'connector:crm__update' }),
      request({ kind: 'connector-call', action: 'sheet-write', ruleKey: 'connector:sheets:add_rows:made-up-orders-sheet' }),
      request({ kind: 'connector-call', action: 'sheet-write', ruleKey: 'connector:sheets:change_cells:made-up-orders-sheet' }),
      request({ kind: 'db-statement', action: 'db-write', ruleKey: 'db:books' }),
      request({ kind: 'calendar-event', action: 'calendar-write', ruleKey: 'calendar:office', facts: { hasAttendees: true } }),
      request({ kind: 'tool-call', action: 'write', ruleKey: 'mail:save-attachment:shop', facts: { releasesOutsideFile: true } }),
    ];
    for (const req of cases) {
      const offered = { ...req, alwaysAllowOffered: true };
      const always = grant({ ruleKey: req.ruleKey, scope: 'always-allow' });
      const forTask = grant({ ruleKey: req.ruleKey, scope: 'allow-for-task', taskId: 'task-1', expiresAt: '2026-02-01T00:00:00.000Z' });
      expect(resolve1c(offered, [always, forTask], preset), req.action).toMatchObject({ outcome: 'ask' });
      expect(resolveRule({ preset, request: offered, commandsContained: true })).toBe('ask');
    }
  });

  it('lets exactly the approved payload through once it was allowed from the inbox, and nothing that differs by a character', () => {
    const req = request(SEND);
    const nextRun = grant({ ruleKey: req.ruleKey, scope: 'next-run', payloadHash: payloadHash(req.payload), expiresAt: '2026-02-01T00:00:00.000Z' });
    expect(resolve1c(req, [nextRun])).toMatchObject({ outcome: 'allow', via: 'grant' });
    const edited = request({ ...SEND, payload: { ...SEND.payload, text: 't.' } });
    expect(resolve1c(edited, [nextRun])).toMatchObject({ outcome: 'ask', mustAsk: 'send-needs-approval' });
    const otherRecipient = request({ ...SEND, payload: { ...SEND.payload, to: ['b@x.test'] } });
    expect(resolve1c(otherRecipient, [nextRun])).toMatchObject({ outcome: 'ask' });
  });

  it('a read-only bot can do none of it, whatever was allowed before', () => {
    const req = request(SEND);
    const nextRun = grant({ ruleKey: req.ruleKey, scope: 'next-run', payloadHash: payloadHash(req.payload) });
    expect(resolve1c(req, [nextRun], 'locked')).toEqual({ outcome: 'deny', reasonCode: 'preset-locked' });
    for (const action of ['send', 'mail-draft', 'mail-organise', 'calendar-write', 'connector-write', 'db-write'] as const) {
      expect(PRESET_RULES.locked[action]).toBe('deny');
    }
  });

  it('drafting runs without asking, tidying asks unless the bot is on "ask before bigger changes", and an event without guests follows the preset', () => {
    expect(resolve1c(request({ kind: 'tool-call', action: 'mail-draft', ruleKey: 'tool:mail_draft' }))).toEqual({ outcome: 'allow', via: 'rule' });
    const organise = request({ kind: 'mail-change', action: 'mail-organise', ruleKey: 'mail:organise:shop' });
    expect(resolve1c(organise, [], 'ask')).toMatchObject({ outcome: 'ask', mustAsk: null });
    expect(resolve1c(organise, [], 'auto')).toEqual({ outcome: 'allow', via: 'rule' });
    const event = request({ kind: 'calendar-event', action: 'calendar-write', ruleKey: 'calendar:office', facts: { hasAttendees: false } });
    expect(resolve1c(event, [], 'auto')).toMatchObject({ outcome: 'ask', mustAsk: null });
    expect(resolve1c(event, [], 'trusted')).toEqual({ outcome: 'allow', via: 'rule' });
    expect(resolve1c(event, [grant({ ruleKey: 'calendar:office' })], 'ask')).toMatchObject({ outcome: 'allow', via: 'grant' });
  });
});
