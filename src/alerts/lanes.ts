// Per-destination isolation. alerting's router runs at concurrency 2 and
// processes one record at a time, so one slow sink stalls every alert behind
// it. Dalmatian serves many teams from one router, so delivery runs in lanes:
//
// - each destination (one team's channel) has its own lane, at most
//   `perDestination` requests in flight, so a team never floods its own
//   webhook and its 429s are contained to its lane;
// - lanes share a global cap, `global`, bounding the invocation's sockets;
// - a lane waits for its own slot before taking a global one, so a backed-up
//   destination never holds global capacity while it queues;
// - a destination that answers 429 with a long Retry-After is put in backoff:
//   its remaining deliveries in this invocation skip the request and go
//   straight to the retry queue with the remaining delay.
//
// There is no global single lane: deliveries to different destinations run
// concurrently up to the global cap.

class Semaphore {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly limit: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
    } else {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }

  release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active -= 1;
  }

  get idle(): boolean {
    return this.active === 0 && this.waiting.length === 0;
  }
}

export interface LaneLimits {
  perDestination: number;
  global: number;
}

export const DEFAULT_LANE_LIMITS: LaneLimits = { perDestination: 1, global: 16 };

export class DestinationLanes {
  private readonly global: Semaphore;
  private readonly lanes = new Map<string, Semaphore>();
  private readonly backoffUntil = new Map<string, number>();

  constructor(
    private readonly limits: LaneLimits = DEFAULT_LANE_LIMITS,
    private readonly now: () => number = Date.now,
  ) {
    this.global = new Semaphore(limits.global);
  }

  async run<T>(destination: string, fn: () => Promise<T>): Promise<T> {
    let lane = this.lanes.get(destination);
    if (!lane) this.lanes.set(destination, (lane = new Semaphore(this.limits.perDestination)));
    await lane.acquire();
    await this.global.acquire();
    try {
      return await fn();
    } finally {
      this.global.release();
      lane.release();
      if (lane.idle) this.lanes.delete(destination);
    }
  }

  /** Hold the destination off until `ms` from now. Only ever extends. */
  backoff(destination: string, ms: number): void {
    const until = this.now() + ms;
    if ((this.backoffUntil.get(destination) ?? 0) < until) this.backoffUntil.set(destination, until);
  }

  /** Milliseconds the destination is still held off, or 0. */
  remaining(destination: string): number {
    const until = this.backoffUntil.get(destination);
    return until === undefined ? 0 : Math.max(0, until - this.now());
  }
}
