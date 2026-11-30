'use client';
// Chat screen (BUILD-PLAN §7, §4.6, §4.10): the messages of one chat, oldest first, with "load older";
// in a group every message carries its sender name; our own messages carry the delivery status; a
// media message links to its file; autopilot messages say "Sent by autopilot". Our own sent messages
// can be deleted for everyone after a confirm. The DraftBox (Approve / Edit / Discard, "why") and the
// ModeSwitch (Approve / Autopilot per chat, large-group confirmation) sit above a free-text send box.
// After an approve, and on a live `message.queued` event, the queued message shows "sending in N s"
// with Cancel (cancelQueued). When the network is down approve / send / discard go into getQueue() and
// show as waiting. The last 50 messages and the drafts are cached in localStorage, and any live event
// about this chat refreshes the screen. Plain black and white, dir="auto" on all text.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useParams } from 'next/navigation';
import type { ChatSummary, DraftView, MessageView, UiEvent } from '@mr-agent/shared';
import { getApi, getQueue, isOffline } from '../../../lib/client';
import { useLiveEvents, useNow, useSignedIn } from '../../../lib/hooks';
import { modeMarker, sendingInLabel, timeLabel } from '../../../lib/format';
import { ERROR_CODES, LARGE_GROUP } from '../../../lib/extras';
import type { QueuedAction } from '../../../lib/offline-queue';
import DraftBox from '../../../components/DraftBox';
import ModeSwitch from '../../../components/ModeSwitch';

/** Messages cached per chat on this device (BUILD-PLAN: keep the last 50 so a chat stays readable). */
export const CHAT_CACHE_MESSAGES = 50;

export const messagesKey = (id: string): string => `mr-agent.chat.${id}.messages`;
export const draftsKey = (id: string): string => `mr-agent.chat.${id}.drafts`;

/** Storage is a cache only: when localStorage is blocked (or throws) the last value lives here. */
const memoryCache = new Map<string, string>();

/** The fields we read back from a cached message; anything missing makes the entry unusable. */
const isMessage = (v: unknown): v is MessageView => {
  const m = v as Partial<MessageView> | null;
  return !!m && typeof m === 'object' && typeof m.id === 'string' && typeof m.chatId === 'string';
};
const isDraft = (v: unknown): v is DraftView => {
  const d = v as Partial<DraftView> | null;
  return !!d && typeof d === 'object' && typeof d.id === 'string' && !!d.gate && Array.isArray(d.gate.reasons);
};

/** Test hook: forget every cached entry (storage may be blocked, so the memory copy goes too). */
export function clearChatCache(): void {
  memoryCache.clear();
}

function readArray<T>(key: string, check: (v: unknown) => v is T): T[] {
  let raw: string | null = null;
  try { if (typeof window !== 'undefined' && window.localStorage) raw = window.localStorage.getItem(key); } catch { /* blocked */ }
  if (raw === null) raw = memoryCache.get(key) ?? null;
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(check) : [];
  } catch {
    return []; // broken JSON is an empty cache
  }
}

function writeArray(key: string, value: unknown): void {
  const raw = JSON.stringify(value);
  memoryCache.set(key, raw);
  try { if (typeof window !== 'undefined' && window.localStorage) window.localStorage.setItem(key, raw); } catch { /* full or blocked */ }
}

/** WhatsApp time first so a cache written from the newest data is never replaced by an older one. */
function newest(m: MessageView | undefined): string {
  return m?.waTs ?? '';
}

/** Oldest first by WhatsApp time; messages without a time keep their place at the front. */
function sortMessages(list: MessageView[]): MessageView[] {
  return list.slice().sort((a, b) => (a.waTs ?? '').localeCompare(b.waTs ?? ''));
}

