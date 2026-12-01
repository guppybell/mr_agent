// Database access for the brain (contract: test/store.test.ts header). Every function takes a PoolClient
// that is already inside withTenant(pool, accountId, ...): RLS applies, so no query filters by account itself
// except where an INSERT must write account_id.
import type { PoolClient } from 'pg';
import type { DraftResult, GateResult } from '@mr-agent/shared';
import type { DraftContext, FactRow, HistoryMessage, Lang } from './types';

/**
 * The parts of @mr-agent/library's hybrid search (packages/library/src/store.ts) the brain uses.
 * Structural, so the brain does not depend on the package being linked: see librarySearch().
 */
export interface LibrarySearch {
  /** The fused vector + full-text query, run on a client that is already inside withTenant. */
  hybrid(db: PoolClient, limit: number, filters: { sql: string; params: unknown[] }, vector: string, tsQuery: string): Promise<LibraryHit[]>;
  /** 'YYYY-MM-DD' of today in Dubai (UTC+4), what searchFacts uses to exclude expired rows. */
  todayDubai(): string;
  /** pgvector text form: "[1,2,3]". */
  toVectorLiteral(v: readonly number[]): string;
  /** Safe tsquery text for a free-text query ('' when it has no word). */
  tsQuery(query: string): string;
}

/** One fused listing_facts row as the library returns it (SearchHit in @mr-agent/library). */
export interface LibraryHit {
  id: string;
  text: string;
  asOf: string;
  validUntil: string | null;
  score: number;
  vectorRank: number | null;
  textRank: number | null;
}

const LIBRARY = '@mr-agent/library';

/**
 * Loads @mr-agent/library when it is installed (it owns listing_facts, migration 400). The import is
 * a variable so a copy without the package still runs: the facts seam then stays newest-first, the
 * behaviour before hybrid search was wired in. Missing or incomplete -> null (same fallback).
 */
export async function librarySearch(): Promise<LibrarySearch | null> {
  try {
    const mod = await import(LIBRARY) as Record<string, unknown>;
    const need = ['hybrid', 'todayDubai', 'toVectorLiteral', 'tsQuery'] as const;
    if (need.some(k => typeof mod[k] !== 'function')) return null;
    return mod as unknown as LibrarySearch;
  } catch {
    return null;
  }
}

/**
 * Truth for "is the hybrid search configured": an embedder was given and the library is present.
 * Async because the library is loaded on demand; callers pass the result to loadDraftContext.
 */
export async function hybridSearchAvailable(embedder: Embedder | null | undefined): Promise<boolean> {
  return Boolean(embedder) && (await librarySearch()) !== null;
}

/** Embeddings interface (same shape as @mr-agent/library's): the fake one is used in tests. */
export interface Embedder {
  readonly model: string;
  readonly dimensions: 1024;
  embed(texts: string[], kind: 'query' | 'passage'): Promise<number[][]>;
}

/**
 * Facts retrieval seam. `query` is the client's latest message text. The default reads S4's
 * listing_facts table when it exists, newest `as_of` first (no search).
 */
export type FactSource = (db: PoolClient, query: string, limit: number) => Promise<FactRow[]>;
/** Group facts seam (S1 owns the groups table). */
export type GroupInfoSource = (db: PoolClient, chatId: string) => Promise<{ memberCount: number; largeGroupConfirmed: boolean } | null>;

/** Duck-typed Postgres connectivity: a Pool (@mr-agent/db withTenant) or an open PoolClient. */
type Queryable = { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };

/** listing_facts columns read by both sources (S4 migration 400). */
const FACT_COLUMNS = 'id, text, as_of, valid_until, privacy_level';

/** One listing_facts row -> FactRow; the values come back as strings from query(), so dates are parsed. */
function toFactRow(row: Record<string, unknown>): FactRow {
  return {
    id: String(row.id),
    text: String(row.text),
    asOf: row.as_of ? new Date(String(row.as_of)) : null,
    validUntil: row.valid_until ? new Date(String(row.valid_until)) : null,
    // S4's private tier is privacy_level 'internal' (migration 400); FactRow keeps its 'public' | 'private'.
    privacy: row.privacy_level === 'internal' ? 'private' as const : 'public' as const,
  };
}

