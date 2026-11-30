// DB tests for collectStyleSamples (packages/importer/src/style-source.ts): the brain-facing
// style-sample source. style_samples belongs to S3, so this function only READS.
//
// Covering every source rule: only the agent's own messages (from_me), only type 'text', not
// deleted, source live/history/export only (never outbox), chats with privacy 'normal' only
// (never 'private' or 'ai_off'), app-sent rows excluded (sent_by_us or source 'outbox'),
// export_rows only from_me + kind 'text' + status 'gap' and only when not already in messages;
// newest 2000 candidates; texts masked; limit / perChatMax / language / sessionId options;
// clients' messages and another account's messages never appear; no style_samples table written.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { createTestDb, seedAccount, type TestDb } from '../../db/test/helpers';
import { withTenant } from '@mr-agent/db';
import { collectStyleSamples } from '../src/index';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };

interface Msg {
  ts: string;
  fromMe?: boolean;
  type?: string;
  text?: string | null;
  source?: 'live' | 'history' | 'export' | 'outbox';
  status?: 'received' | 'deleted';
  sentByUs?: boolean;
  sessionId?: string;
}

async function seedChat(opts: {
  accountId: string;
  sessionId?: string;
  jid: string;
  privacy?: 'normal' | 'private' | 'ai_off';
  kind?: 'dm' | 'group';
  messages?: Msg[];
}): Promise<string> {
  return withTenant(db.app, opts.accountId, async (c: PoolClient) => {
    const chat = await c.query<{ id: string }>(
      `INSERT INTO chats (account_id, session_id, jid, kind, privacy)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [opts.accountId, opts.sessionId ?? (opts.accountId === A.accountId ? A.sessionId : B.sessionId),
        opts.jid, opts.kind ?? 'dm', opts.privacy ?? 'normal'],
    );
    const chatId = chat.rows[0].id;
    const ids: string[] = [];
    for (const m of opts.messages ?? []) {
      const ins = await c.query<{ id: string }>(
        `INSERT INTO messages (account_id, session_id, chat_id, wa_message_id, from_me, sent_by_us,
           source, type, text, status, wa_ts)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [
          opts.accountId,
          m.sessionId ?? opts.sessionId ?? (opts.accountId === A.accountId ? A.sessionId : B.sessionId),
          chatId, `waid-${Math.random().toString(36).slice(2)}`, m.fromMe ?? true, m.sentByUs ?? false,
          m.source ?? 'live', m.type ?? 'text', m.text ?? null, m.status ?? 'received', new Date(m.ts),
        ],
      );
      ids.push(ins.rows[0].id);
    }
    messageIds.set(chatId, ids);
    return chatId;
  });
}

// What seedChat inserted, in order (for "were these rows never sampled" checks).
const messageIds = new Map<string, string[]>();

/** One export plus one export_rows row (masked text, as the importer stores it). */
async function seedGapRow(opts: {
  accountId: string;
  sessionId?: string;
  chatId: string;
  text: string;
  fromMe?: boolean;
  kind?: 'text' | 'media' | 'system' | 'deleted';
  status?: 'gap' | 'live_dup' | 'dup' | 'imported' | 'rejected' | 'skipped';
  ts: string;
}): Promise<string> {
  const sessionId = opts.sessionId ?? (opts.accountId === A.accountId ? A.sessionId : B.sessionId);
  return withTenant(db.app, opts.accountId, async (c: PoolClient) => {
    const ex = await c.query<{ id: string }>(
      `INSERT INTO exports (account_id, session_id, file_name, file_sha256)
       VALUES ($1, $2, 'chat.txt', $3) RETURNING id`,
      [opts.accountId, sessionId, Math.random().toString(36).slice(2).padEnd(40, '0')],
    );
    const r = await c.query<{ id: string }>(
      `INSERT INTO export_rows (account_id, export_id, chat_id, idx, wa_ts, from_me, kind,
         text_masked, fingerprint, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'fp', $9) RETURNING id`,
      [
        opts.accountId, ex.rows[0].id, opts.chatId, 0, new Date(opts.ts), opts.fromMe ?? true,
        opts.kind ?? 'text', opts.text, opts.status ?? 'gap',
      ],
    );
    return r.rows[0].id;
  });
}

