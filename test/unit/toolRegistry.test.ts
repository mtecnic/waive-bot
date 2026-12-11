import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AnyToolSpec, OfferCtx } from '../../src/agent-host/contracts';
import { notesTool } from '../../src/agent-host/tools/builtin/notes';
import { todoTool } from '../../src/agent-host/tools/builtin/todo';
import { AVAILABILITY_CACHE_MS, AVAILABILITY_GRACE_MS, createToolRegistry } from '../../src/agent-host/tools/registry';
import { defaultBot } from '../../src/shared/bots';
import type { BotDefinition } from '../../src/shared/bots';
import type { RunnerCapabilities } from '../../src/shared/sandbox';
import { NOTHING_CONFIGURED } from '../../src/agent-host/tools/offer';

const CAPABLE: RunnerCapabilities = {
  kind: 'restricted-process',
  available: true,
  fsWriteConfined: false,
  fsReadDenied: false,
  networkOff: false,
  networkAllowlist: false,
  processTreeKill: true,
  verifiedHere: true,
  note: '',
};

function tool(name: string, extra: Partial<AnyToolSpec> = {}): AnyToolSpec {
  return {
    name,
    description: `Does ${name}`,
    category: 'files',
    effect: 'read',
    schema: z.object({ path: z.string().optional() }),
    timeoutMs: 1000,
    maxInputBytes: 1000,
    maxOutputBytes: 1000,
    network: 'none',
    run: () => Promise.resolve({ ok: true, modelText: 'x', summary: 'x' }),
    ...extra,
  };
}

function bot(tools: string[], extra: Partial<BotDefinition> = {}): BotDefinition {
  return { ...defaultBot(), tools, ...extra };
}

function offer(b: BotDefinition, extra: Partial<OfferCtx> = {}): OfferCtx {
  return { bot: b, runKind: 'chat', depth: 0, chatOnly: false, unattended: false, capabilities: CAPABLE, configured: { ...NOTHING_CONFIGURED, memory: true, scheduler: true }, ...extra };
}

describe('tool registry: explicit registration (P-159, X-18)', () => {
  it('holds only what was registered on that instance: nothing is global and nothing registers itself', () => {
    const one = createToolRegistry();
    const two = createToolRegistry();
    expect(one.names()).toEqual([]);
    one.register(tool('alpha'));
    expect(one.names()).toEqual(['alpha']);
    expect(two.names()).toEqual([]);
    expect(two.get('alpha')).toBeUndefined();
    // Importing a tool module registers nothing anywhere.
    expect(todoTool.name).toBe('manage_todos');
    expect(createToolRegistry().names()).toEqual([]);
  });

  it('refuses a second tool under the same name and a name no provider accepts', () => {
    const registry = createToolRegistry();
    registry.register(tool('alpha'));
    expect(() => registry.register(tool('alpha'))).toThrow(/registered twice/);
    expect(() => registry.register(tool('has space'))).toThrow();
    expect(() => registry.register(tool(''))).toThrow();
  });

  it('carries the typed fields the executor relies on, with finite limits, for every tool of this module (P-171)', () => {
    for (const spec of [todoTool, notesTool] as AnyToolSpec[]) {
      expect(spec.description.length).toBeGreaterThan(20);
      expect(['read', 'write']).toContain(spec.effect);
      expect(['none', 'egress']).toContain(spec.network);
      for (const limit of [spec.timeoutMs, spec.maxInputBytes, spec.maxOutputBytes]) {
        expect(Number.isFinite(limit)).toBe(true);
        expect(limit).toBeGreaterThan(0);
      }
    }
  });
});

