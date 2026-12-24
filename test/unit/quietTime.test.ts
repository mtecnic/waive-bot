import { describe, expect, it } from 'vitest';
import { QuietTime } from '../../src/main/approvals/quietTime';

describe('the wait a service asks for', () => {
  it('lasts as long as it said, for the account and the bot it was said about', () => {
    let now = 1_000_000;
    const quiet = new QuietTime(() => now);
    expect(quiet.left('ada bot')).toBe(0);
    quiet.ask('ada bot', 5000);
    expect([quiet.left('ada bot'), quiet.left('ada other-bot')]).toEqual([5000, 0]);
    now += 4999;
    expect(quiet.left('ada bot')).toBe(1);
    now += 1;
    expect(quiet.left('ada bot')).toBe(0);
  });

  it('counts from now when the clock is set back, and does not last until the clock is there again', () => {
    let now = 1_000_000_000;
    const quiet = new QuietTime(() => now);
    quiet.ask('ada', 5000);
    now -= 900_000_000;
    expect(quiet.left('ada')).toBe(5000);
    now += 5000;
    expect(quiet.left('ada')).toBe(0);
  });
});
