import type { DetectedRuntime } from '../../shared/models';
import { PRESETS } from '../../shared/presets';
import type { IdentifyResult } from '../../shared/providersExtra';
import { DEFAULT_TARGETS } from './detect';
import { probeGenericIdentified, type IdentifiedRuntime, type ProbeEnv } from './generic';
import { probeLlamaCpp } from './llamacpp';
import { probeLmStudio } from './lmstudio';
import { probeOllama } from './ollama';

export interface IdentifyEnv {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Per-request timeout. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 2_500;
/** Ports tried, in this order, when only a host was typed. */
const PORTS_FOR_BARE_HOST: readonly number[] = [...new Set([...DEFAULT_TARGETS.map((t) => t.port), 5000, 8001])];

const NOT_FOUND_FIX =
  'Check that the model server is running and that the address and port are right. ' +
  'If it runs on another computer, make sure that computer accepts connections from this one.';

interface Typed {
  /** scheme://host, no port. */
  origin: string;
  host: string;
  port?: number;
  /** A path the user typed on purpose, e.g. /api/v1. */
  basePath?: string;
}

function norm(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** A known provider named in words ("openai", "LM Studio"), not an address. */
function presetByName(input: string): (typeof PRESETS)[number] | undefined {
  const wanted = norm(input);
  if (wanted === '') return undefined;
  return PRESETS.find((p) => p.kind !== 'custom' && (norm(p.id) === wanted || norm(p.label) === wanted || norm(p.label.replace(/\(.*\)/, '')) === wanted));
}

/** An online provider recognised by the host of the address that was typed. Nothing is contacted for these. */
function presetByHost(host: string): (typeof PRESETS)[number] | undefined {
  return PRESETS.find((p) => {
    if (p.local || p.baseUrl === '') return false;
    try {
      return new URL(p.baseUrl).hostname === host;
    } catch {
      return false;
    }
  });
}

function parseTyped(input: string): Typed | undefined {
  let text = input.trim();
  if (text === '' || /\s/.test(text)) return undefined;
  const hadScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  if (!hadScheme) text = `http://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  // An address is typed to reach a server, never to carry a login.
  if (url.username !== '' || url.password !== '' || url.hostname === '') return undefined;
  const typed: Typed = { origin: `${url.protocol}//${url.hostname}`, host: url.hostname };
  if (url.port !== '') typed.port = Number(url.port);
  else if (hadScheme && url.protocol === 'https:') typed.port = 443;
  const path = url.pathname
    .replace(/\/+$/, '')
    .replace(/\/(chat\/completions|completions|models|messages)$/i, '');
  if (path !== '' && path !== '/v1') typed.basePath = path;
  return typed;
}

const PRESET_FOR_KIND: Readonly<Record<string, string>> = { ollama: 'ollama', lmstudio: 'lmstudio', llamacpp: 'llamacpp' };

/** One address, every fingerprint at once, most specific answer first: the same preference as the detector. */
async function probeRoot(rootUrl: string, basePath: string | undefined, env: ProbeEnv): Promise<{ runtime: DetectedRuntime; presetId?: string } | undefined> {
  const safe = (p: Promise<DetectedRuntime | undefined>): Promise<DetectedRuntime | undefined> => p.catch(() => undefined);
  const basePaths = [...new Set([...(basePath !== undefined ? [basePath] : []), '/v1'])];
  const specific = [safe(probeOllama(rootUrl, env)), safe(probeLmStudio(rootUrl, env)), safe(probeLlamaCpp(rootUrl, env))];
  // The address was typed by the owner, so the server may also be asked what it is (P-039).
  const generic = basePaths.map((path) => probeGenericIdentified(rootUrl, env, path).catch((): IdentifiedRuntime | undefined => undefined));
  for (const pending of specific) {
    const runtime = await pending;
    if (runtime) return { runtime, ...(PRESET_FOR_KIND[runtime.kind] !== undefined ? { presetId: PRESET_FOR_KIND[runtime.kind] } : {}) };
  }
  for (const pending of generic) {
    const hit = await pending;
    if (!hit) continue;
    const { runtime, server } = hit;
    if (PRESET_FOR_KIND[runtime.kind] !== undefined) return { runtime, presetId: PRESET_FOR_KIND[runtime.kind] };
    // The list, or the server itself, says who it is; that names the preset.
    return { runtime, ...(server === 'vllm' ? { presetId: 'vllm' } : {}) };
  }
  return undefined;
}

/**
 * Works out what the user typed in the one connection box: an address,
 * host:port, a URL or the name of a known provider. Contacts only the typed
 * address. Never rejects: a server problem is an `ok: false` result with a fix.
 *
 * - The name or web address of a known online provider is recognised
 *   without contacting anything.
 * - The name of a local runtime means its usual port on this computer.
 * - A host with a port is asked what it is at that port; a bare host is
 *   tried on the usual model-server ports, in order. No other host is
 *   ever contacted, and redirects are refused.
 */
export async function identifyServer(input: string, env: IdentifyEnv = {}): Promise<IdentifyResult> {
  const typed = input.trim();
  if (typed === '') return { ok: false, input: typed, error: 'Type the address of a model server, or the name of a provider.' };

  const fetchImpl = env.fetch ?? globalThis.fetch;
  const timeoutMs = env.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const probeEnv = (): ProbeEnv => ({
    fetch: fetchImpl,
    signal: env.signal ? AbortSignal.any([env.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  });
  const found = (hit: { runtime: DetectedRuntime; presetId?: string }): IdentifyResult => ({
    ok: true,
    input: typed,
    rootUrl: hit.runtime.rootUrl,
    kind: hit.runtime.kind,
    models: hit.runtime.models,
    ...(hit.presetId !== undefined ? { presetId: hit.presetId } : {}),
  });

  try {
    const named = presetByName(typed);
    if (named !== undefined) {
      if (!named.local) return { ok: true, input: typed, presetId: named.id };
      let root: string;
      try {
        root = new URL(named.baseUrl).origin;
      } catch {
        return { ok: true, input: typed, presetId: named.id };
      }
      const hit = await probeRoot(root, undefined, probeEnv());
      if (hit) return found({ ...hit, presetId: hit.presetId ?? named.id });
      return {
        ok: false,
        input: typed,
        presetId: named.id,
        error: `${named.label} did not answer on this computer.`,
        fix: `Start ${named.label}, then try again. If it runs on another computer, type that computer's address instead.`,
      };
    }

    const address = parseTyped(typed);
    if (address === undefined) {
      return {
        ok: false,
        input: typed,
        error: 'That does not look like an address or a provider name.',
        fix: 'Type something like 192.168.1.20:11434, http://my-server:8000 or the name of a provider.',
      };
    }
    const hosted = presetByHost(address.host);
    if (hosted !== undefined) return { ok: true, input: typed, presetId: hosted.id };

    const host = address.host.includes(':') && !address.host.startsWith('[') ? `[${address.host}]` : address.host;
    const ports = address.port !== undefined ? [address.port] : PORTS_FOR_BARE_HOST;
    const scheme = address.origin.startsWith('https:') ? 'https' : 'http';
    // All ports at once; the first in the preferred order that answers wins.
    const attempts = ports.map((port) =>
      probeRoot(`${scheme}://${host}:${String(port)}`, address.basePath, probeEnv()).catch(() => undefined),
    );
    for (const pending of attempts) {
      const hit = await pending;
      if (hit) return found(hit);
    }
    if (env.signal?.aborted === true) return { ok: false, input: typed, error: 'The check was stopped.' };
    return {
      ok: false,
      input: typed,
      error:
        address.port !== undefined
          ? `Nothing that looks like a model server answered at ${address.host}:${String(address.port)}.`
          : `Nothing that looks like a model server answered at ${address.host}.`,
      fix: NOT_FOUND_FIX,
    };
  } catch {
    return { ok: false, input: typed, error: 'The address could not be checked.', fix: NOT_FOUND_FIX };
  }
}
