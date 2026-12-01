// Tests for src/store.ts and src/processor.ts against a throwaway migrated Postgres database
// (packages/db/test/helpers.ts createTestDb), plan 5.3; CONTRACTS rule 6 (tenant safety).
//
// Proves:
//  - the two SECURITY DEFINER owner lookups (cloud_number_owner, cloud_waba_owners) answer with ids only,
//    without the caller's tenant context, while the tables themselves stay closed to app_user without it;
//  - channel_switches is append-only for app_user (insert + select, never update/delete);
//  - concurrent applySwitchEvent calls stay consistent (row lock + pure state machine): the snapshot is
//    always a valid state with its one send channel, the appended log is a chain ending at the snapshot;
//  - two concurrent processEvent calls handle one stored event exactly once (atomic claim).
//
// Everything runs offline: the local Postgres from docker compose only.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applySwitchEvent,
  claimEvent,
  eventKey,
  loadEvent,
  loadSwitch,
  markFailed,
  markProcessed,
  ownerOfNumber,
  ownersOfChange,
  ownersOfWaba,
  pendingEventIds,
  saveNumberDetails,
  storeChange,
} from '../src/store';
import { processEvent } from '../src/processor';
import type { CloudEvent, SwitchSnapshot, WebhookChange } from '../src/types';
import { createTestDb, seedAccount, type TestDb } from '../../db/test/helpers';

interface Tenant { accountId: string; sessionId: string }

let db: TestDb;
let A: Tenant;
let B: Tenant;

/** Raw change, shaped like a stored webhook change: ids only, no message text. */
function change(phoneNumberId: string | null, wabaId: string | null, mark: string): WebhookChange {
  return { wabaId, field: 'messages', phoneNumberId, displayPhone: null, value: { mark } };
}

/** Runs fn as the owner role inside the tenant context (setup and assertions only, never app code). */
async function asOwner<T>(accountId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.owner.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.account_id', $1, true)", [accountId]);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally { c.release(); }
}

async function addSession(accountId: string): Promise<string> {
  return asOwner(accountId, async c => (await c.query<{ id: string }>(
    "INSERT INTO wa_sessions (account_id, phone, state, privacy_done, linked_at) VALUES ($1, '971500000002', 'connected', true, now()) RETURNING id",
    [accountId])).rows[0].id);
}

/** The initial snapshot as jsonb (what a fresh number holds before the first switch event). */
const INITIAL_SNAPSHOT = {
  state: 'web_linked',
  sendChannel: 'web',
  wabaId: null,
  phoneNumberId: null,
  signupStartedAtMs: null,
  onboardedAtMs: null,
  contactsRequestId: null,
  historyRequestId: null,
  historyDeclined: false,
  verified: false,
  syncDeadlineMissed: false,
  webUnlinked: false,
  lastRemovalReason: null,
};

