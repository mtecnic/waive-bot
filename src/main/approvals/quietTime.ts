/**
 * How long a messaging service asked to be left alone (429, "Too Many Requests", with a time). Nothing new is sent
 * there until that is over, whatever happens meanwhile: a setting changed, somebody wrote to the bot, the connection
 * came up again. Whoever sends has one of these for each service.
 *
 * It is kept for the account and the bot it was said about (`PlaceOwner.key`): another bot has limits of its own. It
 * is not written to disk; after a restart the service says so again.
 */
export class QuietTime {
  private asked: { key: string; since: number; ms: number } | null = null;

  constructor(private readonly now: () => number) {}

  ask(key: string, ms: number): void {
    this.asked = { key, since: this.now(), ms };
  }

  /** How much of it is left, in milliseconds; 0 when it is over. */
  left(key: string): number {
    if (this.asked === null || this.asked.key !== key) return 0;
    const now = this.now();
    // The clock was set back: it counts from now on, and not until the clock is there again.
    this.asked.since = Math.min(this.asked.since, now);
    return Math.max(0, this.asked.since + this.asked.ms - now);
  }
}
