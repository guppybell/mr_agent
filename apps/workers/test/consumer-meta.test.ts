// Contract: apps/workers/test/consumer-meta.test.ts (header comment). Plan 5 (Meta Cloud API), plan 8.2
// steps 2-3; S6 notes contract request 1: queue payload {accountId, eventId}, jobId meta-<eventId>.
//
// src/consumers/meta-webhook.ts exports `handleMetaWebhook(job: {accountId, eventId}, deps)`.
// It claims the stored event through processEvent (@mr-agent/meta-adapter) and hands every mapped event of
// type 'message' to ingestMessage (@mr-agent/db) with the same mapping the WhatsApp Web side uses
// (apps/wa-session-host/src/inbound.ts): chat jid, kind, wa id, fromMe, sender, type, text, timestamp,
// source 'live'. Deps: { pool, ingest? } injected, so a test can see the exact IngestInput.
//
// Everything runs offline: a throwaway migrated Postgres database (createTestDb) and the stored fixtures
// of packages/meta-adapter/test/fixtures. Ids only: nothing here prints message text, phone numbers or
// tokens (the raw fixture bodies are fine, they are fake).
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { withTenant } from '@mr-agent/db';
import type { IngestInput, IngestResult } from '@mr-agent/shared';
import { splitWebhook, storeChange, loadEvent, processEvent } from '@mr-agent/meta-adapter';
import type { WebhookChange } from '@mr-agent/meta-adapter';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { ingestMessage } from '../../../packages/db/src/inbox';
import { handleMetaWebhook } from '../src/consumers/meta-webhook';

