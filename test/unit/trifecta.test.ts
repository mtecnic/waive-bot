/**
 * SEC5, the per-bot rule: a bot may not read strangers' content, hold
 * private data and have an unseen way out all at once, unless the owner
 * said so for that bot. The rule is a pure function of settings.
 */
import { join } from 'node:path';
import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GATE_RISK_COPY } from '../../src/renderer/src/features/bots/botCopy';
import { HELD_BACK, HELD_BACK_AFTER_ACCEPTING, HELD_BACK_LEVELS, OVERRIDE_LABEL, trifectaCardModel } from '../../src/renderer/src/features/safety/cardModel';
import { defaultBot } from '../../src/shared/bots';
import type { BotDefinition } from '../../src/shared/bots';
import { mcpToolName } from '../../src/shared/mcp';
import { Settings } from '../../src/shared/settings';
import { assessTrifecta, NO_TRIFECTA_GATE, trifectaGate } from '../../src/shared/trifecta';
import type { TrifectaLeg } from '../../src/shared/trifecta';
import { applyWorkflow, WORKFLOW_TEMPLATES } from '../../src/shared/workflows';
import type { WorkflowId, WorkflowParams } from '../../src/shared/workflows';

// The node type check does not read .tsx files, so the components are loaded by path, as the other page tests do.
interface CardProps {
  bot: BotDefinition;
  settings: Settings;
  onChange(allow: boolean): void;
  onAcceptRisk?(accept: boolean): void;
}
const SAFETY = join(__dirname, '..', '..', 'src', 'renderer', 'src', 'features', 'safety');
const { TrifectaCard } = (await import(join(SAFETY, 'TrifectaCard.tsx'))) as { TrifectaCard: FunctionComponent<CardProps> };
const { RiskyCombination } = (await import(join(SAFETY, 'RiskyCombination.tsx'))) as { RiskyCombination: FunctionComponent<CardProps> };

const SHOP = { id: 'shop', label: 'Shop', provider: 'gmail', address: 'owner@shop.test', features: { organise: true, send: true, calendar: true }, grants: [] as unknown[] };
const BOOKS = { kind: 'database', id: 'books', name: 'Bookkeeping', engine: 'sqlite', file: '/data/books.db' };
const ALL_ON: Record<string, boolean> = { networkAsks: true, sendRulesOff: true, mcpReadAsks: true, gatewayWordsOnly: true };

type BotPatch = Partial<BotDefinition> & { id?: string };
function bot(patch: BotPatch): BotDefinition {
  return { ...defaultBot(), tools: [], memoryScope: 'none', ...patch };
}
function withBots(bots: BotDefinition[], rest: Record<string, unknown> = {}): Settings {
  return Settings.parse({ bots: bots.some((b) => b.id === 'assistant') ? bots : [defaultBot(), ...bots], ...rest });
}
function held(settings: Settings, botId: string): TrifectaLeg[] {
  const legs = assessTrifecta(settings, botId).legs;
  return (Object.keys(legs) as TrifectaLeg[]).filter((leg) => legs[leg].length > 0).sort();
}

describe('SEC5: the first run is untouched', () => {
  it('the default bot as shipped does not hold all three, and nothing is held back', () => {
    const settings = Settings.parse({});
    const assessment = assessTrifecta(settings, 'assistant');
    expect(assessment.risky).toBe(false);
    expect(assessment.gated).toBe(false);
    // It reads files and remembers; its internet access is off, so it neither reads the web nor has a way out.
    expect(held(settings, 'assistant')).toEqual(['private-data']);
    expect(trifectaGate(settings, 'assistant')).toBe(NO_TRIFECTA_GATE);
  });

  const base = Settings.parse({ mail: { mailboxes: [SHOP] }, connectors: [BOOKS] });
  const HELPERS: { id: WorkflowId; params: WorkflowParams; legs: TrifectaLeg[] }[] = [
    // Mail is both strangers' content and private data; the helper cannot send and has no internet.
    { id: 'inbox-triage', params: { mailboxId: 'shop' }, legs: ['private-data', 'untrusted-content'] },
    { id: 'morning-briefing', params: { mailboxId: 'shop' }, legs: ['private-data', 'untrusted-content'] },
    { id: 'paperwork', params: { folder: '/docs' }, legs: ['private-data'] },
    // One site in, one site out, and nothing private to carry.
    { id: 'watcher', params: { url: 'https://shop.example/prices' }, legs: ['outbound', 'untrusted-content'] },
    { id: 'ask-data', params: { connectorId: 'books' }, legs: ['private-data'] },
  ];

  it('the table covers every launch helper', () => {
    expect(HELPERS.map((row) => row.id).sort()).toEqual(WORKFLOW_TEMPLATES.map((template) => template.id).sort());
  });

  it.each(HELPERS)('the $id helper as shipped is not complete and not held back', ({ id, params, legs }) => {
    const applied = applyWorkflow(base, id, params);
    if (!applied.ok) throw new Error(applied.message);
    const settings = Settings.parse(applied.settings);
    const assessment = assessTrifecta(settings, applied.botId);
    expect(held(settings, applied.botId)).toEqual(legs);
    expect(assessment.risky).toBe(false);
    expect(trifectaGate(settings, applied.botId)).toBe(NO_TRIFECTA_GATE);
    // Taking a helper does not change the default bot's answer either.
    expect(trifectaGate(settings, 'assistant')).toBe(NO_TRIFECTA_GATE);
    expect(trifectaCardModel(settings, applied.botId).shown).toBe(false);
  });

  it('the Paperwork helper with a mailbox still has no way out', () => {
    const applied = applyWorkflow(base, 'paperwork', { folder: '/docs', mailboxId: 'shop' });
    if (!applied.ok) throw new Error(applied.message);
    expect(held(Settings.parse(applied.settings), applied.botId)).toEqual(['private-data', 'untrusted-content']);
  });

  it('all five helpers taken together leave every bot ungated', () => {
    let settings = base;
    for (const row of HELPERS) {
      const applied = applyWorkflow(settings, row.id, row.params);
      if (!applied.ok) throw new Error(applied.message);
      settings = Settings.parse(applied.settings);
    }
    expect(settings.bots).toHaveLength(6);
    for (const entry of settings.bots) expect(assessTrifecta(settings, entry.id).gated, entry.id).toBe(false);
  });
});

