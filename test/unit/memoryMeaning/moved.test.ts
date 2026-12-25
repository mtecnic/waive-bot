import { describe, expect, it } from 'vitest';
import { keepMeaningWhereChosen, meaningEnded } from '../../../src/shared/meaning';
import { Settings } from '../../../src/shared/settings';

// The owner said yes to one service at one address. What a save of the settings leaves of that yes.

const HERE = { id: 'ollama', label: 'Ollama', adapter: 'ollama-chat', baseUrl: 'http://127.0.0.1:11434', auth: 'none', local: true };
const THERE = { id: 'hosted', label: 'Hosted AI', adapter: 'openai-chat', baseUrl: 'https://api.example.com/v1', auth: 'bearer', local: false };
const make = (memory: string | undefined, ...providers: Record<string, unknown>[]): Settings => Settings.parse({ providers, roles: { main: 'hosted/chat', ...(memory !== undefined ? { memory } : {}) } });
const [LOCAL, ONLINE] = ['ollama/embed', 'hosted/embed'];
const left = (before: Settings, after: Settings): string | undefined => keepMeaningWhereChosen(before, after).roles.memory;

describe('what a save leaves of the model for finding by meaning', () => {
  it.each<[string, string, Record<string, unknown>, Record<string, unknown>]>([
    ['another host', ONLINE, THERE, { baseUrl: 'https://api.other.example/v1' }],
    ['another port', LOCAL, HERE, { baseUrl: 'http://127.0.0.1:11435' }],
    ['another path at the same host', ONLINE, THERE, { baseUrl: 'https://api.example.com/tenant/v1' }],
    ['a path that differs only in its letters', ONLINE, { ...THERE, baseUrl: 'https://api.example.com/A/v1' }, { baseUrl: 'https://api.example.com/a/v1' }],
    ['no encryption any more', ONLINE, THERE, { baseUrl: 'http://api.example.com/v1' }],
    ['not on this PC any more, by its address', LOCAL, HERE, { baseUrl: 'http://192.168.1.20:11434' }],
    ['not on this PC any more, by what is said of it', LOCAL, HERE, { location: 'online' }],
    ['another kind, which is asked another way', LOCAL, HERE, { adapter: 'openai-chat' }],
    ['another kind, which cannot do it', ONLINE, THERE, { adapter: 'anthropic-messages' }],
    ['another preset, which is asked another way', ONLINE, THERE, { preset: 'ollama' }],
  ])('ends with %s', (_name, memory, provider, change) => {
    const before = make(memory, provider);
    const after = make(memory, { ...provider, ...change });
    expect(left(before, after)).toBeUndefined();
    expect(meaningEnded(before, after)).toEqual({ service: provider['label'], why: 'moved' });
    // Nothing else is touched.
    expect(keepMeaningWhereChosen(before, after)).toEqual(make(undefined, { ...provider, ...change }));
  });

  it.each<[string, Record<string, unknown>]>([
    ['the label', { label: 'My AI' }],
    ['the way the key is sent', { auth: 'x-api-key' }],
    ['further keys', { extraKeyIds: ['second'] }],
    ['the timeouts', { timeouts: { stallMs: 5000 } }],
    ['the switch', { enabled: false }],
    ['a preset or kind that is asked the same way', { preset: 'openai', adapter: 'openai-responses' }],
    ['a slash at the end', { baseUrl: 'https://api.example.com/v1/' }],
    ['the same address without its /v1', { baseUrl: 'https://API.example.com' }],
  ])('stays with a change of %s', (_name, change) => {
    const before = make(ONLINE, THERE);
    const after = make(ONLINE, { ...THERE, ...change });
    expect(keepMeaningWhereChosen(before, after)).toBe(after);
    expect(meaningEnded(before, after)).toBeNull();
  });

  it('stays when another service changes, and when nothing was or is chosen', () => {
    const moved = { ...THERE, baseUrl: 'https://api.other.example/v1' };
    expect(left(make(LOCAL, HERE, THERE), make(LOCAL, HERE, moved))).toBe(LOCAL);
    expect(meaningEnded(make(undefined, THERE), make(undefined, moved))).toBeNull();
    // "Off", picked by the owner, needs no explanation.
    expect(meaningEnded(make(ONLINE, THERE), make(undefined, THERE))).toBeNull();
  });

  it('ends when the service is removed, and when one appears under an id that had none', () => {
    expect(left(make(LOCAL, HERE), make(LOCAL))).toBeUndefined();
    expect(meaningEnded(make(LOCAL, HERE), make(undefined))).toEqual({ service: 'Ollama', why: 'removed' });
    expect(left(make(LOCAL), make(LOCAL, HERE))).toBeUndefined();
  });

  it('leaves a model alone that is chosen in the same save', () => {
    expect(left(make(LOCAL, HERE), make('ollama/other', { ...HERE, baseUrl: 'http://192.168.1.20:11434' }))).toBe('ollama/other');
    expect(left(make(undefined, HERE), make(LOCAL, { ...HERE, baseUrl: 'http://192.168.1.20:11434' }))).toBe(LOCAL);
  });
});
