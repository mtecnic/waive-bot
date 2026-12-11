import { afterEach, describe, expect, it } from 'vitest';
import { applyContextFix, contextFixOffer, FIX_TARGET_CONTEXT, numCtxOf, ollamaVariantName } from '../../src/providers/local/contextFix';
import type { ContextFixTarget } from '../../src/providers/local/contextFix';
import { probeOllama } from '../../src/providers/local/ollama';
import type { LocalRuntimeKind } from '../../src/shared/models';
import { startMockLlamaCpp, startMockLmStudio, startMockOllama } from '../fixtures/mockRuntimes';
import type { MockRuntime } from '../fixtures/mockRuntimes';

// Everything here runs against the mock servers in test/fixtures/mockRuntimes.ts,
// which were written from the servers' documentation. None of it was run
// against a real Ollama or LM Studio.

const open: MockRuntime[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((runtime) => runtime.close()));
});
async function started<T extends MockRuntime>(runtime: Promise<T>): Promise<T> {
  const rt = await runtime;
  open.push(rt);
  return rt;
}

function target(rootUrl: string, kind: LocalRuntimeKind | undefined, modelId: string, loadedContext?: number, extra: Partial<ContextFixTarget> = {}): ContextFixTarget {
  return {
    ref: `local/${modelId}`,
    provider: { id: 'local', label: 'Local', adapter: 'openai-chat', baseUrl: `${rootUrl}/v1`, auth: 'none', local: true, enabled: true } as ContextFixTarget['provider'],
    modelId,
    ...(kind !== undefined ? { kind } : {}),
    ...(loadedContext !== undefined ? { loadedContext } : {}),
    apiKey: null,
    ...extra,
  };
}
const signal = (): AbortSignal => AbortSignal.timeout(5000);

