import { ENGINE_LABELS, EngineId } from '../../../../shared/engines';
import type { EngineEntry, EngineMode, EngineStatus } from '../../../../shared/engines';
import type { Settings } from '../../../../shared/settings';

/**
 * The words and the small decisions of the "Your own coding programs" panel,
 * kept apart from the component so they can be tested without a page.
 */
export const ENGINES_COPY = {
  title: 'Your own coding programs',
  intro:
    'If you have Claude Code, Codex CLI or GitHub Copilot CLI installed, a bot can hand a coding task to it. The program is started just as you installed it and uses your own account with its maker, the same way as when you start it yourself.',
  /** The plain statement the owner must be able to read before switching one on. */
  statement: [
    'It runs with your own account and under its own rules. waivebot does not sign in for it and never reads or copies its sign-in.',
    'waivebot does not contain it: once started, the program decides by itself what it reads, changes and sends, in the folder it is given and possibly beyond. That is why waivebot asks you before every single run and shows you the exact program, options, folder and task.',
    'waivebot never starts it with an option that switches off the program\'s own safety questions.',
    'What the program reports back is treated as information only. It can never give a bot a permission or answer an approval.',
  ],
  untested:
    'Tried only with stand-in programs: this version of waivebot was built from each maker\'s public instructions and has not been run with the real Claude Code, Codex CLI or GitHub Copilot CLI. If a program does not start or its answer looks wrong, switch it off here.',
  review:
    'Only for bots whose changes you review first',
  reviewHelp:
    'With this on, a coding program works in a separate copy of the folder and you accept or reject each changed file afterwards. Switch on "Review its changes first" for the bot on the Bots page.',
  botsStepsTitle: 'Two more steps for each bot that should use a coding program',
  botsSteps: 'Both are on the Bots page: tick "Use one of your coding programs" under the bot\'s tools, and switch on "Review its changes first".',
  botsStepsNoReview: 'One more step for each bot that should use a coding program, on the Bots page: tick "Use one of your coding programs" under the bot\'s tools.',
  openBots: 'Open the Bots page',
  reviewOffWarning:
    'With this off, a coding program changes your real files directly and nothing can be taken back from here. Leave it on unless you are sure.',
  lookAgain: 'Look again',
  looking: 'Looking for the programs on this computer…',
  pick: 'Choose program',
  usePath: 'Use the one found automatically',
  saveFailed: 'The change could not be saved. Please try again.',
  statusFailed: 'This computer could not be checked for the programs just now.',
} as const;

export interface EngineCard {
  id: EngineId;
  label: string;
  found: boolean;
  enabled: boolean;
  /** The owner chose the program file by hand. */
  picked: boolean;
  /** The program file that would be started, when one is known. */
  path?: string;
  /** What the program printed about its version. Its own words: show as plain text only. */
  version?: string;
  statusText: string;
  /** The switch can be used: the program was found or a file was picked, or it is on and can be switched off. */
  canSwitch: boolean;
  modes: EngineMode[];
  mode: EngineMode;
  /** The owner chose to run it without this computer's container for programs. */
  runUncontained: boolean;
}

const DEFAULT_ENTRY: EngineEntry = { enabled: false, mode: 'headless', extraArgs: [], timeoutMinutes: 30, runUncontained: false };

export function statusText(card: Pick<EngineCard, 'found' | 'picked' | 'path'>, known: boolean): string {
  if (!known) return 'Not checked yet';
  if (card.found) return card.picked ? 'Found (the program you chose)' : 'Found on this computer';
  if (card.picked) return 'The program you chose did not answer. Choose the program file itself.';
  return 'Not found on this computer';
}

