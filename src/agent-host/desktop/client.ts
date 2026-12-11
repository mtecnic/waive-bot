import type { DesktopCommand, DesktopResult } from '../../shared/desktop';
import type { Settings } from '../../shared/settings';
import type { DesktopClient } from '../contracts';
import type { MainLink } from '../mainLink';

const UNREACHABLE: DesktopResult = { ok: false, reason: 'unavailable', message: 'The apps on the screen could not be reached. Try again in a moment.' };

/** How long what was learned about the driver is used before settings are looked at again. */
export const DESKTOP_PROBE_INTERVAL_MS = 15_000;

/** The names of the two desktop tools; a bot that lists neither is never a reason to ask main anything. */
const DESKTOP_TOOL_NAMES: readonly string[] = ['desktop_look', 'desktop_act'];

export interface DesktopClientOptions {
  /** Milliseconds; injectable so the probe's pacing can be tested without waiting. */
  now?: () => number;
}

/**
 * The host's end of desktop control. The driver lives in the main process;
 * this passes one command on and hands the answer back. Whether an app may
 * be looked at or touched is decided there, on the command itself, so
 * nothing on this side can reach a window main would refuse.
 *
 * `available()` starts as false and is only ever what main last said: a
 * main process without a driver, or with the feature off, answers
 * 'unavailable' or 'off' to everything. Because the tools are not offered
 * until it is true, something has to ask once without a tool call: when the
 * owner has switched the feature on and some bot lists a desktop tool, one
 * harmless "which windows" question is sent in the background, and asked
 * again only after the owner's desktop settings changed. With the feature
 * off nothing is sent at all.
 */
export interface HostDesktopClient extends DesktopClient {
  /**
   * The host has just started, or the owner's settings changed: ask main now instead of at the next turn, so
   * the first turn after switching the feature on is offered the tools and the first after switching it off is not.
   */
  refresh(): void;
}

export function createDesktopClient(link: Pick<MainLink, 'desktopCommand'> & Partial<Pick<MainLink, 'requestSettings'>>, options: DesktopClientOptions = {}): HostDesktopClient {
  const now = options.now ?? ((): number => Date.now());
  let available = false;
  let checkedAt: number | null = null;
  let probing = false;
  /** Settings changed while a question was under way: ask once more when it is back. */
  let again = false;
  /** The owner's desktop settings the last probe was made under. */
  let probedFor: string | null = null;

  const learn = (result: DesktopResult): void => {
    available = result.ok || (result.reason !== 'unavailable' && result.reason !== 'off');
  };

  const probe = async (): Promise<void> => {
    const requestSettings = link.requestSettings?.bind(link);
    if (requestSettings === undefined) return;
    let settings: Settings;
    try {
      settings = await requestSettings();
    } catch {
      return;
    }
    const bot = settings.bots.find((entry) => entry.tools.some((tool) => DESKTOP_TOOL_NAMES.includes(tool)));
    if (!settings.desktop.enabled || bot === undefined) {
      available = false;
      probedFor = null;
      return;
    }
    const key = JSON.stringify(settings.desktop);
    // Asked once per state of the owner's settings: every question is written to the activity log in main.
    if (key === probedFor) return;
    let result: DesktopResult;
    try {
      result = await link.desktopCommand(bot.id, { kind: 'windows' });
    } catch {
      return;
    }
    probedFor = key;
    learn(result);
  };

  const ask = (): void => {
    if (probing) {
      again = true;
      return;
    }
    probing = true;
    void probe().finally(() => {
      probing = false;
      if (again) {
        again = false;
        ask();
      }
    });
  };

  return {
    refresh(): void {
      checkedAt = now();
      ask();
    },
    available(): boolean {
      const at = now();
      if (!probing && (checkedAt === null || at - checkedAt >= DESKTOP_PROBE_INTERVAL_MS)) {
        checkedAt = at;
        ask();
      }
      return available;
    },
    async command(botId: string, command: DesktopCommand, signal?: AbortSignal): Promise<DesktopResult> {
      if (signal?.aborted === true) return { ok: false, reason: 'unavailable', message: 'Stopped.' };
      let result: DesktopResult;
      try {
        result = await link.desktopCommand(botId, command);
      } catch {
        return UNREACHABLE;
      }
      learn(result);
      return result;
    },
  };
}
