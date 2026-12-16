import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGatewayCore } from '../../../src/agent-host/gateway/core/index';
import type { GatewayAdapter, GatewayAdapterContext, GatewayCore, GatewayCoreDeps, GatewayInbound, GatewayTarget, GatewayTurnArgs } from '../../../src/agent-host/gateway/types';
import { defaultBot } from '../../../src/shared/bots';
import type { BotDefinition } from '../../../src/shared/bots';
import type { ProviderErrorKind } from '../../../src/shared/events';
import type { GatewayPlatform, GatewayStatus } from '../../../src/shared/gateway';
import { Settings } from '../../../src/shared/settings';
import { ManualClock } from '../../fixtures/mockDiscord';
import { WAIT_MS } from '../../fixtures/waits';

/** A failure the fake adapter reports as "the connection is gone". */
export class LostConnection extends Error {}

export interface FakeMessage {
  id: string;
  target: GatewayTarget;
  text: string;
  edits: string[];
  first: boolean;
}

/** An adapter with no wire protocol: tests hand it messages and read back what the core sent. */
export class FakeAdapter implements GatewayAdapter {
  limits = { maxMessageChars: 2000, minEditIntervalMs: 1000, supportsEdit: true, typingRepeatMs: 4000 };
  readonly sent: FakeMessage[] = [];
  readonly typingCalls: GatewayTarget[] = [];
  ctx: GatewayAdapterContext | null = null;
  starts = 0;
  stops = 0;
  /** While true every send, edit and typing call fails as a lost connection. */
  offline = false;
  /** What `start` reports; replace to test a failing start. */
  onStart: (ctx: GatewayAdapterContext) => void = (ctx) => ctx.onState({ state: 'online', botName: 'Fake Bot', botUserId: 'BOT1' });
  private nextId = 1;

  constructor(readonly platform: GatewayPlatform = 'telegram') {}

  label = 'Fake';
  checkToken = (): Promise<{ ok: boolean }> => Promise.resolve({ ok: true });
  start(ctx: GatewayAdapterContext): Promise<void> {
    this.starts += 1;
    this.ctx = ctx;
    this.onStart(ctx);
    return Promise.resolve();
  }
  stop(): Promise<void> {
    this.stops += 1;
    return Promise.resolve();
  }
  send(target: GatewayTarget, text: string, options: { first: boolean }): Promise<string> {
    if (this.offline) return Promise.reject(new LostConnection('offline'));
    const id = `m${this.nextId}`;
    this.nextId += 1;
    this.sent.push({ id, target, text, edits: [], first: options.first });
    return Promise.resolve(id);
  }
  edit(_target: GatewayTarget, messageId: string, text: string): Promise<void> {
    if (this.offline) return Promise.reject(new LostConnection('offline'));
    const message = this.sent.find((m) => m.id === messageId);
    if (message === undefined) return Promise.reject(new Error('no such message'));
    message.text = text;
    message.edits.push(text);
    return Promise.resolve();
  }
  typing(target: GatewayTarget): Promise<void> {
    if (this.offline) return Promise.reject(new LostConnection('offline'));
    this.typingCalls.push(target);
    return Promise.resolve();
  }
  channels = (): { id: string; name: string }[] => [];
  lostConnection = (err: unknown): boolean => err instanceof LostConnection;

  /** Texts sent to one conversation, in order. */
  textsIn(channelId: string): string[] {
    return this.sent.filter((m) => m.target.channelId === channelId).map((m) => m.text);
  }

  private messageCounter = 1;
  /** A direct message from `user`; their conversation is `D<user>`. */
  dm(user: string, text: string, name = `Person ${user}`): void {
    this.deliver({ kind: 'dm', sender: { id: user, name, isBot: false }, conversationId: `D${user}`, target: { channelId: `D${user}` }, text });
  }
  /** Someone talking in a shared place, not to the bot. */
  chatter(user: string, place: string, text: string): void {
    this.deliver({ kind: 'message', sender: { id: user, name: `Person ${user}`, isBot: false }, conversationId: place, target: { channelId: place }, text, shared: true });
  }
  mention(user: string, place: string, text: string): void {
    this.deliver({ kind: 'mention', sender: { id: user, name: `Person ${user}`, isBot: false }, conversationId: place, target: { channelId: place }, text, shared: true });
  }
  deliver(partial: Omit<GatewayInbound, 'platform' | 'messageId'> & { messageId?: string }): void {
    const messageId = partial.messageId ?? `in${this.messageCounter}`;
    this.messageCounter += 1;
    this.ctx?.onInbound({ platform: this.platform, ...partial, messageId });
  }
}

export interface Turn {
  args: GatewayTurnArgs;
  emit(text: string): void;
  fail(kind: ProviderErrorKind, message: string): void;
  end(): void;
}

export interface Rig {
  core: GatewayCore;
  adapter: FakeAdapter;
  clock: ManualClock;
  turns: Turn[];
  statuses: GatewayStatus[];
  audits: { action: string; status: string; resource?: string; detail?: string }[];
  logs: string[];
  /** `<stateDir>/<platform>/state.json` is where an adapter remembers where it left off. */
  stateDir: string;
  /** Moves the manual clock in small steps while real network I/O happens, until `check` holds. */
  pump<T>(check: () => T | undefined | null | false, what?: string, stepMs?: number): Promise<T>;
  status(): GatewayStatus;
  /** Replaces this platform's settings and tells the core, as the host does. */
  setPlatform(patch: Record<string, unknown>): void;
  settings(): Settings;
}

