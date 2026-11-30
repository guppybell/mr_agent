// Dev-only routes of the session host (WA_ENGINE=fake): inject a live message and read what the engine
// was asked to send. They exist ONLY in fake mode; the control API answers 404 for them in every other
// mode (plan 8.1 "no public port": still 127.0.0.1 only, still behind INTERNAL_TOKEN).
//
// The engine is the FakeEngine from @mr-agent/wa-engine; its receive() emits a 'live' message event,
// which SessionHost/Inbound read exactly like a socket message. Nothing here logs message text.
import type { FakeEngine } from '@mr-agent/wa-engine';

/** What one dev injection needs of the FakeEngine. */
export type DevEngine = Pick<FakeEngine, 'receive' | 'sent'>;

export type DevRouteResult = { status: number; body: unknown };
const JID = /^[^\s/?#]{1,128}$/;

/** One entry of GET /dev/sent: the wa id and chat jid plus the text (dev only). */
export interface DevSentEntry {
  waMessageId: string;
  chatJid: string;
  text: string;
}

/** Maps FakeEngine.sent to the wire shape (opts stay internal). */
export function sentList(engine: Pick<DevEngine, 'sent'>): DevSentEntry[] {
  return engine.sent.map(s => ({ waMessageId: s.waMessageId, chatJid: s.chatJid, text: s.text }));
}

/**
 * Handles the dev routes; null means "not a dev route" so the caller falls through to its own 404.
 * POST /dev/inject { chatJid, text, fromMe?, waId? } -> FakeEngine.receive(..., 'live')
 * GET  /dev/sent -> { ok, sent: [{ waMessageId, chatJid, text }] }
 * The reply is a thunk so a throwing engine (not connected, say) is answered by the caller's 500.
 */
export function devRoute(
  method: string, path: string, engine: DevEngine, body?: Record<string, unknown>,
): (() => DevRouteResult) | null {
  if (path === '/dev/sent') {
    return method !== 'GET'
      ? () => ({ status: 405, body: { ok: false, error: 'method_not_allowed' } })
      : () => ({ status: 200, body: { ok: true, sent: sentList(engine) } });
  }

  if (path === '/dev/inject') {
    if (method !== 'POST') return () => ({ status: 405, body: { ok: false, error: 'method_not_allowed' } });
    return () => {
      const chatJid = body && typeof body.chatJid === 'string' ? body.chatJid.trim() : '';
      if (!JID.test(chatJid)) return { status: 400, body: { ok: false, error: 'invalid_chat_jid' } };
      if (typeof body?.text !== 'string') return { status: 400, body: { ok: false, error: 'invalid_text' } };
      const given = body.waId;
      const waId = typeof given === 'string' && given.length > 0 && given.length <= 128
        ? given
        : `DEV-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const fromMe = body.fromMe === true;
      const message = engine.receive({ waId, chatJid, text: body.text, fromMe, type: 'text' }, 'live');
      return {
        status: 200,
        body: { ok: true, injected: { waId: message.waId, chatJid: message.chatJid, fromMe: message.fromMe } },
      };
    };
  }

  return null;
}
