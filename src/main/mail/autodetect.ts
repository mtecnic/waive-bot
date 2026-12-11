import { Resolver } from 'node:dns/promises';
import { AUTOCONFIG_MAX_BYTES, autoconfigUrls, domainOfAddress, guessForAddress, parseAutoconfigXml, presetForAddress, sameServers, SRV_NAMES, suggestionFromSrv } from '../../shared/mailPresets';
import type { MailAutodetectResult, MailServerSuggestion, SrvRecord } from '../../shared/mailPresets';

/**
 * Looks up the mail server settings a domain publishes about itself, when
 * the owner asks for it on the "Any other mailbox" form.
 *
 * What goes out, and to whom:
 *  - DNS questions for four service records of the address's own domain, to
 *    this computer's own DNS resolver (the one every program on it uses);
 *  - at most two https requests, to `autoconfig.<domain>` and to the domain
 *    itself, for one fixed file. They go through the same guarded fetch as
 *    every other address that came from outside the app
 *    (src/main/oauth/guardedFetch.ts): the name is resolved once, an address
 *    on this computer or on the owner's own network is refused, and a
 *    redirect is not followed. Only the domain is sent; the part of the
 *    address before the @ never leaves the app, and no lookup service run by
 *    anyone else is asked.
 * Nothing is sent to a mail server. What comes back is a suggestion: the
 * owner sees the server names and decides.
 *
 * Bounded: each DNS question and each request has a time limit, the file is
 * read up to a fixed size, and the whole lookup ends after `totalMs`.
 */

export const AUTODETECT_DNS_TIMEOUT_MS = 3000;
export const AUTODETECT_FETCH_TIMEOUT_MS = 5000;
export const AUTODETECT_TOTAL_MS = 12_000;

export interface AutodetectDeps {
  /** One DNS question for service records. Rejects or returns [] when there are none. */
  resolveSrv(name: string): Promise<SrvRecord[]>;
  /** The guarded fetch. */
  fetch: typeof fetch;
  totalMs?: number;
}

/** The system resolver, asked once per name with a short time limit. */
export function systemSrvResolver(): AutodetectDeps['resolveSrv'] {
  return async (name) => {
    const resolver = new Resolver({ timeout: AUTODETECT_DNS_TIMEOUT_MS, tries: 1 });
    return resolver.resolveSrv(name);
  };
}

async function readCapped(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > AUTOCONFIG_MAX_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = res.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > AUTOCONFIG_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fromAutoconfig(domain: string, address: string, deps: AutodetectDeps, signal: AbortSignal): Promise<MailServerSuggestion | null> {
  for (const url of autoconfigUrls(domain)) {
    try {
      const res = await deps.fetch(url, { method: 'GET', headers: { accept: 'application/xml, text/xml' }, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(AUTODETECT_FETCH_TIMEOUT_MS)]) });
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        continue;
      }
      const xml = await readCapped(res);
      const found = xml === null ? null : parseAutoconfigXml(xml, address);
      if (found !== null) return found;
    } catch {
      /* Not there, not reachable, refused by the guard, or too slow: the next place is tried. */
    }
    if (signal.aborted) return null;
  }
  return null;
}

async function fromSrv(domain: string, deps: AutodetectDeps): Promise<MailServerSuggestion | null> {
  const ask = (prefix: string): Promise<SrvRecord[]> =>
    deps
      .resolveSrv(`${prefix}.${domain}`)
      .then((records) => (Array.isArray(records) ? records.slice(0, 20) : []))
      .catch(() => []);
  const [imapTls, imapStartTls, smtpTls, smtpStartTls] = await Promise.all([ask(SRV_NAMES.imapTls), ask(SRV_NAMES.imapStartTls), ask(SRV_NAMES.smtpTls), ask(SRV_NAMES.smtpStartTls)]);
  return suggestionFromSrv({ imapTls, imapStartTls, smtpTls, smtpStartTls });
}

/** Never rejects. With an address that has no usable domain the answer is empty and nothing is asked. */
export async function autodetectMail(address: string, deps: AutodetectDeps): Promise<MailAutodetectResult> {
  const domain = domainOfAddress(address);
  if (domain === null) return { suggestions: [], asked: [] };
  const total = AbortSignal.timeout(deps.totalMs ?? AUTODETECT_TOTAL_MS);
  const late = new Promise<null>((resolve) => total.addEventListener('abort', () => resolve(null), { once: true }));
  const [file, records] = await Promise.all([Promise.race([fromAutoconfig(domain, address, deps, total), late]), Promise.race([fromSrv(domain, deps), late])]);
  const suggestions: MailServerSuggestion[] = [];
  const add = (suggestion: MailServerSuggestion | null): void => {
    if (suggestion !== null && !suggestions.some((have) => sameServers(have, suggestion))) suggestions.push(suggestion);
  };
  // What the domain says about itself first; then what ships with the app; a guess only when there is nothing else.
  add(file);
  add(records);
  add(presetForAddress(address));
  if (suggestions.length === 0) add(guessForAddress(address));
  return {
    suggestions,
    asked: [`DNS service records of ${domain} (mail servers for reading and sending)`, ...autoconfigUrls(domain)],
  };
}
