import type { BrokerFetchInit, MainLink } from '../mainLink';

/**
 * A `fetch` whose requests are made by the main process (D3). The host puts
 * a broker handle where the credential belongs, and main swaps it for the
 * real value only on a request to that credential's own destination
 * (`link.brokerFetch`). Built as a drop-in `typeof fetch`, so callers keep
 * their code: same arguments, a real `Response` back, whose body streams as
 * the chunks arrive from main.
 *
 * Differences from the built-in `fetch`, all on purpose:
 * - a redirect is never followed. The 3xx answer comes back with its
 *   `location`, and the caller decides, hop by hop, whether the next address
 *   may be asked and with what;
 * - a body that is a stream is refused: the request travels as one message;
 * - a request without a handle in its headers or its address is refused by
 *   main. This is not a way to reach the network in general.
 */

/** Two extras a caller may pass beside the usual options. */
export interface BrokerRequestInit extends RequestInit {
  /** The address the caller's own checks resolved the name to. Main connects to exactly this one for https. For plain http it resolves the name and checks the answer itself, and leaves this aside. */
  pinnedAddress?: string;
  /** How long the far side has to start answering. */
  timeoutMs?: number;
}

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'PROPFIND', 'REPORT'] as const;
type Method = (typeof METHODS)[number];

function refuse(message: string): TypeError {
  return new TypeError(message);
}

function bodyBytes(body: unknown): BrokerFetchInit['body'] {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return new TextEncoder().encode(body);
  // Copied: what is handed to another process must not change under it.
  if (body instanceof Uint8Array) return new Uint8Array(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString());
  // A stream, a form, a blob: none of them can be handed over as one message.
  throw refuse('Only text or bytes can be sent this way.');
}

function headerRecord(headers: RequestInit['headers'] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers === undefined) return out;
  new Headers(headers).forEach((value, name) => {
    out[name] = value;
  });
  return out;
}

/** Statuses a `Response` may not carry a body for. */
const NO_BODY = new Set([101, 204, 205, 304]);

export function createBrokerFetch(link: Pick<MainLink, 'brokerFetch'>): typeof fetch {
  return async (input: string | URL | Request, init?: BrokerRequestInit): Promise<Response> => {
    if (typeof input !== 'string' && !(input instanceof URL)) throw refuse('Only an address can be asked for this way.');
    const url = typeof input === 'string' ? input : input.href;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (!(METHODS as readonly string[]).includes(method)) throw refuse('That kind of request cannot be made this way.');
    const body = bodyBytes(init?.body);
    const headers = headerRecord(init?.headers);
    // `fetch` adds this for a text body; main sends exactly what it is given.
    if (typeof init?.body === 'string' && headers['content-type'] === undefined) headers['content-type'] = 'text/plain;charset=UTF-8';
    const signal = init?.signal ?? undefined;
    if (signal?.aborted === true) throw new DOMException('The request was stopped.', 'AbortError');

    const request: BrokerFetchInit = {
      url,
      method: method as Method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(init?.pinnedAddress !== undefined ? { pinnedAddress: init.pinnedAddress } : {}),
      ...(init?.timeoutMs !== undefined ? { timeoutMs: init.timeoutMs } : {}),
    };
    const reply = await link.brokerFetch(request, signal);
    const head = reply.head;
    if (!head.ok) {
      if (head.error === 'aborted') throw new DOMException('The request was stopped.', 'AbortError');
      // Like `fetch` when the network is down: a TypeError. The kind rides along for callers that want it.
      throw Object.assign(refuse(head.message), { brokerError: head.error });
    }

    const iterator = reply.body[Symbol.asyncIterator]();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await iterator.next();
          if (next.done === true) controller.close();
          else controller.enqueue(next.value);
        } catch (err) {
          controller.error(signal?.aborted === true ? new DOMException('The request was stopped.', 'AbortError') : err);
        }
      },
      async cancel() {
        // The reader went away: the transfer is stopped in main too.
        reply.abort();
        await iterator.return?.();
      },
    });
    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(head.headers)) {
      try {
        responseHeaders.append(name, value);
      } catch {
        /* a header this runtime will not hold is left out */
      }
    }
    const status = head.status >= 200 && head.status <= 599 ? head.status : 502;
    if (NO_BODY.has(status) || method === 'HEAD') {
      reply.abort();
      return new Response(null, { status, statusText: head.statusText, headers: responseHeaders });
    }
    return new Response(stream, { status, statusText: head.statusText, headers: responseHeaders });
  };
}
