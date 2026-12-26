import { describe, expect, it } from 'vitest';
import { fitAddresses, ROOM, withRoom } from '../../../src/main/backup/reach';
import { switchOff } from '../../../src/main/backup/switches';
import type { AddressLine } from '../../../src/shared/backup';
import { SHOWN_NAME } from '../../../src/shared/backup';
import { egressDestinations } from '../../../src/shared/egress';
import { PRESETS } from '../../../src/shared/presets';
import { Settings } from '../../../src/shared/settings';

// What a backup keeps on that reaches out is on the page before the owner confirms, or it is off. A made-up backup
// can hold any number of services to push the one that counts out of sight.

const provider = (id: string, baseUrl: string, more: object = {}) => ({ id, label: id, adapter: 'openai-chat', auth: 'bearer', local: false, baseUrl, ...more });
const mailbox = (id: string, host: string, smtpHost = host, more: object = {}) => ({ id, label: id, provider: 'imap', address: `${id}@example.com`, imap: { host, port: 993, security: 'tls', smtpHost, smtpPort: 465, smtpSecurity: 'tls', username: id }, ...more });
const shop = (id: string, host: string, more: object = {}) => ({ kind: 'http-api', id, name: id, enabled: true, baseUrl: `https://${host}/api`, allowedHosts: [host], auth: { type: 'none' }, operations: [], ...more });
const tunnel = (host: string, port: number) => ({ host, port, username: 'me', auth: 'key', hostKeyFingerprint: `SHA256:${'A'.repeat(43)}` });
const known = (row: AddressLine): boolean => row.known === true;
const list = <T>(count: number, make: (n: number) => T): T[] => Array.from({ length: count }, (_, n) => make(n));

describe('the one rule for what has room on the page', () => {
  it('gives an entry all of its rows or none, and names every entry that has none', () => {
    const rowsOf = (n: number): string[] => list(n, (i) => `${n}.${i}`);
    // One that does not fit does not take the rest with it.
    expect(withRoom([2, 3, 1, 5], rowsOf, 4)).toEqual({ rows: ['2.0', '2.1', '1.0'], cut: new Set([3, 5]) });
    // One that needs no row is never cut.
    expect(withRoom([4, 0], rowsOf, 4).cut).toEqual(new Set());
  });
});

