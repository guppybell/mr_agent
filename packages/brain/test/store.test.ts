// Contract tests (lead-written) for src/store.ts. Real Postgres (docker compose), fresh database per file,
// queried as app_user inside withTenant (RLS applies).
//
// listingFactsSource(db, query, limit): FactRow[]
//   [] when table public.listing_facts does not exist (S4 owns it; check with to_regclass). Otherwise
//   SELECT id::text, text, as_of, valid_until, privacy_level FROM listing_facts (S4 migration 400: `text` is the
//   passage; as_of is a date), newest as_of first, at most `limit` rows; privacy 'private' when privacy_level is
//   S4's private tier 'internal', else 'public'. `query` is unused for now.
// groupsTableSource(db, chatId): { memberCount, largeGroupConfirmed } | null
//   null unless table public.groups exists with columns jid and size (check information_schema.columns); then the
//   row whose jid equals the chat's jid: memberCount = size, largeGroupConfirmed = autopilot_large_confirmed column
//   if that column exists, else false. null when no row.
// loadDraftContext(db, chatId, triggerMessageId, now, opts): DraftContext | null
//   null when the chat or the trigger message (in that chat) is not visible. Otherwise:
//   accountId/sessionId from the chat; agentPhone = wa_sessions.phone with non-digits removed (null if none);
//   chat fields from chats; killSwitch = wa_sessions.kill_switch;
//   trigger = the message; history = up to historyLimit (default 30) messages of the chat ordered by
//   coalesce(wa_ts, created_at), created_at, id — the ones up to and including the trigger, oldest first;
//   HistoryMessage.at = coalesce(wa_ts, created_at);
//   styleSamples: up to 30 rows of style_samples (weight desc, created_at asc);
//   facts: (opts.facts ?? listingFactsSource)(db, trigger.text ?? '', opts.factLimit ?? 20);
//   lastHumanAgentAt: latest coalesce(wa_ts, created_at) of messages in the chat with from_me AND NOT sent_by_us;
//   lastHoldingAt: max(last_holding_at) over autopilot_counters for the chat;
//   group: null for a DM. For a group: info = (opts.groupInfo ?? groupsTableSource)(db, chatId); when null,
//     memberCount = Number.MAX_SAFE_INTEGER and largeGroupConfirmed = false (unknown size is treated as large);
//     senderRepliesLastHour = drafts in this chat with verdict 'auto_sent', created_at > now - 1 h, whose trigger
//     message has the same sender_jid as the current trigger; groupRepliesToday = autopilot_replies of the
//     counters row for the Dubai day of `now` (UTC+4 date), 0 if none; lastGroupReplyAt = max(last_autopilot_at).
// insertDraft(db, d): { id, created }  INSERT ... ON CONFLICT (account_id, message_id) DO NOTHING; when the row
//   exists return its id with created false. gate_passed = d.gate.passed; gate_result = d.gate as jsonb.
// loadDraftByMessage(db, messageId): DraftResult | null  rebuilt from the drafts row: draftId, needed, text,
//   factsUsed, model, latencyMs, tags, gate.
// markOlderDraftsOutOfDate(db, chatId, keepMessageId): number  verdict 'pending' or 'held' -> 'out_of_date'
//   (decided_at = now()) for the chat's drafts of other messages; returns the count.
// setDraftSend(db, draftId, { sentMessageId?, holdingMessageId? })  sets the given columns only.
// insertPromise(db, p): { id, created }  ON CONFLICT (account_id, trigger_message_id) DO NOTHING, like insertDraft.
// bumpCounters(db, accountId, chatId, now, kind)  upsert the (chat_id, Dubai day) row: +1 autopilot_replies and
//   last_autopilot_at = now, or +1 holding_replies and last_holding_at = now.
// setDisclosureSent(db, chatId)  chats.disclosure_sent = true.
// pauseAutopilot(db, chatId, until)  chats.autopilot_paused_until = greatest(existing, until) (never shortens).
// addStyleSamples(db, accountId, samples): number  inserts trimmed non-empty texts, ON CONFLICT (account_id, text)
//   DO NOTHING, source default 'history'; returns the number inserted.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, seedAccount, type TestDb } from '../../db/test/helpers';
import { withTenant } from '@mr-agent/db';
import {
  loadDraftContext, insertDraft, loadDraftByMessage, markOlderDraftsOutOfDate, setDraftSend, insertPromise,
  bumpCounters, setDisclosureSent, pauseAutopilot, addStyleSamples, listingFactsSource, groupsTableSource,
} from '../src/store';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
let dm: string, grp: string;
const now = new Date('2026-12-01T10:00:00Z');
const t = (min: number) => new Date(now.getTime() + min * 60_000);
const ids: Record<string, string> = {};
const gate = { passed: false, reasons: ['money'] as const } as any;