/** One cloud number for a tenant. */
async function addCloudNumber(t: Tenant, wabaId: string, phoneNumberId: string): Promise<void> {
  await asOwner(t.accountId, c => c.query(
    `INSERT INTO cloud_numbers (account_id, session_id, waba_id, phone_number_id, switch_state)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [t.accountId, t.sessionId, wabaId, phoneNumberId, JSON.stringify(INITIAL_SNAPSHOT)]));
}

interface SwitchRow { from_state: string; to_state: string; event: string; effects: string[] }

const switchRows = (t: Tenant): Promise<SwitchRow[]> => asOwner(t.accountId, async c =>
  (await c.query<SwitchRow>('SELECT from_state, to_state, event, effects FROM channel_switches WHERE session_id = $1 ORDER BY id', [t.sessionId])).rows);

interface EventRow { id: string; processed_at: Date | null; attempts: number; last_error: string | null }

const eventRows = (accountId: string): Promise<EventRow[]> => asOwner(accountId, async c =>
  (await c.query<EventRow>('SELECT id::text AS id, processed_at, attempts, last_error FROM cloud_webhook_events ORDER BY id')).rows);

/** The one channel allowed to send in a state (types.ts: SendChannel, R11). */
const channelFor = (state: string): string =>
  state === 'web_linked' || state === 'web_relink_needed' ? 'web'
    : state === 'api_active' || state === 'observer_relinked' ? 'cloud' : 'none';

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'Agent A');
  B = await seedAccount(db, 'Agent B');
}, 60_000);

afterAll(async () => {
  await db.drop();
});

// ---------------------------------------------------------------- owner lookups

describe('SECURITY DEFINER owner lookups', () => {
  it('answer with the owning ids only, with no tenant context set', async () => {
    const b2: Tenant = { accountId: B.accountId, sessionId: await addSession(B.accountId) };
    await addCloudNumber(A, 'WABA-L1', 'PNID-L1');
    await addCloudNumber(B, 'WABA-L1', 'PNID-L2');     // same WABA on purpose: ownersOfWaba lists ids
    await addCloudNumber(b2, 'WABA-L3', 'PNID-L3');
    await saveNumberDetails(db.app, A.accountId, A.sessionId, { displayPhone: '971501111111', tokenRef: 'ref:a' });

    // no set_config here: the functions are the only way in before the tenant is known
    expect(await ownerOfNumber(db.app, 'PNID-L1')).toEqual({ accountId: A.accountId, sessionId: A.sessionId });
    expect(await ownerOfNumber(db.app, 'PNID-L2')).toEqual({ accountId: B.accountId, sessionId: B.sessionId });
    expect(await ownerOfNumber(db.app, 'PNID-L3')).toEqual({ accountId: b2.accountId, sessionId: b2.sessionId });
    expect(await ownerOfNumber(db.app, 'PNID-unknown')).toBeNull();

    // the lookup returns ids only: never display_phone, token_ref or the switch state
    const one = await db.app.query('SELECT * FROM cloud_number_owner($1)', ['PNID-L1']);
    expect(one.fields.map(f => f.name).sort()).toEqual(['account_id', 'session_id']);
    expect(JSON.stringify(one.rows)).not.toContain('ref:a');
    expect(JSON.stringify(one.rows)).not.toContain('971501111111');

    const waba = await ownersOfWaba(db.app, 'WABA-L1');
    expect(waba).toHaveLength(2);
    expect(new Set(waba.map(x => x.accountId))).toEqual(new Set([A.accountId, B.accountId]));
    expect(await ownersOfWaba(db.app, 'WABA-NONE')).toEqual([]);
  });

  it('ownersOfChange goes by phone number id, else by WABA for account_update', async () => {
    // a fresh session: cloud_numbers allows one number per session
    const a2: Tenant = { accountId: A.accountId, sessionId: await addSession(A.accountId) };
    await addCloudNumber(a2, 'WABA-L4', 'PNID-L4');
    const a3: Tenant = { accountId: A.accountId, sessionId: await addSession(A.accountId) };
    await addCloudNumber(a3, 'WABA-L5', 'PNID-L5');
    expect(await ownersOfChange(db.app, change('PNID-L4', 'WABA-L4', 'x'))).toEqual([{ accountId: a2.accountId, sessionId: a2.sessionId }]);
    expect(await ownersOfChange(db.app, change(null, 'WABA-L5', 'x'))).toEqual([{ accountId: a3.accountId, sessionId: a3.sessionId }]);
    expect(await ownersOfChange(db.app, change('PNID-unknown', 'WABA-L4', 'x'))).toEqual([]);
    expect(await ownersOfChange(db.app, change(null, null, 'x'))).toEqual([]);
  });

  it('the tables stay closed without a tenant (RLS, not the functions)', async () => {
    // one fresh tenant for this test: rows of a tenant are invisible to any statement without its id
    const t: Tenant = { accountId: A.accountId, sessionId: await addSession(A.accountId) };
    await addCloudNumber(t, 'WABA-RLS', 'PNID-RLS');
    await storeChange(db.app, t, change('PNID-RLS', 'WABA-RLS', 'hidden'));
    expect((await switchRows(t)).length).toBe(0);
    await applySwitchEvent(db.app, t.accountId, t.sessionId, { type: 'start_signup', checklistAccepted: true }, 1_000);
    expect((await switchRows(t)).length).toBe(1);

    // no tenant set: app_user sees no rows at all (RLS), only the two functions answer
    for (const table of ['cloud_numbers', 'cloud_webhook_events', 'channel_switches']) {
      const r = await db.app.query(`SELECT * FROM ${table}`);
      expect(r.rows).toEqual([]);
    }
    // app_user has no tenant either while it looks an owner up: ids only, never the row itself
    const found = await ownerOfNumber(db.app, 'PNID-RLS');
    expect(found).toEqual({ accountId: t.accountId, sessionId: t.sessionId });
    expect(Object.keys(found ?? {}).sort()).toEqual(['accountId', 'sessionId']);
    const waba = await ownersOfWaba(db.app, 'WABA-RLS');
    expect(waba.every(o => Object.keys(o).sort().join(',') === 'accountId,sessionId')).toBe(true);
    expect(await ownersOfChange(db.app, change(null, null, 'x'))).toEqual([]);
  });
});

// ---------------------------------------------------------------- append-only switch log

describe('channel_switches is append-only', () => {
  it('app_user may append and read but never update or delete a row', async () => {
    const t: Tenant = { accountId: A.accountId, sessionId: await addSession(A.accountId) };
    await addCloudNumber(t, 'WABA-AO', 'PNID-AO');
    const r = await applySwitchEvent(db.app, t.accountId, t.sessionId, { type: 'start_signup', checklistAccepted: true }, 1_000);
    expect(r.ok).toBe(true);
    const rows = await switchRows(t);
    expect(rows).toEqual([{ from_state: 'web_linked', to_state: 'unlink_pending', event: 'start_signup', effects: ['hold_sends', 'expect_web_close'] }]);

    // same tenant context, same rows: the grant itself forbids the change (no policy can lift it).
    // app_user here, because the owner role is a superuser and would bypass the grant.
    const c = await db.app.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.account_id', $1, true)", [t.accountId]);
      await expect(c.query("UPDATE channel_switches SET to_state = 'api_active'")).rejects.toThrow(/permission denied/i);
      await c.query('ROLLBACK');   // end the aborted transaction before the next statement
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.account_id', $1, true)", [t.accountId]);
      await expect(c.query('DELETE FROM channel_switches')).rejects.toThrow(/permission denied/i);
      await c.query('ROLLBACK');
    } finally { c.release(); }
    expect(await switchRows(t)).toEqual(rows);
  });

  it('appends only when the state or the effects change; a rejected event changes nothing', async () => {
    const t: Tenant = { accountId: A.accountId, sessionId: await addSession(A.accountId) };
    await addCloudNumber(t, 'WABA-AO2', 'PNID-AO2');
    expect((await applySwitchEvent(db.app, t.accountId, t.sessionId, { type: 'start_signup', checklistAccepted: true }, 1_000)).ok).toBe(true);
    await applySwitchEvent(db.app, t.accountId, t.sessionId, { type: 'web_closed', code: null }, 2_000);
    const before = (await switchRows(t)).length;
    const snap = await loadSwitch(db.app, t.accountId, t.sessionId);

    // a tick in unlink_pending changes nothing: no row, and the snapshot stays as it was
    expect((await applySwitchEvent(db.app, t.accountId, t.sessionId, { type: 'tick' }, 3_000)).ok).toBe(true);
    expect((await switchRows(t)).length).toBe(before);
    expect(await loadSwitch(db.app, t.accountId, t.sessionId)).toEqual(snap);

    // a rejected event (a second checklist start in unlink_pending) changes nothing at all
    const bad = await applySwitchEvent(db.app, t.accountId, t.sessionId, { type: 'start_signup', checklistAccepted: true }, 4_000);
    expect(bad.ok).toBe(false);
    expect((await switchRows(t)).length).toBe(before);
    expect(await loadSwitch(db.app, t.accountId, t.sessionId)).toEqual(snap);

    // signup_finished carries the Meta ids and effects, and appends exactly one row
    expect((await applySwitchEvent(db.app, t.accountId, t.sessionId, { type: 'signup_finished', wabaId: 'WABA-AO2', phoneNumberId: 'PNID-AO2' }, 5_000)).ok).toBe(true);
    expect((await switchRows(t)).length).toBe(before + 1);
    const after = await loadSwitch(db.app, t.accountId, t.sessionId);
    expect(after.state).toBe('coexist_onboarded');
    expect(after.phoneNumberId).toBe('PNID-AO2');
    expect(await ownerOfNumber(db.app, 'PNID-AO2')).toEqual({ accountId: t.accountId, sessionId: t.sessionId });
  });
});

// ---------------------------------------------------------------- concurrent switch events

describe('concurrent applySwitchEvent', () => {
  it('two identical signup starts: exactly one is applied, the other is rejected', async () => {
    const t: Tenant = { accountId: B.accountId, sessionId: await addSession(B.accountId) };
    await addCloudNumber(t, 'WABA-C1', 'PNID-C1');
    const ev = { type: 'start_signup', checklistAccepted: true } as const;
    const [r1, r2] = await Promise.all([
      applySwitchEvent(db.app, t.accountId, t.sessionId, ev, 1_000),
      applySwitchEvent(db.app, t.accountId, t.sessionId, ev, 1_000),
    ]);
    expect([r1, r2].filter(r => r.ok)).toHaveLength(1);
    // the loser saw a state where its event is no longer valid
    expect([r1, r2].filter(r => !r.ok).every(r => r.snapshot.state === 'unlink_pending')).toBe(true);

    const snap = await loadSwitch(db.app, t.accountId, t.sessionId);
    expect(snap.state).toBe('unlink_pending');
    expect(snap.sendChannel).toBe('none');          // R11: no send channel while switching
    expect(await switchRows(t)).toEqual([{ from_state: 'web_linked', to_state: 'unlink_pending', event: 'start_signup', effects: ['hold_sends', 'expect_web_close'] }]);
  });

  it('many concurrent updates leave a valid snapshot equal to the last appended switch', async () => {
    const t: Tenant = { accountId: B.accountId, sessionId: await addSession(B.accountId) };
    await addCloudNumber(t, 'WABA-C2', 'PNID-C2');
    const events = [
      { type: 'start_signup', checklistAccepted: true },
      { type: 'start_signup', checklistAccepted: true },
      { type: 'signup_cancelled' },
      { type: 'start_signup', checklistAccepted: false },
      { type: 'web_closed', code: null },
      { type: 'start_signup', checklistAccepted: true },
      { type: 'signup_finished', wabaId: 'WABA-C2', phoneNumberId: 'PNID-C2' },
      { type: 'tick' },
    ] as const;
    const results = await Promise.all(events.map((e, i) => applySwitchEvent(db.app, t.accountId, t.sessionId, e, 1_000 + i)));
    expect(results.some(r => r.ok)).toBe(true);

    const snap: SwitchSnapshot = await loadSwitch(db.app, t.accountId, t.sessionId);
    expect(['web_linked', 'web_relink_needed', 'unlink_pending', 'coexist_onboarded', 'api_active']).toContain(snap.state);
    // the one-channel invariant holds after every concurrent run
    expect(snap.sendChannel).toBe(channelFor(snap.state));

    // the append log is a chain: each row starts where the previous one ended, and its last row is the snapshot
    const rows = await switchRows(t);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].from_state).toBe('web_linked');
    for (let i = 1; i < rows.length; i += 1) expect(rows[i].from_state).toBe(rows[i - 1].to_state);
    expect(rows[rows.length - 1].to_state).toBe(snap.state);

    // the ids a concurrent signup_finished recorded are the tenant's own (or never set)
    if (snap.phoneNumberId !== null) expect(snap.phoneNumberId).toBe('PNID-C2');
    expect(await ownerOfNumber(db.app, 'PNID-C2')).toEqual({ accountId: t.accountId, sessionId: t.sessionId });
  });

  it('concurrent signups on two sessions of one account stay in their own row', async () => {
    // a fresh second session: cloud_numbers allows one number per session
    const t1: Tenant = { accountId: A.accountId, sessionId: await addSession(A.accountId) };
    const t2: Tenant = { accountId: A.accountId, sessionId: await addSession(A.accountId) };
    await addCloudNumber(t1, 'WABA-S1', 'PNID-S1');
    await addCloudNumber(t2, 'WABA-S2', 'PNID-S2');
    const [a, b] = await Promise.all([
      applySwitchEvent(db.app, t1.accountId, t1.sessionId, { type: 'start_signup', checklistAccepted: true }, 5_000),
      applySwitchEvent(db.app, t2.accountId, t2.sessionId, { type: 'start_signup', checklistAccepted: true }, 5_000),
    ]);
    expect(a.ok && b.ok).toBe(true);
    expect((await loadSwitch(db.app, t1.accountId, t1.sessionId)).state).toBe('unlink_pending');
    expect((await loadSwitch(db.app, t2.accountId, t2.sessionId)).state).toBe('unlink_pending');
    // each session keeps its own number: the switch of one never rewrites the other
    expect(await ownerOfNumber(db.app, 'PNID-S1')).toEqual({ accountId: t1.accountId, sessionId: t1.sessionId });
    expect(await ownerOfNumber(db.app, 'PNID-S2')).toEqual({ accountId: t2.accountId, sessionId: t2.sessionId });
  });
});

// ---------------------------------------------------------------- stored events and the claim

describe('stored events and processEvent', () => {
  it('storeChange is idempotent on the change, the claim wins once, and a failure releases it', async () => {
    const c = change('PNID-P1', 'WABA-P1', 'once');
    const owner = { accountId: A.accountId, sessionId: A.sessionId };
    const first = await storeChange(db.app, owner, c);
    expect(first.duplicate).toBe(false);
    expect(await storeChange(db.app, owner, { ...c })).toEqual({ id: first.id, duplicate: true });
    expect(eventKey(c)).toBe(eventKey({ ...c }));

    expect(await pendingEventIds(db.app, A.accountId)).toContain(first.id);
    expect(await loadEvent(db.app, A.accountId, first.id)).toMatchObject({ id: first.id, processedAt: null });

    // a claim wins once; the second claim of the same event gets nothing
    expect((await claimEvent(db.app, A.accountId, first.id))?.id).toBe(first.id);
    expect(await claimEvent(db.app, A.accountId, first.id)).toBeNull();
    expect(await pendingEventIds(db.app, A.accountId)).not.toContain(first.id);

    // a failure releases the claim, counts the attempt and keeps the class name only
    await markFailed(db.app, A.accountId, first.id, 'HandlerBoom');
    expect(await pendingEventIds(db.app, A.accountId)).toContain(first.id);
    let row = (await eventRows(A.accountId)).find(r => r.id === first.id)!;
    expect(row.processed_at).toBeNull();
    expect(row.last_error).toBe('HandlerBoom');

    await markProcessed(db.app, A.accountId, first.id);
    row = (await eventRows(A.accountId)).find(r => r.id === first.id)!;
    expect(row.processed_at).not.toBeNull();
    expect(row.attempts).toBe(2);
    expect(row.last_error).toBeNull();
  });

  it('two concurrent processEvent calls handle the event exactly once', async () => {
    const { id } = await storeChange(db.app, { accountId: A.accountId, sessionId: A.sessionId }, change('PNID-P2', 'WABA-P2', 'twice'));

    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const handler = async (_change: WebhookChange, _events: CloudEvent[]) => {
      calls += 1;
      await gate;
    };
    const first = processEvent(db.app, A.accountId, id, handler);
    // the second processor must not block on the first one's handler: it sees the claim and returns
    const second = processEvent(db.app, A.accountId, id, handler);
    expect(await second).toEqual({ ran: false });
    release();
    expect(await first).toEqual({ ran: true });

    expect(calls).toBe(1);
    const row = (await eventRows(A.accountId)).find(r => r.id === id)!;
    expect(row.processed_at).not.toBeNull();
    expect(row.attempts).toBe(1);
  });

  it('a burst of processors on one event runs the handler once', async () => {
    const { id } = await storeChange(db.app, { accountId: A.accountId, sessionId: A.sessionId }, change('PNID-P3', 'WABA-P3', 'burst'));
    let calls = 0;
    const results = await Promise.all(Array.from({ length: 6 }, () =>
      processEvent(db.app, A.accountId, id, () => { calls += 1; })));
    expect(calls).toBe(1);
    expect(results.filter(r => r.ran)).toHaveLength(1);
  });

  it('a handler error releases the claim; another attempt runs it again and succeeds', async () => {
    const { id } = await storeChange(db.app, { accountId: A.accountId, sessionId: A.sessionId }, change('PNID-P4', 'WABA-P4', 'retry'));
    const boom = Object.assign(new Error('boom'), { name: 'HandlerBoom' });
    await expect(processEvent(db.app, A.accountId, id, () => { throw boom; })).rejects.toThrow(boom);
    let row = (await eventRows(A.accountId)).find(r => r.id === id)!;
    expect(row.processed_at).toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.last_error).toBe('HandlerBoom');

    expect((await processEvent(db.app, A.accountId, id, () => undefined)).ran).toBe(true);
    row = (await eventRows(A.accountId)).find(r => r.id === id)!;
    expect(row.processed_at).not.toBeNull();
    expect(row.attempts).toBe(2);
    expect(row.last_error).toBeNull();
  });

  it('another tenant can neither claim nor process the event', async () => {
    const { id } = await storeChange(db.app, { accountId: A.accountId, sessionId: A.sessionId }, change('PNID-P5', 'WABA-P5', 'tenant'));
    expect(await claimEvent(db.app, B.accountId, id)).toBeNull();
    let called = 0;
    expect((await processEvent(db.app, B.accountId, id, () => { called += 1; })).ran).toBe(false);
    expect(called).toBe(0);
    const row = (await eventRows(A.accountId)).find(r => r.id === id)!;
    expect(row.processed_at).toBeNull();
  });
});
