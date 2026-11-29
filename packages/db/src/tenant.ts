// Lead-written, security-sensitive (plan 8.3, 14.1).
// Every tenant query runs inside withTenant: one transaction, with app.account_id set by SET LOCAL
// (set_config(..., true)), so a pooled connection can never carry one tenant's id into another's work.
import type { Pool, PoolClient } from 'pg';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function withTenant<T>(pool: Pool, accountId: string, fn: (db: PoolClient) => Promise<T>): Promise<T> {
  if (!UUID.test(accountId)) throw new Error('withTenant: accountId must be a uuid');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('app.account_id', $1, true)", [accountId]);
    const out = await fn(db);
    await db.query('COMMIT');
    return out;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}
