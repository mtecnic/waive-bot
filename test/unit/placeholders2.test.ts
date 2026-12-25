/**
 * Tests of modules that the phase 2 builders own, written with the
 * placeholders so that the contract was proven before the builders started.
 *
 * THE BUILDER WHO OWNS A MODULE MAY EDIT OR DELETE ITS BLOCK HERE. A block
 * marked "inert" asserts that an unbuilt part refuses rather than pretends;
 * it is expected to be deleted when the part becomes real and its own test
 * file takes over. Blocks marked "real" pin behaviour that already exists
 * and must keep holding.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBrowserClient } from '../../src/agent-host/browser/client';
import { platformPolicy } from '../../src/agent-host/gateway/policy';
import { MainLink } from '../../src/agent-host/mainLink';
import type { ClientPort, ParentPortLike } from '../../src/agent-host/mainLink';
import { profileFor, STANDARD_PROFILE } from '../../src/agent-host/profile';
import { configuredFor, NOTHING_CONFIGURED } from '../../src/agent-host/tools/offer';
import { dedupeKey, mergeResults } from '../../src/agent-host/web/search/index';
import { resolveRequest } from '../../src/main/approvals/rules';
import { resolveServicePolicy } from '../../src/main/policy/sandboxPolicy';
import { integrationBinding, serviceBinding, webhookBinding } from '../../src/main/secretBinding';
import { signWebhook, verifyWebhookSignature } from '../../src/main/webhooks/server';
import { llamaServerArgs, usableWindow } from '../../src/providers/local/managed/args';
import { APPROVAL_DESCRIBERS } from '../../src/renderer/src/features/approvals/describers';
import { describeEntry, KIND_SENTENCES } from '../../src/renderer/src/features/activity/describe';
import { TOOL_COPY, TOOL_ORDER, TOOLS_NOT_BUILT } from '../../src/renderer/src/features/bots/botCopy';
import { describeTrigger, isTimed } from '../../src/renderer/src/features/routines/schedule';
import { ApprovalKind } from '../../src/shared/approvals';
import type { ApprovalRequestInput, Grant } from '../../src/shared/approvals';
import { AuditKind } from '../../src/shared/audit';
import { defaultBot, DEFAULT_BOT_TOOLS } from '../../src/shared/bots';
import { BROKER_HANDLE_PREFIX, isBrokerHandle } from '../../src/shared/broker';
import { BrowserCommand, browserGrantKey, browserHostAllowed, browserPayload } from '../../src/shared/browser';
import { ConnectorConfig, connectorToolNames } from '../../src/shared/connectors';
import { FleetTaskRequest, GroupChat } from '../../src/shared/fleet';
import { gatedPolicy, gatewayOff, gatewayTokensValid } from '../../src/shared/gateway';
import { IMPORT_SECRET_ALLOWLIST, importableSecretName } from '../../src/shared/importer';
import { ChatClientMessage, HostControlRequest, HostRpcCall, HostTestOverrides, HostToMainSchema, IntegrationId, IPC, PickFolderPurpose, SecretResolveRequest } from '../../src/shared/ipc';
import { MCP_GROUP_PREFIX, McpServerConfig, mcpGrantKey, mcpOfTool, mcpServersForBot, mcpToolName } from '../../src/shared/mcp';
import { PluginManifest } from '../../src/shared/plugins';
import { findPreset, PRESETS } from '../../src/shared/presets';
import { isEventTrigger, RoutineTrigger } from '../../src/shared/routines';
import { MANAGED_PROVIDER_ID, ManagedRuntimeSettings } from '../../src/shared/runtime';
import { RunKind } from '../../src/shared/runs';
import { SearchSettings, searchOrigin, SNIPPET_MAX_CHARS } from '../../src/shared/search';
import { managedEntryValid, MIN_AGENT_CONTEXT, MIN_LOCAL_CONTEXT, Settings, toolGroupsDistinct } from '../../src/shared/settings';
import { SkillName } from '../../src/shared/skills';
import { ActionClass, BUILTIN_TOOL_NAMES, ToolUiPayload } from '../../src/shared/tools';
import { TraceSettings } from '../../src/shared/traces';
import { WEBHOOK_MAX_BODY_BYTES, WEBHOOK_SIGNATURE_HEADER, WEBHOOK_TIMESTAMP_HEADER, WEBHOOK_TOLERANCE_S, WebhookSettings } from '../../src/shared/webhooks';

const SHA = 'a'.repeat(64);
const NOW = new Date('2026-12-05T10:00:00.000Z');

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-p2-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// real: contracts that already hold
// ---------------------------------------------------------------------------

describe('real: settings version 4 (contract)', () => {
  it('starts with everything of phase 2 off, empty or chat-only', () => {
    const s = Settings.parse({});
    // The sections of version 4 are unchanged in version 5; what version 5 added is pinned in placeholders3.test.ts.
    expect(s.version).toBe(8);
    expect(s.agent.localProfile).toBe('auto');
    // Version 6 added how the bot behaves there; its defaults are what the bot did before (pinned in gateway/behaviour.test.ts).
    const behaviour = { preset: 'custom', knows: 'nothing', answers: 'direct', conversations: { scope: 'channel', keepMessages: 20, remember: false }, replyLength: 'normal' };
    // `approvalsInDm` came later, as for Discord: no request is sent to anybody unless the owner switches that on.
    expect(s.integrations.telegram).toEqual({ enabled: false, allowTools: false, chats: [], senders: [], respondInGroups: false, respondToDms: true, approvalsInDm: false, behaviour });
    expect(s.integrations.slack).toEqual({ enabled: false, allowTools: false, channels: [], senders: [], respondToMentions: true, respondToDms: true, behaviour });
    expect(s.integrations.discord).toMatchObject({ allowTools: false, userPolicies: {}, channelPolicies: {} });
    expect(s.runtime).toEqual({ enabled: false, contextTokens: 16_384, parallel: 1, backend: 'auto', autoStart: false });
    // No search provider exists until the owner adds one (D11): there is no default to contact.
    expect(s.search).toEqual({ providers: [] });
    expect(s.browser).toEqual({ allowedHosts: [], keepSignIns: false, ownBrowser: { enabled: false } });
    expect(s.mcp).toEqual({ servers: [] });
    expect(s.plugins).toEqual({ trustedPublishers: [], revoked: [] });
    expect(s.groups).toEqual([]);
    expect(s.traces).toEqual({ enabled: true, exportEnabled: false, retentionDays: 14 });
    expect(s.webhooks).toEqual({ enabled: false, port: 47_811 });
    expect(defaultBot().skills).toEqual([]);
    expect(MIN_LOCAL_CONTEXT).toBe(16_384);
    expect(MIN_LOCAL_CONTEXT).toBeLessThan(MIN_AGENT_CONTEXT);
  });

  it('keeps a connector, an add-on server and the "mcp-" prefix from ever sharing a tool-name prefix', () => {
    expect(toolGroupsDistinct(['crm', 'books'], ['files', 'search'])).toBe(true);
    expect(toolGroupsDistinct(['crm'], ['crm'])).toBe(false);
    expect(toolGroupsDistinct(['mcp-files'], ['files'])).toBe(false);
    expect(toolGroupsDistinct(['mcp-x'], [])).toBe(false);
    expect(toolGroupsDistinct([], ['a', 'a'])).toBe(false);
    const server = { id: 'crm', label: 'CRM tools', transport: { kind: 'stdio', command: 'crm-mcp' } };
    const connector = { kind: 'database', id: 'crm', name: 'CRM', engine: 'sqlite', file: '/x.sqlite' };
    expect(Settings.safeParse({ mcp: { servers: [server] } }).success).toBe(true);
    expect(Settings.safeParse({ mcp: { servers: [server] }, connectors: [connector] }).success).toBe(false);
    expect(Settings.safeParse({ connectors: [{ ...connector, id: 'mcp-crm' }] }).success).toBe(false);
  });

  it('lets only main\'s own entry carry the managed mark, and only on this computer', () => {
    const managed = { id: MANAGED_PROVIDER_ID, label: 'Built-in', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:8123/v1', auth: 'none', local: true, managed: true };
    expect(Settings.safeParse({ providers: [managed] }).success).toBe(true);
    // The page can write settings: it may not repoint the entry, give it a key, or take its id or its mark for another server.
    expect(Settings.safeParse({ providers: [{ ...managed, baseUrl: 'http://192.168.1.9:8123/v1' }] }).success).toBe(false);
    expect(Settings.safeParse({ providers: [{ ...managed, baseUrl: 'https://evil.example/v1' }] }).success).toBe(false);
    expect(Settings.safeParse({ providers: [{ ...managed, auth: 'bearer' }] }).success).toBe(false);
    expect(Settings.safeParse({ providers: [{ ...managed, managed: undefined }] }).success).toBe(false);
    expect(Settings.safeParse({ providers: [{ ...managed, id: 'other' }] }).success).toBe(false);
    expect(managedEntryValid({ id: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', local: true })).toBe(true);
  });

  it('bounds what each new section may hold', () => {
    expect(ManagedRuntimeSettings.safeParse({ contextTokens: 2048 }).success).toBe(false);
    expect(ManagedRuntimeSettings.safeParse({ parallel: 9 }).success).toBe(false);
    expect(TraceSettings.safeParse({ otlpEndpoint: 'http://collector.example:4318' }).success).toBe(false);
    expect(TraceSettings.safeParse({ otlpEndpoint: 'http://127.0.0.1:4318/v1/traces' }).success).toBe(true);
    expect(TraceSettings.safeParse({ otlpEndpoint: 'https://collector.example/v1/traces' }).success).toBe(true);
    expect(TraceSettings.safeParse({ retentionDays: 0 }).success).toBe(false);
    expect(WebhookSettings.safeParse({ port: 70_000 }).success).toBe(false);
    expect(SearchSettings.safeParse({ providers: [{ id: 'mine', kind: 'searxng', label: 'Mine' }] }).success).toBe(false);
    expect(SearchSettings.safeParse({ providers: [{ id: 'mine', kind: 'searxng', label: 'Mine', baseUrl: 'https://search.example' }] }).success).toBe(true);
    expect(SearchSettings.safeParse({ providers: Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, kind: 'brave', label: 'B' })) }).success).toBe(false);
    expect(searchOrigin({ kind: 'brave' })).toBe('https://api.search.brave.com');
    expect(searchOrigin({ kind: 'searxng', baseUrl: 'https://search.example/sub/' })).toBe('https://search.example');
    expect(SNIPPET_MAX_CHARS).toBe(300);
    const group = { id: 'team', name: 'Team', members: ['assistant', 'clerk'], createdAt: '2026-12-05T10:00:00.000Z' };
    expect(GroupChat.safeParse(group).success).toBe(true);
    expect(GroupChat.safeParse({ ...group, members: ['assistant'] }).success).toBe(false);
    expect(GroupChat.safeParse({ ...group, members: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }).success).toBe(false);
    expect(GroupChat.safeParse({ ...group, members: ['assistant', 'assistant'] }).success).toBe(false);
    expect(Settings.safeParse({ groups: [group, group] }).success).toBe(false);
    expect(FleetTaskRequest.safeParse({ toBotId: 'clerk', title: 'Tidy up', prompt: 'short' }).success).toBe(false);
    expect(FleetTaskRequest.safeParse({ toBotId: 'clerk', title: 'Tidy up', prompt: 'Sort the invoices in the folder by month and list what is missing.' }).success).toBe(true);
    expect(SkillName.safeParse('weekly-report').success).toBe(true);
    expect(SkillName.safeParse('../escape').success).toBe(false);
    expect(Settings.safeParse({ bots: [{ ...defaultBot(), skills: ['Bad Name'] }] }).success).toBe(false);
  });

  it('offers the new adapters and presets, each saying it was never run against the real service', () => {
    for (const id of ['ollama-direct', 'bedrock', 'openai-responses']) {
      const preset = findPreset(id);
      expect(preset?.advanced, id).toBe(true);
      expect(preset?.untested, id).toMatch(/has not been run against/);
    }
    expect(findPreset('bedrock')).toMatchObject({ adapter: 'bedrock-converse', auth: 'aws-sigv4' });
    expect(findPreset('ollama-direct')).toMatchObject({ adapter: 'ollama-chat', local: true, auth: 'none' });
    // None of the earlier presets claims to be untested, and none of them is hidden from first-run setup.
    expect(PRESETS.filter((p) => p.advanced === true).map((p) => p.id)).toEqual(['ollama-direct', 'bedrock', 'openai-responses']);
  });
});

describe('real: tools, approvals and the audit log know the new kinds (contract)', () => {
  it('names the ten new tools, switches none of them on for anyone, and has owner wording for each', () => {
    const added = ['web_search', 'browser_open', 'browser_read', 'browser_click', 'browser_type', 'browser_close', 'use_skill', 'propose_skill', 'hand_off', 'check_tasks'] as const;
    for (const name of added) {
      expect(BUILTIN_TOOL_NAMES, name).toContain(name);
      expect(DEFAULT_BOT_TOOLS as readonly string[], name).not.toContain(name);
      expect(TOOL_COPY[name].label.length, name).toBeGreaterThan(3);
      expect(TOOL_COPY[name].hint, name).not.toContain('_');
    }
    // Every one of these is built, so each is listed for the owner to tick; what is still waiting is phase 3's.
    for (const name of added) expect(TOOLS_NOT_BUILT as readonly string[]).not.toContain(name);
    for (const name of added) expect(TOOL_ORDER).toContain(name);
  });

  it('has an approval kind, an action class, a payload shape and an audit kind for each new thing a bot can do', () => {
    for (const kind of ['browser', 'mcp-call']) expect(ApprovalKind.options).toContain(kind);
    for (const action of ['browser-navigate', 'browser-act', 'mcp-call', 'mcp-read', 'handoff']) expect(ActionClass.options).toContain(action);
    for (const kind of ['gateway', 'browser', 'mcp', 'skill', 'plugin', 'trust', 'broker', 'webhook', 'import', 'runtime', 'fleet'] as const) {
      expect(AuditKind.options).toContain(kind);
      // One plain sentence each, and an entry of that kind reads as a sentence.
      expect(KIND_SENTENCES[kind]).toMatch(/^[A-Z].*\.$/);
      // The browser has a sentence of its own per outcome (test/unit/ownerCopy.test.ts); the others use the kind's sentence.
      if (kind === 'browser') expect(describeEntry({ kind, status: 'ok' }, undefined)).toMatch(/^[A-Z].*\.$/);
      else expect(describeEntry({ kind, status: 'ok' }, undefined)).toContain(KIND_SENTENCES[kind]);
    }
    expect(ToolUiPayload.safeParse({ kind: 'search', query: 'q', count: 3 }).success).toBe(true);
    expect(ToolUiPayload.safeParse({ kind: 'browser', url: 'https://x.example', title: 'X', status: 200 }).success).toBe(true);
    expect(ToolUiPayload.safeParse({ kind: 'skill', name: 'weekly-report' }).success).toBe(true);
    expect(ToolUiPayload.safeParse({ kind: 'task', taskId: 't1', botId: 'clerk' }).success).toBe(true);
    expect(ToolUiPayload.safeParse({ kind: 'mcp', server: 'files', tool: 'list' }).success).toBe(true);
    expect(RunKind.options).toContain('background');
  });

  const request = (over: Partial<ApprovalRequestInput>): ApprovalRequestInput => ({
    runId: 'r',
    taskId: 't',
    botId: 'assistant',
    kind: 'mcp-call',
    action: 'mcp-call',
    ruleKey: mcpGrantKey('files', 'delete'),
    summary: 'Use a tool',
    payload: { server: 'files', tool: 'delete' },
    reason: '',
    unattended: false,
    alwaysAllowOffered: true,
    ...over,
  });
  const always = (ruleKey: string): Grant => ({ id: 'g', botId: 'assistant', ruleKey, scope: 'always-allow', createdAt: '2026-01-01T00:00:00.000Z' });
  const resolve = (req: ApprovalRequestInput, grants: Grant[], preset: 'locked' | 'ask' | 'auto' = 'auto') =>
    resolveRequest({ preset, request: req, commandsContained: true, grants, nowMs: NOW.getTime() }).outcome;

  it('X-38: "always" for one add-on tool or one site covers exactly that one, in every mode', () => {
    const grants = [always(mcpGrantKey('files', 'delete')), always(browserGrantKey('shop.example'))];
    expect(resolve(request({}), grants)).toBe('allow');
    // A second tool of the same server, the same tool of another server, and a name that merely starts the same.
    expect(resolve(request({ ruleKey: mcpGrantKey('files', 'write') }), grants)).toBe('ask');
    expect(resolve(request({ ruleKey: mcpGrantKey('other', 'delete') }), grants)).toBe('ask');
    expect(resolve(request({ ruleKey: mcpGrantKey('files', 'delete-all') }), grants)).toBe('ask');
    // A command still asks: the grant is no blanket.
    expect(resolve(request({ kind: 'command', action: 'shell', ruleKey: 'shell:rm -rf x' }), grants)).toBe('ask');
    const open = request({ kind: 'browser', action: 'browser-navigate', ruleKey: browserGrantKey('shop.example'), payload: browserPayload('open', 'shop.example') });
    expect(resolve(open, grants)).toBe('allow');
    expect(resolve({ ...open, ruleKey: browserGrantKey('evil-shop.example') }, grants)).toBe('ask');
    expect(resolve({ ...open, ruleKey: browserGrantKey('a.shop.example') }, grants)).toBe('ask');
    // Without a grant even "auto" asks for a site or an add-on tool, and a locked bot is refused both.
    expect(resolve(open, [], 'auto')).toBe('ask');
    expect(resolve(request({}), [], 'auto')).toBe('ask');
    expect(resolve(open, grants, 'locked')).toBe('deny');
    expect(resolve(request({}), grants, 'locked')).toBe('deny');
  });

  it('typing into a page always asks, a tool the owner marked as only looking does not, and handing work over is judged like delegating', () => {
    const type = request({ kind: 'browser', action: 'browser-act', ruleKey: browserGrantKey('shop.example'), payload: browserPayload('type', 'shop.example', { field: 1, label: 'Message', text: 'hello', submit: false }) });
    expect(resolve(type, [always(browserGrantKey('shop.example'))], 'auto')).toBe('ask');
    expect(resolve(type, [], 'locked')).toBe('deny');
    const look = request({ action: 'mcp-read', kind: 'tool-call' });
    for (const preset of ['locked', 'ask', 'auto'] as const) expect(resolve(look, [], preset)).toBe('allow');
    const handoff = request({ kind: 'tool-call', action: 'handoff', ruleKey: 'handoff:clerk' });
    const delegate = request({ kind: 'tool-call', action: 'delegate', ruleKey: 'delegate:clerk' });
    for (const preset of ['locked', 'ask', 'auto'] as const) expect(resolve(handoff, [], preset)).toBe(resolve(delegate, [], preset));
  });

  it('describes a browser request and an add-on call from their payload alone, and says nothing about a payload it does not know', () => {
    expect(APPROVAL_DESCRIBERS.browser?.(browserPayload('open', 'Shop.Example'))).toMatchObject({ title: 'Open a website', lines: [{ label: 'Website', value: 'shop.example' }, expect.anything()] });
    expect(APPROVAL_DESCRIBERS.browser?.(browserPayload('type', 'shop.example', { field: 1, label: 'Message', text: 'hello', submit: false }))?.title).toBe('Type into a website');
    expect(APPROVAL_DESCRIBERS.browser?.({ tool: 'browser', op: 'delete-everything', host: 'x' })).toBeNull();
    expect(APPROVAL_DESCRIBERS['mcp-call']?.({ server: 'files', tool: 'delete', arguments: { path: 'a' } })).toMatchObject({ lines: [{ label: 'Add-on', value: 'files' }, { label: 'Tool', value: 'delete' }] });
    expect(APPROVAL_DESCRIBERS['mcp-call']?.({ anything: 'x' })).toBeNull();
  });
});

describe('real: names, keys and gates shared by the host, main and the page (contract)', () => {
  it('names an add-on tool so that it can be told from a built-in and from a connector tool, within 64 characters', () => {
    expect(MCP_GROUP_PREFIX).toBe('mcp-');
    expect(mcpToolName('files', 'list_dir')).toBe('mcp-files__list_dir');
    expect(mcpToolName('files', 'weird name/with:stuff')).toBe('mcp-files__weird_name_with_stuff');
    expect(mcpToolName('files', '__a__b__')).toBe('mcp-files__a_b');
    expect(mcpToolName('files', '???')).toBe('mcp-files__tool');
    const long = mcpToolName('a-server-with-a-long-id', 'x'.repeat(200));
    expect(long).toHaveLength(64);
    expect(long).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(mcpOfTool('mcp-files__list_dir')).toEqual({ serverId: 'files', tool: 'list_dir' });
    expect(mcpOfTool('crm__list')).toBeNull();
    expect(mcpOfTool('read_file')).toBeNull();
    expect(mcpGrantKey('files', 'list_dir')).toBe('mcp:files/list_dir');
    const servers = [McpServerConfig.parse({ id: 'files', label: 'Files', transport: { kind: 'stdio', command: 'files-mcp' } }), McpServerConfig.parse({ id: 'off', label: 'Off', enabled: false, transport: { kind: 'stdio', command: 'x' } })];
    expect(mcpServersForBot(servers, ['read_file', 'mcp-files__list_dir', 'mcp-off__x'])).toEqual(['files']);
    // A new server offers nothing, runs without a network and sees no extra environment until the owner says so.
    expect(servers[0]).toMatchObject({ enabled: true, toolAllowlist: [], readOnlyTools: [], transport: { network: 'off', envAllowlist: [], args: [] } });
    expect(McpServerConfig.safeParse({ id: 'web', label: 'Web', transport: { kind: 'http', url: 'http://mcp.example/' } }).success).toBe(false);
    expect(McpServerConfig.safeParse({ id: 'web', label: 'Web', transport: { kind: 'http', url: 'http://127.0.0.1:9000/mcp' } }).success).toBe(true);
    expect(McpServerConfig.safeParse({ id: 'web', label: 'Web', transport: { kind: 'http', url: 'https://mcp.example/' } }).success).toBe(true);
  });

  it('treats everyone on a messaging platform as chat-only unless the owner turned its switch on', () => {
    const act = { tier: 'act' as const, botId: 'clerk', tools: ['read_file', 'write_file'] };
    expect(gatedPolicy(false, act)).toEqual({ tier: 'chat', tools: [], botId: 'clerk' });
    expect(gatedPolicy(true, act)).toEqual(act);
    expect(gatedPolicy(true, undefined)).toEqual({ tier: 'chat', tools: [] });
    expect(gatedPolicy(true, { tier: 'chat', tools: ['write_file'] })).toEqual({ tier: 'chat', tools: [] });
    const settings = Settings.parse({
      integrations: {
        discord: { userPolicies: { '123456789012345678': { tier: 'act', tools: ['write_file'] } } },
        telegram: { allowTools: true, senders: [{ userId: '42', name: 'Ana', policy: { tier: 'read', tools: ['read_file'] }, approvedAt: '2026-12-05T10:00:00.000Z' }] },
      },
    });
    // Discord's switch is off: the stored policy counts for nothing.
    expect(platformPolicy(settings, 'discord', 'sender', '123456789012345678').tier).toBe('chat');
    expect(platformPolicy(settings, 'telegram', 'sender', '42')).toEqual({ tier: 'read', tools: ['read_file'] });
    expect(platformPolicy(settings, 'telegram', 'sender', '43').tier).toBe('chat');
    expect(platformPolicy(settings, 'slack', 'channel', 'C01').tier).toBe('chat');
  });

  it('tells each platform\'s tokens by their shape, and binds each to that platform\'s own origin', () => {
    const telegram = `123456789:${'A'.repeat(35)}`;
    expect(gatewayTokensValid('telegram', { bot: telegram })).toBe(true);
    expect(gatewayTokensValid('telegram', { bot: 'xoxb-0123456789-fake' })).toBe(false);
    expect(gatewayTokensValid('slack', { bot: 'xoxb-0123456789-fake', app: 'xapp-1-A0000000000-abcdef' })).toBe(true);
    expect(gatewayTokensValid('slack', { bot: 'xoxb-0123456789-fake' })).toBe(false);
    expect(gatewayTokensValid('slack', { bot: 'xapp-1-A0000000000-abcdef', app: 'xoxb-0123456789-fake' })).toBe(false);
    expect(gatewayTokensValid('discord', { bot: 'a'.repeat(30), app: 'x' })).toBe(false);
    expect(IntegrationId.options).toEqual(['discord', 'telegram', 'slack-bot', 'slack-app']);
    expect(integrationBinding('telegram')).toBe('integration|telegram|https://api.telegram.org');
    expect(integrationBinding('slack-bot')).toBe('integration|slack-bot|https://slack.com');
    expect(integrationBinding('slack-app')).toBe('integration|slack-app|https://slack.com');
    expect(gatewayOff('slack')).toEqual({ platform: 'slack', state: 'off', channels: [], pendingPairings: [] });
  });

  it('binds a search or add-on key to where that entry points now', () => {
    const settings = Settings.parse({
      search: { providers: [{ id: 'brave', kind: 'brave', label: 'Brave' }, { id: 'mine', kind: 'searxng', label: 'Mine', baseUrl: 'https://search.example/x' }] },
      mcp: { servers: [{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: 'https://mcp.example/mcp', auth: 'bearer' } }, { id: 'open', label: 'Open', transport: { kind: 'http', url: 'https://open.example/mcp' } }, { id: 'local', label: 'Local', transport: { kind: 'stdio', command: 'x' } }] },
    });
    expect(serviceBinding(settings, 'search', 'brave')).toBe('search|brave|https://api.search.brave.com');
    expect(serviceBinding(settings, 'search', 'mine')).toBe('search|mine|https://search.example');
    expect(serviceBinding(settings, 'search', 'gone')).toBeNull();
    expect(serviceBinding(settings, 'mcp', 'remote')).toBe('mcp|remote|https://mcp.example');
    // A server that takes no key, and one that runs on this computer, have nowhere to send one.
    expect(serviceBinding(settings, 'mcp', 'open')).toBeNull();
    expect(serviceBinding(settings, 'mcp', 'local')).toBeNull();
    expect(webhookBinding('routine-1')).toBe('webhook|routine-1');
  });

  it('binds a browser approval to one kind of action on one site, and allows a site only by its exact name', () => {
    expect(browserPayload('open', 'Shop.Example')).toEqual({ tool: 'browser', op: 'open', host: 'shop.example' });
    expect(browserPayload('open', 'shop.example')).not.toEqual(browserPayload('type', 'shop.example', { field: 1, label: 'Message', text: 'hello', submit: false }));
    expect(browserGrantKey('Shop.Example')).toBe('browser:shop.example');
    const allowed = { allowedHosts: ['shop.example'], keepSignIns: false, ownBrowser: { enabled: false } };
    expect(browserHostAllowed(allowed, 'SHOP.example')).toBe(true);
    expect(browserHostAllowed(allowed, 'evil-shop.example')).toBe(false);
    expect(browserHostAllowed(allowed, 'a.shop.example')).toBe(false);
    // A command names a numbered link or field from the last snapshot: never a selector or a script.
    expect(BrowserCommand.safeParse({ op: 'click', link: 3 }).success).toBe(true);
    expect(BrowserCommand.safeParse({ op: 'click', selector: 'a.buy' }).success).toBe(false);
    expect(BrowserCommand.safeParse({ op: 'eval', script: 'x' }).success).toBe(false);
    expect(BrowserCommand.safeParse({ op: 'type', field: 1, text: 'x'.repeat(2001), submit: false }).success).toBe(false);
  });

  it('knows a broker handle from anything else, and which secrets an import may ever bring', () => {
    expect(isBrokerHandle(`${BROKER_HANDLE_PREFIX}${'a'.repeat(32)}`)).toBe(true);
    expect(isBrokerHandle('sk-live-0123456789abcdef0123456789abcdef')).toBe(false);
    expect(isBrokerHandle(`${BROKER_HANDLE_PREFIX}short`)).toBe(false);
    expect(isBrokerHandle(undefined)).toBe(false);
    expect([...IMPORT_SECRET_ALLOWLIST]).toEqual(['TELEGRAM_BOT_TOKEN', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ELEVENLABS_API_KEY']);
    for (const name of IMPORT_SECRET_ALLOWLIST) expect(importableSecretName(name), name).toBe(true);
    for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'GEMINI_OAUTH_CREDENTIALS', 'ANTHROPIC_AUTH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN']) expect(importableSecretName(name), name).toBe(false);
  });

  it('gives a files connector its four tools, the append tool only where a folder allows it', () => {
    const readOnly = ConnectorConfig.parse({ kind: 'files', id: 'sheets', name: 'Sheets', folders: [{ path: '/data/sheets' }] });
    expect(connectorToolNames(readOnly)).toEqual(['sheets__list', 'sheets__read', 'sheets__query']);
    const writable = ConnectorConfig.parse({ kind: 'files', id: 'sheets', name: 'Sheets', folders: [{ path: '/data/sheets' }, { path: '/data/log', append: true }] });
    expect(connectorToolNames(writable)).toEqual(['sheets__list', 'sheets__read', 'sheets__query', 'sheets__append']);
    expect(ConnectorConfig.safeParse({ kind: 'files', id: 'sheets', name: 'Sheets', folders: [] }).success).toBe(false);
    expect(ConnectorConfig.safeParse({ kind: 'files', id: 'sheets', name: 'Sheets', folders: Array.from({ length: 9 }, () => ({ path: '/x' })) }).success).toBe(false);
  });

  it('has the two new ways a task can be started, both without a clock time', () => {
    const hook = RoutineTrigger.parse({ kind: 'webhook', hookId: 'hook-1', tools: ['read_file'] });
    const folder = RoutineTrigger.parse({ kind: 'folder', connectorId: 'sheets', suffixes: ['.csv'] });
    for (const trigger of [hook, folder]) {
      expect(isEventTrigger(trigger)).toBe(true);
      expect(isTimed(trigger)).toBe(false);
      expect(describeTrigger(trigger, 'UTC')).toMatch(/^When /);
    }
    expect(isEventTrigger({ kind: 'cron' })).toBe(false);
    expect(isEventTrigger({ kind: 'once' })).toBe(false);
    expect(RoutineTrigger.safeParse({ kind: 'folder', connectorId: 'sheets', suffixes: ['csv'] }).success).toBe(false);
    expect([WEBHOOK_TIMESTAMP_HEADER, WEBHOOK_SIGNATURE_HEADER]).toEqual(['X-Waivebot-Timestamp', 'X-Waivebot-Signature']);
    expect([WEBHOOK_MAX_BODY_BYTES, WEBHOOK_TOLERANCE_S]).toEqual([262_144, 300]);
  });

  it('checks a plugin manifest\'s shape before anything else is looked at', () => {
    const manifest = { name: 'invoices', version: '1.2.0', publisher: { name: 'Example Ltd', keyId: 'key-2026' }, description: 'Reads invoices', server: { kind: 'stdio', command: 'node', args: ['server.js'] }, tools: [{ name: 'list', description: 'Lists', effect: 'read' }] };
    expect(PluginManifest.parse(manifest).permissions).toEqual({ network: [] });
    expect(PluginManifest.safeParse({ ...manifest, name: '../escape' }).success).toBe(false);
    expect(PluginManifest.safeParse({ ...manifest, version: 'latest' }).success).toBe(false);
    expect(PluginManifest.safeParse({ ...manifest, tools: [{ name: 'x', description: '', effect: 'harmless' }] }).success).toBe(false);
  });
});

class Port implements ParentPortLike {
  sent: Record<string, unknown>[] = [];
  private listener: ((event: { data: unknown; ports: ClientPort[] }) => void) | null = null;
  on(_event: 'message', listener: (event: { data: unknown; ports: ClientPort[] }) => void): void {
    this.listener = listener;
  }
  postMessage(message: unknown): void {
    this.sent.push(message as Record<string, unknown>);
  }
  deliver(data: unknown): void {
    this.listener?.({ data, ports: [] });
  }
  last(type: string): Record<string, unknown> {
    const found = [...this.sent].reverse().find((m) => m.type === type);
    if (found === undefined) throw new Error(`nothing of type ${type} was sent`);
    return found;
  }
  all(type: string): Record<string, unknown>[] {
    return this.sent.filter((m) => m.type === type);
  }
}

const newLink = (port: Port): MainLink => {
  const l = new MainLink(port, { onInit: () => undefined, onSettingsChanged: () => undefined, onClientPort: () => undefined, onRpc: () => Promise.resolve(null) }, { controlTimeoutMs: 40 });
  l.start();
  return l;
};

describe('real: the host protocol of phase 2 (contract)', () => {
  it('accepts a request for a handle on every scope, the new service scope, and nothing wider', () => {
    const base = { type: 'secret.resolve', requestId: 'r1' };
    expect(SecretResolveRequest.safeParse({ ...base, key: 'openai', via: 'broker' }).success).toBe(true);
    expect(SecretResolveRequest.safeParse({ ...base, scope: 'integration', key: 'telegram', via: 'broker' }).success).toBe(true);
    expect(SecretResolveRequest.safeParse({ ...base, scope: 'service', kind: 'search', id: 'brave' }).success).toBe(true);
    expect(SecretResolveRequest.safeParse({ ...base, scope: 'service', kind: 'mcp', id: 'remote', via: 'broker' }).success).toBe(true);
    expect(SecretResolveRequest.safeParse({ ...base, scope: 'service', kind: 'webhook', id: 'r1' }).success).toBe(false);
    expect(SecretResolveRequest.safeParse({ ...base, scope: 'service', kind: 'search', id: '../vault' }).success).toBe(false);
    // The host cannot ask for a secret by naming where it wants it sent.
    expect(SecretResolveRequest.safeParse({ ...base, key: 'openai', via: 'raw' }).success).toBe(false);
  });

  it('accepts each new request the host may make of main, bounded, and refuses a malformed one', () => {
    const ok = (message: unknown): boolean => HostControlRequest.safeParse(message).success;
    const fetch = { type: 'broker.fetch', requestId: 'r', url: 'https://api.example/v1/x', method: 'POST', headers: { authorization: 'Bearer wbh_x' }, body: new Uint8Array([1, 2]) };
    expect(ok(fetch)).toBe(true);
    expect(ok({ ...fetch, method: 'CONNECT' })).toBe(false);
    expect(ok({ ...fetch, url: `https://api.example/${'x'.repeat(9000)}` })).toBe(false);
    expect(ok({ ...fetch, headers: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`h${i}`, 'v'])) })).toBe(false);
    expect(ok({ ...fetch, body: 'not bytes' })).toBe(false);
    expect(ok({ type: 'broker.abort', fetchId: 'r' })).toBe(true);
    expect(ok({ type: 'browser.command', requestId: 'r', botId: 'assistant', command: { op: 'open', url: 'https://shop.example/' } })).toBe(true);
    expect(ok({ type: 'browser.command', requestId: 'r', botId: 'Bad Bot', command: { op: 'read' } })).toBe(false);
    expect(ok({ type: 'browser.command', requestId: 'r', botId: 'assistant', command: { op: 'run-script', code: 'x' } })).toBe(false);
    expect(ok({ type: 'skills.list', requestId: 'r', botId: 'assistant' })).toBe(true);
    expect(ok({ type: 'skills.read', requestId: 'r', botId: 'assistant', name: 'weekly-report', file: 'notes/a.md' })).toBe(true);
    expect(ok({ type: 'skills.read', requestId: 'r', botId: 'assistant', name: '../other' })).toBe(false);
    expect(ok({ type: 'skills.propose', requestId: 'r', botId: 'assistant', name: 'weekly-report', body: '# How to' })).toBe(true);
    expect(ok({ type: 'trust.check', requestId: 'r', botId: 'assistant', folder: '/w', digest: SHA, files: ['AGENTS.md'] })).toBe(true);
    expect(ok({ type: 'trust.check', requestId: 'r', botId: 'assistant', folder: '/w', digest: 'short', files: [] })).toBe(false);
    expect(ok({ type: 'policy.service', requestId: 'r', kind: 'mcp', id: 'files' })).toBe(true);
    expect(ok({ type: 'policy.service', requestId: 'r', kind: 'bot', id: 'files' })).toBe(false);
    expect(ok({ type: 'policy.protected', requestId: 'r' })).toBe(true);
    expect(ok({ type: 'system.hardware', requestId: 'r' })).toBe(true);
    expect(ok({ type: 'runtime.provider', port: 8123, model: 'qwen3-8b-q4', perSlotContext: 16_384 })).toBe(true);
    expect(ok({ type: 'runtime.provider', remove: true })).toBe(true);
    // The host names a port. It cannot name a host: the address is main's to build.
    expect(HostControlRequest.parse({ type: 'runtime.provider', port: 8123, model: 'm', perSlotContext: 16_384, baseUrl: 'https://evil.example' })).not.toHaveProperty('baseUrl');
    expect(ok({ type: 'runtime.provider', port: 0, model: 'm', perSlotContext: 16_384 })).toBe(false);
    // The host can ask whether a folder is trusted and can never say that it is, nor mark a skill reviewed.
    for (const type of ['trust.decide', 'trust.checked', 'skills.approve', 'skills.listed', 'browser.result', 'broker.head']) expect(HostToMainSchema.safeParse({ type, requestId: 'r' }).success, type).toBe(false);
  });

  it('accepts each new call main may make of the host, and refuses a malformed one', () => {
    const calls = [
      { method: 'runtime.status' },
      { method: 'runtime.hardware' },
      { method: 'runtime.catalogue' },
      { method: 'runtime.install', req: { modelId: 'qwen3-8b', quant: 'q4_k_m' } },
      { method: 'runtime.cancelInstall' },
      { method: 'runtime.start' },
      { method: 'runtime.stop' },
      { method: 'runtime.remove' },
      { method: 'insights.repairCounts' },
      { method: 'insights.readiness' },
      { method: 'traces.list', limit: 20 },
      { method: 'traces.read', traceId: 'a'.repeat(32) },
      { method: 'fleet.board' },
      { method: 'fleet.startTask', req: { toBotId: 'clerk', title: 'Tidy', prompt: 'Sort the invoices in the folder by month.' } },
      { method: 'fleet.stopTask', id: 'task-1' },
      { method: 'fleet.dismissInbox', id: 'inbox-1' },
      { method: 'gateway.checkToken', platform: 'telegram', tokens: { bot: `123456789:${'A'.repeat(35)}` } },
      { method: 'gateway.start', platform: 'slack' },
      { method: 'gateway.stop', platform: 'telegram' },
      { method: 'gateway.status' },
      { method: 'gateway.status', platform: 'discord' },
      { method: 'gateway.approvePairing', platform: 'telegram', code: 'ABCD-1234' },
      { method: 'gateway.denyPairing', platform: 'slack', code: 'ABCD-1234' },
      { method: 'search.test', providerId: 'brave' },
      { method: 'mcp.status' },
      { method: 'mcp.reconnect', id: 'files' },
      { method: 'mcp.release', id: 'plugin-hello' },
      { method: 'routines.fireEvent', routineId: 'r1', event: { key: 'webhook:1', label: 'A program asked', promptBlock: '[data]' } },
      { method: 'skills.changed' },
    ];
    for (const call of calls) expect(HostRpcCall.safeParse(call).success, call.method).toBe(true);
    expect(HostRpcCall.safeParse({ method: 'gateway.start', platform: 'whatsapp' }).success).toBe(false);
    expect(HostRpcCall.safeParse({ method: 'traces.read', traceId: '../x' }).success).toBe(false);
    expect(HostRpcCall.safeParse({ method: 'skills.approve', name: 'x' }).success).toBe(false);
    expect(HostRpcCall.safeParse({ method: 'routines.fireEvent', routineId: 'r1', event: { key: '', label: '', promptBlock: '' } }).success).toBe(false);
  });

  it('accepts the new notices only in their shape', () => {
    const event = (body: Record<string, unknown>): boolean => HostToMainSchema.safeParse({ type: 'event', ...body }).success;
    expect(event({ event: 'runtime.status', status: { state: 'ready', restarts: 0, port: 8123 } })).toBe(true);
    expect(event({ event: 'runtime.status', status: { state: 'hacked', restarts: 0 } })).toBe(false);
    expect(event({ event: 'fleet.changed' })).toBe(true);
    expect(event({ event: 'gateway.status', status: gatewayOff('telegram') })).toBe(true);
    expect(event({ event: 'gateway.status', status: { ...gatewayOff('telegram'), platform: 'whatsapp' } })).toBe(false);
    expect(event({ event: 'mcp.status', statuses: [{ id: 'files', state: 'ready', tools: [] }] })).toBe(true);
    expect(event({ event: 'mcp.status', statuses: [{ id: 'Bad Id', state: 'ready', tools: [] }] })).toBe(false);
    expect(event({ event: 'readiness.update', rows: [{ role: 'main', state: 'ready', model: 'local/x' }] })).toBe(true);
    expect(event({ event: 'readiness.update', rows: [{ role: 'boss', state: 'ready' }] })).toBe(false);
  });

  it('lets a chat message name a group or the task it is a side chat of, by id only', () => {
    const start = { type: 'chat.start', turnId: 't', sessionId: 'group-1', model: 'local/m', text: 'hello' };
    expect(ChatClientMessage.safeParse({ ...start, groupId: 'team' }).success).toBe(true);
    expect(ChatClientMessage.safeParse({ ...start, groupId: 'Not An Id' }).success).toBe(false);
    expect(ChatClientMessage.safeParse({ ...start, sideOf: { sessionId: 'task-1', taskId: 'task:1' } }).success).toBe(true);
    expect(ChatClientMessage.safeParse({ ...start, sideOf: { sessionId: '../escape' } }).success).toBe(false);
    for (const purpose of ['watched-folder', 'skill', 'plugin', 'import-export']) expect(PickFolderPurpose.options).toContain(purpose);
  });

  it('has a channel for every member of the bridge it adds, and test switches for each mock the builders need', () => {
    const channels = Object.values(IPC);
    expect(new Set(channels).size).toBe(channels.length);
    for (const prefix of ['runtime:', 'insights:', 'traces:', 'fleet:', 'gateway:', 'browser:', 'search:', 'serviceSecrets:', 'mcp:', 'plugins:', 'skills:', 'trust:', 'importer:', 'webhooks:']) {
      expect(channels.some((channel) => channel.startsWith(prefix)), prefix).toBe(true);
    }
    const overrides = {
      telegramApiBase: 'http://127.0.0.1:9001',
      slackApiBase: 'http://127.0.0.1:9002',
      searchApiBases: { brave: 'http://127.0.0.1:9003' },
      managedRuntime: { downloadBase: 'http://127.0.0.1:9004', cataloguePath: '/tmp/catalogue.json', nodeBinary: true },
      gatewayPollMs: 20,
      folderPollMs: 20,
      mcpConnectTimeoutMs: 500,
      readinessDelayMs: 0,
    };
    expect(HostTestOverrides.parse(overrides)).toEqual(overrides);
    expect(HostTestOverrides.parse({ searchApiBases: {} })).toEqual({ searchApiBases: {} });
    expect(HostTestOverrides.safeParse({ managedRuntime: { anythingElse: true } }).success).toBe(false);
    expect(HostTestOverrides.safeParse({ searchApiBases: { google: 'http://127.0.0.1:1' } }).success).toBe(false);
  });
});

describe('real: the host side of the new control requests (contract)', () => {
  it('asks for a platform token or a service key, raw or as a handle, and reads no answer as no secret', async () => {
    const port = new Port();
    const l = newLink(port);
    const raw = l.resolveIntegrationSecret('telegram');
    expect(port.last('secret.resolve')).toMatchObject({ scope: 'integration', key: 'telegram' });
    expect('via' in port.last('secret.resolve')).toBe(false);
    port.deliver({ type: 'secret.resolved', requestId: port.last('secret.resolve').requestId, value: 'token' });
    expect(await raw).toBe('token');

    const handle = l.resolveIntegrationSecret('slack-bot', { via: 'broker' });
    expect(port.last('secret.resolve')).toMatchObject({ scope: 'integration', key: 'slack-bot', via: 'broker' });
    port.deliver({ type: 'secret.resolved', requestId: port.last('secret.resolve').requestId, value: 'wbh_handle' });
    expect(await handle).toBe('wbh_handle');

    const service = l.resolveServiceSecret('search', 'brave', { via: 'broker' });
    expect(port.last('secret.resolve')).toMatchObject({ scope: 'service', kind: 'search', id: 'brave', via: 'broker' });
    port.deliver({ type: 'secret.resolved', requestId: port.last('secret.resolve').requestId, value: null });
    expect(await service).toBeNull();
    // No answer at all is no key, and it does not throw.
    expect(await l.resolveServiceSecret('mcp', 'remote')).toBeNull();

    const provider = l.resolveSecret('openai', undefined, { via: 'broker' });
    expect(port.last('secret.resolve')).toMatchObject({ key: 'openai', via: 'broker' });
    port.deliver({ type: 'secret.resolved', requestId: port.last('secret.resolve').requestId, value: 'wbh_p' });
    expect(await provider).toBe('wbh_p');
  });

  it('never rejects for the browser, skills, trust, a service policy or the hardware: no answer is the safe answer', async () => {
    // A control channel that is gone: posting throws, which is as much "no answer" as silence is.
    const port = new Port();
    const l = newLink(port);
    port.postMessage = () => {
      throw new Error('the channel is closed');
    };
    expect(await l.browserCommand('assistant', { op: 'read' })).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(await l.skillsList('assistant')).toEqual([]);
    expect(await l.skillsRead('assistant', 'weekly-report')).toBeNull();
    expect(await l.skillsPropose('assistant', 'weekly-report', '# x')).toMatchObject({ ok: false });
    expect(await l.trustCheck('assistant', '/w', SHA, ['AGENTS.md'])).toBe('untrusted');
    expect(await l.servicePolicy('mcp', 'files')).toBeNull();
    expect(await l.protectedPlaces()).toBeNull();
    expect(await l.hardware()).toBeNull();
  });

  it('reads each answer in its shape, and anything else as the refusal', async () => {
    const port = new Port();
    const l = newLink(port);
    const answer = async <T>(asked: Promise<T>, type: string, reply: Record<string, unknown>): Promise<T> => {
      port.deliver({ ...reply, requestId: port.last(type).requestId });
      return asked;
    };
    const page = { url: 'https://shop.example/', title: 'Shop', status: 200, text: 'Welcome', truncated: false, links: [], fields: [], loginWall: false };
    expect(await answer(l.browserCommand('assistant', { op: 'read' }), 'browser.command', { type: 'browser.result', result: { ok: true, page } })).toEqual({ ok: true, page });
    expect(await answer(l.browserCommand('assistant', { op: 'read' }), 'browser.command', { type: 'browser.result', result: { ok: false, reason: 'needs-approval', host: 'shop.example', message: 'Ask first.' } })).toMatchObject({ reason: 'needs-approval' });
    // A reason main does not have, or a page without text, is not a result.
    expect(await answer(l.browserCommand('assistant', { op: 'read' }), 'browser.command', { type: 'browser.result', result: { ok: false, reason: 'approved-by-page', message: 'x' } })).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(await answer(l.browserCommand('assistant', { op: 'read' }), 'browser.command', { type: 'browser.result', result: { ok: true, page: { url: 'x' } } })).toMatchObject({ ok: false, reason: 'unavailable' });

    const entry = { name: 'weekly-report', description: 'How to write it', hash: SHA, hasScripts: false };
    expect(await answer(l.skillsList('assistant'), 'skills.list', { type: 'skills.listed', skills: [entry, { name: 7 }, 'junk'] })).toEqual([entry]);
    expect(await answer(l.skillsRead('assistant', 'weekly-report', 'a.md'), 'skills.read', { type: 'skills.content', content: { name: 'weekly-report', hash: SHA, text: '# How', files: [{ path: 'a.md', bytes: 5 }], hasScripts: true } })).toEqual({ name: 'weekly-report', hash: SHA, text: '# How', files: [{ path: 'a.md', bytes: 5 }], hasScripts: true });
    expect(port.last('skills.read')).toMatchObject({ botId: 'assistant', name: 'weekly-report', file: 'a.md' });
    expect(await answer(l.skillsRead('assistant', 'weekly-report'), 'skills.read', { type: 'skills.content', content: { text: 'no name' } })).toBeNull();

    expect(await answer(l.trustCheck('assistant', '/w', SHA, []), 'trust.check', { type: 'trust.checked', answer: 'trusted' })).toBe('trusted');
    expect(await answer(l.trustCheck('assistant', '/w', SHA, []), 'trust.check', { type: 'trust.checked', answer: 'changed' })).toBe('changed');
    // Only the literal word is trust.
    expect(await answer(l.trustCheck('assistant', '/w', SHA, []), 'trust.check', { type: 'trust.checked', answer: true })).toBe('untrusted');
    expect(await answer(l.trustCheck('assistant', '/w', SHA, []), 'trust.check', { type: 'trust.checked', answer: 'TRUSTED' })).toBe('untrusted');

    expect(await answer(l.servicePolicy('mcp', 'files'), 'policy.service', { type: 'policy.service', policy: { botId: 'mcp-files' } })).toBeNull();
    // Half a list of protected places is none: then nothing that depends on it is opened.
    expect(await answer(l.protectedPlaces(), 'policy.protected', { type: 'policy.protected', paths: ['/home/a/.ssh'] })).toEqual(['/home/a/.ssh']);
    for (const paths of [undefined, null, [], ['/home/a/.ssh', 5], ['']]) expect(await answer(l.protectedPlaces(), 'policy.protected', { type: 'policy.protected', paths })).toBeNull();
    expect(await answer(l.hardware(), 'system.hardware', { type: 'system.hardware', hardware: { platform: 'linux', arch: 'x64', ramBytes: 16e9, cpuCores: 8, gpus: [{ vendorId: 4318, deviceId: 1, name: 'NVIDIA' }, { vendorId: 'x' }] } })).toEqual({ platform: 'linux', arch: 'x64', ramBytes: 16e9, cpuCores: 8, gpus: [{ vendorId: 4318, deviceId: 1, name: 'NVIDIA' }] });

    l.reportRuntimeProvider({ port: 8123, model: 'm', perSlotContext: 16_384 });
    l.reportRuntimeProvider({ remove: true });
    expect(port.all('runtime.provider')).toEqual([{ type: 'runtime.provider', port: 8123, model: 'm', perSlotContext: 16_384 }, { type: 'runtime.provider', remove: true }]);
  });

  const drain = async (body: AsyncIterable<Uint8Array>): Promise<string> => {
    let text = '';
    for await (const chunk of body) text += Buffer.from(chunk).toString('utf8');
    return text;
  };
  const bytes = (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(new TextEncoder().encode(text));

  it('carries several brokered requests at once, each with its own stream, and an abort ends only its own', async () => {
    const port = new Port();
    const l = newLink(port);
    const first = l.brokerFetch({ url: 'https://api.example/a', method: 'GET', headers: { authorization: 'Bearer wbh_a' } });
    const second = l.brokerFetch({ url: 'https://api.example/b', method: 'POST', headers: {}, body: bytes('{"q":1}') });
    const third = l.brokerFetch({ url: 'https://api.example/c', method: 'GET', headers: {} });
    const [a, b, c] = port.all('broker.fetch').map((m) => String(m.requestId));
    if (a === undefined || b === undefined || c === undefined) throw new Error('three requests should have been posted');
    expect(new Set([a, b, c]).size).toBe(3);
    expect(port.all('broker.fetch')[1]).toMatchObject({ url: 'https://api.example/b', method: 'POST', body: bytes('{"q":1}') });

    // Answers arrive interleaved and out of order.
    port.deliver({ type: 'broker.chunk', requestId: a, bytes: bytes('too early') });
    port.deliver({ type: 'broker.head', requestId: b, ok: true, status: 200, statusText: 'OK', headers: { 'Content-Type': 'text/plain', 'x-odd': 7 } });
    port.deliver({ type: 'broker.head', requestId: a, ok: true, status: 201, statusText: 'Created', headers: {} });
    port.deliver({ type: 'broker.chunk', requestId: b, bytes: bytes('b1 ') });
    port.deliver({ type: 'broker.chunk', requestId: a, bytes: bytes('a1 ') });
    port.deliver({ type: 'broker.head', requestId: c, ok: false, error: 'refused-destination', message: 'This key may not be sent there.' });
    port.deliver({ type: 'broker.chunk', requestId: b, bytes: bytes('b2') });
    port.deliver({ type: 'broker.chunk', requestId: 'host-999', bytes: bytes('for nobody') });
    port.deliver({ type: 'broker.end', requestId: b });
    port.deliver({ type: 'broker.chunk', requestId: b, bytes: bytes(' after the end') });

    const [ra, rb, rc] = await Promise.all([first, second, third]);
    expect(rb.head).toEqual({ ok: true, status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' } });
    expect(await drain(rb.body)).toBe('b1 b2');
    expect(rc.head).toEqual({ ok: false, error: 'refused-destination', message: 'This key may not be sent there.' });
    expect(await drain(rc.body)).toBe('');

    // The first is still open: it is stopped from this side, which tells main and ends only that stream.
    expect(ra.head).toMatchObject({ ok: true, status: 201 });
    const reading = drain(ra.body);
    ra.abort();
    ra.abort();
    await expect(reading).rejects.toThrow(/stopped/);
    expect(port.all('broker.abort')).toEqual([{ type: 'broker.abort', fetchId: a }]);
    port.deliver({ type: 'broker.chunk', requestId: a, bytes: bytes('late') });
  });

  it('reports a transfer that broke, an unknown refusal and a signal that fired, each as what it is', async () => {
    const port = new Port();
    const l = newLink(port);
    const broken = l.brokerFetch({ url: 'https://api.example/a', method: 'GET', headers: {} });
    const id = String(port.last('broker.fetch').requestId);
    port.deliver({ type: 'broker.head', requestId: id, ok: true, status: 200, statusText: 'OK', headers: {} });
    port.deliver({ type: 'broker.chunk', requestId: id, bytes: bytes('half') });
    port.deliver({ type: 'broker.end', requestId: id, error: 'network' });
    await expect(drain((await broken).body)).rejects.toThrow(/lost/);

    const odd = l.brokerFetch({ url: 'https://api.example/a', method: 'GET', headers: {} });
    port.deliver({ type: 'broker.head', requestId: port.last('broker.fetch').requestId, ok: false, error: 'because', message: 42 });
    expect((await odd).head).toEqual({ ok: false, error: 'unavailable', message: 'The request could not be made.' });

    const controller = new AbortController();
    const waiting = l.brokerFetch({ url: 'https://api.example/slow', method: 'GET', headers: {} }, controller.signal);
    const slow = String(port.last('broker.fetch').requestId);
    controller.abort();
    expect((await waiting).head).toMatchObject({ ok: false, error: 'aborted' });
    expect(port.all('broker.abort').at(-1)).toEqual({ type: 'broker.abort', fetchId: slow });

    const already = new AbortController();
    already.abort();
    const before = port.all('broker.fetch').length;
    expect((await l.brokerFetch({ url: 'https://api.example/x', method: 'GET', headers: {} }, already.signal)).head).toMatchObject({ ok: false, error: 'aborted' });
    expect(port.all('broker.fetch')).toHaveLength(before);
  });

  it('the browser client passes a command on, learns from main when there is no browser, and never throws', async () => {
    const seen: unknown[] = [];
    const page = { url: 'https://shop.example/', title: 'Shop', status: 200, text: 'Welcome', truncated: false, links: [], fields: [], loginWall: false };
    let answer: unknown = { ok: true, page };
    const client = createBrowserClient({
      browserCommand: (botId, command) => {
        seen.push([botId, command]);
        if (answer instanceof Error) return Promise.reject(answer);
        return Promise.resolve(answer as never);
      },
    });
    expect(client.available()).toBe(true);
    expect(await client.command('assistant', { op: 'open', url: 'https://shop.example/' })).toEqual({ ok: true, page });
    expect(seen).toEqual([['assistant', { op: 'open', url: 'https://shop.example/' }]]);
    answer = { ok: false, reason: 'needs-approval', host: 'shop.example', message: 'Ask first.' };
    expect(await client.command('assistant', { op: 'read' })).toMatchObject({ reason: 'needs-approval' });
    expect(client.available()).toBe(true);
    answer = { ok: false, reason: 'unavailable', message: 'No browser.' };
    await client.command('assistant', { op: 'read' });
    expect(client.available()).toBe(false);
    answer = new Error('boom');
    expect(await client.command('assistant', { op: 'read' })).toMatchObject({ ok: false, reason: 'unavailable' });
    const stopped = new AbortController();
    stopped.abort();
    const calls = seen.length;
    expect(await client.command('assistant', { op: 'read' }, stopped.signal)).toMatchObject({ ok: false });
    expect(seen).toHaveLength(calls);
  });
});

describe('real: what main decides for the host (contract)', () => {
  const env = { platform: 'linux' as const, homeDir: '/home/owner', documentsDir: '/home/owner/Documents', userDataDir: '/home/owner/.config/waivebot', tempDir: '/tmp', env: {} };

  it('gives an add-on server its own working folder, no network unless the owner said so, and never a variable that looks like a secret', () => {
    const settings = Settings.parse({
      mcp: {
        servers: [
          { id: 'files', label: 'Files', transport: { kind: 'stdio', command: 'files-mcp', envAllowlist: ['FILES_ROOT', 'GITHUB_TOKEN', 'API_KEY', 'LANGUAGE'] } },
          { id: 'web', label: 'Web', transport: { kind: 'stdio', command: 'web-mcp', network: 'unrestricted' } },
          { id: 'off', label: 'Off', enabled: false, transport: { kind: 'stdio', command: 'x' } },
          { id: 'remote', label: 'Remote', transport: { kind: 'http', url: 'https://mcp.example/' } },
        ],
      },
      bots: [defaultBot(), { ...defaultBot(), id: 'clerk', name: 'Clerk' }],
    });
    const files = resolveServicePolicy(settings, 'mcp', 'files', env);
    expect(files).toMatchObject({
      botId: 'mcp-files',
      workspaceRoot: '/home/owner/.config/waivebot/mcp-work/files',
      readablePaths: [],
      writablePaths: [],
      network: { mode: 'off' },
      preset: 'ask',
    });
    expect(files?.envAllowlist).toContain('FILES_ROOT');
    expect(files?.envAllowlist).not.toContain('GITHUB_TOKEN');
    expect(files?.envAllowlist).not.toContain('API_KEY');
    // The app's own data and every bot's memory stay denied; it is given no bot's workspace.
    expect(files?.deniedPaths).toContain('/home/owner/.config/waivebot');
    expect(files?.deniedPaths).toContain('/home/owner/.config/waivebot/memory/clerk');
    expect(files?.deniedPaths).toContain('/home/owner/.ssh');
    expect(resolveServicePolicy(settings, 'mcp', 'web', env)?.network).toEqual({ mode: 'unrestricted' });
    // Switched off, not one that runs here, or unknown: no policy, so nothing is started.
    for (const id of ['off', 'remote', 'gone']) expect(resolveServicePolicy(settings, 'mcp', id, env), id).toBeNull();
  });

  it('signs and checks a webhook: the exact body, the routine\'s own secret, and a timestamp close to now', () => {
    const secret = 'canary-webhook-secret-7c1d';
    const body = new Uint8Array(Buffer.from('{"order":42}', 'utf8'));
    const nowMs = Date.parse('2026-12-05T10:00:00.000Z');
    const timestamp = String(nowMs / 1000);
    const signature = signWebhook(secret, timestamp, body);
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(signWebhook(secret, timestamp, '{"order":42}')).toBe(signature);
    const check = (over: Partial<Parameters<typeof verifyWebhookSignature>[0]>) => verifyWebhookSignature({ secret, timestamp, signature, rawBody: body, nowMs, ...over });
    expect(check({})).toBe('ok');
    expect(check({ rawBody: new Uint8Array(Buffer.from('{"order":43}', 'utf8')) })).toBe('bad-signature');
    expect(check({ secret: 'another-secret' })).toBe('bad-signature');
    expect(check({ secret: '' })).toBe('bad-signature');
    // The same request five minutes and a second later: a captured one cannot be replayed.
    expect(check({ nowMs: nowMs + 301_000 })).toBe('stale');
    expect(check({ nowMs: nowMs - 301_000 })).toBe('stale');
    expect(check({ nowMs: nowMs + 299_000 })).toBe('ok');
    // A fresh timestamp does not help without a signature made for it.
    expect(check({ timestamp: String(nowMs / 1000 + 10) })).toBe('bad-signature');
    for (const bad of [undefined, '', 'yesterday', '-5']) expect(check({ timestamp: bad }), String(bad)).toBe('malformed');
    for (const bad of [undefined, '', signature.slice(7), 'sha256=xyz', `sha1=${'a'.repeat(64)}`]) expect(check({ signature: bad }), String(bad)).toBe('malformed');
  });
});

describe('real: what is set up for a bot decides what it is offered, for the new tools too (contract)', () => {
  const base = (settings: Settings) => ({
    scheduler: { status: () => ({ available: false, onlyWhileOpen: true as const }) } as never,
    settings: () => settings,
    attachments: { available: () => false } as never,
  });

  it('reads search and the browser from their services, add-on servers from what is connected, skills and hand-offs from the bot', () => {
    const settings = Settings.parse({
      bots: [
        { ...defaultBot(), tools: ['read_file', 'mcp-files__list', 'mcp-down__x'], skills: ['weekly-report'], delegateTo: ['clerk', 'gone'] },
        { ...defaultBot(), id: 'clerk', name: 'Clerk' },
      ],
      mcp: { servers: [{ id: 'files', label: 'Files', transport: { kind: 'stdio', command: 'x' } }, { id: 'down', label: 'Down', transport: { kind: 'stdio', command: 'y' } }] },
    });
    const bot = settings.bots[0] ?? defaultBot();
    const configured = configuredFor(bot, {
      ...base(settings),
      search: { configured: () => true } as never,
      browser: { available: () => true } as never,
      mcp: { readyServerIds: () => ['files'], status: () => [] },
    });
    expect(configured).toMatchObject({ search: true, browser: true, skills: true, mcp: ['files'], fleet: true });
    // A bot with no skill switched on, nobody left to hand work to and no service to ask.
    const plain = configuredFor({ ...defaultBot(), delegateTo: ['gone'] }, base(settings));
    expect(plain).toMatchObject({ search: false, browser: false, skills: false, mcp: [], fleet: false });
    // A service that throws counts as not set up.
    const broken = configuredFor(bot, { ...base(settings), search: { configured: () => { throw new Error('down'); } } as never, browser: { available: () => { throw new Error('down'); } } as never, mcp: { readyServerIds: () => { throw new Error('down'); }, status: () => [] } });
    expect(broken).toMatchObject({ search: false, browser: false, mcp: [] });
    expect(NOTHING_CONFIGURED).toMatchObject({ search: false, browser: false, skills: false, mcp: [], fleet: false });
  });

  it('the profile says which way of working it is, and the standard one caps nothing and mends nothing', () => {
    expect(STANDARD_PROFILE).toMatchObject({ kind: 'standard', thinkingDial: 'model-default', tools: { maxOffered: null, overheadShare: null }, argRepair: false });
    const limits = Settings.parse({}).limits;
    expect(profileFor(limits).kind).toBe('standard');
    expect(profileFor(limits, { local: false }).kind).toBe('standard');
    expect(profileFor(limits, { local: true }).kind).toBe('local');
    // The owner's limits are laid over either profile.
    expect(profileFor({ ...limits, stepBudget: 7 }, { local: true }).stepBudget).toBe(7);
  });
});

describe('real: search merging and the runner command line (contract)', () => {
  it('real: two results for the same page are one, and providers take turns', () => {
    expect(dedupeKey('https://www.Example.com/a/?utm_source=x&b=1#top')).toBe(dedupeKey('http://example.com/a?b=1'));
    expect(dedupeKey('https://example.com/a')).not.toBe(dedupeKey('https://example.com/b'));
    const r = (url: string, title = url): { title: string; url: string; snippet: string } => ({ title, url, snippet: 'x'.repeat(400) });
    const merged = mergeResults([[r('https://a.example/1'), r('https://a.example/2'), r('https://a.example/3')], [r('https://www.a.example/1/', 'same page'), r('https://b.example/1')]], 4);
    expect(merged.map((result) => result.url)).toEqual(['https://a.example/1', 'https://a.example/2', 'https://b.example/1', 'https://a.example/3']);
    expect(merged.every((result) => result.snippet.length === SNIPPET_MAX_CHARS)).toBe(true);
    expect(mergeResults([], 5)).toEqual([]);
  });

  it('real: the runner is always bound to this computer, and one conversation gets one slot\'s share of the window', () => {
    const args = llamaServerArgs({ modelPath: '/models/m.gguf', port: 8123, contextTokens: 32_768, parallel: 4, backend: 'cpu' });
    expect(args.slice(args.indexOf('--host'), args.indexOf('--host') + 2)).toEqual(['--host', '127.0.0.1']);
    expect(args).toEqual(expect.arrayContaining(['--model', '/models/m.gguf', '--port', '8123', '--ctx-size', '32768', '--parallel', '4']));
    expect(usableWindow(32_768, 4)).toBe(8192);
    expect(usableWindow(16_384, 1)).toBe(16_384);
    expect(usableWindow(10_000, 3)).toBe(3333);
    expect(usableWindow(16_384, 0)).toBe(16_384);
  });
});