describe('tool registry: what is offered (P-160, X-26)', () => {
  const registry = createToolRegistry();
  registry.register(tool('alpha'));
  registry.register(tool('beta'));
  registry.register(tool('gamma', { available: () => false }));
  registry.register(tool('endless', { timeoutMs: Number.POSITIVE_INFINITY }));
  registry.register(tool('boundless', { maxOutputBytes: Number.NaN }));
  registry.register(tool('unlimited_in', { maxInputBytes: 0 }));
  registry.register({ ...tool('handlerless'), run: undefined } as unknown as AnyToolSpec);
  const all = registry.names();

  it('offers only tools on the allowlist: an ungranted tool is simply not there', () => {
    expect(registry.offered(offer(bot(['beta']))).map((s) => s.name)).toEqual(['beta']);
    expect(registry.offered(offer(bot([]))).map((s) => s.name)).toEqual([]);
    // A name on the allowlist that nothing implements is never offered.
    expect(registry.definitions(offer(bot(['beta', 'made_up']))).map((d) => d.name)).toEqual(['beta']);
  });

  it('hides a tool that is not configured, has no handler, or has no finite limits', () => {
    expect(registry.offered(offer(bot(all))).map((s) => s.name)).toEqual(['alpha', 'beta']);
  });

  it('gives a chat-only run or bot nothing, whatever the allowlist says', () => {
    expect(registry.offered(offer(bot(all), { chatOnly: true }))).toEqual([]);
    expect(registry.definitions(offer(bot(all, { chatOnly: true })))).toEqual([]);
  });

  it('sends a definition only for a tool with a registered handler and finite caps (P-171)', () => {
    const definitions = registry.definitions(offer(bot(all)));
    expect(definitions.length).toBeGreaterThan(0);
    for (const definition of definitions) {
      const spec = registry.get(definition.name);
      expect(spec, definition.name).toBeDefined();
      expect(typeof spec!.run).toBe('function');
      for (const limit of [spec!.timeoutMs, spec!.maxInputBytes, spec!.maxOutputBytes]) {
        expect(Number.isFinite(limit) && limit > 0, definition.name).toBe(true);
      }
      expect(definition.parameters['type']).toBe('object');
    }
  });

  it('is stable in order and content between steps', () => {
    const b = bot(['beta', 'alpha']);
    const first = registry.definitions(offer(b));
    const second = registry.definitions(offer(b));
    // Registration order, not allowlist order, so every bot sees one ordering.
    expect(first.map((d) => d.name)).toEqual(['alpha', 'beta']);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it('is a pure function of the bot definition and what the run is', () => {
    const a = registry.definitions(offer(bot(['alpha'])));
    registry.definitions(offer(bot(['beta'])));
    registry.definitions(offer(bot(all, { chatOnly: true })));
    // Asking about other bots in between changes nothing for this one, and a changed allowlist is seen at once.
    expect(registry.definitions(offer(bot(['alpha'])))).toEqual(a);
    expect(registry.definitions(offer(bot(['alpha', 'beta']))).map((d) => d.name)).toEqual(['alpha', 'beta']);
    expect(registry.definitions(offer(bot(['alpha']))).map((d) => d.name)).toEqual(['alpha']);
  });
});

describe('tool registry: probe-gated availability (P-161)', () => {
  function setup(): { registry: ReturnType<typeof createToolRegistry>; state: { now: number; up: boolean; asked: number }; names: () => string[] } {
    const state = { now: 1_000_000, up: true, asked: 0 };
    const registry = createToolRegistry({ now: () => state.now });
    registry.register(
      tool('run_command', {
        available: (ctx) => {
          state.asked += 1;
          return ctx.capabilities.available && state.up;
        },
      }),
    );
    const b = bot(['run_command']);
    return { registry, state, names: () => registry.offered(offer(b)).map((s) => s.name) };
  }

  it('reuses an answer for 30 seconds', () => {
    const { state, names } = setup();
    expect(names()).toEqual(['run_command']);
    expect(names()).toEqual(['run_command']);
    expect(state.asked).toBe(1);
    state.now += AVAILABILITY_CACHE_MS - 1;
    names();
    expect(state.asked).toBe(1);
    state.now += 1;
    names();
    expect(state.asked).toBe(2);
  });

  it('keeps a tool that was available through one failed probe, then drops it after the grace window', () => {
    const { state, names } = setup();
    expect(names()).toEqual(['run_command']);
    state.up = false;
    state.now += AVAILABILITY_CACHE_MS;
    // The probe fails now, but the list a conversation was built on does not change under it.
    expect(names()).toEqual(['run_command']);
    state.now += AVAILABILITY_CACHE_MS;
    expect(names()).toEqual([]);
    expect(AVAILABILITY_GRACE_MS).toBe(60_000);
    // Back up: offered again at the next check.
    state.up = true;
    state.now += AVAILABILITY_CACHE_MS;
    expect(names()).toEqual(['run_command']);
  });

  it('gives no grace to a tool that was never available, or to a changed bot', () => {
    const { registry, state, names } = setup();
    state.up = false;
    expect(names()).toEqual([]);
    state.up = true;
    state.now += AVAILABILITY_CACHE_MS;
    expect(names()).toEqual(['run_command']);
    // The grace window smooths over probes only: another bot's definition is judged on its own.
    expect(registry.offered(offer(bot(['run_command'], { id: 'other' }), { capabilities: { ...CAPABLE, available: false } }))).toEqual([]);
  });

  it('treats a check that throws as a check that failed', () => {
    const registry = createToolRegistry();
    registry.register(tool('alpha', { available: () => { throw new Error('probe broke'); } }));
    expect(registry.offered(offer(bot(['alpha'])))).toEqual([]);
  });
});

describe('tool registry: descriptions are behaviour (P-178)', () => {
  it('says so at the top of the file, where a description change will be seen', () => {
    const source = readFileSync(join(__dirname, '../../src/agent-host/tools/registry.ts'), 'utf8');
    const header = source.slice(0, source.indexOf('import '));
    expect(header).toMatch(/DESCRIPTION IS BEHAVIOUR/);
    expect(header).toMatch(/scripted run/);
  });
});

describe('tool registry: tools that come and go with a connector', () => {
  const crm = (op: string, extra: Partial<AnyToolSpec> = {}): AnyToolSpec => tool(`crm__${op}`, { category: 'connector', ...extra });

  it('unregisters a tool so it is no longer offered or found, and ignores a name it never had', () => {
    const registry = createToolRegistry();
    registry.register(tool('read_file'));
    registry.register(crm('list'));
    const b = bot(['read_file', 'crm__list']);
    expect(registry.offered(offer(b)).map((s) => s.name)).toEqual(['read_file', 'crm__list']);
    registry.unregister('crm__list');
    registry.unregister('never_there');
    expect(registry.get('crm__list')).toBeUndefined();
    expect(registry.names()).toEqual(['read_file']);
    // The name stays on the bot's allowlist; nothing implements it, so it is not offered.
    expect(registry.definitions(offer(b)).map((d) => d.name)).toEqual(['read_file']);
    // The name is free again.
    registry.register(crm('list'));
    expect(registry.names()).toEqual(['read_file', 'crm__list']);
  });

  it('replaces a connector\'s tools in one step', () => {
    const registry = createToolRegistry();
    registry.register(tool('read_file'));
    registry.replaceGroup('crm', [crm('list'), crm('update', { effect: 'write' })]);
    registry.replaceGroup('books', [tool('books__query')]);
    expect(registry.names()).toEqual(['read_file', 'crm__list', 'crm__update', 'books__query']);

    const updated = crm('list', { description: 'Lists customers, newest first' });
    registry.replaceGroup('crm', [updated, crm('remove', { effect: 'write' })]);
    expect(registry.names().sort()).toEqual(['books__query', 'crm__list', 'crm__remove', 'read_file']);
    expect(registry.get('crm__list')).toBe(updated);
    expect(registry.get('crm__update')).toBeUndefined();

    // An empty list takes the connector's tools away and touches nothing else.
    registry.replaceGroup('crm', []);
    expect(registry.names()).toEqual(['read_file', 'books__query']);
  });

  it('refuses a list that would take the name of a built-in or of another connector\'s tool, and then changes nothing', () => {
    const registry = createToolRegistry();
    registry.register(tool('read_file'));
    registry.replaceGroup('crm', [crm('list')]);
    registry.replaceGroup('books', [tool('books__query')]);
    const before = registry.names();
    expect(() => registry.replaceGroup('crm', [crm('get'), tool('read_file')])).toThrow('registered twice');
    expect(() => registry.replaceGroup('crm', [crm('get'), tool('books__query')])).toThrow('registered twice');
    expect(() => registry.replaceGroup('crm', [crm('get'), crm('get')])).toThrow('registered twice');
    expect(() => registry.replaceGroup('crm', [tool('not a function name')])).toThrow('not usable');
    expect(registry.names()).toEqual(before);
    expect(registry.get('crm__list')).toBeDefined();
    // A built-in is never part of a group: replacing a group cannot remove it.
    registry.replaceGroup('read_file', []);
    expect(registry.get('read_file')).toBeDefined();
  });

  it('forgets what it learned about a removed tool\'s availability', () => {
    let at = 0;
    let up = true;
    const registry = createToolRegistry({ now: () => at });
    registry.replaceGroup('crm', [crm('list', { available: () => up })]);
    const b = bot(['crm__list']);
    expect(registry.offered(offer(b))).toHaveLength(1);
    // Replaced by a tool of the same name that is not available: the old answer and its grace period do not carry over.
    up = false;
    registry.replaceGroup('crm', [crm('list', { available: () => up })]);
    at += 1;
    expect(registry.offered(offer(b))).toEqual([]);
  });

  it('sees a change to a bot\'s mail access or connectors at once, not after the availability cache runs out', () => {
    const registry = createToolRegistry({ now: () => 0 });
    registry.register(tool('mail_search', { category: 'mail', available: (ctx) => ctx.configured.mail.read }));
    const b = bot(['mail_search']);
    const none = offer(b);
    expect(registry.offered(none)).toEqual([]);
    const granted = offer(b, { configured: { ...none.configured, mail: { ...none.configured.mail, read: true } } });
    expect(registry.offered(granted).map((s) => s.name)).toEqual(['mail_search']);
  });
});
