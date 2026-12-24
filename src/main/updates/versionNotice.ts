import { isNewerVersion, parseVersion, RELEASES_ORIGIN, RELEASES_PATH, releasePageUrl } from '../../shared/updates';
import type { UpdateOutcome, UpdateStatus } from '../../shared/updates';
import type { Settings } from '../../shared/settings';

/**
 * Tells the owner that a newer version of the app has been published, once they switched that on.
 *
 * It asks one fixed page of the app's own project which release is the latest. That page answers with the address
 * of the release and nothing else is read: not the page, not its text. From the address only three numbers are
 * taken. So whatever stands there cannot put words into the app's window, and the page that is opened on the
 * owner's click is made from those numbers here.
 *
 * Nothing is downloaded and nothing is installed. The request says neither which version runs here nor anything
 * about the owner; what the other side sees is what it sees of any visitor (this computer's internet address).
 */

export const LOOK_EVERY_MS = 24 * 60 * 60_000;
/** After a look that brought no usable answer (no network yet, say). */
export const LOOK_AGAIN_MS = 60 * 60_000;
/** The clock is looked at this often. Not one long timer: a computer that slept would be a day late. */
export const TICK_MS = 10 * 60_000;
/** Not in the first moments of a start, when everything else is being loaded. */
export const FIRST_LOOK_MS = 30_000;
const TIMEOUT_MS = 15_000;

export interface VersionNoticeDeps {
  settings(): Settings;
  /** The version that is running. */
  current: string;
  fetch(url: string, init: { method: 'GET'; redirect: 'manual'; headers: Record<string, string>; signal: AbortSignal }): Promise<Pick<Response, 'status' | 'headers' | 'body'>>;
  openExternal(url: string): Promise<void>;
  onChanged(status: UpdateStatus): void;
  now(): number;
  /** Tests stand in for the site. Never set in the installed app. */
  origin?: string;
}

export interface VersionNotice {
  status(): UpdateStatus;
  /** Looks now, if the owner switched it on. Two calls at once make one request. */
  look(): Promise<UpdateStatus>;
  /** Opens the page of the newer version in the owner's browser. False when there is none, or it did not open. */
  open(): Promise<boolean>;
  onSettingsChanged(): void;
  dispose(): void;
}

/** What the address says that the page answered with. Exactly one shape counts, on the site that was asked. */
export function readLatest(status: number, location: string | null, origin: string): { version: string } | 'none' | null {
  if (status !== 302 || location === null || location.length > 300) return null;
  const rest = location.startsWith(origin) ? location.slice(origin.length) : location;
  if (rest === RELEASES_PATH) return 'none';
  const prefix = `${RELEASES_PATH}/tag/v`;
  const version = rest.startsWith(prefix) ? rest.slice(prefix.length) : '';
  return parseVersion(version) === null ? null : { version };
}

export function createVersionNotice(deps: VersionNoticeDeps): VersionNotice {
  const origin = deps.origin ?? RELEASES_ORIGIN;
  /** What is known, as the owner is told it. A newer version stays known when a later look finds no network. */
  let known: { at: number; outcome: UpdateOutcome; newest?: string } | null = null;
  let tried: { at: number; failed: boolean } | null = null;
  let running: { done: Promise<void>; stop: AbortController } | null = null;
  let wanted = deps.settings().updates.check;

  const status = (): UpdateStatus => ({
    current: deps.current,
    looking: running !== null,
    ...(known !== null ? { at: new Date(known.at).toISOString(), outcome: known.outcome, ...(known.newest !== undefined ? { newest: known.newest } : {}) } : {}),
  });

  const ask = async (signal: AbortSignal): Promise<{ outcome: UpdateOutcome; newest?: string }> => {
    try {
      const res = await deps.fetch(`${origin}${RELEASES_PATH}/latest`, { method: 'GET', redirect: 'manual', headers: { 'user-agent': 'waivebot', accept: 'text/html' }, signal });
      const found = readLatest(res.status, res.headers.get('location'), origin);
      // The page itself is not read.
      await res.body?.cancel().catch(() => undefined);
      if (found === null) return { outcome: 'failed' };
      if (found === 'none') return { outcome: 'none' };
      return isNewerVersion(found.version, deps.current) ? { outcome: 'newer', newest: found.version } : { outcome: 'current' };
    } catch {
      return { outcome: 'failed' };
    }
  };

  const look = async (): Promise<UpdateStatus> => {
    if (!deps.settings().updates.check) return status();
    if (running === null) {
      const stop = new AbortController();
      const mine = {
        stop,
        done: ask(AbortSignal.any([stop.signal, AbortSignal.timeout(TIMEOUT_MS)])).then((found) => {
          // Switched off, or closed, while the answer was on its way: it is not kept.
          if (stop.signal.aborted) return;
          running = null;
          const at = deps.now();
          tried = { at, failed: found.outcome === 'failed' };
          if (found.outcome !== 'failed' || known?.newest === undefined) known = { at, ...found };
          deps.onChanged(status());
        }),
      };
      running = mine;
      deps.onChanged(status());
    }
    await running.done;
    return status();
  };

  const due = (): boolean => {
    if (tried === null) return true;
    const waited = deps.now() - tried.at;
    // A clock that was set back must not put the next look off for as long as it was wrong.
    return waited < 0 || waited >= (tried.failed ? LOOK_AGAIN_MS : LOOK_EVERY_MS);
  };
  const tick = (): void => {
    if (!deps.settings().updates.check || !due()) return;
    void look();
  };

  const first = setTimeout(tick, FIRST_LOOK_MS);
  const every = setInterval(tick, TICK_MS);
  first.unref();
  every.unref();

  return {
    status,
    look,
    async open() {
      const url = known?.newest === undefined ? null : releasePageUrl(known.newest);
      if (url === null) return false;
      try {
        await deps.openExternal(url);
        return true;
      } catch {
        return false;
      }
    },
    onSettingsChanged() {
      const now = deps.settings().updates.check;
      if (now === wanted) return;
      wanted = now;
      if (now) {
        void look();
        return;
      }
      running?.stop.abort();
      running = null;
      known = null;
      tried = null;
      deps.onChanged(status());
    },
    dispose() {
      clearTimeout(first);
      clearInterval(every);
      running?.stop.abort();
    },
  };
}
