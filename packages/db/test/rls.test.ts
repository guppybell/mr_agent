// Lead-written two-tenant leak test (plan 8.3, 13). Must stay green forever.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, seedAccount, type TestDb } from './helpers';
import { withTenant } from '../src/tenant';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
  await withTenant(db.app, A.accountId, c => c.query(
    "INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, '971501111111@s.whatsapp.net', 'dm')", [A.accountId, A.sessionId]));
}, 60_000);
afterAll(async () => { await db?.drop(); });

describe('row-level security', () => {
  it('a tenant sees only its own rows', async () => {
    const a = await withTenant(db.app, A.accountId, c => c.query('SELECT count(*)::int n FROM chats'));
    const b = await withTenant(db.app, B.accountId, c => c.query('SELECT count(*)::int n FROM chats'));
    expect(a.rows[0].n).toBe(1);
    expect(b.rows[0].n).toBe(0);
    const s = await withTenant(db.app, B.accountId, c => c.query('SELECT id FROM wa_sessions'));
    expect(s.rows.map(r => r.id)).toEqual([B.sessionId]);
  });
  it('without a tenant, app_user sees nothing', async () => {
    const r = await db.app.query('SELECT count(*)::int n FROM chats');
    expect(r.rows[0].n).toBe(0);
    const acc = await db.app.query('SELECT count(*)::int n FROM accounts');
    expect(acc.rows[0].n).toBe(0);
  });
  it('writing another tenant\'s account_id fails loudly', async () => {
    await expect(withTenant(db.app, B.accountId, c => c.query(
      "INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, 'x@s.whatsapp.net', 'dm')", [A.accountId, A.sessionId])))
      .rejects.toThrow(/row-level security/);
  });
  it('updates cannot move a row to another tenant', async () => {
    await expect(withTenant(db.app, A.accountId, c => c.query('UPDATE chats SET account_id = $1', [B.accountId])))
      .rejects.toThrow(/row-level security/);
  });
  it('the tenant setting does not leak to the next user of a pooled connection', async () => {
    await withTenant(db.app, A.accountId, c => c.query('SELECT 1'));
    for (let i = 0; i < 10; i++) {
      const r = await db.app.query("SELECT current_setting('app.account_id', true) v, (SELECT count(*)::int FROM chats) n");
      expect(r.rows[0].n).toBe(0);
      expect(r.rows[0].v ?? '').toBe('');
    }
  });
  it('rejects a non-uuid tenant id before touching the database', async () => {
    await expect(withTenant(db.app, "x' OR 1=1 --", async () => 1)).rejects.toThrow(/uuid/);
  });
  it('every public table except schema_migrations has forced RLS', async () => {
    const r = await db.owner.query(`SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND relname <> 'schema_migrations' AND NOT (relrowsecurity AND relforcerowsecurity)`);
    expect(r.rows.map(x => x.relname)).toEqual([]);
  });
  it('the due-work lookup returns account ids only', async () => {
    const r = await db.app.query('SELECT * FROM accounts_with_due_work(now())');
    expect(r.fields.map(f => f.name)).toEqual(['accounts_with_due_work']);
  });
});
