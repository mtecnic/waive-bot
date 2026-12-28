import { describe, expect, it } from 'vitest';
import { createRunnerFacts } from '../../src/main/runnerFacts';
import type { RunnerFacts } from '../../src/main/runnerFacts';
import type { RunnerCapabilities } from '../../src/shared/sandbox';

/** What the main process believes about the container, by which every command is judged that no person looks at. */

const WINDOWS: RunnerCapabilities = { kind: 'windows-sandbox', available: true, fsWriteConfined: true, fsReadDenied: true, networkOff: true, networkAllowlist: false, processTreeKill: true, verifiedHere: true, note: '', screenClosed: true };
const LINUX: RunnerCapabilities = { ...WINDOWS, kind: 'linux-namespaces' };
const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 0));
const told = (facts: RunnerFacts): boolean[] => [facts.commandsContained(), facts.commandsFullyContained(), facts.programsHeldOffline(), facts.programsHeld()];
const NOTHING = [false, false, false, false];
const ALL = [true, true, true, true];

function rig(): { facts: RunnerFacts; answers: { give(value: unknown): void; fail(): void }[]; place: { local: boolean } } {
  const answers: { give(value: unknown): void; fail(): void }[] = [];
  const place = { local: true };
  const facts = createRunnerFacts({ ask: () => new Promise((give, fail) => answers.push({ give, fail: () => fail(new Error('gone')) })), local: () => place.local });
  return { facts, answers, place };
}

describe('what is known about the container', () => {
  it('is nothing until the runner has answered, and then what it measured', async () => {
    const { facts, answers } = rig();
    expect(told(facts)).toEqual(NOTHING);
    facts.refresh();
    expect(told(facts)).toEqual(NOTHING);
    answers[0]?.give(WINDOWS);
    await settle();
    expect(told(facts)).toEqual(ALL);
    // On Linux a script is not held, everything else is.
    facts.refresh();
    answers[1]?.give(LINUX);
    await settle();
    expect(told(facts)).toEqual([true, true, true, false]);
  });

  it('is dropped the moment the runner becomes another one, before the new answer is there', async () => {
    const { facts, answers } = rig();
    facts.refresh();
    answers[0]?.give(WINDOWS);
    await settle();
    facts.refresh();
    expect(told(facts)).toEqual(NOTHING);
    answers[1]?.give({ ...WINDOWS, verifiedHere: false, fsWriteConfined: false });
    await settle();
    expect(told(facts)).toEqual(NOTHING);
  });

  it('is dropped when the host is gone, and an answer it still gave counts for nothing', async () => {
    const { facts, answers } = rig();
    facts.refresh();
    facts.forget();
    answers[0]?.give(WINDOWS);
    await settle();
    expect(told(facts)).toEqual(NOTHING);
    // Two questions on their way: only the last one's answer counts, whichever comes last.
    facts.refresh();
    facts.refresh();
    answers[2]?.give({ ...WINDOWS, available: false });
    await settle();
    answers[1]?.give(WINDOWS);
    await settle();
    expect(told(facts)).toEqual(NOTHING);
  });

  it('is nothing after an answer that is none, and after no answer', async () => {
    const { facts, answers } = rig();
    for (const answer of [null, {}, 'yes', { ...WINDOWS, kind: 'something else' }]) {
      facts.refresh();
      answers.at(-1)?.give(answer);
      await settle();
      expect(told(facts), JSON.stringify(answer)).toEqual(NOTHING);
    }
    facts.refresh();
    answers.at(-1)?.fail();
    await settle();
    expect(told(facts)).toEqual(NOTHING);
  });

  it('counts for this computer’s own container only', async () => {
    const { facts, answers, place } = rig();
    facts.refresh();
    answers[0]?.give(WINDOWS);
    await settle();
    place.local = false;
    expect(told(facts)).toEqual(NOTHING);
    place.local = true;
    expect(told(facts)).toEqual(ALL);
  });
});
