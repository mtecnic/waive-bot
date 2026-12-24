import { describe, expect, it } from 'vitest';
import { TURN_EXIT_REASONS, outcomeOf } from '../../src/shared/events';
import type { StatusKind } from '../../src/shared/events';
import { PermissionPreset } from '../../src/shared/sandbox';
import { BUILTIN_TOOL_NAMES, NEUTRAL_STATUSES } from '../../src/shared/tools';
import type { ToolCallView } from '../../src/renderer/src/features/chat/model';
import { badgeRun, badgeText } from '../../src/renderer/src/features/chat/runBadgeText';
import { PRESET_COPY } from '../../src/renderer/src/features/bots/botCopy';
import * as statusCopy from '../../src/renderer/src/features/chat/statusCopy';
import {
  END_COPY,
  EXIT_WHY,
  PERMISSION_LABELS,
  PERMISSION_ORDER,
  RESULT_WORDS,
  STATUS_LABELS,
  THINKING_LABELS,
  TOOL_WORDS,
  endingLine,
  pausedText,
  roundText,
  toolCardState,
  toolLine,
  toolSubject,
  workLeft,
} from '../../src/renderer/src/features/chat/statusCopy';
import type { RunSummary } from '../../src/shared/runs';

/** Every string in the module: plain ones, and templates filled with sample values. */
function allStrings(value: unknown, path: string, out: Map<string, string>): void {
  if (typeof value === 'string') out.set(path, value);
  else if (value instanceof Set) return;
  else if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value)) allStrings(child, `${path}.${key}`, out);
  }
}

const strings = new Map<string, string>();
allStrings({ ...statusCopy }, 'statusCopy', strings);
strings.set('SERVED_BY()', statusCopy.SERVED_BY('qwen3:8b').replace('qwen3:8b', 'Sample'));
for (const exit of TURN_EXIT_REASONS) {
  strings.set(`pausedText(${exit})`, pausedText({ exit, open: { done: 4, total: 7 } }));
  strings.set(`pausedText(${exit}, nothing open)`, pausedText({ exit }) || 'x');
}
strings.set('roundText', roundText({ step: 12, round: 2 }, 3) ?? '');

