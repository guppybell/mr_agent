// Meta Cloud API webhook job (plan 5; S6 notes contract request 1: queue payload {accountId, eventId}).
// One stored cloud_webhook_events row is claimed and mapped by processEvent (@mr-agent/meta-adapter), and
// every mapped EngineEvent of type 'message' goes through ingestMessage (@mr-agent/db) with the same input
// the WhatsApp Web side builds in apps/wa-session-host/src/inbound.ts:
//   chat jid, kind (dm/group), wa id, fromMe, sender, type, text, timestamp, source 'live'.
// The event row carries the phone number id, which is the session the message belongs to (one cloud number
// per session, cloud_numbers in 600_meta.sql).
// processEvent marks the event processed only after the handler returns, so a failure here leaves the row
// pending and the database retry sees it again; ingestMessage dedupes through message_keys in the meantime.
// Never logs anything (CONTRACTS rule 7): ids and error names only.
import type { Pool, PoolClient } from 'pg';
import { withTenant, ingestMessage } from '@mr-agent/db';
import { processEvent } from '@mr-agent/meta-adapter';
import type { CloudEvent } from '@mr-agent/meta-adapter';
import type { EngineEvent, IngestInput, IngestResult } from '@mr-agent/shared';

/** What the job needs: a tenant transaction, the pipeline's ingest; the event lookup is done here. */
export interface MetaWebhookDeps {
  /** Injected in tests (and in main.ts later); every query runs inside withTenant as app_user. */
  pool: Pool;
  /** Injected in tests; defaults to the pipeline's ingestMessage from @mr-agent/db. */
  ingest?: (db: PoolClient, accountId: string, i: IngestInput) => Promise<IngestResult>;
}

/** The job payload (S6 notes, contract request 1). */
export interface MetaWebhookJob {
  accountId: string;
  eventId: string;
}

/**
 * IngestInput for one 'message' EngineEvent, exactly as the Web side maps a NormalizedMessage
 * (inbound.ts #store): chat kind from isGroup, the sender jid as stored, text as mapped (null when the
 * mapper clears it), and the source of the event ('live' or 'history'; both are accepted by IngestInput).
 */
function toIngestInput(sessionId: string, e: Extract<EngineEvent, { type: 'message' }>): IngestInput {
  const m = e.message;
  return {
    sessionId,
    chatJid: m.chatJid,
    chatKind: m.isGroup ? 'group' : 'dm',
    waMessageId: m.waId,
    fromMe: m.fromMe,
    senderJid: m.senderJid,
    type: m.type,
    text: m.text,
    waTs: new Date(m.tsSec * 1000),
    source: e.source === 'history' ? 'history' : 'live',
  };
}

/**
 * Processes one stored webhook event. Returns ran=false when the event does not exist for the account or
 * was processed already (processEvent skips it); returns the ingest results of the message events.
 */
export async function handleMetaWebhook(
  job: MetaWebhookJob,
  deps: MetaWebhookDeps,
): Promise<{ ran: boolean; messages: IngestResult[] }> {
  const { accountId } = job;
  const eventId = String(job.eventId);
  const ingest = deps.ingest ?? ingestMessage;

  // Session for the event's cloud number: cloud_numbers is tenant data, so read it inside withTenant.
  const sessionId = await withTenant(deps.pool, accountId, async db => {
    const r = await db.query<{ session_id: string }>(
      `SELECT n.session_id
         FROM cloud_webhook_events e
         JOIN cloud_numbers n ON n.account_id = e.account_id AND n.phone_number_id = e.phone_number_id
        WHERE e.id = $1`,
      [eventId],
    );
    return r.rows[0]?.session_id ?? null;
  });

  const messages: IngestResult[] = [];
  const result = await processEvent(deps.pool, accountId, eventId, (_change, events: CloudEvent[]) => {
    // No cloud number for this event (owner gone, non-message change): nothing to store.
    if (sessionId === null) return;
    const inputs = events
      .filter((e): e is Extract<EngineEvent, { type: 'message' }> => e.type === 'message')
      .map(e => toIngestInput(sessionId, e))
      // An echo of a send we never recorded carries no wamid worth a key; skip it rather than fail.
      .filter(i => i.waMessageId !== '');
    if (inputs.length === 0) return;
    // Every message of the event lands in one transaction; a failure rolls all of them back and the
    // event stays pending (processEvent marks it failed, message_keys keeps the retry idempotent).
    return withTenant(deps.pool, accountId, async db => {
      for (const input of inputs) messages.push(await ingest(db, accountId, input));
    });
  });
  return { ran: result.ran, messages };
}
