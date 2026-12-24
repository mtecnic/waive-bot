import type { HttpApiConnector, HttpOperation, HttpParameter } from './connectors';
import { isMessagingSession, sessionKindOfId } from './sessions';
import type { ShopPreset } from './shopPresets';
import type { ActionClass } from './tools';

/**
 * The ready-made connection for a smart home that runs on Home Assistant,
 * in the owner's own network, and what each of its actions may do unasked.
 *
 * The interface was read from Home Assistant's own release 2026.12.3
 * (homeassistant/components: api, history, and the services of each kind of
 * device).
 */

const ENTITY = (kind: string, what: string): HttpParameter => ({ name: 'entity_id', in: 'body', required: true, schema: { type: 'string', maxLength: 255 }, description: `Which ${what}, by the id list_devices gave, such as ${kind}.example. One at a time`, startsWith: `${kind}.` });
const action = (values: readonly string[], description: string): HttpParameter => ({ name: 'action', in: 'path', required: true, schema: { type: 'string', enum: [...values] }, description });
const number = (name: string, description: string, minimum: number, maximum: number, required = false): HttpParameter => ({ name, in: 'body', required, schema: { type: 'number', minimum, maximum }, description });

const service = (name: string, description: string, path: string, parameters: HttpParameter[]): HttpOperation => ({ name, description, method: 'POST', path, parameters, bodyEncoding: 'json', access: 'write', answer: 'home-states' });

/** Kinds of device a bot can look for. The first part of every id says which kind it is. */
const KINDS = ['light', 'switch', 'media_player', 'climate', 'sensor', 'binary_sensor', 'cover', 'lock', 'alarm_control_panel', 'fan', 'vacuum', 'scene', 'script', 'person', 'weather'] as const;

