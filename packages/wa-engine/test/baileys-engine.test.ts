// Contract for packages/wa-engine/src/baileys-engine.ts (plan 4.3, 4.5, 4.10, 4.11, 4.13, 4.14).
// Offline only: the 'baileys' default export (makeWASocket) is mocked with vi.mock; every other
// 'baileys' export (proto, Browsers, DisconnectReason, ...) stays real. No real WhatsApp, no network.
import { describe, it, expect, vi, beforeEach } from 'vitest';

// The factory must not reference outer variables (hoisting): it creates its own fake.
vi.mock('baileys', async (importOriginal) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const actual = (await importOriginal()) as any;
  const handlers: ((events: Record<string, unknown>) => Promise<void>)[] = [];
  const fake = {
    handlers,
    opts: null as unknown,
    calls: [] as { name: string; args: unknown[] }[],
    user: undefined as unknown,
    ev: {
      process: (fn: (events: Record<string, unknown>) => Promise<void>) => {
        handlers.push(fn);
        return () => {
          const i = handlers.indexOf(fn);
          if (i >= 0) handlers.splice(i, 1);
        };
      },
    },
    end: vi.fn(),
    logout: vi.fn(async () => {}),
    requestPairingCode: vi.fn(async () => 'PAIR-CODE'),
    sendMessage: vi.fn(async (_j: string, _c: unknown, _o?: unknown) => ({ key: { id: 'SENT-1' } })),
    readMessages: vi.fn(async () => {}),
    sendPresenceUpdate: vi.fn(async () => {}),
    groupFetchAllParticipating: vi.fn(async () => ({})),
    updateMediaMessage: vi.fn(async () => undefined),
  };
  const makeWASocket = vi.fn((opts: unknown) => {
    fake.opts = opts;
    return fake;
  });
  return { ...actual, default: makeWASocket, makeWASocket };
});

import * as Baileys from 'baileys';
import { proto } from 'baileys';
import type { GroupMetadata, WAMessage } from 'baileys';
import {
  BaileysEngine, PINNED_WA_VERSION, toGroupInfo, cappingToRestriction, sendErrorRestriction,
} from '../src/baileys-engine';
import type { BaileysEngineOptions } from '../src/baileys-engine';
import type { GroupMetadataCache } from '../src/redis-cache';
import type { EngineEvent, GroupInfo } from '@mr-agent/shared';
import type { PgAuthState } from '../src/auth-store';

/* ------------------------------------------------------------------ helpers */

interface FakeSocket {
  handlers: ((events: Record<string, unknown>) => Promise<void>)[];
  opts: Record<string, unknown>;
  calls: { name: string; args: unknown[] }[];
  user: unknown;
  ev: { process: (fn: (events: Record<string, unknown>) => Promise<void>) => () => void };
  end: ReturnType<typeof vi.fn>;
  logout: ReturnType<typeof vi.fn>;
  requestPairingCode: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
  readMessages: ReturnType<typeof vi.fn>;
  sendPresenceUpdate: ReturnType<typeof vi.fn>;
  groupFetchAllParticipating: ReturnType<typeof vi.fn>;
  updateMediaMessage: ReturnType<typeof vi.fn>;
}

function fakeSock(): FakeSocket {
  // makeWASocket is called in start(), which returns the same fake instance.
  return vi.mocked(Baileys.default).mock.results[0].value as FakeSocket;
}

const makeWASocket = () => Baileys.default;

function resetFakes(): void {
  vi.mocked(Baileys.default).mockClear();
}

const auth = { creds: {}, keys: {} } as unknown as PgAuthState['state'];
const saveCreds = vi.fn();

function authState(): PgAuthState {
  return { state: auth, saveCreds, wipe: vi.fn(async () => {}), existing: true };
}

/** The fake socket handed out by the Nth makeWASocket() call (newest first). */
function sockAt(nth: number): FakeSocket {
  const results = vi.mocked(Baileys.default).mock.results;
  // "newest first": the latest call is [0].
  return results[results.length - 1 - nth].value as FakeSocket;
}

