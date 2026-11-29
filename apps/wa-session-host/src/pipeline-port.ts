// The seam to the database pipeline functions that the Pipeline+API session (S2) builds in
// @mr-agent/db (signatures fixed in packages/shared/src/pipeline.ts). Until S2 lands, tests use the
// SQL stand-in in test/support/sql-pipeline.ts, which implements the same functions on 001 tables.
import type { Pool, PoolClient } from 'pg';
import type { IngestInput, IngestResult, EnqueueSendInput, OutboxItem, UiEvent } from '@mr-agent/shared';
import { withTenant } from '@mr-agent/db';

/** Exactly the function signatures from shared/pipeline.ts that the connector calls. */
export interface PipelineFns {
  ingestMessage(db: PoolClient, accountId: string, i: IngestInput): Promise<IngestResult>;
  enqueueSend(db: PoolClient, accountId: string, i: EnqueueSendInput): Promise<{ messageId: string; created: boolean }>;
  claimOutbox(db: PoolClient, sessionId: string, now?: Date): Promise<OutboxItem | null>;
  markSent(db: PoolClient, messageId: string, waMessageId: string): Promise<void>;
  markSendFailed(db: PoolClient, messageId: string, error: string, now?: Date): Promise<'retry' | 'failed'>;
  cancelSend(db: PoolClient, messageId: string, reason: 'human_wins' | 'agent' | 'guard'): Promise<boolean>;
  appendUiEvent(db: PoolClient, accountId: string, sessionId: string, e: UiEvent): Promise<number>;
}

const NAMES: (keyof PipelineFns)[] = [
  'ingestMessage', 'enqueueSend', 'claimOutbox', 'markSent', 'markSendFailed', 'cancelSend', 'appendUiEvent',
];

/** Loads the real functions from @mr-agent/db once S2 has merged; throws a clear error before that. */
export async function loadDbPipeline(): Promise<PipelineFns> {
  const mod = (await import('@mr-agent/db')) as unknown as Record<string, unknown>;
  const missing = NAMES.filter(n => typeof mod[n] !== 'function');
  if (missing.length) throw new Error(`@mr-agent/db is missing pipeline functions: ${missing.join(', ')} (S2 not merged yet)`);
  return mod as unknown as PipelineFns;
}

/** Runs one pipeline function inside a tenant transaction. */
export function tenantRunner(pool: Pool, accountId: string) {
  return <T>(fn: (db: PoolClient) => Promise<T>) => withTenant(pool, accountId, fn);
}
