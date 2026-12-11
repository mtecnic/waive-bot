import { afterEach, describe, expect, it } from 'vitest';
import { identifyServer } from '../../src/providers/local/identify';
import {
  getDeadPort,
  LLAMACPP_MODELS_CASE,
  startMockGeneric,
  startMockJson,
  startMockLlamaCpp,
  startMockLmStudio,
  startMockOllama,
  startMockSglang,
  startMockVllmUnnamed,
  VLLM_MODELS_CASE,
  type MockRuntime,
} from '../fixtures/mockRuntimes';

const running: MockRuntime[] = [];
async function up<T extends MockRuntime>(p: Promise<T>): Promise<T> {
  const rt = await p;
  running.push(rt);
  return rt;
}
afterEach(async () => {
  await Promise.all(running.splice(0).map((r) => r.close()));
});

/** A fetch that records every host it is asked for and refuses anything but loopback. */
function guarded(): { fetch: typeof fetch; hosts: Set<string> } {
  const hosts = new Set<string>();
  return {
    hosts,
    fetch: (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      hosts.add(url.host);
      if (url.hostname !== '127.0.0.1') return Promise.reject(new TypeError('blocked by the test: not the typed address'));
      return fetch(input, init);
    },
  };
}

describe('the one connection box (P-042)', () => {
  it('identifies a server from host:port and lists its models with their context sizes', async () => {
    const srv = await up(startMockOllama({ models: ['qwen3:14b', 'llama3.2:3b'], loaded: [{ name: 'qwen3:14b', contextLength: 65536 }] }));
    const result = await identifyServer(`127.0.0.1:${String(srv.port)}`);
    expect(result).toMatchObject({ ok: true, input: `127.0.0.1:${String(srv.port)}`, rootUrl: srv.rootUrl, kind: 'ollama', presetId: 'ollama' });
    expect(result.models?.find((m) => m.id === 'qwen3:14b')).toMatchObject({ contextLength: 65536, loaded: true });
    expect(result.models?.map((m) => m.id).sort()).toEqual(['llama3.2:3b', 'qwen3:14b']);
  });

  it('accepts a URL in any of the forms people paste', async () => {
    const srv = await up(startMockLmStudio());
    for (const typed of [
      srv.rootUrl,
      `${srv.rootUrl}/`,
      `${srv.rootUrl}/v1`,
      `${srv.rootUrl}/v1/chat/completions`,
      `  ${srv.rootUrl}/v1/models  `,
      `localhost:${String(srv.port)}`.replace('localhost', '127.0.0.1'),
    ]) {
      const result = await identifyServer(typed);
      expect(result, typed).toMatchObject({ ok: true, kind: 'lmstudio', presetId: 'lmstudio', rootUrl: srv.rootUrl });
      expect(result.input).toBe(typed.trim());
    }
  });

  it('tells llama.cpp, vLLM and an unnamed OpenAI-style server apart (P-039)', async () => {
    const llama = await up(startMockLlamaCpp({ nCtx: 32768 }));
    expect(await identifyServer(llama.rootUrl)).toMatchObject({ ok: true, kind: 'llamacpp', presetId: 'llamacpp', models: [{ contextLength: 32768 }] });

    // A llama-server whose /props is switched off still says who it is in its model list.
    const quiet = await up(startMockJson({ '/v1/models': LLAMACPP_MODELS_CASE }));
    expect(await identifyServer(quiet.rootUrl)).toMatchObject({
      ok: true,
      kind: 'llamacpp',
      presetId: 'llamacpp',
      models: [{ id: 'recorded-model', contextLength: 163840 }],
    });

    const vllm = await up(startMockJson({ '/v1/models': VLLM_MODELS_CASE }));
    expect(await identifyServer(vllm.rootUrl)).toMatchObject({
      ok: true,
      kind: 'openai-compatible',
      presetId: 'vllm',
      models: [{ id: 'recorded-model', contextLength: 262144 }],
    });

    const plain = await up(startMockGeneric({ models: [{ id: 'some-model' }] }));
    const result = await identifyServer(plain.rootUrl);
    expect(result).toMatchObject({ ok: true, kind: 'openai-compatible', models: [{ id: 'some-model' }] });
    expect(result.presetId).toBeUndefined();
  });

  it('honours a base path the user typed on purpose', async () => {
    const srv = await up(startMockGeneric({ models: [{ id: 'm', maxModelLen: 8192 }], basePath: '/api/v1' }));
    expect(await identifyServer(`${srv.rootUrl}/api/v1`)).toMatchObject({ ok: true, kind: 'openai-compatible', models: [{ id: 'm', contextLength: 8192 }] });
    expect((await identifyServer(srv.rootUrl)).ok).toBe(false);
  });

  it('recognises a known online provider by name or by its web address without contacting anything', async () => {
    const spy = guarded();
    for (const typed of ['openai', 'OpenAI', ' Anthropic ', 'open router', 'https://api.openai.com/v1', 'api.anthropic.com', 'https://openrouter.ai/api/v1/chat/completions']) {
      const result = await identifyServer(typed, { fetch: spy.fetch });
      expect(result.ok, typed).toBe(true);
      expect(result.presetId, typed).toMatch(/^(openai|anthropic|openrouter)$/);
      expect(result.rootUrl, typed).toBeUndefined();
    }
    expect(spy.hosts.size).toBe(0);
  });

  it('takes the name of a local runtime to mean its usual port on this computer', async () => {
    const spy = guarded();
    const result = await identifyServer('Ollama', { fetch: spy.fetch, timeoutMs: 300 });
    // Nothing runs on that port in the test environment (or something does and is identified); either way only loopback was asked.
    expect([...spy.hosts]).toEqual(['127.0.0.1:11434']);
    expect(result.presetId).toBe('ollama');
    if (!result.ok) {
      expect(result.error).toBe('Ollama did not answer on this computer.');
      expect(result.fix).toContain('Start Ollama');
    }
  });

  it('tries the usual ports, and only on the typed host, when no port was given', async () => {
    const spy = guarded();
    const result = await identifyServer('127.0.0.1', { fetch: spy.fetch, timeoutMs: 300 });
    const ports = [...spy.hosts].map((h) => Number(h.split(':')[1])).sort((x, y) => x - y);
    expect(ports).toEqual([1234, 5000, 8000, 8001, 8080, 9931, 11434, 13305, 30000]);
    expect([...spy.hosts].every((h) => h.startsWith('127.0.0.1:'))).toBe(true);
    if (!result.ok) expect(result.error).toBe('Nothing that looks like a model server answered at 127.0.0.1.');
  });

  it('contacts nothing but the typed address, even for a public-looking host', async () => {
    const seen = new Set<string>();
    const refuse: typeof fetch = (input) => {
      seen.add(new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).hostname);
      return Promise.reject(new TypeError('offline in tests'));
    };
    const result = await identifyServer('models.example.test:8000', { fetch: refuse, timeoutMs: 200 });
    expect(result).toMatchObject({ ok: false, error: 'Nothing that looks like a model server answered at models.example.test:8000.' });
    expect(result.fix).toContain('Check that the model server is running');
    expect([...seen]).toEqual(['models.example.test']);
  });

  it('never rejects: explains input it cannot use, and a port where nothing listens', async () => {
    expect(await identifyServer('')).toMatchObject({ ok: false, input: '' });
    expect(await identifyServer('   ')).toMatchObject({ ok: false });
    for (const typed of ['not an address at all', 'ftp://127.0.0.1:21', 'http://user:secret@127.0.0.1:8000', 'http://']) {
      const result = await identifyServer(typed, { fetch: () => Promise.reject(new Error('must not be called')) });
      expect(result, typed).toMatchObject({ ok: false, error: 'That does not look like an address or a provider name.' });
      expect(result.fix, typed).toContain('192.168.1.20:11434');
    }
    const port = await getDeadPort();
    const dead = await identifyServer(`127.0.0.1:${String(port)}`, { timeoutMs: 300 });
    expect(dead).toMatchObject({ ok: false, error: `Nothing that looks like a model server answered at 127.0.0.1:${String(port)}.` });
    const abort = new AbortController();
    abort.abort();
    expect(await identifyServer(`127.0.0.1:${String(port)}`, { signal: abort.signal })).toMatchObject({ ok: false });
  });

  it('refuses a redirect to another host', async () => {
    const elsewhere = await up(startMockOllama());
    const { createServer } = await import('node:http');
    const redirector = createServer((_req, res) => {
      res.writeHead(302, { location: `${elsewhere.rootUrl}/api/tags` });
      res.end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    const port = (redirector.address() as { port: number }).port;
    try {
      expect((await identifyServer(`127.0.0.1:${String(port)}`, { timeoutMs: 500 })).ok).toBe(false);
      expect(elsewhere.requests).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => {
        redirector.close(() => resolve());
        redirector.closeAllConnections();
      });
    }
  });
});

