import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_TARGETS, detectLocalRuntimes } from '../../src/providers/local/detect';
import { guessServer, probeGeneric, statedContext } from '../../src/providers/local/generic';
import { probeLlamaCpp } from '../../src/providers/local/llamacpp';
import { rereadLmStudioContext } from '../../src/providers/local/lmstudio';
import { MIN_AGENT_CONTEXT } from '../../src/shared/settings';
import {
  getDeadPort,
  startGarbageServer,
  startMockGeneric,
  startMockLlamaCpp,
  startMockJson,
  startMockLmStudio,
  startMockOllama,
  LLAMACPP_MODELS_CASE,
  startMockRoutes,
  startSilentServer,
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

describe('DEFAULT_TARGETS', () => {
  it('covers the documented ports', () => {
    const ports = (kind: string) => DEFAULT_TARGETS.filter((t) => t.kind === kind).map((t) => t.port);
    expect(ports('ollama')).toEqual([11434]);
    expect(ports('lmstudio')).toEqual([1234]);
    expect(ports('llamacpp')).toEqual([8080, 9931]);
    expect(ports('openai-compatible')).toEqual([8000, 30000, 13305]);
    expect(DEFAULT_TARGETS.find((t) => t.port === 13305)?.basePath).toBe('/api/v1');
  });
});

describe('ollama', () => {
  it('reads the loaded context from /api/ps', async () => {
    const srv = await up(
      startMockOllama({ models: ['qwen3:14b', 'llama3.2:3b'], loaded: [{ name: 'qwen3:14b', contextLength: 65536 }] }),
    );
    const [rt, ...rest] = await detectLocalRuntimes({ targets: [{ kind: 'ollama', port: srv.port }] });
    expect(rest).toEqual([]);
    expect(rt).toMatchObject({
      kind: 'ollama',
      rootUrl: srv.rootUrl,
      openaiBaseUrl: `${srv.rootUrl}/v1`,
      loadedContext: 65536,
      contextSource: 'ollama-ps',
      warnings: [],
    });
    expect(rt?.models).toEqual([
      { id: 'qwen3:14b', loaded: true, contextLength: 65536 },
      { id: 'llama3.2:3b', loaded: false },
    ]);
  });

  it('warns with the server-side fix when the loaded context is below the minimum', async () => {
    const srv = await up(startMockOllama({ loaded: [{ name: 'qwen3:14b', contextLength: 4096 }] }));
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'ollama', port: srv.port }] });
    expect(rt?.loadedContext).toBe(4096);
    expect(rt?.warnings).toHaveLength(1);
    const w = rt?.warnings[0] ?? '';
    expect(w).toContain('4,096');
    expect(w).toContain('64,000');
    expect(w).toContain('OLLAMA_CONTEXT_LENGTH');
    expect(w).toContain(String(MIN_AGENT_CONTEXT));
  });

  it('uses the smallest context when several models are loaded', async () => {
    const srv = await up(
      startMockOllama({
        models: ['a', 'b'],
        loaded: [
          { name: 'a', contextLength: 131072 },
          { name: 'b', contextLength: 8192 },
        ],
      }),
    );
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'ollama', port: srv.port }] });
    expect(rt?.loadedContext).toBe(8192);
  });

  it('reports an unknown context and explains why when nothing is loaded', async () => {
    const srv = await up(startMockOllama({ loaded: [] }));
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'ollama', port: srv.port }] });
    expect(rt?.kind).toBe('ollama');
    expect(rt?.loadedContext).toBeUndefined();
    expect(rt?.contextSource).toBe('unknown');
    expect(rt?.models).toEqual([{ id: 'qwen3:14b', loaded: false }]);
    expect(rt?.warnings).toHaveLength(1);
    expect(rt?.warnings[0]).toContain('VRAM');
    expect(rt?.warnings[0]).toContain('4,096');
    expect(rt?.warnings[0]).toContain('OLLAMA_CONTEXT_LENGTH');
    expect(rt?.warnings[0]).toContain('64000');
  });

  it('treats a loaded model without context_length (older Ollama) as unknown', async () => {
    const srv = await up(startMockOllama({ loaded: [{ name: 'qwen3:14b' }] }));
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'ollama', port: srv.port }] });
    expect(rt?.loadedContext).toBeUndefined();
    expect(rt?.contextSource).toBe('unknown');
    expect(rt?.models[0]?.loaded).toBe(true);
    expect(rt?.warnings).toHaveLength(1);
  });
});

