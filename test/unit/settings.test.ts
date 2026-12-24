import { describe, expect, it } from 'vitest';
import { DEFAULT_BOT_ID, defaultBot } from '../../src/shared/bots';
import { DEFAULT_LIMITS } from '../../src/shared/budgets';
import { discordModel, keepApprovalsInDm, migrateSettings, providerLocation, Settings, SETTINGS_VERSION } from '../../src/shared/settings';
import { BUILTIN_TOOL_NAMES } from '../../src/shared/tools';

const PROVIDER = {
  id: 'ollama',
  label: 'Ollama',
  adapter: 'openai-chat',
  baseUrl: 'http://127.0.0.1:11434/v1',
  auth: 'none',
  local: true,
};

describe('Settings defaults', () => {
  it('starts a new profile in first run with Discord off', () => {
    const s = Settings.parse({});
    expect(s.onboarding).toEqual({ status: 'new', completed: [], checklistDismissed: false });
    expect(s.integrations.discord).toEqual({
      enabled: false,
      allowedChannelIds: [],
      allowedUserIds: [],
      allowedUserNames: {},
      respondToMentions: true,
      respondToDms: true,
      // Nobody on Discord can make the bot use a tool unless the owner turns this on and says who.
      allowTools: false,
      userPolicies: {},
      channelPolicies: {},
      // No request is sent to anybody's direct messages unless the owner switches that on.
      approvalsInDm: false,
      // What the bot did before these settings existed: it knows nothing, answers when spoken to and keeps nothing on disk.
      behaviour: { preset: 'custom', knows: 'nothing', answers: 'direct', conversations: { scope: 'channel', keepMessages: 20, remember: false }, replyLength: 'normal' },
    });
  });

  it('"Send approval requests from all my bots to my Discord DMs" is off in a file written before it existed, and needs no new version', () => {
    const before = Settings.parse({ integrations: { discord: { enabled: true, allowedUserIds: ['123456789012345678'], ownerUserId: '123456789012345678' } } });
    expect(before.integrations.discord.approvalsInDm).toBe(false);
    const on = Settings.parse({ ...before, integrations: { ...before.integrations, discord: { ...before.integrations.discord, approvalsInDm: true } } });
    expect(on.integrations.discord.approvalsInDm).toBe(true);
    expect(on.version).toBe(before.version);
    // Written and read again it is the same file.
    expect(Settings.parse(JSON.parse(JSON.stringify(on)))).toEqual(on);
  });

  it('the rule for what a save may leave of "Send approval requests from all my bots to my Discord DMs": the same approved owner as before, or off', () => {
    const ME = '123456789012345678';
    const OTHER = '123456789012345679';
    const make = (discord: Record<string, unknown>): Settings => Settings.parse({ integrations: { discord: { enabled: true, allowedUserIds: [ME, OTHER], ...discord } } });
    const on = make({ ownerUserId: ME, approvalsInDm: true });
    const off = make({ ownerUserId: ME });
    // Unchanged where nothing about the mark changed, or the switch is off anyway.
    expect(keepApprovalsInDm(on, on)).toBe(on);
    expect(keepApprovalsInDm(off, on)).toBe(on);
    expect(keepApprovalsInDm(on, off)).toBe(off);
    expect(keepApprovalsInDm(make({}), make({ ownerUserId: OTHER }))).toEqual(make({ ownerUserId: OTHER }));
    // Off where the mark is new, another account, gone, or no longer on the approved list.
    for (const next of [make({ ownerUserId: OTHER, approvalsInDm: true }), make({ approvalsInDm: true }), make({ ownerUserId: ME, approvalsInDm: true, allowedUserIds: [OTHER] })]) {
      const kept = keepApprovalsInDm(on, next);
      expect(kept.integrations.discord.approvalsInDm).toBe(false);
      // Nothing else of the save is touched.
      expect({ ...kept.integrations.discord, approvalsInDm: true }).toEqual(next.integrations.discord);
    }
    expect(keepApprovalsInDm(make({}), on).integrations.discord.approvalsInDm).toBe(false);
  });

  it('the switch for Telegram is off to begin with, follows the same rule, and neither switch ends the other', () => {
    const [ME, OTHER, ON_DISCORD] = ['1001', '2002', '123456789012345678'];
    const person = (userId: string): Record<string, unknown> => ({ userId, name: 'Somebody', approvedAt: '2026-01-01T00:00:00.000Z' });
    const make = (telegram: Record<string, unknown>, discord: Record<string, unknown> = {}): Settings =>
      Settings.parse({ integrations: { telegram: { enabled: true, senders: [person(ME), person(OTHER)], ...telegram }, discord: { enabled: true, allowedUserIds: [ON_DISCORD], ownerUserId: ON_DISCORD, approvalsInDm: true, ...discord } } });
    expect(Settings.parse({}).integrations.telegram.approvalsInDm).toBe(false);
    // A file written before it existed.
    expect(make({ ownerUserId: ME }).integrations.telegram.approvalsInDm).toBe(false);
    const on = make({ ownerUserId: ME, approvalsInDm: true });
    expect(keepApprovalsInDm(on, on)).toBe(on);
    expect(keepApprovalsInDm(make({ ownerUserId: ME }), on)).toBe(on);
    for (const next of [make({ ownerUserId: OTHER, approvalsInDm: true }), make({ approvalsInDm: true }), make({ ownerUserId: ME, approvalsInDm: true, senders: [person(OTHER)] })]) {
      const kept = keepApprovalsInDm(on, next);
      expect(kept.integrations.telegram).toEqual({ ...next.integrations.telegram, approvalsInDm: false });
      expect(kept.integrations.discord).toBe(next.integrations.discord);
    }
    const kept = keepApprovalsInDm(on, make({ ownerUserId: ME, approvalsInDm: true }, { ownerUserId: undefined }));
    expect([kept.integrations.discord.approvalsInDm, kept.integrations.telegram.approvalsInDm]).toEqual([false, true]);
  });

  it('fills in partial onboarding and discord objects', () => {
    const s = Settings.parse({
      onboarding: { status: 'in-progress', goal: 'discord', completed: ['model'] },
      integrations: { discord: { enabled: true, allowedChannelIds: ['123456789012345678'] } },
    });
    expect(s.onboarding).toEqual({ status: 'in-progress', goal: 'discord', completed: ['model'], checklistDismissed: false });
    expect(s.integrations.discord.enabled).toBe(true);
    expect(s.integrations.discord.respondToDms).toBe(true);
  });

  it('rejects unknown goals and malformed Discord ids', () => {
    expect(Settings.safeParse({ onboarding: { goal: 'world-domination' } }).success).toBe(false);
    expect(Settings.safeParse({ integrations: { discord: { allowedUserIds: ['not-an-id'] } } }).success).toBe(false);
  });

  it('has no place for a bot token', () => {
    const s = Settings.parse({ integrations: { discord: { token: 'abc.def.ghi', enabled: true } } });
    expect(JSON.stringify(s)).not.toContain('abc.def.ghi');
  });
});

