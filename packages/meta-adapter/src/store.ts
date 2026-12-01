// Lead-written (tenant safety, CONTRACTS rule 6). Every query runs inside withTenant as app_user, except the
// two SECURITY DEFINER owner lookups, which return ids only.
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { withTenant } from '@mr-agent/db';
import type { SwitchEvent, SwitchResult, SwitchSnapshot, WebhookChange } from './types';
import { initialSnapshot, transition } from './switch-machine';

export interface NumberOwner { accountId: string; sessionId: string }

/** Which tenant owns a Meta phone number id (null when unknown). */
export async function ownerOfNumber(pool: Pool, phoneNumberId: string): Promise<NumberOwner | null> {
  const r = await pool.query<{ account_id: string; session_id: string }>('SELECT account_id, session_id FROM cloud_number_owner($1)', [phoneNumberId]);
  return r.rows[0] ? { accountId: r.rows[0].account_id, sessionId: r.rows[0].session_id } : null;
}

/** Tenants with a number under this WABA (account_update events carry no phone number id). */
export async function ownersOfWaba(pool: Pool, wabaId: string): Promise<NumberOwner[]> {
  const r = await pool.query<{ account_id: string; session_id: string }>('SELECT account_id, session_id FROM cloud_waba_owners($1)', [wabaId]);
  return r.rows.map(x => ({ accountId: x.account_id, sessionId: x.session_id }));
}

/** Owners of one webhook change: by phone number id, else (account_update) by WABA. */
export async function ownersOfChange(pool: Pool, change: WebhookChange): Promise<NumberOwner[]> {
  if (change.phoneNumberId) {
    const o = await ownerOfNumber(pool, change.phoneNumberId);
    return o ? [o] : [];
  }
  return change.wabaId ? ownersOfWaba(pool, change.wabaId) : [];
}

/** Stable idempotency key: Meta retries send the same bytes, so the same change gives the same key. */
export function eventKey(change: WebhookChange): string {
  return createHash('sha256')
    .update(JSON.stringify([change.field, change.wabaId, change.phoneNumberId, change.value]))
    .digest('hex');
}

/** Stores one change for one tenant. duplicate=true when this exact change was stored before. */
export async function storeChange(pool: Pool, owner: NumberOwner, change: WebhookChange): Promise<{ id: string; duplicate: boolean }> {
  const key = eventKey(change);
  return withTenant(pool, owner.accountId, async db => {
    const ins = await db.query<{ id: string }>(
      `INSERT INTO cloud_webhook_events (account_id, phone_number_id, waba_id, field, event_key, payload)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (account_id, event_key) DO NOTHING RETURNING id`,
      [owner.accountId, change.phoneNumberId, change.wabaId, change.field, key, JSON.stringify(change)]);
    if (ins.rows[0]) return { id: String(ins.rows[0].id), duplicate: false };
    const old = await db.query<{ id: string }>('SELECT id FROM cloud_webhook_events WHERE account_id = $1 AND event_key = $2', [owner.accountId, key]);
    return { id: String(old.rows[0].id), duplicate: true };
  });
}

export interface StoredEvent { id: string; change: WebhookChange; processedAt: Date | null; attempts: number }

/**
 * Claims one pending event for processing: the atomic UPDATE is the lock, so of two processors that
 * call it at once exactly one gets the row (processed_at is set inside the statement, after which no
 * claim matches). Null when the event does not exist for this tenant or another processor has it.
 */
export async function claimEvent(pool: Pool, accountId: string, id: string): Promise<StoredEvent | null> {
  return withTenant(pool, accountId, async db => {
    const r = await db.query<{ id: string; payload: WebhookChange; processed_at: Date | null; attempts: number }>(
      `UPDATE cloud_webhook_events SET processed_at = now()
       WHERE id = $1 AND processed_at IS NULL
       RETURNING id, payload, processed_at, attempts`, [id]);
    const x = r.rows[0];
    if (!x) return null;
    return { id: String(x.id), change: x.payload, processedAt: x.processed_at, attempts: x.attempts };
  });
}

