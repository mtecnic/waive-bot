import { useLayoutEffect, useRef, useState } from 'react';
import { RunBadge } from '../features/chat/RunBadge';
import { badgeRun } from '../features/chat/runBadgeText';
import { MetersBar } from '../features/meters/MetersBar';
import { useAppStore } from '../state/appStore';

/**
 * A thin strip above every view: what is running and what it is costing. Takes no room while both are empty.
 *
 * A task ends when it ends, also while the owner is about to click something further down. So the page must not jump
 * then: where the running task had a row of its own (a narrow window, or the detailed meters), that row stays until
 * the owner opens another page.
 */
export function ShellHeader() {
  const strip = useRef<HTMLDivElement>(null);
  const view = useAppStore((s) => s.view);
  const running = useAppStore((s) => badgeRun(s.runs) !== null);
  const [held, setHeld] = useState(0);
  // Measured when it goes, not when it comes: the window may have changed its size since.
  useLayoutEffect(() => {
    if (!running) return;
    const element = strip.current;
    let height = 0;
    const measure = new ResizeObserver(() => {
      if (element !== null) height = element.getBoundingClientRect().height;
    });
    if (element !== null) measure.observe(element);
    return () => {
      measure.disconnect();
      setHeld(height);
    };
  }, [running]);
  useLayoutEffect(() => setHeld(0), [view]);
  return (
    <div ref={strip} className="shell-header" style={!running && held > 0 ? { minHeight: held } : undefined}>
      <RunBadge />
      <MetersBar />
    </div>
  );
}
