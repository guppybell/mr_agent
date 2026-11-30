// Contract: apps/wa-session-host/test/lifecycle.test.ts (header comment). Plan 4.16; tables wa_chat_timers
// and message_expiry in 100_connector.sql. Deletions, edits and disappearing timers reach WhatsApp's
// promise: what the client or the agent removes is removed here too. View-once is never stored.
// Offline: FakeEngine, the SQL stand-in pipeline, local Postgres 55432.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createClient } from 'redis';
import { LocalKeyWrapper, DataKeys, FakeEngine } from '@mr-agent/wa-engine';
import { withTenant } from '@mr-agent/db';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { sqlPipeline } from './support/sql-pipeline';
import { Inbound, sweepDueMessages } from '../src/inbound';
import { applyRevoke, applyEdit, getChatTimer, setChatTimer, lifecycleEvent } from '../src/lifecycle';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const PREFIX = `test-j-mx2xtr4m-lifecycle-${Date.now()}`;
const MASTER = 'c'.repeat(64);

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
let redis: ReturnType<typeof createClient>;
let keys: DataKeys;
let engine: FakeEngine;

const PN = '971501112233@s.whatsapp.net';
const PN2 = '971504445566@s.whatsapp.net';
const GROUP = '120363099999@g.us';
const ts = (sec: number) => Math.floor(Date.now() / 1000) + sec;

const makeInbound = (s: { accountId: string; sessionId: string }) => new Inbound({
  pool: db.app, accountId: s.accountId, sessionId: s.sessionId, redis, keys,
  pipeline: sqlPipeline, engine, cachePrefix: PREFIX, mediaGapMs: 0,
});

const t = <T>(fn: (c: import('pg').PoolClient) => Promise<T>, s = A) => withTenant(db.app, s.accountId, fn);
const tB = <T>(fn: (c: import('pg').PoolClient) => Promise<T>) => withTenant(db.app, B.accountId, fn);

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
  redis = createClient({ url: REDIS_URL });
  await redis.connect();
  keys = new DataKeys(new LocalKeyWrapper(MASTER));
  engine = new FakeEngine();
  await engine.start();
}, 60_000);

afterAll(async () => {
  await engine?.stop();
  await redis?.quit().catch(() => {});
  await db?.drop();
});

const messageRow = (id: string, s = A) => withTenant(db.app, s.accountId, c => c.query<{
  text: string | null; status: string; edited: boolean; seq: string | null; chat_id: string;
}>('SELECT text, status, edited, seq, chat_id FROM messages WHERE id = $1', [id]));

