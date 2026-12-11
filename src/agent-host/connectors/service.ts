import { ConnectorConfig } from '../../shared/connectors';
import { connectorOfTool } from '../../shared/connectorTools';
import type { Settings } from '../../shared/settings';
import { CONNECTOR_TOOL_SEPARATOR } from '../../shared/tools';
import type { AnyToolSpec } from '../contracts';
import { importOpenApi } from './openapi/index';
import { TunnelError } from './types';
import type { ConnectorKindHandler, ConnectorService, ConnectorServiceParts } from './types';

/** The one registry group every connector tool lives in, so a sync replaces them all in one step. */
export const CONNECTOR_GROUP = 'connectors';

const TEST_CALL_TIMEOUT_MS = 40_000;
const VERIFY_TIMEOUT_MS = 40_000;
const PROBE_TIMEOUT_MS = 15_000;

/** What a function name may look like to every provider (the registry's own rule), repeated here so one bad name costs one tool and not the whole list. */
const TOOL_NAME = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;

/** Why a connector, or one of its tools, is not offered. Shown on the "Your data" page; never sent to a model. */
export interface ConnectorProblem {
  connectorId: string;
  message: string;
}

export interface ConnectorServiceWithProblems extends ConnectorService {
  /** What the last sync left out, and why. */
  problems(): ConnectorProblem[];
}

