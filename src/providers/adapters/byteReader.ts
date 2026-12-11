/**
 * The chunks of a response body, one by one, for wire formats that are not
 * server-sent events (newline-delimited JSON, the AWS event stream).
 *
 * Every read is raced against the signal. Cancelling the reader usually
 * settles a pending read, but a server that never sends another byte must
 * not be able to keep Stop waiting, so the race does not depend on it. The
 * reader is released whichever way the loop ends.
 */
export async function* readChunks(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array, void, undefined> {
  const reader = body.getReader();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<'aborted'>((resolve) => {
    if (!signal) return;
    onAbort = () => {
      resolve('aborted');
      reader.cancel().catch(() => undefined);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), aborted]);
      if (next === 'aborted' || next.done) return;
      yield next.value;
    }
  } finally {
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => undefined);
  }
}
