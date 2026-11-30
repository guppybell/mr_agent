// Contract: apps/wa-session-host/test/inbound.test.ts (header comment). Plan 8.2 steps 1-3, 4.7, 4.8;
// contract docs/sessions/S1-connector.md. Offline: FakeEngine from @mr-agent/wa-engine, the SQL stand-in
// for S2's pipeline functions (test/support/sql-pipeline.ts), local Postgres 55432, Redis 6379, S3 :9000.
// Every query runs through withTenant (RLS). Tests use a unique Redis prefix and S3 prefix per run.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from 'redis';
import { S3Client } from '@aws-sdk/client-s3';
import { LocalKeyWrapper, DataKeys, FakeEngine } from '@mr-agent/wa-engine';
import { withTenant } from '@mr-agent/db';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { sqlPipeline } from './support/sql-pipeline';
import type { PipelineFns } from '../src/pipeline-port';
import { Inbound, sweepDueMessages } from '../src/inbound';
import { createMediaStore, type MediaStore } from '../src/media';
import { PrivateChatList } from '../src/private-list';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const PREFIX = `test-j-mx2xtr4m-inbound-${Date.now()}`;
const MASTER = 'a'.repeat(63) + 'b';

const s3Creds = (): { accessKey: string; secretKey: string } => {
  const cfg = JSON.parse(readFileSync(join(process.cwd(), 'infra', 's3', 's3.json'), 'utf8')) as {
    identities: { credentials: { accessKey: string; secretKey: string }[] }[];
  };
  const c = cfg.identities[0].credentials[0];
  return { accessKey: c.accessKey, secretKey: c.secretKey };
};

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
let redis: ReturnType<typeof createClient>;
let store: MediaStore;
let keys: DataKeys;
let engine: FakeEngine;
/** How many times the pipeline's ingest was called (privacy gate: zero for a private chat). */
let ingestCalls = 0;

const pipeline: PipelineFns = {
  ...sqlPipeline,
  async ingestMessage(c, accountId, i) {
    ingestCalls++;
    return await sqlPipeline.ingestMessage(c, accountId, i);
  },
};

const makeInbound = (s: { accountId: string; sessionId: string }) => new Inbound({
  pool: db.app, accountId: s.accountId, sessionId: s.sessionId, redis, keys, pipeline,
  engine, media: store, cachePrefix: PREFIX, mediaGapMs: 0,
});

const t = <T>(fn: (c: import('pg').PoolClient) => Promise<T>, s = A) => withTenant(db.app, s.accountId, fn);

const ts = (sec: number) => Math.floor(Date.now() / 1000) + sec;
const PN = '971501234567@s.whatsapp.net';
const PN2 = '971509999999@s.whatsapp.net';
const LID = '777000111@lid';
const GROUP = '120363012345@g.us';

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
  redis = createClient({ url: REDIS_URL });
  await redis.connect();
  const creds = s3Creds();
  // The local Object Storage (SeaweedFS) needs path style and the dev credentials from infra/s3/s3.json.
  store = createMediaStore({
    prefix: PREFIX, endpoint: 'http://localhost:9000',
    client: new S3Client({
      region: 'us-east-1', endpoint: 'http://localhost:9000', forcePathStyle: true,
      credentials: { accessKeyId: creds.accessKey, secretAccessKey: creds.secretKey },
    }),
  });
  await store.ensureBucket();
  keys = new DataKeys(new LocalKeyWrapper(MASTER));
  engine = new FakeEngine();
  await engine.start();
}, 90_000);

afterAll(async () => {
  await engine?.stop();
  await redis?.quit().catch(() => {});
  await db?.drop();
});