export const HOME_ASSISTANT: ShopPreset = {
  id: 'home-assistant',
  name: 'Home Assistant',
  about: 'Your smart home: lights, heating, music, sensors, doors and scenes.',
  auth: { type: 'bearer' },
  steps: [
    'In Home Assistant, make a user of its own for waivebot under Settings, People. Leave "Administrator" off, so that the key cannot change how your home is set up.',
    'Sign in to Home Assistant as that user. Click its name at the bottom left, then "Security", and under "Long-lived access tokens" press "Create token".',
    'Copy the token here. Home Assistant shows it only once.',
  ],
  keyLabels: { secret: 'Long-lived access token' },
  place: 'home',
  addressLabel: 'Address of Home Assistant',
  addressNote: 'As it stands in your browser at home. If the name is not found, use the IP address, such as http://192.168.1.20:8123. An address with http is not encrypted, so somebody else on your own network could read along; it is refused for an address on the internet.',
  changesLabel: 'They may also work the devices',
  addressHint: 'http://homeassistant.local:8123',
  changesNote:
    'Lights, music, fans and a robot vacuum: asked, until you say "Always" or set the bot to Trusted. Plugs, heating and scenes: asked, until you say "Always" for that very one. Locks, doors, garages, blinds, alarms and scripts: asked every single time, also at Full auto, and only in a chat with you, where the question waits five minutes at most. A goal, a workflow, a helper or a scheduled task cannot use them. Turning an alarm off is not offered.',
  operations: [
    {
      name: 'list_devices',
      description: 'List the devices and sensors of the home with their state now. Narrow it with kind or search: a home has hundreds.',
      method: 'GET',
      path: '/states',
      parameters: [
        { name: 'kind', in: 'answer', required: false, schema: { type: 'string', enum: [...KINDS] }, description: 'Only this kind. cover is blinds, doors and garages; binary_sensor is contacts, motion, smoke and leaks' },
        { name: 'search', in: 'answer', required: false, schema: { type: 'string', maxLength: 100 }, description: 'Only those with these words in the name, such as kitchen' },
      ],
      bodyEncoding: 'json',
      access: 'read',
      answer: 'home-states',
    },
    {
      name: 'get_device',
      description: 'Read one device or sensor: its state now and since when.',
      method: 'GET',
      path: '/states/{entity_id}',
      parameters: [{ name: 'entity_id', in: 'path', required: true, schema: { type: 'string', maxLength: 255 }, description: 'The id list_devices gave, such as light.kitchen' }],
      bodyEncoding: 'json',
      access: 'read',
      answer: 'home-states',
    },
    {
      name: 'device_history',
      description: 'What one device or sensor did over a time, for example whether a door was opened last night. Home Assistant keeps ten days unless set otherwise.',
      method: 'GET',
      path: '/history/period/{from}',
      parameters: [
        { name: 'from', in: 'path', required: true, schema: { type: 'string', maxLength: 40 }, description: 'From when, as 2026-03-14 or 2026-03-14T22:00', dateAs: 'date-time' },
        { name: 'to', in: 'query', required: false, schema: { type: 'string', maxLength: 40 }, description: 'Until when, written the same way. One day after "from" if left out', dateAs: 'date-time', sendAs: 'end_time' },
        { name: 'entity_id', in: 'query', required: true, schema: { type: 'string', maxLength: 255 }, description: 'The id list_devices gave, such as binary_sensor.front_door', sendAs: 'filter_entity_id' },
      ],
      fixed: [{ in: 'query', name: 'minimal_response', value: '1' }],
      bodyEncoding: 'json',
      access: 'read',
      answer: 'home-history',
    },
    service('set_light', 'Turn a light on or off, and set how bright and which colour.', '/services/light/{action}', [
      action(['turn_on', 'turn_off'], 'turn_on also changes a light that is on already'),
      ENTITY('light', 'light'),
      number('brightness_pct', 'How bright, 1 to 100. Only with turn_on', 1, 100),
      number('color_temp_kelvin', 'From 2000 (warm) to 6500 (cold). Only with turn_on', 1000, 12000),
      { name: 'color_name', in: 'body', required: false, schema: { type: 'string', maxLength: 40 }, description: 'A colour as an English word, such as orange. Only with turn_on' },
    ]),
    service('set_music', 'Play, pause, skip or set the volume of a speaker or television.', '/services/media_player/{action}', [
      action(['media_play', 'media_pause', 'media_stop', 'media_next_track', 'media_previous_track', 'volume_set', 'turn_on', 'turn_off'], 'volume_set needs volume_level'),
      ENTITY('media_player', 'speaker or television'),
      number('volume_level', 'From 0 (silent) to 1 (loudest). Only with volume_set', 0, 1),
    ]),
    service('set_fan', 'Turn a fan on or off.', '/services/fan/{action}', [action(['turn_on', 'turn_off'], 'What it should do'), ENTITY('fan', 'fan')]),
    service('set_vacuum', 'Start, pause or send home a robot vacuum.', '/services/vacuum/{action}', [action(['start', 'pause', 'return_to_base'], 'What it should do'), ENTITY('vacuum', 'vacuum')]),
    service('set_switch', 'Turn a plug or switch on or off. What hangs on it is not known: read its name first.', '/services/switch/{action}', [action(['turn_on', 'turn_off'], 'What it should do'), ENTITY('switch', 'switch')]),
    service('set_temperature', 'Set the wanted temperature of a thermostat, in the unit the home uses.', '/services/climate/set_temperature', [ENTITY('climate', 'thermostat'), number('temperature', 'The wanted temperature', 0, 100, true)]),
    service('set_heating_mode', 'Set what a thermostat or air conditioner does: heat, cool, automatic or off.', '/services/climate/set_hvac_mode', [
      ENTITY('climate', 'thermostat'),
      { name: 'hvac_mode', in: 'body', required: true, schema: { type: 'string', enum: ['off', 'heat', 'cool', 'heat_cool', 'auto', 'dry', 'fan_only'] }, description: 'One of the modes get_device lists for it' },
    ]),
    service('activate_scene', 'Set a scene the owner made, such as "film evening".', '/services/scene/turn_on', [ENTITY('scene', 'scene')]),
    service('set_lock', 'Lock or unlock a door. The owner is asked every time.', '/services/lock/{action}', [action(['lock', 'unlock'], 'What it should do'), ENTITY('lock', 'lock')]),
    service('set_cover', 'Open, close or stop a blind, a garage door or a gate. The owner is asked every time.', '/services/cover/{action}', [action(['open_cover', 'close_cover', 'stop_cover'], 'What it should do'), ENTITY('cover', 'blind, door or gate')]),
    service('arm_alarm', 'Switch the alarm on. Switching it off is not possible from here. The owner is asked every time.', '/services/alarm_control_panel/{action}', [
      action(['alarm_arm_home', 'alarm_arm_away', 'alarm_arm_night'], 'With people at home, with nobody there, or for the night'),
      ENTITY('alarm_control_panel', 'alarm'),
    ]),
    service('run_script', 'Run a script the owner made in Home Assistant. The owner is asked every time, because a script can do anything.', '/services/script/turn_on', [ENTITY('script', 'script')]),
  ],
};

/** What a kind of device can be left to: see `homeActionClass`. Every kind that is not here asks every time. */
const HOME_KINDS: Readonly<Record<string, ActionClass>> = {
  light: 'home-control',
  media_player: 'home-control',
  fan: 'home-control',
  vacuum: 'home-control',
  // A plug can have a heater on it, a scene can hold a door, and a house left at 5 degrees freezes: each is
  // allowed for good one by one, by the owner who knows what it does.
  switch: 'home-switch',
  scene: 'home-switch',
  climate: 'home-switch',
};

