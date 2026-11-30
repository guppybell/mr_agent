// Database access for the brain (contract: test/store.test.ts header). Every function takes a PoolClient
// that is already inside withTenant(pool, accountId, ...): RLS applies, so no query filters by account itself
// except where an INSERT must write account_id.
import type { PoolClient } from 'pg';
import type { DraftResult, GateResult } from '@mr-agent/shared';
import type { DraftContext, FactRow, Lang } from './types';

/** Facts retrieval seam. The default reads S4's listing_facts table when it exists. */
export type FactSource = (db: PoolClient, query: string, limit: number) => Promise<FactRow[]>;
/** Group facts seam (S1 owns the groups table). */
export type GroupInfoSource = (db: PoolClient, chatId: string) => Promise<{ memberCount: number; largeGroupConfirmed: boolean } | null>;

export const listingFactsSource: FactSource = async () => { throw new Error('not implemented'); };
export const groupsTableSource: GroupInfoSource = async () => { throw new Error('not implemented'); };

export interface LoadOptions { facts?: FactSource; groupInfo?: GroupInfoSource; historyLimit?: number; factLimit?: number }

export async function loadDraftContext(db: PoolClient, chatId: string, triggerMessageId: string, now: Date, opts: LoadOptions = {}): Promise<DraftContext | null> {
  throw new Error('not implemented');
}

export interface NewDraft {
  accountId: string; chatId: string; messageId: string; needed: boolean; text: string | null; factsUsed: string[];
  model: string; latencyMs: number; tags: DraftResult['tags']; gate: GateResult;
  verdict: 'pending' | 'auto_sent' | 'held' | 'not_needed';
}
export async function insertDraft(db: PoolClient, d: NewDraft): Promise<{ id: string; created: boolean }> { throw new Error('not implemented'); }
export async function loadDraftByMessage(db: PoolClient, messageId: string): Promise<DraftResult | null> { throw new Error('not implemented'); }
export async function markOlderDraftsOutOfDate(db: PoolClient, chatId: string, keepMessageId: string): Promise<number> { throw new Error('not implemented'); }
export async function setDraftSend(db: PoolClient, draftId: string, s: { sentMessageId?: string; holdingMessageId?: string }): Promise<void> { throw new Error('not implemented'); }
export async function insertPromise(db: PoolClient, p: { accountId: string; chatId: string; draftId: string; triggerMessageId: string; what: string; holdingMessageId: string | null; dueAt: Date }): Promise<{ id: string; created: boolean }> { throw new Error('not implemented'); }
export async function bumpCounters(db: PoolClient, accountId: string, chatId: string, now: Date, kind: 'autopilot' | 'holding'): Promise<void> { throw new Error('not implemented'); }
export async function setDisclosureSent(db: PoolClient, chatId: string): Promise<void> { throw new Error('not implemented'); }
export async function pauseAutopilot(db: PoolClient, chatId: string, until: Date): Promise<void> { throw new Error('not implemented'); }
export async function addStyleSamples(db: PoolClient, accountId: string, samples: { language: Lang; text: string; source?: 'history' | 'export' | 'edit' | 'manual' }[]): Promise<number> { throw new Error('not implemented'); }
