import type { HttpOperation } from '../../../shared/connectors';

/**
 * Cuts a service's answer down to the parts an action says a bot is given
 * (`HttpOperation.keep`). An online shop answers with several thousand
 * characters for one order, most of it of no use and some of it nobody's
 * business (the customer's network address, tokens of payment plug-ins), so
 * what is not named is not shown, however the service words its answer.
 */

/** Currencies whose smallest unit is the whole amount (docs.stripe.com/currencies). UGX and ISK are kept as two-decimal there. */
const WHOLE = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
/** Currencies with thousandths. How a service counts these is not something to guess: the number is given as it came. */
const THOUSANDTHS = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);

/** 2500 and "eur" become "25.00 EUR". */
export function moneyText(amount: number, currency: string): string {
  const code = currency.toUpperCase();
  if (THOUSANDTHS.has(code) || !/^[A-Z]{3}$/.test(code) || !Number.isInteger(amount)) return `${String(amount)} (in the smallest unit of ${code})`;
  return `${WHOLE.has(code) ? String(amount) : (amount / 100).toFixed(2)} ${code}`;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

interface Branch {
  as?: 'money' | 'time' | undefined;
  /** Null: the value is kept whole. */
  inner: Map<string, Branch> | null;
}

function treeOf(paths: readonly string[]): Map<string, Branch> {
  const root = new Map<string, Branch>();
  for (const entry of paths) {
    const [path = '', as] = entry.split(':');
    let level = root;
    const names = path.split('.');
    names.forEach((name, index) => {
      const last = index === names.length - 1;
      const known = level.get(name) ?? { inner: last ? null : new Map<string, Branch>() };
      if (last) known.as = as === 'money' || as === 'time' ? as : undefined;
      else known.inner ??= new Map<string, Branch>();
      level.set(name, known);
      if (known.inner !== null) level = known.inner;
    });
  }
  return root;
}

function convert(value: unknown, as: Branch['as'], currency: string | undefined): unknown {
  if (typeof value !== 'number') return value;
  if (as === 'money') return currency === undefined ? value : moneyText(value, currency);
  if (as === 'time') return value > 0 && value < 8_640_000_000_000 ? new Date(value * 1000).toISOString().replace('.000Z', 'Z') : value;
  return value;
}

function pick(value: unknown, tree: Map<string, Branch>, outer: string | undefined, top = false): unknown {
  if (Array.isArray(value)) return value.map((item) => pick(item, tree, outer));
  // A plain value where fields were expected has none of them.
  if (!isObject(value)) return undefined;
  const currency = typeof value['currency'] === 'string' ? value['currency'] : outer;
  const out: Json = {};
  for (const [name, branch] of tree) {
    const field = Object.hasOwn(value, name) ? value[name] : undefined;
    const kept = branch.inner === null ? convert(field, branch.as, currency) : pick(field, branch.inner, currency);
    // Nothing is said about what is empty, except the answer's own list: that there is nothing in it is the answer.
    if (top && Array.isArray(kept)) out[name] = kept;
    else if (kept === undefined || kept === null || kept === '' || (Array.isArray(kept) && kept.length === 0) || (isObject(kept) && Object.keys(kept).length === 0)) continue;
    else out[name] = kept;
  }
  return out;
}

/** One record per line, which reads as well as laid-out JSON and takes half the room. */
function lay(value: unknown): string {
  if (Array.isArray(value)) return value.length === 0 ? '[]' : value.map((item) => JSON.stringify(item)).join('\n');
  if (isObject(value) && Array.isArray(value['data'])) {
    const { data, ...rest } = value;
    return [...(Object.keys(rest).length > 0 ? [JSON.stringify(rest)] : []), lay(data)].join('\n');
  }
  return JSON.stringify(value, null, 1);
}

/** The answer as the bot sees it, or null when it is not JSON the parts can be taken from. */
export function shapeAnswer(text: string, keep: NonNullable<HttpOperation['keep']>): string | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  return lay(pick(value, treeOf(keep), undefined, true));
}
