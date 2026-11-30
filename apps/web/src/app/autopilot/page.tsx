'use client';
// Autopilot activity (BUILD-PLAN §7): everything autopilot sent or held, newest first and paged.
// For each row: the chat name and a link to it, "Delete for everyone" (confirm first; show the
// too_late error clearly), "Switch <chat> to Approve mode" (skipped when it is already Approve), and
// for a held question a reply box that sends the typed answer with api.send. Live refresh: any live
// event reloads the first page. Plain black and white, dir="auto" on text, no design work (D3).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import Link from 'next/link';
import type { ChatSummary } from '@mr-agent/shared';
import { getApi } from '../../lib/client';
import { useSignedIn, useLiveEvents, useLiveStatus } from '../../lib/hooks';
import { ApiError } from '../../lib/api';
import type { AutopilotEntry } from '../../lib/extras';
import { timeLabel } from '../../lib/format';

/** Short human text for a failed action; the code is shown too so a too_late row is unmistakable. */
function errorText(err: unknown): string {
  if (err instanceof ApiError) return `${err.message} (${err.code})`;
  if (err instanceof Error) return err.message;
  return String(err);
}

/** What a row is: 'sent' means autopilot sent it, 'held' means a question is waiting for the agent. */
function rowKind(e: AutopilotEntry): 'sent' | 'held' {
  return e.status === 'held' ? 'held' : 'sent';
}

interface RowProps {
  entry: AutopilotEntry;
  chat: ChatSummary | undefined;
  onDeleted: (id: string) => void;
  onSwitched: (chat: ChatSummary) => void;
  onAnswered: (id: string) => void;
}