describe('privacy gate (8.2 step 1)', () => {
  // Every test starts from a metadata-only meta event (invalidate): a stale list is never trusted.
  beforeEach(async () => { await PrivateChatList.invalidateIn(redis, A.sessionId, PREFIX); await PrivateChatList.invalidateIn(redis, B.sessionId, PREFIX); });

  it('drops a message of a private chat before anything is stored, and logs nothing', async () => {
    const logSpy: string[] = [];
    const origLog = console.log, origInfo = console.info, origWarn = console.warn, origErr = console.error;
    const capture = (...args: unknown[]) => { logSpy.push(args.map(String).join(' ')); };
    console.log = capture; console.info = capture; console.warn = capture; console.error = capture;
    let res;
    try {
      // A second, not private chat first, so the cached list is loaded.
      const list = new PrivateChatList(redis, A.sessionId, 60, PREFIX);
      await t(c => list.refresh(c));
      await t(c => c.query(
        "INSERT INTO chats (account_id, session_id, jid, kind, privacy) VALUES ($1, $2, $3, 'dm', 'private')",
        [A.accountId, A.sessionId, PN2]));
      await list.invalidate();

      const inbound = makeInbound(A);
      const before = ingestCalls;
      res = await inbound.handleMessage(engine.receive({ waId: 'PRIV-1', chatJid: PN2, senderJid: PN2, text: 'secret text' }), { source: 'live' });
      expect(res.status).toBe('dropped_private');
      expect(ingestCalls - before).toBe(0);
    } finally {
      console.log = origLog; console.info = origInfo; console.warn = origWarn; console.error = origErr;
    }
    expect(res?.status).toBe('dropped_private');
    const chats = await t(c => c.query('SELECT id FROM chats WHERE session_id = $1 AND jid = $2', [A.sessionId, PN2]));
    expect(chats.rows.length).toBe(1);
    const msgs = await t(c => c.query(
      'SELECT 1 FROM messages m JOIN chats ch ON ch.id = m.chat_id WHERE ch.jid = $1', [PN2]));
    expect(msgs.rows.length).toBe(0);
    const raws = await t(c => c.query("SELECT 1 FROM wa_raw_messages WHERE wa_message_id = 'PRIV-1'"));
    expect(raws.rows.length).toBe(0);
    expect(logSpy.join('\n')).not.toContain('secret text');
    expect(logSpy.join('\n')).not.toContain('971509999999');
  });

  it('is private through the person\'s other id, and invalidate() makes a chat public again', async () => {
    // A session of its own, so the list state of the other tests cannot matter.
    const s = await seedAccount(db, 'alias');
    const tx = <T>(fn: (c: import('pg').PoolClient) => Promise<T>) => withTenant(db.app, s.accountId, fn);
    const list = new PrivateChatList(redis, s.sessionId, 60, PREFIX);
    // The chat stored under the LID is private.
    await tx(c => c.query(
      "INSERT INTO chats (account_id, session_id, jid, kind, privacy) VALUES ($1, $2, $3, 'dm', 'private')",
      [s.accountId, s.sessionId, LID]));
    await list.invalidate();
    const inbound = makeInbound(s);
    const before = ingestCalls;
    const drop = await inbound.handleMessage(engine.receive({ waId: 'PRIV-2', chatJid: PN, senderJid: PN, senderAltJid: LID, text: 'x' }), { source: 'live' });
    // canonicalChatJid finds the LID chat, so the chat resolves to the LID one and is private.
    expect(drop.status).toBe('dropped_private');
    expect(ingestCalls - before).toBe(0);

    // The agent makes the LID chat normal: whoever changes chats.privacy invalidates the list.
    await tx(c => c.query("UPDATE chats SET privacy = 'normal' WHERE session_id = $1 AND jid = $2", [s.sessionId, LID]));
    await PrivateChatList.invalidateIn(redis, s.sessionId, PREFIX);
    const ok = await inbound.handleMessage(engine.receive({ waId: 'PUB-1', chatJid: LID, senderJid: LID, text: 'now visible' }), { source: 'live' });
    expect(ok.status).toBe('inserted');
    expect(ingestCalls - before).toBe(1);
  });

  it('reads the list from Redis after the first load, and the gate shared by the list reads Postgres once', async () => {
    // Its own prefix, so the assertion on the exact Redis key proves the prefix is honoured.
    const prefix = `${PREFIX}-redis`;
    const session = B.sessionId;
    await PrivateChatList.invalidateIn(redis, session, prefix);
    const list = new PrivateChatList(redis, session, 60, prefix);
    const entries = await withTenant(db.app, B.accountId, c => list.refresh(c));
    expect(entries).toEqual([]);
    expect(await redis.exists(`wa:private:${session}`)).toBe(0);
    expect(await redis.exists(`${prefix}:wa:private:${session}`)).toBe(1);
    const other = new PrivateChatList(redis, session, 60, prefix);
    expect(await withTenant(db.app, B.accountId, c => other.isPrivate(c, '1@s.whatsapp.net'))).toBe(false);
    expect(other.loaded).toBe(true);
    // A new instance reads the cached list even though the database changed underneath it.
    await withTenant(db.app, B.accountId, c => c.query(
      "INSERT INTO chats (account_id, session_id, jid, kind, privacy) VALUES ($1, $2, '2@s.whatsapp.net', 'dm', 'private')",
      [B.accountId, session]));
    const fresh = new PrivateChatList(redis, session, 60, prefix);
    expect(await withTenant(db.app, B.accountId, c => fresh.isPrivate(c, '2@s.whatsapp.net'))).toBe(false);
    await other.invalidate();
    expect(await redis.exists(`${prefix}:wa:private:${session}`)).toBe(0);
    // After invalidate() every instance of this process re-reads from Postgres.
    expect(await withTenant(db.app, B.accountId, c => fresh.isPrivate(c, '2@s.whatsapp.net'))).toBe(true);
  });
});