/** The listing_facts table is owned by S4 (migration 400); the brain tolerates it being absent. */
async function listingFactsExists(db: Queryable): Promise<boolean> {
  const exists = await db.query("SELECT to_regclass('public.listing_facts')::text AS t");
  return Boolean(exists.rows[0]?.t);
}

// Newest-first read with no search: used when no embedding model is configured (and by tests that
// only care about the read). Both sources keep the same as_of/valid_until columns and privacy tier.
export const listingFactsSource: FactSource = async (db, _query, limit) => {
  if (!(await listingFactsExists(db))) return [];
  // Newest first by as_of, so a listing's current price beats an older one.
  const r = await db.query(
    `SELECT ${FACT_COLUMNS}
       FROM listing_facts
      ORDER BY as_of DESC
      LIMIT $1`,
    [limit]);
  return r.rows.map(toFactRow);
};

/**
 * Same WHERE fragment as @mr-agent/library's search filters (store.ts): expired rows are excluded
 * unless includeExpired, and the private tier ('internal') unless includeInternal. The params start
 * at $2 because $1 is reserved for the vector / tsquery operand of hybrid().
 */
function searchFilters(today: string, includeInternal: boolean): { sql: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  params.push(today);
  where.push(`(f.valid_until IS NULL OR f.valid_until >= $${params.length + 1}::date)`);
  if (!includeInternal) where.push("f.privacy_level <> 'internal'");
  return { sql: `WHERE ${where.join(' AND ')}`, params };
}

/**
 * A FactSource that reads facts through @mr-agent/library's hybrid search (pgvector cosine list +
 * full-text list fused by reciprocal rank fusion, k = 60) with the client's text as the query. The
 * brain is already inside withTenant, so hybrid() runs on this client (RLS applies). Expired rows
 * never come back (valid_until >= today in Dubai); internal rows stay per `includeInternal`, since
 * the facts-or-silence check marks private facts and the gate decides what a group may use.
 * Without the library installed it is the plain newest-first read (search not configured).
 */
export function searchFactSource(embedder: Embedder, opts: { includeInternal?: boolean } = {}): FactSource {
  const includeInternal = opts.includeInternal ?? true;
  return async (db, query, limit) => {
    const lib = await librarySearch();
    const q = typeof query === 'string' ? query.trim() : '';
    if (!lib || q === '' || limit <= 0) return (await listingFactsSource)(db, query, limit);
    if (!(await listingFactsExists(db))) return [];
    const [vector] = await embedder.embed([q], 'query');
    if (!vector) return [];
    const filters = searchFilters(lib.todayDubai(), includeInternal);
    const hits = await lib.hybrid(db, Math.max(1, Math.floor(limit)), filters, lib.toVectorLiteral(vector), lib.tsQuery(q));
    return hits.map(hit => ({
      id: hit.id,
      text: hit.text,
      asOf: hit.asOf ? new Date(`${hit.asOf}T00:00:00Z`) : null,
      validUntil: hit.validUntil ? new Date(`${hit.validUntil}T00:00:00Z`) : null,
      // The same rows are read newest-first without search, so the private tier is 'public' as there.
      privacy: 'public' as const,
    }));
  };
}

/**
 * The brain store's facts source. With an embedder (and the library installed) facts come from the
 * hybrid search on the client's text; otherwise the newest-facts query, so behaviour is unchanged
 * where search is not set up.
 */
export function factsSourceFor(embedder: Embedder | null | undefined, opts: { includeInternal?: boolean } = {}): FactSource {
  return embedder ? searchFactSource(embedder, opts) : listingFactsSource;
}

