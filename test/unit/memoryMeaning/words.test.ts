import { describe, expect, it } from 'vitest';
import { statusWords, words } from '../../../src/renderer/src/features/memory/meaningWords';
import { MAX_MEANING_LINES, MEANING_OFF, MeaningTrouble } from '../../../src/shared/meaning';
import type { MeaningModel, MeaningStatus } from '../../../src/shared/meaning';

const hosted: MeaningModel = { ref: 'hosted/embed', name: 'embed', service: 'Hosted AI', where: 'online', host: 'api.example.com' };
const on: MeaningStatus = { ...MEANING_OFF, looked: true, model: 'hosted/embed', lines: 10, ready: 10 };

describe('what the Memory page says about finding by meaning', () => {
  it('names the service, its address and what is sent there, before a model somewhere else is used', () => {
    expect(words.askTitle(hosted)).toContain('Hosted AI');
    expect(words.ask(hosted)).toMatch(/every line of memory, of all your bots, to Hosted AI \(api\.example\.com\)/);
    expect(words.ask(hosted)).toMatch(/search for goes there as well/);
    expect(words.ask(hosted)).toMatch(/may charge/);
    expect(words.ask({ ...hosted, where: 'network' })).not.toMatch(/charge/);
    expect(words.ask({ ...hosted, service: 'Ollama', passedOn: true })).toMatch(/internet service behind Ollama \(api\.example\.com\)/);
    // What Ollama says is no address: no name is made up for it.
    expect(words.ask({ ...hosted, service: 'Ollama', passedOn: true, host: '' })).toMatch(/to a service on the internet that Ollama does not name\. /);
    expect(words.ended({ service: 'Ollama', why: 'passed-on' })).toMatch(/^Ollama now passes the chosen model on to a service on the internet, so finding by meaning was switched off\./);
  });

  it('has one sentence of its own for every reason, and each says that words still work', () => {
    const said = MeaningTrouble.options.map((trouble) => statusWords({ ...on, trouble }).main);
    expect(new Set(said).size).toBe(MeaningTrouble.options.length);
    for (const sentence of said) {
      expect(sentence).toMatch(/^Finding by meaning is not working: /);
      expect(sentence).toMatch(/finds words only\.$/);
    }
  });

  it('says how far it is, and what is left out', () => {
    expect(statusWords({ ...on, ready: 4 }).main).toMatch(/4 of 10 lines/);
    expect(statusWords(on)).toEqual({ main: 'It is on. 10 lines of memory are found by meaning too.', more: [] });
    // A line the model does not take is no reason to say "getting ready" for ever.
    expect(statusWords({ ...on, ready: 9, skipped: 1 })).toMatchObject({ main: expect.stringMatching(/^It is on/), more: [expect.stringMatching(/did not take 1 line/)] });
    expect(statusWords({ ...on, leftOut: 5 }).more[0]).toMatch(new RegExp(`more than ${MAX_MEANING_LINES.toLocaleString('en-US')} lines[^]*oldest 5`));
    expect(statusWords({ ...on, lines: 0, ready: 0 }).main).toMatch(/nothing in memory yet/);
    // An index that cannot be kept is one sentence more, and not said twice.
    expect(statusWords({ ...on, saved: false })).toEqual({ main: 'It is on. 10 lines of memory are found by meaning too.', more: [words.unsaved] });
    expect(statusWords({ ...on, saved: false, trouble: 'once-a-day' })).toEqual({ main: expect.stringMatching(/cannot save[^]*only once a day/), more: [] });
    // Before it looked, it does not claim that.
    expect(statusWords({ ...on, looked: false, lines: 0, ready: 0 }).main).toBe(words.starting);
  });

  it('says of the model it offers what is known, and that it was not tried', () => {
    expect(words.offer).toMatch(/about 378 MB[^]*many languages[^]*runs on this PC[^]*until you press/);
    expect(words.untested).toMatch(/25 December 2026[^]*not tried/);
  });
});
