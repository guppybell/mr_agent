// Contract: apps/wa-session-host/test/quarantine-store.test.ts. Plan 4.5 and 4.2 steps 5-7: history
// batches and live messages are held in quarantine while wa_sessions.privacy_done is false, the picker
// lists the chats merged across batches, and release() files them as history oldest-first, drops private
// chats (also under the person's other id), applies retention, then deletes the objects and rows and sets
// privacy_done. Re-running after a crash writes no duplicates; batches past 72 hours are deleted only
// (never setting privacy_done). A chosen private chat is private from the chosen ids before any ingest,
// even with no chats row yet, and storeLive fails closed when the session row is missing.
// Offline: local Postgres 55432, Redis 6379, S3 :9000 (unique prefix, bucket created here). Never logs
// message text; this test writes no files.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from 'redis';
import { S3Client } from '@aws-sdk/client-s3';
import type { PoolClient } from 'pg';
import type { NormalizedMessage } from '@mr-agent/core';
import { LocalKeyWrapper, DataKeys } from '@mr-agent/wa-engine';
import type { KeyContext } from '@mr-agent/wa-engine';
import { withTenant } from '@mr-agent/db';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { sqlPipeline } from './support/sql-pipeline';
import { tenantRunner } from '../src/pipeline-port';
import { createQuarantineS3 } from '../src/quarantine-s3';
import type { QuarantineS3 } from '../src/quarantine-s3';
import { createQuarantineStore } from '../src/quarantine-store';
import type { QuarantineStore } from '../src/quarantine-store';
import { PrivateChatList } from '../src/private-list';

const s3Creds = (): { accessKey: string; secretKey: string } => {
  const cfg = JSON.parse(readFileSync(join(process.cwd(), 'infra', 's3', 's3.json'), 'utf8')) as {
    identities: { credentials: { accessKey: string; secretKey: string }[] }[];
  };
  const c = cfg.identities[0].credentials[0];
  return { accessKey: c.accessKey, secretKey: c.secretKey };
};

const PREFIX = `test-quarantine-store-${Date.now()}`;
const MASTER = 'b'.repeat(64);
const DAY = 24 * 3600;

const PN = '971501112233@s.whatsapp.net';      // private by phone, stored under its LID
const LID2 = '900000000222@lid';                // chat id of the private person's messages
const PN2 = '971504445566@s.whatsapp.net';      // ai_off
const GROUP = '120363099999@g.us';              // normal, recent and old
const DM = '971507778899@s.whatsapp.net';       // normal dm, old and recent

let db: TestDb;
let A: { accountId: string; sessionId: string };
let redis: ReturnType<typeof createClient>;
let keys: DataKeys;
let s3: QuarantineS3;
let qs: QuarantineStore;
let tenant: ReturnType<typeof tenantRunner>;
let clock = new Date();

const ctx = (): KeyContext => ({ accountId: A.accountId, sessionId: A.sessionId });
const tx = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(db.app, A.accountId, fn);

const msg = (n: number, chat: string, tsSec: number, isGroup = false, senderJid = chat, senderAltJid: string | null = null): NormalizedMessage => ({
  waId: `Q-${n}`, chatJid: chat, isGroup, fromMe: false, senderJid, senderAltJid,
  tsSec, pushName: 'Sender', type: 'text', text: `secret text ${n}`,
  quotedId: null, mentions: [], media: null, viewOnce: false, ephemeral: false, targetId: null, expirationSec: null,
});

const NOW_SEC = (): number => Math.floor(clock.getTime() / 1000);

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  redis = createClient({ url: process.env.REDIS_URL ?? 'redis://localhost:6379' });
  await redis.connect();
  const creds = s3Creds();
  s3 = createQuarantineS3({
    prefix: PREFIX,
    now: () => clock,
    client: new S3Client({
      region: 'us-east-1', endpoint: 'http://localhost:9000', forcePathStyle: true,
      credentials: { accessKeyId: creds.accessKey, secretAccessKey: creds.secretKey },
    }),
  });
  await s3.store.ensureBucket();
  keys = new DataKeys(new LocalKeyWrapper(MASTER));
  qs = createQuarantineStore({ redis, keys, s3, pipeline: sqlPipeline, now: () => clock, cachePrefix: PREFIX });
  tenant = tenantRunner(db.app, A.accountId);
  // Seed: the agent is past the picker normally; this session is freshly linked (privacy_done false).
  await tx(c => c.query('UPDATE wa_sessions SET privacy_done = false WHERE id = $1', [A.sessionId]));
}, 90_000);

afterAll(async () => {
  await redis?.quit().catch(() => {});
  s3?.close();
  await db?.drop();
});

