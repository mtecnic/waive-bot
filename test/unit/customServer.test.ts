import { describe, expect, it } from 'vitest';
import { secretBinding } from '../../src/main/secretBinding';
import { openaiChatAdapter } from '../../src/providers/adapters/openaiChat';
import { providerAuthHeaders } from '../../src/providers/authHeaders';
import type { AdapterContext } from '../../src/providers/types';
import { CUSTOM_SERVER_COPY, customBaseUrl, customServerDraft, customServerProblem, EMPTY_CUSTOM_SERVER } from '../../src/renderer/src/features/onboarding/customServer';
import type { CustomServerInput } from '../../src/renderer/src/features/onboarding/customServer';
import { transition } from '../../src/renderer/src/features/onboarding/guideMachine';
import type { GuideContext, GuideEvent, GuideState, Transition } from '../../src/renderer/src/features/onboarding/guideMachine';
import { providerFromDraft } from '../../src/renderer/src/features/settings/presets';
import { authHeaderOf, migrateSettings, ProviderConfig, Settings, SETTINGS_VERSION, usableAuthHeader } from '../../src/shared/settings';

/**
 * "Another server": any OpenAI-compatible server, with its address and one
 * of three ways of signing in (no key, a key sent the usual way, a key in a
 * header the owner names). Settings version 8 is what added the third.
 */

const input = (over: Partial<CustomServerInput> = {}): CustomServerInput => ({ ...EMPTY_CUSTOM_SERVER, baseUrl: 'https://models.example.test/v1', ...over });

describe('settings version 8: a key sent in a header the owner names', () => {
  it('a version 7 file becomes version 8 with every provider as it was', () => {
    const v7 = {
      version: 7,
      providers: [{ id: 'openai', label: 'OpenAI', adapter: 'openai-chat', baseUrl: 'https://api.openai.com/v1', auth: 'bearer', local: false, preset: 'openai' }],
      roles: { main: 'openai/gpt-x' },
      onboarding: { status: 'done' },
    };
    const migrated = migrateSettings(v7) as { version: number; providers: unknown[] };
    expect(migrated.version).toBe(8);
    expect(migrated.providers).toEqual(v7.providers);
    const s = Settings.parse(v7);
    expect(SETTINGS_VERSION).toBe(8);
    expect(s.version).toBe(8);
    expect(s.providers[0]).toMatchObject({ id: 'openai', auth: 'bearer' });
    expect(s.providers[0]?.authHeader).toBeUndefined();
    expect(s.roles.main).toBe('openai/gpt-x');
    // Idempotent, and a file from a newer build is left for the schema to refuse.
    expect(migrateSettings(migrated)).toEqual(migrated);
    expect(Settings.safeParse({ version: 9 }).success).toBe(false);
  });

  it('accepts a provider with a named header, and names what cannot be one', () => {
    const provider = ProviderConfig.parse({ id: 'gateway', label: 'Gateway', adapter: 'openai-chat', baseUrl: 'https://models.example.test/v1', auth: 'custom-header', authHeader: 'api-key', local: false });
    expect(authHeaderOf(provider)).toBe('api-key');
    for (const name of ['api-key', 'X-Token', 'Authorization', 'Ocp-Apim-Subscription-Key']) expect(usableAuthHeader(name), name).toBe(true);
    for (const name of ['', 'Host', 'content-length', 'Content-Type', 'Cookie', 'Transfer-Encoding', 'Proxy-Authorization', 'Sec-Fetch-Site', 'two words', 'x:y', 'x\r\nInjected', '1starts-with-digit', 'a'.repeat(65)]) {
      expect(usableAuthHeader(name), JSON.stringify(name)).toBe(false);
    }
    expect(ProviderConfig.safeParse({ ...provider, authHeader: 'bad header' }).success).toBe(false);
    // The header only means something for this way of signing in; a provider that names none usable has none.
    expect(authHeaderOf({ auth: 'bearer', authHeader: 'api-key' })).toBeNull();
    expect(authHeaderOf({ auth: 'custom-header' })).toBeNull();
    expect(authHeaderOf({ auth: 'custom-header', authHeader: 'Host' })).toBeNull();
  });
});

