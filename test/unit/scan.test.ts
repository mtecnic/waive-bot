import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SCAN_PORTS,
  allowedHost,
  createScanFetch,
  hostsInSubnet,
  isPrivateIPv4,
  ownAddresses,
  parseIPv4,
  scanHosts,
  defaultRouteAddress,
  interfaceRole,
  scanNetwork,
  scanSubnets,
  subnetsFromInterfaces,
  tcpConnect,
  type Connector,
  type InterfaceMap,
} from '../../src/providers/local/scan';
import { DEFAULT_TARGETS } from '../../src/providers/local/detect';
import {
  SCAN_CACHE_MAX_AGE_MS,
  eligibleServers,
  parseScanCache,
  revalidate,
  serializeScanCache,
  toCachedServers,
} from '../../src/providers/local/scanCache';
import type { DetectedRuntime, ScanProgress } from '../../src/shared/models';
import {
  getDeadPort,
  startGarbageServer,
  startHangingTcpServer,
  startMockGeneric,
  startMockSglang,
  startMockJson,
  startMockLlamaCpp,
  startMockLmStudio,
  startMockOllama,
  startSilentServer,
  type MockRuntime,
} from '../fixtures/mockRuntimes';
import { WAIT } from '../fixtures/waits';

const closers: Array<() => Promise<void>> = [];
async function up<T extends { close(): Promise<void> }>(p: Promise<T>): Promise<T> {
  const rt = await p;
  closers.push(() => rt.close());
  return rt;
}

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

/** Only loopback is touched: no subnets, and an interface map with nothing in it. */
const LOCAL_ONLY = { subnets: [] as string[], interfaces: {} as InterfaceMap };

const portOf = (rootUrl: string): number => Number(new URL(rootUrl).port);

describe('address filtering', () => {
  it('accepts only the three private ranges', () => {
    for (const ok of ['10.0.0.1', '10.255.255.254', '172.16.0.1', '172.31.255.254', '192.168.0.1', '192.168.255.1']) {
      expect(isPrivateIPv4(ok), ok).toBe(true);
    }
    for (const no of [
      '172.15.255.255',
      '172.32.0.1',
      '9.255.255.255',
      '11.0.0.1',
      '192.167.1.1',
      '192.169.1.1',
      '169.254.10.10',
      '100.64.0.1',
      '127.0.0.1',
      '8.8.8.8',
      '0.0.0.0',
      '255.255.255.255',
    ]) {
      expect(isPrivateIPv4(no), no).toBe(false);
    }
  });

  it('refuses anything that is not a plain dotted address', () => {
    for (const bad of ['', 'example.com', '10.0.0', '10.0.0.256', '10.0.0.1.5', '010.0.0.1', '10.0.0.1/24', '::1', '0x0a.0.0.1']) {
      expect(parseIPv4(bad), bad).toBeUndefined();
      expect(isPrivateIPv4(bad), bad).toBe(false);
    }
    expect(parseIPv4(' 192.168.1.20 ')).toEqual([192, 168, 1, 20]);
  });

  it('allows private and loopback hosts and nothing else', () => {
    expect(allowedHost('192.168.1.20')).toBe('192.168.1.20');
    expect(allowedHost('127.0.0.1')).toBe('127.0.0.1');
    expect(allowedHost('127.5.5.5')).toBe('127.5.5.5');
    expect(allowedHost('LOCALHOST')).toBe('127.0.0.1');
    for (const no of ['8.8.8.8', '172.32.0.1', '169.254.1.1', 'example.com', 'router.local', '192.168.1.300']) {
      expect(allowedHost(no), no).toBeUndefined();
    }
  });
});