const texts = (samples: { text: string }[]): string[] => samples.map((s) => s.text);

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
}, 60_000);

afterAll(async () => {
  await db?.drop();
});

// One shared account per file, and every test reads what the earlier ones seeded: run them in order.
describe.sequential('collectStyleSamples', () => {
  it('returns the agent\'s own masked text messages, newest first, with ids and source', async () => {
    const chatId = await seedChat({
      accountId: A.accountId, jid: '971500000001@s.whatsapp.net',
      messages: [
        { ts: '2026-11-01T10:00:00Z', text: 'Good morning, the villa viewing is at 4pm.' },
        { ts: '2026-11-02T10:00:00Z', text: 'Call me on 0501234567 or +971 50 987 6543 please', source: 'history' },
        { ts: '2026-11-03T10:00:00Z', text: 'The Marina apartment is still available.', source: 'export' },
      ],
    });
    const samples = await collectStyleSamples(db.app, A.accountId);
    expect(texts(samples)).toEqual([
      'The Marina apartment is still available.',
      'Call me on [PHONE_1] or [PHONE_2] please',
      'Good morning, the villa viewing is at 4pm.',
    ]);
    expect(samples.every((s) => s.chatId === chatId)).toBe(true);
    expect(samples.map((s) => s.source)).toEqual(['export', 'history', 'live']);
    expect(samples.every((s) => typeof s.messageId === 'string')).toBe(true);
    // No raw phone number reached a sample.
    expect(samples.some((s) => s.text.includes('0501234567') || s.text.includes('987'))).toBe(false);
  });

  it('never returns a client\'s messages (from_me = false)', async () => {
    const chatId = await seedChat({
      accountId: A.accountId, jid: '971500000002@s.whatsapp.net',
      messages: [
        { ts: '2026-11-05T10:00:00Z', fromMe: false, text: 'Client asks about the penthouse price' },
        { ts: '2026-11-05T11:00:00Z', text: 'Yes, the penthouse is available this week.' },
      ],
    });
    const samples = (await collectStyleSamples(db.app, A.accountId)).filter((s) => s.chatId === chatId);
    expect(texts(samples)).toEqual(['Yes, the penthouse is available this week.']);
    expect(texts(samples).some((t) => t.includes('Client asks'))).toBe(false);
  });

  it('never returns another account\'s messages', async () => {
    await seedChat({
      accountId: B.accountId, jid: '971500000009@s.whatsapp.net',
      messages: [{ ts: '2026-11-20T10:00:00Z', text: 'Secret other-account line about a plot.' }],
    });
    const forA = texts(await collectStyleSamples(db.app, A.accountId));
    const forB = texts(await collectStyleSamples(db.app, B.accountId));
    expect(forA.some((t) => t.includes('Secret other-account'))).toBe(false);
    expect(forB).toEqual(['Secret other-account line about a plot.']);
    // Ids of B are never handed to A.
    const bSamples = await collectStyleSamples(db.app, B.accountId);
    const aSamples = await collectStyleSamples(db.app, A.accountId);
    expect(aSamples.some((s) => bSamples.some((b) => b.messageId === s.messageId))).toBe(false);
  });

  it('drops private and ai_off chats', async () => {
    const privateId = await seedChat({
      accountId: A.accountId, jid: '971500000003@s.whatsapp.net', privacy: 'private',
      messages: [{ ts: '2026-11-06T10:00:00Z', text: 'Private line that must never be sampled.' }],
    });
    const aiOffId = await seedChat({
      accountId: A.accountId, jid: '971500000004@s.whatsapp.net', privacy: 'ai_off',
      messages: [{ ts: '2026-11-06T11:00:00Z', text: 'AI-off line that must never be sampled.' }],
    });
    const samples = await collectStyleSamples(db.app, A.accountId);
    expect(samples.some((s) => s.chatId === privateId || s.chatId === aiOffId)).toBe(false);
    expect(texts(samples).some((t) => t.startsWith('Private line') || t.startsWith('AI-off line'))).toBe(false);
  });

  it('excludes app-sent messages (sent_by_us and source outbox)', async () => {
    const chatId = await seedChat({
      accountId: A.accountId, jid: '971500000005@s.whatsapp.net',
      messages: [
        { ts: '2026-11-07T10:00:00Z', sentByUs: true, text: 'Auto-sent by the app, not the agent.' },
        { ts: '2026-11-07T11:00:00Z', source: 'outbox', text: 'Queued by the outbox, not a sample.' },
        { ts: '2026-11-07T12:00:00Z', text: 'Typed by the agent on the linked phone.' },
      ],
    });
    const samples = await collectStyleSamples(db.app, A.accountId);
    const own = samples.filter((s) => s.chatId === chatId);
    expect(texts(own)).toEqual(['Typed by the agent on the linked phone.']);
  });

  it('drops deleted and non-text messages', async () => {
    const chatId = await seedChat({
      accountId: A.accountId, jid: '971500000006@s.whatsapp.net',
      messages: [
        { ts: '2026-11-08T10:00:00Z', status: 'deleted', text: 'A deleted line that must not appear.' },
        { ts: '2026-11-08T11:00:00Z', type: 'image', text: 'image caption that is not type text' },
        { ts: '2026-11-08T12:00:00Z', text: null },
        { ts: '2026-11-08T13:00:00Z', text: 'A plain text line that is kept.' },
      ],
    });
    const own = (await collectStyleSamples(db.app, A.accountId)).filter((s) => s.chatId === chatId);
    expect(texts(own)).toEqual(['A plain text line that is kept.']);
  });

  it('drops unusable texts through pickStyleSamples (placeholders, too short, no letters, URL only)', async () => {
    const chatId = await seedChat({
      accountId: A.accountId, jid: '971500000007@s.whatsapp.net',
      messages: [
        { ts: '2026-11-09T10:00:00Z', text: '<Media omitted>' },
        { ts: '2026-11-09T11:00:00Z', text: 'ok' },
        { ts: '2026-11-09T12:00:00Z', text: '👍👍👍👍👍👍👍👍' },
        { ts: '2026-11-09T13:00:00Z', text: 'https://example.com/listing/123' },
        { ts: '2026-11-09T14:00:00Z', text: 'This message was deleted' },
        { ts: '2026-11-09T15:00:00Z', text: 'Sure, I will send you the floor plan today.' },
      ],
    });
    const own = (await collectStyleSamples(db.app, A.accountId)).filter((s) => s.chatId === chatId);
    expect(texts(own)).toEqual(['Sure, I will send you the floor plan today.']);
  });

  it('includes export gap rows that are not in messages, and only those', async () => {
    const chatId = await seedChat({
      accountId: A.accountId, jid: '971500000010@s.whatsapp.net',
      messages: [
        { ts: '2026-10-01T10:00:00Z', source: 'export', text: 'Already imported from the export.' },
      ],
    });
    const ids = messageIds.get(chatId) ?? [];
    const msgId = ids[0];
    const gap = await seedGapRow({
      accountId: A.accountId, chatId, ts: '2026-10-02T10:00:00Z',
      text: 'A gap line the agent never synced live.',
    });
    await seedGapRow({
      accountId: A.accountId, chatId, ts: '2026-10-03T10:00:00Z', fromMe: false,
      text: 'A client gap line that is not mine.',
    });
    await seedGapRow({
      accountId: A.accountId, chatId, ts: '2026-10-04T10:00:00Z', kind: 'media',
      text: 'A media row that is not plain text.',
    });
    await seedGapRow({
      accountId: A.accountId, chatId, ts: '2026-10-05T10:00:00Z', status: 'rejected',
      text: 'A rejected gap line the agent declined.',
    });
    await seedGapRow({
      accountId: A.accountId, chatId, ts: '2026-10-06T10:00:00Z', status: 'live_dup',
      text: 'A live duplicate line of something in messages.',
    });
    // Explicitly already represented in messages: the same text, up to case and outer spaces, is
    // already a message of this account, so this gap must not become a second sample.
    await seedGapRow({
      accountId: A.accountId, chatId, ts: '2026-10-07T10:00:00Z',
      text: 'Already imported from the export.',
    });
    const privateChatId = await seedChat({
      accountId: A.accountId, jid: '971500000011@s.whatsapp.net', privacy: 'private',
    });
    await seedGapRow({
      accountId: A.accountId, chatId: privateChatId, ts: '2026-10-08T10:00:00Z',
      text: 'A gap line inside a private chat.',
    });

    const samples = await collectStyleSamples(db.app, A.accountId);
    const gapSamples = samples.filter(
      (s) => s.chatId === chatId && s.messageId !== undefined && !ids.includes(s.messageId));
    expect(gapSamples.map((s) => s.messageId)).toEqual([gap]);
    expect(texts(gapSamples)).toEqual(['A gap line the agent never synced live.']);
    expect(gapSamples[0].messageId).toBe(gap);
    expect(texts(samples).some((t) => t.startsWith('A client gap') || t.startsWith('A media row'))).toBe(false);
    expect(texts(samples).some((t) => t.startsWith('A rejected') || t.startsWith('A live duplicate'))).toBe(false);
    expect(texts(samples).some((t) => t.startsWith('A gap line inside'))).toBe(false);
    expect(texts(samples)).toContain('Already imported from the export.');
    expect(texts(samples).filter((t) => t === 'Already imported from the export.')).toHaveLength(1);
    // ...but the message row holding that text is sampled (and labelled with its own id).
    expect(samples.filter((s) => s.messageId === msgId).map((s) => s.text)).toEqual(['Already imported from the export.']);
  });

  it('keeps gap rows of another account out of this account\'s samples', async () => {
    const bChat = await seedChat({ accountId: B.accountId, jid: '971500000012@s.whatsapp.net' });
    await seedGapRow({
      accountId: B.accountId, chatId: bChat, ts: '2026-11-25T10:00:00Z',
      text: 'Gap line of the other account only.',
    });
    expect(texts(await collectStyleSamples(db.app, A.accountId))).not.toContain('Gap line of the other account only.');
    expect(texts(await collectStyleSamples(db.app, B.accountId))).toContain('Gap line of the other account only.');
  });

  it('honours limit, perChatMax and language', async () => {
    const big = await seedChat({
      accountId: A.accountId, jid: '971500000013@s.whatsapp.net',
      messages: [1, 2, 3, 4, 5, 6, 7].map((i) => ({
        ts: `2026-10-10T0${i}:00:00Z`,
        text: `Busy chat agent line number ${i} with enough letters.`,
      })),
    });
    const other = await seedChat({
      accountId: A.accountId, jid: '971500000014@s.whatsapp.net',
      messages: [
        { ts: '2026-10-11T10:00:00Z', text: 'مرحبا، الشقة متاحة للمعاينة غدا' },
        { ts: '2026-10-11T11:00:00Z', text: 'Quiet chat agent line with enough letters.' },
      ],
    });

    const capped = await collectStyleSamples(db.app, A.accountId, { perChatMax: 2, limit: 100 });
    expect(capped.filter((s) => s.chatId === big)).toHaveLength(2);
    expect(capped.filter((s) => s.chatId === other)).toHaveLength(2);

    const limited = await collectStyleSamples(db.app, A.accountId, { limit: 3 });
    expect(limited).toHaveLength(3);
    // Round-robin: the newest chats are served first, so the busy chat cannot fill the list.
    expect(new Set(limited.map((s) => s.chatId)).size).toBeGreaterThan(1);

    const arabic = await collectStyleSamples(db.app, A.accountId, { language: 'ar' });
    expect(texts(arabic)).toEqual(['مرحبا، الشقة متاحة للمعاينة غدا']);
    expect(arabic.every((s) => s.language === 'ar')).toBe(true);

    expect(await collectStyleSamples(db.app, A.accountId, { limit: 0 })).toEqual([]);
  });

  it('limits to the given session', async () => {
    const c = await withTenant(db.app, A.accountId, (cl) =>
      cl.query<{ id: string }>(
        `INSERT INTO wa_sessions (account_id, state, privacy_done) VALUES ($1, 'connected', true) RETURNING id`,
        [A.accountId],
      ),
    );
    const second = c.rows[0].id;
    const newChat = await seedChat({
      accountId: A.accountId, sessionId: second, jid: '971500000015@s.whatsapp.net',
      messages: [{ ts: '2026-11-28T10:00:00Z', text: 'A line from the second linked number.' }],
    });
    expect(texts(await collectStyleSamples(db.app, A.accountId))).toContain('A line from the second linked number.');
    const onlyNew = await collectStyleSamples(db.app, A.accountId, { sessionId: second });
    expect(texts(onlyNew)).toEqual(['A line from the second linked number.']);
    expect(onlyNew[0].chatId).toBe(newChat);
  });

  it('reads only the newest 2000 candidates', async () => {
    const chatId = await seedChat({
      accountId: A.accountId, jid: '971500000016@s.whatsapp.net',
      messages: Array.from({ length: 2001 }, (_, i) => ({
        // Newest first in time; only the oldest one falls outside the newest 2000.
        ts: new Date(Date.UTC(2027, 0, 1) + i * 60_000).toISOString(),
        text: i === 0 ? 'Oldest candidate outside the window.' : `Bulk agent line ${i}.`,
      })),
    });
    const samples = await collectStyleSamples(db.app, A.accountId, { limit: 5000, perChatMax: 5000 });
    expect(samples.some((s) => s.text === 'Oldest candidate outside the window.')).toBe(false);
    // The window is genuine: the newest 2000 messages are all there, the 2001st is not.
    expect(samples.filter((s) => s.chatId === chatId)).toHaveLength(2000);
    expect(samples.some((s) => s.text === 'Bulk agent line 1.')).toBe(true);
    expect(samples.some((s) => s.text === 'Bulk agent line 2.')).toBe(true);
  }, 60_000);

  it('writes nothing (style_samples belongs to S3)', async () => {
    // style_samples belongs to S3 (it owns its columns and forced RLS). The table may or may not
    // exist here; either way collectStyleSamples must only READ. Count rows as the table owner,
    // which bypasses forced RLS, so a row written through any path would be seen.
    await db.owner.query(
      `CREATE TABLE IF NOT EXISTS style_samples (
         id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
         account_id uuid NOT NULL REFERENCES accounts(id),
         created_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    await db.owner.query('GRANT SELECT, INSERT ON style_samples TO app_user');
    // Forced RLS on the owner as well: rows are only visible with app.account_id set (or to a superuser).
    await db.owner.query('ALTER TABLE style_samples ENABLE ROW LEVEL SECURITY');
    await db.owner.query('ALTER TABLE style_samples FORCE ROW LEVEL SECURITY');
    await db.owner.query(
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'style_samples') THEN
           CREATE POLICY style_samples_tenant ON style_samples
             USING (account_id = current_setting('app.account_id', true)::uuid)
             WITH CHECK (account_id = current_setting('app.account_id', true)::uuid);
         END IF;
       END $$`,
    );
    // Count every row of the table: a superuser owner sees rows even under forced RLS.
    const count = async (): Promise<number> => {
      const r = await db.owner.query<{ n: number }>('SELECT count(*)::int n FROM style_samples');
      return r.rows[0].n;
    };
    // Also count withTenant as an app user, which only ever sees rows of the account it is given.
    const countTenant = async (accountId: string): Promise<number> =>
      withTenant(db.app, accountId, async (c) => {
        const r = await c.query<{ n: number }>('SELECT count(*)::int n FROM style_samples');
        return Number(r.rows[0].n);
      });
    const beforeSamples = await count();
    const beforeTenant = await countTenant(A.accountId);
    await collectStyleSamples(db.app, A.accountId);
    expect(await count()).toBe(beforeSamples);
    expect(await countTenant(A.accountId)).toBe(beforeTenant);
    const msgs = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ n: number }>('SELECT count(*)::int n FROM messages'),
    );
    const before = msgs.rows[0].n;
    await collectStyleSamples(db.app, A.accountId);
    const after = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ n: number }>('SELECT count(*)::int n FROM messages'),
    );
    expect(after.rows[0].n).toBe(before);
  });
});