describe('SEC5: what gives each leg', () => {
  const online: BotDefinition['network'] = { mode: 'allowlist', hosts: ['shop.example'] };
  const grant = (over: Record<string, unknown>) => ({ ...SHOP, grants: [{ botId: 'b', read: false, draft: false, organise: false, send: false, calendar: 'none', ...over }] });
  /** A password mailbox with a calendar and an address book the owner chose. */
  const withDav = (over: Record<string, unknown>, dav: Record<string, unknown> = {}) => ({
    ...grant(over),
    provider: 'imap',
    features: { ...SHOP.features, calendar: true },
    dav: { calendarUrl: 'https://dav.shop.example/', contactsUrl: 'https://dav.shop.example/', calendars: [{ href: 'https://dav.shop.example/a/', name: 'A' }], addressBooks: [{ href: 'https://dav.shop.example/b/', name: 'B' }], ...dav },
  });
  const addOn = (over: Record<string, unknown> = {}) => ({
    id: 'crm',
    label: 'CRM',
    transport: { kind: 'http', url: 'https://crm.example/mcp' },
    toolAllowlist: ['find', 'update'],
    readOnlyTools: [] as string[],
    ...over,
  });
  const CRM_FIND = mcpToolName('crm', 'find');

  const rows: { name: string; bot: BotPatch; rest?: Record<string, unknown>; legs: TrifectaLeg[] }[] = [
    { name: 'no tools', bot: {}, legs: [] },
    { name: 'web_fetch with the internet off is not offered, so it is nothing', bot: { tools: ['web_fetch'] }, legs: [] },
    { name: 'web_fetch online reads and sends', bot: { tools: ['web_fetch'], network: online }, legs: ['outbound', 'untrusted-content'] },
    { name: 'web_search online reads only', bot: { tools: ['web_search'], network: online }, legs: ['untrusted-content'] },
    { name: 'watch_page online reads and sends', bot: { tools: ['watch_page'], network: { mode: 'unrestricted' } }, legs: ['outbound', 'untrusted-content'] },
    { name: 'the browser with the internet off still reads', bot: { tools: ['browser_read'] }, legs: ['untrusted-content'] },
    { name: 'the browser online reads and sends', bot: { tools: ['browser_open'], network: online }, legs: ['outbound', 'untrusted-content'] },
    { name: 'research reads', bot: { tools: ['research'] }, legs: ['untrusted-content'] },
    { name: 'commands offline read files', bot: { tools: ['run_command'] }, legs: ['private-data'] },
    { name: 'commands online read files and send', bot: { tools: ['run_command'], network: online }, legs: ['outbound', 'private-data'] },
    { name: 'mail tools without a grant are nothing', bot: { tools: ['mail_read', 'mail_send'] }, rest: { mail: { mailboxes: [SHOP] } }, legs: [] },
    { name: 'a read grant without a mail tool is nothing', bot: { tools: ['manage_todos'] }, rest: { mail: { mailboxes: [grant({ read: true })] } }, legs: [] },
    { name: 'mail read is strangers\' content and private data', bot: { tools: ['mail_search'] }, rest: { mail: { mailboxes: [grant({ read: true })] } }, legs: ['private-data', 'untrusted-content'] },
    { name: 'a switched-off mailbox gives nothing', bot: { tools: ['mail_search'] }, rest: { mail: { mailboxes: [{ ...grant({ read: true }), enabled: false }] } }, legs: [] },
    { name: 'the calendar is private data, and other people\'s words', bot: { tools: ['calendar_events'] }, rest: { mail: { mailboxes: [grant({ calendar: 'read' })] } }, legs: ['private-data', 'untrusted-content'] },
    { name: 'so is that of a mailbox with a password', bot: { tools: ['calendar_events'] }, rest: { mail: { mailboxes: [withDav({ calendar: 'read' })] } }, legs: ['private-data', 'untrusted-content'] },
    { name: 'a calendar that nobody chose is nothing', bot: { tools: ['calendar_events'] }, rest: { mail: { mailboxes: [withDav({ calendar: 'read' }, { calendars: [] })] } }, legs: [] },
    { name: 'adding to a calendar shows nothing of what is in it', bot: { tools: ['calendar_create'] }, rest: { mail: { mailboxes: [grant({ calendar: 'write' })] } }, legs: ['private-data'] },
    { name: 'looking somebody up in the contacts is private data, and other people\'s words', bot: { tools: ['contacts_search'] }, rest: { mail: { mailboxes: [withDav({ contacts: 'read' })] } }, legs: ['private-data', 'untrusted-content'] },
    { name: 'sending that asks every time is not an unseen way out', bot: { tools: ['mail_send'] }, rest: { mail: { mailboxes: [grant({ send: true })] } }, legs: [] },
    {
      name: 'a standing send rule is a way out',
      bot: { tools: ['mail_send'] },
      rest: { mail: { mailboxes: [grant({ send: true })], sendRules: [{ id: 'r', botId: 'b', mailboxId: 'shop' }] } },
      legs: ['outbound'],
    },
    {
      name: 'a switched-off send rule is not',
      bot: { tools: ['mail_send'] },
      rest: { mail: { mailboxes: [grant({ send: true })], sendRules: [{ id: 'r', botId: 'b', mailboxId: 'shop', enabled: false }] } },
      legs: [],
    },
    {
      name: 'a send rule without the send grant is not',
      bot: { tools: ['mail_send'] },
      rest: { mail: { mailboxes: [grant({ read: true })], sendRules: [{ id: 'r', botId: 'b', mailboxId: 'shop' }] } },
      legs: [],
    },
    { name: 'a connector tool is private data', bot: { tools: ['books__query'] }, rest: { connectors: [BOOKS] }, legs: ['private-data'] },
    { name: 'a QuickBooks tool is private data and holds what customers typed, and can change nothing', bot: { tools: ['ledger__find_invoices'] }, rest: { connectors: [{ kind: 'quickbooks', id: 'ledger', name: 'Ledger' }] }, legs: ['private-data', 'untrusted-content'] },
    { name: 'a switched-off connector is nothing', bot: { tools: ['books__query'] }, rest: { connectors: [{ ...BOOKS, enabled: false }] }, legs: [] },
    { name: 'memory tools with a memory', bot: { tools: ['memory_search'], memoryScope: 'bot' }, legs: ['private-data'] },
    { name: 'memory tools with no memory', bot: { tools: ['memory_search'], memoryScope: 'none' }, legs: [] },
    { name: 'file reading', bot: { tools: ['read_file'] }, legs: ['private-data'] },
    { name: 'writing files reads nothing', bot: { tools: ['write_file'] }, legs: [] },
    { name: 'an add-on tool reads strangers\' content', bot: { tools: [CRM_FIND] }, rest: { mcp: { servers: [addOn()] } }, legs: ['untrusted-content'] },
    { name: 'a switched-off add-on is nothing', bot: { tools: [CRM_FIND] }, rest: { mcp: { servers: [addOn({ enabled: false })] } }, legs: [] },
    { name: 'an add-on that offers nothing is nothing', bot: { tools: [CRM_FIND] }, rest: { mcp: { servers: [addOn({ toolAllowlist: [] })] } }, legs: [] },
    {
      name: 'an online add-on tool marked read-only runs unasked: a way out',
      bot: { tools: [CRM_FIND] },
      rest: { mcp: { servers: [addOn({ readOnlyTools: ['find'] })] } },
      legs: ['outbound', 'untrusted-content'],
    },
    {
      name: 'a read-only mark on a tool the bot does not have is not',
      bot: { tools: [mcpToolName('crm', 'update')] },
      rest: { mcp: { servers: [addOn({ readOnlyTools: ['find'] })] } },
      legs: ['untrusted-content'],
    },
    {
      // "Network off" for a program on this computer is only enforced inside the Linux container; settings cannot
      // know whether it exists here, so the program counts as a way out everywhere (SEC5).
      name: 'a read-only tool of a local add-on program is a way out even with its network set to off',
      bot: { tools: [CRM_FIND] },
      rest: { mcp: { servers: [addOn({ transport: { kind: 'stdio', command: '/bin/crm' }, readOnlyTools: ['find'] })] } },
      legs: ['outbound', 'untrusted-content'],
    },
    {
      name: 'a read-only tool of a local add-on that may use the network is',
      bot: { tools: [CRM_FIND] },
      rest: { mcp: { servers: [addOn({ transport: { kind: 'stdio', command: '/bin/crm', network: 'unrestricted' }, readOnlyTools: ['find'] })] } },
      legs: ['outbound', 'untrusted-content'],
    },
    { name: 'run_engine with no engine switched on', bot: { tools: ['run_engine'] }, legs: [] },
    { name: 'run_engine with one', bot: { tools: ['run_engine'] }, rest: { engines: { entries: { codex: { enabled: true, command: '/usr/bin/codex' } } } }, legs: ['untrusted-content'] },
    { name: 'desktop_look while the desktop is off', bot: { tools: ['desktop_look'] }, legs: [] },
    {
      name: 'desktop_look reads strangers\' content and private data',
      bot: { tools: ['desktop_look'] },
      rest: { desktop: { enabled: true, apps: [{ appId: 'notes', access: 'read' }] } },
      legs: ['private-data', 'untrusted-content'],
    },
    { name: 'answering on a platform in words only', bot: { tools: ['read_file'] }, rest: { integrations: { discord: { enabled: true, botId: 'b' } } }, legs: ['private-data'] },
    {
      name: 'answering on a platform with tools reads strangers and answers them',
      bot: { tools: ['manage_todos'] },
      rest: { integrations: { telegram: { enabled: true, allowTools: true, botId: 'b' } } },
      legs: ['outbound', 'untrusted-content'],
    },
    { name: 'the tool switch of a platform that is off', bot: { tools: ['manage_todos'] }, rest: { integrations: { slack: { enabled: false, allowTools: true, botId: 'b' } } }, legs: [] },
    { name: 'a bot that only talks holds nothing whatever is ticked', bot: { chatOnly: true, tools: ['web_fetch', 'read_file', 'run_command'], network: online }, legs: [] },
  ];

  it.each(rows)('$name', ({ bot: patch, rest, legs }) => {
    const settings = withBots([bot({ id: 'b', name: 'B', ...patch })], rest);
    expect(held(settings, 'b')).toEqual(legs);
  });

  // What a level runs without asking is a way out the owner no longer sees each use of (shared/trifecta.ts).
  const CRM = { kind: 'http-api', id: 'crm', name: 'CRM', baseUrl: 'https://crm.example', operations: [{ name: 'find', description: 'Find', method: 'GET', path: '/find', access: 'read' }, { name: 'update', description: 'Update', method: 'POST', path: '/update', access: 'write' }] };
  const LEDGER = { ...BOOKS, allowWrites: true };
  const levelRows: { name: string; bot: BotPatch; rest?: Record<string, unknown>; byLevel: Record<'auto' | 'trusted' | 'full', TrifectaLeg[]> }[] = [
    {
      name: 'a web search sends words out once nobody is asked about it',
      bot: { tools: ['web_search'], network: online },
      byLevel: { auto: ['untrusted-content'], trusted: ['outbound', 'untrusted-content'], full: ['outbound', 'untrusted-content'] },
    },
    {
      name: 'an add-on tool that is not marked as only reading runs unasked from "Trusted" up',
      bot: { tools: [mcpToolName('crm', 'update')] },
      rest: { mcp: { servers: [addOn()] } },
      byLevel: { auto: ['untrusted-content'], trusted: ['outbound', 'untrusted-content'], full: ['outbound', 'untrusted-content'] },
    },
    {
      name: 'a change through a connection runs unasked at "Full auto" only',
      bot: { tools: ['crm__update'] },
      rest: { connectors: [CRM] },
      byLevel: { auto: ['private-data'], trusted: ['private-data'], full: ['outbound', 'private-data'] },
    },
    {
      name: 'a connection the bot can only read from is not a way out at any level',
      bot: { tools: ['crm__find'] },
      rest: { connectors: [CRM] },
      byLevel: { auto: ['private-data'], trusted: ['private-data'], full: ['private-data'] },
    },
    {
      name: 'a database the bot may change',
      bot: { tools: ['books__query', 'books__execute'] },
      rest: { connectors: [LEDGER] },
      byLevel: { auto: ['private-data'], trusted: ['private-data'], full: ['outbound', 'private-data'] },
    },
    {
      name: 'a database it may only read, whatever the bot has ticked',
      bot: { tools: ['books__query', 'books__execute'] },
      rest: { connectors: [BOOKS] },
      byLevel: { auto: ['private-data'], trusted: ['private-data'], full: ['private-data'] },
    },
    {
      name: 'a coding program started without asking',
      bot: { tools: ['run_engine'] },
      rest: { engines: { entries: { codex: { enabled: true, command: '/usr/bin/codex' } } } },
      byLevel: { auto: ['untrusted-content'], trusted: ['untrusted-content'], full: ['outbound', 'untrusted-content'] },
    },
    {
      name: 'steps in another app',
      bot: { tools: ['desktop_look', 'desktop_act'] },
      rest: { desktop: { enabled: true, apps: [{ appId: 'notes', access: 'interact' }] } },
      byLevel: { auto: ['private-data', 'untrusted-content'], trusted: ['private-data', 'untrusted-content'], full: ['outbound', 'private-data', 'untrusted-content'] },
    },
    {
      name: 'invitations in the owner\'s name',
      bot: { tools: ['calendar_events', 'calendar_create'] },
      rest: { mail: { mailboxes: [grant({ calendar: 'write' })] } },
      byLevel: { auto: ['private-data', 'untrusted-content'], trusted: ['private-data', 'untrusted-content'], full: ['outbound', 'private-data', 'untrusted-content'] },
    },
    {
      // The owner picks it from a list, and it may be one that others see.
      name: 'entries written to a calendar of a mailbox with a password',
      bot: { tools: ['calendar_create'] },
      rest: { mail: { mailboxes: [withDav({ calendar: 'write' })] } },
      byLevel: { auto: ['private-data'], trusted: ['outbound', 'private-data'], full: ['outbound', 'private-data'] },
    },
    {
      name: 'a calendar there that can only be looked at',
      bot: { tools: ['calendar_create'] },
      rest: { mail: { mailboxes: [withDav({ calendar: 'write' }, { calendars: [{ href: 'https://dav.shop.example/a/', name: 'A', readOnly: true }] })] } },
      byLevel: { auto: ['private-data'], trusted: ['private-data'], full: ['private-data'] },
    },
  ];

  it.each(levelRows)('by level: $name', ({ bot: patch, rest, byLevel }) => {
    for (const preset of ['ask', 'auto', 'trusted', 'full'] as const) {
      const settings = withBots([bot({ id: 'b', name: 'B', ...patch, preset })], rest);
      expect(held(settings, 'b'), preset).toEqual(byLevel[preset === 'ask' ? 'auto' : preset]);
    }
  });

  it('a bot that is safe at "Auto inside its folder" can become one that is held back by its level alone', () => {
    // Mail in (strangers' content, private data) and a connection it may change: every change asks below "Full auto".
    const make = (preset: BotDefinition['preset']): Settings =>
      withBots([bot({ id: 'b', name: 'B', tools: ['mail_search', 'crm__update'], preset })], { connectors: [CRM], mail: { mailboxes: [grant({ read: true })] } });
    for (const preset of ['ask', 'auto', 'trusted'] as const) expect(assessTrifecta(make(preset), 'b'), preset).toMatchObject({ risky: false, gated: false });
    expect(assessTrifecta(make('full'), 'b')).toMatchObject({ risky: true, gated: true });
    expect(trifectaGate(make('full'), 'b')).toEqual(ALL_ON);
  });

  it('a calendar entry alone can carry a stranger\'s words in and the owner\'s data out: held back from the level on that no longer asks', () => {
    const make = (preset: BotDefinition['preset'], mailbox: unknown): Settings => withBots([bot({ id: 'b', name: 'B', tools: ['calendar_events', 'calendar_create'], preset })], { mail: { mailboxes: [mailbox] } });
    const password = withDav({ calendar: 'write' });
    const signedIn = grant({ calendar: 'write' });
    for (const preset of ['ask', 'auto'] as const) expect(assessTrifecta(make(preset, password), 'b').gated, preset).toBe(false);
    for (const preset of ['trusted', 'full'] as const) expect(assessTrifecta(make(preset, password), 'b').gated, preset).toBe(true);
    // Nobody can be invited through the calendar of a password mailbox, and the page does not say so.
    expect(assessTrifecta(make('full', password), 'b').legs.outbound).toEqual(['writes to the calendar of "Shop" without asking, and others may see that calendar']);
    for (const preset of ['ask', 'auto', 'trusted'] as const) expect(assessTrifecta(make(preset, signedIn), 'b').gated, preset).toBe(false);
    expect(assessTrifecta(make('full', signedIn), 'b').legs.outbound).toEqual(['invites people to calendar entries without asking']);
    expect(assessTrifecta(make('full', signedIn), 'b').gated).toBe(true);
  });

  it('the owner\'s "I accept this risk" is not read by the rule: it changes nothing about who is held back', () => {
    const settings = withBots([
      bot({ id: 'b', name: 'B', tools: ['web_fetch', 'read_file', 'delegate'], network: online, preset: 'full', acceptsGateRisk: true, delegateTo: ['c'] }),
      bot({ id: 'c', name: 'C', tools: ['read_file'], preset: 'full' }),
    ]);
    expect(assessTrifecta(settings, 'b')).toMatchObject({ risky: true, gated: true, overridden: false });
    // The bot it may hand work to is held back all the same.
    expect(assessTrifecta(settings, 'c')).toMatchObject({ gated: true, heldBy: ['b'] });
    expect(trifectaGate(settings, 'b')).toEqual(ALL_ON);
  });

  it('the default bot answers on a platform when none is named', () => {
    const settings = Settings.parse({ integrations: { discord: { enabled: true, allowTools: true } } });
    expect(assessTrifecta(settings, 'assistant').risky).toBe(true);
  });
});