/** The values an action of the first two kinds may take. One that is not here, such as a whole area, could reach devices nobody named. */
const HOME_VALUES: ReadonlySet<string> = new Set(['action', 'entity_id', 'brightness_pct', 'color_temp_kelvin', 'color_name', 'volume_level', 'temperature', 'hvac_mode']);

/**
 * Which rule an action on the home is judged by, or null for a connection
 * that is not one. Taken from the address the action really calls and not
 * from its name or a mark beside it, so an action somebody added by hand,
 * and one of a kind this does not know, asks every time.
 */
export function homeActionClass(connector: Pick<HttpApiConnector, 'preset'>, operation: Pick<HttpOperation, 'path' | 'parameters' | 'bodySchema' | 'fixed'>): Extract<ActionClass, 'home-control' | 'home-switch' | 'home-secure'> | null {
  if (connector.preset !== 'home-assistant') return null;
  const kind = /^\/services\/([a-z_]+)\/(?:[a-z_]+|\{action\})$/.exec(operation.path)?.[1];
  // Without the condition on the id, the action could name a device of another kind.
  const bound =
    kind !== undefined &&
    operation.bodySchema === undefined &&
    operation.fixed === undefined &&
    operation.parameters.every((parameter) => HOME_VALUES.has(parameter.name) && parameter.sendAs === undefined) &&
    operation.parameters.some((parameter) => parameter.name === 'entity_id' && parameter.in === 'body' && parameter.required && parameter.startsWith === `${kind}.`);
  const found = bound ? HOME_KINDS[kind] : undefined;
  return found === 'home-control' || found === 'home-switch' ? found : 'home-secure';
}

/**
 * How long a request for a lock, a door, an alarm or a script waits for the owner at most, whatever they set
 * for requests in general: a yes is for doing it now, and one given in the evening to what was asked at noon
 * would open the door in the evening.
 */
export const HOME_SECURE_WAIT_MS = 5 * 60 * 1000;
/** The same, in the words of the card and of what a bot is told. */
export const HOME_SECURE_WAIT_WORDS = 'five minutes at most';

/**
 * Whether the owner may be asked about a lock, a door, an alarm or a script from this conversation at all:
 * only from an ordinary chat in the app, or from a turn on a messaging platform that somebody is waiting at
 * (that it is the owner's own direct messages is for the main process to confirm). A goal, a background task, a
 * scheduled task, a workflow and a group conversation of several bots go on with nobody looking, whatever they
 * say about themselves. A helper is refused too, also the helper of an ordinary chat: its conversation does not
 * say whose helper it is, and the bot it works for can ask by itself. The agent host and the main process both
 * judge by this one function, and the main process has the last word.
 */
export function homeSecureMayAsk(from: { sessionId?: string | undefined; unattended: boolean; delegated?: unknown }): boolean {
  if (from.unattended || from.delegated !== undefined || from.sessionId === undefined) return false;
  return isMessagingSession(from.sessionId) || sessionKindOfId(from.sessionId) === 'chat';
}

/** What a bot is told about when the owner is asked, for each kind of action on the home. It holds at every level the bot can be set to. */
export const HOME_ASKED_WORDS: Readonly<Record<NonNullable<ReturnType<typeof homeActionClass>>, string>> = {
  'home-control': 'This works something in the home. The user is asked first and sees the exact request, unless they allowed this kind of action for good or set this bot to a level that does it by itself.',
  'home-switch': 'This works something in the home. The user is asked first and sees the exact request, unless they allowed it for good for this very device.',
  'home-secure': `This works something in the home. The user is asked first, every time, sees the exact request and has ${HOME_SECURE_WAIT_WORDS} to answer. It is only possible in a chat with the user, not in a goal, a workflow, a helper's task or a task that runs by itself.`,
};

/** One device as Home Assistant writes its ids. A list of several, or "all", is not one. */
export const HOME_DEVICE = /^[a-z0-9_]{1,64}\.[a-z0-9_]{1,190}$/;

/**
 * What a standing "Always" is given for: a kind of action for lights and
 * music ("connector:home:set_light"), and one device or scene for the rest
 * ("connector:home:activate_scene:scene.film_evening").
 */
export function homeRuleKey(connectorId: string, operation: string, kind: ActionClass, device: string): string {
  return `connector:${connectorId}:${operation}${kind === 'home-control' ? '' : `:${device}`}`;
}

