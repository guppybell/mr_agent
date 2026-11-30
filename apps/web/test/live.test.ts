// Spec for src/lib/live.ts: the Socket.IO client with catch-up, tested against the mock server.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UiEventEnvelope } from '@mr-agent/shared';
import { Api, memoryTokenStore } from '../src/lib/api';
import { memoryKV } from '../src/lib/offline-queue';
import { createLive } from '../src/lib/live';
import { startMockServer, type MockServer } from '../mock/server';
import { MOCK_CODE, MOCK_EMAIL, SESSION_ID } from '../mock/data';

describe('live (Socket.IO client with catch-up)', () => {
  let srv: MockServer; let token: string;
  beforeAll(async () => { srv = await startMockServer({ port: 0, sendDelayMs: 50, linkDelayMs: 50, draftDelayMs: 10 }); });
  afterAll(async () => { await srv.close(); });
  beforeEach(async () => {
    srv.reset();
    const api = new Api({ baseUrl: srv.url, tokens: memoryTokenStore() });
    token = (await api.verify({ email: MOCK_EMAIL, code: MOCK_CODE })).accessToken;
  });
  const until = async (fn: () => boolean, ms = 3000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 10)); } };

  it('delivers ui envelopes to every subscriber and tracks lastSeq per session', async () => {
    const live = createLive({ url: srv.url, token: () => token, storage: memoryKV() });
    const a: UiEventEnvelope[] = []; const b: UiEventEnvelope[] = [];
    live.subscribe(e => a.push(e)); const offB = live.subscribe(e => b.push(e));
    await until(() => live.connected());
    srv.emit({ type: 'chat.updated', chatId: 'c-ahmed' });
    await until(() => a.length === 1 && b.length === 1);
    offB();
    srv.emit({ type: 'chat.updated', chatId: 'c-omar' });
    await until(() => a.length === 2);
    expect(b.length).toBe(1);
    expect(live.lastSeq(SESSION_ID)).toBe(a[1].seq);
    live.close();
  });
  it('drops duplicates and anything at or below lastSeq', async () => {
    const live = createLive({ url: srv.url, token: () => token, storage: memoryKV() });
    const got: UiEventEnvelope[] = [];
    live.subscribe(e => got.push(e));
    await until(() => live.connected());
    const e1 = srv.emit({ type: 'chat.updated', chatId: 'c-ahmed' });
    await until(() => got.length === 1);
    live.receive(e1); live.receive({ ...e1, seq: e1.seq - 1 });
    expect(got.length).toBe(1);
    live.close();
  });
  it('persists lastSeq in storage key "mr-agent.live.seq" and on (re)connect asks for catchup from it', async () => {
    const storage = memoryKV();
    const e1 = srv.emit({ type: 'chat.updated', chatId: 'c-ahmed' });
    storage.setItem('mr-agent.live.seq', JSON.stringify({ [SESSION_ID]: e1.seq }));
    srv.emit({ type: 'chat.updated', chatId: 'c-omar' });
    srv.emit({ type: 'chat.updated', chatId: 'c-team' });
    const live = createLive({ url: srv.url, token: () => token, storage });
    const got: UiEventEnvelope[] = [];
    live.subscribe(e => got.push(e));
    await until(() => got.length === 2);
    expect(got.map(e => (e.event as { chatId: string }).chatId)).toEqual(['c-omar', 'c-team']);
    expect(JSON.parse(storage.getItem('mr-agent.live.seq')!)[SESSION_ID]).toBe(got[1].seq);
    live.close();
  });
  it('track(sessionId) starts following a session from a given seq (catch-up sent if connected)', async () => {
    const live = createLive({ url: srv.url, token: () => token, storage: memoryKV() });
    const got: UiEventEnvelope[] = [];
    live.subscribe(e => got.push(e));
    await until(() => live.connected());
    const e1 = srv.emit({ type: 'chat.updated', chatId: 'c-ahmed' });
    await until(() => got.length === 1);
    got.length = 0;
    live.track(SESSION_ID, e1.seq - 1);       // asks again from before e1: e1 must be replayed once
    await until(() => got.length === 1);
    expect(got[0].seq).toBe(e1.seq);
    live.close();
  });
  it('status listeners hear connected / disconnected; close() stops delivery', async () => {
    const live = createLive({ url: srv.url, token: () => token, storage: memoryKV() });
    const states: boolean[] = [];
    live.onStatus(s => states.push(s));
    await until(() => states.includes(true));
    live.close();
    await until(() => states.at(-1) === false);
    const got: UiEventEnvelope[] = [];
    live.subscribe(e => got.push(e));
    srv.emit({ type: 'chat.updated', chatId: 'c-ahmed' });
    await new Promise(r => setTimeout(r, 100));
    expect(got).toEqual([]);
  });
  it('a subscriber that throws does not stop the others', async () => {
    const live = createLive({ url: srv.url, token: () => token, storage: memoryKV() });
    const got: UiEventEnvelope[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    live.subscribe(() => { throw new Error('boom'); });
    live.subscribe(e => got.push(e));
    await until(() => live.connected());
    srv.emit({ type: 'chat.updated', chatId: 'c-ahmed' });
    await until(() => got.length === 1);
    spy.mockRestore();
    live.close();
  });
});
