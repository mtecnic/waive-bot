import type { MainToHostMessage } from '../shared/ipc';

/**
 * Test builds only (its switch is read in testOverrides.ts and ignored when packaged): a copy
 * of every message the main process sent the agent host, so an end-to-end
 * test can prove that none of them held a secret the credential broker
 * should have kept back. Nothing is written anywhere; the copies live in
 * this process and are read through `globalThis.__waivebotHostTap`, which
 * only a test driving the main process can reach.
 */
export interface HostTap {
  record(message: MainToHostMessage): void;
  /** Which of these texts appeared in any message, as text or inside transferred bytes. */
  found(needles: readonly string[]): string[];
  count(): number;
}

/** Enough for any test run; past it the oldest copies are dropped rather than growing without end. */
const MAX_KEPT_CHARS = 256 * 1024 * 1024;

export function createHostTap(): HostTap {
  const kept: string[] = [];
  let size = 0;
  let count = 0;
  return {
    record(message) {
      let text: string;
      try {
        // Bytes (a brokered answer on its way to the host) are searched as text too.
        text = JSON.stringify(message, (_key, value: unknown) => (value instanceof Uint8Array ? Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('latin1') : value));
      } catch {
        return;
      }
      count += 1;
      kept.push(text);
      size += text.length;
      while (size > MAX_KEPT_CHARS && kept.length > 1) size -= kept.shift()?.length ?? 0;
    },
    found: (needles) => needles.filter((needle) => needle !== '' && kept.some((text) => text.includes(needle))),
    count: () => count,
  };
}