// groups is owned by S1: check its columns before querying, and treat a missing column as "not confirmed".
export const groupsTableSource: GroupInfoSource = async (db, chatId) => {
  const cols = await db.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'groups' AND column_name IN ('jid', 'size', 'autopilot_large_confirmed')`);
  const have = new Set(cols.rows.map(r => r.column_name));
  if (!have.has('jid') || !have.has('size')) return null;
  const confirmed = have.has('autopilot_large_confirmed');
  const r = await db.query(
    `SELECT g.size, ${confirmed ? 'g.autopilot_large_confirmed' : 'false'} AS large_confirmed
       FROM chats c
       LEFT JOIN groups g ON g.jid = c.jid
      WHERE c.id = $1`,
    [chatId]);
  const row = r.rows[0];
  if (!row || row.size === null || row.size === undefined) return null;
  return { memberCount: Number(row.size), largeGroupConfirmed: row.large_confirmed === true };
};

export interface LoadOptions {
  facts?: FactSource;
  groupInfo?: GroupInfoSource;
  historyLimit?: number;
  factLimit?: number;
  /** Embedding model for the hybrid facts search; without it the facts seam stays newest-first. */
  embedder?: Embedder;
}


interface MessageRow {
  id: string; from_me: boolean; sent_by_us: boolean; sender_jid: string | null; text: string | null; at: Date;
}

function toHistory(row: MessageRow): HistoryMessage {
  return {
    id: row.id,
    fromMe: row.from_me,
    sentByUs: row.sent_by_us,
    senderJid: row.sender_jid,
    text: row.text,
    at: new Date(row.at),
  };
}

function optionalDate(v: unknown): Date | null {
  return v ? new Date(v as string) : null;
}

export async function loadDraftContext(db: PoolClient, chatId: string, triggerMessageId: string, now: Date, opts: LoadOptions = {}): Promise<DraftContext | null> {
  const historyLimit = opts.historyLimit ?? 30;
  const chatRes = await db.query(
    `SELECT c.id, c.account_id, c.session_id, c.kind, c.privacy, c.reply_mode, c.autopilot_paused_until,
            c.disclosure_sent, s.phone, s.kill_switch
       FROM chats c JOIN wa_sessions s ON s.id = c.session_id
      WHERE c.id = $1`,
    [chatId]);
  const chat = chatRes.rows[0];
  if (!chat) return null;

  const trigRes = await db.query(
    `SELECT id, from_me, sent_by_us, sender_jid, text, coalesce(wa_ts, created_at) AS at, created_at
       FROM messages WHERE id = $1 AND chat_id = $2`,
    [triggerMessageId, chatId]);
  const trigRow = trigRes.rows[0] as (MessageRow & { created_at: Date }) | undefined;
  if (!trigRow) return null;
  const trigger = toHistory(trigRow);

  // History: the newest `limit` messages up to and including the trigger, then oldest first. The trigger
  // row itself is always kept (fetched already), so ties on timestamps can never drop it.
  const histRes = await db.query(
    `SELECT id, from_me, sent_by_us, sender_jid, text, at FROM (
       SELECT id, from_me, sent_by_us, sender_jid, text, coalesce(wa_ts, created_at) AS at, created_at
         FROM messages
        WHERE chat_id = $1 AND id <> $2
          AND (coalesce(wa_ts, created_at), created_at, id) <= ($3::timestamptz, $4::timestamptz, $2::uuid)
        ORDER BY coalesce(wa_ts, created_at) DESC, created_at DESC, id DESC
        LIMIT $5
     ) h ORDER BY at ASC, created_at ASC, id ASC`,
    [chatId, trigger.id, trigger.at, trigRow.created_at, Math.max(historyLimit - 1, 0)]);
  const history = [...(histRes.rows as MessageRow[]).map(toHistory), trigger];

  const styleRes = await db.query(
    `SELECT language, text FROM style_samples ORDER BY weight DESC, created_at ASC LIMIT 30`);

  // Facts: the client's latest message is the search query (hybrid search when an embedder is
  // configured). The facts-or-silence check still filters validity later (checkFacts).
  const facts = await (opts.facts ?? factsSourceFor(opts.embedder))(db, trigger.text ?? '', opts.factLimit ?? 20);

  const humanRes = await db.query(
    `SELECT max(coalesce(wa_ts, created_at)) AS at FROM messages
      WHERE chat_id = $1 AND from_me AND NOT sent_by_us`,
    [chatId]);

  const holdRes = await db.query(
    `SELECT max(last_holding_at) AS at FROM autopilot_counters WHERE chat_id = $1`,
    [chatId]);

  let group: DraftContext['group'] = null;
  if (chat.kind === 'group') {
    const info = await (opts.groupInfo ?? groupsTableSource)(db, chatId);
    // Unknown size is treated as large: the stricter group rules apply.
    const memberCount = info ? info.memberCount : Number.MAX_SAFE_INTEGER;
    const largeGroupConfirmed = info ? info.largeGroupConfirmed : false;
    // Anti-loop rule: autopilot replies whose trigger message has the same sender_jid as the current trigger,
    // and that were created within the last hour. Draft rows have no message timestamp of their own, so the
    // window is the DB's created_at OR the (replayed) `now` argument; either qualifying counts as recent.
    const since = new Date(now.getTime() - 3_600_000);
    const hasSender = trigger.senderJid !== null;
    const senderRes = await db.query(
      `SELECT count(*)::int AS n FROM drafts d
         JOIN messages m ON m.id = d.message_id
        WHERE d.chat_id = $1 AND d.verdict = 'auto_sent'
          AND (d.created_at > $2 OR d.created_at > now() - interval '1 hour')
          AND ${hasSender ? 'm.sender_jid = $3' : 'm.sender_jid IS NULL'}`,
      hasSender ? [chatId, since, trigger.senderJid] : [chatId, since]);
    // Dubai day = UTC+4 date, matching bumpCounters' (now() AT TIME ZONE 'Asia/Dubai')::date.
    const counterRes = await db.query(
      `SELECT autopilot_replies, last_autopilot_at FROM autopilot_counters
        WHERE chat_id = $1 AND dubai_day = ($2::timestamptz AT TIME ZONE 'Asia/Dubai')::date`,
      [chatId, now]);
    group = {
      memberCount,
      largeGroupConfirmed,
      senderRepliesLastHour: Number(senderRes.rows[0]?.n ?? 0),
      groupRepliesToday: Number(counterRes.rows[0]?.autopilot_replies ?? 0),
      lastGroupReplyAt: optionalDate(counterRes.rows[0]?.last_autopilot_at),
    };
  }

  return {
    accountId: chat.account_id,
    sessionId: chat.session_id,
    agentPhone: chat.phone ? String(chat.phone).replace(/\D/g, '') || null : null,
    chat: {
      id: chat.id,
      kind: chat.kind,
      privacy: chat.privacy,
      replyMode: chat.reply_mode,
      autopilotPausedUntil: optionalDate(chat.autopilot_paused_until),
      disclosureSent: chat.disclosure_sent,
    },
    killSwitch: chat.kill_switch,
    trigger,
    history,
    styleSamples: styleRes.rows.map(r => ({ language: r.language as Lang, text: r.text as string })),
    facts,
    lastHumanAgentAt: optionalDate(humanRes.rows[0]?.at),
    lastHoldingAt: optionalDate(holdRes.rows[0]?.at),
    group,
  };
}

export interface NewDraft {
  accountId: string; chatId: string; messageId: string; needed: boolean; text: string | null; factsUsed: string[];
  model: string; latencyMs: number; tags: DraftResult['tags']; gate: GateResult;
  verdict: 'pending' | 'auto_sent' | 'held' | 'not_needed';
}
export async function insertDraft(db: PoolClient, d: NewDraft): Promise<{ id: string; created: boolean }> {
  // One draft per client message: a retried job reuses the row (UNIQUE (account_id, message_id)).
  const ins = await db.query<{ id: string }>(
    `INSERT INTO drafts (account_id, chat_id, message_id, needed, text, facts_used, model, latency_ms, tags,
                         gate_passed, gate_result, verdict)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11::jsonb,$12)
     ON CONFLICT (account_id, message_id) DO NOTHING
     RETURNING id`,
    [d.accountId, d.chatId, d.messageId, d.needed, d.text, d.factsUsed, d.model, d.latencyMs,
      JSON.stringify(d.tags ?? {}), d.gate.passed, JSON.stringify(d.gate), d.verdict]);
  if (ins.rows[0]) return { id: ins.rows[0].id, created: true };
  const existing = await db.query<{ id: string }>('SELECT id FROM drafts WHERE message_id = $1', [d.messageId]);
  return { id: existing.rows[0].id, created: false };
}

export async function loadDraftByMessage(db: PoolClient, messageId: string): Promise<DraftResult | null> {
  const r = await db.query(
    `SELECT id, needed, text, facts_used, model, latency_ms, tags, gate_result
       FROM drafts WHERE message_id = $1`,
    [messageId]);
  const row = r.rows[0];
  if (!row) return null;
  return {
    draftId: row.id,
    needed: row.needed,
    text: row.text,
    factsUsed: row.facts_used ?? [],
    model: row.model,
    latencyMs: row.latency_ms,
    tags: row.tags ?? {},
    gate: row.gate_result,
  };
}

export async function markOlderDraftsOutOfDate(db: PoolClient, chatId: string, keepMessageId: string): Promise<number> {
  const r = await db.query(
    `UPDATE drafts SET verdict = 'out_of_date', decided_at = now()
      WHERE chat_id = $1 AND message_id <> $2 AND verdict IN ('pending', 'held')`,
    [chatId, keepMessageId]);
  return r.rowCount ?? 0;
}

export async function setDraftSend(db: PoolClient, draftId: string, s: { sentMessageId?: string; holdingMessageId?: string }): Promise<void> {
  // Only the columns the caller names change (COALESCE keeps the others as they are).
  await db.query(
    `UPDATE drafts SET sent_message_id = COALESCE($2, sent_message_id),
                       holding_message_id = COALESCE($3, holding_message_id)
      WHERE id = $1`,
    [draftId, s.sentMessageId ?? null, s.holdingMessageId ?? null]);
}

export async function insertPromise(db: PoolClient, p: { accountId: string; chatId: string; draftId: string; triggerMessageId: string; what: string; holdingMessageId: string | null; dueAt: Date }): Promise<{ id: string; created: boolean }> {
  const ins = await db.query<{ id: string }>(
    `INSERT INTO promises (account_id, chat_id, draft_id, trigger_message_id, what, holding_message_id, due_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (account_id, trigger_message_id) DO NOTHING
     RETURNING id`,
    [p.accountId, p.chatId, p.draftId, p.triggerMessageId, p.what, p.holdingMessageId, p.dueAt]);
  if (ins.rows[0]) return { id: ins.rows[0].id, created: true };
  const existing = await db.query<{ id: string }>('SELECT id FROM promises WHERE trigger_message_id = $1', [p.triggerMessageId]);
  return { id: existing.rows[0].id, created: false };
}

export async function bumpCounters(db: PoolClient, accountId: string, chatId: string, now: Date, kind: 'autopilot' | 'holding'): Promise<void> {
  // The day is the Dubai day (UTC+4, no DST): 20:30Z on 1 Dec is already 2 Dec there.
  const params = [accountId, chatId, now];
  if (kind === 'autopilot') {
    await db.query(
      `INSERT INTO autopilot_counters (account_id, chat_id, dubai_day, autopilot_replies, last_autopilot_at)
       VALUES ($1,$2,($3::timestamptz AT TIME ZONE 'Asia/Dubai')::date,1,$3)
       ON CONFLICT (chat_id, dubai_day) DO UPDATE
         SET autopilot_replies = autopilot_counters.autopilot_replies + 1, last_autopilot_at = $3`,
      params);
  } else {
    await db.query(
      `INSERT INTO autopilot_counters (account_id, chat_id, dubai_day, holding_replies, last_holding_at)
       VALUES ($1,$2,($3::timestamptz AT TIME ZONE 'Asia/Dubai')::date,1,$3)
       ON CONFLICT (chat_id, dubai_day) DO UPDATE
         SET holding_replies = autopilot_counters.holding_replies + 1, last_holding_at = $3`,
      params);
  }
}

export async function setDisclosureSent(db: PoolClient, chatId: string): Promise<void> {
  await db.query('UPDATE chats SET disclosure_sent = true WHERE id = $1', [chatId]);
}

export async function pauseAutopilot(db: PoolClient, chatId: string, until: Date): Promise<void> {
  // Human wins: a later pause never shortens an earlier one.
  await db.query(
    'UPDATE chats SET autopilot_paused_until = GREATEST(coalesce(autopilot_paused_until, $2), $2) WHERE id = $1',
    [chatId, until]);
}

export async function addStyleSamples(db: PoolClient, accountId: string, samples: { language: Lang; text: string; source?: 'history' | 'export' | 'edit' | 'manual' }[]): Promise<number> {
  const cleaned = samples
    .map(s => ({ ...s, text: s.text.trim(), source: s.source ?? 'history' }))
    .filter(s => s.text.length > 0);
  if (cleaned.length === 0) return 0;
  const values = cleaned.map((_, i) => `($1, $${i * 3 + 2}, $${i * 3 + 3}, $${i * 3 + 4})`).join(', ');
  const params: unknown[] = [accountId];
  for (const s of cleaned) params.push(s.language, s.text, s.source);
  const r = await db.query(
    `INSERT INTO style_samples (account_id, language, text, source) VALUES ${values}
     ON CONFLICT (account_id, text) DO NOTHING`,
    params);
  return r.rowCount ?? 0;
}