describe('delete for everyone (revoke)', () => {
  it('clears the text, keeps a deleted marker in place, and drops the raw copy', async () => {
    const inbound = makeInbound(A);
    const r = await inbound.handleMessage(engine.receive({ waId: 'REV-1', chatJid: PN, senderJid: PN, text: 'i take it back' }), { source: 'live' });
    expect(r.status).toBe('inserted');
    expect((await messageRow(r.messageId!)).rows[0].text).toBe('i take it back');

    const revoked = await inbound.handleMessage(
      engine.receive({ waId: 'REV-1-PROTO', chatJid: PN, senderJid: PN, type: 'revoke', targetId: 'REV-1', text: null }),
      { source: 'live' });
    expect(revoked.status).toBe('handled');
    expect(revoked.messageId).toBe(r.messageId);
    const row = (await messageRow(r.messageId!)).rows[0];
    expect(row.text).toBeNull();
    expect(row.status).toBe('deleted');
    expect(row.seq).toBe(String(r.seq));
    expect(await inbound.getMessage({ id: 'REV-1' })).toBeUndefined();
    expect((await t(c => c.query("SELECT 1 FROM wa_raw_messages WHERE wa_message_id = 'REV-1-PROTO'")).then(x => x.rows.length))).toBe(0);

    // Ids only reach the screens.
    const ev = await t(c => c.query<{ type: string; payload_ref: Record<string, unknown> }>(
      'SELECT type, payload_ref FROM ui_events WHERE session_id = $1', [A.sessionId]));
    const upd = ev.rows.find(x => x.type === 'message.updated' && x.payload_ref.messageId === r.messageId);
    expect(upd?.payload_ref).toEqual({ type: 'message.updated', chatId: r.chatId, messageId: r.messageId, status: 'deleted' });
    expect(JSON.stringify(ev.rows)).not.toContain('take it back');
  });

  it('cancels drafts built on the message through the hook', async () => {
    const inbound = makeInbound(A);
    const r = await inbound.handleMessage(engine.receive({ waId: 'REV-2', chatJid: PN, senderJid: PN, text: 'draft this' }), { source: 'live' });
    const stale: string[] = [];
    const inbound2 = new Inbound({
      pool: db.app, accountId: A.accountId, sessionId: A.sessionId, redis, keys, pipeline: sqlPipeline, engine,
      cachePrefix: PREFIX, mediaGapMs: 0,
      drafts: { async invalidate(_db, _accountId, _sessionId, messageId) { stale.push(messageId); } },
    });
    const revoked = await inbound2.handleMessage(
      engine.receive({ waId: 'REV-2-PROTO', chatJid: PN, senderJid: PN, type: 'revoke', targetId: 'REV-2' }), { source: 'live' });
    expect(revoked.status).toBe('handled');
    expect(stale).toEqual([r.messageId]);
  });

  it('removes media pointers (and the objects when a store is given)', async () => {
    const inbound = makeInbound(A);
    const r = await inbound.handleMessage(engine.receive({ waId: 'REV-M', chatJid: PN, senderJid: PN, type: 'image', text: null }), { source: 'live' });
    expect(r.status).toBe('inserted');
    const msgId = r.messageId!;
    await t(c => c.query(
      `INSERT INTO media_objects (account_id, session_id, message_id, s3_key, sha256) VALUES ($1, $2, $3, 'k/1.jpg', 'x')`,
      [A.accountId, A.sessionId, msgId]));
    const deleted: string[] = [];
    const out = await t(c => applyRevoke({ db: c, accountId: A.accountId, sessionId: A.sessionId }, 'REV-M', {
      media: async (_db, key) => { deleted.push(key); },
    }));
    expect(out.revoked).toBe(true);
    expect(out.mediaDeleted).toBe(true);
    expect(deleted).toEqual(['k/1.jpg']);
    const mo = await t(c => c.query('SELECT 1 FROM media_objects WHERE message_id = $1', [msgId]));
    expect(mo.rows.length).toBe(0);
  });

  it('deletes our own copy for everyone when the agent revokes, and ignores unknown targets', async () => {
    const inbound = makeInbound(A);
    await inbound.handleMessage(engine.receive({ waId: 'MINE-1', chatJid: PN2, senderJid: null, fromMe: true, text: 'oops' }), { source: 'live' });
    const r = await inbound.handleMessage(
      engine.receive({ waId: 'MINE-1-PROTO', chatJid: PN2, senderJid: null, fromMe: true, type: 'revoke', targetId: 'MINE-1' }), { source: 'live' });
    expect(r.status).toBe('handled');
    expect(engine.deleted.map(x => x.waMessageId)).toContain('MINE-1');
    expect(await inbound.handleMessage(engine.receive({ waId: 'R-X', chatJid: PN, senderJid: PN, type: 'revoke', targetId: 'NOT-STORED' }), { source: 'live' }))
      .toMatchObject({ status: 'ignored' });
  });
});

describe('edits', () => {
  it('replaces the text, keeps the edited marker and marks drafts stale', async () => {
    const stale: string[] = [];
    const inbound = new Inbound({
      pool: db.app, accountId: A.accountId, sessionId: A.sessionId, redis, keys, pipeline: sqlPipeline, engine,
      cachePrefix: PREFIX, mediaGapMs: 0,
      drafts: { async invalidate(_db, _accountId, _sessionId, messageId) { stale.push(messageId); } },
    });
    const r = await inbound.handleMessage(engine.receive({ waId: 'EDIT-1', chatJid: PN, senderJid: PN, text: 'price is 100' }), { source: 'live' });
    const e = await inbound.handleMessage(
      engine.receive({ waId: 'EDIT-1-PROTO', chatJid: PN, senderJid: PN, type: 'edit', targetId: 'EDIT-1', text: 'price is 120' }),
      { source: 'live' });
    expect(e.status).toBe('handled');
    const row = (await messageRow(r.messageId!)).rows[0];
    expect(row.text).toBe('price is 120');
    expect(row.edited).toBe(true);
    expect(stale).toEqual([r.messageId]);
    // One message row, not a second one for the edit.
    expect((await t(c => c.query("SELECT 1 FROM messages WHERE wa_message_id IN ('EDIT-1', 'EDIT-1-PROTO')"))).rows.length).toBe(1);
    const ev = await t(c => c.query<{ type: string; payload_ref: Record<string, unknown> }>(
      "SELECT type, payload_ref FROM ui_events WHERE type = 'message.updated' AND payload_ref->>'messageId' = $1", [r.messageId]));
    expect(ev.rows[0].payload_ref.status).toBe('edited');
  });

  it('applyEdit returns edited=false for an unknown message', async () => {
    const r = await t(c => applyEdit({ db: c, accountId: A.accountId, sessionId: A.sessionId }, 'NOPE', 'x'));
    expect(r).toEqual({ edited: false, messageId: null, chatId: null });
  });
});

