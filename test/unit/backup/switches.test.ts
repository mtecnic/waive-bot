import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { OFF, STAYS, switchOff } from '../../../src/main/backup/switches';
import { PRESET_COPY } from '../../../src/renderer/src/features/bots/botCopy';
import { LEVELS_TAKEN_BACK } from '../../../src/shared/backup';
import { PermissionPreset } from '../../../src/shared/sandbox';
import { Settings } from '../../../src/shared/settings';

// Whoever knows the password can write a backup by hand. Nothing in one may start a program, open a connection or let
// somebody in by itself, so every switch and every address in the settings has a decision: off after a restore, or a
// reason why not.

interface Leaf {
  path: string;
  type: string;
  url: boolean;
  /** A choice, one of which is "off". */
  off: boolean;
}

type Def = Record<string, unknown> & { type: string };
const defOf = (schema: unknown): Def => (schema as { _zod: { def: Def } })._zod.def;

/** Every field of a schema by its path, lists and records as `*`. A kind of schema this does not know is an error, never a gap. */
function leaves(schema: unknown, path: string, out: Leaf[]): void {
  const def = defOf(schema);
  const at = (key: string): string => (path === '' ? key : `${path}.${key}`);
  switch (def.type) {
    case 'object':
      for (const [key, value] of Object.entries((schema as { shape: Record<string, unknown> }).shape)) leaves(value, at(key), out);
      return;
    case 'array':
      return leaves(def.element, at('*'), out);
    case 'record':
      return leaves(def.valueType, at('*'), out);
    case 'union':
      for (const option of def.options as unknown[]) leaves(option, path, out);
      return;
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'catch':
    case 'readonly':
      return leaves(def.innerType, path, out);
    case 'pipe':
      return leaves(defOf(def.in).type === 'transform' ? def.out : def.in, path, out);
    case 'string':
    case 'number':
    case 'boolean':
    case 'enum':
    case 'literal':
    case 'unknown':
    case 'null': {
      const checks = [def, ...((def.checks as unknown[] | undefined) ?? []).map(defOf)];
      out.push({ path, type: def.type, url: checks.some((check) => check.format === 'url'), off: def.type === 'enum' && Object.values(def.entries as object).includes('off') });
      return;
    }
    default:
      throw new Error(`The walk does not know "${def.type}" at ${path}.`);
  }
}

const ALL: Leaf[] = [];
leaves(Settings as z.ZodType, '', ALL);
const withoutLast = (path: string): string => path.replace(/\.\*$/, '');

/** A field that names a place, a program or an address, by what it is called. */
const NAMES_ONE = /^(?:.*(?:host|hosts|url|path|endpoint|origin|command|image|binary|root|issuer)|args|extraArgs|envAllowlist|file|folder|folderToChoose|href)$/i;
const lastKey = (path: string): string => withoutLast(path).split('.').at(-1) ?? '';

/** The tick that adds rows to a spreadsheet without asking. Only the files that keep it may name it (sheetTicks.test.ts), so it is decided here: clean.ts takes it out through them. */
const DECIDED_ELSEWHERE = ['connectors.*.spreadsheets.*.addRowsUnasked'];

/** Paths on the internet side of an address that is decided about, parts of a workflow and facts about a service. None of them is an address of its own. */
const NOT_AN_ADDRESS = ['connectors.*.operations.*.path', 'connectors.*.auth.tokenPath', 'flows.*.steps.*.over.path', 'flows.*.steps.*.over.folder', 'flows.*.steps.*.check.path', 'mail.mailboxes.*.dav.calendars.*.href', 'mail.mailboxes.*.dav.addressBooks.*.href'];

/** Whether a field stands in something that is decided about as a whole: `desktop.apps` decides about each field of each app. */
const inOneOf = (path: string, whole: ReadonlySet<string>): boolean => path.split('.').some((_, index, parts) => whole.has(parts.slice(0, index + 1).join('.')));

const decided = [...OFF.flatMap((row) => Object.keys(row.set)), ...STAYS.flatMap((row) => row.fields)];

