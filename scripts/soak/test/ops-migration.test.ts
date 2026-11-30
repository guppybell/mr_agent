// Migration 700_ops (S7): soak_runs and alerts keep tenants apart; system alerts are invisible to tenants.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { withTenant } from '@mr-agent/db';
import { ingestOnce, localIngest, readStored } from '../src/sink';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
}, 60_000);
afterAll(async () => { await db?.drop(); });

describe('700_ops', () => {
  it('soak_runs are per tenant', async () => {
    await withTenant(db.app, A.accountId, c => c.query("INSERT INTO soak_runs (account_id, session_id, kind, profile) VALUES ($1, $2, 'fake', 'busy')", [A.accountId, A.sessionId]));
    const b = await withTenant(db.app, B.accountId, c => c.query('SELECT count(*)::int n FROM soak_runs'));
    expect(b.rows[0].n).toBe(0);
    await expect(withTenant(db.app, B.accountId, c => c.query("INSERT INTO soak_runs (account_id, kind, profile) VALUES ($1, 'fake', 'x')", [A.accountId])))
      .rejects.toThrow(/row-level security/);
  });
  it('agent alerts are per tenant; an agent alert needs an account', async () => {
    await withTenant(db.app, A.accountId, c => c.query(
      "INSERT INTO alerts (account_id, session_id, scope, kind, severity, fingerprint) VALUES ($1, $2, 'agent', 'needs_relink', 'warning', 'fp-a')", [A.accountId, A.sessionId]));
    expect((await withTenant(db.app, B.accountId, c => c.query('SELECT count(*)::int n FROM alerts'))).rows[0].n).toBe(0);
    expect((await withTenant(db.app, A.accountId, c => c.query('SELECT count(*)::int n FROM alerts'))).rows[0].n).toBe(1);
    await expect(withTenant(db.app, A.accountId, c => c.query(
      "INSERT INTO alerts (scope, kind, severity, fingerprint) VALUES ('agent', 'x', 'warning', 'fp-x')"))).rejects.toThrow();
  });
  it('app_user cannot write or read system alerts directly, only through the functions', async () => {
    await expect(db.app.query("INSERT INTO alerts (scope, kind, severity, fingerprint) VALUES ('system', 'pipeline_stalled', 'page', 'fp-s')"))
      .rejects.toThrow(/row-level security/);
    const id1 = (await db.app.query("SELECT record_system_alert('pipeline_stalled', 'page', 'fp-s', '{\"oldestAgeSec\": 400}') id")).rows[0].id;
    const id2 = (await db.app.query("SELECT record_system_alert('pipeline_stalled', 'page', 'fp-s', '{}') id")).rows[0].id;
    expect(id1).toBe(id2);                                              // idempotent while firing
    expect((await db.app.query('SELECT count(*)::int n FROM alerts')).rows[0].n).toBe(0);
    expect((await withTenant(db.app, A.accountId, c => c.query("SELECT count(*)::int n FROM alerts WHERE scope = 'system'"))).rows[0].n).toBe(0);
    expect((await db.owner.query("SELECT count(*)::int n FROM alerts WHERE scope = 'system'")).rows[0].n).toBe(1);
    expect((await db.app.query("SELECT resolve_system_alert('fp-s') ok")).rows[0].ok).toBe(true);
    expect((await db.app.query("SELECT resolve_system_alert('fp-s') ok")).rows[0].ok).toBe(false);
    const id3 = (await db.app.query("SELECT record_system_alert('pipeline_stalled', 'page', 'fp-s', '{}') id")).rows[0].id;
    expect(id3).not.toBe(id1);                                          // a new firing after resolve
  });
  it('every public table still has forced RLS', async () => {
    const r = await db.owner.query(`SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND relname <> 'schema_migrations' AND NOT (relrowsecurity AND relforcerowsecurity)`);
    expect(r.rows.map(x => x.relname)).toEqual([]);
  });
});

describe('soak sink (stand-in for ingestMessage)', () => {
  const input = (waMessageId: string, source: 'live' | 'history' = 'live', chatJid = '971501112222@s.whatsapp.net') => ({
    sessionId: A.sessionId, chatJid, chatKind: 'dm' as const, waMessageId, fromMe: false, senderJid: chatJid,
    type: 'text', text: null, waTs: new Date(), source });
  it('stores once, numbers live messages in order, history gets no seq', async () => {
    const r1 = await ingestOnce(db.app, A.accountId, input('W1'), localIngest);
    const r2 = await ingestOnce(db.app, A.accountId, input('W1'), localIngest);
    const r3 = await ingestOnce(db.app, A.accountId, input('W2'), localIngest);
    const h = await ingestOnce(db.app, A.accountId, input('H1', 'history'), localIngest);
    expect(r1).toMatchObject({ status: 'inserted', seq: 1 });
    expect(r2).toMatchObject({ status: 'duplicate' });
    expect(r3).toMatchObject({ status: 'inserted', seq: 2 });
    expect(h).toMatchObject({ status: 'inserted', seq: null });
    const stored = await readStored(db.app, A.accountId, A.sessionId);
    expect(stored.map(s => [s.waId, s.seq]).sort()).toEqual([['H1', null], ['W1', 1], ['W2', 2]]);
    const work = await withTenant(db.app, A.accountId, c => c.query('SELECT count(*)::int n FROM inbox_work'));
    expect(work.rows[0].n).toBe(2);
  });
  it('concurrent duplicate deliveries still store one row', async () => {
    const rs = await Promise.all(Array.from({ length: 8 }, () => ingestOnce(db.app, A.accountId, input('C1', 'live', '971503334444@s.whatsapp.net'), localIngest)));
    expect(rs.filter(r => r.status === 'inserted')).toHaveLength(1);
    expect(rs.filter(r => r.status === 'duplicate')).toHaveLength(7);
  });
  it('private chats are dropped', async () => {
    await withTenant(db.app, A.accountId, c => c.query(
      "INSERT INTO chats (account_id, session_id, jid, kind, privacy) VALUES ($1, $2, 'priv@s.whatsapp.net', 'dm', 'private')", [A.accountId, A.sessionId]));
    expect(await ingestOnce(db.app, A.accountId, input('P1', 'live', 'priv@s.whatsapp.net'), localIngest)).toEqual({ status: 'dropped_private' });
  });
});
