// CONTRACT (master-owned). Public REST API (apps/api, Fastify 5), consumed by apps/web.
// Base path /v1. Auth: Authorization: Bearer <access token> (short-lived). accountId always comes from
// the token, never from the client. Errors: { error: { code: string; message: string } } with HTTP status.
export interface SessionView {
  id: string; phone: string | null; state: string; restriction: string; killSwitch: 'off' | 'approve_only' | 'view_only';
  privacyDone: boolean; lastInboundAt: string | null; historyPercent: number | null; daysSinceLink: number | null;
}
export interface ChatSummary {
  id: string; sessionId: string; kind: 'dm' | 'group'; title: string | null; privacy: 'normal' | 'private' | 'ai_off';
  watched: boolean; replyMode: 'approve' | 'autopilot'; autopilotPausedUntil: string | null;
  lastMessageAt: string | null; lastMessagePreview: string | null; unread: number; pendingDraftId: string | null;
  memberCount?: number;
}
export interface MessageView {
  id: string; chatId: string; fromMe: boolean; sentByUs: boolean; by: 'agent' | 'autopilot' | 'phone' | 'contact';
  senderName: string | null; type: string; text: string | null; status: string; waTs: string | null; edited: boolean;
  mediaUrl?: string | null;
}
export interface DraftView {
  id: string; chatId: string; text: string | null; gate: { passed: boolean; reasons: string[] }; createdAt: string;
  verdict: 'pending' | 'approved' | 'edited' | 'discarded' | 'auto_sent' | 'held' | 'unsent_by_agent';
}
export interface Page<T> { items: T[]; next: string | null }

/** Route table. Owner: Pipeline+API session. The web session builds against exactly these. */
export const ROUTES = {
  login: 'POST /v1/auth/login',                 // { email } -> starts passkey or authenticator-code sign-in
  verify: 'POST /v1/auth/verify',               // { email, code } | passkey assertion -> { accessToken, refreshToken }
  refresh: 'POST /v1/auth/refresh',
  me: 'GET /v1/me',
  sessions: 'GET /v1/sessions',                 // SessionView[]
  startLink: 'POST /v1/sessions',               // { phone, method: 'code' | 'qr' } -> { sessionId }
  session: 'GET /v1/sessions/:id',              // SessionView
  privacy: 'POST /v1/sessions/:id/privacy',     // { privateChatJids: string[], aiOffChatJids: string[] }
  killSwitch: 'POST /v1/sessions/:id/kill-switch', // { level }
  chats: 'GET /v1/chats',                       // ?cursor= -> Page<ChatSummary>
  chat: 'PATCH /v1/chats/:id',                  // { replyMode?, privacy?, watched?, largeGroupConfirmed? }
  messages: 'GET /v1/chats/:id/messages',       // ?before= -> Page<MessageView>
  send: 'POST /v1/chats/:id/messages',          // { text, idempotencyKey, quotedId? } -> { messageId }
  drafts: 'GET /v1/chats/:id/drafts',           // DraftView[]
  draftSend: 'POST /v1/drafts/:id/send',        // { text? (edited), idempotencyKey }
  draftDiscard: 'POST /v1/drafts/:id/discard',
  autopilotLog: 'GET /v1/autopilot/activity',   // Page<MessageView & { draftId }>
  deleteForEveryone: 'POST /v1/messages/:id/delete-for-everyone',
  libraryUpload: 'POST /v1/library/docs',       // multipart
  exportUpload: 'POST /v1/exports',             // multipart .txt or .zip
  events: 'GET /v1/events',                     // ?sessionId=&since= -> UiEventEnvelope[]
  pushSubscribe: 'POST /v1/push/subscribe',
  health: 'GET /v1/health',
} as const;
