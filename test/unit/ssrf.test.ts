import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FetchRefusedError, pinnedLookup, safeFetch } from '../../src/agent-host/web/fetch';
import type { SafeFetchOptions } from '../../src/agent-host/web/fetch';
import { checkDestination, formatIp, isBlockedAddress, isLocalNetworkAddress, parseIpLiteral } from '../../src/agent-host/web/ssrf';
import type { MockWeb } from '../fixtures/mockWeb';
import { startMockWeb } from '../fixtures/mockWeb';

/** A public address (a documentation-free, routable one) that no test ever really connects to. */
const PUBLIC = '93.184.216.34';

type Lookup = NonNullable<SafeFetchOptions['lookup']>;

/** A resolver that answers from a table and counts how often each name was asked. */
function resolver(table: Record<string, string[] | (() => string[])>): { lookup: Lookup; calls: Record<string, number> } {
  const calls: Record<string, number> = {};
  return {
    calls,
    lookup: (hostname) => {
      calls[hostname] = (calls[hostname] ?? 0) + 1;
      const entry = table[hostname];
      if (entry === undefined) return Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
      const addresses = typeof entry === 'function' ? entry() : entry;
      return Promise.resolve(addresses.map((address) => ({ address, family: address.includes(':') ? (6 as const) : (4 as const) })));
    },
  };
}

const check = (url: string, lookup: Lookup, extra: { testHosts?: Record<string, string>; anyPort?: boolean } = {}) => checkDestination(new URL(url), { lookup, ...extra });

