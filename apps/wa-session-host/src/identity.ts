// Contacts and identity (plan 4.7): one person row with a LID and/or a phone (PN) id attached, so a
// contact's history is never split in two. Jids arrive already normalised (no device suffix) and are
// classified with Baileys' helpers, never by splitting at '@'. Callers pass a PoolClient already
// inside withTenant(pool, accountId) (RLS applies); every row written carries account_id.
import type { PoolClient } from 'pg';
import { isLidUser, isPnUser } from '@mr-agent/wa-engine';

export interface IdentityInput {
  jid: string;
  altJid?: string | null;
  name?: string | null;
}

type Kind = 'lid' | 'pn';

const kindOf = (jid: string): Kind | null => (isLidUser(jid) ? 'lid' : isPnUser(jid) ? 'pn' : null);

interface Found { jid: string; kind: Kind; personId: string }

async function findIdentities(db: PoolClient, sessionId: string, jids: string[]): Promise<Found[]> {
  if (!jids.length) return [];
  const r = await db.query<{ jid: string; kind: Kind; person_id: string }>(
    'SELECT jid, kind, person_id FROM person_identities WHERE session_id = $1 AND jid = ANY($2::text[])',
    [sessionId, jids]);
  return r.rows.map(x => ({ jid: x.jid, kind: x.kind, personId: x.person_id }));
}

async function insertIdentity(db: PoolClient, accountId: string, sessionId: string, jid: string, kind: Kind, personId: string): Promise<void> {
  await db.query(
    'INSERT INTO person_identities (account_id, session_id, jid, kind, person_id) VALUES ($1, $2, $3, $4, $5)',
    [accountId, sessionId, jid, kind, personId]);
}

/**
 * Records a jid/altJid pair for a person, creating or merging persons as needed (plan 4.7: one person,
 * many ids). Returns the person id, or null when neither jid is a LID or PN (group, broadcast).
 */
export async function recordIdentity(
  db: PoolClient,
  accountId: string,
  sessionId: string,
  a: IdentityInput,
): Promise<string | null> {
  const kind = kindOf(a.jid);
  const altKind = a.altJid && a.altJid !== a.jid ? kindOf(a.altJid) : null;
  if (!kind && !altKind) return null;

  const wanted: { jid: string; kind: Kind }[] = [];
  if (kind) wanted.push({ jid: a.jid, kind });
  if (a.altJid && altKind) wanted.push({ jid: a.altJid, kind: altKind });

  const found = await findIdentities(db, sessionId, wanted.map(w => w.jid));
  const byJid = new Set(found.map(f => f.jid));
  const name = a.name ?? null;

  let personId: string;
  if (!found.length) {
    const p = await db.query<{ id: string }>(
      'INSERT INTO persons (account_id, name) VALUES ($1, $2) RETURNING id',
      [accountId, name]);
    personId = p.rows[0].id;
  } else {
    // Keep the person of `jid`; if only the alt is known yet, that one.
    const keep = found.find(f => f.jid === a.jid) ?? found[0];
    personId = keep.personId;
    // Both ids known on different persons: merge the other into the kept person (plan 4.7).
    for (const other of found) {
      if (other.personId === personId) continue;
      await db.query('UPDATE person_identities SET person_id = $1 WHERE person_id = $2', [personId, other.personId]);
      // The other person's name is kept only when the kept person has none.
      await db.query(
        `UPDATE persons SET name = COALESCE(name, (SELECT name FROM persons WHERE id = $1)) WHERE id = $2`,
        [other.personId, personId]);
      await db.query('DELETE FROM persons WHERE id = $1', [other.personId]);
    }
  }

  for (const w of wanted) {
    if (!byJid.has(w.jid)) await insertIdentity(db, accountId, sessionId, w.jid, w.kind, personId);
  }
  if (name) await db.query('UPDATE persons SET name = $1 WHERE id = $2 AND name IS NULL', [name, personId]);
  return personId;
}

/** The person this jid belongs to in this session, if known. */
export async function personIdFor(db: PoolClient, sessionId: string, jid: string): Promise<string | null> {
  const r = await db.query<{ person_id: string }>(
    'SELECT person_id FROM person_identities WHERE session_id = $1 AND jid = $2',
    [sessionId, jid]);
  return r.rows[0]?.person_id ?? null;
}

/**
 * The chat row already stored under either id, so one person never gets two chats (plan 8.2 step 2):
 * the jid itself when a chat exists for it, else the alt's chat, else the jid.
 */
export async function canonicalChatJid(
  db: PoolClient,
  sessionId: string,
  jid: string,
  altJid: string | null,
): Promise<string> {
  const jids = altJid && altJid !== jid ? [jid, altJid] : [jid];
  const r = await db.query<{ jid: string }>(
    'SELECT jid FROM chats WHERE session_id = $1 AND jid = ANY($2::text[])',
    [sessionId, jids]);
  const has = new Set(r.rows.map(x => x.jid));
  if (has.has(jid)) return jid;
  if (altJid && has.has(altJid)) return altJid;
  return jid;
}
