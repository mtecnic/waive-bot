import { describe, expect, it } from 'vitest';
import { announcedAction, createNudger, endsWithQuestion, finalAnswer, isCodeFile } from '../../src/agent-host/loop/nudges';
import type { NudgeInput } from '../../src/agent-host/loop/nudges';
import type { LedgerStats } from '../../src/agent-host/contracts';
import { STANDARD_PROFILE } from '../../src/agent-host/profile';
import type { TodoItem } from '../../src/shared/tools';

const CAPS = STANDARD_PROFILE.nudgeCaps;
const stats = (over: Partial<LedgerStats> = {}): LedgerStats => ({
  modelCalls: 1,
  toolCalls: 0,
  toolFailures: 0,
  filesRead: 0,
  filesWritten: 0,
  filesDeleted: 0,
  commandsRun: 0,
  nonZeroExits: 0,
  notRun: 0,
  textChars: 0,
  ...over,
});
const input = (over: Partial<NudgeInput>): NudgeInput => ({
  text: 'All finished.',
  calls: 0,
  finish: 'stop',
  todoIsCurrent: false,
  stats: stats(),
  progressed: false,
  toolsOffered: true,
  planFirst: false,
  ...over,
});
const OPEN: TodoItem[] = [
  { id: 'a', text: 'Draft the letter', status: 'done' },
  { id: 'b', text: 'Check the address', status: 'pending' },
];

describe('P-149 the mechanism: caps, re-armed only by progress', () => {
  it('fires a kind once, stays quiet until progress, and stops for good at its cap', () => {
    const nudger = createNudger(CAPS);
    const todo = input({ todo: OPEN, todoIsCurrent: true, stats: stats({ toolCalls: 2 }) });
    expect(nudger.afterReply(todo)?.kind).toBe('todo');
    // Ignored and nothing moved: no second nudge of the same kind.
    expect(nudger.afterReply(todo)).toBeNull();
    for (let fired = 1; fired < CAPS.todo; fired += 1) {
      nudger.onProgress();
      expect(nudger.afterReply(todo)?.kind).toBe('todo');
    }
    nudger.onProgress();
    expect(nudger.afterReply(todo)).toBeNull();
    expect(nudger.counts().todo).toBe(CAPS.todo);
  });

  it('re-arms from the input flag as well as from onProgress', () => {
    const nudger = createNudger(CAPS);
    const todo = input({ todo: OPEN, todoIsCurrent: true, stats: stats({ toolCalls: 2 }) });
    nudger.afterReply(todo);
    expect(nudger.afterReply({ ...todo, progressed: true })?.kind).toBe('todo');
  });

  it('never nudges a reply that has tool calls, or a turn with no tools', () => {
    const nudger = createNudger(CAPS);
    expect(nudger.afterReply(input({ text: 'I saved report.md for you.', calls: 1 }))).toBeNull();
    expect(nudger.afterReply(input({ text: 'I saved report.md for you.', toolsOffered: false }))).toBeNull();
  });
});

describe('P-150 open items without a question to the user', () => {
  it('nudges when the list is open, the turn did something and the reply does not ask anything', () => {
    const nudge = createNudger(CAPS).afterReply(input({ todo: OPEN, todoIsCurrent: true, stats: stats({ toolCalls: 1 }) }));
    expect(nudge?.kind).toBe('todo');
    expect(nudge?.note).toContain('Check the address');
    expect(nudge?.note).not.toContain('Draft the letter');
  });

  it('lets a reply that ends by asking the user end the turn', () => {
    const nudger = createNudger(CAPS);
    const base = { todo: OPEN, todoIsCurrent: true, stats: stats({ toolCalls: 1 }), planOpen: ['Add up the totals'] };
    expect(nudger.afterReply(input({ ...base, text: 'Which address should I use, the office or the warehouse?' }))).toBeNull();
    expect(nudger.afterReply(input({ ...base, text: '¿Qué dirección debo usar?' }))).toBeNull();
    expect(nudger.afterReply(input({ ...base, text: 'どちらの住所を使いますか？' }))).toBeNull();
    expect(endsWithQuestion('Is this right?"  ')).toBe(true);
    expect(endsWithQuestion('Done. No questions.')).toBe(false);
  });

  it('nudges for an open plan step', () => {
    const nudge = createNudger(CAPS).afterReply(input({ planOpen: ['Add up the totals', 'Write the summary'] }));
    expect(nudge?.kind).toBe('plan');
    expect(nudge?.note).toContain('Add up the totals');
  });
});

