// Lead-written (security, plan 4.4). Baileys auth state in Postgres, encrypted per session.
// - creds: one row in wa_auth_creds; signal keys: rows in wa_signal_keys (session, type, key id).
// - Every value: BufferJSON-serialised (plain JSON corrupts binary keys), then AES-256-GCM with the
//   session's data key and AAD = (account, session, type, key id).
// - set() commits before it returns: a dropped key write makes later messages undecryptable.
// - wipe() on logout (401): deletes the login immediately; only an audit row stays.
// Never log any value from here.
import type { Pool, PoolClient } from 'pg';
import { BufferJSON, initAuthCreds, proto } from 'baileys';
import type { AuthenticationCreds, AuthenticationState, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from 'baileys';
import { withTenant } from '@mr-agent/db';
import { aad, seal, open } from './crypto';
import type { DataKeys, KeyContext } from './kms';

export interface PgAuthOptions { pool: Pool; accountId: string; sessionId: string; keys: DataKeys }

export interface PgAuthState {
  state: AuthenticationState;
  saveCreds(): Promise<void>;
  /** Deletes creds, signal keys and stored raw messages of this session (logout). */
  wipe(reason: string): Promise<void>;
  /** True when creds were found in the store (an existing login). */
  existing: boolean;
}

const CREDS = 'creds';

export async function usePgAuthState(o: PgAuthOptions): Promise<PgAuthState> {
  const ctx: KeyContext = { accountId: o.accountId, sessionId: o.sessionId };
  const tx = <T>(fn: (db: PoolClient) => Promise<T>) => withTenant(o.pool, o.accountId, fn);
  const bind = (type: string, id: string) => aad(o.accountId, o.sessionId, type, id);

  const encode = (v: unknown) => Buffer.from(JSON.stringify(v, BufferJSON.replacer), 'utf8');
  const decode = (b: Buffer) => JSON.parse(b.toString('utf8'), BufferJSON.reviver);

  const loaded = await tx(async db => {
    const r = await db.query<{ ciphertext: Buffer; dek_version: number }>(
      'SELECT ciphertext, dek_version FROM wa_auth_creds WHERE session_id = $1', [o.sessionId]);
    if (!r.rows[0]) return null;
    const dek = await o.keys.get(db, ctx, r.rows[0].dek_version);
    return decode(open(dek, r.rows[0].ciphertext, bind(CREDS, ''))) as AuthenticationCreds;
  });
  const creds: AuthenticationCreds = loaded ?? initAuthCreds();

  const keys: SignalKeyStore = {
    async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
      const out: { [id: string]: SignalDataTypeMap[T] } = {};
      if (ids.length === 0) return out;
      await tx(async db => {
        const r = await db.query<{ key_id: string; ciphertext: Buffer; dek_version: number }>(
          'SELECT key_id, ciphertext, dek_version FROM wa_signal_keys WHERE session_id = $1 AND type = $2 AND key_id = ANY($3)',
          [o.sessionId, type, ids]);
        for (const row of r.rows) {
          const dek = await o.keys.get(db, ctx, row.dek_version);
          let value = decode(open(dek, row.ciphertext, bind(type, row.key_id)));
          if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
          out[row.key_id] = value;
        }
      });
      return out;
    },
    async set(data: SignalDataSet) {
      await tx(async db => {
        const { dek, version } = await o.keys.current(db, ctx);
        for (const type of Object.keys(data) as (keyof SignalDataSet)[]) {
          const entries = data[type] ?? {};
          for (const id of Object.keys(entries)) {
            const value = entries[id];
            if (value === null || value === undefined) {
              await db.query('DELETE FROM wa_signal_keys WHERE session_id = $1 AND type = $2 AND key_id = $3', [o.sessionId, type, id]);
            } else {
              await db.query(
                `INSERT INTO wa_signal_keys (session_id, type, key_id, account_id, ciphertext, dek_version, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $6, now())
                 ON CONFLICT (session_id, type, key_id) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, dek_version = EXCLUDED.dek_version, updated_at = now()`,
                [o.sessionId, type, id, o.accountId, seal(dek, encode(value), bind(type, id)), version]);
            }
          }
        }
      });
    },
    async clear() {
      await tx(db => db.query('DELETE FROM wa_signal_keys WHERE session_id = $1', [o.sessionId]));
    },
  };

  return {
    state: { creds, keys },
    existing: loaded !== null,
    async saveCreds() {
      await tx(async db => {
        const { dek, version } = await o.keys.current(db, ctx);
        await db.query(
          `INSERT INTO wa_auth_creds (session_id, account_id, ciphertext, dek_version, updated_at) VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (session_id) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, dek_version = EXCLUDED.dek_version, updated_at = now()`,
          [o.sessionId, o.accountId, seal(dek, encode(creds), bind(CREDS, '')), version]);
      });
    },
    async wipe(reason: string) {
      await tx(async db => {
        await db.query('DELETE FROM wa_signal_keys WHERE session_id = $1', [o.sessionId]);
        await db.query('DELETE FROM wa_auth_creds WHERE session_id = $1', [o.sessionId]);
        await db.query('DELETE FROM wa_raw_messages WHERE session_id = $1', [o.sessionId]);
        await db.query(
          "INSERT INTO audit_log (account_id, actor, action, detail) VALUES ($1, 'wa-session-host', 'wa_login_wiped', jsonb_build_object('sessionId', $2::text, 'reason', $3::text))",
          [o.accountId, o.sessionId, reason]);
      });
    },
  };
}