/** One card per program, in a fixed order, whatever the host answered. `statuses` null means "not asked yet". */
export function engineCards(settings: Settings, statuses: readonly EngineStatus[] | null): EngineCard[] {
  return EngineId.options.map((id) => {
    const entry = settings.engines.entries[id];
    const status = statuses?.find((row) => row.id === id);
    const picked = entry?.command !== undefined;
    const found = status?.found === true;
    const enabled = entry?.enabled === true;
    const path = status?.path ?? entry?.command;
    const base = { found, picked, ...(path !== undefined ? { path } : {}) };
    return {
      id,
      label: ENGINE_LABELS[id],
      ...base,
      enabled,
      ...(status?.version !== undefined && status.version !== '' ? { version: status.version } : {}),
      statusText: statusText(base, status !== undefined),
      canSwitch: enabled || found || picked,
      modes: status?.modes ?? ['headless'],
      mode: entry?.mode ?? 'headless',
      runUncontained: entry?.runUncontained === true,
    };
  });
}

function withEntry(settings: Settings, id: EngineId, change: (entry: EngineEntry) => EngineEntry): Settings {
  const current = settings.engines.entries[id] ?? DEFAULT_ENTRY;
  return { ...settings, engines: { ...settings.engines, entries: { ...settings.engines.entries, [id]: change(current) } } };
}

export const setEngineEnabled = (settings: Settings, id: EngineId, enabled: boolean): Settings => withEntry(settings, id, (entry) => ({ ...entry, enabled }));

/** `command` undefined goes back to the program found automatically. */
export function setEngineCommand(settings: Settings, id: EngineId, command: string | undefined): Settings {
  return withEntry(settings, id, (entry) => {
    const { command: _old, ...rest } = entry;
    return command === undefined ? rest : { ...rest, command };
  });
}

export const setEngineMode = (settings: Settings, id: EngineId, mode: EngineMode): Settings => withEntry(settings, id, (entry) => ({ ...entry, mode }));

export const setEngineUncontained = (settings: Settings, id: EngineId, runUncontained: boolean): Settings => withEntry(settings, id, (entry) => ({ ...entry, runUncontained }));

export const ENGINE_UNCONTAINED_LABEL = 'Run without the container';
export const ENGINE_UNCONTAINED_HELP =
  'Where this computer has a protective container for programs, a coding program is started inside it. There it can change only the folder it was given and cannot read its own sign-in in your home folder, so most of these programs need this switched on to work. It then runs as an ordinary program with everything your account can reach. The app never switches this on by itself.';

export interface EngineBotRow {
  id: string;
  name: string;
  ready: boolean;
  /** Plain words: "Ready", or what is still missing. */
  text: string;
}

/**
 * What switching a program on here does not do: a bot must also be given
 * the tool, and (unless the owner switched that rule off) have its changes
 * reviewed first. Both are on another page, so the panel says so and says
 * for each bot where it stands. Null while no program is switched on.
 */
export function engineBotSteps(settings: Settings): { title: string; text: string; bots: EngineBotRow[] } | null {
  if (!Object.values(settings.engines.entries).some((entry) => entry?.enabled === true)) return null;
  const needReview = settings.engines.requireReview;
  const bots = settings.bots.map((bot) => {
    const hasTool = !bot.chatOnly && bot.tools.includes('run_engine');
    const reviewed = bot.review === 'worktree';
    const missing = [...(hasTool ? [] : ['tick "Use one of your coding programs"']), ...(needReview && !reviewed ? ['switch on "Review its changes first"'] : [])];
    return { id: bot.id, name: bot.name, ready: missing.length === 0, text: missing.length === 0 ? 'Ready' : `Still to do: ${missing.join(', and ')}` };
  });
  return { title: needReview ? ENGINES_COPY.botsStepsTitle : ENGINES_COPY.botsStepsNoReview, text: needReview ? ENGINES_COPY.botsSteps : '', bots };
}

export const setRequireReview = (settings: Settings, requireReview: boolean): Settings => ({ ...settings, engines: { ...settings.engines, requireReview } });

export const MODE_LABELS: Readonly<Record<EngineMode, string>> = {
  headless: 'One task, then it ends (usual)',
  acp: 'Stay connected and let it ask before each step (preview)',
};
