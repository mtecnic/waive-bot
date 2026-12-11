import { describe, expect, it, vi } from 'vitest';
import { Settings } from '../../src/shared/settings';

vi.mock('../../src/providers/adapters/openaiChat', () => ({ openaiChatAdapter: {} }));
vi.mock('../../src/providers/adapters/anthropicMessages', () => ({ anthropicMessagesAdapter: {} }));

const { roleReadiness } = await import('../../src/providers/readiness');

function settings(roles: Record<string, string>): Settings {
  return Settings.parse({
    providers: [
      { id: 'local', label: 'Local', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', local: true },
      { id: 'gone', label: 'Gone', adapter: 'openai-chat', baseUrl: 'https://example.com/v1', auth: 'bearer', local: false, enabled: false },
    ],
    roles,
  });
}

describe('readiness line per model role (P-044)', () => {
  it('says which model each role resolves to and whether it answers', async () => {
    const asked: string[] = [];
    const lines = await roleReadiness(settings({ main: 'local/big', fast: 'local/small' }), (ref) => {
      asked.push(ref);
      return Promise.resolve(ref === 'local/big' ? { reachable: true, detail: 'Answering.' } : { reachable: false, detail: 'Not loaded.' });
    });
    expect(lines).toEqual([
      { role: 'main', ref: 'local/big', resolvedFrom: 'role', reachable: true, detail: 'Answering.' },
      { role: 'planner', ref: 'local/big', resolvedFrom: 'main', reachable: true, detail: 'Answering.' },
      { role: 'fast', ref: 'local/small', resolvedFrom: 'role', reachable: false, detail: 'Not loaded.' },
      { role: 'vision', ref: 'local/big', resolvedFrom: 'main', reachable: true, detail: 'Answering.' },
    ]);
    // Roles that share a model are checked once.
    expect(asked.sort()).toEqual(['local/big', 'local/small']);
  });

  it('reports a role with nothing to fall back on, without checking anything', async () => {
    let calls = 0;
    const lines = await roleReadiness(settings({ fast: 'local/small' }), () => {
      calls += 1;
      return Promise.resolve({ reachable: true, detail: 'ok' });
    });
    expect(lines.find((l) => l.role === 'main')).toEqual({ role: 'main', resolvedFrom: 'none', detail: 'No model has been chosen.' });
    expect(lines.find((l) => l.role === 'vision')?.resolvedFrom).toBe('none');
    expect(lines.find((l) => l.role === 'fast')).toMatchObject({ resolvedFrom: 'role', reachable: true });
    expect(calls).toBe(1);
  });

  it('says so when the provider of a model was removed or switched off, and never rejects', async () => {
    const lines = await roleReadiness(settings({ main: 'gone/model', fast: 'local/small', vision: 'nowhere/x' }), () => Promise.reject(new Error('boom')));
    expect(lines.find((l) => l.role === 'main')).toMatchObject({ reachable: false, detail: 'The provider of this model was removed or switched off.' });
    expect(lines.find((l) => l.role === 'vision')).toMatchObject({ reachable: false });
    expect(lines.find((l) => l.role === 'fast')).toMatchObject({ reachable: false, detail: 'The check could not be run.' });
  });
});