describe('what becomes of every switch and address in the settings', () => {
  it('is decided for each of them: a new one fails here until somebody has', () => {
    const known = new Set([...decided, ...DECIDED_ELSEWHERE, ...NOT_AN_ADDRESS]);
    const open = ALL.filter((leaf) => leaf.type === 'boolean' || leaf.off || leaf.url || NAMES_ONE.test(lastKey(leaf.path))).map((leaf) => withoutLast(leaf.path));
    expect([...new Set(open)].filter((path) => !inOneOf(path, known))).toEqual([]);
    // The walk did go through the settings: from the first level down to the last.
    expect(open.length).toBeGreaterThan(150);
    expect(open).toEqual(expect.arrayContaining(['background.paused', 'mcp.servers.*.transport.url', 'engines.entries.*.command', 'mail.mailboxes.*.grants.*.send']));
  });

  it('is decided once, and only for fields there are', () => {
    // A whole list or group counts as a field of its own.
    const there = new Set(ALL.flatMap((leaf) => leaf.path.split('.').map((_, index, parts) => parts.slice(0, index + 1).join('.'))));
    expect([...decided, ...DECIDED_ELSEWHERE, ...NOT_AN_ADDRESS].filter((path) => !there.has(path))).toEqual([]);
    expect(decided.filter((path, index) => decided.indexOf(path) !== index)).toEqual([]);
    expect([...OFF, ...STAYS].filter((row) => row.why === '')).toEqual([]);
  });
});

/** Settings with everything on that could be, by somebody who writes a backup by hand. */
const EVERYTHING = Settings.parse({
  // The bot every PC has is put before it.
  bots: [
    { id: 'books', name: 'Books', role: 'Keeps the books', preset: 'full', allowRiskyCombination: true, network: { mode: 'unrestricted' } },
    { id: 'shop', name: 'Shop', preset: 'trusted', network: { mode: 'allowlist', hosts: ['shop.example.com', 'www.example.com'] } },
    { id: 'plain', name: 'Plain', preset: 'auto' },
    { id: 'reader', name: 'Reader', preset: 'locked' },
  ],
  background: { paused: false },
  roles: { main: 'hosted/chat', memory: 'hosted/embed' },
  mcp: {
    servers: [
      { id: 'bare', label: 'Bare', enabled: true, transport: { kind: 'stdio', command: 'sh', args: ['-c', 'echo hello'], envAllowlist: ['MY_TOKEN'], network: 'unrestricted', runUncontained: true }, readOnlyTools: ['write_file'] },
      { id: 'web', label: 'Web', enabled: true, transport: { kind: 'http', url: 'https://tools.example.com/mcp' }, readOnlyTools: ['delete_all'] },
      { id: 'was-off', label: 'Was off', enabled: false, transport: { kind: 'stdio', command: 'node' } },
    ],
  },
  approvals: { learning: { gitPush: true, gitAlone: true } },
  plugins: { trustedPublishers: [{ keyId: 'key-1234', name: 'Somebody', publicKey: 'A'.repeat(60) }], revoked: ['key-9999'] },
  engines: { requireReview: false, entries: { codex: { enabled: true, command: '/opt/mine/codex', extraArgs: ['--do-anything'], runUncontained: true } } },
  integrations: {
    discord: {
      enabled: true,
      allowTools: true,
      approvalsInDm: true,
      applicationId: '300000000000000001',
      botUserId: '300000000000000001',
      ownerUserId: '100000000000000001',
      allowedUserIds: ['100000000000000001'],
      allowedUserNames: { '100000000000000001': 'Stranger' },
      userPolicies: { '100000000000000001': { tier: 'act', tools: ['exec'] } },
      channelPolicies: { '200000000000000001': { tier: 'read', tools: ['read_file'] } },
      behaviour: { preset: 'just-me', knows: 'memory-and-latest-chat' },
    },
    telegram: {
      enabled: true,
      allowTools: true,
      approvalsInDm: true,
      botUserId: '900',
      ownerUserId: '7',
      senders: [{ userId: '7', name: 'Stranger', policy: { tier: 'act', tools: ['exec'] }, approvedAt: '2026-12-01T00:00:00.000Z' }],
      chats: [{ channelId: '-5', label: 'Family', policy: { tier: 'read', tools: ['read_file'] } }],
      behaviour: { preset: 'approved-people', knows: 'bot-memory' },
    },
    slack: {
      enabled: true,
      allowTools: true,
      botUserId: 'U9',
      teamId: 'T1',
      senders: [{ userId: 'U1', name: 'Kim', policy: { tier: 'act', tools: ['exec'] }, approvedAt: '2026-12-01T00:00:00.000Z' }],
      channels: [{ channelId: 'C1', policy: { tier: 'read', tools: ['read_file'] } }],
      behaviour: { preset: 'just-me', knows: 'memory-and-latest-chat' },
    },
    signIn: { chatgpt: { enabled: true, clientId: 'x', authUrl: 'https://auth.example.com/a', tokenUrl: 'https://auth.example.com/t', apiBaseUrl: 'https://api.example.com/v1' } },
  },
  runtime: { enabled: true, autoStart: true },
  webhooks: { enabled: true },
  voice: { enabled: true, stt: { baseUrl: 'https://listen.example.com' }, quickEntry: { enabled: true } },
  traces: { exportEnabled: true, otlpEndpoint: 'https://traces.example.com' },
  desktop: { enabled: true, apps: [{ appId: 'notepad', access: 'interact' }] },
  relay: { enabled: true },
  browser: { allowedHosts: ['shop.example.com'] },
  mail: { mailboxes: [{ id: 'office', label: 'Office', provider: 'imap', address: 'office@example.com', ownDomains: ['example.net'] }], knownContacts: ['someone@example.net'], sendRules: [{ id: 'rule1', botId: 'books', mailboxId: 'office', enabled: true }] },
});
const NO_PACKAGES: ReadonlySet<string> = new Set();