describe('lm studio', () => {
  it('reads the loaded instance context and capabilities from /api/v1/models', async () => {
    const srv = await up(
      startMockLmStudio({
        models: [
          { key: 'qwen/qwen3-14b', loadedContexts: [70000, 65536], trainedForToolUse: true, vision: true },
          { key: 'other/unloaded', trainedForToolUse: false },
          { key: 'nomic-embed', type: 'embedding' },
        ],
      }),
    );
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'lmstudio', port: srv.port }] });
    expect(rt).toMatchObject({
      kind: 'lmstudio',
      openaiBaseUrl: `${srv.rootUrl}/v1`,
      loadedContext: 65536,
      contextSource: 'lmstudio-loaded-instance',
      warnings: [],
    });
    expect(rt?.models).toEqual([
      { id: 'qwen/qwen3-14b', loaded: true, contextLength: 65536, supportsTools: true, supportsVision: true },
      { id: 'other/unloaded', loaded: false, supportsTools: false, supportsVision: false },
    ]);
  });

  it('warns when a loaded model is not trained for tool use', async () => {
    const srv = await up(
      startMockLmStudio({ models: [{ key: 'plain/model', loadedContexts: [65536], trainedForToolUse: false }] }),
    );
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'lmstudio', port: srv.port }] });
    expect(rt?.warnings).toHaveLength(1);
    expect(rt?.warnings[0]).toContain('plain/model');
    expect(rt?.warnings[0]).toContain('tool use');
  });

  it('warns below the minimum with the reload fix', async () => {
    const srv = await up(startMockLmStudio({ models: [{ key: 'm', loadedContexts: [4096] }] }));
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'lmstudio', port: srv.port }] });
    expect(rt?.loadedContext).toBe(4096);
    expect(rt?.warnings).toHaveLength(1);
    expect(rt?.warnings[0]).toContain('4,096');
    expect(rt?.warnings[0]).toContain('64,000');
    expect(rt?.warnings[0]).toMatch(/Reload the model in LM Studio with a larger context length/);
  });

  it('reports an unknown context when nothing is loaded', async () => {
    const srv = await up(startMockLmStudio({ models: [{ key: 'm' }] }));
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'lmstudio', port: srv.port }] });
    expect(rt?.kind).toBe('lmstudio');
    expect(rt?.loadedContext).toBeUndefined();
    expect(rt?.contextSource).toBe('unknown');
    expect(rt?.warnings).toHaveLength(1);
  });

  it('falls back to the older /api/v0/models shape', async () => {
    const srv = await up(
      startMockLmStudio({
        api: 'v0',
        models: [
          { key: 'loaded-model', loadedContexts: [32768], trainedForToolUse: false },
          { key: 'idle-model' },
        ],
      }),
    );
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'lmstudio', port: srv.port }] });
    expect(rt).toMatchObject({ kind: 'lmstudio', loadedContext: 32768, contextSource: 'lmstudio-loaded-instance' });
    expect(rt?.models).toEqual([
      { id: 'loaded-model', loaded: true, contextLength: 32768, supportsTools: false },
      { id: 'idle-model', loaded: false },
    ]);
    // Low context first, then the tool-use warning.
    expect(rt?.warnings).toHaveLength(2);
    expect(rt?.warnings[0]).toContain('32,768');
    expect(rt?.warnings[1]).toContain('tool use');
  });
});

describe('llama-server', () => {
  it('reads n_ctx, vision and template caps from /props and ids from /v1/models', async () => {
    const srv = await up(startMockLlamaCpp({ nCtx: 65536, modelId: 'my-alias', vision: true, supportsTools: true }));
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'llamacpp', port: srv.port }] });
    expect(rt).toEqual({
      kind: 'llamacpp',
      rootUrl: srv.rootUrl,
      openaiBaseUrl: `${srv.rootUrl}/v1`,
      host: '127.0.0.1',
      location: 'this-pc',
      models: [{ id: 'my-alias', loaded: true, contextLength: 65536, supportsTools: true, supportsVision: true }],
      loadedContext: 65536,
      contextSource: 'llamacpp-props',
      warnings: [],
    });
  });

  it('warns below the minimum with the restart fix', async () => {
    const srv = await up(startMockLlamaCpp({ nCtx: 4096 }));
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'llamacpp', port: srv.port }] });
    expect(rt?.loadedContext).toBe(4096);
    expect(rt?.warnings).toHaveLength(1);
    expect(rt?.warnings[0]).toContain('4,096');
    expect(rt?.warnings[0]).toContain('64,000');
    expect(rt?.warnings[0]).toContain('-c 65536');
    expect(rt?.warnings[0]).toContain('--jinja');
  });
});