function finite(n: unknown): boolean {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

/**
 * Keeps the tool registry in step with the connectors in settings, and runs
 * the owner's test calls.
 *
 * A connector's tools are ordinary tools (P-319): the same spec type, the
 * same executor, the same approval and audit path as a built-in one. The
 * registry is the host's own object, filled by explicit calls from here;
 * nothing registers itself and nothing is discovered by scanning (X-18).
 * Which bot may use which tool is the bot's own tool list and nothing else:
 * this service adds nothing to any bot. Every tool it registers has a
 * handler that runs it, because the spec that is described and the spec that
 * runs are the same object (X-26).
 */
export function createConnectorService(parts: ConnectorServiceParts): ConnectorServiceWithProblems {
  const { registry, deps } = parts;
  const handlers = new Map<string, ConnectorKindHandler>();
  for (const handler of parts.handlers) handlers.set(handler.kind, handler as ConnectorKindHandler);
  let problems: ConnectorProblem[] = [];
  /** Names this service registered at the last sync: those it may replace. */
  let ours = new Set<string>();

  const find = (connectorId: string): ConnectorConfig | undefined => deps.settings().connectors.find((entry) => entry.id === connectorId);

  const sync = (settings: Settings): void => {
    const found: ConnectorProblem[] = [];
    const specs: AnyToolSpec[] = [];
    const names = new Set<string>();
    const ids = new Set<string>();
    for (const raw of settings.connectors) {
      const rawId = typeof (raw as { id?: unknown }).id === 'string' ? (raw as { id: string }).id.slice(0, 64) : 'unnamed';
      // Settings are a file on disk and are writable by the page: each connector is checked again here, on its own,
      // so one that does not fit is left out and the rest still load.
      const parsed = ConnectorConfig.safeParse(raw);
      if (!parsed.success) {
        found.push({ connectorId: rawId, message: 'This connection has settings the app cannot read, so it is not offered to any bot. Open it and save it again.' });
        continue;
      }
      const connector = parsed.data;
      if (ids.has(connector.id)) {
        found.push({ connectorId: connector.id, message: 'Two connections share this id. Only the first is offered.' });
        continue;
      }
      ids.add(connector.id);
      if (!connector.enabled) continue;
      const handler = handlers.get(connector.kind);
      if (handler === undefined) {
        found.push({ connectorId: connector.id, message: 'This kind of connection is not available in this version.' });
        continue;
      }
      let built: AnyToolSpec[];
      try {
        built = handler.tools(connector, deps);
      } catch (err) {
        deps.log(`connector ${connector.id}: its tools could not be built`, err);
        found.push({ connectorId: connector.id, message: 'The actions of this connection could not be set up, so it is not offered to any bot.' });
        continue;
      }
      for (const spec of built) {
        const owner = connectorOfTool(spec.name);
        // A handler may only name tools of the connector it was handed, and each must be runnable and bounded.
        const fits =
          TOOL_NAME.test(spec.name) &&
          owner !== null &&
          owner.connectorId === connector.id &&
          !owner.operation.includes(CONNECTOR_TOOL_SEPARATOR) &&
          typeof spec.run === 'function' &&
          finite(spec.timeoutMs) &&
          finite(spec.maxInputBytes) &&
          finite(spec.maxOutputBytes);
        if (!fits) {
          found.push({ connectorId: connector.id, message: `The action "${String(spec.name).slice(0, 64)}" has a name or limits that cannot be used, so it is not offered.` });
          continue;
        }
        // Never the name of a built-in tool, and never the same name twice.
        if (names.has(spec.name) || (registry.get(spec.name) !== undefined && !ours.has(spec.name))) {
          found.push({ connectorId: connector.id, message: `The action "${spec.name}" has the same name as another tool, so it is not offered.` });
          continue;
        }
        names.add(spec.name);
        specs.push(spec);
      }
    }
    try {
      registry.replaceGroup(CONNECTOR_GROUP, specs);
      ours = names;
    } catch (err) {
      // The registry changed nothing: the tools of the sync before this one stay as they were.
      deps.log('connector tools could not be registered', err);
      found.push({ connectorId: 'all', message: 'The connections could not be set up after the last change. The earlier set is still in use.' });
    }
    for (const problem of found) deps.log(`connector ${problem.connectorId}: ${problem.message}`);
    problems = found;
  };

  const withTimeout = async <T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> => work(AbortSignal.timeout(ms));

  return {
    sync,
    problems: () => [...problems],

    async testCall(req) {
      const connector = find(req.connectorId);
      if (connector === undefined) return { ok: false, message: 'This connection no longer exists. Save it first, then test it.' };
      if (!connector.enabled) return { ok: false, message: 'This connection is switched off. Switch it on and save, then test it.' };
      if (!deps.settings().bots.some((bot) => bot.id === req.botId)) return { ok: false, message: 'Choose a bot to test as.' };
      const handler = handlers.get(connector.kind);
      const testCall = handler?.testCall?.bind(handler);
      if (testCall === undefined) return { ok: false, message: 'This kind of connection cannot be tested from here.' };
      try {
        return await withTimeout(TEST_CALL_TIMEOUT_MS, (signal) => testCall(connector, req, deps, signal));
      } catch (err) {
        deps.log(`connector ${connector.id}: the test call failed unexpectedly`, err);
        return { ok: false, message: 'The test could not be run because of a fault in the app. Nothing is known about whether a request was sent.' };
      }
    },

    async verify(connectorId, botId) {
      const connector = find(connectorId);
      if (connector === undefined) return { ok: false, message: 'This connection no longer exists. Save it first, then check it.' };
      if (!connector.enabled) return { ok: false, message: 'This connection is switched off.' };
      const handler = handlers.get(connector.kind);
      if (handler === undefined) return { ok: false, message: 'This kind of connection is not available in this version.' };
      try {
        return await withTimeout(VERIFY_TIMEOUT_MS, (signal) => handler.verify(connector, botId, deps, signal));
      } catch (err) {
        deps.log(`connector ${connector.id}: the check failed unexpectedly`, err);
        return { ok: false, message: 'The check could not be run because of a fault in the app.' };
      }
    },

    // The host routes this call straight to the database connector; a caller that comes through here is told so.
    dbSchema: () => Promise.resolve({ ok: false, message: 'The tables of a database are read from its own page.' }),

    importOpenApi: (text) => {
      try {
        return Promise.resolve(importOpenApi(text));
      } catch (err) {
        deps.log('an API description could not be imported', err);
        return Promise.resolve({ ok: false, message: 'The description could not be read. Save the file as JSON and import that instead.' });
      }
    },

    async probeHostKey(host, port) {
      try {
        const found = await withTimeout(PROBE_TIMEOUT_MS, (signal) => deps.tunnel.probeHostKey(host, port, signal));
        return { ok: true, fingerprint: found.fingerprint, keyType: found.keyType };
      } catch (err) {
        const kind = err instanceof TunnelError ? err.kind : 'unreachable';
        return { ok: false, message: kind === 'timeout' ? 'The server did not answer in time.' : 'The server could not be reached. Check the address and the port.' };
      }
    },
  };
}
