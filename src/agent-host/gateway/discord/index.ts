import { discordOff } from '../../../shared/discord';
import type { DiscordStatus, DiscordTokenCheck } from '../../../shared/discord';
import { discordOwner } from '../../../shared/discordOwner';
import type { GatewayStatus } from '../../../shared/gateway';
import type { Settings } from '../../../shared/settings';
import type { GatewayClock } from '../core/clock';
import { createPlatformRunner } from '../core/platform';
import { createDiscordAdapter, DISCORD_TEXT } from './adapter';
import { systemClock } from './gatewayClient';
import { DiscordRestError } from './rest';
import type { DiscordIntegration, DiscordIntegrationDeps } from './types';

export type { DiscordIntegration, DiscordIntegrationDeps, DiscordTurnArgs } from './types';

/**
 * The Discord bot as the rest of the host knows it: a thin face over the
 * gateway core (core/platform.ts) with the Discord adapter (./adapter.ts)
 * underneath. Pairing, policy, queueing, pacing and splitting are the
 * core's; the wire protocol is the adapter's. What is left here is the shape
 * of the older interface: a status with servers in it, and a chat turn
 * without the gateway's extra fields.
 */

/** Timers and randomness, replaceable in tests. `now` comes from the deps. */
export type DiscordTimers = Partial<Omit<GatewayClock, 'now'>>;

const TOKEN_FORMAT = /^[A-Za-z0-9._-]{20,256}$/;

export function createDiscordIntegration(deps: DiscordIntegrationDeps): DiscordIntegration {
  return createDiscordIntegrationWithTimers(deps, {});
}

/** As createDiscordIntegration, with timers and randomness supplied by the caller. Tests use it to control time. */
export function createDiscordIntegrationWithTimers(deps: DiscordIntegrationDeps, timers: DiscordTimers): DiscordIntegration {
  const clock: GatewayClock = {
    now: deps.now ?? Date.now,
    setTimeout: timers.setTimeout ?? systemClock.setTimeout,
    clearTimeout: timers.clearTimeout ?? systemClock.clearTimeout,
    random: timers.random ?? systemClock.random,
  };
  const log = deps.log ?? (() => undefined);
  // Looked up at call time, so a test that replaces the global is honoured.
  const fetchImpl: typeof fetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const resolveIdentifyToken = deps.resolveIdentifyToken?.bind(deps);
  const onApprovalPress = deps.onApprovalPress?.bind(deps);
  /** The main process has decided that a result goes to this account; this is the same look once more, at the settings as they are now. */
  const mayPostResult = (ownerUserId: string): boolean => {
    const { background, integrations } = deps.getSettings();
    return !background.paused && integrations.discord.enabled && discordOwner(integrations.discord)?.userId === ownerUserId;
  };
  const maySendRequest = (ownerUserId: string): boolean => mayPostResult(ownerUserId) && deps.getSettings().integrations.discord.approvalsInDm;
  const adapter = createDiscordAdapter({ random: clock.random, mayPostResult, maySendRequest, ...(resolveIdentifyToken !== undefined ? { identifyToken: resolveIdentifyToken } : {}), ...(onApprovalPress !== undefined ? { onApprovalPress } : {}) });
  const tools = deps.gateway;

  let current: DiscordStatus = discordOff();

  function asDiscord(status: GatewayStatus): DiscordStatus {
    if (status.state === 'off') return discordOff();
    const { botUserId, applicationId } = runner.identity();
    return {
      state: status.state,
      ...(status.botName !== undefined ? { botName: status.botName } : {}),
      ...(botUserId !== undefined ? { botUserId } : {}),
      ...(applicationId !== undefined ? { applicationId } : {}),
      ...(status.inviteUrl !== undefined ? { inviteUrl: status.inviteUrl } : {}),
      ...(status.error !== undefined ? { error: status.error } : {}),
      guilds: status.state === 'error' ? [] : adapter.guilds(),
      pendingPairings: status.pendingPairings.map(({ code, userId, userName, expiresAt }) => ({ code, userId, userName, expiresAt })),
    };
  }

  const runner = createPlatformRunner(adapter, {
    settings: () => deps.getSettings(),
    resolveToken: (name) => (name === 'bot' ? deps.resolveToken() : Promise.resolve(null)),
    runTurn: (args) => {
      if (args.tier !== 'chat' && tools !== undefined) return tools.runTurn(args);
      // Chat only: exactly the turn Discord has always had, with no tool and no extra field.
      if (args.model === undefined) return Promise.reject(new Error('no model'));
      return deps.runTurn({ turnId: args.turnId, sessionId: args.sessionId, model: args.model, botId: args.botId, messages: args.messages, emit: args.emit, signal: args.signal });
    },
    onStatus: (status) => {
      current = asDiscord(status);
      deps.onStatus(current);
    },
    // Without the gateway's services no name is a tool, so nobody on Discord can be offered one.
    toolEffect: (name) => tools?.toolEffect(name),
    bot: (id) => tools?.bot(id),
    defaultBotId: () => tools?.defaultBotId() ?? 'assistant',
    audit: (entry) => tools?.audit(entry),
    fetch: fetchImpl,
    ...(deps.WebSocketImpl !== undefined ? { WebSocketImpl: deps.WebSocketImpl } : {}),
    ...(deps.apiBase !== undefined ? { apiBase: deps.apiBase } : {}),
    // The adapter keeps nothing on disk and never opens this.
    stateFile: '',
    ...(deps.historyFile !== undefined ? { historyFile: deps.historyFile } : {}),
    ...(deps.knowledge !== undefined ? { knowledge: deps.knowledge } : {}),
    ...(deps.goals !== undefined ? { goals: deps.goals } : {}),
    clock,
    log,
  });

  return {
    async checkToken(token: string): Promise<DiscordTokenCheck> {
      if (typeof token !== 'string' || !TOKEN_FORMAT.test(token.trim())) return { ok: false, error: DISCORD_TEXT.malformedToken };
      try {
        return await adapter.identify(token.trim(), { fetch: fetchImpl, log, ...(deps.apiBase !== undefined ? { apiBase: deps.apiBase } : {}) });
      } catch (err) {
        if (err instanceof DiscordRestError) return { ok: false, error: err.kind === 'auth' ? DISCORD_TEXT.badToken : err.message };
        return { ok: false, error: DISCORD_TEXT.unreachable };
      }
    },
    start: () => runner.start(),
    stop: () => runner.stop(),
    forgetConversations: () => runner.forgetConversations(),
    status: () => current,
    approvePairing: (code: string) => runner.approvePairing(code),
    denyPairing: (code: string) => runner.denyPairing(code),
    onSettingsChanged: (settings: Settings) => runner.onSettingsChanged(settings),
    postApproval: (message) => adapter.postApproval(message),
    editApproval: (edit) => adapter.editApproval(edit),
    postResult: (message) => adapter.postResult(message),
    withdrawResult: () => adapter.withdrawResult(),
  };
}