describe('SEC5: the gate', () => {
  const online = { mode: 'unrestricted' } as const;

  it('the default bot given internet access holds all three and is held back until the owner says yes', () => {
    const settings = Settings.parse({ bots: [{ ...defaultBot(), network: online }] });
    const assessment = assessTrifecta(settings, 'assistant');
    expect(assessment).toMatchObject({ risky: true, overridden: false, gated: true, heldBy: ['assistant'], through: [] });
    expect(trifectaGate(settings, 'assistant')).toEqual(ALL_ON);

    const allowed = Settings.parse({ bots: [{ ...defaultBot(), network: online, allowRiskyCombination: true }] });
    expect(assessTrifecta(allowed, 'assistant')).toMatchObject({ risky: true, overridden: true, gated: false, heldBy: [] });
    expect(trifectaGate(allowed, 'assistant')).toBe(NO_TRIFECTA_GATE);
  });

  it('two legs are never gated, and the override on such a bot changes nothing', () => {
    const settings = withBots([bot({ id: 'b', name: 'B', tools: ['web_fetch'], network: online, allowRiskyCombination: true })]);
    expect(assessTrifecta(settings, 'b')).toMatchObject({ risky: false, overridden: true, gated: false });
  });

  it('an unknown bot holds nothing and is not gated', () => {
    expect(assessTrifecta(Settings.parse({}), 'nobody')).toMatchObject({ risky: false, gated: false, through: [], sources: [] });
  });
});