describe('P-300: the page’s own run wording', () => {
  it('covers a useful number of strings', () => {
    expect(strings.size).toBeGreaterThan(100);
  });

  it('never shows a status code on its own', () => {
    // A number such as 503 or 429 means nothing to the person reading; the sentence for the problem does.
    const offenders = [...strings].filter(([, text]) => /\b[1-5]\d\d\b/.test(text));
    expect(offenders).toEqual([]);
  });

  it('never names a model vendor or a model app', () => {
    const vendors = /openai|anthropic|claude|gpt|gemini|google|mistral|llama|ollama|lm studio|vllm|xai|grok|openrouter|deepseek|qwen/i;
    const offenders = [...strings].filter(([, text]) => vendors.test(text));
    expect(offenders).toEqual([]);
  });

  it('keeps developer words out', () => {
    const jargon = /\b(tokens?|endpoint|payload|schema|JSON|HTTP|API|stack|exception|iteration|sandbox|null|undefined|NaN)\b|\[object/;
    const offenders = [...strings].filter(([, text]) => jargon.test(text));
    expect(offenders).toEqual([]);
  });

  it('has no empty or doubled-space strings', () => {
    for (const [path, text] of strings) {
      // Endings that are not pauses need no reason and have none.
      if (path.startsWith('statusCopy.EXIT_WHY.')) continue;
      expect(text.trim(), path).not.toBe('');
      expect(text, path).not.toMatch(/ {2,}/);
    }
  });

  it('has a lead-in for every kind of notice', () => {
    const kinds: StatusKind[] = ['retry', 'failover', 'continuing', 'compacting', 'cutoff', 'notice', 'report', 'interrupted', 'budget', 'guard'];
    for (const kind of kinds) expect(STATUS_LABELS[kind], kind).toMatch(/^[A-Z]/);
    expect(Object.keys(STATUS_LABELS).sort()).toEqual([...kinds].sort());
  });

  it('has plain words for every built-in tool', () => {
    for (const name of BUILTIN_TOOL_NAMES) {
      const words = TOOL_WORDS[name];
      expect(words, name).toBeDefined();
      // The tool's own name is for the model, not for the person reading.
      for (const text of Object.values(words ?? {})) expect(text).not.toContain('_');
    }
    expect(TOOL_WORDS.read_file?.done).toBe('Read a file');
    expect(TOOL_WORDS.edit_file?.done).toBe('Changed a file');
    expect(TOOL_WORDS.run_command?.done).toBe('Ran a command');
    expect(TOOL_WORDS.web_fetch?.done).toBe('Opened a web page');
    expect(TOOL_WORDS.delegate?.done).toBe('Asked another bot');
  });

  it('has words for every result that is neither success nor failure', () => {
    for (const status of NEUTRAL_STATUSES) expect(RESULT_WORDS[status], status).toBeDefined();
  });

  it('labels every permission mode and thinking level', () => {
    expect(PERMISSION_ORDER.map((mode) => PERMISSION_LABELS[mode].label)).toEqual(['Read only', 'Ask for everything', 'Auto inside its folder', 'Trusted', 'Full auto']);
    // One setting, one set of words: the chat picker and the Bots page read the same table.
    expect(PERMISSION_LABELS).toBe(PRESET_COPY);
    expect([...PERMISSION_ORDER].sort()).toEqual([...PermissionPreset.options].sort());
    expect([THINKING_LABELS.off.label, THINKING_LABELS.auto.label, THINKING_LABELS.on.label]).toEqual(['Quick', 'Balanced', 'Careful']);
  });
});

describe('tool cards', () => {
  const call = (over: Partial<ToolCallView> = {}): ToolCallView => ({ index: 0, id: 'c', name: 'write_file', argsText: '', done: true, ...over });

  it('follows a call from being written to its result', () => {
    expect(toolCardState(call({ done: false }), false)).toBe('writing');
    expect(toolCardState(call({ phase: 'waiting-approval' }), false)).toBe('waiting');
    expect(toolCardState(call({ phase: 'running' }), false)).toBe('running');
    expect(toolCardState(call({ result: { ok: true, status: 'ok', summary: '' } }), false)).toBe('done');
    expect(toolCardState(call({ result: { ok: false, status: 'error', summary: '' } }), true)).toBe('failed');
    expect(toolCardState(call({ result: { ok: false, status: 'denied', summary: '' } }), true)).toBe('neutral');
    expect(toolCardState(call({ result: { ok: false, status: 'timeout', summary: '' } }), true)).toBe('failed');
  });

  it('does not leave a call "waiting" once its turn is over', () => {
    expect(toolCardState(call({ phase: 'waiting-approval' }), true)).toBe('not-run');
  });

  it('a call the main process holds a request for is waiting, whatever else is known about it', () => {
    // A conversation read back from the host shows its turns as over and carries no word about waiting.
    expect(toolCardState(call(), true, true)).toBe('waiting');
    expect(toolCardState(call({ phase: 'running' }), false, true)).toBe('waiting');
    // A result always wins: the request is answered and the call is over.
    expect(toolCardState(call({ result: { ok: true, status: 'ok', summary: '' } }), false, true)).toBe('done');
  });

  it('a call that was not allowed to run reads as not run while its result is still to come', () => {
    expect(toolCardState(call({ phase: 'not-run' }), false)).toBe('not-run');
    expect(toolLine(call({ phase: 'not-run' }), 'not-run')).toBe('Wanted to write a file');
  });

  it('says what was done only when it was done', () => {
    expect(toolLine(call(), 'done')).toBe('Changed a file');
    expect(toolLine(call(), 'running')).toBe('Writing a file…');
    expect(toolLine(call(), 'waiting')).toBe('Wants to write a file');
    expect(toolLine(call(), 'neutral')).toBe('Wanted to write a file');
    expect(toolLine(call(), 'failed')).toBe('Could not change a file');
    expect(toolLine(call({ name: 'some_new_tool' }), 'done')).toBe('Did something');
  });

  it('names the file or page from the result, never from the model’s request', () => {
    expect(toolSubject(call({ args: { path: 'from-the-model.txt' } }))).toBeNull();
    expect(toolSubject(call({ result: { ok: true, status: 'ok', summary: '', ui: { kind: 'file', path: 'notes/a.md', change: 'modified' } } }))).toBe('notes/a.md');
    expect(toolSubject(call({ result: { ok: true, status: 'ok', summary: '', ui: { kind: 'web', url: 'https://example.com/', status: 200 } } }))).toBe('https://example.com/');
  });
});

describe('P-299: the paused banner', () => {
  it('says what is left and why', () => {
    expect(pausedText({ exit: 'max_iterations_forced_summary', open: { done: 4, total: 7 } })).toBe(
      '3 of 7 left: it used all the steps it is allowed for one go.',
    );
    expect(pausedText({ exit: 'loop_halt', open: { done: 0, total: 2 } })).toBe(
      '2 of 2 left: it kept repeating the same action without getting anywhere.',
    );
  });

  it('gives the reason alone when no list of work is known', () => {
    expect(pausedText({ exit: 'round_end' })).toBe('It used all the steps it is allowed for one go.');
    expect(pausedText({ exit: 'stalled', open: { done: 3, total: 3 } })).toBe('It stopped with work still open. Reply to it, or continue.');
  });

  it('names the limit that was reached in the host’s words', () => {
    expect(pausedText({ exit: 'budget_stop', open: { done: 1, total: 3 }, reason: 'The limit for one task ($1.00) was reached.' })).toBe(
      '2 of 3 left: the limit for one task ($1.00) was reached.',
    );
    expect(pausedText({ exit: 'budget_stop' })).toBe('It reached a limit you set.');
  });

  it('has a reason for every way a turn can pause', () => {
    for (const exit of TURN_EXIT_REASONS) {
      if (outcomeOf(exit) === 'paused') expect(EXIT_WHY[exit], exit).not.toBe('');
    }
  });

  it('counts what is left', () => {
    expect(workLeft({ done: 4, total: 7 })).toBe('3 of 7 left');
    expect(workLeft({ done: 7, total: 7 })).toBe('');
    expect(workLeft({ done: 0, total: 0 })).toBe('');
    expect(workLeft(undefined)).toBe('');
  });

  it('gives stopped and failed turns their own one line, and done turns none', () => {
    expect(endingLine('stopped', undefined)).toBe(END_COPY.stopped);
    expect(endingLine('stopped', { open: { done: 1, total: 3 } })).toBe('Stopped with work left. 2 of 3 left.');
    expect(endingLine('error', undefined)).toBe(END_COPY.error);
    expect(endingLine('done', undefined)).toBeNull();
    expect(endingLine('paused', undefined)).toBeNull();
  });
});

describe('the round indicator', () => {
  it('shows the step, and from the second go on that the bot carried on by itself', () => {
    expect(roundText(undefined, 3)).toBeNull();
    expect(roundText({ step: 0, round: 1 }, 3)).toBeNull();
    expect(roundText({ step: 5, round: 1 }, 3)).toBe('Step 5');
    expect(roundText({ step: 51, round: 2 }, 3)).toBe('Step 51 · carrying on by itself, go 2 of 4');
    // Never "5 of 4", whatever the settings say now.
    expect(roundText({ step: 9, round: 5 }, 3)).toBe('Step 9 · carrying on by itself, go 5 of 5');
  });
});

describe('P-301: the run badge', () => {
  const run = (over: Partial<RunSummary>): RunSummary => ({
    id: 'r1',
    kind: 'chat',
    botId: 'assistant',
    botName: 'Assistant',
    sessionId: 's1',
    depth: 0,
    startedAt: '2026-01-01T10:00:00.000Z',
    state: 'running',
    step: 1,
    title: 'Tidy the notes',
    ...over,
  });

  it('shows nothing while nothing runs', () => {
    expect(badgeRun([])).toBeNull();
  });

  it('speaks for the user’s own chat before background work, and never for a helper inside another run', () => {
    const picked = badgeRun([
      run({ id: 'sub', kind: 'subagent', parentId: 'chat', depth: 1, startedAt: '2026-01-01T09:00:00.000Z' }),
      run({ id: 'routine', kind: 'scheduled', startedAt: '2026-01-01T09:30:00.000Z' }),
      run({ id: 'chat' }),
    ]);
    expect(picked?.id).toBe('chat');
    expect(badgeRun([run({ id: 'sub', parentId: 'gone' })])).toBeNull();
  });

  it('puts a run that waits for an answer first among equals', () => {
    const picked = badgeRun([run({ id: 'a', kind: 'scheduled' }), run({ id: 'b', kind: 'scheduled', state: 'waiting-approval', startedAt: '2026-01-01T11:00:00.000Z' })]);
    expect(picked?.id).toBe('b');
  });

  it('puts a turn the app started by itself behind the owner’s own chat, and says what it is', () => {
    const own = run({ id: 'own', startedAt: '2026-01-01T11:00:00.000Z' });
    const byItself = run({ id: 'carry', carryOn: 1, title: 'Carrying on with work that came back' });
    expect(badgeRun([byItself, own])?.id).toBe('own');
    expect(badgeRun([byItself])?.id).toBe('carry');
    expect(badgeText(byItself, 0)).toBe('Assistant is carrying on by itself with work that came back');
    expect(badgeText(byItself, 2)).toBe('Assistant is carrying on by itself with work that came back, and 2 more');
    expect(badgeText({ ...byItself, state: 'stopping' }, 0)).toBe('Stopping in “Carrying on with work that came back”');
  });

  it('says where it runs and how many more there are', () => {
    expect(badgeText(run({}), 0)).toBe('Running in “Tidy the notes”');
    expect(badgeText(run({ state: 'waiting-approval' }), 2)).toBe('Waiting for your OK in “Tidy the notes” and 2 more');
    expect(badgeText(run({ title: ' ' }), 0)).toBe('Running in Assistant');
  });
});
