// Offline tests for scripts/chaos/src/compose.ts and scripts/chaos/src/feed.ts (S7 plan 13 item 2).
import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  COMPOSE_FILE, COMPOSE_PROJECT, composeArgv, createCompose, guardDocker, ChaosGuardError, type CommandRunner,
} from '../src/compose';
import {
  FakeFeed, expandDuplicates, feedRng, shuffleHistory, type FeedMessage,
} from '../src/feed';
import { generateTraffic } from '../../soak/src/traffic';

describe('compose file', () => {
  it('exists, is its own project and never reuses the shared ports', async () => {
    const path = resolve(__dirname, '../docker-compose.chaos.yml');
    expect(existsSync(path)).toBe(true);
    const { readFileSync } = await import('node:fs');
    const yml = readFileSync(path, 'utf8');
    expect(yml).toContain('name: mr-agent-chaos');
    expect(yml).toContain('pgvector/pgvector:pg17');
    expect(yml).toContain('redis:7.4-alpine');
    expect(yml).toContain('"56432:5432"');
    expect(yml).toContain('"56379:6379"');
    expect(yml).toContain('infra/postgres/init.sql:/docker-entrypoint-initdb.d/01-init.sql:ro');
    expect(yml).not.toContain('55432');
    expect(yml).not.toContain('"6379:6379"');
  });
});

describe('guard', () => {
  it('pins the project and file', () => {
    expect(COMPOSE_PROJECT).toBe('mr-agent-chaos');
    expect(COMPOSE_FILE).toBe('scripts/chaos/docker-compose.chaos.yml');
    const argv = composeArgv('up', '-d');
    expect(argv).toEqual(['docker', '-p', 'mr-agent-chaos', '-f', 'scripts/chaos/docker-compose.chaos.yml', 'up', '-d']);
    expect(guardDocker(argv)).toEqual(argv);
  });

  it('rejects anything without the project or the file', () => {
    expect(() => guardDocker(['docker', 'compose', 'up'])).toThrow(ChaosGuardError);
    expect(() => guardDocker(['docker', '-p', 'mr-agent', '-f', COMPOSE_FILE, 'down'])).toThrow(ChaosGuardError);
    expect(() => guardDocker(['docker', '-p', COMPOSE_PROJECT, 'down'])).toThrow(ChaosGuardError);
    expect(() => guardDocker(['docker', '-p', 'mr-agent-chaos2', '-f', COMPOSE_FILE, 'down'])).toThrow(ChaosGuardError);
    expect(() => guardDocker(['kubectl', 'delete', 'all'])).toThrow(ChaosGuardError);
  });
});

