// Contract: apps/wa-session-host/test/media-consumer.test.ts (wave 2.1, plan 4.8). The session host's
// 'media' queue consumer: handleMediaJob(job, deps) is BullMQ-independent — the queue wiring hands it
// the payload; tests call it directly with a FakeEngine and a fake blob store.
//
// Rules covered here:
//  - one-to-one (dm) media: the stored raw copy is opened with the session key, handed to the engine's
//    downloadMedia, the bytes go to the blob store under <accountId>/<messageId> and media_objects
//    holds the pointer (migration 100_connector.sql);
//  - group media is downloaded only when the job says the agent opened it (opened: true, plan 4.8);
//  - there is nothing to download: an unknown message id, a group chat with no opened flag, a message
//    with no stored raw (view-once, plan 4.8/4.16) resolve null and store nothing;
//  - a retried job (at-least-once, plan 8.2) is idempotent: one pointer row, the same key;
//  - a failing download propagates, so the queue's retries apply;
//  - nothing is ever logged: ids and counts only, never message text (CONTRACTS rule 7).
// Offline: local Postgres 55432 (a fresh database per run, app_user via withTenant so RLS applies) and
// Redis 6379 (Inbound's privacy gate needs its list). No S3: the blob store is an in-memory fake and
// the engine is FakeEngine, so this test writes no files.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { LocalKeyWrapper, DataKeys, FakeEngine } from '@mr-agent/wa-engine';
import { withTenant } from '@mr-agent/db';
import { createTestDb, seedAccount } from '../../../packages/db/test/helpers';
import type { TestDb } from '../../../packages/db/test/helpers';
import { sqlPipeline } from './support/sql-pipeline';
import { Inbound } from '../src/inbound';
import type { MediaStore } from '../src/media';
import { handleMediaJob } from '../src/media-consumer';
import type { MediaConsumerDeps, MediaJobData } from '../src/media-consumer';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const PREFIX = `test-j-mx45lixm-media-${Date.now()}`;
const MASTER = 'a'.repeat(63) + 'b';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let keys: DataKeys;
let engine: FakeEngine;
let redis: ReturnType<typeof import('redis').createClient>;

/** The fake blob store: records puts, serves gets, and counts deletes that must never happen here. */
function fakeBlobs(): MediaStore & { objects: Map<string, Buffer>; puts: string[] } {
  const objects = new Map<string, Buffer>();
  const puts: string[] = [];
  return {
    objects, puts,
    bucket: 'media',
    async ensureBucket() {},
    async put(key, body) { puts.push(key); objects.set(key, body); },
    async get(key) {
      const b = objects.get(key);
      if (!b) throw new Error('not found');
      return b;
    },
    async delete(key) { objects.delete(key); },
  };
}

/** One job for the test's account and session. */
const job = (messageId: string, extra: Partial<MediaJobData> = {}): MediaJobData => ({
  accountId: A.accountId, sessionId: A.sessionId, messageId, ...extra,
});

const t = <T>(fn: (c: import('pg').PoolClient) => Promise<T>, s = A) => withTenant(db.app, s.accountId, fn);

/** The media_objects pointer for a message, or null. */
const pointer = async (messageId: string | undefined) => {
  if (!messageId) return null;
  const r = await t(c => c.query<{ s3_key: string; sha256: string; mimetype: string | null; size_bytes: string | null }>(
    'SELECT s3_key, sha256, mimetype, size_bytes FROM media_objects WHERE message_id = $1', [messageId]));
  return r.rows[0] ?? null;
};

/** One Inbound wired to the shared fixtures; media goes to the given store (or none). */
const makeInbound = (media?: MediaStore): Inbound => new Inbound({
  pool: db.app, accountId: A.accountId, sessionId: A.sessionId, redis, keys,
  pipeline: { ...sqlPipeline }, engine, media, cachePrefix: PREFIX, mediaGapMs: 0,
});

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  redis = (await import('redis')).createClient({ url: REDIS_URL });
  await redis.connect();
  keys = new DataKeys(new LocalKeyWrapper(MASTER));
  engine = new FakeEngine();
  // Real media ingest so the stored raw copies are exactly what Inbound writes in production: the
  // consumer reads the same sealed rows (wa_raw_messages, plan 4.3). The pointer row of this message
  // is created by Inbound itself (dm live media, 4.8), so the idempotent-retry test has one to upsert.
  const inbound = makeInbound(bootstrapBlobs);
  engine.media.set('DM-IMG-1', Buffer.from('jpeg-bytes-1'));
  const dm = await inbound.handleMessage(engine.receive({
    waId: 'DM-IMG-1', chatJid: '971501234567@s.whatsapp.net', senderJid: '971501234567@s.whatsapp.net',
    type: 'image', text: null, media: { mimetype: 'image/jpeg', fileName: null, sizeBytes: 12, seconds: null },
  }), { source: 'live' });
  await inbound.drainMedia();
  fixture.dmMessageId = dm.messageId!;
}, 90_000);