describe('P-158 a list from another turn never drives nudges', () => {
  it('ignores open items when the list is not this turn’s own', () => {
    const nudger = createNudger(CAPS);
    expect(nudger.afterReply(input({ todo: OPEN, todoIsCurrent: false, stats: stats({ toolCalls: 3 }), deliverable: 'report.md' }))).toBeNull();
  });
});

describe('P-151 a reply that only announces a next step', () => {
  it('nudges up to twice', () => {
    const nudger = createNudger(CAPS);
    const reply = input({ text: 'I have the folder open. Let me check the invoices for March.' });
    expect(nudger.afterReply(reply)?.kind).toBe('announce');
    nudger.onProgress();
    expect(nudger.afterReply(reply)?.kind).toBe('announce');
    nudger.onProgress();
    expect(nudger.afterReply(reply)).toBeNull();
  });

  it('recognises an announcement only at the end of the reply', () => {
    expect(announcedAction("I'll read the file now.")).toBe("I'll read the file now");
    expect(announcedAction('Let me know. The totals are 12 and 30, as the table shows.')).toBeNull();
    expect(announcedAction('The total is 42.')).toBeNull();
  });
});

describe('P-152 a status report in place of work', () => {
  const report = { text: 'Done so far: nothing yet.\n**Remaining:** everything. Say continue when you are ready.', todo: OPEN, todoIsCurrent: true };

  it('asks for a tool call on the next step where the server supports it', () => {
    const nudge = createNudger(CAPS).afterReply(input({ ...report, toolChoiceSupported: true }));
    expect(nudge).toMatchObject({ kind: 'act', toolChoice: 'required' });
    expect(nudge?.note).toContain('Check the address');
  });

  it('nudges without tool_choice where it is not supported, and only once', () => {
    const nudger = createNudger(CAPS);
    const nudge = nudger.afterReply(input({ ...report, toolChoiceSupported: false }));
    expect(nudge?.kind).toBe('act');
    expect(nudge?.toolChoice).toBeUndefined();
    nudger.onProgress();
    expect(nudger.afterReply(input({ ...report, toolChoiceSupported: false }))?.kind).not.toBe('act');
  });

  it('does not fire once the turn has changed something', () => {
    expect(createNudger(CAPS).afterReply(input({ ...report, stats: stats({ filesWritten: 1, toolCalls: 1 }) }))?.kind).toBe('todo');
  });
});

describe('P-153 a claimed save with no write in the ledger', () => {
  it('retracts and nudges once, judged by the ledger count and not by any text', () => {
    const nudger = createNudger(CAPS);
    const claim = input({ text: 'I have saved the summary to report.md in your workspace.' });
    expect(nudger.afterReply(claim)).toMatchObject({ kind: 'claim', retract: true });
    nudger.onProgress();
    expect(nudger.afterReply(claim)).toBeNull();
  });

  it('accepts the same sentence when a file really was written', () => {
    expect(createNudger(CAPS).afterReply(input({ text: 'I have saved the summary to report.md.', stats: stats({ filesWritten: 1, toolCalls: 1 }) }))).toBeNull();
  });

  it('accepts it when a command ran: a file a command made is not in the file count', () => {
    // The bot ran `python make_invoice.py`; the script wrote the file, and no file tool did.
    const said = input({ text: 'I created invoice.pdf with the script.', stats: stats({ toolCalls: 1, commandsRun: 1 }) });
    expect(createNudger(CAPS).afterReply(said)).toBeNull();
  });
});