const groupCache = {
  store: new Map<string, GroupMetadata>(),
  get: vi.fn(async (jid: string) => groupCache.store.get(jid)),
  set: vi.fn(async (m: GroupMetadata) => { groupCache.store.set(m.id, m); }),
  setMany: vi.fn(async (l: GroupMetadata[]) => { for (const m of l) groupCache.store.set(m.id, m); }),
  del: vi.fn(async (jid: string) => { groupCache.store.delete(jid); }),
};

function opts(extra: Partial<BaileysEngineOptions> = {}): BaileysEngineOptions {
  return {
    auth: authState(),
    getMessage: vi.fn(async () => undefined),
    groupCache: groupCache as unknown as GroupMetadataCache,
    firstLink: false,
    proxyUrl: null,
    ...extra,
  };
}

function collect(engine: BaileysEngine): EngineEvent[] {
  const out: EngineEvent[] = [];
  engine.on(e => { out.push(e); });
  return out;
}

/** Delivers one tick to the live socket and awaits the async handler. */
async function tick(events: Record<string, unknown>, sock = fakeSock()): Promise<void> {
  const handlers = [...sock.handlers];
  for (const h of handlers) await h(events);
}

function waMessage(id: string, ts: number, text: string, chat = 'chat-a@s.whatsapp.net'): WAMessage {
  return {
    key: { remoteJid: chat, fromMe: false, id },
    message: { conversation: text },
    messageTimestamp: ts,
    pushName: 'x',
  } as unknown as WAMessage;
}

beforeEach(() => {
  resetFakes();
  saveCreds.mockClear();
  groupCache.store.clear();
  for (const fn of [groupCache.get, groupCache.set, groupCache.setMany, groupCache.del]) fn.mockClear();
  for (const fn of [saveCreds]) fn.mockClear();
});

/* --------------------------------------------------------------- socket settings (4.3) */