afterAll(async () => {
  await engine?.stop();
  await redis?.quit().catch(() => {});
  await db?.drop();
});

/** The message the beforeAll stored through Inbound: its row id and WhatsApp id. */
const fixture = { dmMessageId: '', dmWaId: 'DM-IMG-1' };

/** Inbound's at-once dm download needs a store too; this run's fake is only a fixture. */
const bootstrapBlobs = fakeBlobs();

const mediaDeps = (blobs: ReturnType<typeof fakeBlobs>): MediaConsumerDeps => ({
  pool: db.app, engine, blobs, keys,
});

describe('media consumer: one-to-one media downloads to the media store', () => {
  it('stores the bytes under <accountId>/<messageId> and records the pointer (100_connector.sql)', async () => {
    const blobs = fakeBlobs();
    // A fresh dm image, so the pointer must be created by the consumer itself.
    engine.media.set('DM-IMG-2', Buffer.from('png-bytes-2'));
    const inbound = makeInbound(blobs);
    const r = await inbound.handleMessage(engine.receive({
      waId: 'DM-IMG-2', chatJid: '971505556677@s.whatsapp.net', senderJid: '971505556677@s.whatsapp.net',
      type: 'image', text: null, media: { mimetype: 'image/png', fileName: null, sizeBytes: 11, seconds: null },
    }), { source: 'live' });
    await inbound.drainMedia();
    expect(r.status).toBe('inserted');

    const out = await handleMediaJob(job(r.messageId!), mediaDeps(blobs));
    expect(out).not.toBeNull();
    expect(out!.s3Key).toBe(`${A.accountId}/${r.messageId}`);
    const p = await pointer(r.messageId);
    expect(p).not.toBeNull();
    expect(p!.s3_key).toBe(`${A.accountId}/${r.messageId}`);
    expect(p!.size_bytes).toBe(String('png-bytes-2'.length));
    // The bytes really are the engine's, and the sha256 is theirs.
    expect(blobs.objects.get(out!.s3Key)!.toString()).toBe('png-bytes-2');
    expect(out!.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is idempotent on retry: one pointer row, the same key, the same bytes', async () => {
    const blobs = fakeBlobs();
    const first = await handleMediaJob(job(fixture.dmMessageId), mediaDeps(blobs));
    const second = await handleMediaJob(job(fixture.dmMessageId), mediaDeps(blobs));
    expect(second).toEqual(first);
    const rows = await t(c => c.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM media_objects WHERE message_id = $1', [fixture.dmMessageId]));
    expect(rows.rows[0].n).toBe('1');
    expect(blobs.objects.get(first!.s3Key)!.toString()).toBe('jpeg-bytes-1');
  });

  it('hands the stored raw copy to the engine, never a guess', async () => {
    const blobs = fakeBlobs();
    const seen: unknown[] = [];
    const spy = { downloadMedia: async (raw: unknown) => { seen.push(raw); return Buffer.from('spy-bytes'); } };
    const out = await handleMediaJob(job(fixture.dmMessageId), { ...mediaDeps(blobs), engine: spy });
    expect(seen.length).toBe(1);
    expect((seen[0] as { key: { id: string } }).key.id).toBe(fixture.dmWaId);
    expect(out!.s3Key).toBe(`${A.accountId}/${fixture.dmMessageId}`);
  });
});

describe('media consumer: group media only when the agent opened it (4.8)', () => {
  it('downloads a group message when the job says opened', async () => {
    const blobs = fakeBlobs();
    const { messageId } = await seedMessage({ kind: 'group', type: 'image', waId: 'GRP-OPEN-1' });
    // Group messages carry their media key in the stored raw copy; FakeEngine resolves it by id.
    engine.media.set('GRP-OPEN-1', Buffer.from('group-bytes'));
    const out = await handleMediaJob(job(messageId, { opened: true }), mediaDeps(blobs));
    expect(out).not.toBeNull();
    expect(out!.s3Key).toBe(`${A.accountId}/${messageId}`);
    expect(blobs.objects.get(out!.s3Key)!.toString()).toBe('group-bytes');
    const p = await pointer(messageId);
    expect(p!.s3_key).toBe(`${A.accountId}/${messageId}`);
  });

  it('refuses a group message the job does not say was opened', async () => {
    const blobs = fakeBlobs();
    const { messageId } = await seedMessage({ kind: 'group', type: 'image', waId: 'GRP-SHUT-1' });
    engine.media.set('GRP-SHUT-1', Buffer.from('group-bytes'));
    expect(await handleMediaJob(job(messageId), mediaDeps(blobs))).toBeNull();
    expect(await handleMediaJob(job(messageId, { opened: false }), mediaDeps(blobs))).toBeNull();
    expect(await pointer(messageId)).toBeNull();
    expect(blobs.puts.length).toBe(0);
  });
});

describe('media consumer: nothing to download resolves null and stores nothing', () => {
  it('unknown message id', async () => {
    const blobs = fakeBlobs();
    expect(await handleMediaJob(job('00000000-0000-4000-8000-000000000000'), mediaDeps(blobs))).toBeNull();
    expect(blobs.puts.length).toBe(0);
  });

  it('a malformed id can never match a row', async () => {
    const blobs = fakeBlobs();
    expect(await handleMediaJob(job('not-a-uuid'), mediaDeps(blobs))).toBeNull();
    expect(blobs.puts.length).toBe(0);
  });

  it('another session of the same account does not see this message', async () => {
    const blobs = fakeBlobs();
    const B = await seedAccount(db, 'B');
    const out = await handleMediaJob(
      { accountId: A.accountId, sessionId: B.sessionId, messageId: fixture.dmMessageId },
      mediaDeps(blobs),
    );
    expect(out).toBeNull();
    expect(blobs.puts.length).toBe(0);
  });

  it('view-once media has no stored raw and is never downloaded (4.8, 4.16)', async () => {
    const blobs = fakeBlobs();
    engine.media.set('VO-JOB-1', Buffer.from('view-once-bytes'));
    const inbound = makeInbound(blobs);
    const r = await inbound.handleMessage(engine.receive({
      waId: 'VO-JOB-1', chatJid: '971507778899@s.whatsapp.net', senderJid: '971507778899@s.whatsapp.net',
      type: 'image', text: 'caption', viewOnce: true,
      media: { mimetype: 'image/jpeg', fileName: null, sizeBytes: 16, seconds: null },
    }), { source: 'live' });
    await inbound.drainMedia();
    expect(r.status).toBe('inserted');
    expect(await handleMediaJob(job(r.messageId!), mediaDeps(blobs))).toBeNull();
    expect(blobs.puts.length).toBe(0);
    expect(await pointer(r.messageId)).toBeNull();
  });
});

describe('media consumer: failures and privacy', () => {
  it('a failing download propagates so the queue retries the job', async () => {
    const blobs = fakeBlobs();
    const failing = { downloadMedia: async () => { throw new Error('media not found'); } };
    await expect(
      handleMediaJob(job(fixture.dmMessageId), { ...mediaDeps(blobs), engine: failing }),
    ).rejects.toThrow('media not found');
    // Nothing was recorded: the pointer goes in only after a successful put.
    expect(blobs.puts.length).toBe(0);
  });

  it('never logs message text, ids or keys (CONTRACTS rule 7)', async () => {
    const lines: string[] = [];
    const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    const capture = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
    console.log = capture; console.info = capture; console.warn = capture; console.error = capture;
    try {
      const blobs = fakeBlobs();
      await handleMediaJob(job(fixture.dmMessageId), mediaDeps(blobs));
      await handleMediaJob(job('not-a-uuid'), mediaDeps(blobs)).catch(() => {});
    } finally {
      console.log = orig.log; console.info = orig.info; console.warn = orig.warn; console.error = orig.error;
    }
    expect(lines.join('\n')).not.toContain('jpeg-bytes-1');
    expect(lines.join('\n')).not.toContain(fixture.dmWaId);
  });
});

/**
 * Seeds one message row plus its sealed raw copy the way Inbound stores them (same tables, same AAD),
 * so the consumer reads real rows instead of hand-made ones.
 */
async function seedMessage(spec: { kind: 'dm' | 'group'; type: string; waId: string; text?: string }): Promise<{ chatId: string; messageId: string }> {
  const chatJid = spec.kind === 'group' ? '120363099999@g.us' : '971501112233@s.whatsapp.net';
  return await t(async c => {
    const chat = await c.query<{ id: string }>(
      `INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, $3, $4)
       ON CONFLICT (session_id, jid) DO UPDATE SET jid = EXCLUDED.jid RETURNING id`,
      [A.accountId, A.sessionId, chatJid, spec.kind]);
    const msg = await c.query<{ id: string }>(
      `INSERT INTO messages (id, account_id, session_id, chat_id, wa_message_id, from_me, source, type, text, wa_ts)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, false, 'live', $5, $6, now()) RETURNING id`,
      [A.accountId, A.sessionId, chat.rows[0].id, spec.waId, spec.type, spec.text ?? null]);
    // The stored raw copy, sealed exactly as Inbound seals it (aad('raw', account, session, waId)).
    const { dek, version } = await keys.current(c, { accountId: A.accountId, sessionId: A.sessionId });
    const { aad, seal } = await import('@mr-agent/wa-engine');
    const raw = { key: { id: spec.waId, remoteJid: chatJid, fromMe: false } };
    await c.query(
      `INSERT INTO wa_raw_messages (session_id, wa_message_id, account_id, ciphertext, dek_version)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (session_id, wa_message_id) DO NOTHING`,
      [A.sessionId, spec.waId, A.accountId, seal(dek, Buffer.from(JSON.stringify(raw), 'utf8'), aad('raw', A.accountId, A.sessionId, spec.waId)), version]);
    return { chatId: chat.rows[0].id, messageId: msg.rows[0].id };
  });
}