export async function loadEvent(pool: Pool, accountId: string, id: string): Promise<StoredEvent | null> {
  return withTenant(pool, accountId, async db => {
    const r = await db.query<{ id: string; payload: WebhookChange; processed_at: Date | null; attempts: number }>(
      'SELECT id, payload, processed_at, attempts FROM cloud_webhook_events WHERE id = $1', [id]);
    const x = r.rows[0];
    return x ? { id: String(x.id), change: x.payload, processedAt: x.processed_at, attempts: x.attempts } : null;
  });
}

/** Unprocessed events of one tenant, oldest first (recovery after a crash). */
export async function pendingEventIds(pool: Pool, accountId: string, limit = 100): Promise<string[]> {
  return withTenant(pool, accountId, async db => {
    const r = await db.query<{ id: string }>('SELECT id FROM cloud_webhook_events WHERE processed_at IS NULL ORDER BY id LIMIT $1', [limit]);
    return r.rows.map(x => String(x.id));
  });
}

export async function markProcessed(pool: Pool, accountId: string, id: string): Promise<void> {
  await withTenant(pool, accountId, db => db.query(
    'UPDATE cloud_webhook_events SET processed_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1', [id]));
}

/**
 * errorCode: a class name or Meta code only, never message content. Also releases the claim (processed_at
 * back to NULL), so the event stays pending for the database retry instead of looking done.
 */
export async function markFailed(pool: Pool, accountId: string, id: string, errorCode: string): Promise<void> {
  await withTenant(pool, accountId, db => db.query(
    'UPDATE cloud_webhook_events SET processed_at = NULL, attempts = attempts + 1, last_error = $2 WHERE id = $1', [id, errorCode.slice(0, 120)]));
}

// ---------------------------------------------------------------- numbers and the switch

export async function loadSwitch(pool: Pool, accountId: string, sessionId: string): Promise<SwitchSnapshot> {
  return withTenant(pool, accountId, async db => {
    const r = await db.query<{ switch_state: SwitchSnapshot }>('SELECT switch_state FROM cloud_numbers WHERE session_id = $1', [sessionId]);
    return r.rows[0]?.switch_state ?? initialSnapshot();
  });
}

/**
 * Applies one switch event atomically: locks the row, runs the pure state machine, saves the new snapshot
 * (and the Meta ids it carries) and appends to channel_switches. Rejected events change nothing.
 */
export async function applySwitchEvent(pool: Pool, accountId: string, sessionId: string, event: SwitchEvent, nowMs = Date.now()): Promise<SwitchResult> {
  return withTenant(pool, accountId, async db => {
    const r = await db.query<{ switch_state: SwitchSnapshot }>('SELECT switch_state FROM cloud_numbers WHERE session_id = $1 FOR UPDATE', [sessionId]);
    const before = r.rows[0]?.switch_state ?? initialSnapshot();
    const res = transition(before, event, nowMs);
    if (!res.ok) return res;
    const s = res.snapshot;
    await db.query(
      `INSERT INTO cloud_numbers (account_id, session_id, waba_id, phone_number_id, switch_state)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (session_id) DO UPDATE SET switch_state = EXCLUDED.switch_state,
         waba_id = COALESCE(EXCLUDED.waba_id, cloud_numbers.waba_id),
         phone_number_id = COALESCE(EXCLUDED.phone_number_id, cloud_numbers.phone_number_id),
         updated_at = now()`,
      [accountId, sessionId, s.wabaId, s.phoneNumberId, JSON.stringify(s)]);
    if (before.state !== s.state || res.effects.length > 0) {
      await db.query('INSERT INTO channel_switches (account_id, session_id, from_state, to_state, event, effects) VALUES ($1, $2, $3, $4, $5, $6)',
        [accountId, sessionId, before.state, s.state, event.type, res.effects]);
    }
    return res;
  });
}

/** Saves what Embedded Signup returned. tokenRef is a reference to the encrypted token, never the token. */
export async function saveNumberDetails(pool: Pool, accountId: string, sessionId: string, d: { displayPhone?: string | null; tokenRef?: string | null }): Promise<void> {
  await withTenant(pool, accountId, db => db.query(
    `UPDATE cloud_numbers SET display_phone = COALESCE($2, display_phone), token_ref = COALESCE($3, token_ref), updated_at = now()
     WHERE session_id = $1`, [sessionId, d.displayPhone ?? null, d.tokenRef ?? null]));
}
