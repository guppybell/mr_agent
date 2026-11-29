// Lead-written (security, plan 4.4). Envelope encryption: each session's data key (DEK) is wrapped by
// a master key. KMS_MODE=local wraps with AES-256-GCM under LOCAL_MASTER_KEY (dev only);
// KMS_MODE=aws calls AWS KMS Encrypt/Decrypt with encryption context {accountId, sessionId}, so every
// unwrap is logged in CloudTrail against the session it was for (plan 4.4 point 8).
// DataKeys stores wrapped DEKs in tenant_keys (RLS) and caches unwrapped DEKs in this process only.
import type { PoolClient } from 'pg';
import { KMSClient, EncryptCommand, DecryptCommand } from '@aws-sdk/client-kms';
import { aad, seal, open, newDataKey, KEY_LEN } from './crypto';

export interface KeyContext { accountId: string; sessionId: string }

export interface KeyWrapper {
  readonly mode: 'local' | 'aws';
  readonly keyRef: string | null;
  wrap(dek: Buffer, ctx: KeyContext): Promise<Buffer>;
  unwrap(wrapped: Buffer, ctx: KeyContext): Promise<Buffer>;
}

const ctxAad = (ctx: KeyContext) => aad('dek', ctx.accountId, ctx.sessionId);

export class LocalKeyWrapper implements KeyWrapper {
  readonly mode = 'local' as const;
  readonly keyRef = null;
  readonly #master: Buffer;
  constructor(masterHex: string) {
    if (!/^[0-9a-fA-F]{64}$/.test(masterHex)) throw new Error('LOCAL_MASTER_KEY must be 64 hex characters (32 bytes)');
    this.#master = Buffer.from(masterHex, 'hex');
  }
  async wrap(dek: Buffer, ctx: KeyContext): Promise<Buffer> { return seal(this.#master, dek, ctxAad(ctx)); }
  async unwrap(wrapped: Buffer, ctx: KeyContext): Promise<Buffer> { return open(this.#master, wrapped, ctxAad(ctx)); }
}

/** Minimal client shape so tests can inject a fake; the real one is KMSClient. */
export interface KmsLike { send(cmd: EncryptCommand | DecryptCommand): Promise<{ CiphertextBlob?: Uint8Array; Plaintext?: Uint8Array; KeyId?: string }> }

export class AwsKeyWrapper implements KeyWrapper {
  readonly mode = 'aws' as const;
  readonly keyRef: string;
  readonly #client: KmsLike;
  constructor(opts: { keyId: string; region?: string; client?: KmsLike }) {
    this.keyRef = opts.keyId;
    this.#client = opts.client ?? new KMSClient({ region: opts.region ?? 'me-central-1' });
  }
  async wrap(dek: Buffer, ctx: KeyContext): Promise<Buffer> {
    const r = await this.#client.send(new EncryptCommand({
      KeyId: this.keyRef, Plaintext: dek, EncryptionContext: { accountId: ctx.accountId, sessionId: ctx.sessionId },
    }));
    if (!r.CiphertextBlob) throw new Error('kms: no ciphertext');
    return Buffer.from(r.CiphertextBlob);
  }
  async unwrap(wrapped: Buffer, ctx: KeyContext): Promise<Buffer> {
    const r = await this.#client.send(new DecryptCommand({
      KeyId: this.keyRef, CiphertextBlob: wrapped, EncryptionContext: { accountId: ctx.accountId, sessionId: ctx.sessionId },
    }));
    if (!r.Plaintext || r.Plaintext.length !== KEY_LEN) throw new Error('kms: bad plaintext');
    return Buffer.from(r.Plaintext);
  }
}

export function keyWrapperFromEnv(env: NodeJS.ProcessEnv = process.env): KeyWrapper {
  const mode = env.KMS_MODE ?? 'local';
  if (mode === 'local') {
    if (env.NODE_ENV === 'production') throw new Error('KMS_MODE=local is not allowed in production');
    return new LocalKeyWrapper(env.LOCAL_MASTER_KEY ?? '');
  }
  if (mode === 'aws') {
    if (!env.KMS_KEY_ID) throw new Error('KMS_MODE=aws needs KMS_KEY_ID');
    return new AwsKeyWrapper({ keyId: env.KMS_KEY_ID, region: env.AWS_REGION });
  }
  throw new Error(`unknown KMS_MODE: ${mode}`);
}

