import type { StreamEvent } from '../shared/events';
import type { CompletionPlan } from '../providers/failover';
import type { ChatRequest } from '../providers/types';
import type { BudgetMeter, HostServices, Log, OneShotInput, PlanInput } from './contracts';

export interface OneShotDeps {
  planFor(input: PlanInput): CompletionPlan | undefined;
  /** The one model-call path (see providers/failover.ts streamCompletion). */
  completion(plan: CompletionPlan, req: ChatRequest, signal: AbortSignal, options?: { maxRetries?: number }): AsyncIterable<StreamEvent>;
  meter: Pick<BudgetMeter, 'check' | 'record'>;
  activeWorkers(): number;
  maxRetries(): number;
  now(): Date;
  log: Log;
}

/**
 * One model call that can do nothing but answer in text. This is how
 * untrusted content (a mail body, an attachment, a scanned page) is read:
 * the request is built here and has no `tools` and no `toolChoice`, so
 * whatever the content says, the model reading it has nothing to act with.
 * Thinking is off, the budget is checked before the call and the usage is
 * recorded after it, like every other call.
 *
 * Never rejects. `kind` on failure is one of 'no-model', 'budget',
 * 'aborted', or a provider error kind.
 */
export function createOneShot(deps: OneShotDeps): HostServices['models']['oneShot'] {
  return async (input: OneShotInput) => {
    if (input.signal.aborted) return { ok: false, kind: 'aborted' };
    // A role with no model of its own falls back to the everyday model. A caller that needs a model that can see
    // (the vision fallback) checks that the picture role is set before it calls.
    const plan = deps.planFor({ role: input.role, ...(input.bot !== undefined ? { bot: input.bot } : {}) });
    if (plan === undefined || plan.candidates[0] === undefined) return { ok: false, kind: 'no-model' };
    try {
      const verdict = deps.meter.check({ ...input.scope, depth: 0, activeWorkers: deps.activeWorkers() });
      if (!verdict.allowed) return { ok: false, kind: 'budget' };
    } catch (err) {
      // A meter that cannot answer must not be read as "allowed".
      deps.log('budget check failed', err);
      return { ok: false, kind: 'budget' };
    }

    // Written out field by field: there is deliberately no way for a caller to add tools to this request.
    const request: ChatRequest = {
      model: plan.candidates[0].modelId,
      messages: [
        { role: 'system', content: input.system },
        { role: 'user', content: input.user },
      ],
      maxOutputTokens: input.maxOutputTokens,
      thinking: 'off',
    };

    const started = deps.now().getTime();
    let text = '';
    let finish: Extract<StreamEvent, { type: 'finish' }>['reason'] = 'error';
    let failure: string | undefined;
    let usage: { input: number; output: number; cachedInput?: number; reasoning?: number } | undefined;
    let servedBy: { provider: string; model: string } | undefined;
    try {
      for await (const event of deps.completion(plan, request, input.signal, { maxRetries: deps.maxRetries() })) {
        if (event.type === 'text-delta') text += event.text;
        else if (event.type === 'usage') usage = { input: event.input, output: event.output, ...(event.cachedInput !== undefined ? { cachedInput: event.cachedInput } : {}), ...(event.reasoning !== undefined ? { reasoning: event.reasoning } : {}) };
        else if (event.type === 'start') servedBy = { provider: event.provider, model: event.model };
        else if (event.type === 'error') failure = event.error.kind;
        else if (event.type === 'finish') finish = event.reason;
        // A tool call from a request that offered no tools is ignored: nothing here could run one.
      }
    } catch (err) {
      deps.log(`one-shot call failed (${input.purpose})`, err);
      failure ??= 'unknown';
    } finally {
      try {
        deps.meter.record({
          at: deps.now().toISOString(),
          runId: input.scope.runId,
          taskId: input.scope.taskId,
          botId: input.scope.botId,
          // These calls belong to no conversation; the purpose stands where a session id would.
          sessionId: input.purpose,
          role: plan.role,
          provider: servedBy?.provider ?? plan.candidates[0].provider.id,
          model: servedBy?.model ?? plan.candidates[0].modelId,
          input: usage?.input ?? 0,
          output: usage?.output ?? 0,
          ...(usage?.cachedInput !== undefined ? { cachedInput: usage.cachedInput } : {}),
          ...(usage?.reasoning !== undefined ? { reasoning: usage.reasoning } : {}),
          durationMs: deps.now().getTime() - started,
          outcome: finish,
        });
      } catch (err) {
        deps.log('usage could not be recorded', err);
      }
    }
    if (finish === 'aborted') return { ok: false, kind: 'aborted' };
    if (failure !== undefined || finish === 'error') return { ok: false, kind: failure ?? 'unknown' };
    return { ok: true, text };
  };
}