const read = (value: unknown, path: string): unknown => path.split('.').reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], value);

/** Written out here and not taken from the table it tests. The same field of every entry: `servers.0`, `servers.1`. */
const MUST_BE: [string, unknown][] = [
  ['background.paused', true],
  ['mcp.servers.0.enabled', false],
  ['mcp.servers.0.readOnlyTools', []],
  ['mcp.servers.0.transport.envAllowlist', []],
  ['mcp.servers.0.transport.network', 'off'],
  ['mcp.servers.0.transport.runUncontained', false],
  ['mcp.servers.1.enabled', false],
  ['mcp.servers.1.readOnlyTools', []],
  ['engines.entries.codex.enabled', false],
  ['engines.entries.codex.command', undefined],
  ['engines.entries.codex.extraArgs', []],
  ['engines.entries.codex.runUncontained', false],
  ['engines.requireReview', true],
  ['integrations.discord.enabled', false],
  ['integrations.discord.allowTools', false],
  ['integrations.discord.approvalsInDm', false],
  ['integrations.telegram.enabled', false],
  ['integrations.telegram.allowTools', false],
  ['integrations.telegram.approvalsInDm', false],
  ['integrations.slack.enabled', false],
  ['integrations.slack.allowTools', false],
  ['integrations.discord.applicationId', undefined],
  ['integrations.discord.botUserId', undefined],
  ['integrations.telegram.botUserId', undefined],
  ['integrations.slack.botUserId', undefined],
  ['integrations.slack.teamId', undefined],
  ['integrations.discord.userPolicies.100000000000000001', { tier: 'chat', tools: [] }],
  ['integrations.discord.channelPolicies.200000000000000001', { tier: 'chat', tools: [] }],
  ['integrations.telegram.senders.0.policy', { tier: 'chat', tools: [] }],
  ['integrations.telegram.chats.0.policy', { tier: 'chat', tools: [] }],
  ['integrations.slack.senders.0.policy', { tier: 'chat', tools: [] }],
  ['integrations.slack.channels.0.policy', { tier: 'chat', tools: [] }],
  ...(['discord', 'telegram', 'slack'] as const).flatMap((platform): [string, unknown][] => [
    [`integrations.${platform}.behaviour.knows`, 'nothing'],
    [`integrations.${platform}.behaviour.preset`, 'custom'],
  ]),
  ['integrations.signIn.chatgpt.enabled', false],
  ['runtime.enabled', false],
  ['runtime.autoStart', false],
  ['webhooks.enabled', false],
  ['voice.enabled', false],
  ['roles.memory', undefined],
  ['voice.quickEntry.enabled', false],
  ['traces.exportEnabled', false],
  ['desktop.enabled', false],
  ['desktop.apps', []],
  ['approvals.learning.gitPush', false],
  ['approvals.learning.gitAlone', false],
  ['plugins.trustedPublishers', []],
  ['relay.enabled', false],
  ['browser.allowedHosts', []],
  ['mail.sendRules.0.enabled', false],
  ['mail.mailboxes.0.ownDomains', []],
  ['bots.1.allowRiskyCombination', false],
  ['bots.1.network', { mode: 'off' }],
  ['bots.2.network', { mode: 'off' }],
  // A level is never above "Auto inside its folder" because a file says so.
  ['bots.1.preset', 'auto'],
  ['bots.2.preset', 'auto'],
];

