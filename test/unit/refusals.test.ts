import { describe, expect, it } from 'vitest';
import { hasStatusLine } from '../../src/agent-host/tools/guardrails';
import { LIST_IT_NOTE, NO_OTHER_WAY_NOTE, PERMANENT_NOTE, REFUSALS, RETRY_NOTE, refusalText } from '../../src/agent-host/tools/refusals';
import type { Refusal, RefusalKey } from '../../src/agent-host/tools/refusals';
import { EMPTY_OVERWRITE_REFUSAL } from '../../src/agent-host/tools/builtin/files';
import { DOCUMENT_REFUSALS, GIF_REFUSAL } from '../../src/agent-host/tools/builtin/readDocument';
import { ENGINE_REFUSALS } from '../../src/agent-host/tools/builtin/runEngine';
import { SCHEDULE_REFUSALS } from '../../src/agent-host/tools/builtin/schedule';
import { SHELL_REFUSALS } from '../../src/agent-host/tools/builtin/shell';
import { READ_ONLY_REFUSAL, UNCHECKABLE_PATH_REFUSAL, UNUSABLE_PATH_REFUSAL } from '../../src/agent-host/workspace/paths';

const keys = Object.keys(REFUSALS) as RefusalKey[];
const entry = (key: RefusalKey): Refusal => REFUSALS[key];

/** Words that point somewhere: a refusal has to end by saying what to do, however modestly. */
const DIRECTION = /instead|carry on|continue|again|then |use |say |check |read |look /i;

describe('refusals (P-181, P-183)', () => {
  it.each(keys)('%s says whether it is permanent and names an alternative', (key) => {
    const refusal = entry(key);
    const text = refusalText(key);
    // Part one: permanence, in fixed words.
    expect(text).toContain(refusal.permanent ? PERMANENT_NOTE : RETRY_NOTE);
    expect(text.includes(PERMANENT_NOTE) && text.includes(RETRY_NOTE)).toBe(false);
    // Part two: what to do instead. Never empty.
    expect(refusal.alternative.trim().length, key).toBeGreaterThan(10);
    expect(refusal.alternative, key).toMatch(DIRECTION);
    expect(text).toContain(refusal.alternative);
    expect(text).toContain(refusal.text);
  });

  it.each(keys)('%s opens with the fixed status words and is one line', (key) => {
    const text = refusalText(key);
    expect(text.startsWith('NOT DONE: ')).toBe(true);
    expect(hasStatusLine(text)).toBe(true);
    expect(text).not.toContain('\n');
  });

  it('tells the model not to reach a refused end another way, and to list it under Needs your approval', () => {
    for (const key of ['policyRefused', 'approvalQueued', 'approvalNoAnswer', 'approvalUnavailable', 'protectedPath', 'networkOff', 'hostNotAllowed'] as const) {
      const text = refusalText(key);
      expect(text, key).toContain(NO_OTHER_WAY_NOTE);
      expect(text, key).toContain(LIST_IT_NOTE);
      expect(text, key).toContain('"Needs your approval"');
    }
    // A plain "no" from the user is not something to ask about again.
    const denied = refusalText('approvalDenied');
    expect(denied).toContain(NO_OTHER_WAY_NOTE);
    expect(denied).not.toContain(LIST_IT_NOTE);
    // Ordinary failures carry neither.
    expect(refusalText('notFound')).not.toContain(NO_OTHER_WAY_NOTE);
  });

  it('gives each cause of a policy refusal its own text, so the real one is named', () => {
    const causes = ['policyRefused', 'noPolicy', 'noApprovalRule', 'approvalMismatch', 'approvalUnavailable', 'secretInRequest'] as const;
    const texts = causes.map((key) => entry(key).text);
    expect(new Set(texts).size).toBe(causes.length);
    expect(entry('noPolicy').text).toMatch(/no permission settings/);
    expect(entry('policyRefused').text).toMatch(/settings for this bot/);
    expect(entry('approvalMismatch').text).toMatch(/no longer exactly what was approved/);
  });

  it('says a rate limit is a pause to come back from, not the end of the task (P-133)', () => {
    const text = refusalText('rateLimited');
    expect(text).toContain('try again later in this task');
    expect(text).toContain('not a failure of the task');
    expect(entry('rateLimited').permanent).toBe(false);
  });

  it('says the queued action is in the approvals list for the owner and was not run', () => {
    expect(entry('approvalQueued').text).toContain('put in the approvals list for the owner and was not run');
    expect(entry('approvalNoAnswer').text).toContain('nobody answered');
  });

  it('holds only fixed text: no placeholder is ever filled from a request', () => {
    for (const key of keys) {
      const refusal = entry(key);
      expect(`${refusal.text}${refusal.alternative}`, key).not.toMatch(/\$\{|%s|\{\d*\}/);
    }
  });
});

/**
 * The fixed refusals the tools export outside the table above. A refusal built inline inside a tool (a failure
 * that quotes what a server said, for instance) is not collected here; the ledger row says so. The fleet
 * service's own messages are for the owner's board: the hand-off tool maps each to an entry of the table above.
 */
const EXPORTED: [string, string][] = [
  ...Object.entries(SHELL_REFUSALS).map(([key, text]): [string, string] => [`shell.${key}`, text]),
  ...Object.entries(ENGINE_REFUSALS).map(([key, text]): [string, string] => [`engine.${key}`, typeof text === 'function' ? text('That program cannot be used for this.') : text]),
  ...Object.entries(SCHEDULE_REFUSALS).map(([key, text]): [string, string] => [`schedule.${key}`, String(text)]),
  ...Object.entries(DOCUMENT_REFUSALS).map(([key, text]): [string, string] => [`document.${key}`, text]),
  ['GIF_REFUSAL', GIF_REFUSAL],
  ['EMPTY_OVERWRITE_REFUSAL', EMPTY_OVERWRITE_REFUSAL],
  ['READ_ONLY_REFUSAL', READ_ONLY_REFUSAL],
  ['UNUSABLE_PATH_REFUSAL', UNUSABLE_PATH_REFUSAL],
  ['UNCHECKABLE_PATH_REFUSAL', UNCHECKABLE_PATH_REFUSAL],
];

describe('fixed refusals exported by the tools (P-181)', () => {
  it('collects them all as text', () => {
    expect(EXPORTED.length).toBeGreaterThanOrEqual(15);
    for (const [name, text] of EXPORTED) expect(typeof text === 'string' && text.length > 20, name).toBe(true);
  });

  it.each(EXPORTED)('%s says whether it is permanent and points somewhere', (_name, text) => {
    expect(text.includes(PERMANENT_NOTE) !== text.includes(RETRY_NOTE)).toBe(true);
    const rest = text.replace(PERMANENT_NOTE, '').replace(RETRY_NOTE, '');
    // "Send ..." and "Write it like ..." point somewhere as well.
    expect(DIRECTION.test(rest) || /\b(send|write|give|list) /i.test(rest)).toBe(true);
    expect(hasStatusLine(text)).toBe(true);
  });
});
