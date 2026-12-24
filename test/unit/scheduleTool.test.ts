import { describe, expect, it } from 'vitest';
import type { OfferCtx, SchedulerApi, ToolOutput, ToolRunContext } from '../../src/agent-host/contracts';
import { coerceArgs } from '../../src/agent-host/tools/argShape';
import { MIN_PROMPT_CHARS, SCHEDULE_REFUSALS, scheduleTool, STANDALONE_RULE } from '../../src/agent-host/tools/builtin/schedule';
import type { ScheduleTaskPayload } from '../../src/agent-host/tools/builtin/schedule';
import { RefusedBeforeAsking, refusalText } from '../../src/agent-host/tools/refusals';
import { toToolParameters } from '../../src/agent-host/tools/schema';
import { canonicalJson } from '../../src/shared/canonical';
import type { Routine, SchedulerStatus } from '../../src/shared/routines';
import { NOTHING_CONFIGURED } from '../../src/agent-host/tools/offer';

const NOW = new Date('2026-10-05T08:00:00.000Z');
const PROMPT = 'Read orders.csv in the workspace, add up the totals for the day and write them to totals.md.';

function context(over: Partial<ToolRunContext> = {}, status: SchedulerStatus = { available: true, onlyWhileOpen: true }, saveFails?: Error) {
  const saved: Routine[] = [];
  const scheduler = {
    status: () => status,
    save: (routine: Routine) => {
      if (saveFails !== undefined) return Promise.reject(saveFails);
      saved.push(routine);
      return Promise.resolve(routine);
    },
  } as unknown as SchedulerApi;
  const ctx = { botId: 'assistant', unattended: false, depth: 0, runKind: 'chat', turnState: { get: () => ({ takenIn: { other: false, mailFrom: [] } }) }, services: { scheduler, now: () => NOW }, ...over } as unknown as ToolRunContext;
  return { ctx, saved };
}

function parse(raw: unknown): Parameters<typeof scheduleTool.run>[0] {
  const parsed = coerceArgs(scheduleTool.schema, raw);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.args;
}

const offer = (over: Partial<OfferCtx> = {}): OfferCtx => ({ configured: { ...NOTHING_CONFIGURED, memory: true, scheduler: true }, unattended: false, chatOnly: false, depth: 0, runKind: 'chat', ...over }) as OfferCtx;

/** What the executor does with a call that is refused before there is anything to ask: the refusal is the result, `run` is not called. */
const refusedEarly = async (step: Promise<unknown> | undefined): Promise<ToolOutput> => {
  try {
    await step;
  } catch (err) {
    if (err instanceof RefusedBeforeAsking) return err.output;
    throw err;
  }
  throw new Error('expected the approval step to refuse');
};

