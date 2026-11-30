// Offline tests for scripts/chaos/src/drills.ts (plan 13 item 2). In-memory fakes only: no database, no Docker.
// The fake ingest follows the documented pipeline (plan 8.2, scripts/soak/src/sink.ts): claim the key, store once,
// number live rows per chat (history gets no seq, so it arrives in whatever order WhatsApp sent it).
import { describe, it, expect } from 'vitest';
import type { IngestInput, IngestResult } from '@mr-agent/shared';
import type { StoredRecord } from '../../soak/src/ledger';
import { FakeFeed } from '../src/feed';
import type { Compose } from '../src/compose';
import { DRILL_NAMES, REDIS_DROP_MS, drills, runDrills, type DrillDeps, type DrillName } from '../src/drills';

interface Store { readonly rows: StoredRecord[]; faults: number }

/** In-memory stand-in for ingestOnce + readStored: one row per (session, waId), seq per chat for live rows. */
function memory(): Store & { ingest: DrillDeps['ingest']; readStored: DrillDeps['readStored'] } {
  const rows: StoredRecord[] = [];
  const keys = new Map<string, string>();       // "session|waId" -> message row they own
  const seqByChat = new Map<string, number>();
  const store = {
    rows,
    faults: 0,
    async ingest(accountId: string, i: IngestInput): Promise<IngestResult> {
      const key = `${i.sessionId}|${i.waMessageId}`;
      if (keys.has(key)) return { status: 'duplicate', messageId: keys.get(key)! };
      keys.set(key, i.waMessageId);
      const seq = i.source === 'live' ? (seqByChat.get(i.chatJid) ?? 0) + 1 : null;
      if (seq !== null) seqByChat.set(i.chatJid, seq);
      rows.push({ chatKey: i.chatJid, waId: i.waMessageId, seq, storedAtMs: i.waTs.getTime() });
      void accountId;
      return { status: 'inserted', messageId: i.waMessageId, chatId: i.chatJid, seq };
    },
    async readStored(accountId: string): Promise<StoredRecord[]> {
      void accountId;
      return rows.map(r => ({ ...r }));
    },
  };
  return store;
}

/** A compose helper that records argv and reaches the real compose.ts guard (pins -p and -f). */
type Calls = string[][];
async function fakeCompose(): Promise<{ compose: Compose; calls: Calls }> {
  const { createCompose } = await import('../src/compose');
  const calls: Calls = [];
  const runner = (argv: readonly string[]) => { calls.push([...argv]); return 0; };
  return { compose: createCompose(runner), calls };
}

async function deps(over: Partial<DrillDeps> = {}): Promise<DrillDeps & { mem: ReturnType<typeof memory>; calls: Calls }> {
  const mem = memory();
  const { compose, calls } = await fakeCompose();
  // the fakes always read the fresh store; the real sink is bound to a pool, so it needs no `this`
  return { compose, feed: new FakeFeed(), ingest: mem.ingest, readStored: mem.readStored,
    accountId: 'acc-1', sessionId: 'sess-1', ...over, mem, calls };
}
/** The same deps with a fresh feed and store (one device, one session) for the next drill. */
const fresh = (d: DrillDeps & { calls: Calls; mem: ReturnType<typeof memory> }): DrillDeps & { calls: Calls; mem: ReturnType<typeof memory> } => {
  const mem = memory();
  return { ...d, feed: new FakeFeed(), ingest: mem.ingest, readStored: mem.readStored, mem };
};

const sub = (calls: Calls) => calls.map(a => a.slice(5).join(' '));
/** The drills that fail the stack through docker; the delivery drills only use the feed and the store. */
const needsDocker: readonly DrillName[] = ['kill-host', 'drop-redis', 'restart-postgres', 'network-cut'];

describe('drills list', () => {
  it('has the seven drills of plan 13 item 2, each with a name and run()', () => {
    expect(drills.map(d => d.name)).toEqual([...DRILL_NAMES]);
    expect(drills).toHaveLength(7);
    for (const d of drills) expect(typeof d.run).toBe('function');
    expect(REDIS_DROP_MS).toBe(60_000);
  });
});

