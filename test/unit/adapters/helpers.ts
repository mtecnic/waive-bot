import type { ModelStreamEvent } from '../../../src/shared/events';
import { ProviderConfig } from '../../../src/shared/settings';
import type { AdapterContext, ChatRequest, WireAdapter } from '../../../src/providers/types';

export interface SeenRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  bodyText: string;
}

/**
 * An injected `fetch` that answers with real bytes, cut into chunks of
 * `chunkSize`, the way a network would deliver them. Adapters are always
 * tested through this: bytes in, events out, never pre-assembled events.
 */
export function serveBytes(body: Uint8Array | string, init: { status?: number; headers?: Record<string, string>; chunkSize?: number } = {}): { fetch: typeof fetch; seen: SeenRequest[] } {
  const seen: SeenRequest[] = [];
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const fetchStub = ((input: string | URL | Request, options?: RequestInit) => {
    const bodyText = typeof options?.body === 'string' ? options.body : '';
    let parsed: unknown;
    try {
      parsed = bodyText === '' ? undefined : JSON.parse(bodyText);
    } catch {
      parsed = undefined;
    }
    const headers: Record<string, string> = {};
    new Headers(options?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    seen.push({ url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, method: options?.method ?? 'GET', headers, body: parsed, bodyText });
    const size = init.chunkSize ?? bytes.length;
    let at = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(at, at + Math.max(1, size)));
        at += Math.max(1, size);
      },
    });
    return Promise.resolve(new Response(stream, { status: init.status ?? 200, headers: init.headers ?? {} }));
  }) as typeof fetch;
  return { fetch: fetchStub, seen };
}

export async function collect(adapter: WireAdapter, ctx: AdapterContext, req: ChatRequest, signal: AbortSignal = new AbortController().signal): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of adapter.stream(ctx, req, signal)) events.push(event);
  return events;
}

export const textOfEvents = (events: ModelStreamEvent[]): string => events.map((event) => (event.type === 'text-delta' ? event.text : '')).join('');
export const reasoningOfEvents = (events: ModelStreamEvent[]): string => events.map((event) => (event.type === 'reasoning-delta' ? event.text : '')).join('');
export const ofType = <T extends ModelStreamEvent['type']>(events: ModelStreamEvent[], type: T): Extract<ModelStreamEvent, { type: T }>[] => events.filter((event): event is Extract<ModelStreamEvent, { type: T }> => event.type === type);

export function provider(over: Record<string, unknown>): ProviderConfig {
  return ProviderConfig.parse({ id: 'p', label: 'P', adapter: 'openai-chat', baseUrl: 'https://api.example.test/v1', auth: 'bearer', local: false, ...over });
}