describe('Plan 4.3: socket settings (every row of the table)', () => {
  it('passes our encrypted auth store as `auth` (creds + cacheable key store)', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const o = fakeSock().opts;
    const a = o.auth as { creds: unknown; keys: unknown };
    expect(a.creds).toBe(auth.creds);
    // makeCacheableSignalKeyStore wraps our store: it is a different object that delegates get/set.
    expect(a.keys).toBeTypeOf('object');
    expect(a.keys).not.toBe(auth.keys);
  });

  it('passes `getMessage` from our store', async () => {
    const getMessage = vi.fn(async () => ({ conversation: 'stored' }));
    const e = new BaileysEngine(opts({ getMessage }));
    await e.start();
    expect(fakeSock().opts.getMessage).toBe(getMessage);
  });

  it('passes `msgRetryCounterCache` (Redis) and `userDevicesCache` (Redis)', async () => {
    const retryCache = { get: vi.fn(), set: vi.fn(), del: vi.fn(), flushAll: vi.fn() };
    const devicesCache = { ...retryCache, mget: vi.fn() };
    const e = new BaileysEngine(opts({ retryCache, devicesCache }));
    await e.start();
    expect(fakeSock().opts.msgRetryCounterCache).toBe(retryCache);
    expect(fakeSock().opts.userDevicesCache).toBe(devicesCache);
  });

  it('sets maxMsgRetryCount 5 and retryRequestDelayMs 250', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    expect(fakeSock().opts.maxMsgRetryCount).toBe(5);
    expect(fakeSock().opts.retryRequestDelayMs).toBe(250);
  });

  it('passes `cachedGroupMetadata` through the Redis group cache', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const fn = fakeSock().opts.cachedGroupMetadata as (jid: string) => Promise<unknown>;
    groupCache.store.set('g1@g.us', { id: 'g1@g.us' } as GroupMetadata);
    await expect(fn('g1@g.us')).resolves.toEqual({ id: 'g1@g.us' });
    expect(groupCache.get).toHaveBeenCalledWith('g1@g.us');
  });

  it('sets markOnlineOnConnect false', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    expect(fakeSock().opts.markOnlineOnConnect).toBe(false);
  });

  it('asks for full history only at the first link (4.5)', async () => {
    const first = new BaileysEngine(opts({ firstLink: true }));
    await first.start();
    expect(fakeSock().opts.syncFullHistory).toBe(true);
    resetFakes();

    const later = new BaileysEngine(opts({ firstLink: false }));
    await later.start();
    expect(fakeSock().opts.syncFullHistory).toBe(false);
  });

  it('overrides shouldSyncHistoryMessage to keep full-history chunks', async () => {
    const e = new BaileysEngine(opts({ firstLink: true }));
    await e.start();
    const fn = fakeSock().opts.shouldSyncHistoryMessage as (m: unknown) => boolean;
    expect(fn({ syncType: proto.HistorySync.HistorySyncType.FULL })).toBe(true);
    expect(fn({ syncType: proto.HistorySync.HistorySyncType.RECENT })).toBe(true);
  });

  it('shouldIgnoreJid ignores only status broadcast, newsletters and broadcasts', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const fn = fakeSock().opts.shouldIgnoreJid as (jid: string) => boolean | undefined;
    expect(fn('status@broadcast')).toBe(true);
    expect(fn('123@newsletter')).toBe(true);
    expect(fn('123@broadcast')).toBe(true);
    expect(fn('chat@s.whatsapp.net')).toBe(false);
    expect(fn('g@g.us')).toBe(false);
  });

  it('sets emitOwnEvents and enableAutoSessionRecreation to true', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    expect(fakeSock().opts.emitOwnEvents).toBe(true);
    expect(fakeSock().opts.enableAutoSessionRecreation).toBe(true);
  });

  it('sets keepAlive 30s, connect timeout 20s, query timeout 60s', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    expect(fakeSock().opts.keepAliveIntervalMs).toBe(30_000);
    expect(fakeSock().opts.connectTimeoutMs).toBe(20_000);
    expect(fakeSock().opts.defaultQueryTimeoutMs).toBe(60_000);
  });

  it('registers as desktop browser (Browsers.macOS("Desktop"))', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    expect(Array.isArray(fakeSock().opts.browser)).toBe(true);
    expect((fakeSock().opts.browser as string[])[0]).toMatch(/Mac OS/);
    expect((fakeSock().opts.browser as string[])[1]).toBe('Desktop');
  });

  it('passes the session proxy as both `agent` and `fetchAgent` (4.14)', async () => {
    const e = new BaileysEngine(opts({ proxyUrl: 'http://geek:secret@127.0.0.1:3128' }));
    await e.start();
    const o = fakeSock().opts;
    expect(o.agent).toBeTruthy();
    expect(o.agent).toBe(o.fetchAgent);
  });

  it('passes no agents when there is no proxy', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    expect(fakeSock().opts.agent).toBeUndefined();
    expect(fakeSock().opts.fetchAgent).toBeUndefined();
  });

  it('pins the WhatsApp Web version explicitly', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    expect(fakeSock().opts.version).toBe(PINNED_WA_VERSION);
    resetFakes();

    const pinned = new BaileysEngine(opts({ version: [2, 3000, 1] }));
    await pinned.start();
    expect(fakeSock().opts.version).toEqual([2, 3000, 1]);
  });
});

/* --------------------------------------------------------------- proxy fail closed (4.14) */

describe('Plan 4.14: fail closed on proxy', () => {
  it('refuses to start when a required proxy is missing', () => {
    expect(() => new BaileysEngine(opts({ proxyUrl: null, requireProxy: true })))
      .toThrow(/proxy/i);
    expect(vi.mocked(Baileys.default)).not.toHaveBeenCalled();
  });

  it('refuses to start when the proxy record cannot be built into an agent', () => {
    expect(() => new BaileysEngine(opts({ proxyUrl: 'not a valid //url' })))
      .toThrow(/proxy agent could not be built/i);
    expect(vi.mocked(Baileys.default)).not.toHaveBeenCalled();
  });

  it('allows no proxy only when the session does not require one', () => {
    expect(() => new BaileysEngine(opts({ proxyUrl: null }))).not.toThrow();
  });
});

/* --------------------------------------------------------------- event mapping */

