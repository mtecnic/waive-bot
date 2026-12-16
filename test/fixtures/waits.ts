/**
 * Waiting, in tests.
 *
 * A test waits for the thing it checks and never for a length of time: a fixed sleep is too short on a slow
 * machine (a hosted Windows runner is several times slower than a desk, and its timers are coarse: a 5 ms
 * sleep takes about 16) and wasted time on a fast one. The numbers here are limits for a failure, not
 * delays: a wait ends the moment its condition holds.
 *
 * Nothing here needs the test runner, so the runner's own configuration (vitest.config.ts) reads the same
 * numbers.
 */

/** A hosted runner, or Windows anywhere: the limits are longer there and nowhere else. */
export const SLOW_MACHINE = process.platform === 'win32' || (process.env['CI'] ?? '') !== '';

/**
 * The longest a test waits for something that is on its way. Always less than the limit for a whole test
 * (TEST_LIMIT_MS), so a wait that fails says what it waited for instead of "test timed out".
 */
export const WAIT_MS = SLOW_MACHINE ? 15_000 : 5_000;

/** The limit for one test and for one hook, unless the test gives its own. A real hang still fails, at this. */
export const TEST_LIMIT_MS = SLOW_MACHINE ? 30_000 : 10_000;

/** The options for `vi.waitFor` and `expect.poll`, whose own limit is one second. */
export const WAIT = { timeout: WAIT_MS, interval: 10 } as const;

/** Waits until `check` gives something other than false, null or undefined, and returns it. The error names what did not come. */
export async function until<T>(check: () => T | Promise<T>, what = 'the condition', ms: number = WAIT_MS): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== false && value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${String(ms)} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * How long to stand still before saying "it did not happen", where the code under test offers nothing later to
 * wait for (no queue to drain, no clock to drive, no event that could only follow). It cannot be made exact:
 * it is long enough for a wrongly started step (a turn of the event loop, a file written, a request to a
 * stand-in server on this computer) to have shown itself, on a slow machine too. Use it only for that, and
 * say at the call what would have happened.
 */
export const QUIET_MS = SLOW_MACHINE ? 300 : 80;

/** Stands still for QUIET_MS (or as long as asked): only before a check that something did NOT happen. */
export function quiet(ms: number = QUIET_MS): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Lets everything that is ready to run in this process run: promise chains, timers that are already due and
 * callbacks of work that has finished, `turns` times round the event loop. Exact for code that waits on nothing
 * outside the process (no file, no socket, no timer still to come); for anything else use `until` or `quiet`.
 */
export async function drained(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
}