describe('migrateSettings', () => {
  it('treats a file with providers and a main model but no onboarding field as already set up', () => {
    const legacy = { version: 1, providers: [PROVIDER], roles: { main: 'ollama/qwen3:8b' } };
    expect(Settings.parse(legacy).onboarding.status).toBe('done');
    expect(migrateSettings(legacy)).toMatchObject({ onboarding: { status: 'done' } });
  });

  it('leaves first run in place when there is no provider or no main model', () => {
    expect(Settings.parse({ providers: [PROVIDER] }).onboarding.status).toBe('new');
    expect(Settings.parse({ roles: { main: 'ollama/qwen3:8b' } }).onboarding.status).toBe('new');
    expect(Settings.parse({ providers: [], roles: { main: 'ollama/qwen3:8b' } }).onboarding.status).toBe('new');
  });

  it('never overrides a stored onboarding state', () => {
    const stored = { providers: [PROVIDER], roles: { main: 'ollama/qwen3:8b' }, onboarding: { status: 'in-progress' } };
    expect(Settings.parse(stored).onboarding.status).toBe('in-progress');
    expect(migrateSettings(stored)).toBe(stored);
    expect(migrateSettings({ ...stored, version: 1 })).toMatchObject({ onboarding: { status: 'in-progress' } });
  });

  it('passes non-objects through for the schema to reject', () => {
    expect(migrateSettings(null)).toBeNull();
    expect(migrateSettings('x')).toBe('x');
    expect(Settings.safeParse([]).success).toBe(false);
  });
});

