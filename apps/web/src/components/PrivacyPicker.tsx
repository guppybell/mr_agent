'use client';
// Privacy picker (BUILD-PLAN §7, §4.2): shown right after the phone is linked, and reopenable later.
// Lists the quarantined chats (names only) most recent first, searchable; the agent marks a chat
// Private or AI off (one at a time) and ticks the groups to watch: each tick is saved at once with
// api.updateChat. Submitting calls api.privacy with the chat ids, so the server can release what it
// held for the private chats. Plain black and white, dir="auto" on names (D3, §7).
import { useMemo, useState } from 'react';
import type { ChatSummary } from '@mr-agent/shared';
import { errorText, getApi } from '../lib/client';
import { timeLabel } from '../lib/format';

type Privacy = ChatSummary['privacy'];

const PRIVACY_LABEL: Record<Privacy, string> = { normal: 'Normal', private: 'Private', ai_off: 'AI off' };

/** Most recent first; chats with no message go last. */
export function sortByRecency(chats: ChatSummary[]): ChatSummary[] {
  return [...chats].sort((a, b) => {
    if (a.lastMessageAt === b.lastMessageAt) return 0;
    if (a.lastMessageAt === null) return 1;
    if (b.lastMessageAt === null) return -1;
    return b.lastMessageAt.localeCompare(a.lastMessageAt);
  });
}

/** Case-insensitive name search (Group chats carry their own title from WhatsApp). */
export function matchesQuery(chat: ChatSummary, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return (chat.title ?? chat.id).toLowerCase().includes(needle);
}

export interface PrivacyPickerProps {
  sessionId: string;
  /** The quarantined chats (names only). The page loads them so the picker stays presentational. */
  chats: ChatSummary[];
  /** Called after the submission succeeded. */
  onDone?: () => void;
  /** Called when a chat patch (privacy or watched) succeeded, so the page can keep its list fresh. */
  onChatUpdated?: (chat: ChatSummary) => void;
}

export default function PrivacyPicker({ sessionId, chats, onDone, onChatUpdated }: PrivacyPickerProps) {
  const [query, setQuery] = useState('');
  const [privateIds, setPrivateIds] = useState<ReadonlySet<string>>(new Set());
  const [aiOffIds, setAiOffIds] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);

  const visible = useMemo(() => sortByRecency(chats).filter(c => matchesQuery(c, query)), [chats, query]);

  /** Private and AI off are exclusive: picking one clears the other (§4.3). */
  const setPrivacy = async (chat: ChatSummary, privacy: Privacy) => {
    setError(null);
    setSaving(chat.id);
    try {
      const next = await getApi().updateChat(chat.id, { privacy });
      setPrivateIds(prev => { const n = new Set(prev); if (privacy === 'private') n.add(chat.id); else n.delete(chat.id); return n; });
      setAiOffIds(prev => { const n = new Set(prev); if (privacy === 'ai_off') n.add(chat.id); else n.delete(chat.id); return n; });
      onChatUpdated?.(next);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(null);
    }
  };

  /** Ticking a group to watch saves right away (§4.2: watch chosen groups only). */
  const setWatched = async (chat: ChatSummary, watched: boolean) => {
    setError(null);
    setSaving(chat.id);
    try {
      const next = await getApi().updateChat(chat.id, { watched });
      onChatUpdated?.(next);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(null);
    }
  };

  /** The list is the consent: post the chat ids, which also releases the quarantine for them. */
  const submit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const chosen = (c: ChatSummary, ids: ReadonlySet<string>): boolean => ids.has(c.id) || c.privacy === 'private';
      await getApi().privacy(sessionId, {
        privateChatJids: chats.filter(c => chosen(c, privateIds)).map(c => c.id),
        aiOffChatJids: chats.filter(c => c.privacy === 'ai_off' || aiOffIds.has(c.id)).map(c => c.id),
      });
      setDone(true);
      onDone?.();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSubmitting(false);
    }
  };

  const privacyOf = (c: ChatSummary): Privacy =>
    privateIds.has(c.id) ? 'private' : aiOffIds.has(c.id) ? 'ai_off' : c.privacy;

  return (
    <section aria-label="Choose chats for privacy">
      <h2>Choose chats for privacy</h2>
      <p>
        Mark a chat Private and Mr. Agent keeps nothing of it: no text is stored and nothing is ever
        sent there. Mark it AI off and messages are kept but no draft is written. Tick a group to
        watch it; groups you do not tick are stored but left alone.
      </p>

      <label>
        Search chats
        <input type="search" name="search" value={query} onChange={e => setQuery(e.target.value)} />
      </label>

      {error && <p role="alert">{error}</p>}

      {visible.length === 0 ? (
        <p>{chats.length === 0 ? 'There are no chats to choose from yet.' : 'No chat matches that search.'}</p>
      ) : (
        <ul>
          {visible.map(c => {
            const privacy = privacyOf(c);
            return (
              <li key={c.id} data-testid={`picker-chat-${c.id}`}>
                <span data-testid="chat-name" dir="auto">{c.title ?? c.id}</span>
                <span> {timeLabel(c.lastMessageAt)}</span>
                <span data-testid="privacy-marker"> {PRIVACY_LABEL[privacy]}</span>
                <fieldset>
                  <legend>Privacy for {c.title ?? c.id}</legend>
                  <label>
                    <input
                      type="radio"
                      name={`privacy-${c.id}`}
                      value="normal"
                      checked={privacy === 'normal'}
                      disabled={saving === c.id}
                      onChange={() => void setPrivacy(c, 'normal')}
                    />
                    Normal
                  </label>
                  <label>
                    <input
                      type="radio"
                      name={`privacy-${c.id}`}
                      value="private"
                      checked={privacy === 'private'}
                      disabled={saving === c.id}
                      onChange={() => void setPrivacy(c, 'private')}
                    />
                    Private
                  </label>
                  <label>
                    <input
                      type="radio"
                      name={`privacy-${c.id}`}
                      value="ai_off"
                      checked={privacy === 'ai_off'}
                      disabled={saving === c.id}
                      onChange={() => void setPrivacy(c, 'ai_off')}
                    />
                    AI off
                  </label>
                </fieldset>
                {c.kind === 'group' && (
                  <label>
                    <input
                      type="checkbox"
                      data-testid={`watch-${c.id}`}
                      checked={c.watched && privacy !== 'private'}
                      disabled={saving === c.id || privacy === 'private'}
                      onChange={e => void setWatched(c, e.target.checked)}
                    />
                    Watch this group
                  </label>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <button type="button" onClick={() => void submit()} disabled={submitting}>
        Save these choices
      </button>
      {/* A plain <p role="status">, not <output>: <output> is also a status role, so the pairing code
          above would compete with this message for the one status a screen reader announces. */}
      {done && <p role="status">Saved. You can change these choices later from Connect.</p>}
    </section>
  );
}
