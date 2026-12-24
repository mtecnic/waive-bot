import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in for Home Assistant on this computer. How it answers was read
 * from Home Assistant's own release 2026.12.3 (components/api and
 * components/history): every device in one list with everything it says about
 * itself, "200 OK" and an empty list for a device that does not exist, a
 * sentence in "message" when a service refuses, and 500 when a device fails.
 */

export interface MockHome {
  origin: string;
  token: string;
  /** Every request, in order. */
  requests: { method: string; path: string; query: string; body: string; authorization: string }[];
  /** The state of a device now. */
  state(id: string): string | undefined;
  /** More devices, for a large home. */
  add(count: number): void;
  /** When set, the next service call fails like a device that does not answer. */
  nextFault?: string;
  close(): Promise<void>;
}

interface Device {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed: string;
}

/** What only the home itself needs to know: must never reach a bot. */
export const PRIVATE_AT_HOME = { latitude: 52.370216, cameraKey: 'camera-key-9c1f', pictureKey: 'picture-key-77ab' } as const;

const at = '2026-12-24T07:15:00.000000+00:00';
const device = (entity_id: string, state: string, attributes: Record<string, unknown> = {}): Device => ({ entity_id, state, attributes, last_changed: at });

function devices(): Device[] {
  return [
    device('light.kitchen', 'off', { friendly_name: 'Kitchen lamp', supported_color_modes: ['color_temp', 'xy'], supported_features: 44 }),
    device('light.hall', 'on', { friendly_name: 'Hall', brightness: 128 }),
    device('switch.heater', 'off', { friendly_name: 'Heater in the shed' }),
    device('climate.living_room', 'heat', { friendly_name: 'Living room', temperature: 20.5, current_temperature: 19.2, hvac_action: 'heating', hvac_modes: ['off', 'heat', 'auto'] }),
    device('lock.front_door', 'locked', { friendly_name: 'Front door' }),
    device('cover.garage', 'closed', { friendly_name: 'Garage', device_class: 'garage' }),
    device('binary_sensor.back_door', 'on', { friendly_name: 'Back door', device_class: 'door' }),
    device('sensor.outside', '4.5', { friendly_name: 'Outside', unit_of_measurement: '°C', device_class: 'temperature' }),
    device('scene.film', 'unknown', { friendly_name: 'Film evening' }),
    device('script.leave', 'off', { friendly_name: 'Leaving the house' }),
    device('alarm_control_panel.house', 'disarmed', { friendly_name: 'Alarm', code_format: 'number' }),
    device('person.ada', 'home', { friendly_name: 'Ada', latitude: PRIVATE_AT_HOME.latitude, longitude: 4.895168, gps_accuracy: 12, user_id: 'u1' }),
    device('camera.porch', 'idle', { friendly_name: 'Porch', access_token: PRIVATE_AT_HOME.cameraKey, entity_picture: `/api/camera_proxy/camera.porch?token=${PRIVATE_AT_HOME.cameraKey}` }),
    device('media_player.living_room', 'playing', { friendly_name: 'Speaker', volume_level: 0.4, media_title: 'So What', media_artist: 'Miles Davis', entity_picture: `/api/media_player_proxy/media_player.living_room?token=${PRIVATE_AT_HOME.pictureKey}` }),
  ];
}

/** What a service makes of a device: the new state, or null for one this stand-in does not have. */
function after(service: string, now: string): string | null {
  const states: Record<string, string> = { turn_on: 'on', turn_off: 'off', lock: 'locked', unlock: 'unlocked', open_cover: 'opening', close_cover: 'closing', media_play: 'playing', media_pause: 'paused', alarm_arm_home: 'arming', alarm_arm_away: 'arming', alarm_arm_night: 'arming' };
  return ['set_temperature', 'volume_set'].includes(service) ? now : (states[service] ?? null);
}

export async function startMockHome(options: { token: string }): Promise<MockHome> {
  const all = devices();
  const home: MockHome = { origin: '', token: options.token, requests: [], state: (id) => all.find((entry) => entry.entity_id === id)?.state, add: (count) => void all.push(...Array.from({ length: count }, (_, index) => device(`sensor.extra_${index}`, String(index), { friendly_name: `Extra ${index}`, padding: 'x'.repeat(2000) }))), close: () => Promise.resolve() };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://home');
      const body = Buffer.concat(chunks).toString('utf8');
      const authorization = String(req.headers.authorization ?? '');
      home.requests.push({ method: req.method ?? '', path: decodeURIComponent(url.pathname), query: url.search, body, authorization });
      const json = (status: number, value: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (authorization !== `Bearer ${options.token}`) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
        return void res.end('401: Unauthorized');
      }
      const path = decodeURIComponent(url.pathname);
      if (req.method === 'GET' && path === '/api/states') return json(200, all);
      if (req.method === 'GET' && path.startsWith('/api/states/')) {
        const found = all.find((entry) => entry.entity_id === path.slice('/api/states/'.length));
        return found !== undefined ? json(200, found) : json(404, { message: 'Entity not found.' });
      }
      if (req.method === 'GET' && path.startsWith('/api/history/period/')) {
        const id = url.searchParams.get('filter_entity_id');
        if (id === null) return json(400, { message: 'filter_entity_id is missing' });
        const found = all.find((entry) => entry.entity_id === id);
        if (found === undefined) return json(200, []);
        return json(200, [[{ entity_id: id, state: 'off', attributes: found.attributes, last_changed: '2026-12-23T22:00:00+00:00', last_updated: '2026-12-23T22:00:00+00:00' }, { state: 'on', last_changed: '2026-12-24T02:13:00+00:00' }, { state: 'off', last_changed: '2026-12-24T02:14:30+00:00' }]]);
      }
      const [, domain, service] = /^\/api\/services\/([a-z_]+)\/([a-z_]+)$/.exec(path) ?? [];
      if (req.method === 'POST' && domain !== undefined && service !== undefined) {
        if (home.nextFault !== undefined) {
          const message = home.nextFault;
          delete home.nextFault;
          return json(500, { message });
        }
        const asked = JSON.parse(body) as Record<string, unknown>;
        if (service === 'volume_set' && asked['volume_level'] === undefined) return json(400, { message: "required key not provided @ data['volume_level']" });
        const found = all.find((entry) => entry.entity_id === asked['entity_id'] && entry.entity_id.startsWith(`${domain}.`));
        const next = found === undefined ? null : after(service, found.state);
        // Nothing there, or nothing that changed: "200 OK" and an empty list, as the real one answers.
        if (found === undefined || next === null || (next === found.state && Object.keys(asked).length === 1)) return json(200, []);
        found.state = next;
        if (typeof asked['brightness_pct'] === 'number') found.attributes['brightness'] = Math.round(asked['brightness_pct'] * 2.55);
        if (typeof asked['temperature'] === 'number') found.attributes['temperature'] = asked['temperature'];
        return json(200, [found]);
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('404: Not Found');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  home.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  home.close = () =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return home;
}