/**
 * Per-session data keys in tenant_keys. Every method takes a PoolClient that is already inside
 * withTenant for ctx.accountId (RLS applies). Unwrapped keys are cached in this process only.
 */
export class DataKeys {
  readonly #wrapper: KeyWrapper;
  readonly #cache = new Map<string, Buffer>();
  constructor(wrapper: KeyWrapper) { this.#wrapper = wrapper; }

  /** The newest active key, created (version 1) on first use. */
  async current(db: PoolClient, ctx: KeyContext): Promise<{ dek: Buffer; version: number }> {
    const r = await db.query<{ version: number; wrapped_dek: Buffer }>(
      'SELECT version, wrapped_dek FROM tenant_keys WHERE session_id = $1 AND retired_at IS NULL ORDER BY version DESC LIMIT 1',
      [ctx.sessionId]);
    if (r.rows[0]) return { dek: await this.#unwrapCached(ctx, r.rows[0].version, r.rows[0].wrapped_dek), version: r.rows[0].version };
    return this.#create(db, ctx, 1);
  }

  /** A specific version (for reading older ciphertexts). */
  async get(db: PoolClient, ctx: KeyContext, version: number): Promise<Buffer> {
    const hit = this.#cache.get(`${ctx.sessionId}:${version}`);
    if (hit) return hit;
    const r = await db.query<{ wrapped_dek: Buffer }>(
      'SELECT wrapped_dek FROM tenant_keys WHERE session_id = $1 AND version = $2', [ctx.sessionId, version]);
    if (!r.rows[0]) throw new Error('data key not found');
    return this.#unwrapCached(ctx, version, r.rows[0].wrapped_dek);
  }

  /** New version for new writes; old versions stay readable until re-encrypted. */
  async rotate(db: PoolClient, ctx: KeyContext): Promise<{ dek: Buffer; version: number }> {
    const r = await db.query<{ v: number }>('SELECT coalesce(max(version), 0)::int v FROM tenant_keys WHERE session_id = $1', [ctx.sessionId]);
    await db.query('UPDATE tenant_keys SET retired_at = now() WHERE session_id = $1 AND retired_at IS NULL', [ctx.sessionId]);
    return this.#create(db, ctx, r.rows[0].v + 1);
  }

  /** Drops cached keys for a session (lease lost, logout). */
  forget(sessionId: string): void {
    for (const [k, v] of this.#cache) if (k.startsWith(sessionId + ':')) { v.fill(0); this.#cache.delete(k); }
  }

  async #create(db: PoolClient, ctx: KeyContext, version: number): Promise<{ dek: Buffer; version: number }> {
    const dek = newDataKey();
    const wrapped = await this.#wrapper.wrap(dek, ctx);
    const ins = await db.query(
      `INSERT INTO tenant_keys (account_id, session_id, version, kms_mode, kms_key_ref, wrapped_dek)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (session_id, version) DO NOTHING`,
      [ctx.accountId, ctx.sessionId, version, this.#wrapper.mode, this.#wrapper.keyRef, wrapped]);
    if (ins.rowCount === 0) { dek.fill(0); return { dek: await this.get(db, ctx, version), version }; } // lost a race
    this.#cache.set(`${ctx.sessionId}:${version}`, dek);
    return { dek, version };
  }

  async #unwrapCached(ctx: KeyContext, version: number, wrapped: Buffer): Promise<Buffer> {
    const k = `${ctx.sessionId}:${version}`;
    const hit = this.#cache.get(k);
    if (hit) return hit;
    const dek = await this.#wrapper.unwrap(wrapped, ctx);
    this.#cache.set(k, dek);
    return dek;
  }
}