describe('helpers', () => {
  const record = () => {
    const calls: string[][] = [];
    const runner: CommandRunner = (argv) => { calls.push([...argv]); return 0; };
    return { calls, compose: createCompose(runner) };
  };

  it('every helper carries -p mr-agent-chaos and -f the chaos file', async () => {
    const { calls, compose } = record();
    await compose.up();
    await compose.down();
    await compose.stop();
    await compose.restart();
    await compose.restart('redis');
    await compose.kill('postgres');
    await compose.networkCut();
    await compose.networkRestore();
    await compose.run('ps');
    const sub = (a: string[]) => a.slice(4).filter(x => x !== COMPOSE_FILE).join(' ');
    const composeCalls = calls.filter(a => a.includes(COMPOSE_FILE));
    expect(composeCalls.map(sub)).toEqual([
      'up -d', 'down', 'stop', 'restart', 'restart redis', 'kill postgres', 'stop',
      'network disconnect mr-agent-chaos_default', 'stop', 'network connect mr-agent-chaos_default', 'ps',
    ]);
    for (const argv of composeCalls) {
      expect(argv[0]).toBe('docker');
      expect(argv.slice(1, 5)).toEqual(['-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE]);
    }
  });

  it('maps helpers to the right subcommands and networks', async () => {
    const { calls, compose } = record();
    await compose.up(); await compose.kill('redis');
    await compose.down();
    await compose.up();
    expect(calls.map(a => a.slice(-2).join(' '))).toEqual(['up -d', 'kill redis', `${COMPOSE_FILE} down`, 'up -d']);
    const cuts = record();
    await cuts.compose.networkRestore();
    // restore stops the stopped stack and reconnects it to its own network.
    expect(cuts.calls.map(a => a.slice(-2).join(' '))).toEqual([`${COMPOSE_FILE} stop`, 'connect mr-agent-chaos_default']);
    expect(cuts.calls[1].slice(0, 6)).toEqual(['docker', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, 'network']);
  });

  it('returns the runner exit code', async () => {
    const compose = createCompose(() => 3);
    expect(await compose.up()).toBe(3);
  });
});

const msg = (waId: string, atMs = 0): FeedMessage => ({ waId, chatKey: 'c1@s.whatsapp.net', origin: 'live', direction: 'in', atMs });

describe('feedRng', () => {
  it('is deterministic and in [0, 1)', () => {
    const a = feedRng(7), b = feedRng(7);
    const xs = Array.from({ length: 100 }, () => a());
    expect(Array.from({ length: 100 }, () => b())).toEqual(xs);
    expect(xs.every(x => x >= 0 && x < 1)).toBe(true);
  });
});

describe('FakeFeed', () => {
  it('acknowledged messages are not replayed, unacknowledged ones are', () => {
    const feed = new FakeFeed();
    feed.deliver([msg('a'), msg('b'), msg('c')]);
    feed.ack('b');
    expect(feed.unacked.map(m => m.waId)).toEqual(['a', 'c']);
    const replayed = feed.replay([msg('d')]);
    expect(replayed.map(m => m.waId)).toEqual(['a', 'c', 'd']);
    const at = (id: string) => feed.delivered.filter(m => m.waId === id).length;
    expect(at('a')).toBe(2);
    expect(feed.unacked.map(m => m.waId)).toEqual(['a', 'c', 'd']);
    expect(at('c')).toBe(2);
    feed.ackAll(['a', 'c', 'd']);
    expect(feed.unacked).toEqual([]);
    expect(feed.at('c1@s.whatsapp.net')).toEqual(['a', 'b', 'c', 'd']);
  });

  it('acks unknown ids quietly', () => {
    const feed = new FakeFeed();
    expect(() => feed.ack('nope')).not.toThrow();
    expect(feed.unacked).toEqual([]);
  });

  it('duplicates deliveries when asked (same id twice)', () => {
    const dupRate = 0.5;
    const items = generateTraffic({ profile: 'quiet', seed: 3, durationMs: 600_000, sessionKey: 's' });
    const out = expandDuplicates(items, dupRate, 3);
    expect(out.length).toBeGreaterThan(items.length);
    const ids = out.map(m => m.waId);
    // every duplicate is exactly one repeat of the same id
    const counts = new Map<string, number>();
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    expect([...counts.keys()].sort()).toEqual(items.map(i => i.waId).sort());
    expect([...counts.values()].every(n => n === 1 || n === 2)).toBe(true);
    // deterministic for a seed
    expect(expandDuplicates(items, dupRate, 3)).toEqual(out);
  });

  it('duplicates in the live feed keep a single pending entry and a single ack clears it', () => {
    const feed = new FakeFeed({ dupRate: 1 });
    const out = feed.deliver([msg('x')]);
    expect(out.map(m => m.waId)).toEqual(['x', 'x']);
    expect(feed.unacked.map(m => m.waId)).toEqual(['x']);
    feed.ack('x');
    expect(feed.replay()).toEqual([]);
  });

  it('reorders history when asked', () => {
    const items = generateTraffic({ profile: 'busy', seed: 5, durationMs: 300_000, sessionKey: 's' });
    const inOrder = items.map(i => i.waId);
    const shuffled = shuffleHistory(items, 5);
    expect(shuffled.map(m => m.waId).sort()).toEqual([...inOrder].sort());
    expect(shuffled.every(m => m.origin === 'history')).toBe(true);
    expect(shuffled.map(m => m.waId)).not.toEqual(inOrder);
    expect(shuffleHistory(items, 5)).toEqual(shuffled);
  });

  it('shuffles deliveries and replays them in that order', () => {
    const feed = new FakeFeed({ shuffle: true, seed: 2 });
    const ids = Array.from({ length: 20 }, (_, i) => `m${i}`);
    const out = feed.deliver(ids.map(id => msg(id)));
    expect(out.map(m => m.waId)).not.toEqual(ids);
    expect(feed.replay().map(m => m.waId)).toEqual(out.map(m => m.waId));
  });
});