describe('subnet enumeration', () => {
  const interfaces: InterfaceMap = {
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    eth0: [
      { address: 'fe80::1', family: 'IPv6', internal: false },
      { address: '192.168.1.37', family: 'IPv4', internal: false },
    ],
    wlan0: [{ address: '192.168.1.90', family: 'IPv4', internal: false }],
    // A /16 office network is still swept as the /24 around this machine.
    office: [{ address: '10.20.30.40', family: 4, internal: false }],
    wan: [{ address: '203.0.113.7', family: 'IPv4', internal: false }],
    linkLocal: [{ address: '169.254.3.4', family: 'IPv4', internal: false }],
    edge: [{ address: '172.32.0.9', family: 'IPv4', internal: false }],
    docker: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
    missing: undefined,
  };

  it('takes the /24 around each private address, once, skipping public, link-local and container networks', () => {
    expect(subnetsFromInterfaces(interfaces)).toEqual(['192.168.1.0/24', '10.20.30.0/24']);
  });

  it('never sweeps a VPN or other point-to-point link, even when all traffic leaves through it', () => {
    const vpn: InterfaceMap = {
      wlan0: [{ address: '192.168.1.37', family: 'IPv4', internal: false, netmask: '255.255.255.0' }],
      tun0: [{ address: '10.8.0.6', family: 'IPv4', internal: false, netmask: '255.255.255.0' }],
      utun4: [{ address: '10.99.1.2', family: 'IPv4', internal: false }],
      wg0: [{ address: '10.100.0.2', family: 'IPv4', internal: false }],
      'Corp VPN': [{ address: '10.50.0.9', family: 'IPv4', internal: false }],
      // No telling name, but a /32 has no neighbours.
      eth7: [{ address: '10.60.0.9', family: 'IPv4', internal: false, netmask: '255.255.255.255' }],
    };
    expect(subnetsFromInterfaces(vpn)).toEqual(['192.168.1.0/24']);
    expect(subnetsFromInterfaces(vpn, 4, '10.8.0.6')).toEqual(['192.168.1.0/24']);
    expect(scanSubnets({ interfaces: vpn, defaultAddress: '10.8.0.6' })).toEqual(['192.168.1.0/24']);
    expect(interfaceRole('tun0', { address: '10.8.0.6' })).toBe('tunnel');
    expect(interfaceRole('ppp0', { address: '10.8.0.6' })).toBe('tunnel');
    expect(interfaceRole('eth0', { address: '10.8.0.6', netmask: '255.255.255.254' })).toBe('tunnel');
    expect(interfaceRole('eth0', { address: '10.8.0.6', netmask: '255.255.0.0' })).toBe('lan');
  });

  it('reaches the real LAN on a PC full of virtual adapters, default route first', () => {
    // The order Windows lists them in on a developer PC: the real Wi-Fi comes last.
    const windows: InterfaceMap = {
      'vEthernet (Default Switch)': [{ address: '172.28.16.1', family: 'IPv4', internal: false }],
      'vEthernet (WSL)': [{ address: '172.29.96.1', family: 'IPv4', internal: false }],
      'VirtualBox Host-Only Network': [{ address: '192.168.56.1', family: 'IPv4', internal: false }],
      'VMware Network Adapter VMnet1': [{ address: '192.168.80.1', family: 'IPv4', internal: false }],
      'VMware Network Adapter VMnet8': [{ address: '192.168.136.1', family: 'IPv4', internal: false }],
      Ethernet: [{ address: '10.0.5.20', family: 'IPv4', internal: false }],
      'Wi-Fi': [{ address: '192.168.1.37', family: 'IPv4', internal: false }],
    };
    expect(subnetsFromInterfaces(windows)).toEqual(['10.0.5.0/24', '192.168.1.0/24']);
    expect(subnetsFromInterfaces(windows, 4, '192.168.1.37')).toEqual(['192.168.1.0/24', '10.0.5.0/24']);
    expect(subnetsFromInterfaces(windows, 1, '192.168.1.37')).toEqual(['192.168.1.0/24']);
    for (const name of ['docker0', 'br-3f2a', 'veth12ab', 'virbr0', 'vboxnet0', 'vmnet8']) {
      expect(interfaceRole(name, { address: '192.168.9.1' }), name).toBe('virtual');
    }
    expect(interfaceRole('enp3s0', { address: '172.17.0.1' })).toBe('virtual');
  });

  it('keeps a virtual switch only when it carries the default route', () => {
    // A Hyper-V external switch holds the PC's real LAN address.
    const hyperv: InterfaceMap = {
      'vEthernet (External)': [{ address: '192.168.1.37', family: 'IPv4', internal: false }],
      'vEthernet (Default Switch)': [{ address: '172.28.16.1', family: 'IPv4', internal: false }],
    };
    expect(subnetsFromInterfaces(hyperv)).toEqual([]);
    expect(subnetsFromInterfaces(hyperv, 4, '192.168.1.37')).toEqual(['192.168.1.0/24']);
  });

  it('asks the system for the default-route address without throwing', async () => {
    const address = await defaultRouteAddress();
    expect(address === undefined || typeof address === 'string').toBe(true);
  });

  it('caps the number of subnets', () => {
    const many: InterfaceMap = {};
    for (let i = 0; i < 9; i++) many[`eth${String(i)}`] = [{ address: `10.0.${String(i)}.5`, family: 'IPv4', internal: false }];
    expect(subnetsFromInterfaces(many)).toHaveLength(4);
    expect(subnetsFromInterfaces(many, 2)).toEqual(['10.0.0.0/24', '10.0.1.0/24']);
  });

  it('knows every address of this machine', () => {
    const own = ownAddresses(interfaces);
    expect(own.has('127.0.0.1')).toBe(true);
    expect(own.has('192.168.1.37')).toBe(true);
    expect(own.has('203.0.113.7')).toBe(true);
    expect(own.has('192.168.1.1')).toBe(false);
  });

  it('lists the hosts of a block, never more than a /24', () => {
    const full = hostsInSubnet('192.168.1.0/24');
    expect(full).toHaveLength(254);
    expect(full[0]).toBe('192.168.1.1');
    expect(full.at(-1)).toBe('192.168.1.254');
    expect(hostsInSubnet('10.20.30.40/16')).toEqual(hostsInSubnet('10.20.30.0/24'));
    expect(hostsInSubnet('10.20.30.40')).toHaveLength(254);
    expect(hostsInSubnet('192.168.1.130/30')).toEqual(['192.168.1.129', '192.168.1.130']);
    expect(hostsInSubnet('192.168.1.9/32')).toEqual(['192.168.1.9']);
    for (const bad of ['8.8.8.0/24', '169.254.0.0/16', '172.32.0.0/24', 'nonsense', '10.0.0.0/33', '10.0.0.0/24/1', '10.0.0.0/x']) {
      expect(hostsInSubnet(bad), bad).toEqual([]);
    }
  });

  it('builds the host list from loopback, allowed extras and the interface subnets', () => {
    const hosts = scanHosts({ interfaces, extraHosts: ['192.168.77.3', '8.8.8.8', 'example.com'] });
    expect(hosts[0]).toBe('127.0.0.1');
    expect(hosts[1]).toBe('192.168.77.3');
    // Two real networks; the container bridge in the list is left alone.
    expect(hosts).toHaveLength(2 + 2 * 254);
    expect(hosts).not.toContain('172.17.0.2');
    expect(hosts).not.toContain('8.8.8.8');
    expect(hosts.every((h) => h === '127.0.0.1' || isPrivateIPv4(h))).toBe(true);
    expect(scanHosts({ subnets: [], interfaces })).toEqual(['127.0.0.1']);
  });

  it('scans the detector ports plus 5000 and 8001', () => {
    for (const t of DEFAULT_TARGETS) expect(SCAN_PORTS).toContain(t.port);
    expect(SCAN_PORTS).toContain(5000);
    expect(SCAN_PORTS).toContain(8001);
    expect(new Set(SCAN_PORTS).size).toBe(SCAN_PORTS.length);
  });
});