async function addMsg(a: { accountId: string; sessionId: string }, chatId: string, key: string, o: { fromMe?: boolean; sentByUs?: boolean; sender?: string; text: string | null; at: Date }) {
  const r = await withTenant(db.app, a.accountId, c => c.query(
    `INSERT INTO messages (account_id, session_id, chat_id, wa_message_id, from_me, sent_by_us, sender_jid, source, type, text, wa_ts)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'live','text',$8,$9) RETURNING id`,
    [a.accountId, a.sessionId, chatId, 'wa-' + key, o.fromMe ?? false, o.sentByUs ?? false, o.sender ?? null, o.text, o.at]));
  ids[key] = r.rows[0].id;
}

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
  await withTenant(db.app, A.accountId, async c => {
    dm = (await c.query(`INSERT INTO chats (account_id, session_id, jid, kind, reply_mode) VALUES ($1,$2,'971501111111@s.whatsapp.net','dm','autopilot') RETURNING id`, [A.accountId, A.sessionId])).rows[0].id;
    grp = (await c.query(`INSERT INTO chats (account_id, session_id, jid, kind, reply_mode) VALUES ($1,$2,'120363000000@g.us','group','autopilot') RETURNING id`, [A.accountId, A.sessionId])).rows[0].id;
    await c.query(`UPDATE wa_sessions SET phone = '+971 50 000 0000', kill_switch = 'approve_only'`);
  });
  await addMsg(A, dm, 'c1', { text: 'Hi', at: t(-60) });
  await addMsg(A, dm, 'a1', { fromMe: true, text: 'Hello! (typed on phone)', at: t(-50) });
  await addMsg(A, dm, 'o1', { fromMe: true, sentByUs: true, text: 'Sent by Mr. Agent', at: t(-40) });
  await addMsg(A, dm, 'c2', { text: 'Is it available?', at: t(-1) });
  await addMsg(A, dm, 'c3', { text: 'later message', at: t(5) });
  await addMsg(A, grp, 'g1', { sender: 'x@lid', text: 'first', at: t(-30) });
  await addMsg(A, grp, 'g2', { sender: 'x@lid', text: '@971500000000 price?', at: t(-2) });
  // a fixture listing_facts table with S4's real columns (migration 400) and forced RLS like every table;
  // IF NOT EXISTS so it also works when the real migration has already run
  await db.owner.query(`CREATE EXTENSION IF NOT EXISTS vector;
    CREATE TABLE IF NOT EXISTS library_docs (
      id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id     uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      title          text NOT NULL,
      file_name      text,
      mime           text,
      file_sha256    text,
      s3_key         text,
      status         text NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded', 'parsed', 'indexed', 'failed')),
      privacy_level  text NOT NULL DEFAULT 'normal' CHECK (privacy_level IN ('normal', 'internal')),
      as_of          date NOT NULL DEFAULT current_date,
      valid_until    date,
      pages          int,
      error          text,
      created_at     timestamptz NOT NULL DEFAULT now(),
      indexed_at     timestamptz);
    CREATE TABLE IF NOT EXISTS listing_facts (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id     uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    doc_id         uuid REFERENCES library_docs(id) ON DELETE CASCADE,
    kind           text NOT NULL CHECK (kind IN ('chunk', 'fact')),
    chunk_index    int,
    listing        text,
    field          text CHECK (field IN ('price', 'rent', 'size', 'bedrooms', 'location', 'availability', 'service_charge', 'handover', 'payment_plan')),
    value_text     text,
    value_num      numeric,
    unit           text,
    text           text NOT NULL,
    privacy_level  text NOT NULL DEFAULT 'normal' CHECK (privacy_level IN ('normal', 'internal')),
    as_of          date NOT NULL,
    valid_until    date,
    embedding      vector(1024),
    tsv            tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(listing, '') || ' ' || text)) STORED,
    created_at     timestamptz NOT NULL DEFAULT now(),
    CHECK ((kind = 'fact') = (field IS NOT NULL)));
    CREATE INDEX IF NOT EXISTS listing_facts_doc ON listing_facts (doc_id);
    ALTER TABLE listing_facts ENABLE ROW LEVEL SECURITY;
    ALTER TABLE listing_facts FORCE ROW LEVEL SECURITY;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'listing_facts' AND policyname = 'tenant') THEN
        CREATE POLICY tenant ON listing_facts USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
      END IF;
    END $$;
    GRANT SELECT, INSERT, UPDATE, DELETE ON listing_facts TO app_user;`);
  await withTenant(db.app, A.accountId, c => c.query(`INSERT INTO listing_facts (account_id, kind, text, as_of, privacy_level) VALUES
    ($1, 'chunk', 'Marina 2BR AED 1,200,000', '2026-11-20', 'normal'), ($1, 'chunk', 'Owner abroad', '2025-06-01', 'internal'), ($1, 'chunk', 'Old fact', '2026-01-01', 'normal')`, [A.accountId]));
  await withTenant(db.app, B.accountId, c => c.query(`INSERT INTO listing_facts (account_id, kind, text, as_of) VALUES ($1, 'chunk', 'B secret', '2026-11-01')`, [B.accountId]));
}, 60_000);
afterAll(async () => { await db?.drop(); });