describe('where the key goes on the wire', () => {
  it('none, the usual way, x-api-key, and the named header: the key as it is, in that one place', () => {
    expect(providerAuthHeaders({ auth: 'none' }, 'k')).toEqual({});
    expect(providerAuthHeaders({ auth: 'bearer' }, 'k-123')).toEqual({ Authorization: 'Bearer k-123' });
    expect(providerAuthHeaders({ auth: 'x-api-key' }, 'k-123')).toEqual({ 'x-api-key': 'k-123' });
    expect(providerAuthHeaders({ auth: 'custom-header', authHeader: 'api-key' }, 'k-123')).toEqual({ 'api-key': 'k-123' });
    // No key, no header; no usable header name, no guess; a key that is not one line is never sent.
    expect(providerAuthHeaders({ auth: 'bearer' }, null)).toEqual({});
    expect(providerAuthHeaders({ auth: 'custom-header', authHeader: 'api-key' }, '')).toEqual({});
    expect(providerAuthHeaders({ auth: 'custom-header' }, 'k')).toEqual({});
    expect(providerAuthHeaders({ auth: 'custom-header', authHeader: 'Host' }, 'k')).toEqual({});
    expect(providerAuthHeaders({ auth: 'bearer' }, 'k\r\nX-Injected: 1')).toEqual({});
  });

  it('the chat adapter sends the key in the named header when it lists models and when it chats, and nowhere else', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const config = ProviderConfig.parse({ id: 'gateway', label: 'Gateway', adapter: 'openai-chat', baseUrl: 'https://models.example.test/v1', auth: 'custom-header', authHeader: 'X-Gateway-Key', local: false });
    const ctx: AdapterContext = {
      config,
      apiKey: 'gw-secret-0001',
      fetch: ((url: string | URL, init?: RequestInit) => {
        seen.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
        return Promise.resolve(new Response(JSON.stringify({ data: [{ id: 'model-a' }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }) as typeof fetch,
    };
    const models = await openaiChatAdapter.listModels(ctx);
    expect(models.map((model) => model.id)).toEqual(['model-a']);
    for await (const _event of openaiChatAdapter.stream(ctx, { model: 'model-a', messages: [{ role: 'user', content: 'hi' }] }, new AbortController().signal)) {
      /* The answer is not a stream; only the request matters here. */
    }
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const request of seen) {
      expect(request.url.startsWith('https://models.example.test/v1/')).toBe(true);
      expect(request.headers['x-gateway-key']).toBe('gw-secret-0001');
      expect(request.headers.authorization).toBeUndefined();
      expect(request.url).not.toContain('gw-secret');
    }
  });

  it('the key is bound to the header as well as to the server: another header, or another server, gets no key', () => {
    const base = { adapter: 'openai-chat' as const, auth: 'custom-header' as const, baseUrl: 'https://models.example.test/v1' };
    const bound = secretBinding({ ...base, authHeader: 'api-key' });
    expect(bound).toBe('openai-chat|custom-header:api-key|https://models.example.test');
    expect(secretBinding({ ...base, authHeader: 'API-Key' })).toBe(bound);
    expect(secretBinding({ ...base, authHeader: 'x-other' })).not.toBe(bound);
    expect(secretBinding({ ...base, baseUrl: 'https://elsewhere.example.test/v1', authHeader: 'api-key' })).not.toBe(bound);
    expect(secretBinding({ ...base, auth: 'bearer' })).not.toBe(bound);
    // No usable header: nowhere to send a key, so none is released.
    expect(secretBinding(base)).toBeNull();
    expect(secretBinding({ ...base, authHeader: 'Host' })).toBeNull();
  });
});

describe('the form: an address, a way of signing in, a key', () => {
  it('takes an address with or without the scheme and the /v1, and refuses what is not one', () => {
    expect(customBaseUrl('https://models.example.test/v1')).toBe('https://models.example.test/v1');
    expect(customBaseUrl('  https://models.example.test/v1/chat/completions ')).toBe('https://models.example.test/v1');
    expect(customBaseUrl('127.0.0.1:8000')).toBe('http://127.0.0.1:8000/v1');
    for (const bad of ['', '   ', 'ftp://models.example.test', 'https://user:pw@models.example.test/v1', 'not a url at all', `https://${'a'.repeat(3000)}.test`]) expect(customBaseUrl(bad), bad.slice(0, 30)).toBeNull();
  });

  it('says in one sentence what is missing, and passes a complete form', () => {
    expect(customServerProblem(input({ baseUrl: '' }), true)).toContain('full address');
    expect(customServerProblem(input(), true)).toBeNull();
    expect(customServerProblem(input({ auth: 'bearer' }), true)).toContain('Enter the key');
    expect(customServerProblem(input({ auth: 'bearer', key: 'sk-1' }), true)).toBeNull();
    expect(customServerProblem(input({ auth: 'custom-header', key: 'k' }), true)).toContain('name of the header');
    expect(customServerProblem(input({ auth: 'custom-header', header: 'Content-Type', key: 'k' }), true)).toContain('cannot be used');
    expect(customServerProblem(input({ auth: 'custom-header', header: 'api-key', key: 'k' }), true)).toBeNull();
    expect(customServerProblem(input({ auth: 'bearer', key: 'two\nlines' }), true)).toContain('one line');
  });

  it('never sends a key in the open to another computer, and needs the secure storage for any key', () => {
    expect(customServerProblem(input({ baseUrl: 'http://models.example.test/v1', auth: 'bearer', key: 'k' }), true)).toBe(CUSTOM_SERVER_COPY.plainHttp);
    // Without a key there is nothing to protect; on this computer nothing leaves it.
    expect(customServerProblem(input({ baseUrl: 'http://models.example.test/v1' }), true)).toBeNull();
    expect(customServerProblem(input({ baseUrl: 'http://127.0.0.1:8000/v1', auth: 'bearer', key: 'k' }), true)).toBeNull();
    expect(customServerProblem(input({ auth: 'bearer', key: 'k' }), false)).toBe(CUSTOM_SERVER_COPY.noVault);
    expect(customServerProblem(input(), false)).toBeNull();
  });

  it('becomes the same kind of provider the full settings form makes, with the header only where it is used', () => {
    const draft = customServerDraft(input({ auth: 'custom-header', header: 'api-key', key: 'k' }));
    if (draft === null) throw new Error('no draft');
    // The key is not part of what is saved as the provider.
    expect(JSON.stringify(draft)).not.toContain('"k"');
    const provider = ProviderConfig.parse(providerFromDraft(draft, []));
    expect(provider).toMatchObject({ id: 'custom', label: 'Server at models.example.test', adapter: 'openai-chat', baseUrl: 'https://models.example.test/v1', auth: 'custom-header', authHeader: 'api-key', local: false, location: 'online', preset: 'custom' });
    const local = ProviderConfig.parse(providerFromDraft(customServerDraft(input({ baseUrl: 'http://127.0.0.1:8000' })) ?? draft, [provider]));
    expect(local).toMatchObject({ id: 'custom-2', auth: 'none', local: true, location: 'this-pc', baseUrl: 'http://127.0.0.1:8000/v1' });
    expect(local.authHeader).toBeUndefined();
    expect(customServerDraft(input({ baseUrl: 'nonsense://' }))).toBeNull();
  });
});

describe('the guide: from "Another server" to a checked model', () => {
  const EMPTY: GuideContext = { settings: Settings.parse({}), runtimes: [] } as unknown as GuideContext;
  const run = (state: GuideState, events: GuideEvent[]): Transition => {
    let current: Transition = { state, effects: [] };
    for (const event of events) current = transition(current.state, event, EMPTY);
    return current;
  };
  const server = input({ auth: 'bearer', key: 'sk-typed' });

  it('opens from the list of services, tests what was entered, and connects the first model the server lists', () => {
    const picked = run({ step: 'online-pick' }, [{ type: 'pick-custom' }]);
    expect(picked.state).toEqual({ step: 'custom-server', phase: 'enter' });
    const testing = run(picked.state, [{ type: 'submit-custom', server }]);
    expect(testing.state).toEqual({ step: 'custom-server', phase: 'testing' });
    expect(testing.effects).toEqual([{ type: 'test-custom', server }]);
    // The key is in the effect that stores it, and not kept in the guide's state.
    expect(JSON.stringify(testing.state)).not.toContain('sk-typed');
    // A second press while the first is being tested does nothing.
    expect(transition(testing.state, { type: 'submit-custom', server }, EMPTY)).toEqual({ state: testing.state, effects: [] });

    const ok = run(testing.state, [{ type: 'key-ok', providerId: 'custom', providerLabel: 'Server at models.example.test', models: [{ id: 'model-a' }, { id: 'model-b' }], location: 'online' }]);
    expect(ok.state).toMatchObject({ step: 'connecting', candidate: { key: 'custom/model-a', providerId: 'custom', location: 'online' } });
    expect(ok.effects).toEqual([{ type: 'use-model', candidate: expect.objectContaining({ modelId: 'model-a' }) as unknown }]);
  });

  it('says why it did not work and lets the owner try again or pick a service from the list', () => {
    const testing: GuideState = { step: 'custom-server', phase: 'testing' };
    for (const reason of ['rejected', 'unreachable', 'no-models', 'not-saved', 'no-vault'] as const) {
      expect(run(testing, [{ type: 'key-failed', reason }]).state).toEqual({ step: 'custom-server', phase: 'failed', reason });
    }
    expect(run(testing, [{ type: 'key-ok', providerId: 'custom', providerLabel: 'x', models: [] }]).state).toEqual({ step: 'custom-server', phase: 'failed', reason: 'no-models' });
    const failed: GuideState = { step: 'custom-server', phase: 'failed', reason: 'rejected' };
    expect(run(failed, [{ type: 'submit-custom', server }]).state).toEqual({ step: 'custom-server', phase: 'testing' });
    expect(run(failed, [{ type: 'online' }]).state).toEqual(failed);
    expect(run(failed, [{ type: 'pick-custom' }]).state).toEqual({ step: 'custom-server', phase: 'enter' });
    expect(run(failed, [{ type: 'skip' }]).state).toEqual({ step: 'skipped' });
    // Not reachable from a step where no service is being chosen.
    expect(run({ step: 'scanning' }, [{ type: 'pick-custom' }]).state).toEqual({ step: 'scanning' });
  });
});