describe('the addresses on the page', () => {
  it('tell a service the app knows from one it does not, by where the address really leads', () => {
    const settings = Settings.parse({
      providers: [
        ...PRESETS.filter((preset) => preset.baseUrl !== '').map((preset) => provider(preset.id, preset.baseUrl)),
        provider('looks-right', 'https://api.openai.com.example.net/v1'),
        provider('hides', 'https://api.openai.com:pw@example.org/v1?x=1'),
        provider('off', 'http://192.168.1.9:8080/v1', { enabled: false }),
      ],
      mail: { mailboxes: [mailbox('known', 'imap.gmail.com', 'smtp.gmail.com'), mailbox('other', 'mail.example.net'), mailbox('half', 'imap.gmail.com', 'smtp.example.net')] },
    });
    const { addresses, again, settings: after } = fitAddresses(settings);
    expect(addresses.filter((row) => !known(row))).toEqual([
      { what: 'mail', name: 'other@example.com', address: 'mail.example.net' },
      { what: 'mail', name: 'half@example.com', address: 'smtp.example.net' },
      { what: 'model', name: 'looks-right', address: 'https://api.openai.com.example.net/v1' },
      { what: 'model', name: 'hides', address: 'https://example.org/v1' },
    ]);
    // What the app knows is listed as well, by itself. What is off is not.
    expect(addresses.filter(known).map((row) => row.name)).toEqual(['known@example.com', 'known@example.com', 'half@example.com', ...PRESETS.filter((preset) => preset.baseUrl !== '').map((preset) => preset.id)]);
    expect(again).toEqual([]);
    expect(after).toEqual(settings);
  });

  it('name every place a connection leads to: its server, a tunnel, a second host and where it signs in', () => {
    const { addresses } = fitAddresses(
      Settings.parse({
        connectors: [
          shop('shop', 'shop.example.com', { allowedHosts: ['shop.example.com', 'files.example.com'], tunnel: tunnel('tunnel.example.com', 2222), auth: { type: 'oauth2', grant: 'authorization_code', authorizationUrl: 'https://login.example.com/start', tokenUrl: 'https://tokens.example.com/get', clientId: 'x', scopes: [] } }),
          { kind: 'database', id: 'stock', name: 'Stock', engine: 'postgresql', host: 'db.example.com', port: 5432, database: 'x', username: 'x', tls: 'verify' },
          { kind: 'google-sheets', id: 'sheets', name: 'Sheets', spreadsheets: [] },
          { kind: 'quickbooks', id: 'try', name: 'Try', books: 'test' },
          { kind: 'quickbooks', id: 'ledger', name: 'Ledger', books: 'real' },
          { kind: 'files', id: 'folder', name: 'Folder', folders: [{ path: '/srv/x' }] },
        ],
        search: { providers: [{ id: 'web', kind: 'searxng', label: 'Search', baseUrl: 'https://search.example.com' }] },
      }),
    );
    expect(addresses.map((row) => `${row.what} ${row.name} ${row.address}${known(row) ? ' (known)' : ''}`)).toEqual([
      'connection shop tunnel.example.com:2222',
      'connection shop https://shop.example.com/api',
      'connection shop shop.example.com',
      'connection shop files.example.com',
      'connection shop https://login.example.com/start',
      'connection shop https://tokens.example.com/get',
      'connection Stock db.example.com:5432',
      'connection Sheets https://sheets.googleapis.com (known)',
      'connection Try https://sandbox-quickbooks.api.intuit.com (known)',
      'connection Ledger https://quickbooks.api.intuit.com (known)',
      'search Search https://search.example.com',
    ]);
  });

  it('are those of what is on, however many switched-off ones come before it', () => {
    const { addresses, settings } = fitAddresses(Settings.parse({ providers: [...list(60, (n) => provider(`filler${n}`, `https://f${n}.example.net/v1`, { enabled: false })), provider('real', 'http://127.0.0.1:9/v1')], mail: { mailboxes: [mailbox('mine', 'mail.example.net')] } }));
    expect(addresses.map((row) => row.address)).toEqual(['mail.example.net', 'http://127.0.0.1:9/v1']);
    expect(settings.providers.find((entry) => entry.id === 'real')?.enabled).toBe(true);
  });

  it('switch off what has no room, mail servers last, and say how many', () => {
    const settings = Settings.parse({
      providers: list(70, (n) => provider(`p${n}`, `https://p${n}.example.net/v1`)),
      mail: { mailboxes: list(3, (n) => mailbox(`m${n}`, `m${n}.example.net`)) },
      connectors: list(2, (n) => shop(`c${n}`, `c${n}.example.net`)),
      search: { providers: [{ id: 'web', kind: 'searxng', label: 'Search', baseUrl: 'https://search.example.com' }] },
    });
    const { addresses, settings: after, again } = fitAddresses(settings);
    expect(addresses.slice(0, 4).map((row) => row.address)).toEqual(['m0.example.net', 'm1.example.net', 'm2.example.net', 'https://p0.example.net/v1']);
    expect(after.mail.mailboxes.map((entry) => entry.enabled)).toEqual([true, true, true]);
    expect(after.providers.filter((entry) => entry.enabled).map((entry) => entry.id)).toEqual(list(ROOM - 3, (n) => `p${n}`));
    expect([after.connectors.map((entry) => entry.enabled), after.search.providers.map((entry) => entry.enabled)]).toEqual([[false, false], [false]]);
    expect(again).toEqual([{ what: 'models-off', count: 73 - ROOM }, { what: 'connections-off', count: 3 }]);
  });
});