/** Merge without duplicates; a newer copy of a message wins (a status moves forward). */
function mergeMessages(...lists: MessageView[][]): MessageView[] {
  const byId = new Map<string, MessageView>();
  for (const list of lists) for (const m of list) byId.set(m.id, { ...byId.get(m.id), ...m });
  return sortMessages(Array.from(byId.values()));
}

/** Merge two draft lists: the later list wins for a draft id both have, the order of the first is kept. */
function mergeDrafts(prev: DraftView[], add: DraftView[]): DraftView[] {
  const byId = new Map(prev.map(d => [d.id, d]));
  for (const d of add) byId.set(d.id, d);
  return Array.from(byId.values());
}

/** Only our own message can be deleted for everyone (WhatsApp refuses the others). */
function canDelete(m: MessageView): boolean {
  return m.fromMe && m.sentByUs && m.status !== 'deleted' && m.type !== 'system';
}

function deliveryLabel(status: string): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

/** Short text for a failed action; the code is kept so the large-group / too_late cases are clear. */
function describe(e: unknown): string {
  const err = e as { status?: unknown; code?: unknown; message?: unknown } | null;
  if (err && typeof err.code === 'string') return `${typeof err.message === 'string' ? err.message : err.code} (${err.code})`;
  if (e instanceof Error) return e.message;
  return String(e);
}

function codeOf(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}