/** One activity row with its own small state: delete confirm, mode switch, reply box. */
function ActivityRow({ entry, chat, onDeleted, onSwitched, onAnswered }: RowProps) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reply, setReply] = useState('');
  const chatName = chat?.title ?? entry.chatId;
  const kind = rowKind(entry);
  const mode = chat?.replyMode ?? null;

  const run = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    try { await fn(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  const remove = () => run(async () => {
    await getApi().deleteForEveryone(entry.id);
    setConfirming(false);
    onDeleted(entry.id);
  });

  const switchToApprove = () => run(async () => {
    onSwitched(await getApi().updateChat(entry.chatId, { replyMode: 'approve' }));
  });

  const answer = (e: FormEvent) => run(async () => {
    e.preventDefault();
    const text = reply.trim();
    if (!text) return;
    await getApi().send(entry.chatId, text);
    setReply('');
    onAnswered(entry.id);
  });

  return (
    <li data-testid={`activity-${entry.id}`} data-kind={kind} dir="auto">
      <p data-testid={`chat-name-${entry.id}`}>{chatName}</p>
      <Link href={`/chat/${entry.chatId}`}>Open chat</Link>
      <span> {kind === 'held' ? 'Held: needs you' : 'Sent by autopilot'}</span>
      <span> {timeLabel(entry.waTs)}</span>
      {kind === 'sent' ? <p dir="auto">{entry.text}</p> : null}

      {kind === 'sent' && entry.status === 'deleted' ? (
        <p>Deleted for everyone</p>
      ) : kind === 'sent' && (
        confirming ? (
          <span>
            <span>Delete this message for everyone?</span>
            <button type="button" onClick={() => void remove()} disabled={busy}>Yes, delete for everyone</button>
            <button type="button" onClick={() => setConfirming(false)} disabled={busy}>Cancel</button>
          </span>
        ) : (
          <button type="button" onClick={() => { setError(null); setConfirming(true); }} disabled={busy}>
            Delete for everyone
          </button>
        )
      )}

      {mode === 'approve' ? null : (
        <button type="button" onClick={() => void switchToApprove()} disabled={busy}>
          Switch {chatName} to Approve mode
        </button>
      )}

      {kind === 'held' ? (
        <div data-testid={`answer-${entry.id}`}>
          <p dir="auto">{entry.text}</p>
          <p>{`Autopilot is holding this question from ${chatName}. Type your answer to send it.`}</p>
          <form onSubmit={answer}>
            <label>
              {`Your reply to ${chatName}`}
              <textarea value={reply} onChange={ev => setReply(ev.target.value)} dir="auto" rows={2} />
            </label>
            <button type="submit" disabled={busy || reply.trim() === ''}>Send reply</button>
          </form>
        </div>
      ) : null}

      {error ? <p role="alert">{error}</p> : null}
    </li>
  );
}

export default function AutopilotPage() {
  const signedIn = useSignedIn();
  const live = useLiveStatus();
  const [entries, setEntries] = useState<AutopilotEntry[]>([]);
  const [chats, setChats] = useState<Record<string, ChatSummary>>({});
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [moreLoading, setMoreLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Counts loads so a slow first page never overwrites a newer one.
  const loadSeq = useRef(0);

  // A chat not in the first `/v1/chats` page: walk later pages (each one only as far as needed) so
  // this chat gets a summary. Runs once per chat per screen.
  const chatFetch = useRef(new Set<string>());
  const ensureChat = useCallback((chatId: string) => {
    if (chatFetch.current.has(chatId)) return;
    chatFetch.current.add(chatId);
    void (async () => {
      try {
        let cursor: string | null = null;
        for (let guard = 0; guard < 20; guard++) {
          const page = await getApi().chats(cursor);
          const found = page.items.find(c => c.id === chatId);
          if (found) { setChats(prev => ({ ...prev, [found.id]: found })); return; }
          if (!page.next) return;
          cursor = page.next;
        }
      } catch {
        // the chat stays "unknown mode", so the switch is still offered; allow a later retry
        chatFetch.current.delete(chatId);
      }
    })();
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [log, chatPage] = await Promise.all([getApi().autopilotLog(), getApi().chats()]);
      if (seq !== loadSeq.current) return;
      setEntries(log.items);
      setNext(log.next);
      const map: Record<string, ChatSummary> = {};
      for (const c of chatPage.items) map[c.id] = c;
      setChats(map);
      setError(null);
    } catch (e) {
      if (seq === loadSeq.current) setError(e);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  const loadMore = useCallback(async (cursor: string | null) => {
    if (!cursor || moreLoading) return;
    setMoreLoading(true);
    try {
      const page = await getApi().autopilotLog(cursor);
      // Append in order, dropping anything a live refresh already added.
      setEntries(prev => {
        const have = new Set(prev.map(e => e.id));
        return [...prev, ...page.items.filter(e => !have.has(e.id))];
      });
      setNext(page.next);
      setError(null);
    } catch (e) {
      setError(e);
    } finally {
      setMoreLoading(false);
    }
  }, [moreLoading]);

  useEffect(() => {
    if (signedIn) void load();
  }, [signedIn, load]);

  // Live refresh: any live event can change what autopilot sent or held, so reload the first page.
  useLiveEvents(() => { void load(); }, signedIn);

  // A chat id we have no summary for yet: fetch it so its mode is known.
  useEffect(() => {
    for (const e of entries) if (!chats[e.chatId]) ensureChat(e.chatId);
  }, [entries, chats, ensureChat]);

  const onDeleted = useCallback((id: string) => {
    setEntries(prev => prev.map(e => (e.id === id ? { ...e, status: 'deleted', text: null } : e)));
  }, []);
  const onAnswered = useCallback((id: string) => {
    setEntries(prev => prev.filter(e => e.id !== id));
  }, []);
  const onSwitched = useCallback((chat: ChatSummary) => {
    setChats(prev => ({ ...prev, [chat.id]: chat }));
  }, []);

  return (
    <section dir="auto">
      <h1>Autopilot activity</h1>
      {/* Signed-in state is resolved on mount; nothing else is shown until then. */}
      {!signedIn ? <p>Loading...</p> : (
        <>
          <p data-testid="autopilot-live">{live ? 'live' : 'offline'}</p>
          <button type="button" onClick={() => void load()} disabled={loading}>Refresh</button>
          {error ? <p role="alert">{errorText(error)}</p> : null}
          {entries.length === 0 && !loading && !error ? <p>Nothing yet. Autopilot has not sent or held anything.</p> : null}
          <ol>
            {entries.map(e => (
              <ActivityRow
                key={e.id}
                entry={e}
                chat={chats[e.chatId]}
                onDeleted={onDeleted}
                onAnswered={onAnswered}
                onSwitched={onSwitched}
              />
            ))}
          </ol>
          {next ? (
            <button type="button" onClick={() => void loadMore(next)} disabled={moreLoading}>
              {moreLoading ? 'Loading...' : 'Load older'}
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}
