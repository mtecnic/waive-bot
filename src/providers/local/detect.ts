import type { DetectedRuntime, LocalRuntimeKind } from '../../shared/models';
import { MIN_AGENT_CONTEXT } from '../../shared/settings';
import { GENERIC_CONTEXT_FIX, lowContextWarning, probeGenericIdentified, SERVER_CONTEXT_FIX, type ProbeEnv, type ServerGuess } from './generic';
import { LLAMACPP_CONTEXT_FIX, probeLlamaCpp } from './llamacpp';
import { LMSTUDIO_CONTEXT_FIX, probeLmStudio } from './lmstudio';
import { OLLAMA_CONTEXT_FIX, probeOllama } from './ollama';

export interface ProbeTarget {
  kind: LocalRuntimeKind;
  /** Port on 127.0.0.1. The host is deliberately not configurable: detection never leaves loopback. */
  port: number;
  /** OpenAI-compatible base path for 'openai-compatible' targets. Defaults to /v1. */
  basePath?: string;
}

export const DEFAULT_TARGETS: ProbeTarget[] = [
  { kind: 'ollama', port: 11434 },
  { kind: 'lmstudio', port: 1234 },
  { kind: 'llamacpp', port: 8080 },
  { kind: 'llamacpp', port: 9931 },
  { kind: 'openai-compatible', port: 8000 },
  { kind: 'openai-compatible', port: 30000 },
  { kind: 'openai-compatible', port: 13305, basePath: '/api/v1' },
];

export const DEFAULT_PROBE_TIMEOUT_MS = 700;

/** 127.0.0.1 rather than "localhost": no DNS lookup, and no surprise IPv6 or hosts-file redirection. */
const LOOPBACK = '127.0.0.1';

type SpecificKind = Exclude<LocalRuntimeKind, 'openai-compatible'>;

const SPECIFIC: Record<SpecificKind, { probe: (rootUrl: string, env: ProbeEnv) => Promise<DetectedRuntime | undefined> }> = {
  ollama: { probe: probeOllama },
  lmstudio: { probe: probeLmStudio },
  llamacpp: { probe: probeLlamaCpp },
};
const SPECIFIC_KINDS: SpecificKind[] = ['ollama', 'lmstudio', 'llamacpp'];

const LABEL_AND_FIX: Record<LocalRuntimeKind, { label: string; fix: string }> = {
  ollama: { label: 'Ollama', fix: OLLAMA_CONTEXT_FIX },
  lmstudio: { label: 'LM Studio', fix: LMSTUDIO_CONTEXT_FIX },
  llamacpp: { label: 'llama-server', fix: LLAMACPP_CONTEXT_FIX },
  'openai-compatible': { label: 'The local server', fix: GENERIC_CONTEXT_FIX },
};

/** How to enlarge the context on a given runtime; the health check shows it next to a too-small context. */
export function contextFixFor(kind: LocalRuntimeKind): string {
  return LABEL_AND_FIX[kind].fix;
}

function normalizeBasePath(basePath: string | undefined): string {
  if (basePath === undefined || basePath === '') return '/v1';
  const withSlash = basePath.startsWith('/') ? basePath : `/${basePath}`;
  return withSlash.replace(/\/+$/, '');
}

/** A generic server that was identified by name gets that server's own instruction instead of the general one. */
function withContextWarning(rt: DetectedRuntime, server?: ServerGuess): DetectedRuntime {
  if (rt.loadedContext === undefined || rt.loadedContext >= MIN_AGENT_CONTEXT) return rt;
  const named = rt.kind === 'openai-compatible' && server !== undefined ? SERVER_CONTEXT_FIX[server] : undefined;
  const { label, fix } = named ?? LABEL_AND_FIX[rt.kind];
  return { ...rt, warnings: [lowContextWarning(label, rt.loadedContext, fix), ...rt.warnings] };
}

/**
 * One port, one answer. Every candidate fingerprint for the port runs
 * concurrently under a single deadline, then the most specific match wins,
 * so a llama-server is never also reported as a generic endpoint.
 *
 * A port listed as generic is additionally checked against every specific
 * fingerprint: a known runtime moved to, say, port 8000 is then reported
 * with its real loaded context instead of 'unknown'.
 */
async function probePort(
  port: number,
  targets: ProbeTarget[],
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<Found | undefined> {
  const rootUrl = `http://${LOOPBACK}:${String(port)}`;
  const env: ProbeEnv = { fetch: fetchImpl, signal: AbortSignal.timeout(timeoutMs) };

  const generic = targets.find((t) => t.kind === 'openai-compatible');
  const listed = targets.flatMap((t) => (t.kind === 'openai-compatible' ? [] : [t.kind]));
  // Listed kinds keep their priority; the rest are only tried on generic ports.
  const specificKinds = generic ? [...new Set([...listed, ...SPECIFIC_KINDS])] : [...new Set(listed)];

  const safe = (p: Promise<DetectedRuntime | undefined>): Promise<DetectedRuntime | undefined> =>
    p.catch(() => undefined);

  const specificResults = specificKinds.map((kind) => safe(SPECIFIC[kind].probe(rootUrl, env)));
  // This computer's own port: the server may also be asked what it is (P-039).
  const genericResult = generic ? probeGenericIdentified(rootUrl, env, normalizeBasePath(generic.basePath)).catch(() => undefined) : undefined;

  for (const pending of specificResults) {
    const found = await pending;
    if (found) return { runtime: found };
  }
  return genericResult ? await genericResult : undefined;
}

interface Found {
  runtime: DetectedRuntime;
  server?: ServerGuess;
}

/**
 * Looks for model runtimes on this machine. All ports are probed at once,
 * each under its own timeout; a closed port, a hung server or a malformed
 * answer simply produces no entry. Never rejects.
 */
export async function detectLocalRuntimes(opts?: {
  fetch?: typeof fetch;
  targets?: ProbeTarget[];
  timeoutMs?: number;
}): Promise<DetectedRuntime[]> {
  const fetchImpl = opts?.fetch ?? globalThis.fetch;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  // Map keeps first-seen order, so results follow the order of the target list.
  const byPort = new Map<number, ProbeTarget[]>();
  for (const target of opts?.targets ?? DEFAULT_TARGETS) {
    if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) continue;
    const group = byPort.get(target.port);
    if (group) group.push(target);
    else byPort.set(target.port, [target]);
  }

  const settled = await Promise.all(
    [...byPort].map(([port, targets]) => probePort(port, targets, fetchImpl, timeoutMs).catch(() => undefined)),
  );
  return settled.filter((found): found is Found => found !== undefined).map((found) => withContextWarning(found.runtime, found.server));
}
