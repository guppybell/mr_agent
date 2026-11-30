// Contract for apps/wa-supervisor/src/health-api.ts (plan 4.12, plan 8.1, CONTRACTS 1.7).
// - binds 127.0.0.1 ONLY, port PORTS.supervisor by default
// - every request needs Authorization: Bearer <INTERNAL_TOKEN>, checked with timingSafeEqual
// - any request with an Origin header is refused (403), whatever the token
// - GET /health -> ids, states, counters only; never message text, phone numbers, tokens or keys
//
// export function tokenMatches(expected: string, header: string | undefined): boolean
// export function createHealthApi({ deps, token, port? }): HealthApi   // .server, .listen(), .close(), .snapshot()
// export interface HealthApiDeps { status(); start(); clearRelink(sessionId, accountId); relinkList() }
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import { PORTS } from '@mr-agent/shared';
import { createHealthApi, tokenMatches, healthApiDeps, type HealthApi, type HealthApiDeps } from '../src/health-api';
import type { SessionStatus, SessionRegistry } from '../src/registry';
import type { RelinkQueue } from '../src/relink-queue';

const TOKEN = 'test-internal-token-0123456789';
const SID = '11111111-2222-3333-4444-555555555555';
const AID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const STATUS: SessionStatus = {
  sessionId: SID, accountId: AID, state: 'connected', owner: true, pid: 4242,
  controlPort: PORTS.sessionHostBase + 1, restarts: 0, lastExit: null, nextStartInMs: null, needsAttention: false,
};

function fakeDeps(): HealthApiDeps & { cleared: [string, string][]; starts: number } {
  const cleared: [string, string][] = [];
  let starts = 0;
  return {
    cleared,
    get starts() {
      return starts;
    },
    status: () => [STATUS],
    start: async () => {
      starts += 1;
      return [];
    },
    clearRelink: async (sessionId: string, accountId: string) => {
      cleared.push([sessionId, accountId]);
      return true;
    },
    relinkList: async () => [{ sessionId: SID, accountId: AID, since: 1_700_000_000_000 }],
  };
}

let api: HealthApi;
let base: string;

beforeAll(async () => {
  api = createHealthApi({ deps: fakeDeps(), token: TOKEN, port: 0 });
  const port = await api.listen();
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await api?.close();
});

const auth = { authorization: `Bearer ${TOKEN}` };

describe('tokenMatches', () => {
  it('accepts only the exact bearer token, constant-time', () => {
    expect(tokenMatches(TOKEN, `Bearer ${TOKEN}`)).toBe(true);
    expect(tokenMatches(TOKEN, `Bearer ${TOKEN}x`)).toBe(false); // different length: no comparison
    expect(tokenMatches(TOKEN, `Bearer ${TOKEN.slice(0, -1)}y`)).toBe(false);
    expect(tokenMatches(TOKEN, TOKEN)).toBe(false); // no scheme
    expect(tokenMatches(TOKEN, 'Basic ' + TOKEN)).toBe(false);
    expect(tokenMatches(TOKEN, undefined)).toBe(false);
    expect(tokenMatches('', 'Bearer ')).toBe(false); // no configured token: refuse everything
  });
});

describe('health API', () => {
  it('listens on 127.0.0.1 only', async () => {
    const addr = api.server.address() as AddressInfo;
    expect(addr.address).toBe('127.0.0.1');
    expect(PORTS.supervisor).toBe(4200);
  });

  it('refuses a request without a token', async () => {
    const r = await fetch(`${base}/health`);
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: 'unauthorized' });
  });

  it('refuses a wrong token, including one of the same length', async () => {
    const bad = TOKEN.slice(0, -1) + (TOKEN.endsWith('9') ? '8' : '9');
    expect((await fetch(`${base}/health`, { headers: { authorization: `Bearer ${bad}` } })).status).toBe(401);
    expect((await fetch(`${base}/health`, { headers: { authorization: 'Bearer short' } })).status).toBe(401);
  });

  it('refuses any request that carries an Origin header, even with the right token', async () => {
    const r = await fetch(`${base}/health`, { headers: { ...auth, origin: 'http://evil.example' } });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'origin_not_allowed' });
    const r2 = await fetch(`${base}/health`, { headers: { origin: 'http://localhost:3000' } });
    expect(r2.status).toBe(403); // refused before the token is even looked at
  });

  it('serves a health snapshot with ids and states only', async () => {
    const r = await fetch(`${base}/health`, { headers: auth });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const body = await r.json();
    expect(body.ok).toBe(true);
    expect(typeof body.at).toBe('string');
    expect(body.sessions).toEqual([STATUS]);
    expect(body.relink).toEqual([{ sessionId: SID, accountId: AID, since: 1_700_000_000_000 }]);
    // No token, no phone number (a standalone run of 10+ digits), no message text.
    const text = JSON.stringify(body);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toMatch(/(?<![\d.:T-])\d{10,}(?![\d.:Z-])/);
  });

  it('lists sessions and re-link items', async () => {
    const s = await fetch(`${base}/v1/internal/sessions`, { headers: auth });
    expect((await s.json()).sessions).toEqual([STATUS]);
    const q = await fetch(`${base}/v1/internal/relink`, { headers: auth });
    expect((await q.json()).relink).toHaveLength(1);
  });

  it('drives the re-link queue: start one session, clear it after the agent re-linked', async () => {
    const deps = fakeDeps();
    const own = createHealthApi({ deps, token: TOKEN, port: 0 });
    const port = await own.listen();
    const url = `http://127.0.0.1:${port}`;
    try {
      const start = await fetch(`${url}/v1/internal/relink/${SID}/start`, { method: 'POST', headers: auth });
      expect(start.status).toBe(200);
      expect((await start.json()).owner).toBe(true);
      expect(deps.starts).toBe(1);
      const clear = await fetch(`${url}/v1/internal/relink/${SID}/clear`, { method: 'POST', headers: auth });
      expect(await clear.json()).toEqual({ sessionId: SID, cleared: true });
      expect(deps.cleared).toEqual([[SID, AID]]);
      // Not queued: 404 with no free text.
      const missing = await fetch(`${url}/v1/internal/relink/99999999-9999-9999-9999-999999999999/clear`, {
        method: 'POST', headers: auth,
      });
      expect(missing.status).toBe(404);
      // Unknown routes are 404, wrong methods are 404, never a directory listing or an error dump.
      expect((await fetch(`${url}/nope`, { headers: auth })).status).toBe(404);
      expect((await fetch(`${url}/health`, { method: 'POST', headers: auth })).status).toBe(404);
      // Start and clear need the token as well.
      expect((await fetch(`${url}/v1/internal/relink/${SID}/start`, { method: 'POST' })).status).toBe(401);
    } finally {
      await own.close();
    }
  });

  it('healthApiDeps wires the real registry and queue surface', () => {
    const registry = { status: () => [STATUS], start: async () => [] } as unknown as Pick<SessionRegistry, 'status' | 'start'>;
    const relink = {
      listOrEmpty: async () => [],
      clear: async () => true,
    } as unknown as Pick<RelinkQueue, 'listOrEmpty' | 'clear'>;
    const deps = healthApiDeps(registry, relink);
    expect(deps.status()).toEqual([STATUS]);
    expect(typeof deps.clearRelink).toBe('function');
    expect(typeof deps.relinkList).toBe('function');
  });
});
