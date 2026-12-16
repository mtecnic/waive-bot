import { describe, expect, it } from 'vitest';
import { folderRights, narrowNetwork, narrowPolicy, narrowPolicyThrough, toolRights } from '../../../src/agent-host/goals/rights';
import type { ToolInfo } from '../../../src/agent-host/goals/rights';
import { defaultBot } from '../../../src/shared/bots';
import type { BotDefinition } from '../../../src/shared/bots';
import { DEFAULT_DELEGATION, delegationOf, leadBotOf, markLead, stricterPreset } from '../../../src/shared/goals';
import type { SandboxPolicy } from '../../../src/shared/sandbox';
import { Settings, SETTINGS_VERSION } from '../../../src/shared/settings';
import { assessTrifecta, trifectaGate } from '../../../src/shared/trifecta';

/**
 * What a task of a goal may do: the intersection of what its bot has and
 * what every bot above it has. Pure functions of settings and of the
 * containment rules main resolved.
 */

const INFO: Record<string, ToolInfo> = {
  read_file: { category: 'files', effect: 'read' },
  list_files: { category: 'files', effect: 'read' },
  write_file: { category: 'files', effect: 'write' },
  run_command: { category: 'shell', effect: 'write' },
  web_fetch: { category: 'web', effect: 'read' },
  web_search: { category: 'search', effect: 'read' },
  browser_open: { category: 'browser', effect: 'write' },
  mail_search: { category: 'mail', effect: 'read' },
  mail_read: { category: 'mail', effect: 'read' },
  mail_send: { category: 'mail', effect: 'write' },
  calendar_events: { category: 'calendar', effect: 'read' },
  memory_search: { category: 'memory', effect: 'read' },
  remember: { category: 'memory', effect: 'write' },
  books__query: { category: 'connector', effect: 'read' },
};
const toolInfo = (name: string): ToolInfo | undefined => INFO[name];