describe('SEC5: bots it may hand work to count', () => {
  const online = { mode: 'unrestricted' } as const;
  const reader = (over: BotPatch = {}) => bot({ id: 'reader', name: 'Reader', tools: ['web_search', 'delegate'], network: online, delegateTo: ['clerk'], ...over });
  const clerk = (over: BotPatch = {}) => bot({ id: 'clerk', name: 'Clerk', tools: ['read_file', 'hand_off'], delegateTo: ['courier'], ...over });
  const courier = (over: BotPatch = {}) => bot({ id: 'courier', name: 'Courier', tools: ['run_command'], network: online, ...over });

  it('three bots with one leg each are complete together, and each leg names its bot', () => {
    const settings = withBots([reader(), clerk({ tools: ['read_document', 'hand_off'] }), courier({ tools: ['browser_open'] })]);
    const assessment = assessTrifecta(settings, 'reader');
    expect(assessment.risky).toBe(true);
    expect(assessment.through).toEqual(['clerk', 'courier']);
    expect(assessment.legs['untrusted-content']).toContain('reads web search results');
    expect(assessment.legs['private-data']).toEqual(['Clerk: reads files in its folder']);
    expect(assessment.legs.outbound).toEqual(['Courier: opens and fills in pages in the browser']);
    expect(assessment.sources.filter((source) => source.leg === 'private-data').map((source) => source.botId)).toEqual(['clerk']);
  });

  it('every bot in the chain is held back, not only the first: otherwise the combination would run in the last one', () => {
    const settings = withBots([reader(), clerk(), courier()]);
    for (const id of ['reader', 'clerk', 'courier']) expect(trifectaGate(settings, id), id).toEqual(ALL_ON);
    expect(assessTrifecta(settings, 'courier')).toMatchObject({ risky: false, gated: true, heldBy: ['reader'] });
    // The default bot is no part of it.
    expect(trifectaGate(settings, 'assistant')).toBe(NO_TRIFECTA_GATE);
  });

  it('the owner\'s yes on the bot that starts the chain lets the whole chain through', () => {
    const settings = withBots([reader({ allowRiskyCombination: true }), clerk(), courier()]);
    for (const id of ['reader', 'clerk', 'courier']) expect(trifectaGate(settings, id), id).toBe(NO_TRIFECTA_GATE);
  });

  it('a yes on a later bot does not cover the bot before it', () => {
    const settings = withBots([reader(), clerk({ allowRiskyCombination: true }), courier()]);
    expect(assessTrifecta(settings, 'clerk')).toMatchObject({ overridden: true, gated: true, heldBy: ['reader'] });
  });

  it('a bot on the list that lacks the tools to hand work on does not count', () => {
    const settings = withBots([reader({ tools: ['web_search'] }), clerk(), courier()]);
    expect(assessTrifecta(settings, 'reader')).toMatchObject({ risky: false, through: [] });
    expect(trifectaGate(settings, 'courier')).toBe(NO_TRIFECTA_GATE);
  });

  it('a ring of bots ends, and each sees the others', () => {
    const settings = withBots([reader(), clerk(), courier({ tools: ['run_command', 'delegate'], delegateTo: ['reader', 'courier', 'gone'] })]);
    expect(assessTrifecta(settings, 'courier').through.sort()).toEqual(['clerk', 'reader']);
    expect(assessTrifecta(settings, 'clerk').heldBy.sort()).toEqual(['clerk', 'courier', 'reader']);
  });

  it('a full roster in one long chain is followed to its end', () => {
    const chain: BotDefinition[] = [];
    for (let i = 0; i < 62; i += 1) chain.push(bot({ id: `b${String(i)}`, name: `B${String(i)}`, tools: ['delegate'], delegateTo: [`b${String(i + 1)}`] }));
    chain.push(bot({ id: 'b62', name: 'Last', tools: ['web_fetch', 'read_file'], network: online }));
    const settings = withBots(chain);
    expect(settings.bots).toHaveLength(64);
    expect(assessTrifecta(settings, 'b0')).toMatchObject({ risky: true, gated: true });
    expect(assessTrifecta(settings, 'b0').through).toHaveLength(62);
  });
});