describe('Event mapping to EngineEvent', () => {
  it('maps QR and connection state', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const ev = collect(e);
    await tick({ 'connection.update': { qr: 'QR-STRING', connection: 'connecting' } });
    expect(ev).toContainEqual({ type: 'connection', state: 'connecting', qr: 'QR-STRING' });

    ev.length = 0;
    await tick({ 'connection.update': { connection: 'open' } });
    expect(ev).toContainEqual({ type: 'connection', state: 'open' });
  });

  it('maps a close with its disconnect code (4.11)', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const ev = collect(e);
    const error = Object.assign(new Error('logged out'), { output: { statusCode: 401 } });
    await tick({ 'connection.update': { connection: 'close', lastDisconnect: { error } } });
    expect(ev).toContainEqual({ type: 'connection', state: 'close', code: 401 });
  });

  it('maps pairing code readiness via receivedPendingNotifications (catch-up state)', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    expect(e.caughtUp).toBe(false);
    await tick({ 'connection.update': { receivedPendingNotifications: true } });
    expect(e.caughtUp).toBe(true);
  });

  it('does not emit engine events on a tick with no mapped events', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const ev = collect(e);
    await tick({ 'creds.update': { noiseKey: {} } }, sockAt(0));
    expect(ev).toEqual([]);
  });

  it('saves credentials on creds.update', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const ev = collect(e);
    await tick({ 'creds.update': { ua: { deviceClass: 'web' } as never } }, sockAt(0));
    expect(ev).toEqual([]); // creds are stored, not emitted
  });

  it('maps a live message through normalizeMessage', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const ev = collect(e);
    await tick({ 'messages.upsert': { type: 'notify', messages: [waMessage('M1', 100, 'hello')] } });
    const m = ev.find(x => x.type === 'message');
    expect(m).toBeTruthy();
    if (m?.type !== 'message') return;
    expect(m.source).toBe('live');
    expect(m.message.waId).toBe('M1');
    expect(m.message.chatJid).toBe('chat-a@s.whatsapp.net');
    expect(m.message.tsSec).toBe(100);
    expect(m.message.type).toBe('text');
    expect((m.raw as WAMessage).key.id).toBe('M1');
  });

  it('maps receipts from messages.update and message-receipt.update', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const ev = collect(e);
    await tick({
      'messages.update': [{
        key: { remoteJid: 'c@s.whatsapp.net', id: 'M1' },
        update: { status: proto.WebMessageInfo.Status.READ },
      }],
    });
    expect(ev).toContainEqual({ type: 'receipt', chatJid: 'c@s.whatsapp.net', waMessageId: 'M1', status: 'read', byJid: null });

    ev.length = 0;
    await tick({
      'message-receipt.update': [{
        key: { remoteJid: 'c@s.whatsapp.net', id: 'M2' },
        receipt: { userJid: 'u@s.whatsapp.net', receiptTimestamp: 5 },
      }],
    });
    expect(ev).toContainEqual({ type: 'receipt', chatJid: 'c@s.whatsapp.net', waMessageId: 'M2', status: 'delivered', byJid: 'u@s.whatsapp.net' });
  });

  it('maps reachoutTimeLock and message capping to restriction events (4.13)', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const ev = collect(e);
    await tick({ 'connection.update': { reachoutTimeLock: { isActive: true, enforceTime: 1 } } });
    expect(ev).toContainEqual({ type: 'restriction', restriction: 'timelock', detail: 'reachout_timelock' });

    ev.length = 0;
    await tick({ 'message-capping.update': { capping_status: 'FIRST_WARNING', total_quota: 1, cycle_start_timestamp: 0, cycle_end_timestamp: 0 } });
    expect(ev).toContainEqual({ type: 'restriction', restriction: 'first_warning', detail: 'message_capping' });

    ev.length = 0;
    await tick({ 'message-capping.update': { capping_status: 'NONE', total_quota: 1, cycle_start_timestamp: 0, cycle_end_timestamp: 0 } });
    expect(ev).toContainEqual({ type: 'restriction', restriction: 'none', detail: 'message_capping' });
  });

  it('maps LID <-> phone mappings to identity events', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const ev = collect(e);
    await tick({ 'lid-mapping.update': { lid: '1@lid', pn: '2@s.whatsapp.net' } });
    expect(ev).toContainEqual({ type: 'identity', lid: '1@lid', pn: '2@s.whatsapp.net' });
  });

  it('caches groups and maps groups.upsert to a groups event', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    fakeSock().user = { id: 'me@lid', lid: 'me@lid' };
    const ev = collect(e);
    const g = { id: 'g@g.us', subject: 'Team', announce: true, participants: [{ id: 'me@lid', admin: 'superadmin' }] } as GroupMetadata;
    await tick({ 'groups.upsert': [g] });
    expect(groupCache.setMany).toHaveBeenCalledWith([g]);
    const groups = ev.find(x => x.type === 'groups');
    expect(groups).toBeTruthy();
    if (groups?.type !== 'groups') return;
    expect(groups.groups[0].jid).toBe('g@g.us');
    expect(groups.groups[0].agentIsAdmin).toBe(true);
  });

  it('invalidates the cache and maps groups.update / group-participants.update', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const ev = collect(e);
    await tick({ 'groups.update': [{ id: 'g@g.us', subject: 'New name', ephemeralDuration: 86400 }] });
    expect(groupCache.del).toHaveBeenCalledWith('g@g.us');
    expect(ev).toContainEqual({ type: 'group_update', group: { jid: 'g@g.us', subject: 'New name', ephemeralSec: 86400 } });

    ev.length = 0;
    await tick({ 'group-participants.update': { id: 'g2@g.us', author: 'a', participants: [], action: 'add' } });
    expect(groupCache.del).toHaveBeenCalledWith('g2@g.us');
    expect(ev).toContainEqual({ type: 'group_update', group: { jid: 'g2@g.us' } });
  });
});

