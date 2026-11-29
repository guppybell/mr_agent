// Offline outbox: actions the user made without a connection, kept in a simple KV (localStorage-like)
// and replayed in order once the network is back. Idempotency keys make replays safe.
import { ApiError } from './api';

export interface KV { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }

/** Map-backed KV, for memory use and tests. */
export function memoryKV(): KV {
  const m = new Map<string, string>();
  return {
    getItem: (k) => (m.has(k) ? m.get(k)! : null),
    setItem: (k, v) => { m.set(k, v); },
    removeItem: (k) => { m.delete(k); },
  };
}

export interface QueuedAction {
  id: string;
  kind: 'draftSend' | 'send' | 'draftDiscard';
  targetId: string; // draft id or chat id
  text: string | null;
  idempotencyKey: string;
  at: string;
}

export interface OfflineQueue {
  add(a: QueuedAction): void;
  list(): QueuedAction[];
  flush(): Promise<{ sent: number; dropped: number; left: number }>;
  subscribe(fn: (list: QueuedAction[]) => void): () => void;
}

const KEY = 'mr-agent.offline-queue';

function load(kv: KV): QueuedAction[] {
  const raw = kv.getItem(KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as QueuedAction[]) : [];
  } catch {
    return []; // broken JSON is treated as an empty queue
  }
}

function isClientError(e: unknown): boolean {
  return e instanceof ApiError && e.status >= 400 && e.status < 500;
}

export function createOfflineQueue(kv: KV, run: (a: QueuedAction) => Promise<void>): OfflineQueue {
  let items: QueuedAction[] = load(kv);
  const subs = new Set<(list: QueuedAction[]) => void>();
  let running: Promise<{ sent: number; dropped: number; left: number }> | null = null;

  const save = (): void => { kv.setItem(KEY, JSON.stringify(items)); };
  const notify = (): void => {
    const snap = items.slice();
    for (const fn of Array.from(subs)) fn(snap);
  };

  const add = (a: QueuedAction): void => {
    if (items.some((x) => x.id === a.id)) return;
    items.push(a);
    save();
    notify();
  };

  const flushOnce = async (): Promise<{ sent: number; dropped: number; left: number }> => {
    let sent = 0;
    let dropped = 0;
    while (items.length > 0) {
      const next = items[0];
      try {
        await run(next);
      } catch (e) {
        if (isClientError(e)) {
          // 4xx means the server will never accept this one: drop it and carry on.
          items.shift();
          dropped++;
          save();
          continue;
        }
        // Network failure, 5xx or anything unexpected: stop and keep the rest.
        break;
      }
      items.shift();
      sent++;
      save();
    }
    notify();
    return { sent, dropped, left: items.length };
  };

  const flush = (): Promise<{ sent: number; dropped: number; left: number }> => {
    // One flush at a time; a second caller waits on the same promise (no double send).
    if (running) return running;
    running = flushOnce().finally(() => { running = null; });
    return running;
  };

  const subscribe = (fn: (list: QueuedAction[]) => void): (() => void) => {
    subs.add(fn);
    return () => { subs.delete(fn); };
  };

  return { add, list: () => items.slice(), flush, subscribe };
}
