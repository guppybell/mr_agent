// CONTRACT (test/core.test.ts): fake WhatsApp feed for the chaos drills.
// Spec: S7-ops notes ("fake WhatsApp feed with ack + replay"), plan 13 item 2 (duplicate delivery, history out of
// order). Pure and deterministic: no I/O, no timers. The feed hands out a delivery, remembers every message that the
// consumer has NOT acknowledged (WhatsApp redelivers unacked messages after a restart), and replays them on
// reconnect, optionally before / after new traffic. It can duplicate a message (same id delivered twice) and
// reorder (history out of order / shuffled batch). Never carries or logs message text or phone numbers: the `waId`
// is the caller's opaque id and `chatKey` is a caller-chosen chat key.
import type { TrafficItem } from '../../soak/src/traffic';

export type Direction = 'in' | 'out';
export type Origin = 'live' | 'history';

/** One thing WhatsApp hands to the engine. Mirror of EngineEvent.message (packages/shared/src/engine.ts). */
export interface FeedMessage {
  waId: string;
  chatKey: string;
  origin: Origin;
  direction: Direction;
  atMs: number;
}

export interface FeedOptions {
  dupRate?: number;   // 0..1: share of deliveries sent twice, same waId (duplicate delivery drill); default 0
  shuffle?: boolean;  // reorder each batch (history out of order drill); default false
  seed?: number;      // seed for duplicate / shuffle choices; default 1
}

/** Small deterministic PRNG so drills are repeatable (mulberry32, same as the soak traffic). */
export function feedRng(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace<T>(xs: T[], r: () => number): T[] {
  for (let i = xs.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [xs[i], xs[j]] = [xs[j], xs[i]];
  }
  return xs;
}

/** Seeded duplicate delivery of a traffic plan: each origin item appears once or twice (same waId). */
export function expandDuplicates(items: readonly TrafficItem[], dupRate: number, seed = 1): FeedMessage[] {
  const r = feedRng(seed);
  const out: FeedMessage[] = [];
  for (const it of items) {
    const copy = (): FeedMessage => ({ waId: it.waId, chatKey: it.chatKey, origin: 'live', direction: 'in', atMs: it.atMs });
    out.push(copy());
    if (r() < dupRate) out.push(copy());
  }
  return out;
}

/** History out of order: the same messages, delivered in a shuffled order. */
export function shuffleHistory(items: readonly TrafficItem[], seed = 1): FeedMessage[] {
  const r = feedRng(seed);
  const batch = items.map<FeedMessage>(it => ({ waId: it.waId, chatKey: it.chatKey, origin: 'history', direction: 'in', atMs: it.atMs }));
  return shuffleInPlace(batch, r);
}

export class FakeFeed {
  private pending = new Map<string, FeedMessage>();   // unacknowledged, in first-delivery order
  private r: () => number;
  private dupRate: number;
  private shuffle: boolean;
  /** Every message the feed ever delivered (duplicates and replays included), for the drill's analysis. */
  readonly delivered: FeedMessage[] = [];

  constructor(o: FeedOptions = {}) {
    this.dupRate = o.dupRate ?? 0;
    this.shuffle = o.shuffle ?? false;
    this.r = feedRng(o.seed ?? 1);
  }

  /** Messages delivered but not yet acknowledged. */
  get unacked(): FeedMessage[] { return [...this.pending.values()]; }

  /** Deliver a batch (a live batch or a history chunk). Returns what was delivered, in delivery order. */
  deliver(batch: readonly FeedMessage[]): FeedMessage[] {
    const order = this.shuffle ? shuffleInPlace([...batch], this.r) : [...batch];
    const out: FeedMessage[] = [];
    for (const m of order) {
      out.push(this.push(m));
      if (this.dupRate > 0 && this.r() < this.dupRate) out.push(this.push(m));   // duplicate delivery drill
    }
    return out;
  }

  /** Ack (the engine stored it). Later replays skip it. Acking an unknown id is a no-op. */
  ack(waId: string): void { this.pending.delete(waId); }

  /** Ack several at once. */
  ackAll(waIds: readonly string[]): void { for (const id of waIds) this.ack(id); }

  /**
   * Reconnect: redeliver every unacknowledged message (WhatsApp resends what was never acked), then the
   * new traffic that arrived meanwhile. Acked messages stay acked and are never replayed again.
   */
  replay(next: readonly FeedMessage[] = []): FeedMessage[] {
    const out: FeedMessage[] = [];
    for (const m of this.unacked) {
      this.pending.delete(m.waId);   // remove first so re-inserting keeps the replay order
      out.push(this.push(m));
    }
    out.push(...this.deliver(next));
    return out;
  }

  at(chatKey: string): string[] { return [...new Set(this.delivered.filter(m => m.chatKey === chatKey).map(m => m.waId))]; }

  private push(m: FeedMessage): FeedMessage {
    const copy = { ...m };
    this.pending.set(copy.waId, copy);   // redelivery keeps first-delivery position
    this.delivered.push(copy);
    return copy;
  }
}
