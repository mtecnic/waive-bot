import { commandsAreContained, commandsFullyContained, holdsAnyProgram, programsHeldOffline, RunnerCapabilities } from '../shared/sandbox';

/**
 * What the main process knows about the container that commands run in, and nothing it only hopes. The command
 * runner lives in the agent host and reports what it measured after really running a probe; every rule that lets a
 * command run without asking goes by this report. Until there is one, whenever the host is gone and from the moment
 * the runner becomes another one, every answer here is no, so that "every command asks" is the default and not the
 * exception.
 */
export interface RunnerFacts {
  /** A command can only change files it was given: enough for a standing yes to count. */
  commandsContained(): boolean;
  /** And it cannot read protected places: what a level relies on. */
  commandsFullyContained(): boolean;
  /** And it keeps in whatever a script tries: what "Full auto" relies on when it runs one without asking. */
  programsHeld(): boolean;
  /** Whether a program started with its network off is really kept offline (the rule on risky combinations). */
  programsHeldOffline(): boolean;
  /** The host is gone, or is another one by now: nothing is known, and an answer still on its way counts for nothing. */
  forget(): void;
  /** Drops what was known at once, then asks. */
  refresh(): void;
}

export function createRunnerFacts(deps: { ask(): Promise<unknown>; local(): boolean }): RunnerFacts {
  let known: RunnerCapabilities | null = null;
  let asked = 0;
  const forget = (): void => {
    known = null;
    asked += 1;
  };
  // Everything that runs somewhere else than in this computer's own container was only ever run against a stand-in.
  const says = (what: (capabilities: RunnerCapabilities | null) => boolean) => (): boolean => what(known) && deps.local();
  return {
    // Keyed on what the runner measured, never on the kind of computer (`holdsAnyProgram` says why it looks at the
    // container's kind too). While the container is still being checked the answer claims nothing, and the host says
    // so again when the check has ended.
    commandsContained: says(commandsAreContained),
    commandsFullyContained: says(commandsFullyContained),
    programsHeld: says(holdsAnyProgram),
    programsHeldOffline: says(programsHeldOffline),
    forget,
    refresh: () => {
      forget();
      const mine = asked;
      deps.ask().then(
        (value) => {
          if (mine !== asked) return;
          const parsed = RunnerCapabilities.safeParse(value);
          known = parsed.success ? parsed.data : null;
        },
        () => undefined,
      );
    },
  };
}
