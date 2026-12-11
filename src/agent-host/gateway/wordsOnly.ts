import { programsHeldOffline } from '../../shared/sandbox';
import type { RunnerCapabilities } from '../../shared/sandbox';
import type { Settings } from '../../shared/settings';
import { trifectaGate } from '../../shared/trifecta';

/**
 * SEC5 on messaging: whether a bot answers people on a messaging platform
 * in words only, because it reads strangers' content, holds private data
 * and has a way out, all at once, without the owner's yes for that.
 *
 * One function for every place that asks, so that a reply on messaging and
 * a goal started from messaging are judged the same way: with the one fact
 * the command runner measured on this computer (a local add-on program
 * whose network is off is really kept offline), and only where commands
 * run on this computer. While the runner has not answered, nothing counts
 * as measured, which is the strict answer.
 */
export function messagingWordsOnly(settings: Settings, botId: string, runnerSays: RunnerCapabilities | null | undefined): boolean {
  return trifectaGate(settings, botId, { programsHeldOffline: programsHeldOffline(runnerSays) && settings.agent.executionBackend === 'local' }).gatewayWordsOnly;
}