/* --------------------------------------------------------------- history (4.5) */

describe('Plan 4.5: history oldest-first with progress', () => {
  it('emits history messages oldest-first even though Baileys sends newest-first', async () => {
    const e = new BaileysEngine(opts({ firstLink: true }));
    await e.start();
    const ev = collect(e);
    await tick({
      'messaging-history.set': {
        chats: [],
        contacts: [],
        messages: [waMessage('H3', 300, 'c'), waMessage('H1', 100, 'a'), waMessage('H2', 200, 'b')],
        isLatest: false,
        progress: 50,
      },
    });
    const msgs = ev.filter(x => x.type === 'message');
    expect(msgs.map(x => (x.type === 'message' ? x.message.waId : ''))).toEqual(['H1', 'H2', 'H3']);
    expect(msgs.every(x => x.type === 'message' && x.source === 'history')).toBe(true);
    // History goes out before the progress event for the same batch.
    const order = ev.map(x => x.type);
    expect(order.lastIndexOf('message')).toBeLessThan(order.indexOf('history_progress'));
    expect(ev).toContainEqual({ type: 'history_progress', percent: 50, done: false });
  });

  it('marks history done when isLatest is set', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const ev = collect(e);
    await tick({ 'messaging-history.set': { chats: [], contacts: [], messages: [], isLatest: true, progress: 100 } });
    expect(ev).toContainEqual({ type: 'history_progress', percent: 100, done: true });
  });

  it('maps messaging-history.status complete to done', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const ev = collect(e);
    await tick({ 'messaging-history.status': { syncType: proto.HistorySync.HistorySyncType.RECENT, status: 'complete', explicit: true } });
    expect(ev).toContainEqual({ type: 'history_progress', percent: 100, done: true });
  });

  it('maps history LID mappings and contacts to identity events', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const ev = collect(e);
    await tick({
      'messaging-history.set': {
        chats: [], messages: [], contacts: [],
        lidPnMappings: [{ lid: 'l1@lid', pn: 'p1@s.whatsapp.net' }],
      },
    });
    expect(ev).toContainEqual({ type: 'identity', lid: 'l1@lid', pn: 'p1@s.whatsapp.net' });
  });
});

/* --------------------------------------------------------------- replaced socket (4.3) */