describe('generic openai-compatible', () => {
  it('lists models with an unknown context', async () => {
    const srv = await up(startMockGeneric({ models: [{ id: 'a' }, { id: 'b' }] }));
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'openai-compatible', port: srv.port }] });
    expect(rt).toEqual({
      kind: 'openai-compatible',
      rootUrl: srv.rootUrl,
      openaiBaseUrl: `${srv.rootUrl}/v1`,
      host: '127.0.0.1',
      location: 'this-pc',
      models: [{ id: 'a' }, { id: 'b' }],
      loadedContext: undefined,
      contextSource: 'unknown',
      warnings: [],
    });
  });

  it('takes the context from max_model_len (vLLM) and warns when it is too small', async () => {
    const srv = await up(startMockGeneric({ models: [{ id: 'served', maxModelLen: 32768 }] }));
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'openai-compatible', port: srv.port }] });
    expect(rt?.loadedContext).toBe(32768);
    expect(rt?.contextSource).toBe('models-endpoint');
    expect(rt?.models).toEqual([{ id: 'served', contextLength: 32768, loaded: true }]);
    expect(rt?.warnings).toHaveLength(1);
    expect(rt?.warnings[0]).toContain('32,768');
    expect(rt?.warnings[0]).toContain('64,000');

    const big = await up(startMockGeneric({ models: [{ id: 'served', maxModelLen: 131072 }] }));
    const [ok] = await detectLocalRuntimes({ targets: [{ kind: 'openai-compatible', port: big.port }] });
    expect(ok?.loadedContext).toBe(131072);
    expect(ok?.warnings).toEqual([]);
  });

  it('honours a custom base path', async () => {
    const srv = await up(startMockGeneric({ basePath: '/api/v1' }));
    const [rt] = await detectLocalRuntimes({
      targets: [{ kind: 'openai-compatible', port: srv.port, basePath: '/api/v1' }],
    });
    expect(rt?.kind).toBe('openai-compatible');
    expect(rt?.openaiBaseUrl).toBe(`${srv.rootUrl}/api/v1`);
    expect(rt?.models).toEqual([{ id: 'mock-model' }]);
  });
});

describe('specific over generic', () => {
  it('reports a port once, as the specific runtime, when both targets match', async () => {
    const srv = await up(startMockLlamaCpp({ nCtx: 65536 }));
    const found = await detectLocalRuntimes({
      targets: [
        { kind: 'openai-compatible', port: srv.port },
        { kind: 'llamacpp', port: srv.port },
      ],
    });
    expect(found.map((r) => r.kind)).toEqual(['llamacpp']);
  });

  it('recognises a known runtime on a port listed only as generic', async () => {
    const ollama = await up(startMockOllama({ loaded: [{ name: 'qwen3:14b', contextLength: 65536 }] }));
    const lms = await up(startMockLmStudio());
    const found = await detectLocalRuntimes({
      targets: [
        { kind: 'openai-compatible', port: ollama.port },
        { kind: 'openai-compatible', port: lms.port },
      ],
    });
    expect(found.map((r) => r.kind)).toEqual(['ollama', 'lmstudio']);
    expect(found[0]?.contextSource).toBe('ollama-ps');
  });

  it('does not mistake a plain server for a specific runtime', async () => {
    const srv = await up(startMockGeneric());
    const found = await detectLocalRuntimes({
      targets: [
        { kind: 'ollama', port: srv.port },
        { kind: 'lmstudio', port: srv.port },
        { kind: 'llamacpp', port: srv.port },
      ],
    });
    expect(found).toEqual([]);
  });
});