describe('facts and group sources', () => {
  it('reads listing_facts newest first, tenant-scoped', async () => {
    const f = await withTenant(db.app, A.accountId, c => listingFactsSource(c, 'q', 10));
    expect(f.map(x => x.text)).toEqual(['Marina 2BR AED 1,200,000', 'Old fact', 'Owner abroad']);
    expect(f[2].privacy).toBe('private');
    expect(f[0].asOf).toBeInstanceOf(Date);
    expect(typeof f[0].id).toBe('string');
    expect((await withTenant(db.app, A.accountId, c => listingFactsSource(c, 'q', 1))).length).toBe(1);
  });
  it('groups table missing -> null', async () => {
    expect(await withTenant(db.app, A.accountId, c => groupsTableSource(c, grp))).toBeNull();
  });
});

describe('loadDraftContext', () => {
  it('loads a DM context up to the trigger', async () => {
    await withTenant(db.app, A.accountId, c => addStyleSamples(c, A.accountId, [{ language: 'en', text: ' Sure thing! ' }, { language: 'en', text: '' }]));
    const ctx = await withTenant(db.app, A.accountId, c => loadDraftContext(c, dm, ids.c2, now));
    expect(ctx).not.toBeNull();
    expect(ctx!.accountId).toBe(A.accountId);
    expect(ctx!.sessionId).toBe(A.sessionId);
    expect(ctx!.agentPhone).toBe('971500000000');
    expect(ctx!.killSwitch).toBe('approve_only');
    expect(ctx!.chat).toEqual({ id: dm, kind: 'dm', privacy: 'normal', replyMode: 'autopilot', autopilotPausedUntil: null, disclosureSent: false });
    expect(ctx!.trigger.id).toBe(ids.c2);
    expect(ctx!.history.map(h => h.text)).toEqual(['Hi', 'Hello! (typed on phone)', 'Sent by Mr. Agent', 'Is it available?']);
    expect(ctx!.history[2]).toMatchObject({ fromMe: true, sentByUs: true });
    expect(ctx!.lastHumanAgentAt?.toISOString()).toBe(t(-50).toISOString());
    expect(ctx!.styleSamples).toEqual([{ language: 'en', text: 'Sure thing!' }]);
    expect(ctx!.facts.length).toBe(3);
    expect(ctx!.group).toBeNull();
    expect(ctx!.lastHoldingAt).toBeNull();
  });
  it('honours historyLimit and a custom fact source', async () => {
    const ctx = await withTenant(db.app, A.accountId, c => loadDraftContext(c, dm, ids.c2, now, { historyLimit: 2, facts: async () => [] }));
    expect(ctx!.history.map(h => h.text)).toEqual(['Sent by Mr. Agent', 'Is it available?']);
    expect(ctx!.facts).toEqual([]);
  });
  it('another tenant sees nothing', async () => {
    expect(await withTenant(db.app, B.accountId, c => loadDraftContext(c, dm, ids.c2, now))).toBeNull();
    expect(await withTenant(db.app, A.accountId, c => loadDraftContext(c, grp, ids.c2, now))).toBeNull(); // wrong chat
  });
  it('group context: unknown size is large; counters and sender loop', async () => {
    const d = await withTenant(db.app, A.accountId, c => insertDraft(c, {
      accountId: A.accountId, chatId: grp, messageId: ids.g1, needed: true, text: 'x', factsUsed: [], model: 'm', latencyMs: 1,
      tags: {}, gate: { passed: true, reasons: [] }, verdict: 'auto_sent' }));
    expect(d.created).toBe(true);
    await withTenant(db.app, A.accountId, c => bumpCounters(c, A.accountId, grp, t(-29), 'autopilot'));
    const ctx = await withTenant(db.app, A.accountId, c => loadDraftContext(c, grp, ids.g2, now));
    expect(ctx!.group).toEqual({ memberCount: Number.MAX_SAFE_INTEGER, largeGroupConfirmed: false, senderRepliesLastHour: 1, groupRepliesToday: 1, lastGroupReplyAt: t(-29) });
    const ctx2 = await withTenant(db.app, A.accountId, c => loadDraftContext(c, grp, ids.g2, now, { groupInfo: async () => ({ memberCount: 40, largeGroupConfirmed: true }) }));
    expect(ctx2!.group!.memberCount).toBe(40);
    expect(ctx2!.group!.largeGroupConfirmed).toBe(true);
  });
});

