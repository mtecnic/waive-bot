/**
 * Writes out what Home Assistant says about the devices of a home, one line
 * each. Its own answer holds everything a device ever told it: where people
 * are to the metre, addresses with a key in them for every camera and cover
 * picture, and pages of settings. Only the parts named here are passed on, and
 * of a sensor that says at which street address a phone is not even the state.
 */

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/** A home with more devices than this is asked about more narrowly. */
export const MAX_DEVICES = 120;
export const MAX_CHANGES = 200;
/** Every device of a large home, with all it says about itself, is several megabytes. */
export const HOME_ANSWER_BYTES = 12 * 1024 * 1024;

/** What is worth telling beside the state, for any kind of device. */
const TOLD = [
  'temperature',
  'current_temperature',
  'target_temp_high',
  'target_temp_low',
  'humidity',
  'current_humidity',
  'hvac_action',
  'hvac_modes',
  'preset_mode',
  'color_temp_kelvin',
  'current_position',
  'percentage',
  'media_title',
  'media_artist',
  'media_series_title',
  'volume_level',
  'is_volume_muted',
  'source',
  'battery_level',
  'wind_speed',
  'pressure',
] as const;

/** "on" says something else for each kind of contact and sensor (binary_sensor in Home Assistant's own documentation). */
const ON_MEANS: Readonly<Record<string, readonly [on: string, off: string]>> = {
  door: ['open', 'closed'],
  garage_door: ['open', 'closed'],
  window: ['open', 'closed'],
  opening: ['open', 'closed'],
  lock: ['unlocked', 'locked'],
  motion: ['motion', 'no motion'],
  occupancy: ['somebody there', 'nobody there'],
  presence: ['home', 'away'],
  moisture: ['wet', 'dry'],
  smoke: ['smoke', 'no smoke'],
  gas: ['gas', 'no gas'],
  carbon_monoxide: ['carbon monoxide', 'no carbon monoxide'],
  battery: ['battery low', 'battery fine'],
  problem: ['problem', 'no problem'],
  safety: ['unsafe', 'safe'],
  tamper: ['tampered with', 'untouched'],
  connectivity: ['connected', 'not connected'],
  plug: ['plugged in', 'unplugged'],
  power: ['power', 'no power'],
  vibration: ['vibration', 'still'],
};

/**
 * One line of plain text. The name of a device is whatever somebody typed or the device itself reports, so
 * characters nobody can see are taken out: those that break a line or steer a terminal become a space, those
 * without a width or that turn the reading direction round are dropped.
 */
const cut = (value: string, max: number): string => value.replace(/\p{Cf}/gu, '').replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, max);

/**
 * The phone app of Home Assistant gives every phone a sensor whose state is the street address the phone is at.
 * The owner can rename it, so the parts of an address it carries beside the state are looked for as well.
 */
const isStreetAddress = (id: string, attributes: Json): boolean => /_geocoded_location(?:_\d+)?$/.test(id) || Object.keys(attributes).some((name) => /thoroughfare$/i.test(name));
const ADDRESS_WITHHELD = 'a street address, which is not passed on';