describe('ingest, identity and the encrypted raw copy (8.2 steps 2-3, 4.7)', () => {
  it('stores once, numbers live messages, and keeps the raw message encrypted for getMessage', async () => {
    const inbound = makeInbound(A);
    const m1 = engine.receive({ waId: 'LIVE-1', chatJid: PN, senderJid: PN, text: 'hello', tsSec: ts(-5) });
    const r1 = await inbound.handleMessage(m1, { source: 'live', raw: { key: { id: 'LIVE-1', remoteJid: PN }, message: { conversation: 'hello' } } });
    expect(r1.status).toBe('inserted');
    expect(r1.seq).toBeGreaterThanOrEqual(0);
    const r2 = await inbound.handleMessage(m1, { source: 'live' });
    expect(r2.status).toBe('duplicate');
    expect(r2.messageId).toBe(r1.messageId);

    const rows = await t(c => c.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM messages WHERE chat_id = $1', [r1.chatId]));
    expect(rows.rows[0].n).toBe('1');

    // The raw row is ciphertext only; getMessage returns the original.
    const raw = await t(c => c.query<{ ciphertext: Buffer }>("SELECT ciphertext FROM wa_raw_messages WHERE wa_message_id = 'LIVE-1'"));
    expect(raw.rows[0].ciphertext.toString('utf8')).not.toContain('hello');
    const got = await inbound.getMessage({ remoteJid: PN, id: 'LIVE-1' }) as { key: { id: string } };
    expect(got.key.id).toBe('LIVE-1');
    expect(await inbound.getMessage({ id: 'NOPE' })).toBeUndefined();

    // Identity: one person for the phone id and its LID.
    await inbound.handleMessage(engine.receive({ waId: 'LIVE-2', chatJid: PN, senderJid: PN, senderAltJid: LID, text: 'again' }), { source: 'live' });
    const ids = await t(c => c.query<{ jid: string; person_id: string }>(
      'SELECT jid, person_id FROM person_identities WHERE session_id = $1 AND jid = ANY($2)', [A.sessionId, [PN, LID]]));
    expect(ids.rows.length).toBe(2);
    expect(ids.rows[0].person_id).toBe(ids.rows[1].person_id);
  });

  it('files history without a seq and without a work item (backfill, never work)', async () => {
    const inbound = makeInbound(A);
    const r = await inbound.handleMessage(engine.receive({ waId: 'HIST-1', chatJid: PN, senderJid: PN, text: 'old', tsSec: ts(-86400 * 30) }, 'history'), { source: 'history' });
    expect(r.status).toBe('inserted');
    expect(r.seq).toBeNull();
    const work = await t(c => c.query('SELECT 1 FROM inbox_work WHERE message_id = $1', [r.messageId]));
    expect(work.rows.length).toBe(0);
  });

  it('emits UI events with ids only', async () => {
    const inbound = makeInbound(A);
    const r = await inbound.handleMessage(engine.receive({ waId: 'EV-1', chatJid: PN, senderJid: PN, text: 'please do not leak me' }), { source: 'live' });
    const ev = await t(c => c.query<{ type: string; payload_ref: Record<string, unknown> }>(
      'SELECT type, payload_ref FROM ui_events WHERE session_id = $1 ORDER BY seq', [A.sessionId]));
    const types = ev.rows.map(x => x.type);
    expect(types).toContain('message.new');
    const mine = ev.rows.find(x => x.type === 'message.new' && x.payload_ref.messageId === r.messageId);
    expect(mine?.payload_ref).toEqual({ type: 'message.new', chatId: r.chatId, messageId: r.messageId });
    expect(JSON.stringify(ev.rows)).not.toContain('please do not leak me');
  });

  it('keeps tenants apart (RLS)', async () => {
    const other = await withTenant(db.app, B.accountId, c => c.query("SELECT 1 FROM wa_raw_messages WHERE wa_message_id = 'LIVE-1'"));
    expect(other.rows.length).toBe(0);
  });
});

describe('media (4.8)', () => {
  it('downloads one-to-one live media at once into the media bucket, content-addressed', async () => {
    const inbound = makeInbound(A);
    engine.media.set('IMG-1', Buffer.from('jpeg-bytes-1'));
    const r = await inbound.handleMessage(engine.receive({
      waId: 'IMG-1', chatJid: PN, senderJid: PN, type: 'image', text: null,
      media: { mimetype: 'image/jpeg', fileName: null, sizeBytes: 12, seconds: null },
    }), { source: 'live' });
    expect(r.status).toBe('inserted');
    await inbound.drainMedia();
    const mo = await t(c => c.query<{ s3_key: string; sha256: string; mimetype: string }>(
      'SELECT s3_key, sha256, mimetype FROM media_objects WHERE message_id = $1', [r.messageId]));
    expect(mo.rows.length).toBe(1);
    expect(mo.rows[0].s3_key).toBe(`${A.accountId}/${mo.rows[0].sha256}.jpg`);
    expect(store.bucket).toBe('media');
    const bytes = await store.get(mo.rows[0].s3_key);
    expect(bytes.toString()).toBe('jpeg-bytes-1');
  });

  it('never downloads group or history media until asked, then stores it', async () => {
    const inbound = makeInbound(A);
    engine.media.set('GRP-1', Buffer.from('group-bytes'));
    const r = await inbound.handleMessage(engine.receive({
      waId: 'GRP-1', chatJid: GROUP, isGroup: true, senderJid: LID, type: 'image', text: null,
      media: { mimetype: 'image/png', fileName: null, sizeBytes: 11, seconds: null },
    }), { source: 'live' });
    expect(r.status).toBe('inserted');
    await inbound.drainMedia();
    const none = await t(c => c.query('SELECT 1 FROM media_objects WHERE message_id = $1', [r.messageId]));
    expect(none.rows.length).toBe(0);

    const saved = await inbound.downloadMedia(r.messageId!, 'image/png');
    expect(saved?.s3Key).toMatch(new RegExp(`^${A.accountId}/[0-9a-f]{64}\\.png$`));
    expect((await store.get(saved!.s3Key)).toString()).toBe('group-bytes');
  });

  it('never stores view-once media, and never stores it in the raw table either', async () => {
    const inbound = makeInbound(A);
    engine.media.set('VO-1', Buffer.from('view-once-bytes'));
    const r = await inbound.handleMessage(engine.receive({
      waId: 'VO-1', chatJid: PN, senderJid: PN, type: 'image', text: 'caption', viewOnce: true,
      media: { mimetype: 'image/jpeg', fileName: null, sizeBytes: 15, seconds: null },
    }), { source: 'live' });
    expect(r.status).toBe('inserted');
    await inbound.drainMedia();
    const mo = await t(c => c.query('SELECT 1 FROM media_objects WHERE message_id = $1', [r.messageId]));
    expect(mo.rows.length).toBe(0);
    const raw = await t(c => c.query("SELECT 1 FROM wa_raw_messages WHERE wa_message_id = 'VO-1'"));
    expect(raw.rows.length).toBe(0);
    expect(await inbound.downloadMedia(r.messageId!)).toBeNull();
    const text = await t(c => c.query<{ text: string | null }>('SELECT text FROM messages WHERE id = $1', [r.messageId]));
    expect(text.rows[0].text).toBeNull();
  });
});

describe('expiry sweeper (4.16, accounts_with_expired_messages)', () => {
  it('deletes due messages across tenants and leaves the rest', async () => {
    const chat = await t(c => c.query<{ id: string }>(
      "INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, '1203@g.us', 'group') RETURNING id",
      [A.accountId, A.sessionId]));
    const chatId = chat.rows[0].id;
    const msg = await t(c => c.query<{ id: string }>(
      `INSERT INTO messages (account_id, session_id, chat_id, wa_message_id, seq, sender_jid, from_me, source, type, text)
       VALUES ($1, $2, $3, 'EXP-1', 900, $4, false, 'live', 'text', 'to vanish') RETURNING id`,
      [A.accountId, A.sessionId, chatId, LID]));
    await t(c => c.query(
      "INSERT INTO message_expiry (message_id, account_id, expires_at) VALUES ($1, $2, now() - interval '1 minute')",
      [msg.rows[0].id, A.accountId]));
    // B has nothing due: the list must not include B.
    const out = await sweepDueMessages(db.app);
    expect(out.accounts).toBe(1);
    expect(out.messages).toBeGreaterThanOrEqual(1);
    const left = await t(c => c.query('SELECT 1 FROM messages WHERE id = $1', [msg.rows[0].id]));
    expect(left.rows.length).toBe(0);
  });
});