/** One message: sender (groups), text or media link, time, status and the autopilot marker. */
function MessageRow({ m, group, now, onDelete, sendAt, canCancel, onCancel, busy }: {
  m: MessageView;
  group: boolean;
  now: number;
  onDelete: (m: MessageView) => void;
  sendAt: string | null;
  canCancel: boolean;
  onCancel: (m: MessageView) => void;
  busy: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const sender = m.senderName ?? (m.fromMe ? 'You' : null);
  const deleted = m.status === 'deleted';
  return (
    <li data-testid={`msg-${m.id}`} data-status={m.status}>
      {group && sender && <span data-testid={`msg-sender-${m.id}`} dir="auto">{sender}: </span>}
      {deleted ? (
        <span data-testid={`msg-text-${m.id}`}>Message deleted</span>
      ) : (
        <span data-testid={`msg-text-${m.id}`} dir="auto">{m.text ?? ''}</span>
      )}
      {m.mediaUrl && (
        <a data-testid={`msg-media-${m.id}`} href={m.mediaUrl} target="_blank" rel="noreferrer">
          Open {m.type || 'file'}
        </a>
      )}
      <span data-testid={`msg-time-${m.id}`}> {timeLabel(m.waTs, now)}</span>
      {m.by === 'autopilot' && !deleted && <span data-testid={`msg-autopilot-${m.id}`}> · Sent by autopilot</span>}
      {m.fromMe && !deleted && <span data-testid={`msg-status-${m.id}`}> · {deliveryLabel(m.status)}</span>}

      {/* A queued send (§4.10): "sending in N s" and a Cancel until the send time passes. */}
      {m.status === 'queued' && (
        <span data-testid={`msg-queued-${m.id}`}> · {sendAt ? sendingInLabel(sendAt, now) : 'queued'}</span>
      )}
      {m.status === 'queued' && canCancel && (
        <button type="button" disabled={busy} onClick={() => onCancel(m)} data-testid={`msg-cancel-${m.id}`}>
          Cancel
        </button>
      )}

      {canDelete(m) && (
        confirming ? (
          <span>
            <span>Delete this message for everyone?</span>
            <button
              type="button"
              disabled={busy}
              data-testid={`msg-delete-confirm-${m.id}`}
              onClick={() => { setConfirming(false); onDelete(m); }}
            >
              Delete for everyone
            </button>
            <button type="button" data-testid={`msg-delete-cancel-${m.id}`} onClick={() => setConfirming(false)}>
              Keep
            </button>
          </span>
        ) : (
          <button type="button" disabled={busy} data-testid={`msg-delete-${m.id}`} onClick={() => setConfirming(true)}>
            Delete for everyone
          </button>
        )
      )}
    </li>
  );
}

function ChatScreen({ id }: { id: string }) {
  const signedIn = useSignedIn();
  const now = useNow(1000);
  const [chat, setChat] = useState<ChatSummary | null>(null);
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [older, setOlder] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<DraftView[]>([]);
  /** messageId -> ISO sendAt, from a live message.queued event. */
  const [sendAt, setSendAt] = useState<Record<string, string>>({});
  const [queue, setQueue] = useState<QueuedAction[]>([]);
  const [offline, setOffline] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [moreLoading, setMoreLoading] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [modeConfirm, setModeConfirm] = useState(false);   // 409 large_group_confirm_required
  const alive = useRef(true);
  /** Every draft the API has ever returned for this chat (the list after each fetch merges into it). */
  const [knownDrafts, setKnownDrafts] = useState<DraftView[]>([]);
  /** Draft ids the agent has acted on: once acted on, a stale copy from the cache is not "pending". */
  const actedDrafts = useRef(new Set<string>());
  /**
   * When each action was taken. A live event or a list read that arrives after it is newer than the
   * action, so it carries the truth (e.g. a cancelled message puts its draft back to pending); only
   * copies older than the action (the optimistic hide, the cache) are kept out.
   */
  const actedAt = useRef(new Map<string, number>());

  /** Records that the agent acted on a draft now (called before the action starts). */
  const markActed = (draft: DraftView): void => {
    actedDrafts.current.add(draft.id);
    actedAt.current.set(draft.id, Date.now());
  };

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const say = (n: string | null): void => { setNotice(n); };

  /** A newer update (live event, or a list read that started after the action) lifts the optimistic hide. */
  const unact = useCallback((draftId: string, newerThan: number): void => {
    const at = actedAt.current.get(draftId);
    if (at === undefined || newerThan < at) return;
    actedDrafts.current.delete(draftId);
    actedAt.current.delete(draftId);
  }, []);

  /** The chat summary from the chat list (there is no single-chat GET in ROUTES). */
  const loadChat = useCallback(async (): Promise<ChatSummary | null> => {
    const api = getApi();
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const p = await api.chats(cursor);
      const found = p.items.find(c => c.id === id);
      if (found) return found;
      if (!p.next || p.next === cursor) break;
      cursor = p.next;
    }
    return null;
  }, [id]);

  const loadNewest = useCallback(async (): Promise<void> => {
    const api = getApi();
    const page = await api.messages(id);
    if (!alive.current) return;
    setMessages(prev => {
      // A queued send we made in this session survives a refresh until the server shows it.
      const local = prev.filter(m => m.status === 'queued');
      const merged = mergeMessages(page.items, local);
      if (newest(merged[merged.length - 1]) >= newest(prev[prev.length - 1])) {
        writeArray(messagesKey(id), merged.slice(-CHAT_CACHE_MESSAGES));
      }
      return merged;
    });
    setOlder(page.next);
  }, [id]);

  /**
   * Every draft the API has ever returned for this chat (the list after each fetch merges into it).
   * A read that started before the latest action on a draft (approve, discard) is older than that
   * action, so its copy of the draft is not trusted; the refresh after the action carries the verdict.
   */
  const loadDrafts = useCallback(async (): Promise<void> => {
    const startedAt = Date.now();
    const list = await getApi().drafts(id);
    if (!alive.current) return;
    // A read that started before the latest action on a draft is older than that action, so its copy
    // of the draft is not trusted; the refresh after the action carries the verdict.
    const fresh = list.filter(d => (actedAt.current.get(d.id) ?? 0) <= startedAt);
    setDrafts(fresh);
    setKnownDrafts(prev => mergeDrafts(prev, fresh));
    writeArray(draftsKey(id), fresh);
  }, [id]);

  /** Fetches the chat summary, the newest page and the drafts. Returns the first failure, if any. */
  const refresh = useCallback(async (): Promise<unknown> => {
    const results = await Promise.allSettled([loadChat(), loadNewest(), loadDrafts()]);
    if (!alive.current) return null;
    const chatResult = results[0];
    if (chatResult.status === 'fulfilled' && chatResult.value) setChat(chatResult.value);
    const failed = results.find(r => r.status === 'rejected') as PromiseRejectedResult | undefined;
    if (!failed) {
      setOffline(false);
      return null;
    }
    // Offline (a network failure): keep the cached view and say so. A real API error is shown as is.
    if (isOffline(failed.reason)) { setOffline(true); return null; }
    setError(describe(failed.reason));
    return failed.reason;
  }, [loadChat, loadNewest, loadDrafts]);

  // First render: the cached copy shows at once, then the API replaces it (offline keeps the cache).
  useEffect(() => {
    setMessages(sortMessages(readArray(messagesKey(id), isMessage)));
    setDrafts(readArray(draftsKey(id), isDraft));
    actedDrafts.current = new Set();
  }, [id]);

  useEffect(() => {
    if (!signedIn) return;
    void refresh();
  }, [signedIn, refresh]);

  // The offline queue shows its waiting actions; new ones arrive while the screen is open.
  useEffect(() => {
    if (!signedIn) return;
    const q = getQueue();
    setQueue(q.list());
    return q.subscribe(setQueue);
  }, [signedIn]);

  // Live refresh (§4.10): anything about this chat re-reads it; an event about another chat is ignored.
  const onEvent = useCallback((e: UiEvent) => {
    const chatId = 'chatId' in e && typeof e.chatId === 'string' ? e.chatId : null;
    if (chatId !== null && chatId !== id) return;
    // An event about this chat is newer than any action before it: a draft it names may be pending
    // again (a cancelled queued message puts its draft back), so the optimistic hide is lifted.
    const now = Date.now();
    if (e.type === 'draft.ready') unact(e.draftId, now);
    else if (e.type === 'chat.updated') for (const d of actedDrafts.current) unact(d, now);
    if (e.type === 'message.queued') {
      setSendAt(prev => ({ ...prev, [e.messageId]: e.sendAt }));
      return;
    }
    if (e.type === 'message.updated') {
      const done = e.status !== 'queued';
      setMessages(prev => prev.map(m => (m.id === e.messageId ? { ...m, status: e.status ?? m.status } : m)));
      if (done) setSendAt(prev => { const { [e.messageId]: _drop, ...rest } = prev; return rest; });
      return;
    }
    void refresh();
  }, [id, refresh, unact]);
  useLiveEvents(onEvent, signedIn);

  const loadOlder = async (): Promise<void> => {
    if (!older || moreLoading) return;
    setMoreLoading(true);
    try {
      const page = await getApi().messages(id, older);
      if (!alive.current) return;
      setMessages(prev => {
        const merged = mergeMessages(page.items, prev);
        writeArray(messagesKey(id), merged.slice(-CHAT_CACHE_MESSAGES));
        return merged;
      });
      setOlder(page.next);
      setError(null);
    } catch (e) {
      if (isOffline(e)) setOffline(true); else setError(describe(e));
    } finally {
      setMoreLoading(false);
    }
  };

  /**
   * Wraps an action: an offline failure becomes "saved on this device" instead of an error, and the
   * offline flag is set here (not inside refresh, whose state would be stale inside this closure).
   */
  const run = async (fn: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      return true;
    } catch (e) {
      if (isOffline(e)) setOffline(true);
      else setError(describe(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  /** Offline: approve, send and discard go into getQueue() and are replayed when the network returns. */
  const enqueue = (kind: QueuedAction['kind'], targetId: string, value: string | null): void => {
    const q = getQueue();
    const key = getApi().newKey();
    const item: QueuedAction = { id: key, kind, targetId, text: value, idempotencyKey: key, at: new Date().toISOString() };
    q.add(item);
    setQueue(q.list());
    setOffline(true);
    say('Offline: saved on this device, it will send when you are back online.');
  };

  const approveDraft = (draft: DraftView, edited?: string): void => {
    markActed(draft);
    void run(async () => {
      try {
        await getApi().draftSend(draft.id, edited === undefined ? {} : { text: edited });
      } catch (e) {
        if (!isOffline(e)) throw e;
        enqueue('draftSend', draft.id, edited ?? null);
        return; // still offline: a re-read would only fail
      }
      setOffline(false);
      say(null);
      // The refresh below is newer than the action; it shows the draft's real verdict (a cancel may
      // have put it back to pending, so nothing stays hidden forever either).
      unact(draft.id, Date.now());
      await refresh();
    }).finally(() => setBusy(false));
  };

  const discardDraft = (draft: DraftView): void => {
    markActed(draft);
    void run(async () => {
      try {
        await getApi().draftDiscard(draft.id);
      } catch (e) {
        if (!isOffline(e)) throw e;
        enqueue('draftDiscard', draft.id, null);
        return;
      }
      setOffline(false);
      say(null);
      unact(draft.id, Date.now());
      await refresh();
    }).finally(() => setBusy(false));
  };

  const sendText = (e: FormEvent): void => {
    e.preventDefault();
    const value = text.trim();
    if (!value) return;
    setText('');
    void run(async () => {
      try {
        await getApi().send(id, value);
      } catch (err) {
        if (!isOffline(err)) throw err;
        enqueue('send', id, value);
        return;
      }
      setOffline(false);
      say(null);
      await refresh();
    });
  };

  const cancelQueued = (m: MessageView): void => {
    void run(async () => {
      try {
        await getApi().cancelQueued(m.id);
      } catch (err) {
        // too_late: the message left before the tap reached us.
        if (codeOf(err) !== ERROR_CODES.tooLate) throw err;
        say('Too late to cancel: this message is already on its way.');
        await refresh();
        return;
      }
      say('Cancelled.');
      setSendAt(prev => { const { [m.id]: _drop, ...rest } = prev; return rest; });
      await refresh();
    });
  };

  const deleteMessage = (m: MessageView): void => {
    setDeleting(m.id);
    void run(async () => {
      try {
        await getApi().deleteForEveryone(m.id);
        setMessages(prev => prev.map(x => (x.id === m.id ? { ...x, status: 'deleted', text: null } : x)));
        say(null);
      } catch (err) {
        if (codeOf(err) === ERROR_CODES.tooLate) say('Too late to delete for everyone: outside the 48-hour window.');
        else throw err;
      }
    }).finally(() => setDeleting(null));
  };

  const changeMode = (mode: ChatSummary['replyMode'], opts: { largeGroupConfirmed?: boolean } = {}): void => {
    void run(async () => {
      try {
        const updated = await getApi().updateChat(id, opts.largeGroupConfirmed ? { replyMode: mode, largeGroupConfirmed: true } : { replyMode: mode });
        setChat(updated);
        setModeConfirm(false);
        say(null);
      } catch (err) {
        // The API asks for the second confirmation itself (§4.6): show it, then retry with the flag.
        if (codeOf(err) === ERROR_CODES.largeGroup) {
          setModeConfirm(true);
          return;
        }
        throw err;
      }
    });
  };

  const pending = mergeDrafts(knownDrafts, drafts).filter(d => d.verdict === 'pending' && !actedDrafts.current.has(d.id));
  /** Waiting offline actions of this chat: drafts by draft id, free-text sends in order. */
  const queueFor = useMemo(() => {
    const byDraft = new Map<string, QueuedAction>();
    const byChat: QueuedAction[] = [];
    for (const a of queue) {
      if (a.kind === 'send') { if (a.targetId === id) byChat.push(a); continue; }
      if (drafts.some(d => d.id === a.targetId)) byDraft.set(a.targetId, a);
    }
    return { byDraft, byChat };
  }, [queue, drafts, id]);

  /**
   * An offline send shows up once it is on the server; until then its local "waiting" row carries the
   * action. Pairing is by text (what the user typed) so the same action is never shown twice.
   */
  const queuedSends = useMemo(() => {
    const list = queueFor.byChat.map(a => ({ action: a, shown: messages.some(m => m.fromMe && m.text === a.text) }));
    return list.filter(x => !x.shown);
  }, [queueFor, messages]);

  if (!signedIn) return <p>Loading...</p>;

  const group = chat?.kind === 'group';
  const mode = chat ? modeMarker(chat, now) : null;

  return (
    <section aria-label="Chat">
      <h1 data-testid="chat-title" dir="auto">{chat?.title ?? id}</h1>
      <p data-testid="chat-mode">Mode: {mode ?? 'Approve'}</p>

      {chat && <ModeSwitch chat={chat} busy={busy} onChange={changeMode} />}
      {modeConfirm && (
        <div data-testid="mode-confirm">
          <p>
            This group has {chat?.memberCount ?? 'more than ' + LARGE_GROUP} members. Switch Autopilot on for it?
          </p>
          <button type="button" disabled={busy} onClick={() => changeMode('autopilot', { largeGroupConfirmed: true })}>
            Confirm Autopilot
          </button>
          <button type="button" disabled={busy} onClick={() => setModeConfirm(false)}>Cancel</button>
        </div>
      )}

      {offline && <p role="status">Offline: showing what is saved on this device; actions wait until you are back online.</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {queue.length > 0 && <p data-testid="queue-waiting">Waiting to send: {queue.length}</p>}

      <h2>Drafts</h2>
      {pending.length === 0 ? (
        <p>No draft waiting.</p>
      ) : (
        <ul>
          {pending.map(d => (
            <DraftBox
              key={d.id}
              draft={d}
              now={now}
              disabled={queueFor.byDraft.has(d.id)}
              onApprove={approveDraft}
              onDiscard={discardDraft}
            />
          ))}
        </ul>
      )}
      {[...queueFor.byDraft.keys()].map(draftId => (
        <p key={draftId} role="status" data-testid={`draft-waiting-${draftId}`}>
          Waiting to send: saved on this device until you are back online.
        </p>
      ))}

      <h2>Messages</h2>
      {older && (
        <button type="button" disabled={moreLoading} onClick={() => void loadOlder()}>
          {moreLoading ? 'Loading...' : 'Load older'}
        </button>
      )}
      <ol aria-label="Messages">
        {messages.map(m => {
          const at = sendAt[m.id];
          return (
            <MessageRow
              key={m.id}
              m={m}
              group={!!group}
              now={now}
              onDelete={deleteMessage}
              sendAt={at ?? null}
              canCancel={m.status === 'queued'}
              onCancel={cancelQueued}
              busy={busy || deleting === m.id}
            />
          );
        })}
        {queuedSends.map(({ action }) => (
          <li key={`queued-${action.id}`} data-testid={`queued-${action.id}`} data-status="queued">
            <span data-testid={`queued-text-${action.id}`} dir="auto">{action.text ?? ''}</span>
            <span data-testid={`queued-waiting-${action.id}`}> · Waiting to send (offline)</span>
          </li>
        ))}
      </ol>

      <form onSubmit={sendText}>
        <label>
          Message
          <textarea aria-label="Message" dir="auto" value={text} onChange={e => setText(e.target.value)} rows={3} />
        </label>
        <button type="submit" disabled={busy || !text.trim()}>Send</button>
      </form>
    </section>
  );
}

export default function ChatPage() {
  // app/chat/[id]/page.tsx is a dynamic route: the id comes from the params.
  const params = useParams<{ id: string | string[] }>();
  const raw = params?.id;
  const id = Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
  return <ChatScreen key={id} id={id} />;
}