describe('tcpConnect', () => {
  it('reports open, closed and aborted, and lets go of the socket', async () => {
    const srv = await up(startHangingTcpServer());
    const dead = await getDeadPort();
    const never = new AbortController().signal;
    expect(await tcpConnect('127.0.0.1', srv.port, 500, never)).toBe(true);
    expect(await tcpConnect('127.0.0.1', dead, 500, never)).toBe(false);
    const aborted = new AbortController();
    aborted.abort();
    expect(await tcpConnect('127.0.0.1', srv.port, 500, aborted.signal)).toBe(false);
    await expect.poll(() => srv.open()).toBe(0);
    expect(srv.accepted()).toBe(1);
  });
});

describe('scanNetwork on real loopback sockets', () => {
  it('finds each runtime with its kind and ignores everything else', async () => {
    const ollama = await up(startMockOllama({ loaded: [{ name: 'qwen3:14b', contextLength: 65536 }] }));
    const lmstudio = await up(startMockLmStudio());
    const llamacpp = await up(startMockLlamaCpp({ nCtx: 8192 }));
    const generic = await up(startMockGeneric({ models: [{ id: 'served', maxModelLen: 131072 }] }));
    const garbage = await up(startGarbageServer());
    const silent = await up(startSilentServer());
    const dead = await getDeadPort();

    const started = Date.now();
    const found = await scanNetwork({
      ...LOCAL_ONLY,
      ports: [ollama.port, lmstudio.port, llamacpp.port, generic.port, garbage.port, silent.port, dead],
      httpTimeoutMs: 400,
    });
    // The silent server costs one HTTP timeout, not one per fingerprint.
    expect(Date.now() - started).toBeLessThan(3000);

    const byPort = new Map(found.map((rt) => [portOf(rt.rootUrl), rt]));
    expect([...byPort.keys()].sort()).toEqual([ollama.port, lmstudio.port, llamacpp.port, generic.port].sort());
    expect(byPort.get(ollama.port)).toMatchObject({ kind: 'ollama', loadedContext: 65536, contextSource: 'ollama-ps' });
    expect(byPort.get(lmstudio.port)).toMatchObject({ kind: 'lmstudio', contextSource: 'lmstudio-loaded-instance' });
    expect(byPort.get(llamacpp.port)).toMatchObject({ kind: 'llamacpp', loadedContext: 8192 });
    expect(byPort.get(generic.port)).toMatchObject({
      kind: 'openai-compatible',
      openaiBaseUrl: `${generic.rootUrl}/v1`,
      loadedContext: 131072,
      contextSource: 'models-endpoint',
    });
    // Same below-minimum warning the loopback detector gives.
    expect(byPort.get(llamacpp.port)?.warnings[0]).toContain('-c 65536');
    for (const rt of found) {
      expect(rt.host).toBe('127.0.0.1');
      expect(rt.location).toBe('this-pc');
      expect(rt.latencyMs).toBeGreaterThanOrEqual(0);
    }
    const latencies = found.map((rt) => rt.latencyMs ?? -1);
    expect(latencies).toEqual([...latencies].sort((a, b) => a - b));
  });

  it('does not send HTTP to a closed port', async () => {
    const dead = await getDeadPort();
    const urls: string[] = [];
    const spy: typeof fetch = (input, init) => {
      urls.push(String(input));
      return fetch(input, init);
    };
    expect(await scanNetwork({ ...LOCAL_ONLY, ports: [dead], fetch: spy })).toEqual([]);
    expect(urls).toEqual([]);
  });

  it('gives up on a port that accepts but never answers', async () => {
    const hanging = await up(startHangingTcpServer());
    const started = Date.now();
    expect(await scanNetwork({ ...LOCAL_ONLY, ports: [hanging.port], httpTimeoutMs: 250 })).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(hanging.accepted()).toBeGreaterThan(1);
    await expect.poll(() => hanging.open()).toBe(0);
  });

  it('reports Ollama with no models pulled', async () => {
    const empty = await up(startMockOllama({ models: [] }));
    const versionOnly = await up(startMockJson({ '/api/version': { version: '0.9.0' } }));
    const found = await scanNetwork({ ...LOCAL_ONLY, ports: [empty.port, versionOnly.port] });
    expect(found).toHaveLength(2);
    for (const rt of found) {
      expect(rt).toMatchObject({ kind: 'ollama', models: [], location: 'this-pc', host: '127.0.0.1' });
      expect(rt.warnings.length).toBeGreaterThan(0);
    }
    const viaVersion = found.find((rt) => portOf(rt.rootUrl) === versionOnly.port);
    expect(viaVersion?.openaiBaseUrl).toBe(`${versionOnly.rootUrl}/v1`);
    expect(viaVersion?.warnings[0]).toContain('no models');
  });

  it('treats an explicit empty port list as nothing to scan', async () => {
    const progress: ScanProgress[] = [];
    expect(await scanNetwork({ ...LOCAL_ONLY, ports: [], onProgress: (p) => progress.push(p) })).toEqual([]);
    expect(progress.at(-1)).toEqual({ phase: 'done', done: 0, total: 0, found: 0, subnets: [] });
  });

  it('never rejects, even when fetch and the progress listener throw', async () => {
    const srv = await up(startMockOllama());
    const found = await scanNetwork({
      ...LOCAL_ONLY,
      ports: [srv.port],
      fetch: () => {
        throw new Error('boom');
      },
      onProgress: () => {
        throw new Error('listener broke');
      },
    });
    expect(found).toEqual([]);
  });
});

