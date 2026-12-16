import { afterEach, describe, expect, it } from 'vitest';
import { PROBE_MAX_TOKENS, probeWindow } from '../../src/providers/local/probeWindow';
import type { AdapterContext } from '../../src/providers/types';
import { startMockRoutes } from '../fixtures/mockRuntimes';
import type { MockRoute, MockRoutesRuntime } from '../fixtures/mockRuntimes';
import { WAIT } from '../fixtures/waits';

const running: MockRoutesRuntime[] = [];
async function server(routes: Record<string, MockRoute>): Promise<MockRoutesRuntime> {
  const rt = await startMockRoutes(routes);
  running.push(rt);
  return rt;
}
afterEach(async () => {
  await Promise.all(running.splice(0).map((r) => r.close()));
});

function ctx(rootUrl: string, over: Partial<AdapterContext['config']> = {}, apiKey: string | null = null): AdapterContext {
  return {
    config: { id: 'srv', label: 'Server', adapter: 'openai-chat', baseUrl: `${rootUrl}/v1`, auth: 'none', local: true, compat: {}, enabled: true, extraKeyIds: [], ...over },
    apiKey,
  };
}
const signal = (): AbortSignal => new AbortController().signal;
const REFUSAL = {
  error: {
    message: `This model's maximum context length is 65536 tokens. However, you requested ${String(PROBE_MAX_TOKENS + 1)} tokens (1 in the messages, ${String(PROBE_MAX_TOKENS)} in the completion).`,
    type: 'BadRequestError',
    code: 400,
  },
};

describe('impossible-reply probe (P-037)', () => {
  it('asks for ten million output tokens once and reads the window from the refusal', async () => {
    const srv = await server({ 'POST /v1/chat/completions': { status: 400, body: REFUSAL } });
    expect(await probeWindow(ctx(srv.rootUrl), 'served-model', signal())).toBe(65536);
    expect(srv.calls.filter((c) => c === 'POST /v1/chat/completions')).toHaveLength(1);
    const body = srv.posted[srv.posted.length - 1] as Record<string, unknown>;
    expect(PROBE_MAX_TOKENS).toBe(10_000_000);
    expect(body).toMatchObject({ model: 'served-model', max_tokens: 10_000_000, stream: true });
    expect(body['messages']).toEqual([{ role: 'user', content: '.' }]);
  });

  it('closes at once a server that does not check and starts to stream', async () => {
    const srv = await server({ 'POST /v1/chat/completions': { body: '', holdOpen: true } });
    const started = Date.now();
    expect(await probeWindow(ctx(srv.rootUrl), 'm', signal())).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
    await expect.poll(() => srv.closedByClient(), WAIT).toBe(1);
  });

  it('asks the cheaper routes first on a local server, in order, and stops at the first that answers', async () => {
    const tokenize = await server({
      'POST /tokenize': { body: { count: 1, max_model_len: 262144, tokens: [13] } },
      'POST /v1/chat/completions': { status: 400, body: REFUSAL },
    });
    expect(await probeWindow(ctx(tokenize.rootUrl), 'm', signal())).toBe(262144);
    expect(tokenize.calls).toEqual(['POST /tokenize']);

    const tgi = await server({ 'GET /info': { body: { model_id: 'x', max_total_tokens: 8192 } } });
    expect(await probeWindow(ctx(tgi.rootUrl), 'm', signal())).toBe(8192);
    expect(tgi.calls).toEqual(['POST /tokenize', 'GET /info']);

    const sglang = await server({ 'GET /server_info': { body: { max_total_num_tokens: 131072 } } });
    expect(await probeWindow(ctx(sglang.rootUrl), 'm', signal())).toBe(131072);
    expect(sglang.calls).toEqual(['POST /tokenize', 'GET /info', 'GET /server_info']);

    const none = await server({ 'POST /v1/chat/completions': { status: 400, body: REFUSAL } });
    expect(await probeWindow(ctx(none.rootUrl), 'm', signal())).toBe(65536);
    expect(none.calls).toEqual(['POST /tokenize', 'GET /info', 'GET /server_info', 'POST /v1/chat/completions']);
  });

  it('sends a hosted provider only the one probe, with its key and its own field name', async () => {
    const srv = await server({ 'POST /v1/chat/completions': { status: 400, body: REFUSAL }, 'POST /tokenize': { body: { max_model_len: 5 } } });
    const hosted = ctx(srv.rootUrl, { local: false, auth: 'bearer', compat: { maxTokensField: 'max_completion_tokens' } }, 'sk-test');
    expect(await probeWindow(hosted, 'm', signal())).toBe(65536);
    expect(srv.calls).toEqual(['POST /v1/chat/completions']);
    expect(srv.posted[0]).toMatchObject({ max_completion_tokens: 10_000_000 });
    expect(srv.posted[0]).not.toHaveProperty('max_tokens');
  });

  it('learns nothing from a refusal that states no window, an unreachable server, the other protocol or a stopped check', async () => {
    const vague = await server({ 'POST /v1/chat/completions': { status: 400, body: { error: { message: 'max_tokens is too large' } } } });
    expect(await probeWindow(ctx(vague.rootUrl), 'm', signal())).toBeUndefined();
    const dead = await server({});
    const deadUrl = dead.rootUrl;
    await dead.close();
    running.pop();
    expect(await probeWindow(ctx(deadUrl), 'm', signal())).toBeUndefined();
    expect(await probeWindow(ctx(vague.rootUrl, { adapter: 'anthropic-messages' }), 'm', signal())).toBeUndefined();
    const abort = new AbortController();
    abort.abort();
    const before = vague.calls.length;
    expect(await probeWindow(ctx(vague.rootUrl), 'm', abort.signal)).toBeUndefined();
    expect(vague.calls.length).toBe(before);
  });

  it('contacts only the address the provider is configured with', async () => {
    const srv = await server({ 'POST /v1/chat/completions': { status: 400, body: REFUSAL } });
    const seen: string[] = [];
    const spy: typeof fetch = (input, init) => {
      seen.push(new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).origin);
      // Redirects are refused, so the server cannot send the probe elsewhere.
      expect(init?.redirect).toBe('error');
      return fetch(input, init);
    };
    await probeWindow({ ...ctx(srv.rootUrl), fetch: spy }, 'm', signal());
    expect(new Set(seen)).toEqual(new Set([srv.rootUrl]));
  });
});
