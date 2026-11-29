// Small display helpers for the chat list and draft cards. Pure functions; no I/O.
import type { ChatSummary, DraftView } from '@mr-agent/shared';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Seconds until `iso`, rounded up, never below 0. */
export function secondsUntil(iso: string, now: number = Date.now()): number {
  const ms = Date.parse(iso) - now;
  if (!Number.isFinite(ms)) return 0;
  return Math.max(0, Math.ceil(ms / 1000));
}

/** 'sending in N s', or 'sending now' when the send time has arrived. */
export function sendingInLabel(iso: string, now: number = Date.now()): string {
  const s = secondsUntil(iso, now);
  return s === 0 ? 'sending now' : `sending in ${s} s`;
}

/** Badge for a chat row: privacy wins over reply mode (docs: privacy bypasses AI entirely). */
export function modeMarker(chat: ChatSummary, now: number = Date.now()): 'Approve' | 'Autopilot' | 'Paused' | 'AI off' | 'Private' {
  if (chat.privacy === 'private') return 'Private';
  if (chat.privacy === 'ai_off') return 'AI off';
  if (chat.replyMode === 'autopilot') {
    if (chat.autopilotPausedUntil && Date.parse(chat.autopilotPausedUntil) > now) return 'Paused';
    return 'Autopilot';
  }
  return 'Approve';
}

// Asia/Dubai is UTC+4 all year (no daylight saving), so a fixed offset is exact.
const DUBAI_OFFSET_MS = 4 * 60 * 60 * 1000;

function dubaiParts(ms: number): { y: number; m: number; d: number; hh: number; mm: number } {
  const t = new Date(ms + DUBAI_OFFSET_MS);
  return {
    y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate(),
    hh: t.getUTCHours(), mm: t.getUTCMinutes(),
  };
}

const pad2 = (n: number): string => (n < 10 ? '0' + n : String(n));

/** '' for null; 'HH:MM' (24h Dubai) for today in Dubai; 'D Mon' otherwise. */
export function timeLabel(iso: string | null, now: number = Date.now()): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const a = dubaiParts(ms);
  const b = dubaiParts(now);
  if (a.y === b.y && a.m === b.m && a.d === b.d) return `${pad2(a.hh)}:${pad2(a.mm)}`;
  return `${a.d} ${MONTHS[a.m]}`;
}

const VERDICTS: Record<DraftView['verdict'], string> = {
  pending: 'Waiting for you',
  approved: 'Approved',
  edited: 'Edited and sent',
  discarded: 'Discarded',
  auto_sent: 'Sent by autopilot',
  held: 'Held: needs you',
  unsent_by_agent: 'Deleted by you',
};

/** Human label for a draft verdict. */
export function verdictLabel(v: DraftView['verdict']): string {
  return VERDICTS[v] ?? String(v);
}
