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

// Additive trigger (not DDL), so the store transaction sees it under RLS: it makes recordIdentity fail for
// one session (given in that store transaction's app.fail_identity setting). The jid is a real PN, so
// recordIdentity really tries to write it; without a SAVEPOINT the failed insert aborts the whole store.
// afterAll drops the trigger and function again.
const ID_FAIL_TRIGGER = 'inbound_test_id_fail';
const ID_FAIL_SQL = `(current_setting('app.fail_identity', true)::jsonb ->> 'session')::uuid`;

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
  // The identity-failure test needs a real failing insert inside the store transaction: a trigger raises
  // only for the session in app.fail_identity (a setting the test's pipeline writes, like app.account_id).
  // Created as the owner, as seedAccount does; app_user never has DDL rights.
  const o = await db.owner.connect();
  try {
    await o.query(`CREATE OR REPLACE FUNCTION ${ID_FAIL_TRIGGER}() RETURNS trigger AS $fn$
      BEGIN
        IF NEW.session_id = ${ID_FAIL_SQL} THEN RAISE EXCEPTION 'test: identity write refused'; END IF;
        RETURN NEW;
      END $fn$ LANGUAGE plpgsql`);
    await o.query(`CREATE TRIGGER ${ID_FAIL_TRIGGER} BEFORE INSERT ON person_identities
      FOR EACH ROW EXECUTE FUNCTION ${ID_FAIL_TRIGGER}()`);
  } finally {
    o.release();
  }
  await engine.start();
}, 90_000);