describe('look-alike servers', () => {
  const openAiList = { object: 'list', data: [{ id: 'served-model', object: 'model', owned_by: 'x' }] };

  it('does not take a server that answers /api/v0/models with a plain OpenAI list for LM Studio', async () => {
    // Lemonade serves its OpenAI API under /v0, /v1, /api/v0 and /api/v1.
    const srv = await up(
      startMockJson({ '/api/v0/models': openAiList, '/api/v1/models': openAiList, '/v1/models': openAiList }),
    );
    const [rt] = await detectLocalRuntimes({
      targets: [{ kind: 'openai-compatible', port: srv.port, basePath: '/api/v1' }],
    });
    expect(rt).toMatchObject({
      kind: 'openai-compatible',
      openaiBaseUrl: `${srv.rootUrl}/api/v1`,
      models: [{ id: 'served-model' }],
      warnings: [],
    });
    expect(await detectLocalRuntimes({ targets: [{ kind: 'lmstudio', port: srv.port }] })).toEqual([]);
  });

  it('reports a llama-server that also answers /api/tags as llama-server, with its real context', async () => {
    const srv = await up(
      startMockJson({
        '/props': { default_generation_settings: { n_ctx: 4096 }, model_path: '/models/m.gguf' },
        '/v1/models': { object: 'list', data: [{ id: 'm.gguf', object: 'model' }] },
        '/api/tags': {
          models: [{ name: 'm.gguf', model: 'm.gguf' }],
          object: 'list',
          data: [{ id: 'm.gguf', object: 'model' }],
        },
      }),
    );
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'openai-compatible', port: srv.port }] });
    expect(rt?.kind).toBe('llamacpp');
    expect(rt?.loadedContext).toBe(4096);
    expect(rt?.warnings[0]).toContain('-c 65536');
    expect(await detectLocalRuntimes({ targets: [{ kind: 'ollama', port: srv.port }] })).toEqual([]);
  });
});

describe('llama-server router mode', () => {
  const routerProps = {
    role: 'router',
    model_alias: 'llama-server',
    model_path: 'none',
    default_generation_settings: { params: {}, n_ctx: 0 },
  };

  it('does not call unloaded models loaded and says the context cannot be read', async () => {
    const srv = await up(
      startMockJson({
        '/props': routerProps,
        '/v1/models': {
          object: 'list',
          data: [
            { id: 'a', status: { value: 'unloaded' } },
            { id: 'b', status: { value: 'unloaded' } },
          ],
        },
      }),
    );
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'llamacpp', port: srv.port }] });
    expect(rt).toMatchObject({
      kind: 'llamacpp',
      models: [
        { id: 'a', loaded: false },
        { id: 'b', loaded: false },
      ],
      loadedContext: undefined,
      contextSource: 'unknown',
    });
    expect(rt?.warnings).toHaveLength(1);
    expect(rt?.warnings[0]).toContain('router mode');
  });

  it('does not invent a model from the router alias when the list is empty', async () => {
    const srv = await up(startMockJson({ '/props': routerProps }));
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'llamacpp', port: srv.port }] });
    expect(rt?.models).toEqual([]);
    expect(rt?.warnings).toHaveLength(1);
  });

  it('reads the context of a loaded model from /props?model=', async () => {
    const srv = await up(
      startMockJson({
        '/props': routerProps,
        '/props?model=a': { default_generation_settings: { n_ctx: 8192 } },
        '/v1/models': {
          object: 'list',
          data: [
            { id: 'a', status: { value: 'loaded' } },
            { id: 'b', status: { value: 'unloaded' } },
          ],
        },
      }),
    );
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'llamacpp', port: srv.port }] });
    expect(rt?.models).toEqual([
      { id: 'a', loaded: true, contextLength: 8192 },
      { id: 'b', loaded: false },
    ]);
    expect(rt?.loadedContext).toBe(8192);
    expect(rt?.contextSource).toBe('llamacpp-props');
    // The router notice is replaced by the ordinary low-context warning.
    expect(rt?.warnings).toHaveLength(1);
    expect(rt?.warnings[0]).toContain('8,192');
  });
});

