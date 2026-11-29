// Test helper: a fresh, migrated database per test file, reached as app_user (RLS applies).
// Needs the local services (docker compose up -d). Admin URL can be overridden with TEST_ADMIN_URL.
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { migrate } from '../src/migrate';

const ADMIN = process.env.TEST_ADMIN_URL || 'postgres://mr_agent:mr_agent_dev@localhost:55432/postgres';

export interface TestDb {
  name: string;
  owner: pg.Pool;   // database owner: setup only, never used by app code
  app: pg.Pool;     // app_user: what every service uses
  drop(): Promise<void>;
}

export async function createTestDb(): Promise<TestDb> {
  const name = 't_' + randomBytes(6).toString('hex');
  const admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.query(`GRANT CONNECT ON DATABASE ${name} TO app_user`);
  await admin.end();
  const url = (user: string) => {
    const u = new URL(ADMIN);
    if (user === 'app') { u.username = 'app_user'; u.password = 'app_user_dev'; }
    u.pathname = '/' + name;
    return u.toString();
  };
  const owner = new pg.Pool({ connectionString: url('owner'), max: 2 });
  await migrate(owner);
  const app = new pg.Pool({ connectionString: url('app'), max: 8 });
  return {
    name, owner, app,
    async drop() {
      await app.end();
      await owner.end();
      const a = new pg.Client({ connectionString: ADMIN });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

/** Creates an account with one session (as the owner role, which is how sign-up will run). */
export async function seedAccount(db: TestDb, name = 'Agent'): Promise<{ accountId: string; sessionId: string }> {
  const c = await db.owner.connect();
  try {
    await c.query('BEGIN');
    const a = await c.query<{ id: string }>('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [name]);
    const accountId = a.rows[0].id;
    await c.query("SELECT set_config('app.account_id', $1, true)", [accountId]);
    const s = await c.query<{ id: string }>(
      "INSERT INTO wa_sessions (account_id, phone, state, privacy_done, linked_at) VALUES ($1, '971500000000', 'connected', true, now() - interval '30 days') RETURNING id",
      [accountId]);
    await c.query('COMMIT');
    return { accountId, sessionId: s.rows[0].id };
  } finally { c.release(); }
}