describe('disappearing messages', () => {
  it('sets the timer, expires stored messages from their WhatsApp time, and turns off cleanly', async () => {
    const inbound = makeInbound(A);
    const old = await inbound.handleMessage(engine.receive({ waId: 'DIS-1', chatJid: PN, senderJid: PN, text: 'before', tsSec: ts(-3600) }), { source: 'live' });
    const chatId = old.chatId!;
    const applied = await t(c => setChatTimer({ db: c, accountId: A.accountId, sessionId: A.sessionId }, chatId, 3600));
    expect(applied).toBeGreaterThanOrEqual(1);
    expect(await t(c => getChatTimer({ db: c }, chatId))).toBe(3600);
    const exp = await t(c => c.query<{ delta: number }>(
      `SELECT extract(epoch FROM e.expires_at) - extract(epoch FROM m.wa_ts) AS delta
         FROM message_expiry e JOIN messages m ON m.id = e.message_id WHERE e.message_id = $1`,
      [old.messageId]));

    expect(Math.round(Number(exp.rows[0].delta))).toBe(3600);

    // A new message in the chat gets its own expiry (wa_ts + timer) at once.
    const fresh = await inbound.handleMessage(engine.receive({ waId: 'DIS-2', chatJid: PN, senderJid: PN, text: 'after' }), { source: 'live' });
    const exp2 = await t(c => c.query('SELECT 1 FROM message_expiry WHERE message_id = $1', [fresh.messageId]));
    expect(exp2.rows.length).toBe(1);

    // Timer off: rows go.
    expect(await t(c => setChatTimer({ db: c, accountId: A.accountId, sessionId: A.sessionId }, chatId, 0))).toBe(0);
    expect(await t(c => getChatTimer({ db: c }, chatId))).toBeNull();
    const left = await t(c => c.query('SELECT 1 FROM message_expiry WHERE message_id = $1', [fresh.messageId]));
    expect(left.rows.length).toBe(0);
  });

  it('applies an ephemeral_setting event from WhatsApp to the chat', async () => {
    const inbound = makeInbound(A);
    const m = await inbound.handleMessage(engine.receive({ waId: 'ES-1', chatJid: PN2, senderJid: PN2, text: 'hi' }), { source: 'live' });
    await inbound.handleMessage(engine.receive({ waId: 'ES-SET', chatJid: PN2, senderJid: PN2, type: 'ephemeral_setting', expirationSec: 86400 }), { source: 'live' });
    const row = (await messageRow(m.messageId!)).rows[0];
    expect(await t(c => getChatTimer({ db: c }, row.chat_id))).toBe(86400);
  });

  it('sweeps due messages per account (accounts_with_expired_messages), tenants kept apart', async () => {
    const inbound = makeInbound(A);
    const r = await inbound.handleMessage(engine.receive({ waId: 'SWEEP-1', chatJid: GROUP, isGroup: true, senderJid: '1@lid', text: 'gone' }), { source: 'live' });
    await t(c => c.query(
      "INSERT INTO message_expiry (message_id, account_id, expires_at) VALUES ($1, $2, now() - interval '1 second')",
      [r.messageId, A.accountId]));
    // A message of B that is not due must survive.
    const b = await makeInbound(B).handleMessage(engine.receive({ waId: 'B-1', chatJid: PN, senderJid: PN, text: 'keep' }), { source: 'live' });
    expect(b.status).toBe('inserted');

    const out = await sweepDueMessages(db.app);
    expect(out.accounts).toBe(1);
    expect(out.messages).toBeGreaterThanOrEqual(1);
    expect((await messageRow(r.messageId!)).rows.length).toBe(0);
    expect((await messageRow(b.messageId!, B)).rows.length).toBe(1);
    // Not due any more: the next sweep finds no account.
    const again = await sweepDueMessages(db.app);
    expect(again.accounts).toBe(0);
  });
});

describe('view-once', () => {
  it('is never stored: no media, no raw copy, no text', async () => {
    const inbound = makeInbound(A);
    const r = await inbound.handleMessage(engine.receive({
      waId: 'VO-9', chatJid: PN, senderJid: PN, type: 'image', text: 'shh', viewOnce: true,
      media: { mimetype: 'image/jpeg', fileName: null, sizeBytes: 3, seconds: null },
    }), { source: 'live' });
    expect(r.status).toBe('inserted');
    await inbound.drainMedia();
    expect((await t(c => c.query('SELECT 1 FROM media_objects WHERE message_id = $1', [r.messageId])).then(x => x.rows.length))).toBe(0);
    expect((await t(c => c.query("SELECT 1 FROM wa_raw_messages WHERE wa_message_id = 'VO-9'")).then(x => x.rows.length))).toBe(0);
    expect((await messageRow(r.messageId!)).rows[0].text).toBeNull();
  });
});

describe('lifecycle events', () => {
  it('carries ids only', () => {
    const e = lifecycleEvent('revoked', 'chat-1', 'msg-1');
    expect(e).toEqual({ type: 'message.updated', chatId: 'chat-1', messageId: 'msg-1', status: 'deleted' });
    expect(lifecycleEvent('edited', 'chat-1', 'msg-1')).toEqual({ type: 'message.updated', chatId: 'chat-1', messageId: 'msg-1', status: 'edited' });
  });
});
