import { describe, expect, it } from 'vitest';
import { llamaServerArgs, perSlotFromProps, totalContext, usableWindow } from '../../../src/providers/local/managed/args';

const base = { modelPath: '/models/m.gguf', port: 8123, contextTokens: 32_768, parallel: 1, backend: 'cpu' } as const;
const valueOf = (args: string[], flag: string): string | undefined => {
  const at = args.indexOf(flag);
  return at < 0 ? undefined : args[at + 1];
};

describe('llama-server command line', () => {
  it('is always bound to this computer, on the port it is given', () => {
    for (const backend of ['cpu', 'cuda', 'vulkan'] as const) {
      const args = llamaServerArgs({ ...base, backend });
      expect(valueOf(args, '--host')).toBe('127.0.0.1');
      expect(valueOf(args, '--port')).toBe('8123');
      expect(args.filter((arg) => arg === '--host')).toHaveLength(1);
      expect(args).not.toContain('0.0.0.0');
    }
  });

  it('names the model, the window, the slots and the chat-template switch', () => {
    const args = llamaServerArgs({ ...base, parallel: 4 });
    expect(args).toEqual(['--model', '/models/m.gguf', '--host', '127.0.0.1', '--port', '8123', '--ctx-size', '32768', '--parallel', '4', '--jinja']);
  });

  it('sends layers to the graphics card only on a graphics build', () => {
    expect(llamaServerArgs(base)).not.toContain('--n-gpu-layers');
    expect(valueOf(llamaServerArgs({ ...base, backend: 'cuda' }), '--n-gpu-layers')).toBe('99');
    expect(valueOf(llamaServerArgs({ ...base, backend: 'vulkan' }), '--n-gpu-layers')).toBe('99');
    expect(valueOf(llamaServerArgs({ ...base, backend: 'vulkan', gpuLayers: 20 }), '--n-gpu-layers')).toBe('20');
  });

  it('passes a path with spaces as one argument: there is no shell to split it', () => {
    const args = llamaServerArgs({ ...base, modelPath: 'C:\\Users\\A B\\my model.gguf' });
    expect(valueOf(args, '--model')).toBe('C:\\Users\\A B\\my model.gguf');
  });

  it('never has a slot count below one or a fractional figure', () => {
    const args = llamaServerArgs({ ...base, parallel: 0, contextTokens: 16_384.7 });
    expect(valueOf(args, '--parallel')).toBe('1');
    expect(valueOf(args, '--ctx-size')).toBe('16384');
  });
});

describe('P-341: the window of one conversation', () => {
  it('the server is started with the chosen window times the conversations, so each gets what was chosen', () => {
    expect(totalContext(16_384, 1)).toBe(16_384);
    expect(totalContext(16_384, 4)).toBe(65_536);
    expect(usableWindow(totalContext(16_384, 4), 4)).toBe(16_384);
    expect(totalContext(16_384, 0)).toBe(16_384);
  });

  it('is the loaded window divided over the slots, not a flat cap', () => {
    expect(usableWindow(32_768, 4)).toBe(8192);
    expect(usableWindow(16_384, 1)).toBe(16_384);
    expect(usableWindow(10_000, 3)).toBe(3333);
    // The case from the field: a large box is not held to a quarter of what it loaded.
    expect(usableWindow(262_144, 1)).toBe(262_144);
    expect(usableWindow(262_144, 2)).toBe(131_072);
    expect(usableWindow(16_384, 0)).toBe(16_384);
  });

  it('reads the per-conversation figure the runner reports', () => {
    expect(perSlotFromProps({ default_generation_settings: { n_ctx: 8192 }, total_slots: 4 }, 4)).toEqual({ perSlot: 8192, loaded: 32_768 });
    // The runner's own slot count wins over the one that was asked for.
    expect(perSlotFromProps({ default_generation_settings: { n_ctx: 8192 }, total_slots: 2 }, 4)).toEqual({ perSlot: 8192, loaded: 16_384 });
    expect(perSlotFromProps({ default_generation_settings: { n_ctx: 16_384 } }, 1)).toEqual({ perSlot: 16_384, loaded: 16_384 });
  });

  it('divides a whole-window figure from an older runner', () => {
    expect(perSlotFromProps({ n_ctx: 32_768 }, 4)).toEqual({ perSlot: 8192, loaded: 32_768 });
  });

  it('gives nothing when the runner names no window: never a guess', () => {
    for (const props of [undefined, null, 'text', {}, { default_generation_settings: {} }, { default_generation_settings: { n_ctx: 0 } }, { n_ctx: '4096' }, { default_generation_settings: { n_ctx: -1 } }]) {
      expect(perSlotFromProps(props, 2)).toBeUndefined();
    }
  });
});
