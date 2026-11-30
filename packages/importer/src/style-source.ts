// DB-backed style-sample source for the brain (plan 9 "Voice"; docs/sessions/S4-import-library.md
// item 2, "style-sample extraction for the brain"). S3 owns `style_samples`: the brain calls
// collectStyleSamples() and writes the samples to its own table, so nothing is written here.
//
// Sources (the agent's OWN messages only, never a client's, never another account's):
// - messages: from_me = true, type 'text', not deleted, source in (live, history, export), in chats
//   of this account with privacy 'normal' (never 'private' or 'ai_off'), EXCLUDING app-sent ones
//   (sent_by_us = true or source 'outbox');
// - export_rows: from_me, kind 'text', status 'gap' (an export row the agent has not accepted into
//   `messages` yet) and only when the same text is not already represented in messages.
// One UNION query reads the newest 2000 candidates overall, then the result runs through
// pickStyleSamples(), which masks every text (plan 10 step 6) and applies the length / placeholder
// / duplicate / spread rules.
//
// Privacy: every query runs through withTenant (RLS as app_user); nothing is logged, and the only
// text that leaves this module is the masked text inside the returned samples.
import type { Pool } from 'pg';
import { withTenant } from '@mr-agent/db';
import { pickStyleSamples, type StyleCandidate, type StyleLanguage, type StyleOptions, type StyleSample } from './style';

export interface StyleSourceOptions {
  sessionId?: string;
  limit?: number;
  perChatMax?: number;
  language?: StyleLanguage;
}

/** Hard cap on the candidates read from the database before picking (newest first). */
export const STYLE_CANDIDATE_CAP = 2000;

interface CandidateRow {
  id: string;
  chat_id: string;
  text: string;
  wa_ts: Date;
  source: 'live' | 'history' | 'export';
}

/**
 * The newest `cap` candidates of one account as one query: the agent's own plain text messages
 * UNION the export gap rows whose text is not yet represented in messages.
 * Parameters: 1 = account id; with a session, 1 = session id and 2 = account id; last = cap.
 */
function candidatesSql(sessionId: string | undefined): string {
  const account = sessionId === undefined ? '1' : '2';
  const cap = sessionId === undefined ? '2' : '3';
  const onlyMessages = sessionId === undefined ? '' : ' AND msg.session_id = $1';
  const onlyChats = sessionId === undefined ? '' : ' AND ch2.session_id = $1';
  return `
    WITH agent_messages AS (
      SELECT msg.id, msg.chat_id, msg.text, msg.wa_ts, msg.source::text AS source
      FROM messages msg
      JOIN chats ch ON ch.id = msg.chat_id
      WHERE msg.account_id = $${account}::uuid${onlyMessages}
        AND msg.from_me = true
        AND msg.type = 'text'
        AND msg.text IS NOT NULL
        AND msg.text <> ''
        AND msg.status <> 'deleted'
        AND msg.source IN ('live', 'history', 'export')
        AND msg.sent_by_us = false
        AND ch.privacy = 'normal'
    ),
    export_gaps AS (
      SELECT r.id, r.chat_id, r.text_masked AS text, r.wa_ts, 'export'::text AS source
      FROM export_rows r
      JOIN chats ch2 ON ch2.id = r.chat_id
      WHERE r.account_id = $${account}::uuid${onlyChats}
        AND r.from_me = true
        AND r.kind = 'text'
        AND r.status = 'gap'
        AND ch2.privacy = 'normal'
        AND r.message_id IS NULL
    ),
    -- Every plain text this account already holds in messages: a gap row whose text matches one of
    -- these (see isRepresented in collectStyleSamples) is already represented.
    represented AS (
      SELECT msg2.text AS key
      FROM messages msg2
      JOIN chats ch3 ON ch3.id = msg2.chat_id
      WHERE ch3.account_id = $${account}::uuid
        AND msg2.type = 'text'
        AND msg2.text IS NOT NULL
    ),
    cands AS (
      SELECT agent_messages.id, agent_messages.chat_id, agent_messages.text,
             agent_messages.wa_ts, agent_messages.source, 0 AS part
      FROM agent_messages
      UNION ALL
      SELECT export_gaps.id, export_gaps.chat_id, export_gaps.text,
             export_gaps.wa_ts, export_gaps.source, 1 AS part
      FROM export_gaps
    )
    SELECT id, chat_id, text, wa_ts, source, part
    FROM cands
    ORDER BY wa_ts DESC, id DESC
    LIMIT $${cap}::int`;
}

/** A candidate row and whether it came from export_rows (part 1) or messages (part 0). */
interface SourceRow extends CandidateRow {
  part: number | string; // int4 arrives as a string from node-pg
}

function toIso(ts: Date | string | null): string {
  // Older synced rows can carry no wa_ts; they are the oldest, so put them well in the past.
  if (ts === null) return '1970-01-01T00:00:00.000Z';
  return ts instanceof Date ? ts.toISOString() : new Date(ts).toISOString();
}

function toCandidate(r: CandidateRow): StyleCandidate {
  const source = r.source === 'live' || r.source === 'history' ? r.source : 'export';
  return { text: r.text, chatId: r.chat_id, ts: toIso(r.wa_ts), messageId: r.id, source };
}

/** The duplicate key pickStyleSamples uses: lower case, whitespace collapsed, trimmed. */
function dedupeKey(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Collects up to `opts.limit` masked style samples (default 30, default perChatMax 5) written by
 * this account's agent, newest first, spread across chats. Read-only: `style_samples` belongs to
 * S3, so this function never writes it. `opts.language` keeps only samples in that script (after
 * masking and language detection).
 */
export async function collectStyleSamples(
  pool: Pool,
  accountId: string,
  opts: StyleSourceOptions = {},
): Promise<StyleSample[]> {
  const limit = opts.limit ?? 30;
  if (limit <= 0) return [];

  const params: unknown[] = opts.sessionId === undefined ? [accountId] : [opts.sessionId, accountId];
  params.push(STYLE_CANDIDATE_CAP);
  const { rows, represented } = await withTenant(pool, accountId, async (db) => {
    const res = await db.query<SourceRow>(candidatesSql(opts.sessionId), params);
    const rep = await db.query<{ text: string }>(
      `SELECT msg.text
       FROM messages msg
       JOIN chats ch ON ch.id = msg.chat_id
       WHERE ch.account_id = $1::uuid AND msg.type = 'text' AND msg.text IS NOT NULL`,
      [accountId],
    );
    return { rows: res.rows, represented: rep.rows };
  });

  // "Gap rows only when not already represented in messages": a gap whose text the account already
  // holds in messages (same duplicate key pickStyleSamples uses) must not be sampled twice.
  const inMessages = new Set(represented.map((r) => dedupeKey(r.text)));
  const candidates = rows
    .filter((r) => Number(r.part) === 0 || !inMessages.has(dedupeKey(r.text)))
    .map((r) => toCandidate(r))
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
    .slice(0, STYLE_CANDIDATE_CAP);

  const pickOpts: StyleOptions = { limit };
  if (opts.perChatMax !== undefined) pickOpts.perChatMax = opts.perChatMax;
  const picked = pickStyleSamples(candidates, pickOpts);
  if (opts.language === undefined) return picked;
  return picked.filter((s) => s.language === opts.language);
}
