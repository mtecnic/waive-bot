import { describe, expect, it } from 'vitest';
import { listMeaningModels } from '../../../src/agent-host/memory/meaningModels';
import { ProviderConfig, Settings } from '../../../src/shared/settings';
import { mockEmbeddings } from '../../fixtures/mockEmbeddings';
import type { MockModel } from '../../fixtures/mockEmbeddings';
import { HOSTED, LOCAL } from './rig';

const list = async (services: { provider: ProviderConfig; models?: MockModel[]; dead?: boolean; key?: string | null }[]): ReturnType<typeof listMeaningModels> => {
  const reached = new Map(services.map(({ provider, models, dead, key = 'k' }) => [provider.id, { mock: mockEmbeddings({ models: models ?? [] }), dead, key }]));
  return listMeaningModels({
    settings: Settings.parse({ providers: services.map((s) => s.provider) }),
    access: (provider) => {
      const at = reached.get(provider.id);
      return Promise.resolve({ apiKey: provider.auth === 'none' ? null : (at?.key ?? null), fetch: at?.dead === true ? () => Promise.reject(new TypeError('fetch failed')) : at!.mock.fetch });
    },
  });
};

describe('the models that can be picked for finding by meaning', () => {
  it('lists those of an Ollama by name or by what Ollama says of them, and leaves the talking ones out', async () => {
    const found = await list([{ provider: LOCAL, models: [{ id: 'nomic-embed-text:latest' }, { id: 'house-model:1b', capabilities: ['embedding'] }, { id: 'qwen3.5:9b', capabilities: ['completion', 'tools'] }, { id: 'old:1b' }] }]);
    expect(found.models.map((m) => m.name)).toEqual(['nomic-embed-text:latest', 'house-model:1b']);
    expect(found.models[0]).toEqual({ ref: 'ollama/nomic-embed-text:latest', name: 'nomic-embed-text:latest', service: 'Ollama', where: 'this-pc', host: '127.0.0.1:11434' });
    expect(found).toMatchObject({ silent: [], ollamaHere: true });
  });

  it('says of a model an Ollama only hands on that it is on the internet, and where', async () => {
    const found = await list([{ provider: LOCAL, models: [{ id: 'big-embed:cloud', remoteHost: 'https://models.example.com:443' }, { id: 'odd-embed:cloud', remoteHost: '<b>none</b>' }] }]);
    expect(found.models.map(({ where, host, passedOn }) => [where, host, passedOn])).toEqual([
      ['online', 'models.example.com', true],
      ['online', 'ollama.com', true],
    ]);
  });

  it('lists those of a hosted service, and names the service that did not answer', async () => {
    const network = ProviderConfig.parse({ id: 'nas', label: 'The box', adapter: 'openai-chat', baseUrl: 'http://192.168.1.20:1234/v1', auth: 'none', local: true, location: 'this-pc' });
    const found = await list([
      { provider: HOSTED, models: [{ id: 'gpt-5-mini' }, { id: 'text-embedding-3-small' }] },
      { provider: network, models: [{ id: 'text-embedding-nomic-embed-text-v1.5' }] },
      { provider: { ...LOCAL, id: 'gone', label: 'Old Ollama' }, dead: true },
    ]);
    // An address in the network is not this PC, whatever the entry claims: the page asks before it is used.
    expect(found.models.map(({ ref, where }) => [ref, where])).toEqual([
      ['hosted/text-embedding-3-small', 'online'],
      ['nas/text-embedding-nomic-embed-text-v1.5', 'network'],
    ]);
    expect(found).toMatchObject({ silent: ['Old Ollama'], ollamaHere: false });
  });

  it('asks no service that is off, has no key, or speaks neither format', async () => {
    const found = await list([
      { provider: { ...HOSTED, enabled: false }, models: [{ id: 'text-embedding-3-small' }] },
      { provider: { ...HOSTED, id: 'nokey' }, models: [{ id: 'text-embedding-3-small' }], key: null },
      { provider: { ...HOSTED, id: 'other', adapter: 'google-genai' }, models: [{ id: 'gemini-embedding-001' }] },
    ]);
    expect(found).toEqual({ models: [], silent: [], ollamaHere: false });
  });
});