describe('settings versions 1 to 3', () => {
  /** A complete file as version 1 of the app wrote it. */
  const V1 = {
    version: 1,
    providers: [{ ...PROVIDER, compat: {}, enabled: true }],
    roles: { main: 'ollama/qwen3:8b' },
    ui: { sendKey: 'ctrl-enter', autoScroll: false, simpleMode: true },
    onboarding: { status: 'done', completed: ['model'], checklistDismissed: true },
    integrations: { discord: { enabled: true, allowedChannelIds: ['123456789012345678'] } },
  };

  it('upgrades a version 1 file, keeping everything it held', () => {
    const s = Settings.parse(V1);
    expect(s.version).toBe(SETTINGS_VERSION);
    expect(s.version).toBe(8);
    expect(s.providers[0]).toMatchObject({ ...PROVIDER, extraKeyIds: [] });
    expect(s.roles.main).toBe('ollama/qwen3:8b');
    expect(s.ui).toEqual(V1.ui);
    expect(s.onboarding).toEqual(V1.onboarding);
    expect(s.integrations.discord.allowedChannelIds).toEqual(['123456789012345678']);
  });

  it('gives an upgraded file the default bot and the default limits', () => {
    const s = Settings.parse(V1);
    expect(s.bots).toEqual([defaultBot()]);
    expect(s.limits).toEqual(DEFAULT_LIMITS);
    expect(s.prices).toEqual({});
    expect(s.failover).toEqual({ fallbacks: [] });
    expect(s.approvals).toEqual({ expiryMinutes: 720, learning: { enabled: true, count: 3, gitPush: false, gitAlone: false } });
    expect(s.scheduler).toEqual({ enabled: true });
    expect(s.agent).toEqual({ thinking: 'auto', localProfile: 'auto', executionBackend: 'local', presummary: false, learnedTimeouts: true });
  });

  it('is stable: an upgraded file parses to itself', () => {
    const once = Settings.parse(V1);
    expect(Settings.parse(JSON.parse(JSON.stringify(once)))).toEqual(once);
    expect(Settings.parse(Settings.parse({}))).toEqual(Settings.parse({}));
  });

  it('refuses a file from a newer version instead of rewriting it', () => {
    expect(Settings.safeParse({ ...V1, version: 9 }).success).toBe(false);
    expect(Settings.safeParse({ ...V1, version: 0 }).success).toBe(false);
  });

  it('keeps the default bot editable but never lets it be removed', () => {
    const edited = { ...defaultBot(), name: 'Front desk', prompt: 'Be brief.', tools: ['read_file'] };
    expect(Settings.parse({ bots: [edited] }).bots).toEqual([edited]);

    const other = { id: 'researcher', name: 'Researcher' };
    const restored = Settings.parse({ bots: [other] }).bots;
    expect(restored.map((b) => b.id)).toEqual([DEFAULT_BOT_ID, 'researcher']);
    expect(Settings.parse({ bots: [] }).bots.map((b) => b.id)).toEqual([DEFAULT_BOT_ID]);
  });

  it('fills a bot in with safe defaults and refuses unsafe definitions', () => {
    const bot = Settings.parse({ bots: [{ id: 'helper', name: 'Helper' }] }).bots.find((b) => b.id === 'helper');
    expect(bot).toMatchObject({
      chatOnly: false,
      tools: [],
      memoryScope: 'bot',
      preset: 'ask',
      network: { mode: 'off' },
      delegateTo: [],
      credentials: [],
    });
    const withBot = (extra: Record<string, unknown>): boolean =>
      Settings.safeParse({ bots: [{ id: 'helper', name: 'Helper', ...extra }] }).success;
    expect(withBot({ id: 'Not An Id' })).toBe(false);
    // A credential names where it may go, over https only, and never holds a value.
    expect(withBot({ credentials: [{ name: 'crm', origin: 'http://crm.example.com' }] })).toBe(false);
    expect(withBot({ credentials: [{ name: 'crm', origin: 'https://crm.example.com' }] })).toBe(true);
    expect(withBot({ limits: { maxDepth: 99 } })).toBe(false);
    expect(Settings.safeParse({ bots: [{ id: 'twin', name: 'A' }, { id: 'twin', name: 'B' }] }).success).toBe(false);
  });

  it('reads the five levels, keeps the three an earlier build wrote as they are, and takes a level it does not know as "ask"', () => {
    const levelOf = (preset: unknown): string | undefined => Settings.parse({ bots: [{ id: 'helper', name: 'Helper', ...(preset !== undefined ? { preset } : {}) }] }).bots.find((b) => b.id === 'helper')?.preset;
    for (const preset of ['locked', 'ask', 'auto', 'trusted', 'full']) expect(levelOf(preset)).toBe(preset);
    expect(levelOf(undefined)).toBe('ask');
    // A value typed by hand, or one a later build wrote: the bot is asked about everything, and the file still loads.
    for (const unknown of ['yolo', 'Full', '', 7, null, { level: 'full' }]) {
      const parsed = Settings.safeParse({ bots: [{ id: 'helper', name: 'Helper', preset: unknown }] });
      expect(parsed.success, JSON.stringify(unknown)).toBe(true);
      expect(levelOf(unknown), JSON.stringify(unknown)).toBe('ask');
    }
    // The version did not move: a file with the new levels is a version of today, and it parses to itself.
    const stored = Settings.parse({ bots: [{ ...defaultBot(), preset: 'full', acceptsGateRisk: true, trustConfirmed: ['trusted', 'full'] }] });
    expect(stored.version).toBe(Settings.parse({}).version);
    expect(Settings.parse(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    expect(stored.bots[0]).toMatchObject({ preset: 'full', acceptsGateRisk: true, trustConfirmed: ['trusted', 'full'] });
  });

  it('a bot stored before the levels existed has no risk box and no confirmed levels, and none is written for it', () => {
    const old = Settings.parse({ bots: [{ ...defaultBot(), preset: 'auto' }] }).bots[0];
    expect(old?.preset).toBe('auto');
    expect(old !== undefined && 'acceptsGateRisk' in old).toBe(false);
    expect(old !== undefined && 'trustConfirmed' in old).toBe(false);
    // What the two fields may hold is checked like everything else in the file.
    const withBot = (extra: Record<string, unknown>): boolean => Settings.safeParse({ bots: [{ id: 'helper', name: 'Helper', ...extra }] }).success;
    expect(withBot({ acceptsGateRisk: 'yes' })).toBe(false);
    expect(withBot({ trustConfirmed: ['auto'] })).toBe(false);
    expect(withBot({ trustConfirmed: ['trusted'] })).toBe(true);
  });

  it('gives the default bot the everyday tools, and none of the ones the owner has to switch on', () => {
    const tools = defaultBot().tools;
    expect(tools).not.toContain('delegate');
    expect(tools).not.toContain('schedule_task');
    // Written out: a tool added to the app later (mail, calendar, documents, a watcher) is never on by default, and an
    // update switches nothing on for a bot that exists. A reminder does nothing but show the owner a sentence.
    expect([...tools].sort()).toEqual(
      ['daily_note', 'delete_file', 'edit_file', 'list_files', 'manage_todos', 'memory_search', 'notes', 'read_file', 'remember', 'remind_me', 'run_command', 'search_files', 'web_fetch', 'write_file'].sort(),
    );
    for (const name of tools) expect(BUILTIN_TOOL_NAMES).toContain(name);
    for (const name of BUILTIN_TOOL_NAMES.filter((n) => /^(mail_|calendar_)|^(read_document|watch_page)$/.test(n))) expect(tools).not.toContain(name);
    expect(defaultBot().delegateTo).toEqual([]);
  });

  it('keeps limits inside their ranges and never fails open', () => {
    expect(Settings.safeParse({ limits: { stepBudget: 0 } }).success).toBe(false);
    expect(Settings.safeParse({ limits: { stepBudget: 201 } }).success).toBe(false);
    expect(Settings.safeParse({ limits: { perTaskCostUsd: -1 } }).success).toBe(false);
    expect(Settings.safeParse({ approvals: { expiryMinutes: 1 } }).success).toBe(false);
    expect(Settings.parse({ limits: { stepBudget: 20 } }).limits).toEqual({ ...DEFAULT_LIMITS, stepBudget: 20 });
  });

  it('stores what was learned about a model and extra keys with the provider', () => {
    const s = Settings.parse({
      providers: [
        { ...PROVIDER, extraKeyIds: ['ollama-2'], timeouts: { stallMs: 30_000 }, learned: { 'qwen3:8b': { drop: ['top_k'] } } },
      ],
    });
    expect(s.providers[0]?.extraKeyIds).toEqual(['ollama-2']);
    expect(s.providers[0]?.learned).toEqual({ 'qwen3:8b': { drop: ['top_k'] } });
    expect(Settings.safeParse({ providers: [{ ...PROVIDER, extraKeyIds: ['Bad Key'] }] }).success).toBe(false);
  });
});

describe('providerLocation', () => {
  it('uses the stored value when there is one', () => {
    expect(providerLocation({ location: 'network', local: true, baseUrl: 'http://127.0.0.1:1/v1' })).toBe('network');
  });

  it('derives it from local and the host otherwise', () => {
    expect(providerLocation({ local: true, baseUrl: 'http://127.0.0.1:11434/v1' })).toBe('this-pc');
    expect(providerLocation({ local: true, baseUrl: 'http://localhost:1234/v1' })).toBe('this-pc');
    expect(providerLocation({ local: true, baseUrl: 'http://192.168.1.20:11434/v1' })).toBe('network');
    expect(providerLocation({ local: false, baseUrl: 'https://api.openai.com/v1' })).toBe('online');
    expect(providerLocation({ local: false, baseUrl: 'http://127.0.0.1:8000/v1' })).toBe('online');
  });
});

describe('discordModel', () => {
  it('falls back to the main model', () => {
    const base = { providers: [PROVIDER], roles: { main: 'ollama/qwen3:8b' } };
    expect(discordModel(Settings.parse(base))).toBe('ollama/qwen3:8b');
    expect(discordModel(Settings.parse({ ...base, integrations: { discord: { model: 'ollama/small' } } }))).toBe('ollama/small');
    expect(discordModel(Settings.parse({}))).toBeUndefined();
  });
});

describe('settings version 3: mail, connectors and attachments', () => {
  const V1 = { version: 1, providers: [], roles: {}, ui: { sendKey: 'enter', autoScroll: true, simpleMode: true } };
  /** A complete file as version 2 of the app wrote it. */
  const V2 = Settings.parse({ ...V1, bots: [{ ...defaultBot(), name: 'Front desk' }, { id: 'clerk', name: 'Clerk' }], limits: { stepBudget: 30 } });
  const asV2 = (): Record<string, unknown> => {
    const { mail: _mail, connectors: _connectors, attachments: _attachments, ...rest } = JSON.parse(JSON.stringify(V2)) as Record<string, unknown>;
    const integrations = { ...(rest.integrations as Record<string, unknown>) };
    delete integrations.oauth;
    return { ...rest, version: 2, integrations };
  };

  it('upgrades a version 1 file straight to the current version with the new sections at their defaults', () => {
    const s = Settings.parse(V1);
    expect(s.version).toBe(SETTINGS_VERSION);
    expect(s.mail).toEqual({ mailboxes: [], knownContacts: [], sendRules: [] });
    expect(s.connectors).toEqual([]);
    expect(s.attachments).toEqual({ maxFileMb: 25, maxPerMessage: 5, visionForScans: true, visionPageCap: 5 });
    expect(s.integrations.oauth).toEqual({ google: {}, microsoft: { tenant: 'common' } });
  });

  it('upgrades a version 2 file, keeping everything it held', () => {
    const v2 = asV2();
    expect(v2.version).toBe(2);
    expect(v2).not.toHaveProperty('mail');
    const s = Settings.parse(v2);
    expect(s.version).toBe(SETTINGS_VERSION);
    expect(s.bots.map((b) => [b.id, b.name])).toEqual([['assistant', 'Front desk'], ['clerk', 'Clerk']]);
    expect(s.limits.stepBudget).toBe(30);
    expect(s.mail.mailboxes).toEqual([]);
    expect(s.connectors).toEqual([]);
    // Idempotent: the upgraded file parses to itself.
    expect(Settings.parse(JSON.parse(JSON.stringify(s)))).toEqual(s);
  });

  it('gives no bot a new tool by upgrading', () => {
    const s = Settings.parse(asV2());
    for (const bot of s.bots) for (const tool of bot.tools) expect(tool).not.toMatch(/^(mail_|calendar_|read_document|watch_page)/);
  });

  const MAILBOX = { id: 'shop', label: 'Shop', provider: 'gmail', address: 'shop@example.test' };

  it('drops a grant or a send rule that names a bot or a mailbox which no longer exists, instead of refusing the file', () => {
    const s = Settings.parse({
      bots: [{ id: 'clerk', name: 'Clerk' }],
      mail: {
        mailboxes: [{ ...MAILBOX, grants: [{ botId: 'clerk', read: true }, { botId: 'ghost', read: true, send: true }] }],
        sendRules: [
          { id: 'ok', botId: 'clerk', mailboxId: 'shop' },
          { id: 'ghost-bot', botId: 'ghost', mailboxId: 'shop' },
          { id: 'ghost-box', botId: 'clerk', mailboxId: 'gone' },
        ],
      },
    });
    expect(s.mail.mailboxes[0]?.grants.map((g) => g.botId)).toEqual(['clerk']);
    expect(s.mail.sendRules.map((r) => r.id)).toEqual(['ok']);
    // A grant for the default bot survives in a file that lists no bots at all: that bot always exists.
    const implicit = Settings.parse({ mail: { mailboxes: [{ ...MAILBOX, grants: [{ botId: 'assistant', read: true }] }] } });
    expect(implicit.mail.mailboxes[0]?.grants).toHaveLength(1);
  });

  it('so deleting a bot takes its mail permissions with it the moment settings are saved', () => {
    const before = Settings.parse({
      bots: [{ id: 'clerk', name: 'Clerk' }],
      mail: { mailboxes: [{ ...MAILBOX, grants: [{ botId: 'clerk', read: true, send: true }] }], sendRules: [{ id: 'r', botId: 'clerk', mailboxId: 'shop' }] },
    });
    const after = Settings.parse({ ...before, bots: before.bots.filter((b) => b.id !== 'clerk') });
    expect(after.mail.mailboxes[0]?.grants).toEqual([]);
    expect(after.mail.sendRules).toEqual([]);
  });

  it('still refuses what is malformed rather than merely stale', () => {
    expect(Settings.safeParse({ mail: { mailboxes: [{ ...MAILBOX, id: 'Bad Id' }] } }).success).toBe(false);
    expect(Settings.safeParse({ mail: { mailboxes: [MAILBOX, MAILBOX] } }).success).toBe(false);
    expect(Settings.safeParse({ mail: { mailboxes: 'none' } }).success).toBe(false);
    const connector = { kind: 'database', id: 'books', name: 'Books', engine: 'sqlite', file: '/x.sqlite' };
    expect(Settings.safeParse({ connectors: [connector, connector] }).success).toBe(false);
    expect(Settings.safeParse({ connectors: [connector] }).success).toBe(true);
    expect(Settings.safeParse({ connectors: Array.from({ length: 65 }, (_, i) => ({ ...connector, id: `c${i}` })) }).success).toBe(false);
  });

  it('knows the new adapter and its key header, without offering either as a default', () => {
    const provider = { id: 'google', label: 'Google', adapter: 'google-genai', baseUrl: 'https://generativelanguage.googleapis.com', auth: 'x-goog-api-key', local: false };
    expect(Settings.safeParse({ providers: [provider] }).success).toBe(true);
    expect(Settings.safeParse({ providers: [{ ...provider, adapter: 'openai-assistants' }] }).success).toBe(false);
  });
});

describe('settings version 4: the fleet, messaging, the web and add-ons', () => {
  const PROVIDER = { id: 'ollama', label: 'Ollama', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', local: true };
  /** A complete file as version 3 of the app wrote it, with a live Discord section, a mailbox and a connector. */
  const v3 = (): Record<string, unknown> => {
    const full = JSON.parse(
      JSON.stringify(
        Settings.parse({
          providers: [PROVIDER],
          roles: { main: 'ollama/qwen3:8b' },
          bots: [{ ...defaultBot(), name: 'Front desk' }, { id: 'clerk', name: 'Clerk', delegateTo: ['assistant'] }],
          integrations: {
            discord: {
              enabled: true,
              applicationId: '111111111111111111',
              botUserId: '222222222222222222',
              botName: 'Shop bot',
              allowedChannelIds: ['333333333333333333'],
              allowedUserIds: ['444444444444444444'],
              allowedUserNames: { '444444444444444444': 'Ana' },
              respondToMentions: false,
              model: 'ollama/qwen3:8b',
            },
          },
          connectors: [{ kind: 'database', id: 'books', name: 'Books', engine: 'sqlite', file: '/x.sqlite' }],
          agent: { thinking: 'on' },
        }),
      ),
    ) as Record<string, unknown>;
    // Everything version 4 added is taken out again, so this is the file as version 3 left it.
    for (const key of ['runtime', 'search', 'browser', 'mcp', 'plugins', 'groups', 'traces', 'webhooks']) delete full[key];
    const integrations = { ...(full.integrations as Record<string, Record<string, unknown>>) };
    delete integrations.telegram;
    delete integrations.slack;
    const discord = { ...integrations.discord };
    for (const key of ['allowTools', 'botId', 'userPolicies', 'channelPolicies']) delete discord[key];
    const bots = (full.bots as Record<string, unknown>[]).map(({ skills: _skills, ...bot }) => bot);
    return { ...full, version: 3, integrations: { ...integrations, discord }, bots, agent: { thinking: 'on' } };
  };

  it('upgrades a version 3 file by defaults only: what it held is kept, and what is new starts off, empty and chat-only', () => {
    const before = v3();
    expect(before.version).toBe(3);
    expect(before).not.toHaveProperty('mcp');
    const s = Settings.parse(before);
    expect(s.version).toBe(SETTINGS_VERSION);
    // Nothing the earlier version stored is reinterpreted.
    expect(s.integrations.discord).toMatchObject({
      enabled: true,
      applicationId: '111111111111111111',
      botUserId: '222222222222222222',
      botName: 'Shop bot',
      allowedChannelIds: ['333333333333333333'],
      allowedUserIds: ['444444444444444444'],
      allowedUserNames: { '444444444444444444': 'Ana' },
      respondToMentions: false,
      respondToDms: true,
      model: 'ollama/qwen3:8b',
    });
    // The people and channels that were allowed are still allowed to chat, and to do nothing more.
    expect(s.integrations.discord).toMatchObject({ allowTools: false, userPolicies: {}, channelPolicies: {} });
    expect(s.integrations.discord.botId).toBeUndefined();
    expect(s.bots.map((b) => [b.id, b.name, b.skills])).toEqual([['assistant', 'Front desk', []], ['clerk', 'Clerk', []]]);
    expect(s.bots[1]?.delegateTo).toEqual(['assistant']);
    expect(s.connectors.map((c) => c.id)).toEqual(['books']);
    expect(s.agent).toMatchObject({ thinking: 'on', localProfile: 'auto' });
    expect(s.providers[0]).not.toHaveProperty('managed');
    expect(s.integrations.telegram.enabled).toBe(false);
    expect(s.integrations.slack.enabled).toBe(false);
    expect([s.runtime.enabled, s.search.providers, s.mcp.servers, s.groups, s.webhooks.enabled, s.traces.exportEnabled, s.browser.allowedHosts, s.plugins.trustedPublishers]).toEqual([false, [], [], [], false, false, [], []]);
  });

  it('is idempotent from every earlier version: the upgraded file parses to itself, and the migration changes nothing the second time', () => {
    const v1 = { version: 1, providers: [PROVIDER], roles: { main: 'ollama/qwen3:8b' }, ui: { sendKey: 'enter', autoScroll: true, simpleMode: true } };
    const v2 = { ...v1, version: 2, bots: [defaultBot()], limits: {} };
    for (const file of [v1, v2, v3()]) {
      const once = Settings.parse(file);
      expect(once.version, `from v${String(file.version)}`).toBe(SETTINGS_VERSION);
      const stored = JSON.parse(JSON.stringify(once)) as unknown;
      expect(Settings.parse(stored)).toEqual(once);
      // A file already at the current version is passed through untouched.
      expect(migrateSettings(stored)).toBe(stored);
      const migrated = migrateSettings(file) as Record<string, unknown>;
      expect(migrated.version).toBe(SETTINGS_VERSION);
      expect(migrateSettings(migrated)).toBe(migrated);
    }
  });

  it('migrates by the version field alone: no key of an earlier file is renamed, moved or dropped', () => {
    const before = v3();
    const after = migrateSettings(before) as Record<string, unknown>;
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    for (const key of Object.keys(before)) if (key !== 'version') expect(after[key], key).toEqual(before[key]);
  });

  it('still refuses a file from a version this build does not know', () => {
    expect(Settings.safeParse({ ...v3(), version: 9 }).success).toBe(false);
    expect(Settings.safeParse({ ...v3(), version: 4.5 }).success).toBe(false);
  });
});

describe('settings version 5: review, engines, workflows, desktop, voice, the relay and sign-ins', () => {
  const PROVIDER = { id: 'ollama', label: 'Ollama', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', local: true };
  const MAILBOX = { id: 'office', label: 'Office', provider: 'imap', address: 'office@example.com', imap: { host: 'imap.example.com', port: 993, security: 'tls', smtpHost: 'smtp.example.com', smtpPort: 465, smtpSecurity: 'tls', username: 'office@example.com' } };
  /** A complete file as version 4 of the app wrote it: bots, a mailbox, a connector that signs in, an add-on server and a search provider. */
  const v4 = (): Record<string, unknown> => {
    const full = JSON.parse(
      JSON.stringify(
        Settings.parse({
          providers: [PROVIDER],
          roles: { main: 'ollama/qwen3:8b' },
          bots: [{ ...defaultBot(), name: 'Front desk' }, { id: 'clerk', name: 'Clerk', delegateTo: ['assistant'], skills: [] }],
          mail: { mailboxes: [MAILBOX] },
          connectors: [
            {
              kind: 'http-api',
              id: 'shop',
              name: 'Shop',
              baseUrl: 'https://api.shop.example',
              auth: { type: 'oauth2', authorizationUrl: 'https://id.shop.example/auth', tokenUrl: 'https://id.shop.example/token', clientId: 'c-1', scopes: ['orders'] },
              operations: [{ name: 'add_order', description: '', method: 'POST', path: '/orders', access: 'write' }],
            },
          ],
          mcp: { servers: [{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: 'https://mcp.example/mcp', auth: 'bearer' } }] },
          browser: { allowedHosts: ['shop.example'], keepSignIns: true },
          agent: { thinking: 'on', localProfile: 'off' },
        }),
      ),
    ) as Record<string, unknown>;
    // Everything version 5 added is taken out again, so this is the file as version 4 left it.
    for (const key of ['engines', 'desktop', 'voice', 'relay', 'flows']) delete full[key];
    const integrations = { ...(full.integrations as Record<string, unknown>) };
    delete integrations.signIn;
    const bots = (full.bots as Record<string, unknown>[]).map(({ review: _review, allowRiskyCombination: _allow, ...bot }) => bot);
    const mail = full.mail as { mailboxes: Record<string, unknown>[] };
    const mailboxes = mail.mailboxes.map(({ folders: _folders, idle: _idle, ...mailbox }) => mailbox);
    const connectors = (full.connectors as { auth: Record<string, unknown>; operations: Record<string, unknown>[] }[]).map((connector) => {
      const { clientAuth: _clientAuth, ...auth } = connector.auth;
      return { ...connector, auth, operations: connector.operations.map(({ bodyEncoding: _bodyEncoding, ...operation }) => operation) };
    });
    const { ownBrowser: _ownBrowser, ...browser } = full.browser as Record<string, unknown>;
    return { ...full, version: 4, integrations, bots, mail: { ...mail, mailboxes }, connectors, browser, agent: { thinking: 'on', localProfile: 'off' } };
  };

  it('upgrades a version 4 file by defaults only: what it held is kept, and everything new starts off or empty', () => {
    const before = v4();
    expect(before.version).toBe(4);
    for (const gone of ['engines', 'desktop', 'voice', 'relay', 'flows']) expect(before).not.toHaveProperty(gone);
    const s = Settings.parse(before);
    expect(s.version).toBe(SETTINGS_VERSION);
    // Nothing the earlier version stored is reinterpreted.
    expect(s.bots.map((b) => [b.id, b.name, b.delegateTo])).toEqual([['assistant', 'Front desk', []], ['clerk', 'Clerk', ['assistant']]]);
    expect(s.browser).toEqual({ allowedHosts: ['shop.example'], keepSignIns: true, ownBrowser: { enabled: false } });
    expect(s.agent).toEqual({ thinking: 'on', localProfile: 'off', executionBackend: 'local', presummary: false, learnedTimeouts: true });
    expect(s.mcp.servers[0]?.transport).toEqual({ kind: 'http', url: 'https://mcp.example/mcp', auth: 'bearer' });
    expect(s.mcp.clientMetadataUrl).toBeUndefined();
    // No bot is reviewed and none has the owner's yes to a risky combination.
    expect(s.bots.map((b) => [b.review, b.allowRiskyCombination])).toEqual([['off', false], ['off', false]]);
    // A mailbox keeps only its inbox, and waits on the server for news where the server offers that.
    expect(s.mail.mailboxes[0]).toMatchObject({ folders: [], idle: true });
    // A connector's actions send JSON as before, and its sign-in is still a public client.
    const shop = s.connectors[0];
    expect(shop?.kind === 'http-api' && shop.auth).toMatchObject({ type: 'oauth2', clientAuth: 'none' });
    expect(shop?.kind === 'http-api' && shop.operations[0]?.bodyEncoding).toBe('json');
    // Every new section is off, with no address and no program in it.
    expect(s.engines).toEqual({ entries: {}, requireReview: true });
    expect(s.desktop).toEqual({ enabled: false, apps: [] });
    expect(s.voice).toEqual({ enabled: false, stt: { flavor: 'auto' }, tts: { flavor: 'auto' }, computerVoice: { rate: 1 }, readReplies: false, pushToTalkKey: 'F9', quickEntry: { enabled: false, accelerator: 'Alt+Space' } });
    expect(s.relay).toEqual({ enabled: false, features: { push: false, mailPush: false, inboundWebhooks: false, remoteApprovals: false } });
    expect(s.flows).toEqual([]);
    expect(s.integrations.signIn).toEqual({ chatgpt: { enabled: false, adapter: 'openai-responses', scopes: [] } });
    expect(s.providers[0]).not.toHaveProperty('signIn');
  });

  it('migrates by the version field alone, is idempotent, and still refuses a newer file', () => {
    const before = v4();
    const after = migrateSettings(before) as Record<string, unknown>;
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    for (const key of Object.keys(before)) if (key !== 'version') expect(after[key], key).toEqual(before[key]);
    expect(after.version).toBe(SETTINGS_VERSION);
    expect(migrateSettings(after)).toBe(after);
    const once = Settings.parse(before);
    const stored = JSON.parse(JSON.stringify(once)) as unknown;
    expect(Settings.parse(stored)).toEqual(once);
    expect(migrateSettings(stored)).toBe(stored);
    expect(Settings.safeParse({ ...before, version: 9 }).success).toBe(false);
  });
});
