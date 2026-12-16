import { describe, expect, it } from 'vitest';
import { windowIsShown } from '../../src/main/windowShown';

/** The main process's own look at whether its window is there for somebody to look at. */
const win = (over: Partial<{ destroyed: boolean; visible: boolean; minimized: boolean }> = {}) => ({
  isDestroyed: () => over.destroyed ?? false,
  isVisible: () => over.visible ?? true,
  isMinimized: () => over.minimized ?? false,
});

describe('whether the app\'s window is shown', () => {
  it('a window that exists, is visible and is not minimised is shown', () => {
    expect(windowIsShown(win())).toBe(true);
  });

  it.each([
    ['no window at all (started in the notification area, or closed for good)', null],
    ['nothing to ask', undefined],
    ['a window that was destroyed', win({ destroyed: true })],
    ['a window closed to the notification area (hidden)', win({ visible: false })],
    ['a minimised window, which Windows still reports as visible', win({ visible: true, minimized: true })],
  ])('%s is not shown', (_what, window) => {
    expect(windowIsShown(window)).toBe(false);
  });

  it('a window that cannot be asked is not shown', () => {
    expect(
      windowIsShown({
        isDestroyed: () => {
          throw new Error('gone');
        },
        isVisible: () => true,
        isMinimized: () => false,
      }),
    ).toBe(false);
  });
});
