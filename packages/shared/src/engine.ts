// CONTRACT (master-owned). The channel seam: every way of reaching WhatsApp implements ChannelAdapter.
// Implementations: BaileysEngine + FakeEngine (Connector session, packages/wa-engine),
// WahaEngine (Ops session, packages/waha-adapter), CloudApiAdapter (Meta session, packages/meta-adapter).
// Everything above this seam (pipeline, API, brain) never imports baileys or Meta code.
import type { NormalizedMessage, Restriction } from '@mr-agent/core';

export type Channel = 'web' | 'cloud';
export type ConnectionState = 'connecting' | 'open' | 'close';

export interface GroupInfo {
  jid: string;                 // '...@g.us'
  subject: string;
  size: number;
  announce: boolean;           // only admins may post
  agentIsAdmin: boolean;
  participants: { jid: string; altJid: string | null; admin: 'admin' | 'superadmin' | null }[];
  ephemeralSec: number | null;
  parentJid: string | null;    // community parent
}

export type EngineEvent =
  | { type: 'connection'; state: ConnectionState; code?: number; qr?: string; pairingCode?: string }
  | { type: 'message'; source: 'live' | 'history'; message: NormalizedMessage; raw: unknown }
  | { type: 'receipt'; chatJid: string; waMessageId: string; status: 'delivered' | 'read' | 'played'; byJid: string | null }
  | { type: 'restriction'; restriction: Restriction; detail?: string }
  | { type: 'groups'; groups: GroupInfo[] }              // bootstrap or reconciliation result
  | { type: 'group_update'; group: Partial<GroupInfo> & { jid: string } }
  | { type: 'history_progress'; percent: number | null; done: boolean }
  | { type: 'identity'; lid: string; pn: string }         // WhatsApp revealed a LID <-> phone pair
  | { type: 'caught_up' }                                 // history replay finished (no more history events)
  | { type: 'chats'; chats: EngineChat[] };               // chat names for the privacy picker

/** One chat as the privacy picker lists it; name is the subject/push name, null when unknown. */
export interface EngineChat {
  jid: string;
  name: string | null;
  kind: 'dm' | 'group';
}

export interface SendTextOptions { quotedId?: string; mentions?: string[] }

export interface ChannelAdapter {
  readonly channel: Channel;
  start(): Promise<void>;
  stop(): Promise<void>;                                    // closes the socket, keeps the login
  logout(): Promise<void>;                                  // only on the agent's explicit request
  requestPairingCode(phoneE164Digits: string): Promise<string>;
  sendText(chatJid: string, text: string, opts?: SendTextOptions): Promise<{ waMessageId: string }>;
  markRead(chatJid: string, waMessageIds: string[]): Promise<void>;   // Baileys: readMessages only (plan 4.10)
  sendPresence(chatJid: string, kind: 'composing' | 'paused'): Promise<void>;
  deleteForEveryone(chatJid: string, waMessageId: string): Promise<void>;
  fetchGroups(): Promise<GroupInfo[]>;
  downloadMedia(raw: unknown): Promise<Buffer>;             // raw = EngineEvent.message.raw
  on(handler: (e: EngineEvent) => void): () => void;        // returns unsubscribe
}