describe('P-154 a claimed failure when every tool succeeded', () => {
  it('retracts and nudges once', () => {
    const nudger = createNudger(CAPS);
    const claim = input({ text: 'Sorry, the page failed to load.', stats: stats({ toolCalls: 3, toolFailures: 0 }) });
    expect(nudger.afterReply(claim)).toMatchObject({ kind: 'claim', retract: true });
    nudger.onProgress();
    expect(nudger.afterReply(claim)).toBeNull();
    expect(nudger.counts().claim).toBe(1);
  });

  it('accepts the report when a tool did fail, or when no tool ran', () => {
    expect(createNudger(CAPS).afterReply(input({ text: 'Sorry, the page failed to load.', stats: stats({ toolCalls: 3, toolFailures: 1 }) }))).toBeNull();
    expect(createNudger(CAPS).afterReply(input({ text: 'Sorry, the page failed to load.' }))).toBeNull();
  });

  it('accepts a truthful report of a command that exited non-zero, which is a result and not a tool failure (P-146)', () => {
    const afterBuild = stats({ toolCalls: 1, toolFailures: 0, commandsRun: 1, nonZeroExits: 1 });
    for (const text of ['The build failed: I was unable to compile the project because of a type error in src/x.ts.', 'The tool call failed with exit code 1.', 'The registry was unreachable, so the install could not connect.']) {
      expect(createNudger(CAPS).afterReply(input({ text, stats: afterBuild })), text).toBeNull();
    }
  });

  it('accepts a truthful report of something that was not run: declined, refused or blocked', () => {
    const declined = stats({ toolCalls: 1, toolFailures: 0, notRun: 1 });
    expect(createNudger(CAPS).afterReply(input({ text: 'The page could not load because internet access is off for this bot; the tool call failed.', stats: declined }))).toBeNull();
  });

  it('does not treat ordinary sentences about not managing something as an invented failure', () => {
    const allFine = stats({ toolCalls: 2, toolFailures: 0 });
    for (const text of ['I was unable to find an invoice for March in the folder.', 'I could not read a total from the scan: the figure is smudged.', 'The export failed to save the column widths, so I set them by hand.']) {
      expect(createNudger(CAPS).afterReply(input({ text, stats: allFine })), text).toBeNull();
    }
  });
});

describe('P-155 code edited and nothing run', () => {
  it('nudges up to twice, and only when the loop says a command could be run', () => {
    const nudger = createNudger(CAPS);
    const edited = input({ unverifiedCode: 'tools/report.py', stats: stats({ filesWritten: 1, toolCalls: 1 }) });
    expect(nudger.afterReply(edited)?.note).toContain('tools/report.py');
    nudger.onProgress();
    expect(nudger.afterReply(edited)?.kind).toBe('verify');
    nudger.onProgress();
    expect(nudger.afterReply(edited)).toBeNull();
    expect(createNudger(CAPS).afterReply(input({ stats: stats({ filesWritten: 1, toolCalls: 1 }) }))).toBeNull();
    expect(isCodeFile('a/b/report.py')).toBe(true);
    expect(isCodeFile('notes.md')).toBe(false);
  });
});

describe('P-156 a declared deliverable that does not exist', () => {
  it('nudges once when the loop found the file missing', () => {
    const nudger = createNudger(CAPS);
    const missing = input({ todo: [{ id: 'a', text: 'Write it', status: 'done' }], todoIsCurrent: true, deliverable: 'out/summary.md', stats: stats({ toolCalls: 1 }) });
    expect(nudger.afterReply(missing)).toMatchObject({ kind: 'deliverable' });
    nudger.onProgress();
    expect(nudger.afterReply(missing)).toBeNull();
  });
});

describe('P-157 the longest substantive draft is kept', () => {
  const draft = 'Here are the totals for March: rent 1,200, supplies 340, travel 95. The largest change from February is supplies, up by 120 because of the printer.';

  it('puts the draft in front of a bare sign-off', () => {
    expect(finalAnswer('Done.', draft)).toEqual({ text: `${draft}\n\nDone.`, finalized: true });
    expect(finalAnswer('', draft)).toEqual({ text: draft, finalized: true });
  });

  it('keeps the final message when it is the longer one, substantial, or there is no draft', () => {
    const long = 'x'.repeat(250);
    expect(finalAnswer(long, draft)).toEqual({ text: long, finalized: false });
    expect(finalAnswer('Done.', undefined)).toEqual({ text: 'Done.', finalized: false });
    expect(finalAnswer(`${draft} And more detail.`, draft).finalized).toBe(false);
  });
});
