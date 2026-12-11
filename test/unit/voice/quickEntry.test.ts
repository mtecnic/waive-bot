import { describe, expect, it } from 'vitest';
import { QUICK_ENTRY_MAX_CHARS, createQuickEntry, quickEntryTaken } from '../../../src/main/quickEntry';
import type { QuickEntrySeam } from '../../../src/main/quickEntry';
import { Settings } from '../../../src/shared/settings';

interface FakeSeam extends QuickEntrySeam {
  held: Map<string, () => void>;
  calls: string[];
  taken: Set<string>;
  /** Answers the open entry box. */
  answer(text: string | null): void;
  prompts: number;
}

function fakeSeam(): FakeSeam {
  const held = new Map<string, () => void>();
  const calls: string[] = [];
  const taken = new Set<string>();
  let settle: ((text: string | null) => void) | null = null;
  const seam: FakeSeam = {
    held,
    calls,
    taken,
    prompts: 0,
    register: (accelerator, onPress) => {
      calls.push(`register ${accelerator}`);
      if (taken.has(accelerator)) return false;
      held.set(accelerator, onPress);
      return true;
    },
    unregister: (accelerator) => {
      calls.push(`unregister ${accelerator}`);
      held.delete(accelerator);
    },
    prompt: () => {
      seam.prompts += 1;
      return new Promise<string | null>((resolve) => {
        settle = resolve;
      });
    },
    closePrompt: () => {
      calls.push('closePrompt');
      const done = settle;
      settle = null;
      done?.(null);
    },
    answer: (text) => {
      const done = settle;
      settle = null;
      done?.(text);
    },
  };
  return seam;
}

function rig(initial: { enabled: boolean; accelerator?: string }) {
  let settings = Settings.parse({ voice: { quickEntry: initial } });
  const seam = fakeSeam();
  const delivered: string[] = [];
  const logs: string[] = [];
  const quick = createQuickEntry({ settings: () => settings, seam, deliver: (text) => delivered.push(text), log: (message) => logs.push(message) });
  return {
    quick,
    seam,
    delivered,
    logs,
    set: (next: { enabled: boolean; accelerator?: string }) => {
      settings = Settings.parse({ voice: { quickEntry: next } });
      quick.sync();
    },
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('quick entry (S11)', () => {
  it('holds no system-wide key while the setting is off, which is the default', () => {
    const r = rig({ enabled: false });
    r.quick.sync();
    expect(r.seam.calls).toEqual([]);
    expect(Settings.parse({}).voice.quickEntry.enabled).toBe(false);
  });

  it('registers the key when switched on, once, and lets go of it when switched off', () => {
    const r = rig({ enabled: false });
    r.set({ enabled: true });
    r.quick.sync();
    r.quick.sync();
    expect(r.seam.calls).toEqual(['register Alt+Space']);
    r.set({ enabled: false });
    expect(r.seam.calls).toEqual(['register Alt+Space', 'unregister Alt+Space']);
    expect(r.seam.held.size).toBe(0);
  });

  it('a changed shortcut releases the old one before taking the new one', () => {
    const r = rig({ enabled: true });
    r.quick.sync();
    r.set({ enabled: true, accelerator: 'Control+Shift+K' });
    expect(r.seam.calls).toEqual(['register Alt+Space', 'unregister Alt+Space', 'register Control+Shift+K']);
    expect([...r.seam.held.keys()]).toEqual(['Control+Shift+K']);
  });

  it('says plainly when another program has the key, and recovers when it is free again', () => {
    const r = rig({ enabled: true });
    r.seam.taken.add('Alt+Space');
    r.quick.sync();
    expect(r.quick.problem()).toBe(quickEntryTaken('Alt+Space'));
    expect(r.quick.problem()).toMatch(/already used by another program/);
    expect(r.seam.calls).not.toContain('unregister Alt+Space');
    r.seam.taken.clear();
    r.quick.sync();
    expect(r.quick.problem()).toBeUndefined();
    expect(r.seam.held.has('Alt+Space')).toBe(true);
    // Switching it off also clears an old complaint.
    r.seam.taken.add('Alt+Space');
    r.set({ enabled: false });
    r.set({ enabled: true });
    expect(r.quick.problem()).toBeDefined();
    r.set({ enabled: false });
    expect(r.quick.problem()).toBeUndefined();
  });

  it('a press opens the box; what is typed is delivered to the message box, trimmed and bounded', async () => {
    const r = rig({ enabled: true });
    r.quick.sync();
    r.seam.held.get('Alt+Space')?.();
    expect(r.seam.prompts).toBe(1);
    r.seam.answer(`  order more flour ${'x'.repeat(QUICK_ENTRY_MAX_CHARS)}  `);
    await tick();
    expect(r.delivered).toHaveLength(1);
    expect(r.delivered[0]?.startsWith('order more flour')).toBe(true);
    expect(r.delivered[0]?.length).toBe(QUICK_ENTRY_MAX_CHARS);
  });

  it('a dismissed or empty box delivers nothing', async () => {
    const r = rig({ enabled: true });
    r.quick.sync();
    const press = r.seam.held.get('Alt+Space');
    press?.();
    r.seam.answer(null);
    await tick();
    press?.();
    r.seam.answer('   ');
    await tick();
    expect(r.delivered).toEqual([]);
    expect(r.seam.prompts).toBe(2);
  });

  it('a second press while the box is open closes it instead of opening another', async () => {
    const r = rig({ enabled: true });
    r.quick.sync();
    const press = r.seam.held.get('Alt+Space');
    press?.();
    press?.();
    await tick();
    expect(r.seam.prompts).toBe(1);
    expect(r.seam.calls).toContain('closePrompt');
    expect(r.delivered).toEqual([]);
    press?.();
    expect(r.seam.prompts).toBe(2);
  });

  it('switching it off closes an open box, and a late press does nothing', async () => {
    const r = rig({ enabled: true });
    r.quick.sync();
    const press = r.seam.held.get('Alt+Space');
    press?.();
    r.set({ enabled: false });
    await tick();
    expect(r.seam.calls).toContain('closePrompt');
    press?.();
    expect(r.seam.prompts).toBe(1);
    expect(r.delivered).toEqual([]);
  });

  it('quitting releases the key, closes the box and ignores anything typed after', async () => {
    const r = rig({ enabled: true });
    r.quick.sync();
    const press = r.seam.held.get('Alt+Space');
    press?.();
    r.quick.dispose();
    r.seam.answer('too late');
    await tick();
    expect(r.seam.calls).toEqual(['register Alt+Space', 'unregister Alt+Space', 'closePrompt']);
    expect(r.delivered).toEqual([]);
    r.quick.sync();
    press?.();
    expect(r.seam.calls).toHaveLength(3);
  });

  it('the only thing it can do with text is hand it to the message box', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('../../../src/main/quickEntry.ts', import.meta.url), 'utf8');
    // No way from here to a bot, an approval or a secret: the file imports Electron and the settings type, nothing else.
    const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(imports).toEqual(['electron', '../shared/settings']);
    // The entry window runs no script and has no bridge to the app.
    expect(source).toContain('javascript: false');
    expect(source).not.toMatch(/preload\s*:/);
  });
});