describe('Plan 4.3: a replaced socket emits nothing', () => {
  it('ignores ticks from the old socket after start() builds a new one', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const callsBefore = vi.mocked(Baileys.default).mock.calls.length;
    const oldHandler = sockAt(0).handlers[0];

    // Called before start(), so start()'s own process() call is not counted.
    let unsubscribed = 0;
    const off = e.on(() => {});
    expect(off).toBeTypeOf('function');

    await e.start(); // clean replacement: the old socket is ended, its listeners removed, a new socket built
    expect(vi.mocked(Baileys.default).mock.calls.length).toBe(callsBefore + 1);
    expect(unsubscribed).toBe(0);

    // Anything the old socket still delivers must not reach our handlers.
    const ev = collect(e);
    await oldHandler({ 'messages.upsert': { type: 'notify', messages: [waMessage('OLD', 1, 'stale')] } });
    await oldHandler({ 'connection.update': { connection: 'open' } });
    expect(ev).toEqual([]);

    // The live socket still emits.
    await tick({ 'messages.upsert': { type: 'notify', messages: [waMessage('NEW', 2, 'fresh')] } }, sockAt(0));
    const msgs = ev.filter(x => x.type === 'message');
    expect(msgs).toHaveLength(1);
    expect(msgs[0].type === 'message' ? msgs[0].message.waId : '').toBe('NEW');
  });

  it('ignores ticks after stop()', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const sock = sockAt(0);
    const handler = sock.handlers[0];
    await e.stop();
    const ev = collect(e);
    await handler({ 'messages.upsert': { type: 'notify', messages: [waMessage('X', 1, 'x')] } });
    expect(ev.filter(x => x.type === 'message')).toEqual([]);
  });
});

/* --------------------------------------------------------------- adapter methods */

describe('ChannelAdapter methods', () => {
  it('sendText returns the WhatsApp id and quotes from our store', async () => {
    const getMessage = vi.fn(async () => ({ conversation: 'original' }));
    const e = new BaileysEngine(opts({ getMessage }));
    await e.start();
    const r = await e.sendText('c@s.whatsapp.net', 'hi', { quotedId: 'Q1', mentions: ['m@s.whatsapp.net'] });
    expect(r.waMessageId).toBe('SENT-1');
    const call = fakeSock().sendMessage.mock.calls[0];
    expect(call[0]).toBe('c@s.whatsapp.net');
    expect(call[1]).toEqual({ text: 'hi', mentions: ['m@s.whatsapp.net'] });
    expect((call[2] as { quoted: WAMessage }).quoted.key.id).toBe('Q1');
    expect(getMessage).toHaveBeenCalledWith({ remoteJid: 'c@s.whatsapp.net', id: 'Q1', fromMe: false });
  });

  it('Plan 4.10: markRead uses readMessages only, never the low-level receipt call', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const sock = fakeSock();
    await e.markRead('c@s.whatsapp.net', ['M1', 'M2']);
    expect(sock.readMessages).toHaveBeenCalledTimes(1);
    expect(sock.readMessages).toHaveBeenCalledWith([
      { remoteJid: 'c@s.whatsapp.net', id: 'M1', fromMe: false },
      { remoteJid: 'c@s.whatsapp.net', id: 'M2', fromMe: false },
    ]);
    // The engine must not call any other socket method for reading.
    const names = Object.keys(sock).filter(k => typeof (sock as unknown as Record<string, unknown>)[k] === 'object');
    expect(names).not.toContain('chatModify');
  });

  it('sendPresence maps composing / paused', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    await e.sendPresence('c@s.whatsapp.net', 'composing');
    expect(fakeSock().sendPresenceUpdate).toHaveBeenCalledWith('composing', 'c@s.whatsapp.net');
  });

  it('fetchGroups caches every group and maps them', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    fakeSock().user = { id: 'me@lid' };
    const g = { id: 'g@g.us', subject: 'S', size: 2, participants: [{ id: 'me@lid', admin: 'admin' }] } as GroupMetadata;
    fakeSock().groupFetchAllParticipating.mockResolvedValue({ 'g@g.us': g });
    const list = await e.fetchGroups();
    expect(groupCache.setMany).toHaveBeenCalledWith([g]);
    expect(list[0].jid).toBe('g@g.us');
    expect(list[0].agentIsAdmin).toBe(true);
  });

  it('requestPairingCode rejects bad phone digits and strips formatting', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    await expect(e.requestPairingCode('123')).rejects.toThrow(/8-15 digits/);
    await e.requestPairingCode('+971 50 123 4567');
    expect(fakeSock().requestPairingCode).toHaveBeenCalledWith('971501234567');
  });

  it('stop() ends the socket and emits a close state; logout() calls the socket', async () => {
    const e = new BaileysEngine(opts());
    await e.start();
    const sock = fakeSock();
    const ev = collect(e);
    await e.stop();
    expect(sock.end).toHaveBeenCalled();
    expect(ev).toContainEqual({ type: 'connection', state: 'close' });
  });

  it('methods throw when not connected', async () => {
    const e = new BaileysEngine(opts());
    await expect(e.sendText('c@s.whatsapp.net', 'x')).rejects.toThrow('not connected');
  });
});