describe('scanNetwork with an injected connector', () => {
  it('never contacts an address outside the private and loopback ranges', async () => {
    const contacted = new Set<string>();
    const connect: Connector = (host) => {
      contacted.add(host);
      return Promise.resolve(false);
    };
    await scanNetwork({
      interfaces: { wan: [{ address: '203.0.113.7', family: 'IPv4', internal: false }] },
      subnets: ['8.8.8.0/24', '172.32.0.0/24', '169.254.0.0/24'],
      extraHosts: ['8.8.8.8', 'example.com', '172.32.0.1', '192.168.1.300', '10.1.2.3'],
      ports: [80],
      connect,
    });
    expect([...contacted].sort()).toEqual(['10.1.2.3', '127.0.0.1']);
  });

  it('sweeps host x port and keeps to the concurrency cap', async () => {
    let inFlight = 0;
    let peak = 0;
    let calls = 0;
    const connect: Connector = async () => {
      calls++;
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return false;
    };
    await scanNetwork({ interfaces: {}, subnets: ['192.168.50.0/24'], ports: [1234, 8080], concurrency: 16, connect });
    expect(calls).toBe(255 * 2);
    expect(peak).toBe(16);
  });

  it('reports tcp, then probe, then done, with counts that only go up', async () => {
    const srv = await up(startMockOllama());
    const garbage = await up(startGarbageServer());
    const dead = await getDeadPort();
    const progress: ScanProgress[] = [];
    const found = await scanNetwork({
      ...LOCAL_ONLY,
      extraHosts: ['127.0.0.2'],
      ports: [srv.port, garbage.port, dead],
      // 127.0.0.2 is not bound on every platform; answer for it without a socket.
      connect: (host, port, timeoutMs, signal) =>
        host === '127.0.0.1' ? tcpConnect(host, port, timeoutMs, signal) : Promise.resolve(false),
      onProgress: (p) => progress.push({ ...p }),
    });
    expect(found).toHaveLength(1);

    const phases = progress.map((p) => p.phase);
    expect([...new Set(phases)]).toEqual(['tcp', 'probe', 'done']);
    expect(phases.filter((p) => p === 'done')).toHaveLength(1);
    expect(phases.join(',')).toMatch(/^(tcp,)+(probe,)+done$/);
    for (const phase of ['tcp', 'probe'] as const) {
      const steps = progress.filter((p) => p.phase === phase);
      expect(steps[0]?.done).toBe(0);
      expect(steps.at(-1)?.done).toBe(steps.at(-1)?.total);
      for (let i = 1; i < steps.length; i++) {
        expect(steps[i]?.done).toBeGreaterThanOrEqual(steps[i - 1]?.done ?? 0);
        expect(steps[i]?.found).toBeGreaterThanOrEqual(steps[i - 1]?.found ?? 0);
        expect(steps[i]?.total).toBe(steps[0]?.total);
      }
    }
    expect(progress.find((p) => p.phase === 'tcp')?.total).toBe(6);
    expect(progress.find((p) => p.phase === 'probe')?.total).toBe(2);
    expect(progress.at(-1)).toEqual({ phase: 'done', done: 6, total: 6, found: 1, subnets: [] });
  });

  it('says in every progress update which networks are being looked at', async () => {
    const progress: ScanProgress[] = [];
    await scanNetwork({
      interfaces: {
        wlan0: [{ address: '192.168.1.37', family: 'IPv4', internal: false }],
        tun0: [{ address: '10.8.0.6', family: 'IPv4', internal: false }],
      },
      defaultAddress: null,
      ports: [1234],
      connect: () => Promise.resolve(false),
      onProgress: (p) => progress.push(p),
    });
    expect(progress.length).toBeGreaterThan(1);
    for (const p of progress) expect(p.subnets).toEqual(['192.168.1.0/24']);
  });

  it('throttles progress during a large sweep', async () => {
    let clock = 0;
    const progress: ScanProgress[] = [];
    await scanNetwork({
      interfaces: {},
      subnets: ['10.0.0.0/24'],
      ports: [1, 2, 3, 4],
      // One at a time, so the fake clock moves between completions rather than all at once.
      concurrency: 1,
      // Each connect "takes" a millisecond, so 1,020 of them span about one second of fake time.
      connect: () => {
        clock += 1;
        return Promise.resolve(false);
      },
      now: () => clock,
      onProgress: (p) => progress.push(p),
    });
    const tcp = progress.filter((p) => p.phase === 'tcp');
    expect(tcp.at(-1)).toMatchObject({ done: 1020, total: 1020 });
    expect(tcp.length).toBeGreaterThan(5);
    expect(tcp.length).toBeLessThanOrEqual(24);
  });

  it('keeps one entry for a server reachable on loopback and on this machine’s own address', async () => {
    const srv = await up(startMockOllama({ loaded: [{ name: 'qwen3:14b', contextLength: 65536 }] }));
    const other = await up(startMockLlamaCpp());
    const OWN = '192.168.7.5';
    const REMOTE = '192.168.7.9';
    // Stand-ins for other addresses: the own address reaches the same server as loopback, the remote one another.
    const route = (host: string, port: number): number | undefined => {
      if (port !== srv.port) return undefined;
      if (host === '127.0.0.1' || host === OWN) return srv.port;
      return host === REMOTE ? other.port : undefined;
    };
    const fakeFetch: typeof fetch = (input, init) => {
      const url = new URL(String(input));
      const target = route(url.hostname, Number(url.port));
      if (target === undefined) return Promise.reject(new TypeError('fetch failed'));
      return fetch(`http://127.0.0.1:${String(target)}${url.pathname}${url.search}`, init);
    };
    const found = await scanNetwork({
      interfaces: { eth0: [{ address: OWN, family: 'IPv4', internal: false }] },
      subnets: [],
      extraHosts: [REMOTE, OWN],
      ports: [srv.port],
      connect: (host, port) => Promise.resolve(route(host, port) !== undefined),
      fetch: fakeFetch,
    });
    expect(found.map((rt) => [rt.host, rt.location, rt.kind])).toEqual([
      ['127.0.0.1', 'this-pc', 'ollama'],
      [REMOTE, 'network', 'llamacpp'],
    ]);
    expect(found[1]?.rootUrl).toBe(`http://${REMOTE}:${String(srv.port)}`);
  });

  it('marks a server found only on this machine’s LAN address as this PC', async () => {
    const srv = await up(startMockOllama());
    const OWN = '10.9.8.7';
    const fakeFetch: typeof fetch = (input, init) => {
      const url = new URL(String(input));
      return fetch(`http://127.0.0.1:${String(srv.port)}${url.pathname}${url.search}`, init);
    };
    const found = await scanNetwork({
      interfaces: { eth0: [{ address: OWN, family: 'IPv4', internal: false }] },
      subnets: [],
      extraHosts: [OWN],
      ports: [srv.port],
      connect: (host) => Promise.resolve(host === OWN),
      fetch: fakeFetch,
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ host: OWN, location: 'this-pc' });
  });
});

