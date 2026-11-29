// CONTRACT (master-owned). Signatures of the database pipeline functions in packages/db
// (built by the Pipeline+API session in packages/db/src/inbox.ts and outbox.ts).
// The Connector session calls ingestMessage / claimOutbox / markSent; the Workers loop calls claimNext.
// All take a PoolClient that is already inside withTenant(pool, accountId, ...).
export interface IngestInput {
  sessionId: string;
  chatJid: string;              // canonical jid, already resolved (LID vs phone) by the connector
  chatKind: 'dm' | 'group';
  waMessageId: string;
  fromMe: boolean;
  senderJid: string | null;
  type: string;                 // NormalizedType
  text: string | null;
  waTs: Date;
  source: 'live' | 'history';
}
export type IngestResult =
  | { status: 'inserted'; messageId: string; chatId: string; seq: number | null }
  | { status: 'duplicate'; messageId: string }
  | { status: 'dropped_private' };   // chat marked private: nothing stored, nothing logged

export interface WorkItem { messageId: string; chatId: string; seq: number; attempts: number }

export interface EnqueueSendInput {
  chatId: string;
  text: string;
  idempotencyKey: string;
  by: 'agent' | 'autopilot';
  quotedId?: string;
  notBefore?: Date;             // pacing: autopilot delay or guard waitMs
}
export interface OutboxItem {
  messageId: string; chatId: string; chatJid: string; chatKind: 'dm' | 'group';
  text: string; quotedId: string | null; attempts: number; by: 'agent' | 'autopilot';
}

// Function names exported by @mr-agent/db (implementations owned by the Pipeline+API session):
//   ingestMessage(db, accountId, i: IngestInput): Promise<IngestResult>
//   claimNext(db, limit: number, now?: Date): Promise<WorkItem[]>        lowest pending seq per chat, FOR UPDATE SKIP LOCKED
//   completeWork(db, messageId): Promise<void>
//   failWork(db, messageId, error: string, now?: Date): Promise<'retry' | 'dead'>   dead after 5 attempts
//   enqueueSend(db, accountId, i: EnqueueSendInput): Promise<{ messageId: string; created: boolean }>
//   claimOutbox(db, sessionId, now?: Date): Promise<OutboxItem | null>
//   markSent(db, messageId, waMessageId): Promise<void>                   also writes message_keys so the echo dedupes
//   markSendFailed(db, messageId, error: string, now?: Date): Promise<'retry' | 'failed'>   failed after 3 attempts
//   cancelSend(db, messageId, reason: 'human_wins' | 'agent' | 'guard'): Promise<boolean>
//   appendUiEvent(db, accountId, sessionId, e: UiEvent): Promise<number>  returns the per-session seq