/** Home Assistant writes times for Greenwich. A bot repeats what it reads, so it is given the time on this computer's clock. */
function when(value: unknown): string {
  const at = new Date(textOf(value));
  if (Number.isNaN(at.getTime())) return '';
  const two = (part: number): string => String(part).padStart(2, '0');
  const behind = at.getTimezoneOffset();
  const zone = `${behind > 0 ? '-' : '+'}${two(Math.floor(Math.abs(behind) / 60))}:${two(Math.abs(behind) % 60)}`;
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}${zone}`;
}

/** The state in words: with its unit, and for a contact or sensor what its "on" stands for. */
function stateWords(id: string, state: string, attributes: Json): string {
  if (isStreetAddress(id, attributes)) return ADDRESS_WITHHELD;
  const means = id.startsWith('binary_sensor.') ? ON_MEANS[textOf(attributes['device_class'])] : undefined;
  if (means !== undefined && (state === 'on' || state === 'off')) return means[state === 'on' ? 0 : 1];
  const unit = textOf(attributes['unit_of_measurement']);
  return cut(unit !== '' && state !== 'unavailable' && state !== 'unknown' ? `${state} ${unit}` : state, 255);
}

function plain(value: unknown): string | number | boolean | undefined {
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value === '' ? undefined : cut(value, 120);
  if (Array.isArray(value)) return cut(value.filter((entry) => typeof entry === 'string').join(', '), 200) || undefined;
  return undefined;
}

function device(record: Json): { id: string; name: string; line: string } | null {
  const id = textOf(record['entity_id']);
  if (!id.includes('.') || typeof record['state'] !== 'string') return null;
  const attributes = isObject(record['attributes']) ? record['attributes'] : {};
  const name = cut(textOf(attributes['friendly_name']), 120);
  const out: Json = { id: cut(id, 255), ...(name !== '' ? { name } : {}), state: stateWords(id, record['state'], attributes), since: when(record['last_changed']) };
  // Home Assistant counts brightness to 255; people and its own "brightness_pct" count to 100.
  if (typeof attributes['brightness'] === 'number') out['brightness_pct'] = Math.round((attributes['brightness'] / 255) * 100);
  const kind = plain(attributes['device_class']);
  if (kind !== undefined) out['what'] = kind;
  for (const field of TOLD) {
    const value = plain(attributes[field]);
    if (value !== undefined) out[field] = value;
  }
  return { id, name, line: JSON.stringify(out) };
}

/** Whether every word is found in the name or the id, whatever the case. */
function fits(entry: { id: string; name: string }, search: string): boolean {
  const where = `${entry.name} ${entry.id.replace(/[._]/g, ' ')} ${entry.id}`.toLowerCase();
  return search.toLowerCase().split(/\s+/).every((word) => where.includes(word));
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Null when it is not an answer about devices. `args` holds what was asked for and not sent (parameters "in: answer"). */
export function homeStates(text: string, args: Readonly<Record<string, unknown>>, changed: boolean): string | null {
  const answer = parse(text);
  const records = Array.isArray(answer) ? answer : isObject(answer) ? [answer] : null;
  if (records === null) return null;
  const all = records.map((record) => (isObject(record) ? device(record) : null)).filter((entry) => entry !== null);
  if (all.length < records.length) return null;
  if (changed) {
    // Home Assistant says "done" also about a device that does not exist, and then names none that changed.
    if (all.length === 0) return 'Home Assistant took the request and names no device that changed. Either it was so already, or this device does not exist or does not answer. Read it with get_device before you say that it is done.';
    return ['These changed so far; a slow device may still be moving:', ...all.slice(0, MAX_DEVICES).map((entry) => entry.line)].join('\n');
  }
  const kind = textOf(args['kind']);
  const search = textOf(args['search']).trim();
  const found = all.filter((entry) => (kind === '' || entry.id.startsWith(`${kind}.`)) && (search === '' || fits(entry, search)));
  if (!Array.isArray(answer)) return found.map((entry) => entry.line).join('\n');
  if (found.length === 0) return `None of the ${all.length} devices fits. Try without "kind", or with another word: what a device is called is up to the owner.`;
  const shown = found.slice(0, MAX_DEVICES);
  const lines = shown.map((entry) => entry.line);
  if (shown.length < found.length) {
    const counts = new Map<string, number>();
    for (const entry of found) counts.set(entry.id.split('.')[0] ?? '', (counts.get(entry.id.split('.')[0] ?? '') ?? 0) + 1);
    lines.unshift(`${shown.length} of ${found.length} are listed. Narrow it with "kind" or "search". How many there are of each kind: ${[...counts].map(([name, count]) => `${cut(name, 40)} ${count}`).slice(0, 40).join(', ')}.`);
  }
  return lines.join('\n');
}

/** What one device did: a line for each change, the latest last. Null when it is not such an answer. */
export function homeHistory(text: string): string | null {
  const answer = parse(text);
  if (!Array.isArray(answer) || !answer.every(Array.isArray)) return null;
  const lists = answer as unknown[][];
  const records = lists.flat();
  if (records.length === 0) return 'Home Assistant has nothing recorded for this device in that time. Either nothing was recorded, or no device has this id.';
  // Only the first record of a device says what it is; the ones after it give the state and the time.
  const saysWhat = (list: unknown[]): Json | undefined => list.find((record): record is Json => isObject(record) && typeof record['entity_id'] === 'string');
  const about = (record: Json): { id: string; attributes: Json } => ({ id: textOf(record['entity_id']), attributes: isObject(record['attributes']) ? record['attributes'] : {} });
  const first = saysWhat(records);
  if (first === undefined) return null;
  const { id, attributes } = about(first);
  const changes = lists.flatMap((list) => {
    // Each list is one device, and is read as that one: an action added by hand can ask for several.
    const own = about(saysWhat(list) ?? first);
    return list.map((record) => (isObject(record) && typeof record['state'] === 'string' ? `${when(record['last_changed'] ?? record['last_updated'])}  ${stateWords(own.id, record['state'], own.attributes)}` : null)).filter((line) => line !== null);
  });
  const left = changes.length - MAX_CHANGES;
  return [
    JSON.stringify({ id: cut(id, 255), name: cut(textOf(attributes['friendly_name']), 120) }),
    'The first line is how it stood when the time began.',
    ...(left > 0 ? [`${left} earlier changes are left out; ask for a shorter time to see them.`] : []),
    ...changes.slice(-MAX_CHANGES),
  ].join('\n');
}

/** What Home Assistant itself gives as the reason, from a refusal of its own. Null for anything else. */
export function homeMessage(text: string): string | null {
  const answer = parse(text);
  const message = isObject(answer) ? cut(textOf(answer['message']), 500) : '';
  return message === '' ? null : message;
}