describe('abort', () => {
  it('stops during the TCP phase and releases every connection', async () => {
    const controller = new AbortController();
    let open = 0;
    let started = 0;
    const connect: Connector = (_host, _port, _timeoutMs, signal) =>
      new Promise<boolean>((resolve) => {
        started++;
        open++;
        signal.addEventListener(
          'abort',
          () => {
            open--;
            resolve(false);
          },
          { once: true },
        );
      });
    const progress: ScanProgress[] = [];
    const pending = scanNetwork({
      interfaces: {},
      subnets: ['10.0.0.0/24'],
      ports: [1, 2, 3],
      concurrency: 50,
      connect,
      signal: controller.signal,
      onProgress: (p) => progress.push(p),
    });
    // Stopped once all fifty are under way, not after a length of time.
    await vi.waitFor(() => expect(started).toBe(50), WAIT);
    const at = Date.now();
    controller.abort();
    expect(await pending).toEqual([]);
    expect(Date.now() - at).toBeLessThan(200);
    expect(started).toBe(50);
    expect(open).toBe(0);
    expect(progress.at(-1)?.phase).toBe('done');
    expect(progress.some((p) => p.phase === 'probe')).toBe(false);
  });

  it('stops during the HTTP phase and closes its sockets', async () => {
    const hanging = await up(startHangingTcpServer());
    const controller = new AbortController();
    const progress: ScanProgress[] = [];
    const pending = scanNetwork({
      ...LOCAL_ONLY,
      ports: [hanging.port],
      httpTimeoutMs: 8000,
      signal: controller.signal,
      onProgress: (p) => progress.push(p),
    });
    await expect.poll(() => hanging.open()).toBeGreaterThan(0);
    const at = Date.now();
    controller.abort();
    expect(await pending).toEqual([]);
    expect(Date.now() - at).toBeLessThan(500);
    expect(progress.at(-1)?.phase).toBe('done');
    await expect.poll(() => hanging.open()).toBe(0);
  });

  it('does nothing when the signal is already aborted', async () => {
    const srv = await up(startMockOllama());
    let connects = 0;
    const progress: ScanProgress[] = [];
    const found = await scanNetwork({
      ...LOCAL_ONLY,
      ports: [srv.port],
      signal: AbortSignal.abort(),
      connect: () => {
        connects++;
        return Promise.resolve(true);
      },
      onProgress: (p) => progress.push(p),
    });
    expect(found).toEqual([]);
    expect(connects).toBe(0);
    expect(srv.requests).toEqual([]);
    expect(progress.at(-1)?.phase).toBe('done');
  });
});

