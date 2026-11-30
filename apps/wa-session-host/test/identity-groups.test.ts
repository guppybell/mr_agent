// Contract for apps/wa-session-host/src/identity.ts and src/groups-store.ts (plan 4.6, 4.7).
// Every function takes a pg PoolClient already inside withTenant(pool, accountId) (RLS applies) and
// writes account_id on every row. Jids arrive already normalised (no device suffix).
// Tables: persons, person_identities, chats (001); groups, group_members (100_connector.sql).
// Use isLidUser / isPnUser from 'baileys' to classify jids (never string-split at '@'); the host package
// cannot import 'baileys' directly, so import them from '@mr-agent/wa-engine' (it re-exports them).
//
// identity.ts
//   recordIdentity(db, accountId, sessionId, a: { jid: string; altJid?: string | null; name?: string | null }): Promise<string | null>
//     - jid / altJid that are neither LID nor PN (groups, broadcast) are ignored; returns null if neither is usable.
//     - Looks up person_identities (session_id, jid) for both. None found: new persons row (name) + identity rows
//       (kind 'lid' or 'pn'). One found: add the other identity to that person. Both found on DIFFERENT persons:
//       merge into the person of `jid` (move the other person's identities, keep the other person's name if the
//       kept person has none, then delete the other person).
//     - If name is given and the person's name is null, set it. Returns the person id.
//   personIdFor(db, sessionId, jid): Promise<string | null>
//   canonicalChatJid(db, sessionId, jid, altJid: string | null): Promise<string>
//     - if a chats row (session_id, jid) exists -> jid; else if altJid and a chats row for altJid exists -> altJid;
//       else jid. (The same person must never get two chats: plan 8.2 step 2.)
//
// groups-store.ts
//   saveGroups(db, accountId, sessionId, groups: GroupInfo[], opts: { reconcile: boolean }): Promise<{ upserted: number; left: number }>
//     - upsert each group (subject, size, announce, agent_is_admin, ephemeral_sec, parent_jid; left_at = null; updated_at = now()).
//     - members: upsert every participant (alt_jid, admin, left_at = null); members of that group no longer listed get left_at = now().
//     - reconcile: groups of this session that are NOT in the list and have left_at null get left_at = now(); `left` counts them.
//   applyGroupUpdate(db, accountId, sessionId, g: Partial<GroupInfo> & { jid: string }): Promise<void>
//     - updates only the fields present (subject, announce, ephemeralSec, size, agentIsAdmin, parentJid); inserts the group
//       with defaults if it is not stored yet; participants, when present, are handled as in saveGroups.
//   getGroup(db, sessionId, jid): Promise<{ info: GroupInfo; left: boolean } | null>
//     - participants: current members only (left_at null), ordered by member_jid.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { withTenant } from '@mr-agent/db';
import type { GroupInfo } from '@mr-agent/shared';
import { recordIdentity, personIdFor, canonicalChatJid } from '../src/identity';
import { saveGroups, applyGroupUpdate, getGroup } from '../src/groups-store';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
const t = <T>(fn: (c: import('pg').PoolClient) => Promise<T>) => withTenant(db.app, A.accountId, fn);
const PN = '971501234567@s.whatsapp.net';
const LID = '123456789@lid';

beforeAll(async () => { db = await createTestDb(); A = await seedAccount(db, 'A'); B = await seedAccount(db, 'B'); }, 60_000);
afterAll(async () => { await db?.drop(); });

