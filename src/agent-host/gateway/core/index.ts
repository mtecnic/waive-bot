import { join } from 'node:path';
import { gatewayOff } from '../../../shared/gateway';
import type { GatewayPlatform } from '../../../shared/gateway';
import type { GatewayAdapter, GatewayCore, GatewayCoreDeps } from '../types';
import { clockFrom } from './clock';
import { createPlatformRunner } from './platform';
import type { PlatformRunner } from './platform';

/**
 * The messaging gateway: one runner per platform (core/platform.ts), all in
 * the agent host's own process. It owns no listening port; every connection
 * is made outwards by an adapter (long polling or an outbound socket), so
 * there is nothing on this computer for anyone to connect to (SEC3).
 *
 * Tested against stand-in servers only. No adapter has been run against the
 * real Discord, Telegram or Slack from this code base's test suite.
 */
export function createGatewayCore(deps: GatewayCoreDeps): GatewayCore {
  const adapters = new Map<GatewayPlatform, GatewayAdapter>();
  const runners = new Map<GatewayPlatform, PlatformRunner>();
  const clock = clockFrom(deps.timers, deps.now);

  function runner(platform: GatewayPlatform): PlatformRunner | undefined {
    const existing = runners.get(platform);
    if (existing !== undefined) return existing;
    const adapter = adapters.get(platform);
    if (adapter === undefined) return undefined;
    const apiBase = deps.apiBases?.[platform];
    const made = createPlatformRunner(adapter, {
      settings: deps.settings,
      // With the broker on, a handle arrives in place of the token and only the broker's fetch can use it.
      resolveToken: (name) => deps.resolveToken(platform, name, deps.brokerFetch !== undefined ? 'broker' : undefined),
      runTurn: deps.runTurn,
      onStatus: deps.onStatus,
      toolEffect: deps.toolEffect,
      bot: deps.bot,
      defaultBotId: deps.defaultBotId,
      audit: deps.audit,
      fetch: deps.brokerFetch ?? deps.fetch,
      ...(deps.WebSocketImpl !== undefined ? { WebSocketImpl: deps.WebSocketImpl } : {}),
      ...(apiBase !== undefined ? { apiBase } : {}),
      ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
      stateFile: join(deps.stateDir, platform, 'state.json'),
      historyFile: join(deps.stateDir, platform, 'conversations.json'),
      ...(deps.knowledge !== undefined ? { knowledge: deps.knowledge } : {}),
      ...(deps.goals !== undefined ? { goals: deps.goals } : {}),
      clock,
      log: deps.log,
    });
    runners.set(platform, made);
    return made;
  }

  return {
    register(adapter) {
      adapters.set(adapter.platform, adapter);
      runners.delete(adapter.platform);
    },
    start: async (platform) => {
      await runner(platform)?.start();
    },
    stop: async (platform) => {
      // The owner's own disconnect: what was said to this bot is not kept for whichever bot comes next.
      const r = runner(platform);
      await r?.stop();
      await r?.forgetConversations();
    },
    stopAll: async () => {
      await Promise.all([...runners.values()].map((r) => r.stop()));
    },
    conversationsSettled: async () => {
      await Promise.all([...runners.values()].map((r) => r.conversationsSettled()));
    },
    status: (platform) => (platform !== undefined ? [runners.get(platform)?.status() ?? gatewayOff(platform)] : [...adapters.keys()].map((p) => runners.get(p)?.status() ?? gatewayOff(p))),
    checkToken: (platform, tokens) => runner(platform)?.checkToken(tokens) ?? Promise.resolve({ ok: false, error: 'This messaging service is not available in this version.' }),
    approvePairing: (platform, code) => runners.get(platform)?.approvePairing(code) ?? false,
    denyPairing: (platform, code) => runners.get(platform)?.denyPairing(code),
    onSettingsChanged: (settings) => {
      for (const r of runners.values()) r.onSettingsChanged(settings);
    },
  };
}