describe('isBlockedAddress: IPv4 (X-06)', () => {
  it('refuses loopback, every private range, link-local, CGNAT, "this network", multicast, reserved and broadcast', () => {
    for (const ip of [
      '127.0.0.1', '127.255.255.254', '10.0.0.1', '10.255.255.255', '192.168.0.1', '192.168.255.255', '169.254.169.254', '169.254.0.1',
      '100.64.0.1', '100.127.255.255', '0.0.0.0', '0.1.2.3', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
      '192.0.0.1', '192.0.2.5', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9',
    ]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
  });

  it('refuses the whole of 172.16.0.0/12, and nothing on either side of it', () => {
    // Every second octet from 16 to 31, at both ends of each block: a check for "172.16." alone misses fifteen of them.
    for (let second = 16; second <= 31; second += 1) {
      expect(isBlockedAddress(`172.${second}.0.1`), `172.${second}.0.1`).toBe(true);
      expect(isBlockedAddress(`172.${second}.255.254`), `172.${second}.255.254`).toBe(true);
    }
    expect(isBlockedAddress('172.15.255.255')).toBe(false);
    expect(isBlockedAddress('172.32.0.1')).toBe(false);
  });

  it('allows ordinary public addresses, including the neighbours of blocked ranges', () => {
    for (const ip of [PUBLIC, '8.8.8.8', '1.1.1.1', '9.255.255.255', '11.0.0.1', '100.63.255.255', '100.128.0.1', '169.253.1.1', '169.255.1.1', '192.167.1.1', '192.169.1.1', '223.255.255.255', '126.1.1.1', '128.1.1.1']) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
  });

  it('fails closed on anything that is not an address', () => {
    for (const text of ['', 'example.com', '1.2.3.4.5', '256.1.1.1', '::g', 'fe80::1%eth0', '12345678901234567890']) {
      expect(isBlockedAddress(text), text).toBe(true);
    }
  });
});

describe('isBlockedAddress: IPv6 (X-06)', () => {
  it('refuses unspecified, loopback, unique-local, link-local, site-local, multicast and documentation', () => {
    for (const ip of ['::', '::1', '0:0:0:0:0:0:0:1', 'fc00::1', 'fd12:3456:789a::1', 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fe80::1', 'febf::1', 'fec0::1', 'ff02::1', 'ff0e::1', '2001:db8::1', '100::1', '[::1]', '[fd00::1]']) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
  });

  it('judges IPv4-mapped, NAT64 and 6to4 forms by the IPv4 address inside them', () => {
    for (const ip of [
      '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:172.20.1.1', '::ffff:7f00:1', '::ffff:a00:1', '0:0:0:0:0:ffff:c0a8:101',
      '64:ff9b::127.0.0.1', '64:ff9b::a00:1', '64:ff9b::169.254.169.254', '64:ff9b:1::1',
      '2002:7f00:1::1', '2002:a00:1::', '2002:c0a8:101::1',
      '::127.0.0.1', '::10.0.0.1', '2001:0:1234::1',
    ]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of [`::ffff:${PUBLIC}`, '::ffff:808:808', '64:ff9b::808:808', '2002:808:808::1']) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
  });

  it('allows ordinary public IPv6', () => {
    for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001:81b::200e', 'fbff::1', 'fe7f::1']) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
  });
});

describe('parseIpLiteral: every way an address can be written (X-06)', () => {
  const v4 = (text: string): string | null => {
    const parsed = parseIpLiteral(text);
    return parsed === null ? null : formatIp(parsed);
  };

  it('normalises decimal, octal, hex and short IPv4 forms to the address they mean', () => {
    expect(v4('127.0.0.1')).toBe('127.0.0.1');
    expect(v4('2130706433')).toBe('127.0.0.1'); // one decimal number
    expect(v4('0177.0.0.1')).toBe('127.0.0.1'); // octal first part
    expect(v4('0177.0.0.01')).toBe('127.0.0.1');
    expect(v4('017700000001')).toBe('127.0.0.1'); // one octal number
    expect(v4('0x7f.0.0.1')).toBe('127.0.0.1');
    expect(v4('0x7f000001')).toBe('127.0.0.1');
    expect(v4('0X7F.1')).toBe('127.0.0.1');
    expect(v4('127.1')).toBe('127.0.0.1'); // the last part fills the rest
    expect(v4('10.1.257')).toBe('10.1.1.1');
    expect(v4('3232235777')).toBe('192.168.1.1');
    expect(v4('0xa9fea9fe')).toBe('169.254.169.254');
    expect(v4('0251.0376.0251.0376')).toBe('169.254.169.254');
    expect(v4('127.0.0.1.')).toBe('127.0.0.1');
  });

  it('every one of those forms of a private address is blocked', () => {
    for (const text of ['2130706433', '0177.0.0.1', '017700000001', '0x7f.0.0.1', '0x7f000001', '127.1', '0', '0x0', '3232235777', '0xa9fea9fe', '0251.0376.0251.0376', '167772161', '012.0.0.1']) {
      expect(isBlockedAddress(text), text).toBe(true);
    }
  });

  it('a name is not an address, and a broken number is not one either', () => {
    for (const text of ['example.com', 'localhost', '1.2.3.4.5', '0x', '08.1.1.1', '1.2.3.999', '4294967296', '1e3', 'a.b.c.d', '']) {
      if (text === '0x') expect(v4(text)).toBe('0.0.0.0');
      else expect(parseIpLiteral(text), text).toBeNull();
    }
  });

  it('reads IPv6 with and without brackets, compressed, and with a dotted tail', () => {
    expect(parseIpLiteral('[::1]')).toEqual({ family: 6, bytes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1] });
    expect(formatIp(parseIpLiteral('::ffff:10.0.0.1') ?? { family: 4, bytes: [] })).toBe('0:0:0:0:0:ffff:a00:1');
    expect(formatIp(parseIpLiteral('2001:DB8::8:800:200C:417A') ?? { family: 4, bytes: [] })).toBe('2001:db8:0:0:8:800:200c:417a');
    for (const bad of ['1::2::3', '1:2:3:4:5:6:7:8:9', '12345::1', '::ffff:1.2.3', '::ffff:1.2.3.4.5', '1:2:3:4:5:6:7', ':::']) {
      expect(parseIpLiteral(bad), bad).toBeNull();
    }
  });
});

describe('checkDestination (X-06, P-363)', () => {
  it('a public name resolving to a private address is refused', async () => {
    for (const address of ['10.0.0.5', '127.0.0.1', '192.168.1.10', '172.31.4.4', '169.254.169.254', '100.64.0.9', '::1', 'fd00::5', 'fe80::1', '::ffff:10.0.0.5']) {
      const r = resolver({ 'intranet.example.com': [address] });
      expect(await check('https://intranet.example.com/admin', r.lookup), address).toEqual({ ok: false, reason: 'private-address' });
    }
  });

  it('a name with one public and one private address is refused whole: every address is checked', async () => {
    const r = resolver({ 'mixed.example.com': [PUBLIC, '10.0.0.5'] });
    expect(await check('https://mixed.example.com/', r.lookup)).toEqual({ ok: false, reason: 'private-address' });
    const reversed = resolver({ 'mixed.example.com': ['10.0.0.5', PUBLIC] });
    expect(await check('https://mixed.example.com/', reversed.lookup)).toEqual({ ok: false, reason: 'private-address' });
  });

  it('a public name gives back the address that was checked, resolved exactly once', async () => {
    const r = resolver({ 'example.com': [PUBLIC] });
    expect(await check('https://example.com/page', r.lookup)).toEqual({ ok: true, address: PUBLIC, family: 4, port: 443, hostname: 'example.com' });
    expect(await check('http://example.com/page', r.lookup)).toMatchObject({ ok: true, port: 80 });
    expect(r.calls['example.com']).toBe(2);
  });

  it('address literals are judged without any lookup, in every written form', async () => {
    const r = resolver({});
    for (const url of [
      'http://127.0.0.1/', 'http://2130706433/', 'http://0177.0.0.1/', 'http://0x7f.1/', 'http://127.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fd00::1]/',
      'http://[fe80::1]/', 'http://169.254.169.254/latest/meta-data/', 'http://0.0.0.0/', 'http://10.1.2.3/', 'http://172.16.0.1/', 'http://192.168.0.1/', 'http://[64:ff9b::7f00:1]/',
    ]) {
      expect(await check(url, r.lookup), url).toEqual({ ok: false, reason: 'private-address' });
    }
    expect(await check(`http://${PUBLIC}/`, r.lookup)).toEqual({ ok: true, address: PUBLIC, family: 4, port: 80, hostname: PUBLIC });
    expect(Object.keys(r.calls)).toEqual([]);
  });

  it('refuses other schemes, credentials in the address, unusual ports and names that do not resolve', async () => {
    const r = resolver({ 'example.com': [PUBLIC], 'empty.example.com': [] });
    expect(await check('ftp://example.com/', r.lookup)).toEqual({ ok: false, reason: 'scheme' });
    expect(await check('file:///etc/passwd', r.lookup)).toEqual({ ok: false, reason: 'scheme' });
    expect(await check('https://user:pass@example.com/', r.lookup)).toEqual({ ok: false, reason: 'credentials' });
    expect(await check('https://user@example.com/', r.lookup)).toEqual({ ok: false, reason: 'credentials' });
    expect(await check('http://example.com:8080/', r.lookup)).toEqual({ ok: false, reason: 'port' });
    expect(await check('http://example.com:22/', r.lookup)).toEqual({ ok: false, reason: 'port' });
    expect(await check('http://example.com:8080/', r.lookup, { anyPort: true })).toMatchObject({ ok: true, port: 8080 });
    expect(await check('https://nowhere.example.com/', r.lookup)).toEqual({ ok: false, reason: 'no-address' });
    expect(await check('https://empty.example.com/', r.lookup)).toEqual({ ok: false, reason: 'no-address' });
  });

  it('the test-host mapping is the only way to loopback, only for a made-up name, and only to 127.0.0.1', async () => {
    const r = resolver({});
    const testHosts = { 'site.test': '127.0.0.1:18080', 'bad.test': '10.0.0.5:80', '127.0.0.1': '127.0.0.1:18080' };
    expect(await check('http://site.test/x', r.lookup, { testHosts })).toEqual({ ok: true, address: '127.0.0.1', family: 4, port: 18080, hostname: 'site.test' });
    expect(await check('http://bad.test/', r.lookup, { testHosts })).toEqual({ ok: false, reason: 'no-address' });
    // An address literal is never mapped: loopback written as loopback stays refused.
    expect(await check('http://127.0.0.1:18080/', r.lookup, { testHosts, anyPort: true })).toEqual({ ok: false, reason: 'private-address' });
    // Without the mapping the same name is an ordinary name that does not resolve.
    expect(await check('http://site.test/x', r.lookup)).toEqual({ ok: false, reason: 'no-address' });
    // A name inherited from Object.prototype is not a mapping.
    expect(await check('http://constructor/', r.lookup, { testHosts })).toEqual({ ok: false, reason: 'no-address' });
  });
});

describe('safeFetch connects to the address that was checked (X-06, P-363)', () => {
  let web: MockWeb;
  const signal = new AbortController().signal;

  beforeAll(async () => {
    web = await startMockWeb();
    web.route('/page', { body: '<html><body><main>Hello from the page</main></body></html>' });
  });
  afterAll(async () => {
    await web.close();
  });

  /** Records where each hop was sent, then carries the bytes to the local mock instead of the internet. */
  function recordingDial(): { dial: NonNullable<SafeFetchOptions['dial']>; dialled: string[] } {
    const dialled: string[] = [];
    return {
      dialled,
      dial: (target) => {
        dialled.push(`${target.hostname}->${target.address}:${target.port}`);
        return net.connect(web.port, '127.0.0.1');
      },
    };
  }

  const options = (over: Partial<SafeFetchOptions>): SafeFetchOptions => ({ network: { mode: 'unrestricted' }, maxBytes: 100_000, timeoutMs: 5000, maxRedirects: 5, ...over });

  it('a name whose second resolution differs: resolved once, and the socket goes to the first, checked address', async () => {
    let asked = 0;
    // The first answer is public and passes the check. Every later answer is loopback.
    const r = resolver({ 'rebind.example.com': () => ((asked += 1) === 1 ? [PUBLIC] : ['127.0.0.1']) });
    const { dial, dialled } = recordingDial();
    const before = web.requests.length;
    const result = await safeFetch('http://rebind.example.com/page', options({ lookup: r.lookup, dial }), signal);
    expect(result.status).toBe(200);
    expect(r.calls['rebind.example.com']).toBe(1);
    expect(dialled).toEqual([`rebind.example.com->${PUBLIC}:80`]);
    // The request still names the site, so the Host header and a certificate check are about the real name.
    expect(web.requests[before]?.host).toBe('rebind.example.com');
  });

  it('the lookup handed to Node answers with the checked address and nothing else, in both calling styles', () => {
    const lookup = pinnedLookup(PUBLIC, 4);
    const single: unknown[] = [];
    lookup('anything.example', {}, (err, address, family) => single.push(err, address, family));
    expect(single).toEqual([null, PUBLIC, 4]);
    const all: unknown[] = [];
    lookup('anything.example', { all: true }, (err, addresses) => all.push(err, addresses));
    expect(all).toEqual([null, [{ address: PUBLIC, family: 4 }]]);
    const bare: unknown[] = [];
    (lookup as unknown as (host: string, cb: (...args: unknown[]) => void) => void)('x', (...args) => bare.push(...args));
    expect(bare).toEqual([null, PUBLIC, 4]);
  });

  it('with no seam at all, a mapped test host is reached through the pinned lookup: the name itself resolves nowhere', async () => {
    const r = resolver({});
    const result = await safeFetch('http://site.test/page', options({ lookup: r.lookup, testHosts: { 'site.test': web.address } }), signal);
    expect(result.status).toBe(200);
    expect(result.connected).toEqual([web.address]);
    expect(Buffer.from(result.body).toString('utf8')).toContain('Hello from the page');
    expect(r.calls).toEqual({});
  });

  it('a public name resolving to a private address is refused before any connection', async () => {
    const r = resolver({ 'intranet.example.com': ['10.0.0.5'] });
    const { dial, dialled } = recordingDial();
    const err = await safeFetch('http://intranet.example.com/', options({ lookup: r.lookup, dial }), signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FetchRefusedError);
    expect((err as FetchRefusedError).refusal).toBe('privateAddress');
    expect(dialled).toEqual([]);
  });

  it('a 302 to loopback is refused, by name and by address, and nothing is sent there', async () => {
    const r = resolver({ 'public.example.com': [PUBLIC], 'evil.example.com': ['127.0.0.1'] });
    for (const location of ['http://127.0.0.1/admin', 'http://localhost.evil.example.com/', 'http://evil.example.com/', 'http://[::1]/', 'http://2130706433/', 'http://0177.0.0.1/']) {
      web.redirect('/go', location);
      const table = resolver({ 'public.example.com': [PUBLIC], 'evil.example.com': ['127.0.0.1'], 'localhost.evil.example.com': ['127.0.0.1'] });
      const { dial, dialled } = recordingDial();
      const err = await safeFetch('http://public.example.com/go', options({ lookup: table.lookup, dial }), signal).catch((e: unknown) => e);
      expect(err, location).toBeInstanceOf(FetchRefusedError);
      expect((err as FetchRefusedError).refusal, location).toBe('redirectBlocked');
      // One connection only: the first hop. The redirect target was never contacted.
      expect(dialled, location).toEqual([`public.example.com->${PUBLIC}:80`]);
    }
    expect(r.calls).toEqual({});
  });

  it('a 302 to a link-local address (cloud metadata) is refused', async () => {
    for (const location of ['http://169.254.169.254/latest/meta-data/iam/', 'http://[fe80::1]/', 'http://metadata.example.com/']) {
      web.redirect('/meta', location);
      const r = resolver({ 'public.example.com': [PUBLIC], 'metadata.example.com': ['169.254.169.254'] });
      const { dial, dialled } = recordingDial();
      const err = await safeFetch('http://public.example.com/meta', options({ lookup: r.lookup, dial }), signal).catch((e: unknown) => e);
      expect((err as FetchRefusedError).refusal, location).toBe('redirectBlocked');
      expect(dialled).toHaveLength(1);
    }
  });

  it('every hop of a redirect chain is resolved and checked on its own, and each connection goes to its own checked address', async () => {
    web.redirect('/a', 'http://second.example.com/b');
    web.redirect('/b', 'http://third.example.com/page');
    const r = resolver({ 'first.example.com': [PUBLIC], 'second.example.com': ['8.8.8.8'], 'third.example.com': ['1.1.1.1'] });
    const { dial, dialled } = recordingDial();
    const result = await safeFetch('http://first.example.com/a', options({ lookup: r.lookup, dial }), signal);
    expect(result.status).toBe(200);
    expect(result.hops).toEqual(['http://first.example.com/a', 'http://second.example.com/b', 'http://third.example.com/page']);
    expect(dialled).toEqual([`first.example.com->${PUBLIC}:80`, 'second.example.com->8.8.8.8:80', 'third.example.com->1.1.1.1:80']);
    expect(r.calls).toEqual({ 'first.example.com': 1, 'second.example.com': 1, 'third.example.com': 1 });
  });
});

describe('a listed private host: the one way to a private address, for an owner\'s own connection (X-06, C2)', () => {
  const listed = (url: string, lookup: Lookup) => checkDestination(new URL(url), { lookup, anyPort: true, allowPrivate: true });

  it('isLocalNetworkAddress names loopback and the private ranges, and nothing else that is blocked', () => {
    for (const ip of ['127.0.0.1', '127.9.9.9', '10.0.0.5', '172.16.0.1', '172.31.255.254', '192.168.1.20', '100.64.0.1', '::1', 'fc00::1', 'fd12:3456::9', '::ffff:192.168.1.20']) {
      expect(isLocalNetworkAddress(ip), ip).toBe(true);
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    // Blocked, and never openable by any list: link-local (cloud metadata), unspecified, multicast, reserved.
    for (const ip of ['169.254.169.254', '0.0.0.0', '224.0.0.1', '255.255.255.255', '240.0.0.1', 'fe80::1', 'ff02::1', '::', '::ffff:169.254.169.254', '192.0.2.1', 'not-an-ip']) {
      expect(isLocalNetworkAddress(ip), ip).toBe(false);
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of [PUBLIC, '8.8.8.8', '172.32.0.1', '2606:4700::1']) expect(isLocalNetworkAddress(ip), ip).toBe(false);
  });

  it('a cloud\'s metadata service that sits in a private range is refused like the link-local one, whatever a list says', async () => {
    const services = ['100.100.100.200', '::ffff:100.100.100.200', 'fd00:ec2::254', 'fd00:0ec2:0:0:0:0:0:254', 'fd00:ec2::23', 'fd20:ce::254'];
    for (const ip of services) {
      expect(isLocalNetworkAddress(ip), ip).toBe(false);
      expect(isBlockedAddress(ip), ip).toBe(true);
      const { lookup } = resolver({ 'nas.home.test': [ip], 'both.home.test': ['192.168.1.20', ip] });
      for (const host of [ip.includes(':') ? `[${ip}]` : ip, 'nas.home.test', 'both.home.test']) expect(await listed(`http://${host}/`, lookup), `${host} ${ip}`).toEqual({ ok: false, reason: 'private-address' });
    }
    // Their neighbours are ordinary addresses of the owner's own.
    for (const ip of ['100.100.100.201', 'fd00:ec3::254', 'fd20:ce::253']) expect(isLocalNetworkAddress(ip), ip).toBe(true);
  });

  it('without the flag nothing changed: every private form is still refused', async () => {
    const { lookup } = resolver({ 'nas.home.test': ['192.168.1.20'] });
    for (const url of ['http://127.0.0.1:8080/', 'http://10.0.0.5/', 'http://[::1]/', 'http://nas.home.test/']) {
      expect(await check(url, lookup, { anyPort: true }), url).toEqual({ ok: false, reason: 'private-address' });
    }
  });

  it('with the flag a loopback or private literal is let through, marked private, at the address that was written', async () => {
    const { lookup, calls } = resolver({});
    expect(await listed('http://127.0.0.1:8080/x', lookup)).toEqual({ ok: true, address: '127.0.0.1', family: 4, port: 8080, hostname: '127.0.0.1', private: true });
    expect(await listed('http://192.168.1.20:5000/', lookup)).toMatchObject({ ok: true, address: '192.168.1.20', port: 5000, private: true });
    // Every other way of writing the same address ends at the same checked address.
    expect(await listed('http://2130706433:8080/', lookup)).toMatchObject({ ok: true, address: '127.0.0.1', private: true });
    expect(calls).toEqual({});
  });

  it('with the flag a name that resolves into the owner\'s network is let through, and the connection goes to that checked address', async () => {
    const { lookup, calls } = resolver({ 'nas.home.test': ['192.168.1.20'], 'mixed.home.test': [PUBLIC, '10.0.0.5'] });
    expect(await listed('http://nas.home.test:5000/', lookup)).toEqual({ ok: true, address: '192.168.1.20', family: 4, port: 5000, hostname: 'nas.home.test', private: true });
    expect(await listed('https://mixed.home.test/', lookup)).toMatchObject({ ok: true, address: PUBLIC });
    expect(calls['nas.home.test']).toBe(1);
  });

  it('even a listed host cannot be a way to link-local, metadata, multicast or unspecified addresses', async () => {
    const { lookup } = resolver({ 'meta.test': ['169.254.169.254'], 'both.test': ['10.0.0.5', '169.254.169.254'], 'zero.test': ['0.0.0.0'], 'v6ll.test': ['fe80::1'] });
    for (const url of ['http://169.254.169.254/latest/', 'http://0.0.0.0:8080/', 'http://[fe80::1]/', 'http://[ff02::1]/', 'http://[::ffff:169.254.169.254]/', 'http://meta.test/', 'http://both.test/', 'http://zero.test/', 'http://v6ll.test/']) {
      expect(await listed(url, lookup), url).toEqual({ ok: false, reason: 'private-address' });
    }
  });

  it('a public address is not marked private, so the https rule still applies to it', async () => {
    const { lookup } = resolver({ 'api.example.test': [PUBLIC] });
    const result = await listed('https://api.example.test/', lookup);
    expect(result).toEqual({ ok: true, address: PUBLIC, family: 4, port: 443, hostname: 'api.example.test' });
  });
});
