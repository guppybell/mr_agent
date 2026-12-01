// Contract for migration 800_service_role_owners (wave 3.1, part 1 of 2): the SECURITY DEFINER
// functions that must see every tenant are owned by a NOLOGIN BYPASSRLS service role. Part 2 moves the
// tables themselves and the database owner off superuser; do not simulate that here.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { IngestInput } from '@mr-agent/shared';
import { createTestDb, seedAccount, type TestDb } from './helpers';
import { withTenant } from '../src/tenant';
import { ingestMessage } from '../src/inbox';

let db: TestDb;
let A: { accountId: string; sessionId: string };

/** The five functions, with the exact signatures 800 changes (proident includes the arg names). */
const FUNCS: [name: string, identityArgs: string][] = [
  ['accounts_with_due_work', 'now_ts timestamp with time zone'],
  ['cloud_number_owner', 'p_phone_number_id text'],
  ['cloud_waba_owners', 'p_waba_id text'],
  ['record_system_alert', 'p_kind text, p_severity text, p_fingerprint text, p_detail jsonb'],
  ['resolve_system_alert', 'p_fingerprint text'],
];

/** One live inbound message in account A: ingestMessage queues pending inbox_work for it (8.2 step 6). */
const msg = (n: number): IngestInput => ({
  sessionId: A.sessionId, chatJid: '971509999999@s.whatsapp.net', chatKind: 'dm',
  waMessageId: 'SVC' + n, fromMe: false, senderJid: '971509999999@s.whatsapp.net',
  type: 'text', text: 'hello', waTs: new Date(), source: 'live',
});

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  await withTenant(db.app, A.accountId, c => ingestMessage(c, A.accountId, msg(1)));
  // A Cloud API number in account A, so the 600_meta owner lookups have a row to find.
  await withTenant(db.app, A.accountId, c => c.query(
    `INSERT INTO cloud_numbers (account_id, session_id, phone_number_id, waba_id, switch_state)
     VALUES ($1, $2, 'PN-1', 'WABA-1', '{}'::jsonb)`, [A.accountId, A.sessionId]));
}, 60_000);
afterAll(async () => { await db?.drop(); });

describe('800_service_role_owners', () => {
  it('the service role exists, NOLOGIN with BYPASSRLS', async () => {
    const r = await db.owner.query(
      `SELECT rolname, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname = 'mr_agent_service'`);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].rolbypassrls).toBe(true);
    expect(r.rows[0].rolcanlogin).toBe(false);
  });

  it('every listed function is owned by the service role with search_path = public, pg_temp', async () => {
    const r = await db.owner.query(
      `SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args,
              pg_get_userbyid(p.proowner) AS owner, p.proconfig
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'`);
    const got = new Map(r.rows.map(x => [x.proname + '(' + x.args + ')', x]));
    for (const [name, args] of FUNCS) {
      const f = got.get(`${name}(${args})`);
      expect(f, `${name}(${args}) exists`).toBeDefined();
      expect(f.owner, `${name} owner`).toBe('mr_agent_service');
      expect(f.proconfig, `${name} search_path`).toContain('search_path=public, pg_temp');
    }
  });

  it('called as app_user, accounts_with_due_work() still finds the account with due work', async () => {
    const r = await db.app.query('SELECT * FROM accounts_with_due_work(now())');
    expect(r.rows.map(x => x.accounts_with_due_work)).toContain(A.accountId);
  });

  it('the other four functions still work as app_user after the ownership change', async () => {
    const own = await db.app.query(`SELECT * FROM cloud_number_owner('PN-1')`);
    expect(own.rows).toEqual([{ account_id: A.accountId, session_id: A.sessionId }]);
    expect((await db.app.query(`SELECT cloud_waba_owners('no-such-waba') owners`)).rows).toEqual([]);
    const id1 = (await db.app.query(
      `SELECT record_system_alert('pipeline_stalled', 'page', 'svc-fp-1', '{"oldestAgeSec":400}') id`)).rows[0].id;
    const id2 = (await db.app.query(
      `SELECT record_system_alert('pipeline_stalled', 'page', 'svc-fp-1', '{}') id`)).rows[0].id;
    expect(id1).toBe(id2); // idempotent while firing (700_ops)
    expect((await db.app.query('SELECT resolve_system_alert(\'svc-fp-1\') ok')).rows[0].ok).toBe(true);
    expect((await db.app.query('SELECT resolve_system_alert(\'svc-fp-1\') ok')).rows[0].ok).toBe(false);
  });
});