describe('the one-tap context fix: when it is offered', () => {
  it('offers a larger copy for Ollama and says it needs more memory', () => {
    const offer = contextFixOffer(target('http://127.0.0.1:1', 'ollama', 'qwen3:8b', 4096));
    expect(offer).toMatchObject({ kind: 'ollama-variant', targetContext: 32_768 });
    expect(FIX_TARGET_CONTEXT).toBe(32_768);
    expect(offer?.note).toMatch(/more of this computer's memory/);
    expect(offer?.note).toMatch(/Nothing is downloaded/);
    // Also when nothing is loaded yet and the context is unknown: Ollama's own default is small.
    expect(contextFixOffer(target('http://127.0.0.1:1', 'ollama', 'qwen3:8b'))?.kind).toBe('ollama-variant');
  });

  it('offers a reload for LM Studio and says what it interrupts', () => {
    const offer = contextFixOffer(target('http://127.0.0.1:1', 'lmstudio', 'qwen/qwen3-14b', 4096));
    expect(offer).toMatchObject({ kind: 'lmstudio-reload', targetContext: 32_768 });
    expect(offer?.note).toMatch(/cut off/);
    expect(offer?.note).toMatch(/more of this computer's memory/);
  });

  it('offers nothing where only a restart helps, where it would not help, and for a server that is not local', () => {
    expect(contextFixOffer(target('http://127.0.0.1:1', 'llamacpp', 'm.gguf', 4096))).toBeNull();
    expect(contextFixOffer(target('http://127.0.0.1:1', 'openai-compatible', 'm', 4096))).toBeNull();
    expect(contextFixOffer(target('http://127.0.0.1:1', undefined, 'm', 4096))).toBeNull();
    expect(contextFixOffer(target('http://127.0.0.1:1', 'ollama', 'qwen3:8b', 32_768))).toBeNull();
    expect(contextFixOffer(target('http://127.0.0.1:1', 'lmstudio', 'm', 65_536))).toBeNull();
    // A copy made by the fix is not copied again.
    expect(contextFixOffer(target('http://127.0.0.1:1', 'ollama', 'qwen3-ctx32k:8b', 8192))).toBeNull();
    const online = target('http://127.0.0.1:1', 'ollama', 'qwen3:8b', 4096);
    expect(contextFixOffer({ ...online, provider: { ...online.provider, local: false } })).toBeNull();
  });

  it('wording stays plain: no jargon in what the button and its note say', () => {
    for (const kind of ['ollama', 'lmstudio'] as const) {
      const offer = contextFixOffer(target('http://127.0.0.1:1', kind, 'm:1', 4096));
      expect(`${offer?.label ?? ''} ${offer?.note ?? ''}`).not.toMatch(/token|context|num_ctx|endpoint|VRAM|\bAPI\b/i);
    }
  });

  it('names the copy after the model', () => {
    expect(ollamaVariantName('qwen3:8b')).toBe('qwen3-ctx32k:8b');
    expect(ollamaVariantName('qwen3')).toBe('qwen3-ctx32k:latest');
    expect(ollamaVariantName('hf.co/org/model:Q4_K_M')).toBe('hf.co/org/model-ctx32k:Q4_K_M');
    expect(ollamaVariantName('registry:5000/org/model')).toBe('registry:5000/org/model-ctx32k:latest');
  });

  it('reads num_ctx from the parameters text of the show call', () => {
    expect(numCtxOf({ parameters: 'temperature                    0.7\nnum_ctx                        32768\nstop "x"' })).toBe(32768);
    expect(numCtxOf({ parameters: 'temperature 0.7' })).toBeUndefined();
    expect(numCtxOf({})).toBeUndefined();
    expect(numCtxOf(null)).toBeUndefined();
  });
});

describe('the one-tap context fix: Ollama (mock server)', () => {
  it('makes a copy with a larger context through the create call, confirms it through the show call, and names the model to switch to', async () => {
    const ollama = await started(startMockOllama({ models: ['qwen3:8b'], loaded: [{ name: 'qwen3:8b', contextLength: 4096 }] }));
    const result = await applyContextFix(target(ollama.rootUrl, 'ollama', 'qwen3:8b', 4096), signal());
    expect(result).toMatchObject({ ok: true, newModel: 'local/qwen3-ctx32k:8b' });
    expect(result.message).toMatch(/more memory/);
    expect(ollama.posts).toEqual([
      { method: 'POST', path: '/api/show', body: { model: 'qwen3:8b' } },
      { method: 'POST', path: '/api/create', body: { model: 'qwen3-ctx32k:8b', from: 'qwen3:8b', parameters: { num_ctx: 32_768 }, stream: false } },
      { method: 'POST', path: '/api/show', body: { model: 'qwen3-ctx32k:8b' } },
    ]);
    expect(ollama.installed()).toEqual(['qwen3:8b', 'qwen3-ctx32k:8b']);
    // Detection now lists the copy, so the page can switch the role to it.
    const detected = await probeOllama(ollama.rootUrl, { fetch, timeoutMs: 2000 } as never);
    expect(detected?.models.map((m) => m.id)).toContain('qwen3-ctx32k:8b');
  });

  it('asks for no more than the model itself can hold, and refuses when that is no gain', async () => {
    const small = await started(startMockOllama({ models: ['tiny:1b'], maxContext: 16_384 }));
    expect(await applyContextFix(target(small.rootUrl, 'ollama', 'tiny:1b', 4096), signal())).toMatchObject({ ok: true });
    expect(small.posts[1]?.body).toMatchObject({ parameters: { num_ctx: 16_384 } });

    const full = await started(startMockOllama({ models: ['tiny:1b'], maxContext: 4096 }));
    const result = await applyContextFix(target(full.rootUrl, 'ollama', 'tiny:1b', 4096), signal());
    expect(result).toMatchObject({ ok: false });
    expect(result.message).toMatch(/Nothing was changed/);
    expect(full.posts.map((p) => p.path)).toEqual(['/api/show']);
  });

  it('believes the fix only when the server shows the setting on the copy, and removes a copy without it', async () => {
    const ollama = await started(startMockOllama({ models: ['qwen3:8b'], create: 'ignore-parameters' }));
    const result = await applyContextFix(target(ollama.rootUrl, 'ollama', 'qwen3:8b', 4096), signal());
    expect(result.ok).toBe(false);
    expect(result.newModel).toBeUndefined();
    expect(result.message).toMatch(/nothing was changed/);
    expect(ollama.posts.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/delete', body: { model: 'qwen3-ctx32k:8b' } });
    expect(ollama.installed()).toEqual(['qwen3:8b']);
  });

  it('says so, and changes nothing, when Ollama is too old to make the copy or does not know the model', async () => {
    const old = await started(startMockOllama({ models: ['qwen3:8b'], create: 'reject' }));
    const refused = await applyContextFix(target(old.rootUrl, 'ollama', 'qwen3:8b', 4096), signal());
    expect(refused).toMatchObject({ ok: false });
    expect(refused.message).toMatch(/written fix/);
    expect(old.installed()).toEqual(['qwen3:8b']);

    const gone = await applyContextFix(target(old.rootUrl, 'ollama', 'missing:1b', 4096), signal());
    expect(gone).toMatchObject({ ok: false });
    expect(gone.message).not.toMatch(/404|not found/);
  });

  it('sends the saved key when the server has one, and never rejects when the server is not there', async () => {
    const seen: (string | null)[] = [];
    const ollama = await started(startMockOllama({ models: ['qwen3:8b'] }));
    const spy: typeof fetch = (input, init) => {
      seen.push(new Headers(init?.headers).get('authorization'));
      return fetch(input, init);
    };
    await applyContextFix(target(ollama.rootUrl, 'ollama', 'qwen3:8b', 4096, { apiKey: 'test-key-not-real', fetch: spy }), signal());
    expect(new Set(seen)).toEqual(new Set(['Bearer test-key-not-real']));

    // Port 9 (discard) on this machine: nothing listens there.
    const down = await applyContextFix(target('http://127.0.0.1:9', 'ollama', 'qwen3:8b', 4096), signal());
    expect(down).toMatchObject({ ok: false });
    expect(down.message).toMatch(/did not answer/);
  });
});

describe('the one-tap context fix: LM Studio (mock server)', () => {
  it('unloads what is loaded, loads the model again with a larger context, and confirms it from the answer', async () => {
    const lms = await started(startMockLmStudio({ models: [{ key: 'qwen/qwen3-14b', loadedContexts: [4096] }] }));
    const result = await applyContextFix(target(lms.rootUrl, 'lmstudio', 'qwen/qwen3-14b', 4096), signal());
    expect(result.ok).toBe(true);
    // The same model, loaded differently: there is nothing to switch to.
    expect(result.newModel).toBeUndefined();
    expect(lms.posts).toEqual([
      { path: '/api/v1/models/unload', body: { instance_id: 'qwen/qwen3-14b' } },
      { path: '/api/v1/models/load', body: { model: 'qwen/qwen3-14b', context_length: 32_768, echo_load_config: true } },
    ]);
    expect(lms.models()[0]?.loadedContexts).toEqual([32_768]);
  });

  it('loads a model that was not loaded at all, capped at what the model can hold', async () => {
    const lms = await started(startMockLmStudio({ models: [{ key: 'small/model', maxContext: 8192 }] }));
    expect((await applyContextFix(target(lms.rootUrl, 'lmstudio', 'small/model'), signal())).ok).toBe(true);
    expect(lms.posts).toEqual([{ path: '/api/v1/models/load', body: { model: 'small/model', context_length: 8192, echo_load_config: true } }]);
  });

  it('puts the model back as it was when the larger load fails, and says so', async () => {
    const lms = await started(startMockLmStudio({ models: [{ key: 'qwen/qwen3-14b', loadedContexts: [4096] }], loadLimit: 8192 }));
    const result = await applyContextFix(target(lms.rootUrl, 'lmstudio', 'qwen/qwen3-14b', 4096), signal());
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/loaded as it was before/);
    expect(result.message).not.toMatch(/insufficient memory|500/);
    expect(lms.models()[0]?.loadedContexts).toEqual([4096]);
  });

  it('changes nothing on an LM Studio without the newer interface, or when the model is already as large as it goes', async () => {
    const old = await started(startMockLmStudio({ models: [{ key: 'qwen/qwen3-14b', loadedContexts: [4096] }], api: 'v0' }));
    const refused = await applyContextFix(target(old.rootUrl, 'lmstudio', 'qwen/qwen3-14b', 4096), signal());
    expect(refused).toMatchObject({ ok: false });
    expect(refused.message).toMatch(/Update LM Studio/);
    expect(old.posts).toEqual([]);

    const full = await started(startMockLmStudio({ models: [{ key: 'small/model', loadedContexts: [4096], maxContext: 4096 }] }));
    expect(await applyContextFix(target(full.rootUrl, 'lmstudio', 'small/model', 2048), signal())).toMatchObject({ ok: false });
    expect(full.posts).toEqual([]);
  });
});

describe('the one-tap context fix: servers with no such fix', () => {
  it('touches nothing on llama-server and says where the fix is', async () => {
    const llama = await started(startMockLlamaCpp({ nCtx: 4096 }));
    const result = await applyContextFix(target(llama.rootUrl, 'llamacpp', 'qwen3-14b-q4_k_m.gguf', 4096), signal());
    expect(result).toMatchObject({ ok: false });
    expect(result.message).toMatch(/written fix/);
    expect(llama.requests).toEqual([]);
  });
});