describe('failure handling', () => {
  it('yields nothing for a dead port', async () => {
    const port = await getDeadPort();
    await expect(
      detectLocalRuntimes({
        targets: [
          { kind: 'ollama', port },
          { kind: 'openai-compatible', port },
        ],
      }),
    ).resolves.toEqual([]);
  });

  it('gives up on a server that never answers, within the timeout', async () => {
    const srv = await up(startSilentServer());
    const started = Date.now();
    const found = await detectLocalRuntimes({
      targets: [
        { kind: 'llamacpp', port: srv.port },
        { kind: 'openai-compatible', port: srv.port },
      ],
      timeoutMs: 150,
    });
    expect(found).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(srv.requests.length).toBeGreaterThan(0);
  });

  it('ignores non-JSON answers and a fetch that throws synchronously', async () => {
    const srv = await up(startGarbageServer());
    expect(await detectLocalRuntimes({ targets: [{ kind: 'openai-compatible', port: srv.port }] })).toEqual([]);
    const throwing = (() => {
      throw new Error('boom');
    }) as unknown as typeof fetch;
    expect(await detectLocalRuntimes({ fetch: throwing, targets: [{ kind: 'ollama', port: 11434 }] })).toEqual([]);
  });

  it('probes all targets concurrently, so one hung port does not delay or hide the others', async () => {
    const silent = await up(startSilentServer());
    const ollama = await up(startMockOllama({ loaded: [{ name: 'qwen3:14b', contextLength: 65536 }] }));
    const llama = await up(startMockLlamaCpp());
    const dead = await getDeadPort();
    const found = await detectLocalRuntimes({
      targets: [
        { kind: 'lmstudio', port: silent.port },
        { kind: 'ollama', port: ollama.port },
        { kind: 'llamacpp', port: dead },
        { kind: 'llamacpp', port: llama.port },
      ],
      timeoutMs: 200,
    });
    expect(found.map((r) => r.kind)).toEqual(['ollama', 'llamacpp']);
  });

  it('only ever requests loopback URLs', async () => {
    const urls: string[] = [];
    const recording = ((input: Parameters<typeof fetch>[0]) => {
      urls.push(String(input));
      return Promise.reject(new Error('offline'));
    }) as typeof fetch;
    expect(await detectLocalRuntimes({ fetch: recording })).toEqual([]);
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) expect(new URL(u).hostname).toBe('127.0.0.1');
  });
});

const env = (): { fetch: typeof fetch; signal: AbortSignal } => ({ fetch, signal: AbortSignal.timeout(2_000) });

