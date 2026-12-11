/**
 * The certificate authorities the app's own TLS clients trust, beyond the
 * list that ships with the app.
 *
 * Node trusts a fixed list of public authorities (Mozilla's). A Windows PC
 * in a company, or one whose antivirus inspects encrypted mail, has one
 * more: the company's or the antivirus's own authority, installed in the
 * Windows certificate store. Every connection on such a PC is re-signed by
 * it, so with the shipped list alone every mail server "could not prove who
 * it is". The owner had installed that authority on purpose (or their
 * administrator had); the app now believes Windows about it, as the browser
 * on the same PC does.
 *
 * Where the extra authorities come from, in this order:
 *  1. Node's own reading of the Windows store (`tls.getCACertificates('system')`),
 *     which the Node inside this Electron has (checked: Node 24.23 in Electron 45.6).
 *  2. When that is missing, fails or comes back empty: the main process asks
 *     Windows through one bounded PowerShell call (src/main/trust/systemRoots.ts)
 *     and hands the result over.
 * Either is read once per run and kept.
 *
 * This is done on Windows only. On other systems the shipped list is used
 * as before. NOT VERIFIED ON A WINDOWS PC: the code paths are tested with
 * stand-ins for both sources, and against a real TLS server whose authority
 * is given as "the system's"; no real Windows store was read.
 *
 * A pinned certificate (the owner's "trust exactly this one") is decided by
 * the caller and is not affected by anything here.
 */
import { X509Certificate } from 'node:crypto';
import tls from 'node:tls';

/** No store holds more than a few hundred; a list longer than this is not a certificate store. */
export const MAX_SYSTEM_ROOTS = 2000;

export type TrustSource = 'none' | 'node' | 'powershell';

/** Why a verified connection was trusted. */
export interface TrustAnchor {
  /** 'bundled': an authority that ships with the app. 'system': one that is only in this computer's certificate store. 'extra': one a test build added. */
  by: 'bundled' | 'system' | 'extra';
  /** The authority's own name, for the owner. Never longer than 200 characters. */
  authority: string;
}

interface State {
  source: TrustSource;
  /** Authorities of the system store that are not among the shipped ones, as PEM. */
  pems: string[];
  /** Their SHA-256 fingerprints, upper-case hex without separators. */
  prints: Set<string>;
  certs: X509Certificate[];
}

let state: State = { source: 'none', pems: [], prints: new Set(), certs: [] };
let bundledPrints: Set<string> | undefined;

const printOf = (cert: X509Certificate): string => cert.fingerprint256.replace(/:/g, '').toUpperCase();

function bundled(): Set<string> {
  if (bundledPrints !== undefined) return bundledPrints;
  const out = new Set<string>();
  for (const pem of tls.rootCertificates) {
    try {
      out.add(printOf(new X509Certificate(pem)));
    } catch {
      /* A shipped entry that does not parse is simply not counted. */
    }
  }
  bundledPrints = out;
  return out;
}