const bot = (patch: Partial<BotDefinition> & { id: string }): BotDefinition => ({ ...defaultBot(), name: patch.id, tools: [], memoryScope: 'none', ...patch });
const SHOP = { id: 'shop', label: 'Shop', provider: 'gmail', address: 'owner@shop.test', features: { organise: true, send: true, calendar: true } };
const grant = (botId: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({ botId, read: true, draft: false, organise: false, send: false, calendar: 'none', ...over });
const noMail = Settings.parse({});

const policy = (botId: string, over: Partial<SandboxPolicy> = {}): SandboxPolicy => ({
  botId,
  workspaceRoot: `/home/owner/Documents/waivebot/${botId}`,
  readablePaths: [],
  writablePaths: [],
  deniedPaths: ['/home/owner/.config/waivebot'],
  readOnlyPaths: [],
  scratchDir: `/home/owner/.config/waivebot/scratch/${botId}`,
  stateDir: `/home/owner/.config/waivebot/workspaces/${botId}`,
  network: { mode: 'off' },
  envAllowlist: [],
  limits: { defaultTimeoutMs: 1, shellTimeoutMs: 1, maxTimeoutMs: 1, maxStdoutBytes: 1, maxStderrBytes: 1 },
  preset: 'ask',
  ...over,
});

describe('tools of a task', () => {
  const lead = bot({ id: 'lead', tools: ['read_file', 'write_file', 'web_fetch', 'books__query', 'delegate_tasks', 'schedule_task'], network: { mode: 'unrestricted' } });

  it('are the ones both bots have, in the task bot\'s own order, and what is missing is said', () => {
    const clerk = bot({ id: 'clerk', tools: ['run_command', 'write_file', 'books__query', 'read_file', 'payroll__query'] });
    const rights = toolRights({ settings: noMail, bot: clerk, holders: [lead], mayDelegate: false, toolInfo });
    expect(rights.toolNames).toEqual(['write_file', 'books__query', 'read_file']);
    expect(rights.narrowed).toEqual(['Not given the tools run_command, payroll__query: the bot that handed out the task does not have them.']);
  });

  it('a connector only one of them may use is not the task\'s', () => {
    const clerk = bot({ id: 'clerk', tools: ['books__query', 'payroll__query'] });
    expect(toolRights({ settings: noMail, bot: clerk, holders: [lead], mayDelegate: false, toolInfo }).toolNames).toEqual(['books__query']);
  });

  it('never include setting up later work, the other ways of handing work on, or the goal\'s own tool unless the owner allowed it', () => {
    const helper = bot({ id: 'helper', tools: ['read_file', 'schedule_task', 'delegate', 'hand_off', 'check_tasks', 'delegate_tasks'] });
    const all = bot({ id: 'all', tools: helper.tools });
    expect(toolRights({ settings: noMail, bot: helper, holders: [all], mayDelegate: false, toolInfo }).toolNames).toEqual(['read_file']);
    expect(toolRights({ settings: noMail, bot: helper, holders: [all], mayDelegate: true, toolInfo }).toolNames).toEqual(['read_file', 'delegate_tasks']);
    // Even a copy of the lead itself.
    expect(toolRights({ settings: noMail, bot: lead, holders: [lead], mayDelegate: false, toolInfo }).toolNames).toEqual(['read_file', 'write_file', 'web_fetch', 'books__query']);
  });

  it('a copy of the lead loses nothing else and is told nothing was taken away', () => {
    const own = bot({ id: 'lead', tools: ['read_file', 'memory_search', 'web_fetch'], memoryScope: 'bot', network: { mode: 'off' } });
    expect(toolRights({ settings: noMail, bot: own, holders: [own], mayDelegate: false, toolInfo })).toEqual({ toolNames: ['read_file', 'memory_search', 'web_fetch'], memory: true, narrowed: [] });
  });

  it('are held to every bot above the task, not only the nearest', () => {
    const top = bot({ id: 'top', tools: ['read_file'] });
    const middle = bot({ id: 'middle', tools: ['read_file', 'write_file'] });
    const leaf = bot({ id: 'leaf', tools: ['read_file', 'write_file', 'run_command'] });
    expect(toolRights({ settings: noMail, bot: leaf, holders: [middle, top], mayDelegate: false, toolInfo }).toolNames).toEqual(['read_file']);
  });

  it('a lead that only chats shares no tool at all', () => {
    const talker = bot({ id: 'talker', chatOnly: true, tools: ['read_file'] });
    expect(toolRights({ settings: noMail, bot: bot({ id: 'clerk', tools: ['read_file'] }), holders: [talker], mayDelegate: false, toolInfo }).toolNames).toEqual([]);
  });

  it('the internet goes when it is off for a bot above', () => {
    const offline = bot({ id: 'lead', tools: ['web_fetch', 'web_search', 'browser_open', 'read_file'], network: { mode: 'off' } });
    const scout = bot({ id: 'scout', tools: ['web_fetch', 'web_search', 'browser_open', 'read_file'], network: { mode: 'unrestricted' } });
    const rights = toolRights({ settings: noMail, bot: scout, holders: [offline], mayDelegate: false, toolInfo });
    expect(rights.toolNames).toEqual(['read_file']);
    expect(rights.narrowed).toEqual(['Works without the internet: it is switched off for the bot that handed out the task.']);
  });

  it('mail is given only where the bot above may use the same mailboxes the same way: reading and sending are judged apart', () => {
    const mailLead = bot({ id: 'lead', tools: ['mail_search', 'mail_read', 'mail_send', 'calendar_events'] });
    const clerk = bot({ id: 'clerk', tools: ['mail_search', 'mail_read', 'mail_send', 'calendar_events'] });
    const settings = (leadGrant: Record<string, unknown> | null): Settings =>
      Settings.parse({ bots: [defaultBot(), mailLead, clerk], mail: { mailboxes: [{ ...SHOP, grants: [grant('clerk', { send: true, calendar: 'read' }), ...(leadGrant === null ? [] : [leadGrant])] }] } });

    // The lead may read the same mailbox but not send from it, nor see its calendar.
    const readOnly = toolRights({ settings: settings(grant('lead')), bot: clerk, holders: [mailLead], mayDelegate: false, toolInfo });
    expect(readOnly.toolNames).toEqual(['mail_search', 'mail_read']);
    expect(readOnly.narrowed).toEqual([
      'Not given sending mail: the bot that handed out the task may not use the same mailboxes that way.',
      'Not given reading the calendar: the bot that handed out the task may not use the same mailboxes that way.',
    ]);
    // The lead has the tools on its list but no mailbox at all: nothing of the clerk's mail is the task's.
    expect(toolRights({ settings: settings(null), bot: clerk, holders: [mailLead], mayDelegate: false, toolInfo }).toolNames).toEqual([]);
    // Both granted alike.
    expect(toolRights({ settings: settings(grant('lead', { send: true, calendar: 'read' })), bot: clerk, holders: [mailLead], mayDelegate: false, toolInfo }).toolNames).toEqual(['mail_search', 'mail_read', 'mail_send', 'calendar_events']);
  });

  it('a bot\'s memory is its own: a task gets it only when the bot above reads the very same notes', () => {
    const noter = (id: string, scope: BotDefinition['memoryScope']): BotDefinition => bot({ id, tools: ['read_file', 'memory_search', 'remember'], memoryScope: scope });
    const own = toolRights({ settings: noMail, bot: noter('clerk', 'bot'), holders: [noter('lead', 'bot')], mayDelegate: false, toolInfo });
    expect(own).toMatchObject({ toolNames: ['read_file'], memory: false });
    expect(own.narrowed).toEqual(['Works without its memory: the bot that handed out the task cannot read those notes.']);
    expect(toolRights({ settings: noMail, bot: noter('clerk', 'shared'), holders: [noter('lead', 'shared')], mayDelegate: false, toolInfo })).toMatchObject({ toolNames: ['read_file', 'memory_search', 'remember'], memory: true, narrowed: [] });
    expect(toolRights({ settings: noMail, bot: noter('clerk', 'shared'), holders: [noter('lead', 'bot')], mayDelegate: false, toolInfo }).memory).toBe(false);
    expect(toolRights({ settings: noMail, bot: noter('clerk', 'none'), holders: [noter('lead', 'bot')], mayDelegate: false, toolInfo })).toMatchObject({ memory: false, narrowed: [] });
  });
});

describe('folders, network and permission mode of a task', () => {
  it('two bots with folders of their own share none: the task\'s own folder is closed, as it is to the lead', () => {
    const lead = policy('lead', { deniedPaths: ['/home/owner/.config/waivebot', '/home/owner/Documents/waivebot/clerk'] });
    const clerk = policy('clerk', { deniedPaths: ['/home/owner/.config/waivebot', '/home/owner/Documents/waivebot/lead'] });
    const narrowed = narrowPolicy(clerk, lead, 'linux');
    expect(narrowed.workspace).toBe('none');
    expect(narrowed.policy.deniedPaths).toContain('/home/owner/Documents/waivebot/clerk');
    expect(narrowed.policy.deniedPaths).toContain('/home/owner/Documents/waivebot/lead');
    expect(folderRights(['read_file', 'write_file', 'run_command', 'web_fetch'], narrowed.workspace, toolInfo)).toEqual({
      toolNames: ['web_fetch'],
      narrowed: ['Works without its folder: the bot that handed out the task cannot open it. Give both bots the same folder to change that.'],
    });
  });

  it('the same folder stays the task\'s; extra folders stay only where the lead has them, writable only where the lead may write', () => {
    const lead = policy('lead', { workspaceRoot: '/work/shared', readablePaths: ['/data/reports'], writablePaths: ['/data/out'] });
    const clerk = policy('clerk', { workspaceRoot: '/work/shared', readablePaths: ['/data/reports/2026', '/data/private'], writablePaths: ['/data/out/clerk', '/data/reports/drafts', '/data/secret'] });
    const narrowed = narrowPolicy(clerk, lead, 'linux');
    expect(narrowed.workspace).toBe('write');
    expect(narrowed.policy.workspaceRoot).toBe('/work/shared');
    expect(narrowed.policy.writablePaths).toEqual(['/data/out/clerk']);
    // A folder the clerk may write and the lead may only read becomes read-only for the task.
    expect(narrowed.policy.readablePaths).toEqual(['/data/reports/2026', '/data/reports/drafts']);
    expect(folderRights(['read_file', 'write_file'], narrowed.workspace, toolInfo)).toEqual({ toolNames: ['read_file', 'write_file'], narrowed: [] });
  });

  it('a folder the lead may only read is read-only for the task, and it gets no tool that could change it', () => {
    const lead = policy('lead', { readablePaths: ['/work/books'] });
    const clerk = policy('clerk', { workspaceRoot: '/work/books' });
    const narrowed = narrowPolicy(clerk, lead, 'linux');
    expect(narrowed.workspace).toBe('read');
    expect(narrowed.policy.readOnlyPaths).toContain('/work/books');
    expect(folderRights(['read_file', 'list_files', 'write_file', 'run_command'], 'read', toolInfo).toolNames).toEqual(['read_file', 'list_files']);
    // What the lead keeps shut inside a shared folder stays shut for the task.
    const strict = narrowPolicy(policy('clerk', { workspaceRoot: '/work/books' }), policy('lead', { workspaceRoot: '/work', deniedPaths: ['/work/books/payroll'], readOnlyPaths: ['/work/books/closed'] }), 'linux');
    expect(strict.workspace).toBe('write');
    expect(strict.policy.deniedPaths).toContain('/work/books/payroll');
    expect(strict.policy.readOnlyPaths).toContain('/work/books/closed');
  });

  it('a path that only looks like it lies inside is not inside; Windows paths are compared without regard to case', () => {
    expect(narrowPolicy(policy('clerk', { workspaceRoot: '/work/shared-other' }), policy('lead', { workspaceRoot: '/work/shared' }), 'linux').workspace).toBe('none');
    const lead = policy('lead', { workspaceRoot: 'C:\\Work\\Shared' });
    expect(narrowPolicy(policy('clerk', { workspaceRoot: 'c:\\work\\shared\\books' }), lead, 'win32').workspace).toBe('write');
  });

  it('the network is what both may use', () => {
    const list = (...hosts: string[]) => ({ mode: 'allowlist' as const, hosts });
    expect(narrowNetwork({ mode: 'unrestricted' }, { mode: 'off' })).toEqual({ mode: 'off' });
    expect(narrowNetwork({ mode: 'off' }, { mode: 'unrestricted' })).toEqual({ mode: 'off' });
    expect(narrowNetwork({ mode: 'unrestricted' }, { mode: 'unrestricted' })).toEqual({ mode: 'unrestricted' });
    expect(narrowNetwork({ mode: 'unrestricted' }, list('a.example'))).toEqual(list('a.example'));
    expect(narrowNetwork(list('a.example', 'B.example'), { mode: 'unrestricted' })).toEqual(list('a.example', 'B.example'));
    expect(narrowNetwork(list('a.example', 'B.example', 'c.example'), list('b.example', 'c.example', 'd.example'))).toEqual(list('B.example', 'c.example'));
    // Nothing in common is no network, not an empty list that reads as "ask".
    expect(narrowNetwork(list('a.example'), list('b.example'))).toEqual({ mode: 'off' });
  });

  it('the permission mode is the stricter of the two, and a held-back lead holds the task back too', () => {
    expect(stricterPreset('auto', 'ask')).toBe('ask');
    expect(stricterPreset('ask', 'locked')).toBe('locked');
    expect(stricterPreset('auto', 'auto')).toBe('auto');
    // The five levels in order: read only, ask for everything, auto inside its folder, trusted, full auto.
    const order = ['locked', 'ask', 'auto', 'trusted', 'full'] as const;
    for (let a = 0; a < order.length; a += 1) {
      for (let b = 0; b < order.length; b += 1) {
        const expected = order[Math.min(a, b)];
        expect(stricterPreset(order[a] as (typeof order)[number], order[b] as (typeof order)[number]), `${String(order[a])}/${String(order[b])}`).toBe(expected);
      }
    }
    // A level this build does not know counts as the strictest.
    expect(stricterPreset('full', 'everything' as never)).toBe('locked');
    const shared = { workspaceRoot: '/work/shared' };
    const narrowed = narrowPolicy(policy('clerk', { ...shared, preset: 'auto', network: { mode: 'unrestricted' } }), policy('lead', { ...shared, preset: 'ask', network: { mode: 'off' }, webNetwork: { mode: 'allowlist', hosts: ['a.example'] } }), 'linux').policy;
    expect(narrowed.preset).toBe('ask');
    // The lead's commands have no network while it is held back; only the tools that ask about one address at a time keep one.
    expect(narrowed.network).toEqual({ mode: 'off' });
    expect(narrowed.webNetwork).toEqual({ mode: 'allowlist', hosts: ['a.example'] });
  });

  it('a copy of the lead keeps the lead\'s rules exactly, and a chain is narrowed by every bot in it', () => {
    const own = policy('lead', { writablePaths: ['/data/out'], preset: 'auto' });
    expect(narrowPolicy(own, own, 'linux')).toEqual({ policy: own, workspace: 'write' });
    const leaf = policy('leaf', { workspaceRoot: '/work/shared', network: { mode: 'unrestricted' }, preset: 'auto' });
    const middle = policy('middle', { workspaceRoot: '/work/shared', network: { mode: 'allowlist', hosts: ['a.example', 'b.example'] }, preset: 'auto' });
    const top = policy('top', { workspaceRoot: '/work', readOnlyPaths: ['/work/shared'], network: { mode: 'allowlist', hosts: ['b.example'] }, preset: 'ask' });
    const through = narrowPolicyThrough(leaf, [middle, top], 'linux');
    expect(through.workspace).toBe('read');
    expect(through.policy.network).toEqual({ mode: 'allowlist', hosts: ['b.example'] });
    expect(through.policy.preset).toBe('ask');
  });
});

describe('the lead bot in settings', () => {
  it('a settings file from before goals existed is read unchanged: no lead, the default limits, the same version', () => {
    // Goals brought no version step of their own. The version is 8 here because of stage 5 (a provider's key in a
    // named header); a file of that version written before goals existed is what is read unchanged.
    const old = { version: 8, bots: [{ id: 'assistant', name: 'Assistant', tools: ['read_file'] }] };
    const parsed = Settings.parse(old);
    expect(SETTINGS_VERSION).toBe(8);
    expect(parsed.version).toBe(8);
    expect(parsed.delegation).toBeUndefined();
    expect(parsed.bots[0]?.lead).toBeUndefined();
    expect(leadBotOf(parsed.bots)).toBeUndefined();
    expect(delegationOf(parsed)).toEqual(DEFAULT_DELEGATION);
    // Saved again it still has neither field.
    expect(JSON.parse(JSON.stringify(parsed))).not.toHaveProperty('delegation');
  });

  it('the defaults: one task at a time on a local model, a few on an online service, and tasks do not hand work on', () => {
    expect(DEFAULT_DELEGATION).toMatchObject({ parallelLocal: 1, parallelHosted: 4, tasksMayDelegate: false });
    expect(delegationOf({ delegation: { parallelLocal: 2 } })).toMatchObject({ parallelLocal: 2, parallelHosted: 4 });
    // What cannot be read is the defaults, never "no limit".
    expect(delegationOf({ delegation: { parallelLocal: 0, goalTokens: 'lots' } })).toEqual(DEFAULT_DELEGATION);
    expect(Settings.safeParse({ delegation: { parallelLocal: 99 } }).success).toBe(false);
  });

  it('marking a bot as the lead unmarks the one before and moves the tool with the mark', () => {
    const bots = [
      { id: 'a', lead: true, tools: ['read_file', 'delegate_tasks'] },
      { id: 'b', tools: ['read_file'] },
      { id: 'c', tools: ['write_file'] },
    ];
    const next = markLead(bots, 'b', true);
    expect(next).toEqual([
      { id: 'a', tools: ['read_file'] },
      { id: 'b', lead: true, tools: ['read_file', 'delegate_tasks'] },
      { id: 'c', tools: ['write_file'] },
    ]);
    expect(leadBotOf(next)?.id).toBe('b');
    expect(markLead(next, 'b', false)).toEqual([
      { id: 'a', tools: ['read_file'] },
      { id: 'b', tools: ['read_file'] },
      { id: 'c', tools: ['write_file'] },
    ]);
    // When a file marks several, the first counts.
    expect(leadBotOf([{ id: 'x' }, { id: 'y', lead: true }, { id: 'z', lead: true }])?.id).toBe('y');
  });
});

describe('SEC5 and the lead', () => {
  const online = { mode: 'unrestricted' } as const;
  const lead = bot({ id: 'lead', lead: true, tools: ['read_file', 'delegate_tasks'], delegateTo: ['scout', 'courier'] });
  const scout = bot({ id: 'scout', tools: ['web_search'], network: online });
  const courier = bot({ id: 'courier', tools: ['run_command'], network: online });
  const settings = (bots: BotDefinition[]): Settings => Settings.parse({ bots: [defaultBot(), ...bots] });

  it('what the bots a lead may hand tasks to can reach counts as the lead\'s own, and all of them are held back together', () => {
    const all = settings([lead, scout, courier]);
    const assessment = assessTrifecta(all, 'lead');
    expect(assessment.risky).toBe(true);
    expect(assessment.through).toEqual(['scout', 'courier']);
    expect(assessment.legs['untrusted-content']).toEqual(['scout: reads web search results']);
    for (const id of ['lead', 'scout', 'courier']) expect(trifectaGate(all, id).networkAsks, id).toBe(true);
    // The owner's explicit yes for the lead lifts it.
    const allowed = settings([{ ...lead, allowRiskyCombination: true }, scout, courier]);
    for (const id of ['lead', 'scout', 'courier']) expect(trifectaGate(allowed, id).networkAsks, id).toBe(false);
  });

  it('a lead without the tool hands out nothing, so nothing is counted through it', () => {
    const untooled = settings([{ ...lead, tools: ['read_file'] }, scout, courier]);
    expect(assessTrifecta(untooled, 'lead')).toMatchObject({ risky: false, through: [] });
  });
});
