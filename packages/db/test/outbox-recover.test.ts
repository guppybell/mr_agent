// recoverStuckSends: sends a crashed host left 'sending' go back to 'pending' with attempts kept (plan 4.10,
// BACKEND-REMAINING 1.12). A row that already used its last attempt goes to 'failed' instead.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, seedAccount, type TestDb } from './helpers';
import { withTenant } from '../src/tenant';
import { claimOutbox, enqueueSend, MAX_SEND_ATTEMPTS, recoverStuckSends } from '../src/outbox';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
// A second session inside tenant A, so "another session's row" stays inside one tenant.
let A2: string;

const NOW = new Date('2026-03-01T12:00:00Z');
const STALE = new Date(NOW.getTime() - 5 * 60_000); // claimed 5 minutes ago, past the 2-minute default

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
  await withTenant(db.app, A.accountId, async c => {
    await c.query(
      "INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, '971501111111@s.whatsapp.net', 'dm')",
      [A.accountId, A.sessionId]);
    const s = await c.query<{ id: string }>(
      "INSERT INTO wa_sessions (account_id, phone, state, privacy_done, linked_at) VALUES ($1, '971500000002', 'connected', true, now()) RETURNING id",
      [A.accountId]);
    A2 = s.rows[0].id;
  });
}, 60_000);
afterAll(async () => { await db?.drop(); });

/** Queues a send in tenant A's first chat, then optionally forces it into 'sending' with a claim time. */
async function seedSend(key: string, claimedAt: Date | null, attempts = 0): Promise<string> {
  return withTenant(db.app, A.accountId, async c => {
    const chat = await c.query<{ id: string }>('SELECT id FROM chats ORDER BY created_at LIMIT 1');
    const { messageId } = await enqueueSend(c, A.accountId, { chatId: chat.rows[0].id, idempotencyKey: key, text: 'hi', by: 'agent' });
    if (claimedAt) {
      await c.query("UPDATE outbox SET status = 'sending', claimed_at = $2, attempts = $3 WHERE message_id = $1",
        [messageId, claimedAt, attempts]);
    }
    return messageId;
  });
}

async function outboxRow(messageId: string): Promise<{ status: string; attempts: number }> {
  return withTenant(db.app, A.accountId, async c => {
    const r = await c.query<{ status: string; attempts: number }>(
      'SELECT status, attempts FROM outbox WHERE message_id = $1', [messageId]);
    return r.rows[0];
  });
}

describe('recoverStuckSends', () => {
  it('moves a stuck sending row back to pending and keeps its attempts', async () => {
    const id = await seedSend('stuck', STALE, 1);
    const n = await withTenant(db.app, A.accountId, c => recoverStuckSends(c, A.sessionId, 120000, NOW));
    expect(n).toBe(1);
    expect(await outboxRow(id)).toEqual({ status: 'pending', attempts: 1 });
  });

  it('leaves a freshly claimed row alone', async () => {
    const fresh = new Date(NOW.getTime() - 30_000);
    const id = await seedSend('fresh', fresh, 1);
    const n = await withTenant(db.app, A.accountId, c => recoverStuckSends(c, A.sessionId, 120000, NOW));
    expect(n).toBe(0);
    expect(await outboxRow(id)).toEqual({ status: 'sending', attempts: 1 });
  });

  it('leaves another session of the same tenant alone', async () => {
    const id = await withTenant(db.app, A.accountId, async c => {
      const chat = await c.query<{ id: string }>('SELECT id FROM chats ORDER BY created_at LIMIT 1');
      const { messageId } = await enqueueSend(c, A.accountId, { chatId: chat.rows[0].id, idempotencyKey: 'other-session', text: 'hi', by: 'agent' });
      await c.query("UPDATE outbox SET session_id = $2, status = 'sending', claimed_at = $3, attempts = 1 WHERE message_id = $1",
        [messageId, A2, STALE]);
      return messageId;
    });
    const n = await withTenant(db.app, A.accountId, c => recoverStuckSends(c, A.sessionId, 120000, NOW));
    expect(n).toBe(0);
    expect(await outboxRow(id)).toEqual({ status: 'sending', attempts: 1 });
  });

  it('does not see the stuck row of another tenant', async () => {
    await holdSendingForB();
    const n = await withTenant(db.app, A.accountId, c => recoverStuckSends(c, B.sessionId, 120000, NOW));
    expect(n).toBe(0);
    const still = await withTenant(db.app, B.accountId, async c => {
      const r = await c.query<{ status: string }>('SELECT status FROM outbox');
      return r.rows.map(x => x.status);
    });
    expect(still).toEqual(['sending']);
  });

  it('fails a stuck row that is at its last attempt', async () => {
    const id = await seedSend('last-attempt', STALE, MAX_SEND_ATTEMPTS);
    const n = await withTenant(db.app, A.accountId, c => recoverStuckSends(c, A.sessionId, 120000, NOW));
    expect(n).toBe(1);
    expect(await outboxRow(id)).toEqual({ status: 'failed', attempts: MAX_SEND_ATTEMPTS });
    const msg = await withTenant(db.app, A.accountId, async c =>
      (await c.query<{ status: string }>('SELECT status FROM messages WHERE id = $1', [id])).rows[0].status);
    expect(msg).toBe('failed');
  });

  it('claimOutbox records when a row entered sending, so it can be recovered later', async () => {
    // A chat whose outbox rows sort first (order is not_before, created_at), so it is claimed first.
    const id = await withTenant(db.app, A.accountId, async c => {
      const chat = await c.query<{ id: string }>(
        "INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, '971503333333@s.whatsapp.net', 'dm') RETURNING id",
        [A.accountId, A.sessionId]);
      const { messageId } = await enqueueSend(c, A.accountId, { chatId: chat.rows[0].id, idempotencyKey: 'claimed', text: 'hi', by: 'agent' });
      await c.query('UPDATE outbox SET not_before = $2 WHERE message_id = $1', [messageId, new Date('2020-01-01T00:00:00Z')]);
      return messageId;
    });
    const item = await withTenant(db.app, A.accountId, c => claimOutbox(c, A.sessionId, NOW));
    expect(item?.messageId).toBe(id);
    const claimed = await withTenant(db.app, A.accountId, async c =>
      (await c.query<{ claimed_at: Date | null }>('SELECT claimed_at FROM outbox WHERE message_id = $1', [id])).rows[0].claimed_at);
    expect(claimed).not.toBeNull();
    // Stamped at the claim time, so a recovery run right after the claim does not touch it.
    expect(new Date(claimed!).getTime()).toBe(NOW.getTime());
    const n = await withTenant(db.app, A.accountId, c => recoverStuckSends(c, A.sessionId, 120000, NOW));
    expect(n).toBe(0);
  });
});

/** Tenant B gets a chat and a send stuck in 'sending', set up as B. */
async function holdSendingForB(): Promise<void> {
  await withTenant(db.app, B.accountId, async c => {
    const chat = await c.query<{ id: string }>(
      "INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, '971502222222@s.whatsapp.net', 'dm') RETURNING id",
      [B.accountId, B.sessionId]);
    const { messageId } = await enqueueSend(c, B.accountId, { chatId: chat.rows[0].id, idempotencyKey: 'b-stuck', text: 'hi', by: 'agent' });
    await c.query("UPDATE outbox SET status = 'sending', claimed_at = $2, attempts = 1 WHERE message_id = $1", [messageId, STALE]);
  });
}