describe('context ladder for OpenAI-style servers (P-035, P-036)', () => {
  it('reads what llama.cpp loaded from meta.n_ctx, not what the model was trained with', async () => {
    const srv = await up(startMockJson({ '/v1/models': LLAMACPP_MODELS_CASE }));
    const rt = await probeGeneric(srv.rootUrl, env());
    // One real server: 163,840 loaded against 1,048,576 trained.
    expect(rt?.models).toEqual([{ id: 'recorded-model', contextLength: 163840, loaded: true }]);
    expect(rt?.loadedContext).toBe(163840);
    expect(rt?.contextSource).toBe('models-endpoint');
    expect(rt?.kind).toBe('llamacpp');
  });

  it('reads vLLM\'s max_model_len from the recorded list', async () => {
    const srv = await up(startMockJson({ '/v1/models': VLLM_MODELS_CASE }));
    const rt = await probeGeneric(srv.rootUrl, env());
    expect(rt?.models).toEqual([{ id: 'recorded-model', contextLength: 262144, loaded: true }]);
    expect(rt?.kind).toBe('openai-compatible');
    // The list stated it: no further request is made.
    expect(srv.requests).toEqual(['/v1/models']);
  });

  it.each([
    ['max_model_len', { max_model_len: 65536, context_length: 1 }, 65536],
    ['context_length', { context_length: 32768, max_context_length: 1 }, 32768],
    ['max_context_length', { max_context_length: 16384, context_window: 1 }, 16384],
    ['context_window', { context_window: 131072, meta: { n_ctx: 1 } }, 131072],
    ['meta.n_ctx', { meta: { n_ctx: 8192, n_ctx_train: 1 } }, 8192],
    ['meta.n_ctx_train', { meta: { n_ctx_train: 4096 } }, 4096],
  ])('takes %s in the order of the ladder', async (_name, fields, expected) => {
    const srv = await up(startMockJson({ '/v1/models': { object: 'list', data: [{ id: 'm', ...fields }] } }));
    expect((await probeGeneric(srv.rootUrl, env()))?.loadedContext).toBe(expected);
  });

  it('asks /tokenize, then /info, then /server_info when the list names no window', async () => {
    const tokenize = await up(
      startMockRoutes({
        'GET /v1/models': { body: { object: 'list', data: [{ id: 'served', owned_by: 'vllm' }] } },
        'POST /tokenize': { body: { count: 1, max_model_len: 40960, tokens: [1] } },
      }),
    );
    const viaTokenize = await probeGeneric(tokenize.rootUrl, env());
    expect(viaTokenize?.loadedContext).toBe(40960);
    expect(viaTokenize?.models).toEqual([{ id: 'served', contextLength: 40960, loaded: true }]);
    expect(viaTokenize?.contextSource).toBe('models-endpoint');
    expect(tokenize.calls).toEqual(['GET /v1/models', 'POST /tokenize']);
    expect(tokenize.posted[0]).toMatchObject({ model: 'served' });

    const tgi = await up(
      startMockRoutes({ 'GET /v1/models': { body: { object: 'list', data: [{ id: 'tgi-model' }] } }, 'GET /info': { body: { max_total_tokens: 8192 } } }),
    );
    expect((await probeGeneric(tgi.rootUrl, env()))?.loadedContext).toBe(8192);
    expect(tgi.calls).toEqual(['GET /v1/models', 'POST /tokenize', 'GET /info']);

    const sglang = await up(
      startMockRoutes({
        'GET /v1/models': { body: { object: 'list', data: [{ id: 'sg' }] } },
        'GET /server_info': { body: { max_total_num_tokens: 131072 } },
      }),
    );
    expect((await probeGeneric(sglang.rootUrl, env()))?.loadedContext).toBe(131072);
    expect(await statedContext(sglang.rootUrl, env())).toBe(131072);
  });

  it('keeps the context unknown for a server that states nothing anywhere, and still lists its models', async () => {
    const srv = await up(startMockGeneric({ models: [{ id: 'quiet' }] }));
    const rt = await probeGeneric(srv.rootUrl, env());
    expect(rt?.models).toEqual([{ id: 'quiet' }]);
    expect(rt?.loadedContext).toBeUndefined();
    expect(rt?.contextSource).toBe('unknown');
    expect(rt?.warnings).toEqual([]);
  });

  it('in llama-server prefers /props, and falls back to the list\'s meta.n_ctx when /props has none', async () => {
    const both = await up(
      startMockJson({
        '/props': { default_generation_settings: { n_ctx: 32768 }, model_path: '/m/x.gguf' },
        '/v1/models': LLAMACPP_MODELS_CASE,
      }),
    );
    expect((await probeLlamaCpp(both.rootUrl, env()))?.loadedContext).toBe(32768);
    const listOnly = await up(
      startMockJson({ '/props': { default_generation_settings: { params: {} }, model_path: '/m/x.gguf' }, '/v1/models': LLAMACPP_MODELS_CASE }),
    );
    const rt = await probeLlamaCpp(listOnly.rootUrl, env());
    expect(rt?.loadedContext).toBe(163840);
    expect(rt?.models[0]).toMatchObject({ id: 'recorded-model', contextLength: 163840 });
    // The trained size alone is never taken for what was loaded.
    const trainedOnly = await up(startMockLlamaCpp({}));
    expect((await probeLlamaCpp(trainedOnly.rootUrl, env()))?.loadedContext).toBe(65536);
  });
});

describe('server identification (P-039)', () => {
  it('reads the server from owned_by first, then from a digest field', () => {
    expect(guessServer([{ id: 'a', owned_by: 'vllm' }])).toBe('vllm');
    expect(guessServer([{ id: 'a', owned_by: 'llamacpp' }])).toBe('llamacpp');
    expect(guessServer([{ id: 'a', owned_by: 'LlamaCpp' }])).toBe('llamacpp');
    expect(guessServer([{ id: 'a', owned_by: 'library', digest: 'sha256:abc' }])).toBe('ollama');
    expect(guessServer([{ id: 'a', owned_by: 'vllm', digest: 'x' }])).toBe('vllm');
    expect(guessServer([{ id: 'a', owned_by: 'someone' }])).toBeUndefined();
    expect(guessServer([{ id: 'a', owned_by: 'constructor' }])).toBeUndefined();
    expect(guessServer([])).toBeUndefined();
  });

  it('still prefers a runtime\'s own fingerprint (/api/version, /props) on a port listed as generic', async () => {
    const llama = await up(startMockLlamaCpp({ nCtx: 16384 }));
    const found = await detectLocalRuntimes({ targets: [{ kind: 'openai-compatible', port: llama.port }] });
    expect(found[0]).toMatchObject({ kind: 'llamacpp', loadedContext: 16384, contextSource: 'llamacpp-props' });
  });
});

