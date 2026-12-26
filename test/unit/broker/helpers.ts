import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { BrokerFetchInit, MainLink } from '../../../src/agent-host/mainLink';
import type { BrokerSink, CredentialBroker, CredentialBrokerDeps } from '../../../src/main/broker/credentialBroker';
import { createCredentialBroker } from '../../../src/main/broker/credentialBroker';
import type { BrokerFetchRequest, BrokerHead } from '../../../src/shared/ipc';
import { Settings } from '../../../src/shared/settings';

export interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface Upstream {
  origin: string;
  port: number;
  seen: Seen[];
  /** Replaces the default answer (an echo of the request as JSON). */
  on(path: string, handler: (req: Seen, res: http.ServerResponse) => void): void;
  close(): Promise<void>;
}

/** A local server that records what it was sent and, unless told otherwise, says it back. */
export async function startUpstream(tls?: { key: string; cert: string }): Promise<Upstream> {
  const seen: Seen[] = [];
  const routes = new Map<string, (req: Seen, res: http.ServerResponse) => void>();
  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const entry: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(entry);
      const route = routes.get((req.url ?? '').split('?')[0] ?? '');
      if (route !== undefined) {
        route(entry, res);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(entry));
    });
  };
  const server = tls === undefined ? http.createServer(handler) : https.createServer(tls, handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `${tls === undefined ? 'http' : 'https'}://127.0.0.1:${port}`,
    port,
    seen,
    on: (path, route) => void routes.set(path, route),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface World {
  broker: CredentialBroker;
  audit: { kind: string; action?: string; status: string; resource?: string; detail?: string }[];
  clock: { now: number };
  logs: string[];
}

export function makeBroker(over: Partial<CredentialBrokerDeps> = {}): World {
  const audit: World['audit'] = [];
  const clock = { now: Date.parse('2026-06-01T09:00:00Z') };
  const logs: string[] = [];
  const broker = createCredentialBroker({
    fetch: () => Promise.reject(new Error('the built-in fetch must not be used')),
    hostOverrides: {},
    settings: () => Settings.parse({}),
    sheetsTokenStands: () => true,
    quickbooksCompany: () => null,
    audit: {
      append: (entry) => {
        audit.push(entry);
        return Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' });
      },
    },
    now: () => new Date(clock.now),
    log: (message) => void logs.push(message),
    ...over,
  });
  return { broker, audit, clock, logs };
}

export interface Answer {
  head: BrokerHead | undefined;
  chunks: Uint8Array[];
  text: string;
  ended: boolean;
  endError: string | undefined;
}

export function sinkFor(): { sink: BrokerSink; answer: Answer } {
  const answer: Answer = { head: undefined, chunks: [], text: '', ended: false, endError: undefined };
  return {
    answer,
    sink: {
      head: (head) => {
        answer.head = head;
      },
      chunk: (bytes) => {
        answer.chunks.push(bytes);
        answer.text += Buffer.from(bytes).toString('utf8');
      },
      end: (error) => {
        answer.ended = true;
        answer.endError = error;
      },
    },
  };
}

export async function ask(broker: CredentialBroker, request: Omit<BrokerFetchRequest, 'type' | 'requestId' | 'method' | 'headers'> & Partial<Pick<BrokerFetchRequest, 'method' | 'headers'>>, signal?: AbortSignal): Promise<Answer> {
  const { sink, answer } = sinkFor();
  await broker.fetch({ type: 'broker.fetch', requestId: 'r', method: 'GET', headers: {}, ...request }, sink, signal ?? new AbortController().signal);
  return answer;
}


/**
 * What the control channel does between the two processes, in one: the
 * request is copied as a message would be, main's broker answers, and the
 * answer comes back as a head and then pieces. Stands in for MainLink and
 * the supervisor, which have tests of their own.
 */
export function linkOver(broker: CredentialBroker): Pick<MainLink, 'brokerFetch'> & { asked: BrokerFetchInit[] } {
  const asked: BrokerFetchInit[] = [];
  return {
    asked,
    brokerFetch(init, signal) {
      const copy = structuredClone(init);
      asked.push(copy);
      const controller = new AbortController();
      const abort = (): void => controller.abort();
      if (signal?.aborted === true) controller.abort();
      else signal?.addEventListener('abort', abort, { once: true });
      const queue: Uint8Array[] = [];
      let ended = false;
      let error: string | undefined;
      let wake: (() => void) | null = null;
      const body: AsyncIterable<Uint8Array> = {
        [Symbol.asyncIterator]: () => ({
          next: async (): Promise<IteratorResult<Uint8Array>> => {
            for (;;) {
              const chunk = queue.shift();
              if (chunk !== undefined) return { done: false, value: chunk };
              if (ended) {
                if (error !== undefined) throw new Error('The connection was lost before the answer was complete.');
                return { done: true, value: undefined };
              }
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
          },
          return: (): Promise<IteratorResult<Uint8Array>> => {
            abort();
            return Promise.resolve({ done: true, value: undefined });
          },
        }),
      };
      return new Promise((resolve) => {
        void broker.fetch(
          { type: 'broker.fetch', requestId: `t-${asked.length}`, ...copy },
          {
            head: (head) => resolve({ head, body, abort }),
            chunk: (bytes) => {
              queue.push(bytes);
              wake?.();
            },
            end: (err) => {
              ended = true;
              error = err;
              wake?.();
            },
          },
          controller.signal,
        );
      });
    },
  };
}