describe('quarantine store (4.5)', () => {
  it('holds live messages until the picker is done, then files them normally', async () => {
    clock = new Date();
    const live = msg(100, DM, NOW_SEC());
    expect(await tx(c => qs.storeLive(c, ctx(), [live]))).toBe(true);
    const held = await tx(c => c.query('SELECT msg_count FROM quarantine_batches WHERE session_id = $1 AND kind = $2', [A.sessionId, 'live']));
    expect(held.rows.length).toBe(1);

    // After privacy_done, live messages are no longer held (the caller files them as live).
    await tx(c => c.query('UPDATE wa_sessions SET privacy_done = true WHERE id = $1', [A.sessionId]));
    expect(await tx(c => qs.storeLive(c, ctx(), [msg(101, DM, NOW_SEC())]))).toBe(false);
    await tx(c => c.query('UPDATE wa_sessions SET privacy_done = false WHERE id = $1', [A.sessionId]));
    // Drop the held live batch so the release test starts from the history batches only.
    await tx(c => c.query("DELETE FROM quarantine_batches WHERE session_id = $1 AND kind = 'live'", [A.sessionId]));
  });

  it('lists the picker chats merged across batches, most recent first', async () => {
    clock = new Date();
    const nowSec = NOW_SEC();
    // History arriving in two pieces (same chats in both), then a private person's batch: 1, 2, 3.
    const { batch: first } = await tx(async c => s3.put(c, keys, ctx(), 'history', [
      msg(1, DM, nowSec - 300 * DAY),
      msg(2, GROUP, nowSec - 365 * DAY, true),
    ]));
    await tx(async c => s3.put(c, keys, ctx(), 'history', [
      msg(3, DM, nowSec - 10 * DAY),
      msg(4, GROUP, nowSec - 10 * DAY, true),
    ]));
    await tx(async c => s3.put(c, keys, ctx(), 'history', [
      // A private person already stored under the phone id; history comes under the LID.
      msg(5, LID2, nowSec - 10 * DAY, false, PN, LID2),
      msg(6, PN2, nowSec - 20 * DAY),
    ]));

    const listed = await qs.list(tenant, ctx());
    const jids = listed.map(x => x.jid).sort();
    expect(jids).toEqual([DM, GROUP, LID2, PN2].sort());
    const dm = listed.find(x => x.jid === DM)!;
    expect(dm.batches).toEqual([first, first + 1]);
    expect(dm.lastTs).toBe(nowSec - 10 * DAY);
    expect(dm.kind).toBe('dm');
    expect(listed.find(x => x.jid === GROUP)!.kind).toBe('group');
    expect(listed.map(x => x.lastTs)).toEqual([...listed.map(x => x.lastTs)].sort((a, b) => b - a));
  });

  it('releases: privacy set, private chats dropped (other id too), retention, history filed, then deleted and privacy_done', async () => {
    clock = new Date();
    const nowSec = NOW_SEC();
    const priv = [PN, LID2];

    // A chat stored under the phone id before, with a live message: it is private now, so that goes too.
    await tx(async c => {
      const ch = await c.query<{ id: string }>(
        "INSERT INTO chats (account_id, session_id, jid, kind, privacy) VALUES ($1, $2, $3, 'dm', 'normal') RETURNING id",
        [A.accountId, A.sessionId, PN]);
      await c.query(
        "INSERT INTO messages (account_id, session_id, chat_id, wa_message_id, from_me, source, type, text, wa_ts) VALUES ($1, $2, $3, 'old-live', false, 'live', 'text', 'x', now())",
        [A.accountId, A.sessionId, ch.rows[0].id]);
    });
    // Warm the private cache so the invalidation is observable.
    const list = new PrivateChatList(redis, A.sessionId, 60, PREFIX);
    await tx(c => list.entries(c));
    expect(list.loaded).toBe(true);
    expect(await redis.exists(list.key)).toBe(1);

    const r = await qs.release(tenant, ctx(), priv, [PN2]);
    // 3 batches; 4 messages filed (DM recent + old, GROUP recent, PN2); the private person's history is
    // dropped, and the ingester reports PN's one private row as a private drop, not as a new message.
    expect(r).toEqual({ batches: 3, inserted: 4, skipped: 2, failed: 0 });

    const privacy = async (jid: string) =>
      (await tx(c => c.query<{ privacy: string }>('SELECT privacy FROM chats WHERE session_id = $1 AND jid = $2', [A.sessionId, jid]))).rows[0]?.privacy;
    expect(await privacy(PN)).toBe('private');
    expect(await privacy(PN2)).toBe('ai_off');
    expect(nowSec).toBeGreaterThan(0);

    // Private cache invalidated (PrivateChatList.invalidateIn).
    expect(list.loaded).toBe(false);
    expect(await redis.exists(list.key)).toBe(0);

    // Private chats' messages dropped, also under the person's other id; nothing stored for them.
    const kept = await tx(c => c.query<{ text: string | null; source: string; jid: string }>(
      `SELECT m.text, m.source, c.jid FROM messages m JOIN chats c ON c.id = m.chat_id
        WHERE c.session_id = $1 ORDER BY m.wa_ts`, [A.sessionId]));
    expect(kept.rows.every(x => x.source === 'history')).toBe(true);
    expect(kept.rows.some(x => priv.includes(x.jid))).toBe(false);
    // Group history is past its 3 months, so only the recent group message stays; the old one-to-one
    // message (300 days) is inside 12 months and stays.
    expect(kept.rows.filter(x => x.jid === GROUP).map(x => x.text)).toEqual(['secret text 4']);
    expect(kept.rows.filter(x => x.jid === DM).map(x => x.text)).toEqual(['secret text 1', 'secret text 3']);

    // Objects and rows gone; privacy_done set.
    expect((await tx(c => c.query('SELECT 1 FROM quarantine_batches WHERE session_id = $1', [A.sessionId]))).rows.length).toBe(0);
    await expect(s3.store.get(s3.keyFor(A.accountId, A.sessionId, 1))).rejects.toThrow();
    const done = await tx(c => c.query<{ done: boolean }>('SELECT privacy_done AS done FROM wa_sessions WHERE id = $1', [A.sessionId]));
    expect(done.rows[0].done).toBe(true);
  });

  it('re-runs safely: a batch left by a crash is released with no duplicates', async () => {
    clock = new Date();
    await tx(c => c.query('UPDATE wa_sessions SET privacy_done = false WHERE id = $1', [A.sessionId]));
    // A batch of messages that are all already stored (the crash happened after the ingest).
    const again = [msg(3, DM, NOW_SEC() - 10 * DAY), msg(6, PN2, NOW_SEC() - 20 * DAY)];
    await tx(async c => s3.put(c, keys, ctx(), 'history', again));
    const countBefore = (await tx(c => c.query<{ n: number }>('SELECT count(*)::int AS n FROM messages'))).rows[0].n;

    const r = await qs.release(tenant, ctx(), [PN, LID2], [PN2]);
    expect(r.batches).toBe(1);
    expect(r.inserted).toBe(0);
    const countAfter = (await tx(c => c.query<{ n: number }>('SELECT count(*)::int AS n FROM messages'))).rows[0].n;
    expect(countAfter).toBe(countBefore);
    expect((await tx(c => c.query('SELECT 1 FROM quarantine_batches WHERE session_id = $1', [A.sessionId]))).rows.length).toBe(0);
    expect((await tx(c => c.query<{ done: boolean }>('SELECT privacy_done AS done FROM wa_sessions WHERE id = $1', [A.sessionId]))).rows[0].done).toBe(true);
  });

  it('deletes batches past their 72 hour expiry', async () => {
    clock = new Date();
    await tx(c => c.query('UPDATE wa_sessions SET privacy_done = false WHERE id = $1', [A.sessionId]));
    const { batch } = await tx(async c => s3.put(c, keys, ctx(), 'live', [msg(200, DM, NOW_SEC())]));
    // Not yet due: kept; then the clock passes the 72 hours.
    expect((await qs.purgeExpired(tenant, ctx())).deleted).toBe(0);
    clock = new Date(clock.getTime() + 73 * 3600 * 1000);
    const out = await qs.purgeExpired(tenant, ctx());
    expect(out.deleted).toBe(1);
    expect((await tx(c => c.query('SELECT 1 FROM quarantine_batches WHERE session_id = $1 AND batch = $2', [A.sessionId, batch]))).rows.length).toBe(0);
    await expect(s3.store.get(s3.keyFor(A.accountId, A.sessionId, batch))).rejects.toThrow();
    // Purging only deletes: the picker is NOT over, so privacy_done stays false and only release() may set it.
    expect((await tx(c => c.query<{ done: boolean }>('SELECT privacy_done AS done FROM wa_sessions WHERE id = $1', [A.sessionId]))).rows[0].done).toBe(false);
  });

  it('a chosen private chat with no chats row yet is never ingested and gets a chats row', async () => {
    clock = new Date();
    const nowSec = NOW_SEC();
    const PNL = '971509990000@s.whatsapp.net';    // chosen private by phone
    const LIDL = '900000000333@lid';               // its person's linked LID: messages arrive under it
    await tx(c => c.query('UPDATE wa_sessions SET privacy_done = false WHERE id = $1', [A.sessionId]));
    // The person is linked LID <-> phone, but neither id has a chats row yet (mid-onboarding).
    await tx(async c => {
      const p = await c.query<{ id: string }>('INSERT INTO persons (account_id) VALUES ($1) RETURNING id', [A.accountId]);
      await c.query(
        `INSERT INTO person_identities (account_id, session_id, jid, kind, person_id)
         VALUES ($1, $2, $3, 'pn', $4), ($1, $2, $5, 'lid', $4)`,
        [A.accountId, A.sessionId, PNL, p.rows[0].id, LIDL]);
    });
    const { batch } = await tx(async c => s3.put(c, keys, ctx(), 'history', [
      msg(300, LIDL, nowSec - 1000, false, PNL, LIDL),
      msg(301, LIDL, nowSec - 900, false, PNL, LIDL),
    ]));

    const r = await qs.release(tenant, ctx(), [PNL, LIDL], []);
    expect(r.failed).toBe(0);
    expect(r.inserted).toBe(0);

    // No message of the private person is stored, under either id; the chat row exists and is private.
    const stored = await tx(c => c.query<{ jid: string }>(
      `SELECT c.jid FROM messages m JOIN chats c ON c.id = m.chat_id
        WHERE c.session_id = $1 AND c.jid = ANY($2::text[])`,
      [A.sessionId, [PNL, LIDL]]));
    expect(stored.rows.length).toBe(0);
    const privacy = async (jid: string) =>
      (await tx(c => c.query<{ privacy: string }>('SELECT privacy FROM chats WHERE session_id = $1 AND jid = $2', [A.sessionId, jid]))).rows[0]?.privacy;
    expect(await privacy(PNL)).toBe('private');
    expect(await privacy(LIDL)).toBe('private');
    // Batch gone, picker finished.
    expect((await tx(c => c.query('SELECT 1 FROM quarantine_batches WHERE session_id = $1 AND batch = $2', [A.sessionId, batch]))).rows.length).toBe(0);

    // And later live messages for that person can no longer be filed: the gate sees the new chats rows.
    const list = new PrivateChatList(redis, A.sessionId, 60, PREFIX);
    const entries = await tx(c => list.entries(c));
    expect(entries.find(e => e.jid === PNL)?.private).toBe(true);
    expect(entries.find(e => e.jid === LIDL)?.private).toBe(true);
  });

  it('a failed delete after the committed ingest leaves the batch to be re-run with no duplicates', async () => {
    clock = new Date();
    await tx(c => c.query('UPDATE wa_sessions SET privacy_done = false WHERE id = $1', [A.sessionId]));
    await tx(async c => s3.put(c, keys, ctx(), 'history', [msg(400, DM, NOW_SEC() - 5 * DAY)]));
    const count = async () =>
      (await tx(c => c.query<{ n: number }>('SELECT count(*)::int AS n FROM messages'))).rows[0].n;
    const before = await count();

    // The S3 delete fails: the ingest must already have committed, and the batch must stay in quarantine.
    const del = s3.store.delete;
    s3.store.delete = async () => { throw new Error('s3 down'); };
    let first: Awaited<ReturnType<QuarantineStore['release']>>;
    try {
      first = await qs.release(tenant, ctx(), [PN, LID2], [PN2]);
    } finally {
      s3.store.delete = del;
    }
    expect(first.failed).toBe(1);
    expect(await count()).toBe(before + 1);   // the message survived the failed delete
    expect((await tx(c => c.query('SELECT 1 FROM quarantine_batches WHERE session_id = $1', [A.sessionId]))).rows.length).toBe(1);
    expect((await tx(c => c.query<{ done: boolean }>('SELECT privacy_done AS done FROM wa_sessions WHERE id = $1', [A.sessionId]))).rows[0].done).toBe(false);

    // Re-run: re-ingesting writes no duplicate, then the batch is deleted and the picker finishes.
    const again = await qs.release(tenant, ctx(), [PN, LID2], [PN2]);
    expect(again).toEqual({ batches: 1, inserted: 0, skipped: 1, failed: 0 });
    expect(await count()).toBe(before + 1);
    expect((await tx(c => c.query('SELECT 1 FROM quarantine_batches WHERE session_id = $1', [A.sessionId]))).rows.length).toBe(0);
    expect((await tx(c => c.query<{ done: boolean }>('SELECT privacy_done AS done FROM wa_sessions WHERE id = $1', [A.sessionId]))).rows[0].done).toBe(true);
  });

  it('fails closed: storeLive throws when the session row is not found', async () => {
    clock = new Date();
    const missing = { accountId: A.accountId, sessionId: '00000000-0000-4000-8000-000000000000' };
    await expect(tx(c => qs.storeLive(c, missing, [msg(500, DM, NOW_SEC())]))).rejects.toThrow();
  });
});
