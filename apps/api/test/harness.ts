// Lead-written test harness for apps/api: a fresh database, the app with offline fakes, and signed-in tenants.
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { withTenant } from '@mr-agent/db';
import { createTestDb, type TestDb } from '../../../packages/db/test/helpers';
import { buildApp } from '../src/app';
import { MemoryKv } from '../src/kv';
import { AuthService, createAccountWithUser } from '../src/auth/service';
import { jwtKey, signAccess } from '../src/auth/tokens';
import { SqlDraftStore } from '../src/drafts';
import type { ApiDeps, BlobStore, InternalClient, JobQueue, Limits } from '../src/deps';

export class FakeQueue implements JobQueue {
  jobs: { queue: string; data: Record<string, unknown>; jobId: string }[] = [];
  async add(queue: string, data: object, jobId: string) {
    if (!this.jobs.some(j => j.jobId === jobId)) this.jobs.push({ queue, data: data as Record<string, unknown>, jobId });
  }
}
export class FakeBlobs implements BlobStore {
  objects = new Map<string, { body: Buffer; contentType: string }>();
  async put(bucket: string, key: string, body: Buffer, contentType: string) { this.objects.set(`${bucket}/${key}`, { body, contentType }); }
}
export class FakeInternal implements InternalClient {
  deletes: { sessionId: string; chatJid: string; waMessageId: string }[] = [];
  links: { sessionId: string; phone: string; method: string }[] = [];
  async deleteForEveryone(sessionId: string, chatJid: string, waMessageId: string) { this.deletes.push({ sessionId, chatJid, waMessageId }); }
  async startLink(sessionId: string, phone: string, method: 'code' | 'qr') { this.links.push({ sessionId, phone, method }); }
}

export interface Tenant { accountId: string; userId: string; sessionId: string; email: string; totpSecret: Buffer; token: string; h: { authorization: string } }

export interface Harness {
  db: TestDb; app: FastifyInstance; deps: ApiDeps; kv: MemoryKv; masterKey: Buffer;
  queues: FakeQueue; blobs: FakeBlobs; internal: FakeInternal;
  tenant(name?: string): Promise<Tenant>;
  /** Inserts an inbound live chat + message through SQL (no pipeline dependency). */
  close(): Promise<void>;
}

export const JWT_SECRET = 'test-jwt-secret-that-is-at-least-32-bytes-long';

/** S3's drafts table (300_brain.sql, copied for tests until the brain branch is merged). */
export const DRAFTS_FIXTURE = `
CREATE TABLE IF NOT EXISTS drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  chat_id uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  needed boolean NOT NULL, text text, facts_used text[] NOT NULL DEFAULT '{}', model text NOT NULL, latency_ms int NOT NULL,
  tags jsonb NOT NULL DEFAULT '{}'::jsonb, gate_passed boolean NOT NULL DEFAULT false, gate_result jsonb NOT NULL,
  verdict text NOT NULL DEFAULT 'pending', sent_message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
  holding_message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(), decided_at timestamptz, UNIQUE (account_id, message_id));
ALTER TABLE drafts ENABLE ROW LEVEL SECURITY; ALTER TABLE drafts FORCE ROW LEVEL SECURITY;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'drafts') THEN
  CREATE POLICY tenant ON drafts USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id()); END IF; END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON drafts TO app_user;`;

export async function createHarness(limits: Partial<Limits> = {}): Promise<Harness> {
  const db = await createTestDb();
  await db.owner.query(DRAFTS_FIXTURE);
  const masterKey = randomBytes(32);
  const kv = new MemoryKv();
  const key = jwtKey(JWT_SECRET);
  const auth = new AuthService(db.app, kv, { key, accessTtlSec: 900, refreshTtlDays: 30, masterKey, rpId: 'localhost', rpName: 'Mr. Agent', origins: ['http://localhost:3000'] });
  const queues = new FakeQueue(), blobs = new FakeBlobs(), internal = new FakeInternal();
  const deps: ApiDeps = { pool: db.app, kv, auth, jwtKey: key, queues, blobs, internal, drafts: new SqlDraftStore(), limits };
  const app = await buildApp(deps);
  let n = 0;
  return {
    db, app, deps, kv, masterKey, queues, blobs, internal,
    async tenant(name = 'Agent') {
      const email = `agent${++n}-${randomBytes(3).toString('hex')}@example.com`;
      const acc = await createAccountWithUser(db.app, masterKey, { accountName: name, email });
      const sessionId = await withTenant(db.app, acc.accountId, async c => (await c.query<{ id: string }>(
        "INSERT INTO wa_sessions (account_id, phone, state, privacy_done, linked_at) VALUES ($1, '971500000000', 'connected', true, now() - interval '30 days') RETURNING id",
        [acc.accountId])).rows[0].id);
      const token = await signAccess(key, { userId: acc.userId, accountId: acc.accountId, familyId: '00000000-0000-4000-8000-000000000000' }, 900, new Date());
      return { accountId: acc.accountId, userId: acc.userId, sessionId, email, totpSecret: acc.totpSecret, token, h: { authorization: `Bearer ${token}` } };
    },
    async close() { await app.close(); await db.drop(); },
  };
}
