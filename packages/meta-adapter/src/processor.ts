// Processes one stored webhook event (plan 5.3; CONTRACTS 3: mapChange from map.ts, store functions
// from store.ts). Storage answered 200 to Meta before this runs, so a failure here is retried from the
// database (pendingEventIds in store.ts), never by asking Meta again.
import type { Pool } from 'pg';
import { mapChange } from './map';
import { claimEvent, markFailed, markProcessed } from './store';
import type { CloudEvent, WebhookChange } from './types';

/** The pipeline step for one change: the raw change plus its mapped events. */
export type EventHandler = (change: WebhookChange, events: CloudEvent[]) => void | Promise<void>;

export interface ProcessResult {
  /** false when the event does not exist for this tenant, or was processed already */
  ran: boolean;
}

/**
 * Error class name only: last_error must never hold message text, a phone number or a token.
 * Not `instanceof Error`: the handler may come from another realm/module copy.
 */
function errorName(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const name = (err as { name?: unknown }).name;
    if (typeof name === 'string' && name !== '') return name;
  }
  return 'Error';
}

/**
 * Claims the event (inside withTenant, so another tenant's id is simply not found) and skips it when it
 * was processed already or another processor claimed it first: the claim is one atomic UPDATE ... WHERE
 * processed_at IS NULL, so two concurrent processors never both handle the same event. Awaits the handler
 * with the change and its mapped events, then marks it processed. On a handler error the event is marked
 * failed (class name only, which also releases the claim so the retry sees it) and the error is rethrown.
 */
export async function processEvent(pool: Pool, accountId: string, eventId: string, handler: EventHandler): Promise<ProcessResult> {
  const event = await claimEvent(pool, accountId, String(eventId));
  if (!event) return { ran: false };
  try {
    await handler(event.change, mapChange(event.change));
  } catch (err) {
    // markFailed clears processed_at, so a failed mark leaves the event pending and the database retry
    // still sees it; it must not hide the error.
    await markFailed(pool, accountId, event.id, errorName(err)).catch(() => undefined);
    throw err;
  }
  await markProcessed(pool, accountId, event.id);
  return { ran: true };
}
