export interface LaneCall {
  id: string;
  /** Mutating calls run alone, in issue order. A call to an unknown tool counts as mutating. */
  mutating: boolean;
  /** Calls sharing a key keep their issue order even when otherwise parallel. */
  keys: string[];
}

export interface LaneOptions {
  maxParallel: number;
  /** One call at a time, in written order (models and servers that cannot take parallel results). */
  sequential?: boolean;
  /** Compare path keys without regard to case, as Windows does. Defaults to the platform's rule. */
  caseInsensitive?: boolean;
}

/** Is one key the other, or a path inside it ('d' and 'd/x.md')? Separators are compared as written by the tool. */
function overlapping(a: string, b: string): boolean {
  if (a === b) return true;
  const inside = (inner: string, outer: string): boolean => inner.startsWith(`${outer}/`) || inner.startsWith(`${outer}\\`);
  return inside(a, b) || inside(b, a);
}

/**
 * Groups the calls of one wave into lanes: calls sharing a key, or holding a
 * path and a path inside it, share a lane (union-find). A call with two keys
 * joins both lanes into one.
 */
function lanesOf(wave: { call: LaneCall; index: number; keys: string[] }[]): number[][] {
  const parent = wave.map((_, i) => i);
  const find = (i: number): number => {
    let root = i;
    while (parent[root] !== root) root = parent[root] ?? root;
    parent[i] = root;
    return root;
  };
  const seen: { key: string; at: number }[] = [];
  wave.forEach((entry, i) => {
    for (const key of entry.keys) {
      for (const earlier of seen) {
        if (overlapping(key, earlier.key)) parent[find(i)] = find(earlier.at);
      }
      seen.push({ key, at: i });
    }
  });
  const lanes = new Map<number, number[]>();
  wave.forEach((_, i) => {
    const root = find(i);
    const lane = lanes.get(root);
    if (lane === undefined) lanes.set(root, [i]);
    else lane.push(i);
  });
  return [...lanes.values()];
}

/**
 * Runs the calls of one step: read-only calls together (at most
 * `maxParallel`), mutating calls one at a time, same-key calls in order.
 * Results come back in issue order whatever order they finished in, and one
 * failing call never stops its siblings.
 *
 * A mutating call is a barrier: everything written before it has finished
 * when it starts, and nothing written after it starts until it is done. So a
 * read issued after a write to the same file sees the written file, and a
 * command never races a read the model placed after it.
 */
export async function runInLanes<T>(
  calls: LaneCall[],
  runOne: (call: LaneCall) => Promise<T>,
  options: LaneOptions,
): Promise<PromiseSettledResult<T>[]> {
  const results = new Array<PromiseSettledResult<T>>(calls.length);
  const settle = async (call: LaneCall, index: number): Promise<void> => {
    try {
      // `await` inside try also catches a runOne that throws before returning a promise.
      results[index] = { status: 'fulfilled', value: await runOne(call) };
    } catch (reason) {
      results[index] = { status: 'rejected', reason };
    }
  };

  const limit = options.sequential === true ? 1 : Math.max(1, Math.floor(options.maxParallel));
  if (limit === 1) {
    for (const [index, call] of calls.entries()) await settle(call, index);
    return results;
  }

  const fold = options.caseInsensitive ?? process.platform === 'win32';
  const normalise = (key: string): string => (fold ? key.toLowerCase() : key);

  const runWave = async (wave: { call: LaneCall; index: number; keys: string[] }[]): Promise<void> => {
    const lanes = lanesOf(wave);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const lane = lanes[next];
        next += 1;
        if (lane === undefined) return;
        for (const i of lane) {
          const entry = wave[i];
          if (entry !== undefined) await settle(entry.call, entry.index);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, lanes.length) }, () => worker()));
  };

  let wave: { call: LaneCall; index: number; keys: string[] }[] = [];
  for (const [index, call] of calls.entries()) {
    if (call.mutating) {
      if (wave.length > 0) await runWave(wave);
      wave = [];
      await settle(call, index);
    } else {
      wave.push({ call, index, keys: call.keys.map(normalise) });
    }
  }
  if (wave.length > 0) await runWave(wave);
  return results;
}
