/**
 * Reads the answer of a service that is asked in GraphQL. Such a service
 * answers "200 OK" to nearly everything and says in the answer itself what
 * became of the question: refused, too many at once, a change that was not
 * made. Taken for data, any of these would read as "there is nothing".
 */

/** What the answer amounts to, in the numbers other services use for the same thing. */
export type Meant = 400 | 403 | 404 | 429 | 500;
export type GraphqlAnswer = { kind: 'data'; text: string } | { kind: 'said'; meant: Meant; text: string };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

const MAX_MESSAGES = 5;
const MESSAGE_CHARS = 300;

/** Errors in whatever form they come: a list as the language prescribes, or one sentence or one object from a service in front of it. */
function errorsOf(value: unknown): unknown[] {
  if (value === undefined || value === null || value === false || value === '') return [];
  return Array.isArray(value) ? value : [typeof value === 'string' ? { message: value } : value];
}

function messagesOf(errors: readonly unknown[]): string[] {
  return errors.slice(0, MAX_MESSAGES).map((entry) => {
    const message = isObject(entry) && typeof entry['message'] === 'string' ? entry['message'] : 'no reason given';
    const field = isObject(entry) && Array.isArray(entry['field']) ? entry['field'].filter((part) => typeof part === 'string').join('.') : '';
    return `${field !== '' ? `${field}: ` : ''}${message}`.replace(/\s+/g, ' ').slice(0, MESSAGE_CHARS);
  });
}

function meaningOf(errors: readonly unknown[]): Meant {
  const codes = errors.map((entry) => (isObject(entry) && isObject(entry['extensions']) ? String(entry['extensions']['code']) : ''));
  if (codes.includes('THROTTLED')) return 429;
  if (codes.includes('ACCESS_DENIED')) return 403;
  if (codes.includes('INTERNAL_SERVER_ERROR')) return 500;
  // Shopify gives no code when it withholds a customer's data from an app that was not cleared for it.
  return messagesOf(errors).some((message) => /not approved to (use|access)|access denied/i.test(message)) ? 403 : 400;
}

/** Whether it carries nothing: no value, an empty text, an empty list or an object without fields. */
const isNothing = (value: unknown): boolean => value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0) || (isObject(value) && Object.keys(value).length === 0);

/** The parts that carry nothing are left out, amounts are written out, and a list is a list instead of an object that holds one. */
function tidy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(tidy);
  if (!isObject(value)) return value;
  if (Array.isArray(value['nodes'])) return value['nodes'].map(tidy);
  const names = Object.keys(value);
  if (names.length === 1 && isObject(value['shopMoney'])) return tidy(value['shopMoney']);
  if (names.length === 2 && 'amount' in value && typeof value['currencyCode'] === 'string') return `${String(value['amount'])} ${value['currencyCode']}`;
  const out: Json = {};
  for (const [name, field] of Object.entries(value)) {
    if (name === 'userErrors') continue;
    const kept = tidy(field);
    if (!isNothing(kept)) out[name] = kept;
  }
  return out;
}

function lay(root: unknown): string[] {
  if (!isObject(root) || !Array.isArray(root['nodes'])) return [JSON.stringify(tidy(root), null, 1)];
  const records = root['nodes'].map((record) => JSON.stringify(tidy(record)));
  const page = isObject(root['pageInfo']) ? root['pageInfo'] : null;
  const more = page?.['hasNextPage'] === true;
  return [...(page !== null ? [JSON.stringify({ more, ...(more ? { after: page['endCursor'] } : {}) })] : []), ...(records.length > 0 ? records : ['[]'])];
}

/**
 * Null when it is not the answer of such a service at all, for example a web page.
 *
 * A change (`writes`) is held to more than a question. An error that came beside data may have struck after the
 * change was made or before it, and a payload that names nothing says neither: both read as "not known", which is
 * what a 500 stands for, and never as done.
 */
export function readGraphql(text: string, writes: boolean): GraphqlAnswer | null {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(answer)) return null;
  const errors = errorsOf(answer['errors']);
  const data = isObject(answer['data']) ? answer['data'] : null;
  if (data === null && errors.length === 0) return null;
  const said = (meant: Meant, from: readonly unknown[] = errors): GraphqlAnswer => ({ kind: 'said', meant, text: messagesOf(from).join('\n') });
  const roots = Object.entries(data ?? {}).filter(([, value]) => value !== null);
  if (roots.length === 0) {
    if (errors.length === 0) return said(writes ? 500 : 404);
    // The path of an error leads to what failed. Inside the result of a change, the change itself had already run.
    const inside = errors.some((entry) => isObject(entry) && Array.isArray(entry['path']) && entry['path'].length > 1);
    return said(writes && inside ? 500 : meaningOf(errors));
  }
  // The service took the request and did not make the change, for the reasons it names.
  const notMade = roots.flatMap(([, value]) => (isObject(value) ? errorsOf(value['userErrors']) : []));
  if (notMade.length > 0) return said(400, notMade);
  if (writes && (errors.length > 0 || roots.every(([, value]) => isNothing(tidy(value))))) return said(500);
  const lines = roots.length === 1 ? lay(roots[0]?.[1]) : [JSON.stringify(Object.fromEntries(roots.map(([name, value]) => [name, tidy(value)])), null, 1)];
  // Data came, and with it a note that some of it was withheld: both are told, or a gap would look like "none".
  return { kind: 'data', text: [...(errors.length > 0 ? [JSON.stringify({ left_out_by_the_service: messagesOf(errors) })] : []), ...lines].join('\n') };
}
