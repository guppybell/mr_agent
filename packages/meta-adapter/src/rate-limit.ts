// Send ceiling for coexistence numbers (plan T8): at most MAX_SENDS_PER_SEC sends started in any
// 1000 ms span. Client-side throttling only; a Meta 130429 still means "retry later".
import { MAX_SENDS_PER_SEC } from './types';

export class SendRateLimiter {
  private readonly perSec: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  /** Start times of the most recent sends, oldest first, at most perSec entries. */
  private readonly starts: number[] = [];
  /** Tail of the FIFO chain that serves concurrent acquire() calls in call order. */
  private chain: Promise<void> = Promise.resolve();

  constructor(opts?: { perSec?: number; now?: () => number; sleep?: (ms: number) => Promise<void> }) {
    this.perSec = Math.max(1, Math.floor(opts?.perSec ?? MAX_SENDS_PER_SEC));
    this.now = opts?.now ?? Date.now;
    this.sleep = opts?.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  }

  /** ms to wait before the next send may start (0 when a slot is free). */
  delayFor(nowMs: number): number {
    if (this.starts.length < this.perSec) return 0;
    const oldest = this.starts[this.starts.length - this.perSec]!;
    return Math.max(0, oldest + 1000 - nowMs);
  }

  /** Wait until a slot is free, then record a send start. Concurrent calls are served in order. */
  acquire(): Promise<void> {
    const next = this.chain.then(() => this.take());
    // Keep the chain alive whatever happens in take(); callers still see their own result.
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async take(): Promise<void> {
    for (;;) {
      const wait = this.delayFor(this.now());
      if (wait === 0) break;
      await this.sleep(wait);
    }
    const t = this.now();
    this.starts.push(t);
    if (this.starts.length > this.perSec) this.starts.shift();
  }
}
