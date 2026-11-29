// Lead contract for the live-update cursor (plan 8.4). Every function takes a PoolClient already inside
// withTenant(pool, accountId, ...): no BEGIN/COMMIT here and app.account_id is never set here.
import type { PoolClient } from 'pg';
import type { UiEvent, UiEventEnvelope } from '@mr-agent/shared';

/** pg_notify channel the API listens on and forwards to Socket.IO room `account:<accountId>`. */
export const UI_NOTIFY_CHANNEL = 'ui';

/**
 * Appends one event for a session and returns its per-session seq.
 * The UPDATE of wa_sessions takes the row lock, so concurrent writers are serialised and seq order equals
 * commit order (plan 8.4). A session not visible to this tenant has no row -> session_not_found.
 */
export async function appendUiEvent(db: PoolClient, accountId: string, sessionId: string, e: UiEvent): Promise<number> {
  // 1. Reserve the next seq: RETURNING the old value gives this event its number.
  const bumped = await db.query<{ next_ui_seq: string }>(
    `UPDATE wa_sessions
        SET next_ui_seq = next_ui_seq + 1
      WHERE id = $1
      RETURNING next_ui_seq`,
    [sessionId],
  );
  if (bumped.rowCount === 0) throw new Error('session_not_found');
  const seq = Number(bumped.rows[0].next_ui_seq);

  // 2. Store the payload without its `type` (ids only, never message text).
  const { type, ...payload } = e as UiEvent & { type: string };
  await db.query(
    `INSERT INTO ui_events (session_id, seq, account_id, type, payload_ref)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [sessionId, seq, accountId, type, JSON.stringify(payload)],
  );

  // 3. Tell listeners after commit (pg_notify is transactional).
  await db.query('SELECT pg_notify($1, $2)', [UI_NOTIFY_CHANNEL, `${accountId}:${sessionId}:${seq}`]);
  return seq;
}

/** Catch-up read: events of a session after sinceSeq, oldest first. RLS limits this to the tenant. */
export async function listUiEvents(db: PoolClient, sessionId: string, sinceSeq: number, limit = 500): Promise<UiEventEnvelope[]> {
  const rows = await db.query<{ seq: string; created_at: Date; type: string; payload_ref: Record<string, unknown> }>(
    `SELECT seq, created_at, type, payload_ref
       FROM ui_events
      WHERE session_id = $1 AND seq > $2
      ORDER BY seq
      LIMIT $3`,
    [sessionId, sinceSeq, limit],
  );
  return rows.rows.map(r => ({
    sessionId,
    seq: Number(r.seq),
    at: new Date(r.created_at).toISOString(),
    event: { type: r.type, ...r.payload_ref } as UiEvent,
  }));
}
