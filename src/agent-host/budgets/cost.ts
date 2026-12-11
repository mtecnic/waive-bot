import type { ModelPrice } from '../../shared/budgets';

const PER_MILLION = 1_000_000;

/**
 * What one model call cost in US dollars, from that call's own usage.
 *
 * - A model on this PC costs nothing.
 * - With no price entered the cost is unknown (undefined). It is never
 *   guessed and never zero: an unknown shown as $0.00 reads as "free".
 * - `input` includes the cached part. Cached tokens are charged at their
 *   own rate when one was entered, otherwise at the ordinary input rate.
 *
 * Cost and "context used" are different figures. A hosted API bills every
 * request's whole prompt (with a discount for the cached part), so the cost
 * of a task is the sum over its requests. How full the context window is
 * comes from the latest request alone and is never added up, and neither
 * figure is ever derived from the other.
 */
export function costOf(
  usage: { input: number; cachedInput?: number; output: number },
  price: ModelPrice | undefined,
  local: boolean,
): number | undefined {
  if (local) return 0;
  if (price === undefined) return undefined;
  const cached = Math.min(usage.cachedInput ?? 0, usage.input);
  const fresh = usage.input - cached;
  return (
    (fresh * price.inputPerMTok + cached * (price.cachedInputPerMTok ?? price.inputPerMTok) + usage.output * price.outputPerMTok) /
    PER_MILLION
  );
}
