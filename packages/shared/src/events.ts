// CONTRACT (master-owned). Live updates to screens (Socket.IO) and the catch-up cursor (ui_events).
// Payloads carry ids only, never message text: the screen fetches content through the API.
export type UiEvent =
  | { type: 'message.new'; chatId: string; messageId: string }
  | { type: 'message.updated'; chatId: string; messageId: string; status?: string }
  | { type: 'message.queued'; chatId: string; messageId: string; sendAt: string }   // ISO time; screen shows "sending in 40 s"
  | { type: 'draft.ready'; chatId: string; draftId: string }
  | { type: 'autopilot.sent'; chatId: string; messageId: string; draftId: string }
  | { type: 'autopilot.held'; chatId: string; draftId: string; promiseId: string | null }
  | { type: 'chat.updated'; chatId: string }
  | { type: 'session.state'; sessionId: string; state: string; restriction: string }
  | { type: 'history.progress'; sessionId: string; percent: number | null; done: boolean }
  | { type: 'alert'; level: 'info' | 'warn' | 'urgent'; code: string; sessionId?: string };

/** Socket.IO: client connects to API_URL with auth { token }, joins room `account:<accountId>`
 *  automatically, receives 'ui' events of shape UiEventEnvelope, and on reconnect emits
 *  'catchup' { sessionId, sinceSeq } and receives the missed envelopes in order. */
export interface UiEventEnvelope { sessionId: string; seq: number; at: string; event: UiEvent }
export const SOCKET_EVENT = 'ui';
export const SOCKET_CATCHUP = 'catchup';