describe('identity', () => {
  it('one person for a LID and its phone id', async () => {
    const p1 = await t(c => recordIdentity(c, A.accountId, A.sessionId, { jid: LID, name: 'Sara' }));
    const p2 = await t(c => recordIdentity(c, A.accountId, A.sessionId, { jid: PN, altJid: LID }));
    expect(p1).toBeTruthy();
    expect(p2).toBe(p1);
    expect(await t(c => personIdFor(c, A.sessionId, PN))).toBe(p1);
    const kinds = await t(c => c.query('SELECT kind FROM person_identities WHERE person_id = $1 ORDER BY kind', [p1]));
    expect(kinds.rows.map(r => r.kind)).toEqual(['lid', 'pn']);
    const name = await t(c => c.query('SELECT name FROM persons WHERE id = $1', [p1]));
    expect(name.rows[0].name).toBe('Sara');
  });

  it('merges two persons when a mapping links them', async () => {
    const a = await t(c => recordIdentity(c, A.accountId, A.sessionId, { jid: '555@lid' }));
    const b = await t(c => recordIdentity(c, A.accountId, A.sessionId, { jid: '971509999999@s.whatsapp.net', name: 'Omar' }));
    expect(a).not.toBe(b);
    const m = await t(c => recordIdentity(c, A.accountId, A.sessionId, { jid: '555@lid', altJid: '971509999999@s.whatsapp.net' }));
    expect(m).toBe(a);
    expect(await t(c => personIdFor(c, A.sessionId, '971509999999@s.whatsapp.net'))).toBe(a);
    const gone = await t(c => c.query('SELECT count(*)::int n FROM persons WHERE id = $1', [b]));
    expect(gone.rows[0].n).toBe(0);
    const name = await t(c => c.query('SELECT name FROM persons WHERE id = $1', [a]));
    expect(name.rows[0].name).toBe('Omar');
  });

  it('ignores group jids and keeps tenants apart', async () => {
    expect(await t(c => recordIdentity(c, A.accountId, A.sessionId, { jid: '1203@g.us' }))).toBeNull();
    const other = await withTenant(db.app, B.accountId, c => personIdFor(c, A.sessionId, PN));
    expect(other).toBeNull();
  });

  it('canonical chat jid prefers an existing chat under either id', async () => {
    expect(await t(c => canonicalChatJid(c, A.sessionId, LID, PN))).toBe(LID);
    await t(c => c.query("INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, $3, 'dm')", [A.accountId, A.sessionId, PN]));
    expect(await t(c => canonicalChatJid(c, A.sessionId, LID, PN))).toBe(PN);
    expect(await t(c => canonicalChatJid(c, A.sessionId, PN, LID))).toBe(PN);
    expect(await t(c => canonicalChatJid(c, A.sessionId, LID, null))).toBe(LID);
  });
});

const g = (jid: string, over: Partial<GroupInfo> = {}): GroupInfo => ({
  jid, subject: 'Marina listings', size: 3, announce: false, agentIsAdmin: false, ephemeralSec: null, parentJid: null,
  participants: [
    { jid: '1@lid', altJid: '971500000001@s.whatsapp.net', admin: 'superadmin' },
    { jid: '2@lid', altJid: null, admin: null },
    { jid: '3@lid', altJid: null, admin: null },
  ], ...over,
});

describe('groups store', () => {
  it('saves groups and members, marks removed members and groups as left', async () => {
    expect(await t(c => saveGroups(c, A.accountId, A.sessionId, [g('10@g.us'), g('11@g.us')], { reconcile: false })))
      .toEqual({ upserted: 2, left: 0 });
    const got = await t(c => getGroup(c, A.sessionId, '10@g.us'));
    expect(got?.left).toBe(false);
    expect(got?.info).toMatchObject({ jid: '10@g.us', subject: 'Marina listings', size: 3, announce: false });
    expect(got?.info.participants.map(p => p.jid)).toEqual(['1@lid', '2@lid', '3@lid']);
    expect(got?.info.participants[0]).toEqual({ jid: '1@lid', altJid: '971500000001@s.whatsapp.net', admin: 'superadmin' });

    const fewer = g('10@g.us', { size: 2, participants: g('x').participants.slice(0, 2) });
    expect(await t(c => saveGroups(c, A.accountId, A.sessionId, [fewer], { reconcile: true }))).toEqual({ upserted: 1, left: 1 });
    expect((await t(c => getGroup(c, A.sessionId, '10@g.us')))?.info.participants.length).toBe(2);
    expect((await t(c => getGroup(c, A.sessionId, '11@g.us')))?.left).toBe(true);
    const left = await t(c => c.query("SELECT left_at FROM group_members WHERE member_jid = '3@lid' AND group_jid = '10@g.us'"));
    expect(left.rows[0].left_at).not.toBeNull();

    await t(c => saveGroups(c, A.accountId, A.sessionId, [g('11@g.us')], { reconcile: false }));
    expect((await t(c => getGroup(c, A.sessionId, '11@g.us')))?.left).toBe(false);
  });

  it('applies partial updates and inserts unknown groups', async () => {
    await t(c => applyGroupUpdate(c, A.accountId, A.sessionId, { jid: '10@g.us', announce: true, subject: 'Renamed' }));
    const u = await t(c => getGroup(c, A.sessionId, '10@g.us'));
    expect(u?.info).toMatchObject({ subject: 'Renamed', announce: true, size: 2 });
    expect(u?.info.participants.length).toBe(2);
    await t(c => applyGroupUpdate(c, A.accountId, A.sessionId, { jid: '12@g.us' }));
    const n = await t(c => getGroup(c, A.sessionId, '12@g.us'));
    expect(n?.info).toMatchObject({ jid: '12@g.us', announce: false, participants: [] });
    expect(await t(c => getGroup(c, A.sessionId, 'nope@g.us'))).toBeNull();
    expect(await withTenant(db.app, B.accountId, c => getGroup(c, A.sessionId, '10@g.us'))).toBeNull();
  });
});