afterAll(async () => {
  const o = await db?.owner.connect().catch(() => null);
  if (o) {
    try {
      await o.query(`DROP TRIGGER IF EXISTS ${ID_FAIL_TRIGGER} ON person_identities`);
      await o.query(`DROP FUNCTION IF EXISTS ${ID_FAIL_TRIGGER}()`);
    } finally {
      o.release();
    }
  }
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

/** Polls until the condition holds (timeout 15 s): the suite runs in parallel against one Postgres, Redis and S3. */
const waitFor = async (cond: () => Promise<boolean> | boolean, ms = 15_000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (await cond()) return; } catch { /* a poll that throws is just not there yet */ }
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('condition not reached');
};

describe('media (4.8)', () => {
  // The whole suite shares one Postgres, Redis and S3: everything this test touches (its own chat and
  // person jids, its wa id, its bytes and therefore its content hash) is unique per run.
  it('downloads one-to-one live media at once into the media bucket, content-addressed', { timeout: 30_000 }, async () => {
    const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    const WA_ID = `IMG-${RUN}`;
    // A valid E.164 local part (5-14 digits) that no other file can produce: a chat and person of its own.
    const digits = [...Buffer.from(RUN)].map(b => b % 10).join('').slice(0, 12);
    const JID = `971${5}${digits.padStart(11, '0').slice(0, 11)}@s.whatsapp.net`;
    const BYTES = Buffer.from(`jpeg-bytes-${RUN}`);
    // mediaKey(accountId, sha256Hex(BYTES), 'image/jpeg') in src/media.ts, computed here so nothing is read early.
    const { createHash } = await import('node:crypto');
    const KEY = `${A.accountId}/${createHash('sha256').update(BYTES).digest('hex')}.jpg`;

    const inbound = makeInbound(A);
    engine.media.set(WA_ID, BYTES);
    const r = await inbound.handleMessage(engine.receive({
      waId: WA_ID, chatJid: JID, senderJid: JID, type: 'image', text: null,
      media: { mimetype: 'image/jpeg', fileName: null, sizeBytes: BYTES.length, seconds: null },
    }), { source: 'live' });
    expect(r.status).toBe('inserted');
    await inbound.drainMedia();
    // The download is queued behind the store: poll for its pointer (a drained chain still never waits lazily).
    let mo: { s3_key: string; sha256: string; mimetype: string } | undefined;
    await waitFor(async () => {
      const q = await t(c => c.query<{ s3_key: string; sha256: string; mimetype: string }>(
        'SELECT s3_key, sha256, mimetype FROM media_objects WHERE session_id = $1 AND message_id = $2',
        [A.sessionId, r.messageId]));
      mo = q.rows[0];
      return q.rows.length === 1;
    });
    expect(mo!.s3_key).toBe(KEY);
    expect(mo!.s3_key).toBe(`${A.accountId}/${mo!.sha256}.jpg`);
    expect(mo!.mimetype).toBe('image/jpeg');
    expect(store.bucket).toBe('media');
    const bytes = await store.get(KEY);
    expect(bytes.toString()).toBe(BYTES.toString());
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

describe('never miss: failures are retried, order is kept, last failure is reported (8.2)', () => {
  /** The whole test file's output, so a "no text in logs" claim is checked too. */
  const captureOutput = () => {
    const lines: string[] = [];
    const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    const take = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
    console.log = take; console.info = take; console.warn = take; console.error = take;
    return {
      lines,
      restore: () => { console.log = orig.log; console.info = orig.info; console.warn = orig.warn; console.error = orig.error; },
    };
  };

  const inboundWith = (
    s: { accountId: string; sessionId: string },
    extra: { pipeline?: PipelineFns; onFailed?: (f: import('../src/inbound').InboundFailure) => void; redis?: import('../src/private-list').RedisClient },
  ) => new Inbound({
    pool: db.app, accountId: s.accountId, sessionId: s.sessionId, redis: extra.redis ?? redis, keys,
    pipeline: extra.pipeline ?? pipeline, engine, media: store, cachePrefix: PREFIX, mediaGapMs: 0,
    retryDelaysMs: [], sleep: async () => {}, onFailed: extra.onFailed,
  });

  it('retries a transient database failure and stores the message once, in order', async () => {
    let failLeft = 2;
    /** The chat's next seq is claimed by sqlPipeline itself; this only counts failed attempts. */
    const flaky: PipelineFns = {
      ...sqlPipeline,
      async ingestMessage(c, accountId, i) {
        const out = await sqlPipeline.ingestMessage(c, accountId, i);
        if (i.waMessageId === 'RETRY-1' && failLeft > 0) {
          failLeft--;
          throw new Error('terminating connection due to administrator command');
        }
        return out;
      },
    };
    // Two gaps in the injected backoff: the first message fails twice and is stored on the third attempt.
    const inbound = new Inbound({
      pool: db.app, accountId: A.accountId, sessionId: A.sessionId, redis, keys, pipeline: flaky, engine,
      media: store, cachePrefix: PREFIX, mediaGapMs: 0, retryDelaysMs: [1, 1], sleep: async () => {},
    });
    // Two messages of one chat: the first fails twice, the second waits and takes the next seq.
    const CHAT = '971551112233@s.whatsapp.net';
    await t(c => c.query(
      "INSERT INTO chats (account_id, session_id, jid, kind, next_seq) VALUES ($1, $2, $3, 'dm', 100) ON CONFLICT DO NOTHING",
      [A.accountId, A.sessionId, CHAT]));
    const p1 = inbound.handleMessage(engine.receive({ waId: 'RETRY-1', chatJid: CHAT, senderJid: CHAT, text: 'first', tsSec: ts(-2) }), { source: 'live' });
    const p2 = inbound.handleMessage(engine.receive({ waId: 'RETRY-2', chatJid: CHAT, senderJid: CHAT, text: 'second', tsSec: ts(-1) }), { source: 'live' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe('inserted');
    expect(r2.status).toBe('inserted');
    expect(failLeft).toBe(0);
    // Stored in arrival order, each once: the second waited for the first.
    expect(r1.seq).toBe(100);
    expect(r2.seq).toBe(101);
    const rows = await t(c => c.query<{ wa_message_id: string; seq: string }>(
      "SELECT wa_message_id, seq FROM messages WHERE wa_message_id IN ('RETRY-1', 'RETRY-2') ORDER BY seq"));
    expect(rows.rows.map(x => x.wa_message_id)).toEqual(['RETRY-1', 'RETRY-2']);
    // The failed transactions left nothing behind: the chat moved on by exactly two seqs (no gaps).
    const chat = await t(c => c.query<{ next_seq: string }>('SELECT next_seq FROM chats WHERE session_id = $1 AND jid = $2', [A.sessionId, CHAT]));
    expect(Number(chat.rows[0].next_seq)).toBe(102);
    // A redelivery of the stored message is still a duplicate, never a second row.
    const again = await inbound.handleMessage(engine.receive({ waId: 'RETRY-1', chatJid: CHAT, senderJid: CHAT, text: 'first', tsSec: ts(-2) }), { source: 'live' });
    expect(again.status).toBe('duplicate');
    // Another instance of the same account sees the same chat, and its seq continues from there.
    const r3 = await makeInbound(A).handleMessage(engine.receive({ waId: 'RETRY-3', chatJid: CHAT, senderJid: CHAT, text: 'third', tsSec: ts(0) }), { source: 'live' });
    expect(r3.status).toBe('inserted');
    expect(r3.seq!).toBe(r2.seq! + 1);
  });

  it('keeps a chat in arrival order without awaiting, even when the earlier store is slow', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(r => { release = r; });
    /** Resolves when the store of a message has really started (its attempt is in flight). */
    const entered = new Map<string, () => void>();
    /** Store starts, per message: the later messages must not start while ORD-1 is held. */
    const started: string[] = [];
    const slow: PipelineFns = {
      ...sqlPipeline,
      async ingestMessage(c, accountId, i) {
        started.push(i.waMessageId);
        entered.get(i.waMessageId)?.();
        if (i.waMessageId === 'ORD-1') await gate;
        return await sqlPipeline.ingestMessage(c, accountId, i);
      },
    };
    const inbound = inboundWith(B, { pipeline: slow });
    const when = (id: string) => new Promise<void>(r => { entered.set(id, r); });
    const in1 = when('ORD-1'), in2 = when('ORD-2'), in3 = when('ORD-3');
    // Never awaited between deliveries, as the engine handler does not await its listeners.
    const p1 = inbound.handleMessage(engine.receive({ waId: 'ORD-1', chatJid: PN, senderJid: PN, text: 'one', tsSec: ts(-3) }), { source: 'live' });
    await in1;
    const p2 = inbound.handleMessage(engine.receive({ waId: 'ORD-2', chatJid: PN, senderJid: PN, text: 'two', tsSec: ts(-2) }), { source: 'live' });
    const p3 = inbound.handleMessage(engine.receive({ waId: 'ORD-3', chatJid: PN, senderJid: PN, text: 'three', tsSec: ts(-1) }), { source: 'live' });
    try {
      // While the first message is held in its store, the later ones have not even started.
      await new Promise(r => setTimeout(r, 50));
      expect(started).toEqual(['ORD-1']);
    } finally {
      // Always let the held store finish, or it would hold a pooled connection for the next test.
      release();
    }
    const [, r2] = await Promise.all([in2, in3]);
    expect(r2).toBeUndefined();
    const rs = await Promise.all([p1, p2, p3]);
    expect(rs.map(r => r.status)).toEqual(['inserted', 'inserted', 'inserted']);
    // One attempt each, in arrival order (a retry would show up as a repeated id).
    expect(started).toEqual(['ORD-1', 'ORD-2', 'ORD-3']);
    expect(rs[1].seq!).toBe(rs[0].seq! + 1);
    expect(rs[2].seq!).toBe(rs[1].seq! + 1);
    const got = await t(c => c.query<{ wa_message_id: string; seq: string }>(
      "SELECT wa_message_id, seq FROM messages WHERE wa_message_id IN ('ORD-1', 'ORD-2', 'ORD-3') ORDER BY seq"), B);
    expect(got.rows.map(r => r.wa_message_id)).toEqual(['ORD-1', 'ORD-2', 'ORD-3']);
  });

  it('reserves arrival order before the gate: a slow gate on the first message cannot let the next one overtake', async () => {
    // A session of its own: the gate is slowed for it only, and its list starts empty (no private chats).
    const s = await seedAccount(db, 'slowgate');
    await PrivateChatList.invalidateIn(redis, s.sessionId, PREFIX);
    /** The order the stores started in: nothing may start while the first message sits in its gate. */
    const started: string[] = [];
    const counting: PipelineFns = {
      ...sqlPipeline,
      async ingestMessage(c, accountId, i) {
        started.push(i.waMessageId);
        return await sqlPipeline.ingestMessage(c, accountId, i);
      },
    };
    const inbound = new Inbound({
      pool: db.app, accountId: s.accountId, sessionId: s.sessionId, redis, keys, pipeline: counting, engine,
      media: store, cachePrefix: PREFIX, mediaGapMs: 0, retryDelaysMs: [], sleep: async () => {},
    });
    // The privacy gate is the private list's read (one per message): the first call waits on `held`.
    const list = inbound.privateList;
    const realIsPrivate = list.isPrivate.bind(list);
    let release: () => void = () => {};
    const held = new Promise<void>(r => { release = r; });
    let gates = 0;
    list.isPrivate = async (c, jid, alt) => {
      gates++;
      if (gates === 1) await held;
      return await realIsPrivate(c, jid, alt);
    };
    const stx = <T>(fn: (c: import('pg').PoolClient) => Promise<T>) => withTenant(db.app, s.accountId, fn);
    const CHAT = '971552223344@s.whatsapp.net';
    await stx(c => c.query(
      "INSERT INTO chats (account_id, session_id, jid, kind, next_seq) VALUES ($1, $2, $3, 'dm', 100) ON CONFLICT DO NOTHING",
      [s.accountId, s.sessionId, CHAT]));
    // Delivered the way the engine does it: not awaited, back to back.
    const p1 = inbound.handleMessage(engine.receive({ waId: 'GATE-1', chatJid: CHAT, senderJid: CHAT, text: 'first', tsSec: ts(-2) }), { source: 'live' });
    const p2 = inbound.handleMessage(engine.receive({ waId: 'GATE-2', chatJid: CHAT, senderJid: CHAT, text: 'second', tsSec: ts(-1) }), { source: 'live' });
    try {
      // The first message is held in its gate; the second has not gated nor stored yet.
      await new Promise(r => setTimeout(r, 50));
      expect(gates).toBe(1);
      expect(started).toEqual([]);
    } finally {
      // Always let the held gate finish, or it would hold a pooled connection for the next test.
      release();
    }
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1.status, r2.status]).toEqual(['inserted', 'inserted']);
    // The later arrival did not overtake the earlier one: seq 100 then 101, stored in that order.
    expect(r1.seq).toBe(100);
    expect(r2.seq).toBe(101);
    expect(started).toEqual(['GATE-1', 'GATE-2']);
    const rows = await stx(c => c.query<{ wa_message_id: string }>(
      "SELECT wa_message_id FROM messages WHERE wa_message_id IN ('GATE-1', 'GATE-2') ORDER BY seq"));
    expect(rows.rows.map(x => x.wa_message_id)).toEqual(['GATE-1', 'GATE-2']);

    // The same person's LID and phone id are one queue (plan 4.7): a slow gate on the message that
    // arrived first under the LID holds the phone-id message that arrives after it.
    const LCHAT = '971553334455@s.whatsapp.net';
    const LID2 = '888000222@lid';
    await stx(c => c.query(
      "INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, $3, 'dm') ON CONFLICT DO NOTHING",
      [s.accountId, s.sessionId, LCHAT]));
    let releaseLid: () => void = () => {};
    const heldLid = new Promise<void>(r => { releaseLid = r; });
    let lidGates = 0;
    list.isPrivate = async (c, jid, alt) => {
      lidGates++;
      if (lidGates === 1) await heldLid;
      return await realIsPrivate(c, jid, alt);
    };
    started.length = 0;
    const q1 = inbound.handleMessage(engine.receive({ waId: 'GATE-LID', chatJid: LCHAT, senderJid: LCHAT, senderAltJid: LID2, text: 'lid first', tsSec: ts(-2) }), { source: 'live' });
    const q2 = inbound.handleMessage(engine.receive({ waId: 'GATE-PN', chatJid: LID2, senderJid: LID2, senderAltJid: LCHAT, text: 'phone second', tsSec: ts(-1) }), { source: 'live' });
    try {
      await new Promise(r => setTimeout(r, 50));
      expect(lidGates).toBe(1);
      expect(started).toEqual([]);
    } finally {
      releaseLid();
    }
    const [l1, l2] = await Promise.all([q1, q2]);
    expect([l1.status, l2.status]).toEqual(['inserted', 'inserted']);
    expect(l1.seq).not.toBeNull();
    expect(l2.seq).toBe(l1.seq! + 1);
    expect(started).toEqual(['GATE-LID', 'GATE-PN']);
  });

  it('reports a message that fails every attempt through onFailed, logs ids only, and stores nothing', async () => {
    const failures: import('../src/inbound').InboundFailure[] = [];
    let attempts = 0;
    const broken: PipelineFns = {
      ...sqlPipeline,
      async ingestMessage() {
        attempts++;
        throw new Error('connection terminated unexpectedly');
      },
    };
    const out = captureOutput();
    const CHAT = '971551114455@s.whatsapp.net';
    let r;
    try {
      await t(c => c.query(
        "INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, $3, 'dm') ON CONFLICT DO NOTHING",
        [A.accountId, A.sessionId, CHAT]));
      const inbound = new Inbound({
        pool: db.app, accountId: A.accountId, sessionId: A.sessionId, redis, keys, pipeline: broken, engine,
        media: store, cachePrefix: PREFIX, mediaGapMs: 0,
        retryDelaysMs: [5, 5, 5], sleep: ms => new Promise<void>(res => setTimeout(res, ms)),
        onFailed: f => failures.push(f),
      });
      r = await inbound.handleMessage(engine.receive({ waId: 'FAIL-1', chatJid: CHAT, senderJid: CHAT, text: 'do not log this text' }), { source: 'live' });
    } finally {
      out.restore();
    }
    expect(r?.status).toBe('error');
    // One attempt per gap plus the first: the injected backoff has three gaps.
    expect(attempts).toBe(4);
    expect(failures.length).toBe(1);
    expect(failures[0]).toEqual({
      waMessageId: 'FAIL-1', source: 'live', attempts: 4, error: 'Error: connection terminated unexpectedly',
    });
    const msgs = await t(c => c.query("SELECT 1 FROM messages WHERE wa_message_id = 'FAIL-1'"));
    expect(msgs.rows.length).toBe(0);
    const keysLeft = await t(c => c.query("SELECT 1 FROM message_keys WHERE wa_message_id = 'FAIL-1'"));
    expect(keysLeft.rows.length).toBe(0);
    const logs = out.lines.join('\n');
    expect(logs).toContain('FAIL-1');
    expect(logs).not.toContain('do not log this text');
    expect(logs).not.toContain('971551114455');
  });

  it('never retries nor stores a message whose privacy check fails (fail closed)', async () => {
    // Redis is gone, so the private list cannot be read and the gate fails before any store. A session of
    // its own: other Inbound instances share the session's list in this process and hold it in memory.
    const s = await seedAccount(db, 'gatefail');
    const tx = <T>(fn: (c: import('pg').PoolClient) => Promise<T>) => withTenant(db.app, s.accountId, fn);
    let gateCalls = 0;
    const deadRedis = {
      get: async () => { gateCalls++; throw new Error('ECONNREFUSED'); },
      del: async () => 0, set: async () => 'OK',
    } as unknown as import('../src/private-list').RedisClient;
    let ingestSeen = 0;
    const counting: PipelineFns = {
      ...sqlPipeline,
      async ingestMessage(c, accountId, i) { ingestSeen++; return await sqlPipeline.ingestMessage(c, accountId, i); },
    };
    const failures: import('../src/inbound').InboundFailure[] = [];
    const out = captureOutput();
    let r;
    try {
      await PrivateChatList.invalidateIn(redis, s.sessionId, PREFIX);
      const inbound = inboundWith(s, { pipeline: counting, redis: deadRedis, onFailed: f => failures.push(f) });
      r = await inbound.handleMessage(engine.receive({ waId: 'PRIV-FAIL-1', chatJid: '971500000001@s.whatsapp.net', senderJid: '971500000001@s.whatsapp.net', text: 'secret' }), { source: 'live' });
    } finally {
      out.restore();
    }
    expect(r?.status).toBe('error');
    expect(ingestSeen).toBe(0);
    expect(failures.length).toBe(0);
    // A retry would read the unreadable list again: the gate ran exactly once, with no backoff.
    expect(gateCalls).toBe(1);
    const msgs = await tx(c => c.query("SELECT 1 FROM messages WHERE wa_message_id = 'PRIV-FAIL-1'"));
    expect(msgs.rows.length).toBe(0);
    const chats = await tx(c => c.query("SELECT 1 FROM chats WHERE jid = '971500000001@s.whatsapp.net'"));
    expect(chats.rows.length).toBe(0);
    expect(out.lines.join('\n')).not.toContain('secret');
  });
});

describe('identity failure does not lose the message (SAVEPOINT)', () => {
  it('stores the message even when recordIdentity fails inside the same transaction', async () => {
    const s = await seedAccount(db, 'idfail');
    let storeTries = 0;
    // The trigger (see beforeAll) raises on person_identities for the session named in app.fail_identity;
    // the test's pipeline sets it, in the same transaction, just before the identity write runs.
    const failingIdentity: PipelineFns = {
      ...sqlPipeline,
      async ingestMessage(c, accountId, i) {
        storeTries++;
        await c.query('SELECT set_config($1, $2, true)', ['app.fail_identity', JSON.stringify({ session: s.sessionId })]);
        return await sqlPipeline.ingestMessage(c, accountId, i);
      },
    };
    const inbound = new Inbound({
      pool: db.app, accountId: s.accountId, sessionId: s.sessionId, redis, keys, pipeline: failingIdentity,
      engine, media: store, cachePrefix: PREFIX, mediaGapMs: 0, retryDelaysMs: [], sleep: async () => {},
    });
    const r = await inbound.handleMessage(engine.receive({ waId: 'IDFAIL-1', chatJid: PN, senderJid: PN, text: 'still stored' }), { source: 'live' });
    // The setting is transaction-local, so the retry (delays []) never fires the trigger: one store.
    expect(storeTries).toBe(1);
    expect(r.status).toBe('inserted');
    const msg = await withTenant(db.app, s.accountId, c => c.query<{ text: string | null }>(
      "SELECT text FROM messages WHERE wa_message_id = 'IDFAIL-1'"));
    expect(msg.rows.length).toBe(1);
    expect(msg.rows[0].text).toBe('still stored');
    // The identity rows were written too (the savepoint rolled the failure back and the store carried on).
    const ids = await withTenant(db.app, s.accountId, c => c.query(
      'SELECT 1 FROM person_identities WHERE jid = $1', [PN]));
    expect(ids.rows.length).toBe(1);
  });

  it('without the SAVEPOINT the same failure aborts the transaction (the old loss)', async () => {
    // Proves the trigger really fails a statement: with no savepoint in between, the next statement of the
    // transaction fails with 25P02 and the caller's store would return 'error' and lose the message.
    const s = await seedAccount(db, 'idfail2');
    await expect(withTenant(db.app, s.accountId, async c => {
      await c.query('SELECT set_config($1, $2, true)', ['app.fail_identity', JSON.stringify({ session: s.sessionId })]);
      const p = await c.query<{ id: string }>('INSERT INTO persons (account_id, name) VALUES ($1, null) RETURNING id', [s.accountId]);
      await expect(c.query(
        "INSERT INTO person_identities (account_id, session_id, jid, kind, person_id) VALUES ($1, $2, '971500000099@s.whatsapp.net', 'pn', $3)",
        [s.accountId, s.sessionId, p.rows[0].id],
      )).rejects.toThrow(/identity write refused/);
      // The transaction is aborted now: the next statement fails instead of storing the message.
      await c.query('SELECT 1');
    })).rejects.toThrow(/current transaction is aborted/);
  });
});