describe('each drill ends with one row per message, in order', () => {
  it.each([...DRILL_NAMES])('%s passes on a healthy fake stack', async (name: DrillName) => {
    const d = await deps();
    const opt = name === 'drop-redis' ? { durationMs: 500 } : undefined;
    const r = await drills.find(x => x.name === name)!.run(d, opt);
    expect(r.failures).toEqual([]);
    expect(r).toMatchObject({ name, pass: true });
    expect(r.report.missed).toBe(0);
    expect(r.report.duplicated).toBe(0);
    expect(r.report.outOfOrder).toBe(0);
    expect(r.report.sent).toBeGreaterThan(0);
    expect(r.report.stored).toBeGreaterThan(0);
  });

  it('runs all of them through runDrills', async () => {
    const rs: Awaited<ReturnType<typeof runDrills>> = [];
    for (const name of DRILL_NAMES) rs.push(...await runDrills(await deps(), [name]));
    expect(rs.map(r => r.name)).toEqual([...DRILL_NAMES]);
    expect(rs.every(r => r.pass)).toBe(true);
  });
});

describe('faults are found', () => {
  it('a store that drops messages fails (missed)', async () => {
    const d = await deps();
    let n = 0;
    d.ingest = async (a, i) => { if (++n % 5 === 0) return { status: 'inserted', messageId: 'x', chatId: 'x', seq: 0 }; return d.mem.ingest(a, i); };
    const r = await drills.find(x => x.name === 'network-cut')!.run(d);
    expect(r.pass).toBe(false);
    expect(r.report.missed).toBeGreaterThan(0);
    expect(r.failures.join(' ')).toMatch(/missed|no row/);
  });

  it('a store without dedupe fails the duplicate drill and the two-host drill', async () => {
    const d = await deps();
    d.ingest = async (_a, i) => {
      d.mem.rows.push({ chatKey: i.chatJid, waId: i.waMessageId, seq: null, storedAtMs: i.waTs.getTime() });
      return { status: 'inserted', messageId: i.waMessageId, chatId: i.chatJid, seq: null };
    };
    for (const name of ['duplicate-delivery', 'two-hosts-one-number'] as const) {
      d.mem.rows.length = 0;
      const r = await drills.find(x => x.name === name)!.run(d);
      expect(r.pass).toBe(false);
    }
  });

  it('a compose command that fails fails the drill', async () => {
    const { createCompose } = await import('../src/compose');
    const compose = createCompose(() => 2);
    for (const name of DRILL_NAMES) {
      if (!needsDocker.includes(name)) continue;
      const opt = name === 'drop-redis' ? { durationMs: 500 } : undefined;
      const r = await drills.find(x => x.name === name)!.run({ ...(await deps()), compose }, opt);
      expect(r.pass).toBe(false);
      expect(r.failures.join(' ')).toMatch(/exited 2/);
    }
  });

  it('drop-redis refuses a zero duration', async () => {
    const r = await drills.find(x => x.name === 'drop-redis')!.run(await deps(), { durationMs: 0 });
    expect(r.pass).toBe(false);
    expect(r.failures.join(' ')).toMatch(/duration/);
  });

  it('history keeps live order', async () => {
    const d = await deps();
    const run = fresh(d);
    const r = await drills.find(x => x.name === 'history-out-of-order')!.run(run);
    const live = run.mem.rows.filter(x => x.seq !== null);
    expect(live.length).toBeGreaterThan(0);
    // rows of a chat by seq are strictly increasing per chat and each chat starts at 1
    const byChat = new Map<string, number[]>();
    for (const row of live) byChat.set(row.chatKey, [...(byChat.get(row.chatKey) ?? []), row.seq!]);
    for (const seqs of byChat.values()) expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    expect(r.report.outOfOrder).toBe(0);
  });
});

describe('docker is only reached through the chaos project', () => {
  it('every drill that touches docker goes through the chaos project', async () => {
    const d = await deps();
    for (const drill of drills) {
      if (!needsDocker.includes(drill.name)) continue;
      await drill.run(fresh(d));
      expect(d.calls.length).toBeGreaterThan(0);
      for (const argv of d.calls) expect(argv.slice(0, 5)).toEqual(['docker', '-p', 'mr-agent-chaos', '-f', 'scripts/chaos/docker-compose.chaos.yml']);
      d.calls.length = 0;
    }
    expect(sub(d.calls)).not.toContain('mr-agent_default');
  });

  it('each drill uses the command the plan names', async () => {
    const d = await deps();
    const used = async (name: DrillName, pattern: RegExp): Promise<void> => {
      d.calls.length = 0;
      await drills.find(x => x.name === name)!.run(fresh(d));
      expect(sub(d.calls).some(c => pattern.test(c))).toBe(true);
    };
    await used('kill-host', /^kill postgres$/);
    await used('kill-host', /^restart postgres$/);
    await used('drop-redis', /^kill redis$/);
    await used('drop-redis', /^restart redis$/);
    await used('restart-postgres', /^restart postgres$/);
    await used('network-cut', /^network disconnect mr-agent-chaos_default$/);
    await used('network-cut', /^network connect mr-agent-chaos_default$/);
  });
});
