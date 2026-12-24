/**
 * Tests of modules that the phase 3 builders own, written with the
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
import { MainLink } from '../../src/agent-host/mainLink';
import type { ClientPort, ParentPortLike } from '../../src/agent-host/mainLink';
import { extraRoundsFor, STANDARD_PROFILE } from '../../src/agent-host/profile';
import { configuredFor, NOTHING_CONFIGURED } from '../../src/agent-host/tools/offer';
import { sessionKindOf } from '../../src/agent-host/transcriptStore';
import { mustAlwaysAsk, PRESET_RULES, resolveRequest } from '../../src/main/approvals/rules';
import { rawReleasePolicy, rawScopeOf } from '../../src/main/broker/credentialBroker';
import { mediaPermissionAllowed } from '../../src/main/mediaPermission';
import { connectorOAuthClientBinding, mcpOAuthBinding, mcpSignsIn, providerSignInRoute, relayBinding, serviceBinding, serviceOrigin, signInBinding } from '../../src/main/secretBinding';
import { botsUseBrowser, BROWSER_CHECK_NOTICE, startupBrowserCheck } from '../../src/main/startupChecks';
import { SCOPED_NAMESPACES, Vault } from '../../src/main/vault';
import { describeEntry, KIND_SENTENCES, kindLabel } from '../../src/renderer/src/features/activity/describe';
import { APPROVAL_DESCRIBERS } from '../../src/renderer/src/features/approvals/describers';
import { TOOL_COPY, TOOL_ORDER, TOOLS_NOT_BUILT } from '../../src/renderer/src/features/bots/botCopy';
import { addInsertedText, MAX_INSERTED_CHARS } from '../../src/renderer/src/features/chat/chatLogic';
import { kindOfSessionId, READ_ONLY_KINDS } from '../../src/renderer/src/features/chat/sessionKinds';
import { TOOL_WORDS } from '../../src/renderer/src/features/chat/statusCopy';
import { navItemsFor } from '../../src/renderer/src/shell/navItems';
import { ApprovalKind, DEFERRED_KINDS } from '../../src/shared/approvals';
import type { ApprovalRequestInput, Grant } from '../../src/shared/approvals';
import { AuditKind } from '../../src/shared/audit';
import { BotDefinition, defaultBot, DEFAULT_BOT_TOOLS } from '../../src/shared/bots';
import { CalendarChangeInput } from '../../src/shared/calendar';
import { MAX_CANVAS_TEXT_BYTES } from '../../src/shared/canvas';
import { DESKTOP_MANIFESTS, DesktopAction, DesktopAppManifest, DesktopCommand, desktopGrantKey, desktopPayload, DesktopSettings } from '../../src/shared/desktop';
import { egressDestinations, egressNotes, SCAN_NOTE } from '../../src/shared/egress';
import { EngineEntry, EngineId, EngineRunRequest, EngineSettings, FORBIDDEN_ENGINE_FLAGS, isForbiddenEngineExtraArg, isForbiddenEngineFlag } from '../../src/shared/engines';
import { FLOW_AGENT_BUDGET_DEFAULT, FLOW_AGENT_BUDGET_MAX, FlowDefinition, FlowStep } from '../../src/shared/flows';
import { FileSaveReplyReq, FileSaveTextReq, HostControlRequest, HostEvent, HostRpcCall, HostTestOverrides, IPC, ReviewDecideReq, ServiceSecretKind, VoiceTranscribeReq } from '../../src/shared/ipc';
import { MailboxConfig, MailQuery } from '../../src/shared/mail';
import { McpTransport } from '../../src/shared/mcp';
import { RELAY_BUILD_FLAGS, RELAY_PROTOCOL_VERSION, RELAY_URL, RelayEnvelope, RelaySettings } from '../../src/shared/relay';
import { ReviewDecision, WORKTREE_DIRNAME, WorktreeId } from '../../src/shared/review';
import { RunKind } from '../../src/shared/runs';
import { RunnerKind } from '../../src/shared/sandbox';
import { Settings, SETTINGS_VERSION, signInEntryValid } from '../../src/shared/settings';
import { isForbiddenSignInHost, SIGNIN_FORBIDDEN_HOSTS, signInConfigured, SignInRouteSettings } from '../../src/shared/signin';
import { ActionClass, BUILTIN_TOOL_NAMES, ToolUiPayload } from '../../src/shared/tools';
import { MAX_TTS_CHARS, MAX_VOICE_AUDIO_BYTES, VoiceEndpoint, VoiceSettings } from '../../src/shared/voice';
import { FakeCipher } from './oauth/helpers';

const NOW = new Date('2026-12-05T10:00:00.000Z');
const PHASE3_TOOLS = ['calendar_update', 'calendar_cancel', 'run_engine', 'desktop_look', 'desktop_act', 'research', 'research_checkpoint'] as const;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-p3-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// real: contracts that already hold
// ---------------------------------------------------------------------------

describe('real: settings version 5 (contract)', () => {
  it('starts with everything of phase 3 off or empty, with no address and no program in it', () => {
    const s = Settings.parse({});
    expect(SETTINGS_VERSION).toBe(8);
    expect(s.version).toBe(8);
    expect(s.engines).toEqual({ entries: {}, requireReview: true });
    expect(s.desktop).toEqual({ enabled: false, apps: [] });
    expect(s.voice).toEqual({ enabled: false, stt: { flavor: 'auto' }, tts: { flavor: 'auto' }, computerVoice: { rate: 1 }, readReplies: false, pushToTalkKey: 'F9', quickEntry: { enabled: false, accelerator: 'Alt+Space' } });
    expect(s.relay).toEqual({ enabled: false, features: { push: false, mailPush: false, inboundWebhooks: false, remoteApprovals: false } });
    expect(s.flows).toEqual([]);
    expect(s.integrations.signIn).toEqual({ chatgpt: { enabled: false, adapter: 'openai-responses', scopes: [] } });
    expect(s.browser.ownBrowser).toEqual({ enabled: false });
    expect(s.agent).toMatchObject({ executionBackend: 'local', presummary: false, learnedTimeouts: true });
    expect(s.agent.dockerImage).toBeUndefined();
    expect(s.mcp.clientMetadataUrl).toBeUndefined();
    expect(defaultBot()).toMatchObject({ review: 'off', allowRiskyCombination: false });
    expect(BotDefinition.parse({ id: 'clerk', name: 'Clerk' })).toMatchObject({ review: 'off', allowRiskyCombination: false });
    // With nothing set up the app still contacts nothing, and has nothing it cannot name.
    expect(egressDestinations(s)).toEqual([]);
    // The one thing it may reach that no setting names: the owner's own network, when asked to look there.
    expect(egressNotes(s)).toEqual([SCAN_NOTE]);
  });

  it('bounds what a coding program may be started with: its own file, and never an option that switches its safety checks off', () => {
    expect(EngineId.options).toEqual(['claude-code', 'codex', 'copilot']);
    expect(EngineEntry.parse({})).toEqual({ enabled: false, mode: 'headless', extraArgs: [], timeoutMinutes: 30, runUncontained: false });
    expect(EngineEntry.safeParse({ command: 'claude' }).success).toBe(false);
    expect(EngineEntry.safeParse({ command: './claude' }).success).toBe(false);
    expect(EngineEntry.safeParse({ command: '/usr/local/bin/claude' }).success).toBe(true);
    expect(EngineEntry.safeParse({ command: 'C:\\Tools\\codex.exe' }).success).toBe(true);
    expect(EngineEntry.safeParse({ timeoutMinutes: 241 }).success).toBe(false);
    expect(EngineEntry.safeParse({ extraArgs: Array.from({ length: 17 }, () => '--verbose') }).success).toBe(false);
    for (const flag of ['--dangerously-skip-permissions', '--dangerously-bypass-approvals-and-sandbox', '--yolo', '--full-auto', '--allow-all-tools', '--permission-mode=bypassPermissions', '--sandbox=danger-full-access', '--ASK-FOR-APPROVAL=never', '-c', '--config', '--add-dir=/']) {
      expect(isForbiddenEngineFlag(flag), flag).toBe(true);
      expect(EngineEntry.safeParse({ extraArgs: ['--model', 'x', flag] }).success, flag).toBe(false);
    }
    for (const flag of ['--model', 'sonnet', '--verbose', '--output-format=json']) expect(isForbiddenEngineFlag(flag), flag).toBe(false);
    // Attached values, letters run together and the same result by another route.
    const sideways = [
      '-sdanger-full-access',
      '-anever',
      '-a=never',
      '-csandbox_mode="danger-full-access"',
      '-capproval_policy="never"',
      '-C',
      '-C/home',
      '-S',
      '-vs',
      '-vsdanger-full-access',
      '--settings',
      '--settings={"permissions":{"defaultMode":"bypassPermissions"}}',
      '--setting-sources=user',
      '--allowedTools',
      '--allowed-tools=Bash',
      '--disallowedTools',
      '--permission-prompt-tool',
      '--mcp-config=x.json',
      '--strict-mcp-config',
      '--profile',
      '--profile=loose',
      '--oss',
      '--allow-tool=shell',
      '--allow-anything-new',
      '--dangerously-anything-new',
      '--cd=/',
      ' --yolo',
    ];
    for (const flag of sideways) {
      expect(isForbiddenEngineFlag(flag), flag).toBe(true);
      expect(EngineEntry.safeParse({ extraArgs: [flag] }).success, flag).toBe(false);
    }
    expect(EngineEntry.safeParse({ extraArgs: ['-sdanger-full-access', '-capproval_policy="never"'] }).success).toBe(false);
    expect(EngineEntry.safeParse({ extraArgs: ['--settings', '{"permissions":{"defaultMode":"bypassPermissions"}}'] }).success).toBe(false);
    // `-p` is this app's own "answer once" argument for two of the programs, and a profile picker in the third: never from settings.
    expect(isForbiddenEngineFlag('-p')).toBe(false);
    expect(isForbiddenEngineExtraArg('-p')).toBe(true);
    expect(isForbiddenEngineExtraArg('-P')).toBe(true);
    expect(isForbiddenEngineFlag('-ploose')).toBe(true);
    expect(EngineEntry.safeParse({ extraArgs: ['-p', 'loose'] }).success).toBe(false);
    for (const fine of ['-m', '-mbig', '-v', '-1', 'big', '--model=big', '--fake-record=/tmp/x']) {
      expect(isForbiddenEngineFlag(fine), fine).toBe(false);
      expect(EngineEntry.safeParse({ extraArgs: [fine] }).success, fine).toBe(true);
    }
    expect(FORBIDDEN_ENGINE_FLAGS.length).toBeGreaterThan(8);
    expect(EngineSettings.safeParse({ entries: { cursor: {} } }).success).toBe(false);
    expect(EngineRunRequest.safeParse({ engine: 'codex', task: 'x'.repeat(20_001), cwd: '/w', botId: 'assistant', runId: 'r1' }).success).toBe(false);
    expect(EngineRunRequest.safeParse({ engine: 'codex', task: 'Fix the failing test.', cwd: '/w', botId: 'assistant', runId: 'r1' }).success).toBe(true);
  });

  it('has no sign-in for an Anthropic, Google or xAI subscription: the schema itself refuses their hosts', () => {
    expect(SIGNIN_FORBIDDEN_HOSTS).toEqual(['anthropic.com', 'claude.ai', 'claude.com', 'accounts.google.com', 'gemini.google.com', 'x.ai']);
    for (const host of ['anthropic.com', 'console.anthropic.com', 'CLAUDE.AI', 'api.claude.com', 'accounts.google.com', 'gemini.google.com', 'api.x.ai', 'x.ai.']) expect(isForbiddenSignInHost(host), host).toBe(true);
    for (const host of ['auth.openai.com', 'chatgpt.com', 'notanthropic.com', 'anthropic.com.example.org', 'max.ai', 'google.com']) expect(isForbiddenSignInHost(host), host).toBe(false);
    for (const field of ['authUrl', 'tokenUrl', 'revokeUrl', 'apiBaseUrl'] as const) {
      expect(SignInRouteSettings.safeParse({ [field]: 'https://claude.ai/oauth' }).success, field).toBe(false);
      expect(SignInRouteSettings.safeParse({ [field]: 'https://console.anthropic.com/v1/oauth/token' }).success, field).toBe(false);
      expect(SignInRouteSettings.safeParse({ [field]: 'https://accounts.google.com/o/oauth2/v2/auth' }).success, field).toBe(false);
      expect(SignInRouteSettings.safeParse({ [field]: 'http://auth.example.com/x' }).success, field).toBe(false);
      expect(SignInRouteSettings.safeParse({ [field]: 'https://auth.example.com/x' }).success, field).toBe(true);
    }
    // There is no built-in client id and no built-in address: the route is not usable until the owner entered all of them.
    expect(signInConfigured(SignInRouteSettings.parse({}))).toBe(false);
    expect(signInConfigured(SignInRouteSettings.parse({ enabled: true, clientId: 'c', authUrl: 'https://a.example/auth', tokenUrl: 'https://a.example/token' }))).toBe(false);
    const whole = SignInRouteSettings.parse({ enabled: true, clientId: 'c', authUrl: 'https://a.example/auth', tokenUrl: 'https://a.example/token', apiBaseUrl: 'https://api.a.example/v1' });
    expect(signInConfigured(whole)).toBe(true);
    expect(signInConfigured({ ...whole, enabled: false })).toBe(false);
    expect(Settings.safeParse({ integrations: { signIn: { claude: {} } } }).data?.integrations.signIn).toEqual({ chatgpt: { enabled: false, adapter: 'openai-responses', scopes: [] } });
  });

  it('lets a provider be used through a sign-in only at that sign-in\'s own API address, as a bearer token, with no keys of its own', () => {
    const route = { enabled: true, clientId: 'c', authUrl: 'https://a.example/auth', tokenUrl: 'https://a.example/token', apiBaseUrl: 'https://api.a.example/v1' };
    const provider = { id: 'chatgpt', label: 'ChatGPT', adapter: 'openai-responses', baseUrl: 'https://api.a.example/v1', auth: 'bearer', local: false, signIn: 'chatgpt' };
    const withProvider = (over: Record<string, unknown>, routeOver: Record<string, unknown> = {}): boolean => Settings.safeParse({ providers: [{ ...provider, ...over }], integrations: { signIn: { chatgpt: { ...route, ...routeOver } } } }).success;
    expect(withProvider({})).toBe(true);
    // The page can write settings: it may not point a signed-in provider anywhere else.
    expect(withProvider({ baseUrl: 'https://evil.example/v1' })).toBe(false);
    expect(withProvider({ baseUrl: 'https://api.a.example/other' })).toBe(false);
    expect(withProvider({ auth: 'none' })).toBe(false);
    expect(withProvider({ adapter: 'openai-chat' })).toBe(false);
    expect(withProvider({ extraKeyIds: ['spare'] })).toBe(false);
    expect(withProvider({}, { apiBaseUrl: undefined })).toBe(false);
    expect(withProvider({ signIn: 'claude' })).toBe(false);
    const parsed = Settings.parse({ providers: [provider], integrations: { signIn: { chatgpt: route } } });
    expect(signInEntryValid(parsed.providers[0]!, parsed.integrations.signIn)).toBe(true);
    expect(providerSignInRoute(parsed, parsed.providers[0]!)).toBe('chatgpt');
    // A route that was switched off again releases nothing for its provider.
    const off = Settings.parse({ providers: [provider], integrations: { signIn: { chatgpt: { ...route, enabled: false } } } });
    expect(providerSignInRoute(off, off.providers[0]!)).toBeNull();
  });

  it('bounds workflows, voice, desktop control, mail folders, connector bodies and add-on sign-in', () => {
    const ask = { kind: 'ask', id: 'draft', botId: 'assistant', prompt: 'Write the summary.' };
    const flow = { id: 'weekly', name: 'Weekly summary', steps: [ask] };
    expect(FlowDefinition.parse(flow)).toMatchObject({ version: 1, description: '', enabled: true, budget: { maxAgentRuns: 128, maxParallel: 4, maxMinutes: 120 } });
    expect([FLOW_AGENT_BUDGET_DEFAULT, FLOW_AGENT_BUDGET_MAX]).toEqual([128, 1024]);
    expect(FlowDefinition.safeParse({ ...flow, steps: [] }).success).toBe(false);
    expect(FlowDefinition.safeParse({ ...flow, steps: [ask, ask] }).success).toBe(false);
    expect(FlowDefinition.safeParse({ ...flow, steps: Array.from({ length: 51 }, (_, i) => ({ ...ask, id: `s${i}` })) }).success).toBe(false);
    expect(FlowDefinition.safeParse({ ...flow, budget: { maxAgentRuns: 1025 } }).success).toBe(false);
    expect(FlowDefinition.safeParse({ ...flow, budget: { maxParallel: 17 } }).success).toBe(false);
    expect(FlowStep.parse({ kind: 'each', id: 'all', over: { from: 'list', items: ['a', 'b'] }, botId: 'assistant', prompt: 'Do {{item}}' })).toMatchObject({ maxParallel: 4, maxItems: 128 });
    expect(FlowStep.safeParse({ kind: 'each', id: 'all', over: { from: 'list', items: ['a'] }, botId: 'assistant', prompt: 'x', maxItems: 1025 }).success).toBe(false);
    expect(FlowStep.parse({ kind: 'until', id: 'fix', botId: 'assistant', goal: 'Make the tests pass.' })).toMatchObject({ maxTurns: 25, noProgressLimit: 3 });
    expect(FlowStep.safeParse({ kind: 'until', id: 'fix', botId: 'assistant', goal: 'x', maxTurns: 201 }).success).toBe(false);
    expect(FlowStep.parse({ kind: 'verify', id: 'check', of: 'draft', check: { kind: 'not-empty' } })).toMatchObject({ onFail: 'stop', retries: 0 });
    expect(FlowStep.safeParse({ kind: 'verify', id: 'check', of: 'draft', check: { kind: 'matches', pattern: 'x'.repeat(201) } }).success).toBe(false);
    expect(FlowStep.safeParse({ kind: 'verify', id: 'check', of: 'draft', check: { kind: 'not-empty' }, retries: 4 }).success).toBe(false);
    expect(FlowStep.safeParse({ kind: 'run-shell', id: 'x', command: 'rm -rf /' }).success).toBe(false);
    expect(Settings.safeParse({ flows: [flow, flow] }).success).toBe(false);
    expect(Settings.safeParse({ flows: Array.from({ length: 65 }, (_, i) => ({ ...flow, id: `f${i}` })) }).success).toBe(false);

    expect(VoiceEndpoint.safeParse({ baseUrl: 'http://speech.example.com' }).success).toBe(false);
    expect(VoiceEndpoint.safeParse({ baseUrl: 'http://127.0.0.1:8000' }).success).toBe(true);
    expect(VoiceEndpoint.safeParse({ baseUrl: 'https://speech.example.com/v1' }).success).toBe(true);
    expect(VoiceSettings.safeParse({ pushToTalkKey: 'F9; rm' }).success).toBe(false);
    expect([MAX_VOICE_AUDIO_BYTES, MAX_TTS_CHARS]).toEqual([25 * 1024 * 1024, 4000]);
    expect(VoiceTranscribeReq.safeParse({ mime: 'audio/webm;codecs=opus', bytes: new Uint8Array([1, 2]) }).success).toBe(true);
    expect(VoiceTranscribeReq.safeParse({ mime: 'text/html', bytes: new Uint8Array([1]) }).success).toBe(false);
    expect(VoiceTranscribeReq.safeParse({ mime: 'audio/webm', bytes: new Uint8Array(0) }).success).toBe(false);

    expect(DesktopSettings.safeParse({ apps: [{ appId: 'excel', access: 'everything' }] }).success).toBe(false);
    expect(DesktopSettings.safeParse({ apps: [{ appId: 'excel', access: 'interact' }] }).success).toBe(true);
    // No app has been reviewed for this build, so nothing can be controlled however the settings read.
    expect(DESKTOP_MANIFESTS).toEqual([]);
    expect(DesktopAppManifest.safeParse({ id: 'excel', name: 'Excel', match: { processName: 'EXCEL.EXE' }, reviewedOn: '2026-12-05', actions: ['click', 'type'], neverControls: ['Send'] }).success).toBe(true);
    expect(DesktopAppManifest.safeParse({ id: 'excel', name: 'Excel', match: { processName: 'EXCEL.EXE' }, reviewedOn: 'yesterday', actions: ['click'], neverControls: [] }).success).toBe(false);

    expect(MailboxConfig.parse({ id: 'office', label: 'Office', provider: 'gmail', address: 'office@example.com' })).toMatchObject({ folders: [], idle: true });
    expect(MailboxConfig.safeParse({ id: 'office', label: 'Office', provider: 'gmail', address: 'office@example.com', folders: Array.from({ length: 21 }, (_, i) => `F${i}`) }).success).toBe(false);
    expect(MailQuery.safeParse({ folder: 'Archive/2026' }).success).toBe(true);
    expect(MailQuery.safeParse({ folder: '' }).success).toBe(false);

    const http = { kind: 'http', url: 'https://mcp.example/mcp' };
    expect(McpTransport.parse(http)).toMatchObject({ auth: 'none' });
    expect(McpTransport.safeParse({ ...http, auth: 'oauth', oauthClientId: 'registered-1', oauthIssuer: 'https://id.example' }).success).toBe(true);
    expect(McpTransport.safeParse({ ...http, auth: 'dynamic' }).success).toBe(false);
    expect(Settings.safeParse({ mcp: { clientMetadataUrl: 'http://app.example/client.json' } }).success).toBe(false);
    expect(Settings.safeParse({ mcp: { clientMetadataUrl: 'https://app.example/client.json' } }).success).toBe(true);
    expect(Settings.safeParse({ agent: { executionBackend: 'podman' } }).success).toBe(false);
    expect(Settings.safeParse({ agent: { executionBackend: 'docker', dockerImage: 'node:22-slim' } }).success).toBe(true);
    expect(Settings.safeParse({ agent: { dockerImage: 'image; rm -rf /' } }).success).toBe(false);
    expect(Settings.safeParse({ agent: { dockerImage: '--privileged' } }).success).toBe(false);
  });

  it('lists every new place the app may contact, and says in words what it cannot list', () => {
    const s = Settings.parse({
      voice: { enabled: true, stt: { baseUrl: 'http://127.0.0.1:8000' }, tts: { baseUrl: 'https://speech.example.com/v1' } },
      integrations: { signIn: { chatgpt: { enabled: true, clientId: 'c', authUrl: 'https://auth.a.example/authorize', tokenUrl: 'https://auth.a.example/token', apiBaseUrl: 'https://api.a.example/v1' } } },
      mcp: { servers: [{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: 'https://mcp.example/mcp', auth: 'oauth', oauthIssuer: 'https://id.mcp.example' } }], clientMetadataUrl: 'https://app.example/client.json' },
      engines: { entries: { codex: { enabled: true } } },
    });
    const byHost = new Map(egressDestinations(s).map((entry) => [entry.host, entry]));
    expect(byHost.get('127.0.0.1:8000')).toMatchObject({ local: true });
    expect(byHost.get('speech.example.com')?.why).toContain('aloud');
    expect(byHost.get('auth.a.example')?.why).toContain('ChatGPT');
    expect(byHost.get('api.a.example')?.why).toContain('ChatGPT');
    expect(byHost.get('mcp.example')?.why).toContain('Remote');
    expect(byHost.get('id.mcp.example')?.why).toContain('signing in');
    expect(byHost.has('app.example')).toBe(true);
    expect(egressNotes(s)).toEqual([SCAN_NOTE, expect.stringContaining('Programs you run as engines connect by themselves')]);
    // Switched off, none of it is listed: nothing is contacted for a feature that is off.
    const off = Settings.parse({ ...JSON.parse(JSON.stringify(s)), voice: { ...s.voice, enabled: false }, engines: { entries: { codex: { enabled: false } } } });
    expect(egressDestinations(off).map((entry) => entry.host)).not.toContain('speech.example.com');
    expect(egressNotes(off)).toEqual([SCAN_NOTE]);
    // An add-on program that runs on this computer has no host to list: the list says it can connect by itself where it is not contained.
    const withProgram = Settings.parse({ mcp: { servers: [{ id: 'files', label: 'Local files', enabled: true, transport: { kind: 'stdio', command: 'node', args: ['server.js'] } }] } });
    expect(egressDestinations(withProgram)).toEqual([]);
    expect(egressNotes(withProgram)).toEqual([SCAN_NOTE, expect.stringMatching(/Add-on programs that run on this computer \("Local files"\).*can connect by itself/)]);
    const programOff = Settings.parse({ mcp: { servers: [{ id: 'files', label: 'Local files', enabled: false, transport: { kind: 'stdio', command: 'node', args: [] } }] } });
    expect(egressNotes(programOff)).toEqual([SCAN_NOTE]);
  });
});

describe('real: tools, approvals and the audit log know the new kinds (contract)', () => {
  it('names the seven new tools, switches none of them on for anyone, and has owner wording for each', () => {
    for (const name of PHASE3_TOOLS) {
      expect(BUILTIN_TOOL_NAMES, name).toContain(name);
      expect(DEFAULT_BOT_TOOLS as readonly string[], name).not.toContain(name);
      expect(TOOL_COPY[name].label.length, name).toBeGreaterThan(3);
      expect(TOOL_COPY[name].hint, name).not.toContain('_');
      expect(TOOL_WORDS[name], name).toBeDefined();
    }
    expect([...TOOL_ORDER, ...TOOLS_NOT_BUILT].sort()).toEqual([...BUILTIN_TOOL_NAMES].sort());
  });

  it('has an approval kind, an action class, a payload shape and an audit kind for each new thing a bot can do', () => {
    for (const kind of ['engine-run', 'desktop']) expect(ApprovalKind.options).toContain(kind);
    for (const action of ['engine-run', 'desktop-read', 'desktop-act']) expect(ActionClass.options).toContain(action);
    // Nothing of phase 3 is carried out later from the inbox: an engine run or a click is approved while someone watches, or not at all.
    expect(DEFERRED_KINDS).toEqual(['mail-send', 'calendar-event']);
    for (const kind of ['engine', 'desktop', 'review', 'flow', 'voice', 'relay', 'signin'] as const) {
      expect(AuditKind.options).toContain(kind);
      expect(KIND_SENTENCES[kind]).toMatch(/^[A-Z].*\.$/);
      expect(kindLabel(kind).length).toBeGreaterThan(3);
      expect(describeEntry({ kind, status: 'ok' }, undefined)).toContain(KIND_SENTENCES[kind]);
    }
    expect(ToolUiPayload.safeParse({ kind: 'engine', engine: 'codex', exitCode: null }).success).toBe(true);
    expect(ToolUiPayload.safeParse({ kind: 'engine', engine: 'codex', exitCode: 1 }).success).toBe(true);
    expect(ToolUiPayload.safeParse({ kind: 'desktop', app: 'Excel', action: 'click' }).success).toBe(true);
    expect(ToolUiPayload.safeParse({ kind: 'research', topic: 'suppliers', sources: 4 }).success).toBe(true);
    expect(RunKind.options).toContain('workflow');
    expect(RunnerKind.options).toContain('docker');
    expect(ServiceSecretKind.options).toEqual(['search', 'mcp', 'voice']);
    expect(Object.keys(APPROVAL_DESCRIBERS)).toEqual(expect.arrayContaining(['engine-run', 'desktop']));
  });

  it('a workflow step is a run nobody watches: its conversation is read-only and it gets no more rounds than a routine', () => {
    expect(sessionKindOf('flow-r1-draft')).toBe('workflow');
    expect(kindOfSessionId('flow-r1-draft')).toBe('workflow');
    expect(READ_ONLY_KINDS.has('workflow')).toBe(true);
    expect(extraRoundsFor(STANDARD_PROFILE, 'workflow')).toBe(extraRoundsFor(STANDARD_PROFILE, 'scheduled'));
  });

  const request = (over: Partial<ApprovalRequestInput>): ApprovalRequestInput => ({
    runId: 'r',
    taskId: 't',
    botId: 'assistant',
    kind: 'engine-run',
    action: 'engine-run',
    ruleKey: 'engine:codex',
    summary: 'Start Codex',
    payload: { tool: 'engine', engine: 'codex', program: '/usr/bin/codex', args: ['exec'], folder: '/w', task: 'Fix it.' },
    reason: '',
    unattended: false,
    alwaysAllowOffered: true,
    ...over,
  });
  const always = (ruleKey: string): Grant => ({ id: 'g', botId: 'assistant', ruleKey, scope: 'always-allow', createdAt: NOW.toISOString() });
  const forTask = (ruleKey: string): Grant => ({ id: 'g2', botId: 'assistant', ruleKey, scope: 'allow-for-task', taskId: 't', createdAt: NOW.toISOString() });
  const resolve = (req: ApprovalRequestInput, grants: Grant[], preset: 'locked' | 'ask' | 'auto' = 'auto') => resolveRequest({ preset, request: req, commandsContained: true, grants, nowMs: NOW.getTime() });

  it('every preset has a rule for the three new classes: a read-only bot gets none of it, and no mode waves a run or a click through', () => {
    expect([PRESET_RULES.locked['engine-run'], PRESET_RULES.ask['engine-run'], PRESET_RULES.auto['engine-run']]).toEqual(['deny', 'ask', 'ask']);
    expect([PRESET_RULES.locked['desktop-read'], PRESET_RULES.ask['desktop-read'], PRESET_RULES.auto['desktop-read']]).toEqual(['deny', 'allow', 'allow']);
    expect([PRESET_RULES.locked['desktop-act'], PRESET_RULES.ask['desktop-act'], PRESET_RULES.auto['desktop-act']]).toEqual(['deny', 'ask', 'ask']);
  });

  it('starting one of the owner\'s coding programs always asks: no "always", no "for this task", whatever the request claims', () => {
    const run = request({});
    expect(mustAlwaysAsk(run)).toBe('engine-run');
    expect(resolve(run, [always('engine:codex'), forTask('engine:codex')])).toEqual({ outcome: 'ask', mustAsk: 'engine-run' });
    // Filed under another class, the kind still gives it away.
    expect(mustAlwaysAsk(request({ action: 'shell' }))).toBe('engine-run');
    expect(resolve(run, [], 'locked')).toMatchObject({ outcome: 'deny' });
  });

  it('a click or keystroke in another app always asks; looking at an allowed app does not', () => {
    const act = request({ kind: 'desktop', action: 'desktop-act', ruleKey: desktopGrantKey('excel'), payload: desktopPayload('excel', { kind: 'click', element: 3 }, { n: 3, role: 'button', name: 'Save' }) });
    expect(mustAlwaysAsk(act)).toBe('desktop-act');
    expect(resolve(act, [always(desktopGrantKey('excel')), forTask(desktopGrantKey('excel'))])).toEqual({ outcome: 'ask', mustAsk: 'desktop-act' });
    expect(mustAlwaysAsk(request({ kind: 'desktop', action: 'write', ruleKey: desktopGrantKey('excel') }))).toBe('desktop-act');
    const look = request({ kind: 'desktop', action: 'desktop-read', ruleKey: desktopGrantKey('excel'), payload: { tool: 'desktop', appId: 'excel' } });
    expect(mustAlwaysAsk(look)).toBeNull();
    expect(resolve(look, [], 'ask')).toEqual({ outcome: 'allow', via: 'rule' });
    expect(resolve(look, [], 'locked')).toMatchObject({ outcome: 'deny' });
  });

  it('binds a desktop approval to one action on one numbered control of one app', () => {
    const save = { n: 3, role: 'button', name: 'Save' };
    const a = desktopPayload('excel', { kind: 'click', element: 3 }, save);
    expect(a).toEqual({ tool: 'desktop', appId: 'excel', action: { kind: 'click', element: 3 }, element: save });
    expect(desktopPayload('excel', { kind: 'click', element: 4 }, { ...save, n: 4 })).not.toEqual(a);
    expect(desktopPayload('word', { kind: 'click', element: 3 }, save)).not.toEqual(a);
    expect(desktopPayload('excel', { kind: 'type', element: 3, text: 'hello' }, save)).not.toEqual(desktopPayload('excel', { kind: 'type', element: 3, text: 'hello!' }, save));
    // Extra fields a caller holds about the control do not get into the payload.
    expect(desktopPayload('excel', { kind: 'click', element: 3 }, { ...save, value: 'secret' } as never)).toEqual(a);
    expect(desktopGrantKey('excel')).toBe('desktop:excel');
    // A command names a numbered control from the last look: never a position, a selector or a script.
    expect(DesktopCommand.safeParse({ kind: 'act', appId: 'excel', action: { kind: 'click', element: 3 } }).success).toBe(true);
    expect(DesktopCommand.safeParse({ kind: 'act', appId: 'excel', action: { kind: 'click', x: 10, y: 20 } }).success).toBe(false);
    expect(DesktopCommand.safeParse({ kind: 'act', appId: 'excel', action: { kind: 'script', code: 'x' } }).success).toBe(false);
    expect(DesktopAction.safeParse({ kind: 'key', key: 'Ctrl+S' }).success).toBe(true);
    expect(DesktopAction.safeParse({ kind: 'key', key: '{ENTER}^a{DEL}' }).success).toBe(false);
    expect(DesktopAction.safeParse({ kind: 'type', element: 1, text: 'x'.repeat(2001) }).success).toBe(false);
    expect(DesktopAction.safeParse({ kind: 'click', element: 201 }).success).toBe(false);
  });

  it('a calendar change carries the entry as the calendar holds it, and an update names what changes', () => {
    const before = { title: 'Dentist', start: '2026-12-10T09:00:00Z', end: '2026-12-10T10:00:00Z', attendees: [] };
    const base = { mailboxId: 'office', eventId: 'ev-1', before, notifyAttendees: false };
    expect(CalendarChangeInput.safeParse({ ...base, op: 'update', patch: { start: '2026-12-11T09:00:00Z' } }).success).toBe(true);
    expect(CalendarChangeInput.safeParse({ ...base, op: 'cancel' }).success).toBe(true);
    expect(CalendarChangeInput.safeParse({ ...base, op: 'update' }).success).toBe(false);
    expect(CalendarChangeInput.safeParse({ ...base, op: 'cancel', patch: { title: 'x' } }).success).toBe(false);
    expect(CalendarChangeInput.safeParse({ ...base, op: 'delete-all' }).success).toBe(false);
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
}
const newLink = (port: Port): MainLink => {
  const l = new MainLink(port, { onInit: () => undefined, onSettingsChanged: () => undefined, onClientPort: () => undefined, onRpc: () => Promise.resolve(null) }, { controlTimeoutMs: 40 });
  l.start();
  return l;
};

describe('real: the host protocol of phase 3 (contract)', () => {
  it('names a channel for every new call, each exactly once', () => {
    const names = Object.values(IPC);
    expect(new Set(names).size).toBe(names.length);
    for (const channel of ['review:decide', 'engines:pickBinary', 'flows:start', 'desktop:status', 'voice:transcribe', 'relay:setLicence', 'signIn:start', 'mcp:signIn', 'connectors:setOAuthClientSecret', 'mail:listFolders', 'files:saveText', 'insights:friction']) expect(names).toContain(channel);
    // No new channel hands back a token, a key or a recording: there is none named for it.
    const added = names.filter((name) => /^(review|engines|flows|desktop|voice|relay|signIn|files|insights):|^mcp:(signIn|signOut|cancelSignIn|authStatus)$|^connectors:(set|has)OAuthClientSecret$/.test(name));
    expect(added.filter((name) => /token|getSecret|readSecret|accessToken|download|recording/i.test(name))).toEqual([]);
  });

  it('accepts the new calls main makes of the host, with their bounds', () => {
    const ok = (call: unknown): boolean => HostRpcCall.safeParse(call).success;
    for (const method of ['review.status', 'review.list', 'engines.status', 'engines.detect', 'flows.runs', 'voice.status']) expect(ok({ method }), method).toBe(true);
    expect(ok({ method: 'review.decide', id: 'review-1', decisions: [{ path: 'src/a.ts', accept: true }] })).toBe(true);
    expect(ok({ method: 'review.decide', id: 'review-1', decisions: [] })).toBe(false);
    expect(ok({ method: 'review.decide', id: '../x', decisions: [{ path: 'a', accept: true }] })).toBe(false);
    // A decision is a path and yes or no. It carries no content.
    expect(ReviewDecision.safeParse({ path: 'a.ts', accept: 'yes' }).success).toBe(false);
    expect(Object.keys(ReviewDecision.parse({ path: 'a.ts', accept: true, content: 'smuggled' }))).toEqual(['path', 'accept']);
    expect(ReviewDecideReq.safeParse({ id: 'review-1', decisions: Array.from({ length: 2001 }, (_, i) => ({ path: `f${i}`, accept: true })) }).success).toBe(false);
    expect(ok({ method: 'flows.start', flowId: 'weekly', input: 'This week' })).toBe(true);
    expect(ok({ method: 'flows.start', flowId: 'Weekly!' })).toBe(false);
    expect(ok({ method: 'voice.transcribe', mime: 'audio/webm', bytes: new Uint8Array([1]) })).toBe(true);
    expect(ok({ method: 'voice.speak', text: 'x'.repeat(4001) })).toBe(false);
    expect(ok({ method: 'voice.test', kind: 'stt' })).toBe(true);
    expect(ok({ method: 'mail.listFolders', mailboxId: 'office' })).toBe(true);
    expect(ok({ method: 'files.readText', botId: 'assistant', path: 'notes/a.md' })).toBe(true);
    expect(ok({ method: 'files.saveText', botId: 'assistant', path: 'a.md', content: 'x', expectedHash: 'a'.repeat(64) })).toBe(true);
    expect(ok({ method: 'files.saveText', botId: 'assistant', path: 'a.md', content: 'x', expectedHash: 'nope' })).toBe(false);
    expect(ok({ method: 'friction.report', days: 30 })).toBe(true);
    expect(ok({ method: 'friction.report', days: 91 })).toBe(false);
    expect(FileSaveTextReq.safeParse({ botId: 'assistant', path: 'a.md', content: 'x'.repeat(MAX_CANVAS_TEXT_BYTES + 1), expectedHash: 'a'.repeat(64) }).success).toBe(false);
    // A reply is saved under one file name, never a path.
    for (const name of ['../a.md', 'a/b.md', 'a\\b.md', '..', '.', 'a\u0000.md', 'C:evil']) expect(FileSaveReplyReq.safeParse({ botId: 'assistant', name, content: 'x' }).success, JSON.stringify(name)).toBe(false);
    expect(FileSaveReplyReq.safeParse({ botId: 'assistant', name: 'Offer for Ana.md', content: 'x' }).success).toBe(true);
  });

  it('accepts what the host may ask of main, and the two new notices', () => {
    const ok = (message: unknown): boolean => HostControlRequest.safeParse(message).success;
    expect(ok({ type: 'policy.sandbox', requestId: 'r1', botId: 'assistant' })).toBe(true);
    expect(ok({ type: 'policy.sandbox', requestId: 'r1', botId: 'assistant', worktreeId: 'review-1' })).toBe(true);
    // The host names a review copy by id. It cannot name a path.
    for (const worktreeId of ['../etc', '/abs', 'a/b', 'a.b', '']) expect(ok({ type: 'policy.sandbox', requestId: 'r1', botId: 'assistant', worktreeId }), worktreeId).toBe(false);
    expect(ok({ type: 'desktop.command', requestId: 'r1', botId: 'assistant', command: { kind: 'windows' } })).toBe(true);
    expect(ok({ type: 'desktop.command', requestId: 'r1', botId: 'assistant', command: { kind: 'look', appId: 'excel', picture: true } })).toBe(true);
    expect(ok({ type: 'desktop.command', requestId: 'r1', botId: 'assistant', command: { kind: 'run', program: 'calc' } })).toBe(false);
    expect(ok({ type: 'browser.selfCheck', requestId: 'r1' })).toBe(true);
    expect(HostEvent.safeParse({ type: 'event', event: 'review.changed' }).success).toBe(true);
    expect(HostEvent.safeParse({ type: 'event', event: 'flows.changed' }).success).toBe(true);
    expect(WorktreeId.safeParse('review-1').success).toBe(true);
    expect(WORKTREE_DIRNAME).toBe('waivebot-worktrees');
  });

  it('carries the new test-only values, each bounded', () => {
    expect(HostTestOverrides.safeParse({ programPaths: { git: '/usr/bin/git', docker: '/tmp/mock-docker' }, engineTimeoutMs: 500, worktreeStaleMs: 0, imapIdleRefreshMs: 100, flowRetryDelayMs: 0 }).success).toBe(true);
    expect(HostTestOverrides.safeParse({ programPaths: { ssh: '/usr/bin/ssh' } }).success).toBe(false);
    expect(HostTestOverrides.safeParse({ engineTimeoutMs: 1 }).success).toBe(false);
  });

  it('the link asks for a bot\'s rules with a review copy only by id, and reads a desktop answer field by field', async () => {
    const port = new Port();
    const link = newLink(port);
    const plain = link.sandboxPolicy('assistant');
    expect(port.last('policy.sandbox')).not.toHaveProperty('worktreeId');
    port.deliver({ type: 'policy.sandbox', requestId: port.last('policy.sandbox').requestId, policy: null });
    expect(await plain).toBeNull();
    const moved = link.sandboxPolicy('assistant', { worktreeId: 'review-1' });
    expect(port.last('policy.sandbox')).toMatchObject({ botId: 'assistant', worktreeId: 'review-1' });
    port.deliver({ type: 'policy.sandbox', requestId: port.last('policy.sandbox').requestId, policy: { nonsense: true } });
    // A policy that does not parse is no policy.
    expect(await moved).toBeNull();

    const look = link.desktopCommand('assistant', { kind: 'look', appId: 'excel' });
    const sent = port.last('desktop.command');
    expect(sent).toMatchObject({ botId: 'assistant', command: { kind: 'look', appId: 'excel' } });
    port.deliver({
      type: 'desktop.result',
      requestId: sent.requestId,
      result: { ok: true, snapshot: { appId: 'excel', title: 'Book1', elements: [{ n: 1, role: 'button', name: 'Save', approved: true }, { n: 0, role: 'x', name: 'bad' }, 'junk'], truncated: false, screenshotSha256: 'not-a-hash', grant: 'always' } },
    });
    // Only the fields of the contract survive; nothing a window says about itself rides along.
    expect(await look).toEqual({ ok: true, snapshot: { appId: 'excel', title: 'Book1', elements: [{ n: 1, role: 'button', name: 'Save' }], truncated: false } });
    const act = link.desktopCommand('assistant', { kind: 'act', appId: 'excel', action: { kind: 'click', element: 1 } });
    port.deliver({ type: 'desktop.result', requestId: port.last('desktop.command').requestId, result: { ok: false, reason: 'made-up', message: 'x' } });
    expect(await act).toMatchObject({ ok: false, reason: 'unavailable' });
    const refused = link.desktopCommand('assistant', { kind: 'act', appId: 'excel', action: { kind: 'click', element: 1 } });
    port.deliver({ type: 'desktop.result', requestId: port.last('desktop.command').requestId, result: { ok: false, reason: 'needs-approval', message: 'Ask first.' } });
    expect(await refused).toEqual({ ok: false, reason: 'needs-approval', message: 'Ask first.' });

    const checked = link.browserSelfCheck();
    port.deliver({ type: 'browser.checked', requestId: port.last('browser.selfCheck').requestId, ok: 'yes' });
    // Only the literal `true` is a pass.
    expect(await checked).toEqual({ ok: false });
  });

  it('a relay envelope is strict and bounded, and no relay exists', () => {
    const envelope = { v: RELAY_PROTOCOL_VERSION, id: 'msg-00000001', from: 'a'.repeat(32), to: 'b'.repeat(32), kind: 'ping', seq: 1, sentAt: '2026-12-05T10:00:00.000Z', nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'AAAA' };
    expect(RelayEnvelope.safeParse(envelope).success).toBe(true);
    expect(RelayEnvelope.safeParse({ ...envelope, approved: true }).success).toBe(false);
    expect(RelayEnvelope.safeParse({ ...envelope, v: 2 }).success).toBe(false);
    expect(RelayEnvelope.safeParse({ ...envelope, kind: 'approve-everything' }).success).toBe(false);
    expect(RelayEnvelope.safeParse({ ...envelope, seq: 0 }).success).toBe(false);
    expect(RelayEnvelope.safeParse({ ...envelope, ciphertext: 'A'.repeat(87_401) }).success).toBe(false);
    expect(RelayEnvelope.safeParse({ ...envelope, from: 'not-a-device' }).success).toBe(false);
    expect(RELAY_URL).toBeNull();
    expect(RELAY_BUILD_FLAGS).toEqual({ push: false, mailPush: false, inboundWebhooks: false, remoteApprovals: false });
    // Whatever the owner switches on, a feature needs the build's flag too.
    expect(RelaySettings.parse({ enabled: true, features: { remoteApprovals: true } }).features.remoteApprovals).toBe(true);
    expect(RELAY_BUILD_FLAGS.remoteApprovals).toBe(false);
  });
});

describe('real: where the new secrets live and where each may go (contract)', () => {
  it('gives each new kind of secret a namespace of its own, with names only of its own form', async () => {
    expect(SCOPED_NAMESPACES).toEqual(['mailbox', 'connector', 'oauthclient', 'search', 'mcp', 'webhook', 'voice', 'signin', 'mcpoauth', 'relay', 'connectoroauth', 'maildav']);
    const vault = new Vault(dir, new FakeCipher());
    await vault.setScopedSecret('voice', 'stt', 'canary-voice', 'voice|stt|http://127.0.0.1:8000');
    expect(await vault.getScopedSecret('voice', 'stt', 'voice|stt|http://127.0.0.1:8000')).toBe('canary-voice');
    // Saved for one address, asked for another: nothing.
    expect(await vault.getScopedSecret('voice', 'stt', 'voice|stt|https://evil.example')).toBeNull();
    // The same name in another namespace is another entry.
    expect(await vault.getScopedSecret('relay', 'stt', 'voice|stt|http://127.0.0.1:8000')).toBeNull();
    await expect(vault.setScopedSecret('voice', 'microphone', 'x', 'b')).rejects.toThrow();
    await expect(vault.setScopedSecret('signin', 'claude', 'x', 'b')).rejects.toThrow();
    await expect(vault.setScopedSecret('mcpoauth', 'Remote/../x', 'x', 'b')).rejects.toThrow();
    await expect(vault.setScopedSecret('connectoroauth', 'shop:assistant', 'x', 'b')).rejects.toThrow();
    await expect(vault.setScopedSecret('relay', 'device', 'x', '')).rejects.toThrow();
    await vault.setScopedSecret('signin', 'chatgpt', 'canary-signin', 'b');
    await vault.setScopedSecret('relay', 'device', 'canary-relay', relayBinding('device'));
    // The provider-key calls never see any of them.
    expect(await vault.hasSecret('voice:stt')).toBe(false);
    expect(await vault.scopedSecretKeys('voice')).toEqual(['stt']);
    expect(await vault.scopedSecretKeys('signin')).toEqual(['chatgpt']);
  });

  it('binds each to where it may be used, so repointing a setting yields nothing', () => {
    const base = {
      voice: { enabled: true, stt: { baseUrl: 'http://127.0.0.1:8000/v1' }, tts: {} },
      mcp: { servers: [{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: 'https://mcp.example/mcp', auth: 'oauth' } }, { id: 'keyed', label: 'Keyed', transport: { kind: 'http', url: 'https://keyed.example/mcp', auth: 'bearer' } }] },
      connectors: [{ kind: 'http-api', id: 'shop', name: 'Shop', baseUrl: 'https://api.shop.example', auth: { type: 'oauth2', authorizationUrl: 'https://id.shop.example/auth', tokenUrl: 'https://id.shop.example/token', clientId: 'c-1', scopes: [], clientAuth: 'basic' } }],
      integrations: { signIn: { chatgpt: { enabled: true, clientId: 'c', authUrl: 'https://auth.a.example/authorize', tokenUrl: 'https://auth.a.example/token', apiBaseUrl: 'https://api.a.example/v1' } } },
    };
    const s = Settings.parse(base);
    expect(serviceBinding(s, 'voice', 'stt')).toBe('voice|stt|http://127.0.0.1:8000');
    // A half of voice with no address has nowhere a key could go; neither has a name that is not one of the two halves.
    expect(serviceBinding(s, 'voice', 'tts')).toBeNull();
    expect(serviceBinding(s, 'voice', 'remote')).toBeNull();
    // An add-on server the owner signs in to has no key of the typed kind, but it does have an origin for its token.
    expect(mcpSignsIn(s, 'remote')).toBe(true);
    expect(mcpSignsIn(s, 'keyed')).toBe(false);
    expect(serviceBinding(s, 'mcp', 'remote')).toBeNull();
    expect(serviceOrigin(s, 'mcp', 'remote')).toBe('https://mcp.example');
    expect(serviceBinding(s, 'mcp', 'keyed')).toBe('mcp|keyed|https://keyed.example');
    expect(mcpOAuthBinding(s, 'remote', 'https://id.mcp.example')).toBe('mcpoauth|remote|https://mcp.example|https://id.mcp.example');
    expect(mcpOAuthBinding(s, 'remote', 'https://other-issuer.example')).not.toBe(mcpOAuthBinding(s, 'remote', 'https://id.mcp.example'));
    expect(mcpOAuthBinding(s, 'keyed', 'https://id.mcp.example')).toBeNull();
    expect(mcpOAuthBinding(s, 'remote', 'not a url')).toBeNull();
    expect(connectorOAuthClientBinding(s, 'shop')).toBe('connectoroauth|shop|c-1|https://id.shop.example/token|basic');
    expect(connectorOAuthClientBinding(Settings.parse({ ...base, connectors: [{ ...base.connectors[0], auth: { ...base.connectors[0]!.auth, clientAuth: 'none' } }] }), 'shop')).toBeNull();
    expect(connectorOAuthClientBinding(s, 'nope')).toBeNull();
    expect(signInBinding(s, 'chatgpt')).toBe('signin|chatgpt|c|https://auth.a.example/authorize|https://auth.a.example/token|https://api.a.example|');
    const moved = Settings.parse({ ...base, integrations: { signIn: { chatgpt: { ...base.integrations.signIn.chatgpt, tokenUrl: 'https://auth.b.example/token' } } } });
    expect(signInBinding(moved, 'chatgpt')).not.toBe(signInBinding(s, 'chatgpt'));
    expect(signInBinding(Settings.parse({ ...base, integrations: { signIn: { chatgpt: { ...base.integrations.signIn.chatgpt, enabled: false } } } }), 'chatgpt')).toBeNull();
    expect(relayBinding('device')).toBe('relay|device');
  });

  it('the key of a speech service never leaves the main process as itself', () => {
    const s = Settings.parse({ voice: { enabled: true, stt: { baseUrl: 'https://speech.example.com' } } });
    const ask = { type: 'secret.resolve' as const, requestId: 'r', scope: 'service' as const, kind: 'voice' as const, id: 'stt' };
    expect(rawScopeOf(ask, s)).toBe('service-voice');
    expect(rawReleasePolicy(ask, s)).toBe(false);
  });
});

describe('real: small pieces of the shell (contract)', () => {
  it('simple mode leaves the power pages out of the rail; a review is listed when one waits or a bot is reviewed', () => {
    const views = (state: Parameters<typeof navItemsFor>[0]): string[] => navItemsFor(state).map((item) => item.view);
    const everyday = ['chat', 'approvals', 'bots', 'fleet', 'routines', 'mail', 'gateway', 'connectors', 'tools', 'memory', 'activity'];
    // Exactly the places of phase 2: nothing was added for someone who did not ask for more.
    expect(views({ simple: true, reviewsWaiting: 0, reviewedBots: 0 })).toEqual(everyday);
    expect(views({ simple: false, reviewsWaiting: 0, reviewedBots: 0 })).toEqual([...everyday.slice(0, -1), 'flows', 'power', 'activity']);
    expect(views({ simple: true, reviewsWaiting: 2, reviewedBots: 0 })).toContain('review');
    expect(views({ simple: true, reviewsWaiting: 0, reviewedBots: 1 })).toContain('review');
    expect(views({ simple: true, reviewsWaiting: 2, reviewedBots: 0 })).not.toContain('power');
  });

  it('what is spoken or typed into the quick-entry window lands in the message box as a draft, after what was typed', () => {
    expect(addInsertedText('', 'call the supplier')).toBe('call the supplier');
    expect(addInsertedText('Please', 'call the supplier')).toBe('Please call the supplier');
    expect(addInsertedText('Please ', '  call the supplier \n')).toBe('Please call the supplier');
    expect(addInsertedText('kept', '   ')).toBe('kept');
    // Words only: control characters do not ride along, and one insertion cannot flood the box.
    expect(addInsertedText('', 'a\u0000b\u001bc\nd')).toBe('abc\nd');
    expect(addInsertedText('', 'x'.repeat(MAX_INSERTED_CHARS + 50))).toHaveLength(MAX_INSERTED_CHARS);
  });

  it('the microphone is the one thing the app\'s own page may be given, and only while voice is on', () => {
    const isAppUrl = (url: string): boolean => url === 'file:///app/index.html';
    const ask = { permission: 'media', mediaTypes: ['audio'], isMainFrame: true, requestingUrl: 'file:///app/index.html' };
    expect(mediaPermissionAllowed(ask, { voiceEnabled: true, isAppUrl })).toBe(true);
    expect(mediaPermissionAllowed(ask, { voiceEnabled: false, isAppUrl })).toBe(false);
    for (const over of [
      { mediaTypes: ['video'] },
      { mediaTypes: ['audio', 'video'] },
      { mediaTypes: [] },
      { isMainFrame: false },
      { requestingUrl: 'https://evil.example/' },
      { requestingUrl: 'file:///app/other.html' },
      { permission: 'geolocation' },
      { permission: 'notifications' },
      { permission: 'display-capture' },
      { permission: 'clipboard-read' },
      { permission: 'mediaKeySystem' },
    ]) {
      expect(mediaPermissionAllowed({ ...ask, ...over }, { voiceEnabled: true, isAppUrl }), JSON.stringify(over)).toBe(false);
    }
  });

  it('P-367: the bots\' browser is checked once at start-up; a failure is said, a slow check does not hold the app back', async () => {
    const lines: string[] = [];
    const say = (message: string): void => void lines.push(message);
    expect(await startupBrowserCheck(() => Promise.resolve({ ok: true, detail: 'fine' }), say)).toBeNull();
    expect(lines.at(-1)).toContain('checked at start-up');
    expect(await startupBrowserCheck(() => Promise.resolve({ ok: false, detail: 'A browser window could not be opened (Error).' }), say)).toBe(BROWSER_CHECK_NOTICE);
    expect(lines.at(-1)).toContain('failed its start-up check');
    expect(await startupBrowserCheck(() => Promise.reject(new Error('boom')), say)).toBe(BROWSER_CHECK_NOTICE);
    const started = Date.now();
    expect(await startupBrowserCheck(() => new Promise(() => undefined), say, 30)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(lines.at(-1)).toContain('did not finish in time');
    // The owner's words: no internal name, and what still works.
    expect(BROWSER_CHECK_NOTICE).not.toMatch(/selfCheck|BrowserService|Electron/);
    expect(BROWSER_CHECK_NOTICE).toContain('Everything else works');
    // Checked only when some bot could browse at all: a tool on its list, and the network not off.
    const browsing = { ...defaultBot(), tools: ['read_file', 'browser_open'], network: { mode: 'unrestricted' as const } };
    expect(botsUseBrowser(Settings.parse({}))).toBe(false);
    expect(botsUseBrowser(Settings.parse({ bots: [browsing] }))).toBe(true);
    expect(botsUseBrowser(Settings.parse({ bots: [{ ...browsing, network: { mode: 'off' } }] }))).toBe(false);
    expect(botsUseBrowser(Settings.parse({ bots: [{ ...browsing, chatOnly: true }] }))).toBe(false);
    expect(botsUseBrowser(Settings.parse({ bots: [{ ...browsing, tools: ['web_fetch'] }] }))).toBe(false);
  });

  it('what is set up for a bot now also says which coding programs are ready and whether the desktop can be reached', () => {
    const settings = Settings.parse({});
    const base = { scheduler: { status: () => ({ available: true, onlyWhileOpen: true as const }) } as never, settings: () => settings, attachments: { available: () => true } as never };
    expect(NOTHING_CONFIGURED).toMatchObject({ engines: [], desktop: false });
    expect(configuredFor(defaultBot(), base)).toMatchObject({ engines: [], desktop: false });
    const ready = configuredFor(defaultBot(), { ...base, engines: { ready: () => ['codex'] } as never, desktop: { available: () => true } as never });
    expect(ready).toMatchObject({ engines: ['codex'], desktop: true });
    // A service that cannot answer counts as not set up.
    const broken = configuredFor(defaultBot(), { ...base, engines: { ready: () => { throw new Error('x'); } } as never, desktop: { available: () => { throw new Error('x'); } } as never });
    expect(broken).toMatchObject({ engines: [], desktop: false });
  });
});