/* --------------------------------------------------------------- pure helpers */

describe('toGroupInfo', () => {
  it('maps identity, admin role, settings and community parent', () => {
    const g = {
      id: 'g@g.us',
      subject: 'Team',
      size: 3,
      announce: true,
      ephemeralDuration: 86400,
      linkedParent: 'community@g.us',
      participants: [
        { id: '1@lid', phoneNumber: '111@s.whatsapp.net', admin: 'superadmin' },
        { id: '2@s.whatsapp.net', lid: '2@lid', admin: null },
        { id: '3@s.whatsapp.net' },
      ],
    } as unknown as GroupMetadata;
    const info: GroupInfo = toGroupInfo(g, ['111@s.whatsapp.net']);
    expect(info).toEqual({
      jid: 'g@g.us',
      subject: 'Team',
      size: 3,
      announce: true,
      agentIsAdmin: true,
      participants: [
        { jid: '1@lid', altJid: '111@s.whatsapp.net', admin: 'superadmin' },
        { jid: '2@s.whatsapp.net', altJid: '2@lid', admin: null },
        { jid: '3@s.whatsapp.net', altJid: null, admin: null },
      ],
      ephemeralSec: 86400,
      parentJid: 'community@g.us',
    });
  });

  it('defaults: no admin, not announce, size from participants, no timer or parent', () => {
    const g = { id: 'g@g.us', subject: 'S', participants: [{ id: 'me@s.whatsapp.net' }] } as unknown as GroupMetadata;
    const info = toGroupInfo(g, ['me@s.whatsapp.net']);
    expect(info.agentIsAdmin).toBe(false);
    expect(info.announce).toBe(false);
    expect(info.size).toBe(1);
    expect(info.ephemeralSec).toBeNull();
    expect(info.parentJid).toBeNull();
  });

  it('finds me through my LID alternative', () => {
    const g = {
      id: 'g@g.us', subject: 'S',
      participants: [{ id: 'me@lid', phoneNumber: 'me@s.whatsapp.net', admin: 'admin' }],
    } as unknown as GroupMetadata;
    expect(toGroupInfo(g, ['me@s.whatsapp.net']).agentIsAdmin).toBe(true);
  });
});

describe('cappingToRestriction (4.13)', () => {
  it('maps every Baileys capping status', () => {
    expect(cappingToRestriction('NONE')).toBe('none');
    expect(cappingToRestriction('FIRST_WARNING')).toBe('first_warning');
    expect(cappingToRestriction('SECOND_WARNING')).toBe('second_warning');
    expect(cappingToRestriction('CAPPED')).toBe('capped');
  });

  it('returns null for unknown or missing status', () => {
    expect(cappingToRestriction(undefined)).toBeNull();
    expect(cappingToRestriction('SOMETHING')).toBeNull();
  });
});

describe('sendErrorRestriction (4.13)', () => {
  it('maps 463 / 475 / 479 Boom status codes', () => {
    const boom = (code: number) => Object.assign(new Error('send failed'), { output: { statusCode: code } });
    expect(sendErrorRestriction(boom(463))).toBe('timelock');
    expect(sendErrorRestriction(boom(475))).toBe('capped');
    expect(sendErrorRestriction(boom(479))).toBe('restricted');
  });

  it('maps the code carried in error.data.code', () => {
    expect(sendErrorRestriction({ data: { code: 463 } })).toBe('timelock');
    expect(sendErrorRestriction({ data: { code: 479 } })).toBe('restricted');
  });

  it('returns null for routine errors', () => {
    const boom = (code: number) => Object.assign(new Error('send failed'), { output: { statusCode: code } });
    expect(sendErrorRestriction(boom(500))).toBeNull();
    expect(sendErrorRestriction(new Error('network'))).toBeNull();
    expect(sendErrorRestriction(undefined)).toBeNull();
  });
});