function toPem(der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/**
 * Takes a list of certificates (PEM text, or DER as base64) as the system's
 * authorities. Each is parsed; what does not parse, has expired, or is one
 * of the shipped authorities anyway is left out. Returns how many were kept.
 */
export function setSystemRoots(certificates: readonly string[], source: Exclude<TrustSource, 'none'>, now: Date = new Date()): number {
  const pems: string[] = [];
  const certs: X509Certificate[] = [];
  const prints = new Set<string>();
  const shipped = bundled();
  for (const entry of certificates.slice(0, MAX_SYSTEM_ROOTS)) {
    try {
      const cert = new X509Certificate(entry.includes('-----BEGIN') ? entry : Buffer.from(entry, 'base64'));
      const print = printOf(cert);
      if (shipped.has(print) || prints.has(print)) continue;
      const until = Date.parse(cert.validTo);
      if (Number.isFinite(until) && until < now.getTime()) continue;
      // An authority signs other certificates; a certificate that may not is no use as one and is not added.
      if (!cert.ca) continue;
      prints.add(print);
      certs.push(cert);
      pems.push(toPem(cert.raw));
    } catch {
      /* Not a certificate: left out. */
    }
  }
  state = { source, pems, prints, certs };
  return pems.length;
}

/** Forgets what was loaded. For tests. */
export function clearSystemRoots(): void {
  state = { source: 'none', pems: [], prints: new Set(), certs: [] };
}

type SystemReader = (kind: 'system') => string[];

/**
 * Reads the Windows store through Node, when this Node can. Returns the
 * number of authorities added, or null when Node could not be asked or had
 * nothing (the caller then asks the main process instead). Does nothing and
 * returns 0 on any system but Windows.
 */
export function loadSystemRootsFromNode(platform: NodeJS.Platform = process.platform, reader: SystemReader | null | undefined = (tls as { getCACertificates?: SystemReader }).getCACertificates ?? null): number | null {
  if (platform !== 'win32') return 0;
  if (typeof reader !== 'function') return null;
  let found: string[];
  try {
    found = reader('system');
  } catch {
    return null;
  }
  if (!Array.isArray(found) || found.length === 0) return null;
  return setSystemRoots(found.filter((entry): entry is string => typeof entry === 'string'), 'node');
}

export function systemRootsInfo(): { source: TrustSource; count: number } {
  return { source: state.source, count: state.pems.length };
}

/**
 * The `ca` option for a TLS connection: the shipped authorities, the
 * system's, and any `extra` ones. Undefined when there is nothing to add, so
 * Node's own default is used unchanged.
 */
export function trustedAuthorities(extra: readonly string[] = []): string[] | undefined {
  if (state.pems.length === 0 && extra.length === 0) return undefined;
  return [...tls.rootCertificates, ...state.pems, ...extra];
}

function nameOf(subject: string): string {
  const fields = new Map<string, string>();
  for (const line of subject.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0 && !fields.has(line.slice(0, at))) fields.set(line.slice(0, at), line.slice(at + 1));
  }
  const name = fields.get('O') ?? fields.get('CN') ?? fields.get('OU') ?? subject.split('\n').join(', ');
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
}

/**
 * Which authority a connection that passed the check was trusted through.
 * Null when that cannot be told (no certificate, or a chain that does not
 * end): the caller then says nothing rather than guess.
 */
export function trustAnchorOf(socket: Pick<tls.TLSSocket, 'getPeerCertificate'>): TrustAnchor | null {
  let top: tls.DetailedPeerCertificate;
  try {
    top = socket.getPeerCertificate(true);
  } catch {
    return null;
  }
  if (typeof top !== 'object' || top === null || !Buffer.isBuffer(top.raw)) return null;
  // The chain as it was checked: each certificate's issuer, up to the one that signed itself.
  for (let hops = 0; hops < 16; hops += 1) {
    const issuer = top.issuerCertificate as tls.DetailedPeerCertificate | undefined;
    if (issuer === undefined || issuer === top || !Buffer.isBuffer(issuer.raw) || issuer.fingerprint256 === top.fingerprint256) break;
    top = issuer;
  }
  let last: X509Certificate;
  try {
    last = new X509Certificate(top.raw);
  } catch {
    return null;
  }
  const print = printOf(last);
  if (state.prints.has(print)) return { by: 'system', authority: nameOf(last.subject) };
  if (bundled().has(print)) return { by: 'bundled', authority: nameOf(last.subject) };
  // The chain the other side sent need not include the authority itself. Then the last certificate in it was
  // signed by one: found among the system's by asking each whether it issued and signed that certificate.
  for (const candidate of state.certs) {
    try {
      if (last.checkIssued(candidate) && last.verify(candidate.publicKey)) return { by: 'system', authority: nameOf(candidate.subject) };
    } catch {
      /* A key of a kind that cannot be checked here: not this one. */
    }
  }
  return { by: last.checkIssued(last) ? 'extra' : 'bundled', authority: nameOf(last.issuer) };
}