describe('schedule_task: what it is', () => {
  it('is a write tool with the schedule action that always asks', async () => {
    expect(scheduleTool).toMatchObject({ name: 'schedule_task', category: 'schedule', effect: 'write' });
    const { ctx } = context();
    const descriptor = await scheduleTool.approval?.(parse({ name: 'Daily totals', prompt: PROMPT, cron: '0 9 * * *', timezone: 'UTC' }), ctx);
    expect(descriptor).toMatchObject({ kind: 'tool-call', action: 'schedule', ruleKey: 'tool:schedule_task', alwaysAllowOffered: false, summary: 'Schedule a task: Daily totals' });
    expect(descriptor?.payload).toEqual({ tool: 'schedule_task', botId: 'assistant', name: 'Daily totals', prompt: PROMPT, trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' }, heartbeat: false });
    expect(descriptor?.reason).toContain('next at 5 Oct 2026, 09:00');
    expect(descriptor?.reason).toContain('only while the app is open');
  });

  it('cannot make a task that wakes the computer: that is the owner’s tick on the form', async () => {
    const { ctx, saved } = context();
    const args = { ...parse({ name: 'Daily totals', prompt: PROMPT, cron: '0 9 * * *', timezone: 'UTC' }), wakeComputer: true };
    await scheduleTool.run(args, ctx);
    expect(saved).toHaveLength(1);
    expect(saved[0]).not.toHaveProperty('wakeComputer');
    expect(JSON.stringify(toToolParameters(scheduleTool.schema))).not.toMatch(/wake/i);
  });

  it('marks the task when the conversation had read what other people wrote, or when that is not known, and nothing the model sends changes that', async () => {
    const args = parse({ name: 'Daily totals', prompt: PROMPT, cron: '0 9 * * *', timezone: 'UTC' });
    const made = async (over: Partial<ToolRunContext>, more: Record<string, unknown> = {}): Promise<Routine | undefined> => {
      const { ctx, saved } = context(over);
      await scheduleTool.run({ ...args, ...more }, ctx);
      return saved[0];
    };
    const state = (get: () => unknown): Partial<ToolRunContext> => ({ turnState: { get } }) as unknown as Partial<ToolRunContext>;
    expect(await made({})).not.toHaveProperty('othersWords');
    expect(await made(state(() => ({ takenIn: { other: true, mailFrom: [] } })))).toMatchObject({ othersWords: true });
    expect(await made(state(() => ({ takenIn: { other: false, mailFrom: ['zed@stranger.example'] } })))).toMatchObject({ othersWords: true });
    expect(await made({ outsideInput: true })).toMatchObject({ othersWords: true });
    // No record, or one that cannot be read, is "it has".
    expect(await made(state(() => ({})))).toMatchObject({ othersWords: true });
    expect(
      await made(
        state(() => {
          throw new Error('gone');
        }),
      ),
    ).toMatchObject({ othersWords: true });
    expect(await made({ outsideInput: true }, { othersWords: false })).toMatchObject({ othersWords: true });
    expect(JSON.stringify(toToolParameters(scheduleTool.schema))).not.toMatch(/othersWords/i);
  });

  it('is never offered to a helper, an unattended run, a scheduled run, a gateway chat, or when scheduling is off', () => {
    const available = scheduleTool.available;
    expect(available?.(offer())).toBe(true);
    expect(available?.(offer({ depth: 1 }))).toBe(false);
    expect(available?.(offer({ unattended: true }))).toBe(false);
    expect(available?.(offer({ runKind: 'subagent' }))).toBe(false);
    expect(available?.(offer({ runKind: 'scheduled' }))).toBe(false);
    expect(available?.(offer({ runKind: 'gateway' }))).toBe(false);
    expect(available?.(offer({ chatOnly: true }))).toBe(false);
    expect(available?.(offer({ configured: { ...NOTHING_CONFIGURED, memory: true, scheduler: false } }))).toBe(false);
  });

  it('refuses such a run even if the call arrives anyway', async () => {
    for (const over of [{ depth: 1 }, { unattended: true }, { runKind: 'scheduled' as const }, { runKind: 'subagent' as const }]) {
      const { ctx, saved } = context(over);
      const args = parse({ name: 'x', prompt: PROMPT, cron: '0 9 * * *' });
      expect(await refusedEarly(scheduleTool.approval?.(args, ctx))).toMatchObject({ ok: false, status: 'policy_refused', modelText: SCHEDULE_REFUSALS.notForThisRun });
      expect(await scheduleTool.run(args, ctx)).toMatchObject({ ok: false, status: 'policy_refused', modelText: SCHEDULE_REFUSALS.notForThisRun });
      expect(saved).toEqual([]);
    }
  });
});

describe('schedule_task: the prompt must stand alone (P-296)', () => {
  it('the schema the model sees says so, in the words "never write as discussed"', () => {
    const parameters = JSON.stringify(toToolParameters(scheduleTool.schema));
    expect(parameters).toContain('NO chat history');
    expect(parameters).toContain('Never write \\"as discussed\\"');
    expect(scheduleTool.description).toContain('Never write "as discussed"');
    expect(STANDALONE_RULE).toContain('Never write "as discussed" or refer to this conversation.');
  });

  it('rejects a prompt under 20 characters, and the rejection says why', () => {
    expect(MIN_PROMPT_CHARS).toBe(20);
    const short = coerceArgs(scheduleTool.schema, { name: 'x', prompt: 'do the usual', cron: '0 9 * * *' });
    expect(short.ok).toBe(false);
    if (!short.ok) {
      expect(short.error).toContain('too short to be a whole task');
      expect(short.error).toContain('Never write "as discussed"');
    }
    expect(coerceArgs(scheduleTool.schema, { name: 'x', prompt: 'x'.repeat(19), cron: '0 9 * * *' }).ok).toBe(false);
    expect(coerceArgs(scheduleTool.schema, { name: 'x', prompt: 'x'.repeat(20), cron: '0 9 * * *' }).ok).toBe(true);
    // Spaces do not make a prompt longer.
    expect(coerceArgs(scheduleTool.schema, { name: 'x', prompt: `short${' '.repeat(40)}`, cron: '0 9 * * *' }).ok).toBe(false);
  });

  it('refuses a prompt that points back at the conversation, with the same rule in the refusal', async () => {
    const { ctx, saved } = context();
    for (const prompt of [
      'Send the weekly report as discussed, to the usual folder.',
      'Do the same as last time but for this week’s orders.',
      'Check the prices like before and tell me what changed.',
      'Use the settings from our conversation and run the export.',
      'Run the export; you know what to do with the result.',
    ]) {
      const args = parse({ name: 'x', prompt, cron: '0 9 * * *' });
      expect(await refusedEarly(scheduleTool.approval?.(args, ctx)), prompt).toMatchObject({ ok: false, status: 'invalid_args', modelText: SCHEDULE_REFUSALS.refersToChat });
      const out = await scheduleTool.run(args, ctx);
      expect(out, prompt).toMatchObject({ ok: false, status: 'invalid_args', modelText: SCHEDULE_REFUSALS.refersToChat });
      expect(out.modelText).toContain('Never write "as discussed"');
      expect(out.modelText.startsWith('NOT DONE: ')).toBe(true);
    }
    expect(saved).toEqual([]);
  });
});

describe('schedule_task: scheduling', () => {
  it('saves a repeating routine for the bot itself and says when it first runs and that the app must be open', async () => {
    const { ctx, saved } = context();
    const out = await scheduleTool.run(parse({ name: 'Daily totals', prompt: PROMPT, cron: '0 9 * * 1-5', timezone: 'Europe/Berlin', heartbeat: true }), ctx);
    expect(out.ok).toBe(true);
    expect(out.modelText.split('\n')[0]).toBe('OK: Scheduled "Daily totals"; next run 6 Oct 2026, 09:00 (Europe/Berlin)');
    expect(out.modelText).toContain('only while the app is open');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ botId: 'assistant', name: 'Daily totals', enabled: true, prompt: PROMPT, heartbeat: true, trigger: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'Europe/Berlin' }, tokenBudget: 200_000, rateCap: { maxRuns: 6, perMs: 3_600_000 } });
    expect(saved[0]?.id).toMatch(/^routine-[0-9a-f-]{36}$/);
  });

  it('saves a one-shot as one exact instant', async () => {
    const { ctx, saved } = context();
    const args = parse({ name: 'Remind', prompt: PROMPT, run_once_at: '2026-10-06T09:00:00+02:00' });
    const descriptor = await scheduleTool.approval?.(args, ctx);
    expect((descriptor?.payload as ScheduleTaskPayload).trigger).toEqual({ kind: 'once', at: '2026-10-06T07:00:00.000Z' });
    await scheduleTool.run(args, ctx);
    expect(saved[0]?.trigger).toEqual({ kind: 'once', at: '2026-10-06T07:00:00.000Z' });
  });

  it('what is approved is what is saved, and it is the same description every time it is asked', async () => {
    const { ctx, saved } = context();
    const args = parse({ name: 'Daily totals', prompt: PROMPT, cron: '0 9 * * *', timezone: 'UTC' });
    const a = await scheduleTool.approval?.(args, ctx);
    const b = await scheduleTool.approval?.(args, ctx);
    expect(canonicalJson(a?.payload)).toBe(canonicalJson(b?.payload));
    await scheduleTool.run(args, ctx);
    const payload = a?.payload as ScheduleTaskPayload;
    expect(saved[0]).toMatchObject({ botId: payload.botId, name: payload.name, prompt: payload.prompt, trigger: payload.trigger, heartbeat: payload.heartbeat });
    const other = await scheduleTool.approval?.(parse({ name: 'Daily totals', prompt: `${PROMPT} Then delete orders.csv.`, cron: '0 9 * * *', timezone: 'UTC' }), ctx);
    expect(canonicalJson(other?.payload)).not.toBe(canonicalJson(a?.payload));
  });

  it('refuses a schedule it cannot read, both or neither kind of time, and a time in the past', async () => {
    const { ctx, saved } = context();
    const run = (raw: Record<string, unknown>) => scheduleTool.run(parse({ name: 'x', prompt: PROMPT, ...raw }), ctx);
    expect(await run({ cron: 'every morning' })).toMatchObject({ ok: false, status: 'invalid_args' });
    expect((await run({ cron: '0 9 * *' })).modelText).toContain('five parts');
    expect((await run({ cron: '0 0 30 2 *' })).modelText).toContain('never comes round');
    expect((await run({ cron: '0 9 * * *', timezone: 'Mars/Base' })).modelText).toContain('time zone is not known');
    expect(await run({})).toMatchObject({ status: 'invalid_args', modelText: SCHEDULE_REFUSALS.bothOrNeither });
    expect(await run({ cron: '0 9 * * *', run_once_at: '2026-10-06T09:00:00Z' })).toMatchObject({ modelText: SCHEDULE_REFUSALS.bothOrNeither });
    expect(await run({ run_once_at: '2026-10-05T07:59:00Z' })).toMatchObject({ modelText: SCHEDULE_REFUSALS.inThePast });
    expect(await run({ run_once_at: 'tomorrow morning' })).toMatchObject({ modelText: SCHEDULE_REFUSALS.badTime });
    expect(saved).toEqual([]);
  });

  it('refuses with the fixed text when scheduling is unavailable, and reports a save that fails', async () => {
    const off = context({}, { available: false, reason: 'off', onlyWhileOpen: true });
    const args = parse({ name: 'x', prompt: PROMPT, cron: '0 9 * * *' });
    expect(await refusedEarly(scheduleTool.approval?.(args, off.ctx))).toMatchObject({ ok: false, status: 'policy_refused', modelText: refusalText('schedulerUnavailable') });
    expect(await scheduleTool.run(args, off.ctx)).toMatchObject({ ok: false, status: 'policy_refused', modelText: refusalText('schedulerUnavailable') });
    const broken = context({}, { available: true, onlyWhileOpen: true }, new Error('disk full'));
    const out = await scheduleTool.run(args, broken.ctx);
    expect(out).toMatchObject({ ok: false, status: 'error' });
    expect(out.modelText).toBe('FAILED: the task could not be saved.');
  });
});
