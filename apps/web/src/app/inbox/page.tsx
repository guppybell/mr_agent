'use client';
// Inbox (docs/BUILD-PLAN.md section 7): the chat list across all cursor pages. Each row shows the name,
// the last message preview, the time, the unread count, a group marker with the member count, "draft
// ready", the mode marker (format.modeMarker) and "waiting for you" for chats with a held autopilot
// draft. Rows link to /chat/<id>. The list refreshes on live events and the last list is kept in
// localStorage so it can be shown when the API cannot be reached (offline).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import type { ChatSummary } from '@mr-agent/shared';
import type { AutopilotEntry } from '../../lib/extras';
import { getApi, errorText } from '../../lib/client';
import { modeMarker, timeLabel } from '../../lib/format';
import { useLiveEvents, useNow, useSignedIn } from '../../lib/hooks';
import { memoryKV, type KV } from '../../lib/offline-queue';

/** localStorage key for the last list the inbox showed. */
export const INBOX_CACHE_KEY = 'mr-agent.inbox.chats';

/** How many autopilot activity rows are scanned for holds (a guard against a huge log). */
const ACTIVITY_SCAN_LIMIT = 20;
const ACTIVITY_MAX_PAGES = 10;

function browserKV(): KV {
  try { if (typeof window !== 'undefined' && window.localStorage) return window.localStorage; } catch { /* private mode */ }
  return memoryKV();
}

/** The list as stored: chats plus the ids of chats with a held autopilot draft. */
interface CachedList { chats: ChatSummary[]; held: string[] }

function readCache(kv: KV): CachedList | null {
  try {
    const raw = kv.getItem(INBOX_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedList> | null;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.chats)) return null;
    const chats: ChatSummary[] = parsed.chats.filter((c): c is ChatSummary => !!c && typeof c.id === 'string');
    const rawHeld: unknown[] = Array.isArray(parsed.held) ? parsed.held : [];
    const held = rawHeld.filter((id): id is string => typeof id === 'string');
    return { chats, held };
  } catch {
    return null;
  }
}

function writeCache(kv: KV, list: CachedList): void {
  try { kv.setItem(INBOX_CACHE_KEY, JSON.stringify(list)); } catch { /* storage full or blocked: keep in memory */ }
}

/** Chats with a held autopilot draft, newest first. The activity log marks held rows with status 'held'. */
async function loadHeld(api: ReturnType<typeof getApi>): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | null = null;
  let scans = 0;
  // Page<AutopilotEntry> is structurally { items, next }; typed locally so the page compiles on its own.
  for (let pageNo = 0; pageNo < ACTIVITY_MAX_PAGES && scans < ACTIVITY_SCAN_LIMIT; pageNo++) {
    const page: { items: AutopilotEntry[]; next: string | null } = await api.autopilotLog(cursor);
    for (const row of page.items) {
      if (scans >= ACTIVITY_SCAN_LIMIT) break;
      scans++;
      if (row.status === 'held' && !out.includes(row.chatId)) out.push(row.chatId);
    }
    if (!page.next || page.next === cursor) break;
    cursor = page.next;
  }
  return out;
}

/** A chat has a held autopilot draft when the activity log says so, or a pending draft is held (mock: verdict 'held'). */
async function heldFallback(api: ReturnType<typeof getApi>, chats: ChatSummary[]): Promise<string[]> {
  const out: string[] = [];
  await Promise.all(chats.filter(c => c.pendingDraftId).map(async (c) => {
    try {
      const drafts = await api.drafts(c.id);
      if (c.pendingDraftId && drafts.some(d => d.id === c.pendingDraftId && d.verdict === 'held')) out.push(c.id);
    } catch { /* best effort */ }
  }));
  return out;
}

export default function InboxPage() {
  const signedIn = useSignedIn();
  const now = useNow(30_000); // re-render so "Paused" clears when the pause ends and times stay fresh
  const kv = useMemo(() => browserKV(), []);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [held, setHeld] = useState<string[]>([]);
  const [cached, setCached] = useState<CachedList | null>(null); // last list from localStorage (offline fallback)
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const alive = useRef(true);

  const reload = useCallback(async () => {
    const api = getApi();
    setLoading(true);
    try {
      // All cursor pages, in order.
      const all: ChatSummary[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 100; i++) {
        const page = await api.chats(cursor);
        all.push(...page.items);
        if (!page.next || page.next === cursor) break;
        cursor = page.next;
      }
      let heldIds: string[] = [];
      try {
        heldIds = await loadHeld(api);
        if (heldIds.length === 0) heldIds = await heldFallback(api, all);
      } catch { /* the list is still useful without the holds */ }
      if (!alive.current) return;
      setChats(all);
      setHeld(heldIds);
      setError(null);
      writeCache(kv, { chats: all, held: heldIds });
    } catch (e) {
      if (!alive.current) return;
      // Offline (or the API is down): keep showing the last list we stored.
      setError(errorText(e));
      setCached(readCache(kv));
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [kv]);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // Load once signed in, and again on every live event (message.new, chat.updated, draft.ready, ...).
  useEffect(() => { if (signedIn) void reload(); }, [signedIn, reload, tick]);
  useLiveEvents(() => setTick(t => t + 1), signedIn);

  if (!signedIn) return <p>Loading...</p>;

  const offline = error !== null;
  const shown: CachedList = offline && cached ? cached : { chats, held };

  return (
    <section aria-label="Inbox">
      <h1>Inbox</h1>
      {offline && (
        <p role="status">
          Offline: showing the last saved list. ({error})
        </p>
      )}
      {!offline && loading && shown.chats.length === 0 && <p>Loading...</p>}
      {!offline && !loading && shown.chats.length === 0 && <p>No chats yet.</p>}
      <ul>
        {shown.chats.map(c => (
          <InboxRow key={c.id} chat={c} waiting={shown.held.includes(c.id)} now={now} />
        ))}
      </ul>
    </section>
  );
}

function InboxRow({ chat, waiting, now }: { chat: ChatSummary; waiting: boolean; now: number }) {
  const mode = modeMarker(chat, now);
  const time = timeLabel(chat.lastMessageAt, now);
  const name = chat.title ?? '(no name)';
  // Each piece is its own inline element, separated by spaces, so the row reads as plain text.
  return (
    <li data-testid={`chat-${chat.id}`}>
      <Link href={`/chat/${chat.id}`}>
        <span data-testid="chat-name" dir="auto">{name}</span>
        {time && <span data-testid="chat-time"> <time dateTime={chat.lastMessageAt ?? undefined}>{time}</time></span>}
        {chat.lastMessagePreview && <span data-testid="chat-preview" dir="auto">{chat.lastMessagePreview}</span>}
        {chat.unread > 0 && <span data-testid="chat-unread">{chat.unread}</span>}
        {chat.kind === 'group' && (
          <span data-testid="group-marker">group{chat.memberCount !== undefined ? ` · ${chat.memberCount} members` : ''}</span>
        )}
        <span data-testid="mode-marker">{mode}</span>
        {chat.pendingDraftId && <span data-testid="draft-marker">draft ready</span>}
        {waiting && <span data-testid="waiting-marker">waiting for you</span>}
      </Link>
    </li>
  );
}
