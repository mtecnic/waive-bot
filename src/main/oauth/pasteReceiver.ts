import type { LoopbackOutcome } from './loopbackServer';

/** Signing in, choosing a company and copying an address takes longer than a click that comes back by itself. */
export const PASTE_TIMEOUT_MS = 10 * 60_000;
/** An address with a one-time code in it is a few hundred characters long. */
const MAX_PASTED_CHARS = 8192;

/** What became of a pasted text: taken as the answer, not the address that was meant, or nobody was waiting for one. */
export type PasteVerdict = 'taken' | 'not-the-address' | 'not-waiting';

export interface PasteReceiver {
  /** The fixed address the sign-in service sends the browser to, exactly as it must be sent both times. */
  readonly redirectUri: string;
  /** Settles once: the first pasted answer, the time limit, or the abort. */
  wait(): Promise<LoopbackOutcome>;
  take(text: string): PasteVerdict;
  /** Safe to call any number of times. */
  close(): Promise<void>;
}

/**
 * The answer in an address the owner copied from their browser, or null when
 * it is some other text. Any page of the site the browser was sent to will
 * do, since that site may move the visitor on to another of its pages. That
 * is no protection and is not meant as one: whether the answer belongs to
 * this sign-in is judged by its `state`, like every other answer.
 */
export function pastedAnswer(text: string, returnTo: string): URLSearchParams | null {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed.length > MAX_PASTED_CHARS) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.origin !== new URL(returnTo).origin || url.username !== '' || url.password !== '') return null;
  const params = url.searchParams;
  // Each of them once: of two values it could not be said which one was checked.
  if (['state', 'code', 'error', 'realmId'].some((name) => params.getAll(name).length > 1)) return null;
  return params.has('state') && (params.has('code') || params.has('error')) ? params : null;
}

/**
 * Stands where `startLoopbackServer` stands, for a sign-in service that sends
 * nobody back to this computer: it opens no port and waits for the owner to
 * paste the address they landed on. One answer, one time limit, one Cancel.
 */
export function startPasteReceiver(options: { returnTo: string; timeoutMs?: number; signal?: AbortSignal }): PasteReceiver {
  let settled = false;
  let settle: (outcome: LoopbackOutcome) => void = () => undefined;
  const outcome = new Promise<LoopbackOutcome>((resolve) => {
    settle = resolve;
  });
  const timer = setTimeout(() => finish({ kind: 'timeout' }), options.timeoutMs ?? PASTE_TIMEOUT_MS);
  timer.unref();
  const onAbort = (): void => finish({ kind: 'aborted' });
  function finish(result: LoopbackOutcome): void {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    settle(result);
  }
  if (options.signal?.aborted === true) finish({ kind: 'aborted' });
  else options.signal?.addEventListener('abort', onAbort, { once: true });

  return {
    redirectUri: options.returnTo,
    wait: () => outcome,
    take(text) {
      if (settled) return 'not-waiting';
      const params = pastedAnswer(text, options.returnTo);
      // Something else that was in the clipboard does not use up the one answer.
      if (params === null) return 'not-the-address';
      finish({ kind: 'callback', params });
      return 'taken';
    },
    close() {
      finish({ kind: 'aborted' });
      return Promise.resolve();
    },
  };
}
