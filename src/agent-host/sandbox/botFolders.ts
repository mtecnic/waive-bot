import { readdir } from 'node:fs/promises';
import { isAbsolute, join, parse, relative } from 'node:path';
import type { SandboxPolicy } from '../../shared/sandbox';
import type { Settings } from '../../shared/settings';

/**
 * The folders a bot can put a file into, asked for at the moment something is about to be started outside every
 * container (hostProbe.ts). Whoever knows the bots says so here, once: the agent host as soon as it has its
 * settings, before it builds anything that looks for a program (index.ts).
 */
export type BotFolders = () => Promise<readonly string[]>;

let ask: BotFolders | null = null;
let unknown = 0;

/** Says how the folders are found out. Asked every time, so the answer must be the one that holds then. */
export function setBotFolders(next: BotFolders | null): void {
  ask = next;
}

/** The folders as they are now, or null when nobody can say. Then every place has to be taken for a bot's. */
export async function botFoldersNow(): Promise<readonly string[] | null> {
  try {
    if (ask !== null) return await ask();
  } catch {
    // Not known, as if nobody had been named to ask.
  }
  unknown += 1;
  return null;
}

/**
 * How often the folders were not known so far. A look that ends as "there is none" after this has gone up says
 * nothing about the computer, and must not be remembered or acted on.
 */
export function timesUnknown(): number {
  return unknown;
}

/**
 * How long main's answer is used while the settings stay the same ones. Changed settings are asked about at once,
 * and the folders the settings name are on the list whatever main said. What is left is a default folder that moves.
 */
export const RULES_FRESH_MS = 60_000;
/** After main stayed silent for all the tries: how long nobody waits for it again. Every look would, one after the other. */
export const SILENT_MS = 10_000;
/** Main is asked again this often before the folders count as unknown. Each try has a time limit of its own (MainLink). */
const TRIES = 6;
const PAUSE_MS = 1000;

/** The folders of a policy a bot can put a file into. */
export type WritablePlaces = Pick<SandboxPolicy, 'workspaceRoot' | 'writablePaths' | 'scratchDir'>;

export interface BotFolderSources {
  settings(): Settings | null;
  /** What a bot's rules, as main resolves them now, let it write to. Null: it can use no folder. Rejects when main did not answer. */
  policy(botId: string): Promise<WritablePlaces | null>;
  /** The app's own data: the scratch folders of the bots and the working folders of add-ons and coding programs. */
  dataDir: string;
  homeDir: string;
  /** The folders the Windows container has a record of. */
  recorded(): Promise<readonly string[]>;
  /** Where Windows keeps a folder for each container (see `containerFolders`). By itself the one of this PC, and null anywhere but on Windows. */
  packagesDir?: string | null;
  now?(): number;
  pause?(ms: number): Promise<void>;
}

/**
 * Windows gives every container a folder of its own in the owner's profile, and what runs in the container may write
 * there whatever rights it was given elsewhere. Those of this app are known by their names (`containerNameFor`).
 */
async function containerFolders(packagesDir: string | null): Promise<string[]> {
  if (packagesDir === null) return [];
  try {
    return (await readdir(packagesDir)).filter((name) => /^waivebot\./i.test(name)).map((name) => join(packagesDir, name));
  } catch (err) {
    // Not there: no container was ever made. There and not to be read: any of it may be one.
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : [packagesDir];
  }
}

/**
 * The folders of all bots by the settings and by what main says they may use. At the start of the app main may not
 * have answered yet: this waits for it, so that a look for a program that comes too early starts nothing, and does
 * not end as "there is no such program" for the rest of the run either.
 */
export function createBotFolders(sources: BotFolderSources): BotFolders {
  const now = sources.now ?? Date.now;
  const pause = sources.pause ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const packagesDir = sources.packagesDir !== undefined ? sources.packagesDir : process.platform === 'win32' ? join(process.env['LOCALAPPDATA'] ?? join(sources.homeDir, 'AppData', 'Local'), 'Packages') : null;
  let known: { of: Settings; at: number; dirs: string[] } | null = null;
  let silent: { of: Settings | null; until: number; err: unknown } | null = null;
  let asking: Promise<string[]> | null = null;

  /** What the settings name, also where main gives the bot no such folder now: it may have had it. Not one that no bot ever gets, such as the whole drive or the home folder: that would leave the owner without any program. */
  const named = (bot: Settings['bots'][number]): string[] =>
    [...(bot.workspaceRoot !== undefined ? [bot.workspaceRoot] : []), ...bot.extraFolders.filter((folder) => folder.write).map((folder) => folder.path)].filter((path) => {
      if (!isAbsolute(path) || parse(path).root === path) return false;
      const home = relative(path, sources.homeDir);
      return home !== '' && (home.startsWith('..') || isAbsolute(home));
    });

  const askMain = async (): Promise<string[]> => {
    if (silent !== null && silent.of === sources.settings() && now() < silent.until) throw silent.err;
    for (let left = TRIES; ; ) {
      const of = sources.settings();
      if (of === null) throw new Error('the settings are not there yet');
      if (known !== null && known.of === of && now() - known.at < RULES_FRESH_MS) return known.dirs;
      try {
        const at = now();
        const rules = await Promise.all(of.bots.map((bot) => sources.policy(bot.id)));
        // Changed while main was asked: the answers may belong to either. Not for ever: nothing else would run meanwhile.
        if (sources.settings() !== of) {
          if ((left -= 1) > 0) continue;
          throw new Error('the settings changed at every look');
        }
        const dirs = of.bots.flatMap((bot, index) => {
          const policy = rules[index];
          return [...named(bot), ...(policy === null || policy === undefined ? [] : [policy.workspaceRoot, ...policy.writablePaths, policy.scratchDir])];
        });
        known = { of, at, dirs };
        return dirs;
      } catch (err) {
        // No answer this time. What main said a moment ago about these same settings is better than knowing nothing.
        if (known !== null && known.of === sources.settings()) {
          known.at = now() - RULES_FRESH_MS + SILENT_MS;
          return known.dirs;
        }
        left -= 1;
        if (left <= 0) {
          silent = { of, until: now() + SILENT_MS, err };
          throw err;
        }
        await pause(PAUSE_MS);
      }
    }
  };

  return async () => {
    asking ??= askMain().finally(() => {
      asking = null;
    });
    return [...new Set([sources.dataDir, ...(await asking), ...(await sources.recorded()), ...(await containerFolders(packagesDir))])];
  };
}
