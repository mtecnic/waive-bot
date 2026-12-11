import type { UsageTotals } from '../../../../shared/budgets';

/** A token count written short. `estimated` adds the mark that says the figure was not counted by the server. */
export function tokenLabel(n: number, estimated = false): string {
  const value = Math.max(0, Math.round(n));
  let text: string;
  if (value < 1000) text = String(value);
  else if (value < 1_000_000) text = `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  else text = `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  return estimated ? `~${text}` : text;
}

export function moneyLabel(usd: number): string {
  if (usd > 0 && usd < 0.01) return 'under $0.01';
  return `$${usd.toFixed(2)}`;
}

/**
 * Cost in words. Three different things must never look alike: an amount,
 * "no charge" (the model runs on this PC), and "not known" (no price was
 * entered). A total where only some calls had a price is a floor and is
 * marked with ~.
 */
export function costLabel(totals: UsageTotals): string {
  if (totals.calls === 0) return 'nothing yet';
  if (totals.costUsd === undefined) return 'cost not known';
  if (!totals.costKnown) return `~${moneyLabel(totals.costUsd)} or more`;
  if (totals.costUsd === 0) return 'no charge';
  return moneyLabel(totals.costUsd);
}

/** A longer line for a tooltip, saying why the cost reads as it does. */
export function costHint(totals: UsageTotals): string {
  if (totals.calls === 0) return 'Nothing has been used yet.';
  if (totals.costUsd === undefined) return 'No price is entered for this model, so the cost is not known. You can enter prices under Bots, in Limits.';
  if (!totals.costKnown) return 'Some of the models used have no price entered, so the real cost is this much or more.';
  if (totals.costUsd === 0) return 'The model runs on this PC (or its price is set to zero), so there is no charge.';
  return 'Worked out from the prices you entered.';
}

/** Tokens read from the provider's cache. A server that did not say is "not reported", never zero. */
export function cachedLabel(totals: UsageTotals): string {
  return totals.cachedInput === undefined ? 'not reported' : tokenLabel(totals.cachedInput);
}

export function tokensOf(totals: UsageTotals): number {
  return totals.input + totals.output;
}
