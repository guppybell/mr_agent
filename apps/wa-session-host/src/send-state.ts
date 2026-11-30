// Send-time guard state (plan 4.10 step 3, 4.13): the session host re-runs core checkSendGuard at
// the moment of sending — "its check is the one that counts, because a restriction may have started
// since the agent tapped Send". This module is the database reads for that check, and nothing else:
//
//   buildSendGuardInput  one chat's SendGuardInput: the counts for the last hour / today (Dubai
//                        time) / to this contact, the last send times, the chat's last inbound, the
//                        session's state, restriction, days since link and kill switch, and the
//                        group's admins-only posting flag (groups.announce, r02).
//   checkChatSendGuard   buildSendGuardInput + core checkSendGuard.
//   humanReplied         "human wins" (4.10): did the agent write in the chat themselves after a
//                        given time — a from_me message that did not go through our outbox.
//
// The caller opens the tenant transaction with withTenant from @mr-agent/db (RLS applies) and hands
// in the PoolClient; every query here is a read. Values with no column in 001/100 are arguments:
// nightAllowed (the agent's night-replies choice) and baseline (the number's own pattern from
// history sync, plan 4.5).
//
// A send instant is COALESCE(wa_ts, created_at): the WhatsApp time when it is known, otherwise the
// row time. Counts cover messages that actually went out through Mr. Agent (sent_by_us and status
// sent/delivered/read/played); the pacing times cover every message the number sent itself — the
// phone's own (from_me, stored under its own id, review F4) and ours — except drafts, failures and
// cancels, which never reached WhatsApp.
// Privacy: this module never logs; ids only cross it, never message text, jids or keys.
import { checkSendGuard } from '@mr-agent/core';
import type { GuardResult, Restriction, SendGuardInput } from '@mr-agent/core';
import type { PoolClient } from 'pg';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const DUBAI_OFFSET_MS = 4 * HOUR_MS; // UTC+4, no daylight saving (core send-guard's offset)

/** What the caller passes; everything else is read from the database. */
export interface SendStateOptions {
  /** A PoolClient already inside withTenant(pool, accountId, ...) — RLS scopes every read. */
  db: PoolClient;
  /** The chat to guard. Its row carries the session (one number = one session, plan 4.13). */
  chatId: string;
  /** Real instant (UTC inside the Date), injected like core checkSendGuard expects. */
  now: Date;
  /** Sends allowed outside 08:00-22:00 Dubai time. No column stores this. */
  nightAllowed: boolean;
  /** The number's own normal pattern (history sync, plan 4.5); null = unknown. No column stores this. */
  baseline: { perHour: number; perDay: number } | null;
  /**
   * Who queued this send, when guarding a claimed outbox item (OutboxItem.by): an agent-approved
   * send in an autopilot chat is checked as 'approve'. Defaults to the chat's reply_mode.
   */
  by?: 'agent' | 'autopilot';
}

/** Midnight Dubai time of `now`'s Dubai day, as a real instant: the daily limit's boundary (4.13). */
export function dubaiDayStart(now: Date): Date {
  const dubai = new Date(now.getTime() + DUBAI_OFFSET_MS);
  dubai.setUTCHours(0, 0, 0, 0);
  return new Date(dubai.getTime() - DUBAI_OFFSET_MS);
}

/** Whole days since the number linked; 0 when unknown, which keeps the warm-up rule on (4.13). */
function daysSince(linkedAt: Date | null, now: Date): number {
  if (!linkedAt) return 0;
  return Math.max(0, Math.floor((now.getTime() - linkedAt.getTime()) / DAY_MS));
}

