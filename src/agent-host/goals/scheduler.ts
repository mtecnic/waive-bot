/**
 * Who runs when, for the tasks of goals.
 *
 * Tasks wait in lanes, one lane per model server: a server on this computer
 * usually answers one request at a time, so two tasks sent to it side by
 * side only make each other slower and time out together, while an online
 * service takes several. How many may run in a lane at once is the owner's
 * setting, read again every time a place could be taken, so a change applies
 * to the tasks still waiting. Within a lane tasks start in the order they
 * were handed out.
 *
 * Nothing here knows what a task is: it hands out places and takes them
 * back. A task that is stopped while it waits leaves the queue at once and
 * never takes a place.
 */
export interface LaneScheduler {
  /**
   * Resolves with the function that gives the place back once this task may run. Rejects when `signal`
   * fires first. The release function is idempotent.
   */
  acquire(lane: string, signal: AbortSignal): Promise<() => void>;
  /** How many tasks hold a place in the lane, and how many wait for one. */
  load(lane: string): { running: number; waiting: number };
  /** Asks every lane again whether a waiting task may start. For when a limit was raised. */
  recheck(): void;
}

export interface LaneSchedulerOptions {
  /** How many may run in this lane at once, right now. Less than 1, or a fault, is read as 1: a lane never stops for good. */
  limit(lane: string): number;
  /**
   * How many may run across all lanes at once, right now (the owner's ceiling on work in flight). Absent
   * means no such ceiling. Less than 1 is read as 1.
   */
  total?(): number;
}

interface Waiter {
  grant(): void;
  gone: boolean;
}

interface Lane {
  running: number;
  queue: Waiter[];
}

/** The error a stopped wait rejects with. */
export class StoppedWhileQueued extends Error {
  constructor() {
    super('Stopped before it started.');
    this.name = 'StoppedWhileQueued';
  }
}

export function createLaneScheduler(options: LaneSchedulerOptions): LaneScheduler {
  const lanes = new Map<string, Lane>();
  /** Lanes in the order their oldest waiter arrived, so no lane is starved by a busier one under the overall ceiling. */
  let turn = 0;
  const order = new Map<Waiter, number>();

  const whole = (read: () => number): number => {
    try {
      const value = read();
      return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1;
    } catch {
      return 1;
    }
  };
  const runningInAll = (): number => {
    let sum = 0;
    for (const lane of lanes.values()) sum += lane.running;
    return sum;
  };

  const pump = (): void => {
    for (;;) {
      const ceiling = options.total === undefined ? Number.POSITIVE_INFINITY : whole(options.total);
      if (runningInAll() >= ceiling) return;
      // The oldest waiter among the lanes that have room.
      let best: { lane: Lane; name: string; waiter: Waiter; at: number } | undefined;
      for (const [name, lane] of lanes) {
        while (lane.queue[0]?.gone === true) lane.queue.shift();
        const waiter = lane.queue[0];
        if (waiter === undefined) {
          if (lane.running === 0) lanes.delete(name);
          continue;
        }
        if (lane.running >= whole(() => options.limit(name))) continue;
        const at = order.get(waiter) ?? 0;
        if (best === undefined || at < best.at) best = { lane, name, waiter, at };
      }
      if (best === undefined) return;
      best.lane.queue.shift();
      order.delete(best.waiter);
      best.lane.running += 1;
      best.waiter.grant();
    }
  };

  return {
    acquire(name, signal) {
      return new Promise<() => void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new StoppedWhileQueued());
          return;
        }
        let lane = lanes.get(name);
        if (lane === undefined) lanes.set(name, (lane = { running: 0, queue: [] }));
        const mine = lane;
        const onAbort = (): void => {
          waiter.gone = true;
          order.delete(waiter);
          reject(new StoppedWhileQueued());
          // Its place in the queue may have been what kept a later task of another lane waiting.
          pump();
        };
        const waiter: Waiter = {
          gone: false,
          grant: () => {
            signal.removeEventListener('abort', onAbort);
            let released = false;
            resolve(() => {
              if (released) return;
              released = true;
              mine.running = Math.max(0, mine.running - 1);
              pump();
            });
          },
        };
        order.set(waiter, (turn += 1));
        mine.queue.push(waiter);
        signal.addEventListener('abort', onAbort, { once: true });
        pump();
      });
    },

    load(name) {
      const lane = lanes.get(name);
      return { running: lane?.running ?? 0, waiting: lane?.queue.filter((waiter) => !waiter.gone).length ?? 0 };
    },

    recheck: pump,
  };
}