/** The same numbers in every run. */
function dice(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

/** Hosts the app itself has for the services it knows by name: signing in, large files, downloads. A backup has no say in them. */
const FIXED = new Set(
  egressDestinations(
    Settings.parse({
      mail: { mailboxes: [{ id: 'g', label: 'g', provider: 'gmail', address: 'g@example.com' }, { id: 'm', label: 'm', provider: 'microsoft', address: 'm@example.com' }] },
      connectors: [{ kind: 'google-sheets', id: 'sheets', name: 'Sheets', spreadsheets: [] }, { kind: 'quickbooks', id: 'try', name: 'Try', books: 'test' }, { kind: 'quickbooks', id: 'ledger', name: 'Ledger', books: 'real' }],
    }),
  ).map(({ host }) => host),
);

describe('nothing that stays on is missing from the page', () => {
  it('whatever a backup holds, and however much of it', () => {
    let cutOnce = 0;
    for (let seed = 1; seed <= 60; seed += 1) {
      const roll = dice(seed);
      const some = (max: number): number => (roll(3) === 0 ? max : roll(max));
      const on = (): { enabled: boolean } => ({ enabled: roll(3) !== 0 });
      const host = (kind: string, n: number): string => `${kind}${n}-${seed}.example.net`;
      const settings = Settings.parse({
        providers: list(some(90), (n) => provider(`p${n}`, `https://${host('p', n)}/v1`, on())),
        mail: {
          mailboxes: list(some(16), (n) =>
            roll(4) === 0
              ? { id: `m${n}`, label: `m${n}`, provider: 'gmail', address: `m${n}@example.com`, ...on() }
              : mailbox(`m${n}`, host('in', n), host('out', n), { ...on(), ...(roll(2) === 0 ? { dav: { calendarUrl: `https://${host('cal', n)}/c`, contactsUrl: `https://${host('con', n)}/a` } } : {}) }),
          ),
        },
        connectors: list(some(64), (n) =>
          roll(4) === 0
            ? { kind: 'database', id: `c${n}`, name: `c${n}`, engine: 'postgresql', host: host('db', n), port: 5432, database: 'x', username: 'x', tls: 'verify', ...on(), ...(roll(2) === 0 ? { tunnel: tunnel(host('tun', n), 22) } : {}) }
            : shop(`c${n}`, host('c', n), { ...on(), allowedHosts: list(1 + roll(6), (i) => host(`also${i}-`, n)) }),
        ),
        search: { providers: list(some(4), (n) => ({ id: `s${n}`, kind: 'searxng', label: `s${n}`, baseUrl: `https://${host('s', n)}`, ...on() })) },
        mcp: { servers: list(some(32), (n) => ({ id: `t${n}`, label: `t${n}`, transport: { kind: 'http', url: `https://${host('t', n)}/mcp`, auth: 'oauth', oauthIssuer: `https://${host('i', n)}` } })) },
        integrations: { telegram: { enabled: true }, discord: { enabled: true }, slack: { enabled: true }, signIn: { chatgpt: { enabled: true } } },
        voice: { enabled: true, stt: { baseUrl: `https://${host('stt', 0)}` } },
        traces: { enabled: true, exportEnabled: true, otlpEndpoint: `https://${host('otlp', 0)}` },
      });
      const { settings: after, addresses, again } = fitAddresses(switchOff(settings, new Set()).settings);
      expect(addresses.length).toBeLessThanOrEqual(ROOM);
      const shown = addresses.map((row) => row.address).join('\n');
      // The list of everything the app may connect to is worked out by another part of it, from the settings alone.
      for (const { host: name } of egressDestinations(after)) if (!FIXED.has(name)) expect(shown).toContain(name.replace(/:22$/, ''));
      // By name too, so that a service at an address another one has cannot stand behind it.
      const names = new Set(addresses.map((row) => `${row.what} ${row.name}`));
      for (const entry of after.mail.mailboxes) if (entry.enabled) expect(names).toContain(`mail ${entry.address}`);
      for (const entry of after.providers) if (entry.enabled) expect(names).toContain(`model ${entry.label}`);
      for (const entry of after.connectors) if (entry.enabled) expect(names).toContain(`connection ${entry.name}`);
      for (const entry of after.search.providers) if (entry.enabled) expect(names).toContain(`search ${entry.label}`);
      // And whatever was switched off is counted.
      const enabled = (all: Settings): number => [...all.mail.mailboxes, ...all.providers, ...all.connectors, ...all.search.providers].filter((entry) => entry.enabled).length;
      const off = enabled(settings) - enabled(after);
      expect(again.reduce((sum, item) => sum + (item.count ?? 0), 0)).toBe(off);
      if (off > 0) cutOnce += 1;
      expect(addresses.every((row) => row.name.length <= SHOWN_NAME)).toBe(true);
    }
    expect(cutOnce).toBeGreaterThan(20);
  });
});
