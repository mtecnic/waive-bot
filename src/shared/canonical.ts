/**
 * One stable text form of a JSON value: object keys sorted, no whitespace.
 * Two payloads that differ only in key order produce the same text, so a hash
 * of it identifies "the same action". Pure; hashing is done by each process
 * with node:crypto because this file also loads in the sandboxed page.
 *
 * `undefined`, functions and symbols are dropped from objects and become
 * `null` in arrays, as JSON.stringify does. Non-finite numbers become `null`.
 */
export function canonicalJson(value: unknown): string {
  return write(value, new Set());
}

function write(value: unknown, seen: Set<object>): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : 'null';
    case 'boolean':
      return value ? 'true' : 'false';
    case 'bigint':
      return JSON.stringify(value.toString());
    case 'object':
      break;
    default:
      return 'null';
  }
  const object = value as object;
  // A cycle cannot be a payload that crossed a process boundary; refuse rather than loop.
  if (seen.has(object)) throw new TypeError('canonicalJson: the value contains a cycle');
  seen.add(object);
  try {
    if (Array.isArray(object)) return `[${object.map((item) => write(item, seen)).join(',')}]`;
    if (object instanceof Date) return JSON.stringify(object.toISOString());
    const record = object as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
      parts.push(`${JSON.stringify(key)}:${write(item, seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(object);
  }
}