describe('SEC5: the notice on a bot\'s page', () => {
  const risky = Settings.parse({ bots: [{ ...defaultBot(), network: { mode: 'unrestricted' } }] });
  const render = (settings: Settings, botId = 'assistant'): string => {
    const found = settings.bots.find((entry) => entry.id === botId);
    if (found === undefined) throw new Error('no such bot');
    return renderToStaticMarkup(createElement(TrifectaCard, { bot: found, settings, onChange: () => undefined }));
  };

  it('shows nothing for a bot that does not hold all three', () => {
    expect(render(Settings.parse({}))).toBe('');
  });

  it('lists the three legs, what is held back, and the unticked box', () => {
    const html = render(risky);
    expect(html).toContain('data-testid="bot-trifecta-warning"');
    for (const leg of ['untrusted-content', 'private-data', 'outbound']) expect(html).toContain(`data-testid="bot-trifecta-leg-${leg}"`);
    expect(html).toContain('reads web pages');
    expect(html).toContain('reads files in its folder');
    expect(html).toContain('opens web addresses of its own choosing');
    for (const line of HELD_BACK) expect(html).toContain(line.replace(/'/g, '&#x27;'));
    expect(html).toContain(OVERRIDE_LABEL);
    expect(html).toMatch(/<input type="checkbox" data-testid="bot-trifecta-override"\/>/);
  });

  it('once allowed, the box is ticked and nothing is said to be held back', () => {
    const allowed = Settings.parse({ bots: [{ ...defaultBot(), network: { mode: 'unrestricted' }, allowRiskyCombination: true }] });
    const html = render(allowed);
    expect(html).toContain('data-testid="bot-trifecta-override" checked=""');
    expect(html).toContain('data-testid="bot-trifecta-allowed"');
    expect(html).not.toContain('data-testid="bot-trifecta-held"');
  });

  it('a bot held back only through another bot is told which, and is offered no box of its own', () => {
    const settings = withBots([
      bot({ id: 'reader', name: 'Reader', tools: ['web_fetch', 'delegate'], network: { mode: 'unrestricted' }, delegateTo: ['clerk'] }),
      bot({ id: 'clerk', name: 'Clerk', tools: ['read_file'] }),
    ]);
    const model = trifectaCardModel(settings, 'clerk');
    expect(model).toMatchObject({ shown: true, complete: false, held: true, overrideOffered: false, heldByOthers: ['Reader'] });
    const html = render(settings, 'clerk');
    expect(html).toContain('data-testid="bot-trifecta-held-by"');
    expect(html).not.toContain('bot-trifecta-override');
  });

  it('bots in one group conversation count as within each other\'s reach (SEC5)', () => {
    const reader = bot({ id: 'reader', name: 'Reader', tools: ['web_fetch'], network: { mode: 'unrestricted' } });
    const clerk = bot({ id: 'clerk', name: 'Clerk', tools: ['read_file'] });
    // Apart, neither holds the three legs: the reader has no private data, the clerk nothing from outside and no way out.
    const apart = withBots([reader, clerk]);
    expect(assessTrifecta(apart, 'reader').risky).toBe(false);
    expect(assessTrifecta(apart, 'clerk').risky).toBe(false);
    // In one group each is given what the other said, and may set the other going.
    const together = withBots([reader, clerk], { groups: [{ id: 'office', name: 'Office', members: ['reader', 'clerk'], createdAt: '2026-12-06T00:00:00.000Z' }] });
    for (const id of ['reader', 'clerk']) {
      const assessed = assessTrifecta(together, id);
      expect(assessed.risky, id).toBe(true);
      expect(assessed.gated, id).toBe(true);
    }
    // A third bot outside the group is not drawn in.
    const outsider = withBots([reader, clerk, bot({ id: 'other', name: 'Other', tools: ['read_file'] })], { groups: [{ id: 'office', name: 'Office', members: ['reader', 'clerk'], createdAt: '2026-12-06T00:00:00.000Z' }] });
    expect(assessTrifecta(outsider, 'other').risky).toBe(false);
  });

  describe('at the two loosest levels', () => {
    const at = (preset: BotDefinition['preset'], more: Partial<BotDefinition> = {}): Settings => Settings.parse({ bots: [{ ...defaultBot(), network: { mode: 'unrestricted' }, preset, ...more }] });
    const renderRisk = (settings: Settings): string => {
      const found = settings.bots[0];
      if (found === undefined) throw new Error('no bot');
      return renderToStaticMarkup(createElement(TrifectaCard, { bot: found, settings, onChange: () => undefined, onAcceptRisk: () => undefined }));
    };

    it('says that "Trusted" and "Full auto" add nothing that reaches outside while the bot is held back', () => {
      for (const preset of ['trusted', 'full'] as const) {
        const model = trifectaCardModel(at(preset), 'assistant');
        expect(model.held).toBe(true);
        expect(model.heldBack).toEqual([...HELD_BACK, HELD_BACK_LEVELS]);
      }
      for (const preset of ['ask', 'auto'] as const) expect(trifectaCardModel(at(preset), 'assistant').heldBack).toEqual(HELD_BACK);
    });

    it('offers "I accept this risk for this bot" at "Full auto" only, with the warning beside it', () => {
      for (const preset of ['locked', 'ask', 'auto', 'trusted'] as const) {
        expect(trifectaCardModel(at(preset), 'assistant').riskOffered, preset).toBe(false);
        expect(renderRisk(at(preset))).not.toContain('bot-gate-risk');
      }
      expect(trifectaCardModel(at('full'), 'assistant')).toMatchObject({ riskOffered: true, riskAccepted: false });
      const html = renderRisk(at('full'));
      expect(html).toContain('data-testid="bot-gate-risk"');
      expect(html).toContain(GATE_RISK_COPY.label);
      expect(html).toContain(GATE_RISK_COPY.warning);
      expect(html).toMatch(/<input type="checkbox" data-testid="bot-gate-risk-accept"\/>/);
      // A page that cannot store the answer is not offered the box.
      expect(render(at('full'))).not.toContain('bot-gate-risk');
    });

    it('once accepted, it says what is still held back, and the box is ticked', () => {
      const settings = at('full', { acceptsGateRisk: true });
      const model = trifectaCardModel(settings, 'assistant');
      expect(model).toMatchObject({ held: true, riskOffered: true, riskAccepted: true });
      expect(model.heldBack).toEqual(HELD_BACK_AFTER_ACCEPTING);
      const html = renderRisk(settings);
      expect(html).toContain('data-testid="bot-gate-risk-accept" checked=""');
      expect(html).toContain('What is still held back for this bot');
    });

    it('a ticked box on a bot that is not at "Full auto" counts for nothing and is not shown', () => {
      const model = trifectaCardModel(at('trusted', { acceptsGateRisk: true }), 'assistant');
      expect(model).toMatchObject({ held: true, riskOffered: false, riskAccepted: false });
      expect(model.heldBack).toEqual([...HELD_BACK, HELD_BACK_LEVELS]);
    });

    it('a ticked box on a bot that is no longer held back can still be seen and unticked', () => {
      const settings = Settings.parse({ bots: [{ ...defaultBot(), preset: 'full', acceptsGateRisk: true }] });
      expect(trifectaCardModel(settings, 'assistant')).toMatchObject({ shown: true, held: false, riskOffered: true, riskAccepted: false });
      const html = renderRisk(settings);
      expect(html).toContain(GATE_RISK_COPY.notHeld);
      expect(html).toContain('data-testid="bot-trifecta-not-held"');
    });
  });

  it('the name the Bots page mounts renders the same notice', () => {
    const found = risky.bots[0];
    if (found === undefined) throw new Error('no bot');
    expect(renderToStaticMarkup(createElement(RiskyCombination, { bot: found, settings: risky, onChange: () => undefined }))).toBe(render(risky));
  });
});
