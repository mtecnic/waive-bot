import { describe, expect, it } from 'vitest';
import { payloadHash } from '../../src/main/approvals/hash';
import { grantCovers, mustAlwaysAsk, PRESET_RULES, resolveRequest, resolveRule } from '../../src/main/approvals/rules';
import type { RuleOutcome } from '../../src/main/approvals/rules';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import type { Grant, PermissionPreset } from '../../src/shared/approvals';
import { PermissionPreset as PresetEnum } from '../../src/shared/sandbox';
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
    locked: { read: 'allow', list: 'allow', search: 'allow', write: 'deny', edit: 'deny', delete: 'deny', shell: 'deny', network: 'deny', 'outside-workspace': 'deny', memory: 'deny', delegate: 'deny', schedule: 'deny', plan: 'deny', send: 'deny', 'mail-draft': 'deny', 'mail-organise': 'deny', 'calendar-write': 'deny', 'connector-write': 'deny', 'db-write': 'deny', 'browser-navigate': 'deny', 'browser-act': 'deny', 'mcp-call': 'deny', 'mcp-read': 'allow', handoff: 'deny', 'engine-run': 'deny', 'desktop-read': 'deny', 'desktop-act': 'deny' },
    ask: { read: 'allow', list: 'allow', search: 'allow', write: 'ask', edit: 'ask', delete: 'ask', shell: 'ask', network: 'ask', 'outside-workspace': 'deny', memory: 'allow', delegate: 'ask', schedule: 'ask', plan: 'ask', send: 'ask', 'mail-draft': 'allow', 'mail-organise': 'ask', 'calendar-write': 'ask', 'connector-write': 'ask', 'db-write': 'ask', 'browser-navigate': 'ask', 'browser-act': 'ask', 'mcp-call': 'ask', 'mcp-read': 'allow', handoff: 'ask', 'engine-run': 'ask', 'desktop-read': 'allow', 'desktop-act': 'ask' },
    auto: { read: 'allow', list: 'allow', search: 'allow', write: 'allow', edit: 'allow', delete: 'ask', shell: 'ask', network: 'ask', 'outside-workspace': 'deny', memory: 'allow', delegate: 'ask', schedule: 'ask', plan: 'ask', send: 'ask', 'mail-draft': 'allow', 'mail-organise': 'allow', 'calendar-write': 'ask', 'connector-write': 'ask', 'db-write': 'ask', 'browser-navigate': 'ask', 'browser-act': 'ask', 'mcp-call': 'ask', 'mcp-read': 'allow', handoff: 'ask', 'engine-run': 'ask', 'desktop-read': 'allow', 'desktop-act': 'ask' },
  };

  it('maps every action class under every preset to allow, ask or deny', () => {
    for (const preset of PresetEnum.options) {
      for (const action of ActionClass.options) {
        const outcome = PRESET_RULES[preset][action];
        expect(['allow', 'ask', 'deny'], `${preset}/${action}`).toContain(outcome);
        expect(outcome, `${preset}/${action}`).toBe(TABLE[preset][action]);
      }
      expect(Object.keys(PRESET_RULES[preset]).sort()).toEqual([...ActionClass.options].sort());
    }
    expect(Object.keys(PRESET_RULES).sort()).toEqual([...PresetEnum.options].sort());
  });

  it('has no preset in which a command or a delete runs without a rule that asks', () => {
    for (const preset of PresetEnum.options) {
      expect(PRESET_RULES[preset].shell, preset).not.toBe('allow');
      expect(PRESET_RULES[preset].delete, preset).not.toBe('allow');
      expect(PRESET_RULES[preset]['outside-workspace'], preset).toBe('deny');
    }
  });

  it('resolveRule follows the table, and a command without containment always asks', () => {
    expect(resolveRule({ preset: 'ask', request: request({ action: 'read' }), commandsContained: false })).toBe('allow');
    expect(resolveRule({ preset: 'ask', request: request(), commandsContained: false })).toBe('ask');
    expect(resolveRule({ preset: 'auto', request: request(), commandsContained: false })).toBe('allow');
    expect(resolveRule({ preset: 'locked', request: request(), commandsContained: true })).toBe('deny');
    for (const contained of [true, false]) {
      expect(resolveRule({ preset: 'auto', request: request({ action: 'shell', kind: 'command', ruleKey: 'shell:git status' }), commandsContained: contained })).toBe('ask');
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
    expect(resolve(big, grants, 'auto')).toEqual({ outcome: 'ask', mustAsk: 'delete-many-files' });

    const risky = request({ kind: 'command', action: 'shell', ruleKey: 'shell:rm', payload: { command: 'rm -rf .' }, findings: ['destructive'] });
    expect(resolve(risky, [grant({ ruleKey: 'shell:rm' })], 'auto', true)).toEqual({ outcome: 'ask', mustAsk: 'command-finding' });
    // With "ask before delete", a shell command that deletes is not waved through as "just shell" (X-02).
    for (const command of ['Remove-Item -Recurse out', 'del /q out', 'rd /s out']) {
      const req = request({ kind: 'command', action: 'shell', ruleKey: 'shell:remove-item', payload: { command }, findings: ['destructive'] });
      for (const preset of ['ask', 'auto'] as const) expect(resolve(req, [], preset, true).outcome, command).toBe('ask');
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

  it.each(['ask', 'auto'] as const)('under "%s" no standing permission ever covers a send, a connector write, a database write or an invitation', (preset) => {
    const cases = [
      request(SEND),
      request({ kind: 'connector-call', action: 'connector-write', ruleKey: 'connector:crm__update' }),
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
    expect(resolve1c(event, [grant({ ruleKey: 'calendar:office' })], 'ask')).toMatchObject({ outcome: 'allow', via: 'grant' });
  });
});