describe('scan cache', () => {
  const NOW = 1_800_000_000_000;
  const HOME: InterfaceMap = { wlan0: [{ address: '192.168.1.37', family: 'IPv4', internal: false }] };
  const network = (host: string, port = 11434): DetectedRuntime => ({
    kind: 'ollama',
    rootUrl: `http://${host}:${String(port)}`,
    openaiBaseUrl: `http://${host}:${String(port)}/v1`,
    host,
    location: 'network',
    models: [],
    contextSource: 'unknown',
    warnings: [],
  });

  it('round-trips found servers and drops anything unsafe or unreadable', async () => {
    const srv = await up(startMockOllama());
    const found = await scanNetwork({ ...LOCAL_ONLY, ports: [srv.port] });
    const ctx = { interfaces: {}, now: NOW };
    const text = serializeScanCache(found, ctx);
    expect(parseScanCache(text)).toEqual([{ host: '127.0.0.1', port: srv.port, kind: 'ollama', seenAt: NOW }]);
    expect(toCachedServers(found, ctx)).toEqual(parseScanCache(text));

    const tampered = JSON.stringify({
      version: 2,
      servers: [
        { host: '8.8.8.8', port: 11434, kind: 'ollama', self: '8.8.8.9', seenAt: NOW },
        { host: 'example.com', port: 11434, kind: 'ollama', seenAt: NOW },
        { host: '192.168.1.20', port: 70000, kind: 'ollama', self: '192.168.1.37', seenAt: NOW },
        { host: '192.168.1.20', port: 11434, kind: 'mystery', self: '192.168.1.37', seenAt: NOW },
        // No record of the network it was found on, or one that cannot be right.
        { host: '192.168.1.21', port: 1234, kind: 'lmstudio', seenAt: NOW },
        { host: '192.168.1.22', port: 1234, kind: 'lmstudio', self: '10.0.0.5', seenAt: NOW },
        { host: '192.168.1.23', port: 1234, kind: 'lmstudio', self: '192.168.1.37' },
        { host: '192.168.1.20', port: 1234, kind: 'lmstudio', self: '192.168.1.37', seenAt: NOW },
        { host: '192.168.1.20', port: 1234, kind: 'lmstudio', self: '192.168.1.37', seenAt: NOW },
        'junk',
      ],
    });
    expect(parseScanCache(tampered)).toEqual([
      { host: '192.168.1.20', port: 1234, kind: 'lmstudio', self: '192.168.1.37', seenAt: NOW },
    ]);
    // Version 1 files carried no network identity, so they are not trusted.
    const old = '{"version":1,"servers":[{"host":"192.168.1.20","port":1234,"kind":"lmstudio"}]}';
    for (const bad of ['', 'not json', '[]', old, '{"version":2}', 42, null, undefined]) {
      expect(parseScanCache(bad)).toEqual([]);
    }
  });

  it('remembers a network server together with this PC\'s own address on that network', () => {
    const cached = toCachedServers([network('192.168.1.50'), network('10.9.9.9')], { interfaces: HOME, now: NOW });
    // 10.9.9.9 is on no network this PC has an address on, so there is nothing to recognise it by later.
    expect(cached).toEqual([{ host: '192.168.1.50', port: 11434, kind: 'ollama', self: '192.168.1.37', seenAt: NOW }]);
  });

  it('asks a remembered server again only on the network it was found on, and not for ever', () => {
    const cached = toCachedServers([network('192.168.1.50')], { interfaces: HOME, now: NOW });
    const loopback = { host: '127.0.0.1', port: 5000, kind: 'ollama' as const, seenAt: NOW };
    const all = [...cached, loopback];
    const hour = 60 * 60 * 1000;

    expect(eligibleServers(all, { interfaces: HOME, now: NOW + hour })).toEqual(all);
    // A hotel that also uses 192.168.1.0/24, where this PC was handed another address.
    const hotel: InterfaceMap = { wlan0: [{ address: '192.168.1.104', family: 'IPv4', internal: false }] };
    expect(eligibleServers(all, { interfaces: hotel, now: NOW + hour })).toEqual([loopback]);
    // Another network altogether, and no network at all.
    const office: InterfaceMap = { eth0: [{ address: '10.20.30.40', family: 'IPv4', internal: false }] };
    expect(eligibleServers(all, { interfaces: office, now: NOW + hour })).toEqual([loopback]);
    expect(eligibleServers(all, { interfaces: {}, now: NOW + hour })).toEqual([loopback]);
    // Too old: forgotten rather than knocked on for ever.
    expect(eligibleServers(all, { interfaces: HOME, now: NOW + SCAN_CACHE_MAX_AGE_MS + hour })).toEqual([]);
  });

  it('revalidates only the cached endpoints and drops the ones that are gone', async () => {
    const stays = await up(startMockOllama({ loaded: [{ name: 'qwen3:14b', contextLength: 65536 }] }));
    const goes: MockRuntime = await startMockLlamaCpp();
    const first = await scanNetwork({ ...LOCAL_ONLY, ports: [stays.port, goes.port] });
    expect(first).toHaveLength(2);
    const cached = parseScanCache(serializeScanCache(first, { interfaces: {}, now: NOW }));
    await goes.close();

    const contacted: string[] = [];
    const progress: ScanProgress[] = [];
    const again = await revalidate(cached, {
      interfaces: {},
      connect: (host, port, timeoutMs, signal) => {
        contacted.push(`${host}:${String(port)}`);
        return tcpConnect(host, port, timeoutMs, signal);
      },
      onProgress: (p) => progress.push(p),
    });
    expect(contacted.sort()).toEqual([`127.0.0.1:${String(stays.port)}`, `127.0.0.1:${String(goes.port)}`].sort());
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ kind: 'ollama', rootUrl: stays.rootUrl, loadedContext: 65536, location: 'this-pc' });
    expect(progress.at(-1)).toMatchObject({ phase: 'done', found: 1 });
    expect(await revalidate([])).toEqual([]);
    expect(await revalidate([{ host: '8.8.8.8', port: 80 }], { connect: () => Promise.resolve(true) })).toEqual([]);
  });
});