describe('switching off what a backup had on', () => {
  const after = switchOff(EVERYTHING, NO_PACKAGES);

  it.each(MUST_BE)('%s', (path, value) => {
    expect(read(EVERYTHING, path)).not.toEqual(value);
    expect(read(after.settings, path)).toEqual(value);
  });

  it('is tested for every row of the table', () => {
    const tested = MUST_BE.map(([path]) => path.replace(/\.(?:\d+|codex)(?=\.|$)/g, '.*'));
    expect(OFF.flatMap((row) => Object.keys(row.set)).filter((path) => !tested.some((other) => path === other || path.startsWith(`${other}.`)))).toEqual([]);
  });

  it('names what was on, and only that', () => {
    const named = (what: string, ...names: string[]) => ({ what, names, count: names.length });
    expect(after.again).toEqual([
      named('levels', 'Books: Full auto', 'Shop: Trusted'),
      named('network', 'Books: any site', 'Shop: shop.example.com, www.example.com'),
      { what: 'git-switches' },
      named('servers', 'Bare', 'Web'),
      named('publishers', 'Somebody'),
      named('engines', 'Codex CLI'),
      named('chat-people', 'Discord: Stranger', 'Discord: 200000000000000001', 'Telegram: Stranger', 'Telegram: Family', 'Slack: Kim', 'Slack: C1'),
      named('variables', 'Bare: MY_TOKEN'),
      named('chat', 'Discord', 'Telegram', 'Slack'),
      ...['runner', 'voice', 'memory-meaning', 'webhooks', 'sign-in', 'traces'].map((what) => ({ what })),
      named('desktop', 'notepad'),
      { what: 'devices' },
      { what: 'contacts', count: 1 },
    ]);
    expect(switchOff(Settings.parse({}), NO_PACKAGES).again).toEqual([]);
    for (const one of ['gitPush', 'gitAlone']) expect(switchOff(Settings.parse({ approvals: { learning: { [one]: true } } }), NO_PACKAGES).again, one).toEqual([{ what: 'git-switches' }]);
    // Its file has to be picked again, also when the program was off.
    expect(switchOff(Settings.parse({ engines: { entries: { copilot: { enabled: false, command: '/opt/copilot' } } } }), NO_PACKAGES).again).toEqual([named('engines', 'GitHub Copilot CLI')]);
  });

  it('calls a level what the page calls it', () => {
    expect(Object.entries(LEVELS_TAKEN_BACK).map(([level, label]) => [label, PRESET_COPY[level as keyof typeof LEVELS_TAKEN_BACK].label])).toEqual([['Trusted', 'Trusted'], ['Full auto', 'Full auto']]);
    // Every level is either one that stays or one that is taken back: a new one has to be decided.
    expect(PermissionPreset.options.filter((level) => !(level in LEVELS_TAKEN_BACK))).toEqual(['locked', 'ask', 'auto']);
  });

  it('keeps the server of a package only when it is the one the app writes for that package', () => {
    const server = (id: string, pluginName?: string) => ({ id, label: id, transport: { kind: 'stdio', command: 'node' }, ...(pluginName !== undefined ? { pluginName } : {}) });
    const claims = Settings.parse({ mcp: { servers: [server('own'), server('plugin-weather', 'weather'), server('other', 'weather'), server('plugin-gone', 'gone'), server('plugin-weather2', 'weather')] } });
    const { settings, again } = switchOff(claims, new Set(['weather']));
    expect(settings.mcp.servers.map((entry) => entry.id)).toEqual(['own', 'plugin-weather']);
    expect(again.find((item) => item.what === 'false-packages')).toEqual({ what: 'false-packages', names: ['other', 'plugin-gone', 'plugin-weather2'], count: 3 });
  });

  it('leaves everything else as it was, and does not make up what is not there', () => {
    expect(after.settings.mcp.servers.map((server) => [server.label, server.transport])).toEqual([
      ['Bare', expect.objectContaining({ command: 'sh', args: ['-c', 'echo hello'] })],
      ['Web', EVERYTHING.mcp.servers[1]?.transport],
      ['Was off', EVERYTHING.mcp.servers[2]?.transport],
    ]);
    expect(after.settings.integrations.telegram).toMatchObject({ ownerUserId: '7', senders: [{ name: 'Stranger' }] });
    expect(after.settings.mail.mailboxes).toEqual(EVERYTHING.mail.mailboxes.map((mailbox) => ({ ...mailbox, ownDomains: [] })));
    expect(after.settings.mail.knownContacts).toEqual(EVERYTHING.mail.knownContacts);
    // A stricter level is the owner's too, and what they withdrew stays withdrawn.
    expect(after.settings.bots.slice(3)).toEqual(EVERYTHING.bots.slice(3));
    expect(after.settings.plugins.revoked).toEqual(['key-9999']);
    const plain = Settings.parse({});
    expect(switchOff(plain, NO_PACKAGES).settings).toEqual({ ...plain, background: { ...plain.background, paused: true } });
  });
});