describe("LM Studio's context is read again after the first reply (P-038)", () => {
  it('goes from "not loaded" to the 4,096 the model was really loaded with', async () => {
    const srv = await up(startMockLmStudio({ models: [{ key: 'qwen/qwen3-14b', maxContext: 131072, trainedForToolUse: true }] }));
    // Before the first reply: the model is not in memory. What it could support is not reported as what it has.
    const before = await detectLocalRuntimes({ targets: [{ kind: 'lmstudio', port: srv.port }] });
    expect(before[0]?.loadedContext).toBeUndefined();
    expect(before[0]?.models[0]).toEqual({ id: 'qwen/qwen3-14b', loaded: false, supportsTools: true, supportsVision: false });
    expect(await rereadLmStudioContext(srv.rootUrl, 'qwen/qwen3-14b', env())).toBeUndefined();

    // The first reply made the server load the model, with its own small default.
    srv.setModels([{ key: 'qwen/qwen3-14b', maxContext: 131072, loadedContexts: [4096], trainedForToolUse: true }]);
    expect(await rereadLmStudioContext(srv.rootUrl, 'qwen/qwen3-14b', env())).toBe(4096);
    const after = await detectLocalRuntimes({ targets: [{ kind: 'lmstudio', port: srv.port }] });
    expect(after[0]?.loadedContext).toBe(4096);
    // And the too-small warning now appears, where before there was only "nothing loaded".
    expect(after[0]?.warnings.some((w) => w.includes('4,096'))).toBe(true);
    expect(before[0]?.warnings.some((w) => w.includes('4,096'))).toBe(false);
  });

  it('works on the older API too, and answers undefined for another model or a server that is gone', async () => {
    const srv = await up(startMockLmStudio({ api: 'v0', models: [{ key: 'm', loadedContexts: [4096] }] }));
    expect(await rereadLmStudioContext(srv.rootUrl, 'm', env())).toBe(4096);
    expect(await rereadLmStudioContext(srv.rootUrl, 'other', env())).toBeUndefined();
    const port = await getDeadPort();
    expect(await rereadLmStudioContext(`http://127.0.0.1:${String(port)}`, 'm', env())).toBeUndefined();
  });
});

describe('P-039: a port on this computer is also asked what it is', () => {
  it('a vLLM that only /version gives away gets vLLM\'s own instruction for a small window', async () => {
    const srv = await up(startMockVllmUnnamed({ context: 8192 }));
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'openai-compatible', port: srv.port }] });
    expect(rt).toMatchObject({ kind: 'openai-compatible', loadedContext: 8192 });
    expect(rt?.warnings[0]).toContain('vLLM has a model loaded with a context of 8,192 tokens');
    expect(rt?.warnings[0]).toContain('--max-model-len 65536');
    expect(srv.requests).toEqual(expect.arrayContaining(['/version', '/get_model_info']));
  });

  it('an SGLang server gets SGLang\'s instruction, not vLLM\'s', async () => {
    const srv = await up(startMockSglang({ context: 8192 }));
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'openai-compatible', port: srv.port }] });
    expect(rt).toMatchObject({ kind: 'openai-compatible', loadedContext: 8192 });
    expect(rt?.warnings[0]).toContain('SGLang has a model loaded');
    expect(rt?.warnings[0]).toContain('--context-length 65536');
    expect(rt?.warnings[0]).not.toContain('max-model-len');
  });

  it('a server that names nobody anywhere keeps the general instruction', async () => {
    const srv = await up(startMockGeneric({ models: [{ id: 'served', maxModelLen: 8192 }] }));
    const [rt] = await detectLocalRuntimes({ targets: [{ kind: 'openai-compatible', port: srv.port }] });
    expect(rt?.warnings[0]).toContain('The local server has a model loaded');
  });

  it('the plain probe used by the network sweep does not ask the two routes', async () => {
    const srv = await up(startMockVllmUnnamed({ context: 8192 }));
    await probeGeneric(srv.rootUrl, env());
    expect(srv.requests).toEqual(['/v1/models']);
  });
});