type Tenant = { accountId: string; sessionId: string };

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../packages/meta-adapter/test/fixtures/${name}`, import.meta.url), 'utf8')) as unknown;

const INBOUND_TEXT = 'inbound-text.json';
const ECHOES = 'echoes.json';
const STATUSES = 'statuses.json';
/** One cloud number per tenant (phone_number_id is globally unique); A's is the fixture's PNID1. */
const PHONE_NUMBER_ID = 'PNID1';
const WABA_ID = 'WABA1';
/** Wa, ts and route from the inbound-text fixture (to assert the mapping, not just that a row exists). */
const INBOUND_WA_ID = 'wamid.IN1';
const INBOUND_TS_SEC = 1764400000;

let db: TestDb;
let A: Tenant;
let B: Tenant;

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'Agent A');
  B = await seedAccount(db, 'Agent B');
  // Both accounts own a cloud number here; only A gets the fixture events, so B proves the isolation.
  await addNumber(A, PHONE_NUMBER_ID);
  await addNumber(B, 'PNID_B');
}, 60_000);

afterAll(async () => {
  await db.drop();
});

async function addNumber(t: Tenant, phoneNumberId: string): Promise<void> {
  await withTenant(db.app, t.accountId, c => c.query(
    "INSERT INTO cloud_numbers (account_id, session_id, waba_id, phone_number_id, switch_state) VALUES ($1, $2, $3, $4, '{}'::jsonb)",
    [t.accountId, t.sessionId, WABA_ID, phoneNumberId],
  ));
}

/** Stores one fixture the way the webhook plugin does (splitWebhook -> storeChange) and returns its id. */
async function storeFixture(t: Tenant, name: string, suffix = ''): Promise<{ eventId: string; change: WebhookChange }> {
  const raw = JSON.stringify(fixture(name));
  // A retry after a failure sends other bytes: the suffix makes sure the event key is a new one.
  const body = suffix === '' ? raw : raw.replace('"messaging_product"', `"suffix_${suffix}":"x","messaging_product"`);
  const changes = splitWebhook(JSON.parse(body) as never);
  const change = changes.find(c => c.field === 'messages' || c.field === 'smb_message_echoes') ?? changes[0];
  const stored = await storeChange(db.app, { accountId: t.accountId, sessionId: t.sessionId }, change);
  return { eventId: stored.id, change };
}

interface Call { accountId: string; input: IngestInput }

/** Injected ingest: records what the consumer asked for, then runs the real pipeline function. */
function recorder(): { calls: Call[]; ingest: (c: pg.PoolClient, a: string, i: IngestInput) => Promise<IngestResult> } {
  const calls: Call[] = [];
  return {
    calls,
    ingest: (c, accountId, i) => {
      calls.push({ accountId, input: i });
      return ingestMessage(c, accountId, i);
    },
  };
}

/** Rows of one tenant (all through withTenant: RLS applies). */
async function rows(accountId: string, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  return withTenant(db.app, accountId, async c => (await c.query(sql, params)).rows);
}

/** Messages stored for this fixture's wa id (other tests share the tenant). */
async function storedFor(accountId: string): Promise<number> {
  return (await rows(accountId, 'SELECT 1 FROM messages WHERE wa_message_id = $1', [INBOUND_WA_ID])).length;
}

async function eventRow(accountId: string, eventId: string) {
  return withTenant(db.app, accountId, async c =>
    (await c.query<{ processed_at: Date | null; attempts: number; last_error: string | null }>(
      'SELECT processed_at, attempts, last_error FROM cloud_webhook_events WHERE id = $1', [eventId])).rows[0]);
}

describe('handleMetaWebhook', () => {
  it('ingests the stored inbound fixture with the Web-side mapping, once', async () => {
    const { eventId } = await storeFixture(A, INBOUND_TEXT, '1');
    const rec = recorder();

    const res = await handleMetaWebhook({ accountId: A.accountId, eventId }, { pool: db.app, ingest: rec.ingest });

    expect(res.ran).toBe(true);
    expect(res.messages.map(r => r.status)).toEqual(['inserted']);
    // Exactly the WhatsApp Web mapping: chat jid, dm, wa id, not from me, sender = the chat, text type,
    // the mapped text, the fixture timestamp, source 'live'; the session is the cloud number's session.
    expect(rec.calls.length).toBe(1);
    const call = rec.calls[0];
    expect(call.accountId).toBe(A.accountId);
    expect(call.input).toEqual({
      sessionId: A.sessionId,
      chatJid: '971501111111@s.whatsapp.net',
      chatKind: 'dm',
      waMessageId: INBOUND_WA_ID,
      fromMe: false,
      senderJid: '971501111111@s.whatsapp.net',
      type: 'text',
      text: 'Is the Marina flat still free?',
      waTs: new Date(INBOUND_TS_SEC * 1000),
      source: 'live',
    });

    // Stored once, live, with the chat the fixture names.
    const msgs = await rows(A.accountId,
      'SELECT m.wa_message_id, m.source, m.type, m.text, m.from_me, m.seq, c.jid, c.kind FROM messages m JOIN chats c ON c.id = m.chat_id');
    expect(msgs.length).toBe(1);
    expect(msgs[0]).toMatchObject({ wa_message_id: INBOUND_WA_ID, source: 'live', type: 'text', from_me: false, jid: '971501111111@s.whatsapp.net', kind: 'dm' });
    expect(msgs[0].seq).not.toBeNull();

    // The event is processed, not failed.
    const row = await eventRow(A.accountId, eventId);
    expect(row.processed_at).not.toBeNull();
    expect(row.last_error).toBeNull();
  });

  it('skips an event that was processed already (ingest is not called again)', async () => {
    const { eventId } = await storeFixture(A, INBOUND_TEXT, '2');
    expect((await handleMetaWebhook({ accountId: A.accountId, eventId }, { pool: db.app })).ran).toBe(true);

    const rec = recorder();
    const again = await handleMetaWebhook({ accountId: A.accountId, eventId }, { pool: db.app, ingest: rec.ingest });
    expect(again.ran).toBe(false);
    expect(again.messages).toEqual([]);
    expect(rec.calls.length).toBe(0);
  });

  it('ingests every message echo, from me, with the echo mapping', async () => {
    const { eventId } = await storeFixture(A, ECHOES, 'e');
    const rec = recorder();

    const res = await handleMetaWebhook({ accountId: A.accountId, eventId }, { pool: db.app, ingest: rec.ingest });

    expect(res.ran).toBe(true);
    // The fixture holds four echoes (text, revoke, edit, image to a BSUID): all four are 'message' events.
    expect(res.messages.map(r => r.status)).toEqual(['inserted', 'inserted', 'inserted', 'inserted']);
    expect(rec.calls.length).toBe(4);
    expect(rec.calls.map(c => c.input.waMessageId))
      .toEqual(['wamid.ECHO1', 'wamid.ECHO2', 'wamid.ECHO3', 'wamid.ECHO4']);
    expect(rec.calls.every(c => c.input.fromMe)).toBe(true);
    expect(rec.calls.every(c => c.input.sessionId === A.sessionId)).toBe(true);
    expect(rec.calls.every(c => c.input.source === 'live')).toBe(true);
    expect(rec.calls.map(c => c.input.type)).toEqual(['text', 'revoke', 'edit', 'image']);
    // Echo 4 went to a BSUID-only user: its chat jid is the BSUID jid, not a phone.
    expect(rec.calls[3].input.chatJid).toBe('AE.BSUID222@bsuid');
    // The revoke/edit echoes carry no text (the mapper clears it).
    expect(rec.calls[1].input.text).toBeNull();
  });

  it('stores receipts and other non-message events without storing a message', async () => {
    const { eventId } = await storeFixture(A, STATUSES, 's');
    const rec = recorder();

    const res = await handleMetaWebhook({ accountId: A.accountId, eventId }, { pool: db.app, ingest: rec.ingest });

    expect(res.ran).toBe(true);
    // Receipts are not EngineEvent 'message': nothing goes to the pipeline here.
    expect(rec.calls.length).toBe(0);
    expect(res.messages).toEqual([]);
    expect((await eventRow(A.accountId, eventId)).processed_at).not.toBeNull();
  });

  it('leaves the event pending when ingest fails, and the same job succeeds on retry', async () => {
    const { eventId } = await storeFixture(A, INBOUND_TEXT, 'f');
    let calls = 0;
    const failing = async (): Promise<IngestResult> => {
      calls += 1;
      throw Object.assign(new Error('db down'), { name: 'IngestBoom' });
    };

    await expect(handleMetaWebhook({ accountId: A.accountId, eventId }, { pool: db.app, ingest: failing }))
      .rejects.toThrow('db down');
    expect(calls).toBe(1);

    // processEvent marked it failed: pending again, error name only (never the message text).
    const failed = await eventRow(A.accountId, eventId);
    expect(failed.processed_at).toBeNull();
    expect(failed.last_error).toBe('IngestBoom');
    expect(failed.last_error).not.toContain('9715');

    // The database retry (pendingEventIds -> the same job) gets the same mapping and completes, so the
    // event is processed and the message is stored exactly once however often the job runs.
    const res = await handleMetaWebhook({ accountId: A.accountId, eventId }, { pool: db.app });
    expect(res.ran).toBe(true);
    expect(['inserted', 'duplicate']).toContain(res.messages[0]?.status);
    expect(res.messages.length).toBe(1);
    expect(await storedFor(A.accountId)).toBe(1);
    expect((await eventRow(A.accountId, eventId)).processed_at).not.toBeNull();
  });

  it('is idempotent when two attempts race: one insert, one duplicate', async () => {
    const { eventId } = await storeFixture(A, INBOUND_TEXT, 'r');
    const [first, second] = await Promise.all([
      handleMetaWebhook({ accountId: A.accountId, eventId }, { pool: db.app }),
      handleMetaWebhook({ accountId: A.accountId, eventId }, { pool: db.app }),
    ]);
    // processEvent's claim lets exactly one of the two run the handler.
    expect([first.ran, second.ran].filter(x => x).length).toBe(1);
    expect((await rows(A.accountId, 'SELECT 1 FROM messages WHERE wa_message_id = $1', [INBOUND_WA_ID])).length).toBe(1);
  });

  it('skips an event of another tenant or an unknown id', async () => {
    const { eventId } = await storeFixture(A, INBOUND_TEXT, 'x');
    const rec = recorder();

    const other = await handleMetaWebhook({ accountId: B.accountId, eventId }, { pool: db.app, ingest: rec.ingest });
    expect(other.ran).toBe(false);
    expect(rec.calls.length).toBe(0);
    expect((await eventRow(A.accountId, eventId)).processed_at).toBeNull();

    const unknown = await handleMetaWebhook({ accountId: A.accountId, eventId: '999999999' }, { pool: db.app, ingest: rec.ingest });
    expect(unknown.ran).toBe(false);
    expect(rec.calls.length).toBe(0);
  });

  it('marks the event processed but ingests nothing when no cloud number matches', async () => {
    const C = await seedAccount(db, 'Agent C');
    await addNumber(C, 'PNID_C');
    const { eventId } = await storeFixture(C, INBOUND_TEXT, 'c');
    const rec = recorder();

    const res = await handleMetaWebhook({ accountId: C.accountId, eventId }, { pool: db.app, ingest: rec.ingest });

    expect(res.ran).toBe(true);
    expect(rec.calls.length).toBe(0);
    expect((await eventRow(C.accountId, eventId)).processed_at).not.toBeNull();
    // The event is still loadable for the ops screen (it was stored for C, not for A).
    expect((await loadEvent(db.app, C.accountId, eventId))?.id).toBe(eventId);
    expect(await loadEvent(db.app, A.accountId, eventId)).toBeNull();
  });
});