describe('writes', () => {
  it('insertDraft is idempotent and loadDraftByMessage rebuilds the result', async () => {
    const d = { accountId: A.accountId, chatId: dm, messageId: ids.c2, needed: true, text: 'Yes!', factsUsed: ['f1'], model: 'claude-sonnet-5-5', latencyMs: 900,
      tags: { intent: 'availability', language: 'en' as const }, gate, verdict: 'held' as const };
    const first = await withTenant(db.app, A.accountId, c => insertDraft(c, d));
    const again = await withTenant(db.app, A.accountId, c => insertDraft(c, { ...d, text: 'other' }));
    expect(first.created).toBe(true);
    expect(again).toEqual({ id: first.id, created: false });
    const r = await withTenant(db.app, A.accountId, c => loadDraftByMessage(c, ids.c2));
    expect(r).toEqual({ draftId: first.id, needed: true, text: 'Yes!', factsUsed: ['f1'], model: 'claude-sonnet-5-5', latencyMs: 900, tags: d.tags, gate });
    expect(await withTenant(db.app, A.accountId, c => loadDraftByMessage(c, ids.c1))).toBeNull();
    const row = await withTenant(db.app, A.accountId, c => c.query('SELECT gate_passed, verdict FROM drafts WHERE id = $1', [first.id]));
    expect(row.rows[0]).toEqual({ gate_passed: false, verdict: 'held' });
  });
  it('marks older drafts out of date and records sends', async () => {
    const n = await withTenant(db.app, A.accountId, c => markOlderDraftsOutOfDate(c, dm, ids.c3));
    expect(n).toBe(1);
    const r = await withTenant(db.app, A.accountId, c => c.query('SELECT id, verdict, decided_at FROM drafts WHERE message_id = $1', [ids.c2]));
    expect(r.rows[0].verdict).toBe('out_of_date');
    expect(r.rows[0].decided_at).not.toBeNull();
    await withTenant(db.app, A.accountId, c => setDraftSend(c, r.rows[0].id, { holdingMessageId: ids.o1 }));
    const s = await withTenant(db.app, A.accountId, c => c.query('SELECT sent_message_id, holding_message_id FROM drafts WHERE id = $1', [r.rows[0].id]));
    expect(s.rows[0]).toEqual({ sent_message_id: null, holding_message_id: ids.o1 });
  });
  it('promises are idempotent per trigger', async () => {
    const draftId = (await withTenant(db.app, A.accountId, c => c.query('SELECT id FROM drafts WHERE message_id = $1', [ids.c2]))).rows[0].id;
    const p = { accountId: A.accountId, chatId: dm, draftId, triggerMessageId: ids.c2, what: 'Client is waiting on: money', holdingMessageId: ids.o1, dueAt: t(60) };
    const a = await withTenant(db.app, A.accountId, c => insertPromise(c, p));
    const b = await withTenant(db.app, A.accountId, c => insertPromise(c, p));
    expect(a.created).toBe(true);
    expect(b).toEqual({ id: a.id, created: false });
  });
  it('counters per Dubai day, holding time feeds the context', async () => {
    await withTenant(db.app, A.accountId, c => bumpCounters(c, A.accountId, dm, t(-5), 'holding'));
    await withTenant(db.app, A.accountId, c => bumpCounters(c, A.accountId, dm, t(-4), 'holding'));
    // 2026-12-01T20:30Z is already 2026-12-02 in Dubai: a new row
    await withTenant(db.app, A.accountId, c => bumpCounters(c, A.accountId, dm, new Date('2026-12-01T20:30:00Z'), 'autopilot'));
    const rows = await withTenant(db.app, A.accountId, c => c.query(`SELECT to_char(dubai_day, 'YYYY-MM-DD') d, autopilot_replies, holding_replies FROM autopilot_counters WHERE chat_id = $1 ORDER BY dubai_day`, [dm]));
    expect(rows.rows).toEqual([{ d: '2026-12-01', autopilot_replies: 0, holding_replies: 2 }, { d: '2026-12-02', autopilot_replies: 1, holding_replies: 0 }]);
    const ctx = await withTenant(db.app, A.accountId, c => loadDraftContext(c, dm, ids.c2, now));
    expect(ctx!.lastHoldingAt?.toISOString()).toBe(t(-4).toISOString());
  });
  it('disclosure flag and human-wins pause (never shortened)', async () => {
    await withTenant(db.app, A.accountId, c => setDisclosureSent(c, dm));
    await withTenant(db.app, A.accountId, c => pauseAutopilot(c, dm, t(120)));
    await withTenant(db.app, A.accountId, c => pauseAutopilot(c, dm, t(10)));
    const ctx = await withTenant(db.app, A.accountId, c => loadDraftContext(c, dm, ids.c2, now));
    expect(ctx!.chat.disclosureSent).toBe(true);
    expect(ctx!.chat.autopilotPausedUntil?.toISOString()).toBe(t(120).toISOString());
  });
  it('style samples dedupe', async () => {
    const n = await withTenant(db.app, A.accountId, c => addStyleSamples(c, A.accountId, [{ language: 'en', text: 'Sure thing!' }, { language: 'ar', text: 'أبشر', source: 'export' }]));
    expect(n).toBe(1);
  });
});
