// Instant-feedback send guard for a human-sent message (plan 4.10 step 2, 4.13).
// Called with a PoolClient already inside withTenant(...): no BEGIN/COMMIT here, RLS applies.
// Only counts and timestamps are read; message text, phone numbers and tokens never leave this file.
import type { PoolClient } from 'pg';
import { checkSendGuard, type GuardResult, type Restriction } from '@mr-agent/core';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
// plan 4.13: at most this many sends to one contact in the last hour (send-guard CONTACT_HOURLY_MAX).
const CONTACT_HOUR_MAX = 4;

interface ChatRow { id: string; session_id: string; kind: 'dm' | 'group'; last_inbound_at: Date | null }
interface SessionRow {
  state: string; restriction_state: string; kill_switch: 'off' | 'approve_only' | 'view_only'; linked_at: Date | null;
}

/**
 * Gathers SendGuardInput for the chat's session and runs checkSendGuard in 'approve' mode:
 * counts and last send times come only from THIS session's outbox rows and only rows that were not
 * cancelled or failed. A person is sending, so nightAllowed is true and the baseline is unknown.
 * Unknown (or other-tenant, via RLS) chat -> Error('chat_not_found').
 */
export async function checkAgentSend(db: PoolClient, chatId: string, now: Date): Promise<GuardResult> {
  const c = await db.query<ChatRow>("SELECT id, session_id, kind, last_inbound_at FROM chats WHERE id = $1", [chatId]);
  if (c.rowCount === 0) throw new Error('chat_not_found');
  const chat = c.rows[0];

  const s = await db.query<SessionRow>(
    'SELECT state, restriction_state, kill_switch, linked_at FROM wa_sessions WHERE id = $1',
    [chat.session_id]);
  // A chat without its session cannot happen (FK); treat it as unknown rather than guess.
  if (s.rowCount === 0) throw new Error('chat_not_found');
  const session = s.rows[0];

  // Any send from this number in the window already counts, so sent_at = message creation time.
  const last = await db.query<{
    chat_sent_at: Date | null; session_sent_at: Date | null;
    session_hour: string; session_day: string; contact_hour: string;
  }>(
    `SELECT MAX(m.created_at) FILTER (WHERE m.chat_id = $3) AS chat_sent_at,
            MAX(m.created_at) AS session_sent_at,
            COUNT(*) FILTER (WHERE m.created_at >= $2::timestamptz) AS session_hour,
            COUNT(*) FILTER (WHERE m.created_at >= $4::timestamptz) AS session_day,
            COUNT(*) FILTER (WHERE m.chat_id = $3 AND m.created_at >= $2::timestamptz) AS contact_hour
       FROM outbox o
       JOIN messages m ON m.id = o.message_id
      WHERE o.session_id = $1 AND o.status NOT IN ('cancelled', 'failed')`,
    [chat.session_id, new Date(now.getTime() - HOUR_MS), chatId, new Date(now.getTime() - DAY_MS)]);
  const r = last.rows[0];

  return checkSendGuard({
    now,
    mode: 'approve',
    chat: { kind: chat.kind, lastInboundAt: chat.last_inbound_at },
    session: {
      state: session.state,
      restriction: session.restriction_state as Restriction,
      daysSinceLink: session.linked_at ? Math.floor(Math.max(0, now.getTime() - session.linked_at.getTime()) / DAY_MS) : 0,
      killSwitch: session.kill_switch,
    },
    counts: {
      lastHour: Number(r.session_hour), today: Number(r.session_day),
      // The contact cap lives in the guard; this count stays under it so it never fires a second time.
      toContactLastHour: Math.min(Number(r.contact_hour), CONTACT_HOUR_MAX - 1),
    },
    lastSendAt: r.session_sent_at,
    lastSendToContactAt: r.chat_sent_at,
    baseline: null,
    nightAllowed: true,
  });
}
