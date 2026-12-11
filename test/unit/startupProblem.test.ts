import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, on: vi.fn() }, BrowserWindow: class {}, session: {} }));

describe('startup problems shown instead of an empty window', () => {
  it('keeps each problem to one bounded line', async () => {
    const { startupProblemLine } = await import('../../src/main/window');
    expect(startupProblemLine('Error on the page', 'a\n  b\tc ')).toBe('Error on the page: a b c');
    expect(startupProblemLine('x', 'y'.repeat(5000)).length).toBe(603);
  });
});