export async function buildSendGuardInput(o: SendStateOptions): Promise<SendGuardInput> {
  const now = o.now;
  const hourAgo = new Date(now.getTime() - HOUR_MS);

  // Chat + session (+ the group's posting flags from the 4.6 bootstrap) in one read.
  const chat = await o.db.query<{
    kind: 'dm' | 'group';
    reply_mode: 'approve' | 'autopilot';
    jid: string;
    session_id: string;
    last_inbound_at: Date | null;
    state: string;
    restriction_state: string;
    kill_switch: 'off' | 'approve_only' | 'view_only';
    linked_at: Date | null;
    announce: boolean | null;
    agent_is_admin: boolean | null;
  }>(
    `SELECT c.kind, c.reply_mode, c.jid, c.session_id, c.last_inbound_at,
            s.state, s.restriction_state, s.kill_switch, s.linked_at,
            g.announce, g.agent_is_admin
       FROM chats c
       JOIN wa_sessions s ON s.id = c.session_id
       LEFT JOIN groups g ON g.session_id = c.session_id AND g.jid = c.jid
      WHERE c.id = $1`,
    [o.chatId],
  );
  const row = chat.rows[0];
  if (!row) throw new Error('send-state: chat not found');

  // Counts and pacing in one read over the number's own messages. `sent` marks what went out
  // through Mr. Agent (the guard's counts, 4.13); `own` marks anything the number sent itself,
  // which sets the pacing gaps (4.13: 20 s between any two sends, 30 s to the same contact).
  const stats = await o.db.query<{
    last_hour: string;
    today: string;
    to_contact: string;
    last_any: Date | null;
    last_contact: Date | null;
  }>(
    `SELECT count(*) FILTER (WHERE sent AND t >= $2)                  AS last_hour,
            count(*) FILTER (WHERE sent AND t >= $3)                  AS today,
            count(*) FILTER (WHERE sent AND chat_id = $4 AND t >= $2) AS to_contact,
            max(t)  FILTER (WHERE own)                                AS last_any,
            max(t)  FILTER (WHERE own AND chat_id = $4)               AS last_contact
       FROM (SELECT m.chat_id,
                    COALESCE(m.wa_ts, m.created_at)                                       AS t,
                    m.sent_by_us AND m.status IN ('sent', 'delivered', 'read', 'played')  AS sent,
                    m.from_me AND m.status NOT IN ('queued', 'cancelled', 'failed')       AS own
               FROM messages m
              WHERE m.session_id = $1) s`,
    [row.session_id, hourAgo.toISOString(), dubaiDayStart(now).toISOString(), o.chatId],
  );
  const st = stats.rows[0];

  return {
    now,
    // Who queued the send decides the mode: an agent-approved send in an autopilot chat is still
    // checked as 'approve' (autopilot's stricter rules exist to hold back the AI, not the agent).
    mode: o.by ? (o.by === 'autopilot' ? 'autopilot' : 'approve')
      : (row.reply_mode === 'autopilot' ? 'autopilot' : 'approve'),
    chat: {
      kind: row.kind,
      lastInboundAt: row.last_inbound_at,
      // groups.announce = only admins may post (r02); absent until the 4.6 bootstrap stored the group.
      adminsOnly: row.kind === 'group' ? (row.announce ?? undefined) : undefined,
      agentIsAdmin: row.kind === 'group' ? (row.agent_is_admin ?? undefined) : undefined,
    },
    session: {
      state: row.state,
      restriction: row.restriction_state as Restriction,
      daysSinceLink: daysSince(row.linked_at, now),
      killSwitch: row.kill_switch,
    },
    counts: {
      lastHour: Number(st.last_hour),
      today: Number(st.today),
      toContactLastHour: Number(st.to_contact),
    },
    lastSendAt: st.last_any,
    lastSendToContactAt: st.last_contact,
    baseline: o.baseline,
    nightAllowed: o.nightAllowed,
  };
}

/** Builds the input and runs the core guard: the send-time check that counts (plan 4.10 step 3). */
export async function checkChatSendGuard(o: SendStateOptions): Promise<GuardResult> {
  return checkSendGuard(await buildSendGuardInput(o));
}

/**
 * "Human wins" (plan 4.10): true when the agent wrote in this chat themselves strictly after
 * `since`. Phone-typed messages arrive as echoes under their own id (review F4), so they are stored
 * with from_me and sent_by_us = false; our own sends dedupe in message_keys instead, and the
 * contact's messages have from_me = false. Neither can look like a human reply here.
 */
export async function humanReplied(db: PoolClient, chatId: string, since: Date): Promise<boolean> {
  const r = await db.query(
    `SELECT 1
       FROM messages
      WHERE chat_id = $1 AND from_me AND NOT sent_by_us
        AND COALESCE(wa_ts, created_at) > $2
      LIMIT 1`,
    [chatId, since.toISOString()],
  );
  return (r.rowCount ?? 0) > 0;
}