describe('P-039: a typed address is also asked what it is (/get_model_info, /version)', () => {
  it('a vLLM whose list no longer says "vllm" is still recognised by /version, and gets the vLLM preset', async () => {
    const srv = await up(startMockVllmUnnamed({ context: 131_072 }));
    const result = await identifyServer(`127.0.0.1:${String(srv.port)}`);
    expect(result).toMatchObject({ ok: true, kind: 'openai-compatible', presetId: 'vllm' });
    expect(result.models).toEqual([{ id: 'served-model', contextLength: 131_072, loaded: true }]);
    expect(srv.requests).toContain('/version');
    expect(srv.requests).toContain('/get_model_info');
  });

  it('an SGLang server is recognised by /get_model_info: it is not taken for vLLM, and its window is read', async () => {
    const srv = await up(startMockSglang({ context: 32_768 }));
    const result = await identifyServer(srv.rootUrl);
    expect(result).toMatchObject({ ok: true, kind: 'openai-compatible' });
    expect(result.presetId).toBeUndefined();
    expect(result.models).toEqual([{ id: 'served-model', contextLength: 32_768, loaded: true }]);
    expect(srv.requests).toContain('/get_model_info');
  });

  it('a server that answers both is SGLang: its own route is the more specific sign', async () => {
    const srv = await up(startMockJson({ '/v1/models': { object: 'list', data: [{ id: 'm', owned_by: 'x' }] }, '/get_model_info': { is_generation: false }, '/version': { version: '1.0' } }));
    expect((await identifyServer(srv.rootUrl)).presetId).toBeUndefined();
  });

  it('a list that names its server is believed without asking further', async () => {
    const srv = await up(startMockJson({ '/v1/models': VLLM_MODELS_CASE, '/version': { version: '0.11.0' } }));
    expect(await identifyServer(srv.rootUrl)).toMatchObject({ ok: true, presetId: 'vllm' });
    expect(srv.requests).not.toContain('/version');
    expect(srv.requests).not.toContain('/get_model_info');
  });

  it('answers that are not what the routes promise name nothing', async () => {
    const srv = await up(startMockJson({ '/v1/models': { object: 'list', data: [{ id: 'm', owned_by: 'x' }] }, '/get_model_info': { unrelated: 1 }, '/version': { version: '' } }));
    const result = await identifyServer(srv.rootUrl);
    expect(result).toMatchObject({ ok: true, kind: 'openai-compatible' });
    expect(result.presetId).toBeUndefined();
  });

  it('only the typed address is asked', async () => {
    const srv = await up(startMockSglang());
    const net = guarded();
    await identifyServer(`127.0.0.1:${String(srv.port)}`, { fetch: net.fetch });
    expect([...net.hosts]).toEqual([`127.0.0.1:${String(srv.port)}`]);
  });
});
