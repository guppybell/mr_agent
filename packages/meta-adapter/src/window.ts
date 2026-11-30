// 24-hour customer-service window, pure logic (plan 5.1).
// Meta lets a business send a free-form message only within 24 h of the client's last message;
// after that a template is required. No I/O, no clock of its own: the caller passes nowMs so the
// rule stays testable. Errors carry the chat id and a reason only, never message text.
import { TemplateRequiredError } from './types';

export const WINDOW_MS = 24 * 60 * 60 * 1000;

export interface WindowState {
  open: boolean;
  expiresAtMs: number | null;
  reason: 'open' | 'window_closed' | 'no_window';
}

export class WindowTracker {
  private onboardedAtMs: number | null;
  /** chatJid -> the LATEST client message time seen for that chat. */
  private readonly last = new Map<string, number>();

  constructor(opts?: { onboardedAtMs?: number | null; initial?: Iterable<[chatJid: string, lastInboundMs: number]> }) {
    this.onboardedAtMs = opts?.onboardedAtMs ?? null;
    for (const [jid, ts] of opts?.initial ?? []) this.last.set(jid, ts);
  }

  setOnboardedAt(ms: number | null): void {
    this.onboardedAtMs = ms;
  }

  /**
   * Record a CLIENT message only (never the agent's own echoes and never history).
   * A message older than onboarding opened no window, so it is ignored; so is one older
   * than what we already know, because a late delivery must never shorten the window.
   */
  noteInbound(chatJid: string, tsMs: number): void {
    if (this.onboardedAtMs !== null && tsMs < this.onboardedAtMs) return;
    const prev = this.last.get(chatJid);
    if (prev !== undefined && tsMs <= prev) return;
    this.last.set(chatJid, tsMs);
  }

  state(chatJid: string, nowMs: number): WindowState {
    const last = this.last.get(chatJid);
    if (last === undefined) return { open: false, expiresAtMs: null, reason: 'no_window' };
    const expiresAtMs = last + WINDOW_MS;
    if (nowMs < expiresAtMs) return { open: true, expiresAtMs, reason: 'open' };
    return { open: false, expiresAtMs, reason: 'window_closed' };
  }

  /** Throw TemplateRequiredError when a free-form message may not be sent. */
  assertOpen(chatJid: string, nowMs: number): void {
    const s = this.state(chatJid, nowMs);
    if (!s.open && (s.reason === 'window_closed' || s.reason === 'no_window')) {
      throw new TemplateRequiredError(chatJid, s.reason);
    }
  }

  /** The stored last-inbound times, for persistence. */
  entries(): [string, number][] {
    return [...this.last.entries()];
  }
}