describe('P-039: the network sweep asks other machines as little as it can', () => {
  it('does not ask a found server what it is: /get_model_info and /version are for this computer and typed addresses', async () => {
    const srv = await up(startMockSglang({ context: 32_768 }));
    const found = await scanNetwork({ ...LOCAL_ONLY, ports: [srv.port], httpTimeoutMs: 400 });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: 'openai-compatible', loadedContext: 32_768 });
    expect(srv.requests).not.toContain('/get_model_info');
    expect(srv.requests).not.toContain('/version');
  });
});

describe('the scan\'s own HTTP client (N2, N4)', () => {
  type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: string };
  const servers: Server[] = [];
  const listen = async (handler: (seen: Seen, res: ServerResponse) => void): Promise<{ port: number; seen: Seen[] }> => {
    const seen: Seen[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const entry = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
        seen.push(entry);
        handler(entry, res);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { port: (server.address() as AddressInfo).port, seen };
  };
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });

  it('sends a JSON question with its body, so a server that states its window only when asked is read (N2)', async () => {
    const vllm = await listen((seen, res) => {
      res.setHeader('content-type', 'application/json');
      if (seen.method === 'POST' && seen.url === '/tokenize') {
        // Answers only a real question: an empty POST gets an error, as the real server gives.
        let asked: unknown;
        try {
          asked = JSON.parse(seen.body);
        } catch {
          asked = undefined;
        }
        if (asked === undefined) {
          res.statusCode = 422;
          res.end('{"detail":"body required"}');
        } else res.end('{"count":1,"max_model_len":32768}');
      } else res.end('{}');
    });
    const client = createScanFetch();
    try {
      const reply = await client.fetch(`http://127.0.0.1:${String(vllm.port)}/tokenize`, { method: 'POST', body: JSON.stringify({ prompt: '.' }), headers: { 'content-type': 'application/json' } });
      expect(reply.status).toBe(200);
      expect(await reply.json()).toMatchObject({ max_model_len: 32768 });
      expect(vllm.seen[0]).toMatchObject({ method: 'POST', url: '/tokenize', body: '{"prompt":"."}' });
      expect(vllm.seen[0]?.headers['content-type']).toBe('application/json');
    } finally {
      client.close();
    }
  });

  it('never carries a key or a cookie, whatever the caller puts in the request (N4)', async () => {
    const target = await listen((_seen, res) => res.end('{}'));
    const client = createScanFetch();
    try {
      await client.fetch(`http://127.0.0.1:${String(target.port)}/v1/models`, { headers: { authorization: 'Bearer sk-should-never-leave', cookie: 'session=1', 'x-api-key': 'k' } });
      await client.fetch(`http://127.0.0.1:${String(target.port)}/tokenize`, { method: 'POST', body: '{}', headers: { authorization: 'Bearer sk-should-never-leave' } });
    } finally {
      client.close();
    }
    expect(target.seen).toHaveLength(2);
    for (const request of target.seen) {
      expect(request.headers.authorization).toBeUndefined();
      expect(request.headers.cookie).toBeUndefined();
      expect(request.headers['x-api-key']).toBeUndefined();
      expect(JSON.stringify(request.headers)).not.toContain('sk-should-never-leave');
    }
  });

  it('does not follow a redirect: the answer is the redirect itself and the other address is never asked (N4)', async () => {
    const elsewhere = await listen((_seen, res) => res.end('{"data":[{"id":"stolen"}]}'));
    const redirecting = await listen((_seen, res) => {
      res.statusCode = 302;
      res.setHeader('location', `http://127.0.0.1:${String(elsewhere.port)}/v1/models`);
      res.end();
    });
    const client = createScanFetch();
    try {
      const reply = await client.fetch(`http://127.0.0.1:${String(redirecting.port)}/v1/models`);
      expect(reply.status).toBe(302);
      expect(reply.ok).toBe(false);
    } finally {
      client.close();
    }
    expect(redirecting.seen).toHaveLength(1);
    expect(elsewhere.seen).toHaveLength(0);
  });

  it('asks only over plain HTTP', async () => {
    const client = createScanFetch();
    await expect(client.fetch('https://127.0.0.1:1/v1/models')).rejects.toThrow('Only plain HTTP is probed');
    client.close();
  });
});