const SERVICE_WORDS: Readonly<Record<string, string>> = {
  turn_on: 'Turn on',
  turn_off: 'Turn off',
  media_play: 'Play on',
  media_pause: 'Pause',
  media_stop: 'Stop',
  media_next_track: 'Next track on',
  media_previous_track: 'Previous track on',
  volume_set: 'Set the volume of',
  start: 'Start',
  pause: 'Pause',
  return_to_base: 'Send home',
  set_temperature: 'Set the temperature of',
  set_hvac_mode: 'Set the mode of',
  lock: 'Lock',
  unlock: 'UNLOCK',
  open_cover: 'OPEN',
  close_cover: 'Close',
  stop_cover: 'Stop',
  alarm_arm_home: 'Switch on the alarm (at home)',
  alarm_arm_away: 'Switch on the alarm (away)',
  alarm_arm_night: 'Switch on the alarm (night)',
};

/**
 * What a request to the home does, in the words of a card's title: "UNLOCK lock.front_door". Null when the
 * address is not one of its services, and when the request holds anything the title would leave out: "UNLOCK
 * lock.shed" over a request that also names the whole house would be read as the shed.
 */
export function homeActionWords(url: string, body: unknown): string | null {
  const [, kind, called] = /\/api\/services\/([a-z_]+)\/([a-z_]+)$/.exec(url) ?? [];
  if (typeof body !== 'object' || body === null || Object.keys(body).some((name) => name === 'action' || !HOME_VALUES.has(name))) return null;
  const device = (body as Record<string, unknown>)['entity_id'];
  if (kind === undefined || called === undefined || typeof device !== 'string' || !HOME_DEVICE.test(device)) return null;
  const words = kind === 'scene' ? 'Set the scene' : kind === 'script' ? 'RUN the script' : SERVICE_WORDS[called];
  return words === undefined ? null : `${words} ${device}`;
}

export type HomeAddress = { ok: true; baseUrl: string; allowedHosts: string[] } | { ok: false; message: string };

/**
 * Whether a host looks like it is on the owner's own computer or network,
 * judged from how it is written. This only decides what a form says and
 * fills in; what may really be reached is decided where the connection is
 * made, from the address itself.
 */
export function looksPrivate(entry: string): boolean {
  // An IPv6 address stands in brackets, and its colons are not where a port begins.
  const six = /^\[([0-9a-f:.]*)\]/i.exec(entry)?.[1]?.toLowerCase();
  if (six !== undefined) return six === '::1' || (/^f[cd][0-9a-f]{2}:/.test(six) && !/^(?:fd00:ec2:|fd20:ce::254$)/.test(six));
  const host = (entry.split(':')[0] ?? '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  const quad = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (quad !== null) {
    const bytes = quad.slice(1).map(Number);
    // In a private range, and never the owner's: where a rented server at Alibaba is told its own secrets.
    if ([100, 100, 100, 200].every((byte, at) => bytes[at] === byte)) return false;
    const [a = 0, b = 0] = bytes;
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  // A single word without a dot is a machine on the local network.
  return !host.includes('.');
}

/**
 * Whether what a connection to a home sends stays on the owner's own computer or network, as far as its
 * address says. An address that cannot be read does not say so, and neither does one behind a tunnel: that is
 * an address on the network the tunnel ends in.
 */
export function homeStaysInside(connector: Pick<HttpApiConnector, 'baseUrl' | 'tunnel'>): boolean {
  if (connector.tunnel !== undefined) return false;
  try {
    return looksPrivate(new URL(connector.baseUrl).hostname);
  } catch {
    return false;
  }
}

/** The address of Home Assistant from what the owner typed: a page of it copied from the browser, a name, or an IP address. */
export function homeAddress(typed: string): HomeAddress {
  const trimmed = typed.trim();
  const unreadable: HomeAddress = { ok: false, message: 'Enter the address of Home Assistant as it stands in your browser, such as http://homeassistant.local:8123.' };
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  let url: URL;
  try {
    url = new URL(withScheme ? trimmed : `http://${trimmed}`);
  } catch {
    return unreadable;
  }
  const host = url.hostname.toLowerCase();
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '' || !/^[a-z0-9.-]+$/.test(host)) return unreadable;
  const own = looksPrivate(host);
  if (!withScheme) {
    // Typed without http: at home that is Home Assistant's usual door, anywhere else only an encrypted one will do.
    if (!own) url.protocol = 'https:';
    else if (url.port === '') url.port = '8123';
  }
  if (url.protocol === 'http:' && !own) return { ok: false, message: 'Over http:// your token would cross the internet where others can read it. Use the address inside your home, or one that starts with https://.' };
  return { ok: true, baseUrl: `${url.origin}/api`, allowedHosts: own ? [url.host.toLowerCase()] : [] };
}