export const OWNER = '1001';

/** The settings of a platform with one approved person (OWNER). */
export function platformSection(platform: GatewayPlatform, patch: Record<string, unknown> = {}): Record<string, unknown> {
  if (platform === 'discord') return { enabled: true, allowedUserIds: [OWNER], ...patch };
  return { enabled: true, senders: [{ userId: OWNER, name: 'Olivia', approvedAt: '2026-01-01T00:00:00.000Z' }], ...patch };
}

export const EFFECTS: Record<string, 'read' | 'write'> = { read_file: 'read', write_file: 'write', memory_search: 'read' };

export interface RigOptions {
  platform?: GatewayPlatform;
  section?: Record<string, unknown>;
  manualTurns?: boolean;
  noModel?: boolean;
  /** One value for both tokens; `tokens` sets them apart. */
  token?: string | null;
  tokens?: { bot: string | null; app?: string | null };
  bots?: BotDefinition[];
  adapter?: GatewayAdapter;
  /** A stand-in server for a real adapter. */
  apiBase?: string;
  pollMs?: number;
  fetch?: typeof fetch;
  /** The folder of an earlier rig, to stand for the app being opened again. */
  stateDir?: string;
  /** What a reply may be told from this computer; absent means the core has nothing to ask. */
  knowledge?: GatewayCoreDeps['knowledge'];
  /** Goals for the lead bot; absent means the core has no goal service to turn to. */
  goals?: GatewayCoreDeps['goals'];
}

export function makeRig(options: RigOptions = {}): Rig {
  const platform = options.platform ?? 'telegram';
  const adapter = (options.adapter as FakeAdapter | undefined) ?? new FakeAdapter(platform);
  const clock = new ManualClock();
  const turns: Turn[] = [];
  const statuses: GatewayStatus[] = [];
  const audits: Rig['audits'] = [];
  const logs: string[] = [];
  const bots = options.bots ?? [defaultBot()];
  const build = (patch: Record<string, unknown>): Settings =>
    Settings.parse({
      providers: options.noModel === true ? [] : [{ id: 'ollama', label: 'Ollama', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', local: true }],
      roles: options.noModel === true ? {} : { main: 'ollama/qwen3:8b' },
      integrations: { [platform]: platformSection(platform, patch) },
    });
  let settings = build(options.section ?? {});
  const stateDir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'wb-gateway-'));

  const runTurn = (args: GatewayTurnArgs): Promise<void> =>
    new Promise<void>((resolve) => {
      let done = false;
      const finish = (reason: 'stop' | 'error' | 'aborted'): void => {
        if (done) return;
        done = true;
        args.emit({ type: 'finish', reason });
        resolve();
      };
      args.signal.addEventListener('abort', () => finish('aborted'));
      const turn: Turn = {
        args,
        emit: (text) => args.emit({ type: 'text-delta', text }),
        fail: (kind, message) => {
          args.emit({ type: 'error', error: { kind, message } });
          finish('error');
        },
        end: () => finish('stop'),
      };
      turns.push(turn);
      if (options.manualTurns === true) return;
      const last = args.messages.at(-1)?.content;
      turn.emit(`You said: ${typeof last === 'string' ? last : ''}`);
      turn.end();
    });

  const core = createGatewayCore({
    settings: () => settings,
    resolveToken: (_platform, name) => {
      if (options.tokens !== undefined) return Promise.resolve(name === 'bot' ? options.tokens.bot : (options.tokens.app ?? null));
      return Promise.resolve(options.token === undefined ? (name === 'bot' ? 'bot-token' : 'app-token') : options.token);
    },
    runTurn,
    onStatus: (status) => statuses.push(structuredClone(status)),
    toolEffect: (name) => EFFECTS[name],
    bot: (id) => bots.find((b) => b.id === id),
    defaultBotId: () => 'assistant',
    audit: (entry) => audits.push(entry),
    fetch: options.fetch ?? (options.apiBase !== undefined ? (input, init) => fetch(input, init) : () => Promise.reject(new Error('the fake adapter makes no requests'))),
    ...(options.apiBase !== undefined ? { apiBases: { [platform]: options.apiBase } } : {}),
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
    stateDir,
    ...(options.knowledge !== undefined ? { knowledge: options.knowledge } : {}),
    ...(options.goals !== undefined ? { goals: options.goals } : {}),
    now: clock.now,
    timers: { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now },
    log: (message, err) => logs.push(`${message} ${err instanceof Error ? err.message : ''}`),
  });
  core.register(adapter);

  return {
    core,
    adapter,
    clock,
    turns,
    statuses,
    audits,
    logs,
    stateDir,
    async pump(check, what = 'condition', stepMs = 10) {
      const deadline = Date.now() + WAIT_MS;
      for (;;) {
        const value = check();
        if (value !== undefined && value !== null && value !== false) return value;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        clock.advance(stepMs);
        await new Promise((resolve) => setTimeout(resolve, 3));
      }
    },
    status: () => core.status(platform)[0] as GatewayStatus,
    setPlatform(patch) {
      settings = build({ ...(options.section ?? {}), ...patch });
      core.onSettingsChanged(settings);
    },
    settings: () => settings,
  };
}

/** Lets promise chains that are already resolvable run to the end. Time does not move. */
export async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

export function pairingCode(text: string | undefined): string {
  const code = /code is \*{0,2}([A-Z0-9]{8})\*{0,2}/.exec(text ?? '')?.[1];
  if (code === undefined) throw new Error(`no pairing code in: ${text}`);
  return code;
}
