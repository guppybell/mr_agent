// Groups and members (plan 4.6): bootstrap once, follow group_update events, reconcile the list. Callers
// pass a PoolClient already inside withTenant(pool, accountId) (RLS applies); every row carries
// account_id. Invite codes are secrets and are never stored or logged here.
import type { PoolClient } from 'pg';
import type { GroupInfo } from '@mr-agent/shared';

type GroupPatch = Partial<GroupInfo> & { jid: string };

/**
 * Upserts the groups, then their members: listed participants are current (left_at = null), participants
 * no longer listed get left_at = now(). With reconcile, groups of this session that are not in the list
 * and are not marked left get left_at = now(); `left` counts them (plan 4.6; WhatsApp has no reliable
 * "removed from group" event).
 */
export async function saveGroups(
  db: PoolClient,
  accountId: string,
  sessionId: string,
  groups: GroupInfo[],
  opts: { reconcile: boolean },
): Promise<{ upserted: number; left: number }> {
  for (const g of groups) {
    await upsertGroup(db, accountId, sessionId, g);
    if (g.participants) await saveMembers(db, accountId, sessionId, g.jid, g.participants);
  }
  let left = 0;
  if (opts.reconcile) {
    const r = await db.query(
      `UPDATE groups SET left_at = now(), updated_at = now()
       WHERE session_id = $1 AND left_at IS NULL AND jid <> ALL($2::text[])`,
      [sessionId, groups.map(g => g.jid)]);
    left = r.rowCount ?? 0;
  }
  return { upserted: groups.length, left };
}

/** Applies only the fields present in `g`; inserts the group with defaults when it is not stored yet. */
export async function applyGroupUpdate(
  db: PoolClient,
  accountId: string,
  sessionId: string,
  g: GroupPatch,
): Promise<void> {
  await upsertGroup(db, accountId, sessionId, g);
  if (g.participants) await saveMembers(db, accountId, sessionId, g.jid, g.participants);
}

/** The stored group with its current members (left_at null), ordered by member jid; null if not stored. */
export async function getGroup(
  db: PoolClient,
  sessionId: string,
  jid: string,
): Promise<{ info: GroupInfo; left: boolean } | null> {
  const r = await db.query<{
    jid: string; subject: string | null; size: number; announce: boolean; agent_is_admin: boolean;
    ephemeral_sec: number | null; parent_jid: string | null; left_at: Date | null;
  }>(
    `SELECT jid, subject, size, announce, agent_is_admin, ephemeral_sec, parent_jid, left_at
     FROM groups WHERE session_id = $1 AND jid = $2`,
    [sessionId, jid]);
  const row = r.rows[0];
  if (!row) return null;
  const m = await db.query<{ member_jid: string; alt_jid: string | null; admin: 'admin' | 'superadmin' | null }>(
    `SELECT member_jid, alt_jid, admin FROM group_members
     WHERE session_id = $1 AND group_jid = $2 AND left_at IS NULL
     ORDER BY member_jid`,
    [sessionId, jid]);
  return {
    left: row.left_at !== null,
    info: {
      jid: row.jid,
      subject: row.subject ?? '',
      size: row.size,
      announce: row.announce,
      agentIsAdmin: row.agent_is_admin,
      ephemeralSec: row.ephemeral_sec,
      parentJid: row.parent_jid,
      participants: m.rows.map(x => ({ jid: x.member_jid, altJid: x.alt_jid, admin: x.admin })),
    },
  };
}

// Insert-or-merge: a listed group is current again (left_at = null); absent fields keep their value.
async function upsertGroup(db: PoolClient, accountId: string, sessionId: string, g: GroupPatch): Promise<void> {
  await db.query(
    `INSERT INTO groups (account_id, session_id, jid, subject, size, announce, agent_is_admin,
                         ephemeral_sec, parent_jid, left_at, updated_at)
     VALUES ($1, $2, $3, $4, COALESCE($5::int, 0), COALESCE($6::boolean, false), COALESCE($7::boolean, false),
             $8, $9, NULL, now())
     ON CONFLICT (session_id, jid) DO UPDATE SET
       subject        = COALESCE($4, groups.subject),
       size           = COALESCE($5::int, groups.size),
       announce       = COALESCE($6::boolean, groups.announce),
       agent_is_admin = COALESCE($7::boolean, groups.agent_is_admin),
       ephemeral_sec  = COALESCE($8, groups.ephemeral_sec),
       parent_jid     = COALESCE($9, groups.parent_jid),
       left_at        = NULL,
       updated_at     = now()`,
    [accountId, sessionId, g.jid,
      g.subject ?? null, g.size ?? null, g.announce ?? null, g.agentIsAdmin ?? null,
      g.ephemeralSec ?? null, g.parentJid ?? null]);
}

// Upserts the listed participants (left_at = null) and marks the ones no longer listed as left.
async function saveMembers(
  db: PoolClient,
  accountId: string,
  sessionId: string,
  groupJid: string,
  participants: GroupInfo['participants'],
): Promise<void> {
  for (const p of participants) {
    await db.query(
      `INSERT INTO group_members (account_id, session_id, group_jid, member_jid, alt_jid, admin, left_at)
       VALUES ($1, $2, $3, $4, $5, $6, NULL)
       ON CONFLICT (session_id, group_jid, member_jid) DO UPDATE SET
         alt_jid = COALESCE(EXCLUDED.alt_jid, group_members.alt_jid),
         admin   = EXCLUDED.admin,
         left_at = NULL`,
      [accountId, sessionId, groupJid, p.jid, p.altJid ?? null, p.admin ?? null]);
  }
  await db.query(
    `UPDATE group_members SET left_at = now()
     WHERE session_id = $1 AND group_jid = $2 AND left_at IS NULL AND member_jid <> ALL($3::text[])`,
    [sessionId, groupJid, participants.map(p => p.jid)]);
}
