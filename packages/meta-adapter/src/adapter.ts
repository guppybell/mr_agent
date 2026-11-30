// CloudApiAdapter: the Cloud API channel behind the engine seam (plan 5.1 / 5.2, S6-meta).
// Codes against packages/shared/src/engine.ts (ChannelAdapter) and types.ts (the package contract).
// Rules honoured here:
//  - a free-form send needs an OPEN 24 h window (plan 5.1): otherwise TemplateRequiredError;
//  - every send passes the client-side rate limiter (T8) and the optional maySend() gate (R11: one
//    sending channel per number, so the adapter must refuse while the switch holds sends);
//  - groups, delete-for-everyone, pairing codes and logout are not possible on the Cloud API;
//  - the adapter never logs, and errors never carry message text, phone numbers or tokens.
import type { Channel, ChannelAdapter, EngineEvent, GroupInfo, SendTextOptions } from '@mr-agent/shared';
import { GraphClient } from './graph-client';
import { mapChange } from './map';
import { SendRateLimiter } from './rate-limit';
import {
  CapabilityError,
  TemplateRequiredError,
  type CloudEvent,
  type CloudRaw,
  type FetchFn,
  type GraphApi,
  type WebhookChange,
} from './types';
import { WindowTracker } from './window';

/** Events from types.ts that are not part of EngineEvent: delivered to the separate onCloud() handler. */
const CLOUD_ONLY = new Set<string>([
  'account_update',
  'history_declined',
  'contact_sync',
  'unsupported_notice',
  'send_failed',
  'sent',
]);

/** True when `e` is an EngineEvent (everything map.ts can produce that is not cloud-only). */
export function isEngineEvent(e: CloudEvent): e is EngineEvent {
  return !CLOUD_ONLY.has(e.type);
}

/** Where the Cloud API sends: '<digits>@s.whatsapp.net' -> digits, '<id>@bsuid' -> id, '@g.us' -> CapabilityError. */
export function cloudRecipient(chatJid: string): string {
  const at = chatJid.indexOf('@');
  const server = at === -1 ? '' : chatJid.slice(at + 1);
  if (server === 'g.us' || server === 'broadcast' || server === 'newsletter') throw new CapabilityError('groups');
  if (server !== 's.whatsapp.net' && server !== 'bsuid') throw new CapabilityError('chat type');
  const id = chatJid.slice(0, at);
  if (id === '') throw new CapabilityError('chat type');
  return id;
}

export interface CloudApiAdapterOptions {
  /** Graph API client; default new GraphClient({ accessToken, fetch }). */
  graph?: GraphApi;
  /** the business phone number id this adapter sends from; taken from the first change when absent */
  phoneNumberId?: string | null;
  /** access token, only used when no graph is injected */
  accessToken?: string;
  /** transport, only used when no graph is injected (tests always inject a fake graph) */
  fetch?: FetchFn;
  /** 24-hour window; default new WindowTracker() */
  window?: WindowTracker;
  /** send ceiling; default new SendRateLimiter() */
  rateLimiter?: SendRateLimiter;
  /** clock, default Date.now */
  now?: () => number;
  /** R11 gate: false means another channel holds the send lock right now. */
  maySend?: () => boolean;
}

export class CloudApiAdapter implements ChannelAdapter {
  readonly channel: Channel = 'cloud';
  private readonly graph: GraphApi;
  private phoneNumberId: string | null;
  private readonly window: WindowTracker;
  private readonly limiter: SendRateLimiter;
  private readonly now: () => number;
  private readonly maySend: (() => boolean) | null;
  private readonly handlers = new Set<(e: EngineEvent) => void>();
  private readonly cloudHandlers = new Set<(e: CloudEvent) => void>();
  /** chatJid -> last inbound wamid, used for read receipts and typing indicators. */
  private readonly lastInbound = new Map<string, string>();
  /** dedupe: a change may be delivered more than once; its events must not be emitted twice. */
  private readonly seen = new Set<string>();
  private running = false;

  constructor(opts: CloudApiAdapterOptions = {}) {
    this.graph =
      opts.graph ??
      new GraphClient({
        accessToken: opts.accessToken ?? '',
        fetch: opts.fetch ?? (() => Promise.reject(new Error('no fetch'))),
      });
    this.phoneNumberId = opts.phoneNumberId ?? null;
    this.window = opts.window ?? new WindowTracker();
    this.limiter = opts.rateLimiter ?? new SendRateLimiter();
    this.now = opts.now ?? Date.now;
    this.maySend = opts.maySend ?? null;
  }

  // ------------------------------------------------------------ lifecycle

  /** There is no socket: the Cloud API is always reachable, so start/stop only flag state. */
  async start(): Promise<void> {
    this.running = true;
  }

  /** Keeps the onboarded number: the next start() is open at once. */
  async stop(): Promise<void> {
    this.running = false;
  }

  /** Logging out of a coexistence number is done by the partner, not by us (plan 5.1). */
  async logout(): Promise<void> {
    throw new CapabilityError('logout');
  }

  async requestPairingCode(): Promise<string> {
    throw new CapabilityError('pairing code');
  }

  /** The active business phone number id, once known. */
  get phoneId(): string | null {
    return this.phoneNumberId;
  }

  // ------------------------------------------------------------ sending

  /** The account a request is made for: the injected value, else the one learned from a webhook change. */
  private phoneFor(chatJid: string, changePhoneNumberId?: string | null): string {
    const id = changePhoneNumberId ?? this.phoneNumberId;
    if (id === null || id === '') throw new CapabilityError(`no phone number for ${chatJid.slice(chatJid.indexOf('@') + 1)}`);
    return id;
  }

  async sendText(chatJid: string, text: string, opts?: SendTextOptions): Promise<{ waMessageId: string }> {
    const to = cloudRecipient(chatJid);
    // 24 h customer-service window (plan 5.1): free-form text only inside it.
    this.window.assertOpen(chatJid, this.now());
    // R11: exactly one sending channel per number; the switch machine owns this flag.
    if (this.maySend !== null && !this.maySend()) throw new CapabilityError('sends held during switch');
    await this.limiter.acquire();
    const phoneNumberId = this.phoneFor(chatJid);
    const sendOpts = opts?.quotedId !== undefined ? { quotedId: opts.quotedId } : undefined;
    return this.graph.sendText(phoneNumberId, to, text, sendOpts);
  }

  /** One Graph request per id, in order. */
  async markRead(chatJid: string, waMessageIds: string[]): Promise<void> {
    cloudRecipient(chatJid);
    const phoneNumberId = this.phoneFor(chatJid);
    for (const id of waMessageIds) await this.graph.markRead(phoneNumberId, id);
  }

  /** Typing needs the client's last wamid; with none there is nothing to answer, so it is a no-op. */
  async sendPresence(chatJid: string, kind: 'composing' | 'paused'): Promise<void> {
    cloudRecipient(chatJid);
    if (kind !== 'composing') return;
    const waMessageId = this.lastInbound.get(chatJid);
    if (waMessageId === undefined) return;
    const phoneNumberId = this.phoneFor(chatJid);
    await this.graph.typing(phoneNumberId, waMessageId);
  }

  async deleteForEveryone(): Promise<void> {
    throw new CapabilityError('delete for everyone');
  }

  async fetchGroups(): Promise<GroupInfo[]> {
    return [];
  }

  // ------------------------------------------------------------ media

  /** raw is EngineEvent.message.raw (a CloudRaw): GET the media id, then the short-lived url. */
  async downloadMedia(raw: unknown): Promise<Buffer> {
    const cloud = raw as CloudRaw | null | undefined;
    const mediaId = cloud && typeof cloud === 'object' ? cloud.mediaId : null;
    if (typeof mediaId !== 'string' || mediaId === '') throw new CapabilityError('media');
    const media = await this.graph.getMedia(mediaId);
    return this.graph.downloadUrl(media.url);
  }

  // ------------------------------------------------------------ events

  on(handler: (e: EngineEvent) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  /** Cloud-only events (account_update, sent, send_failed, contact_sync, ...). Returns unsubscribe. */
  onCloud(handler: (e: CloudEvent) => void): () => void {
    this.cloudHandlers.add(handler);
    return () => {
      this.cloudHandlers.delete(handler);
    };
  }

  /**
   * One stored webhook change -> events. Inbound live client messages open/extend the 24 h window and
   * buy the chat its last wamid. Own echoes and history are emitted for storage but never counted as
   * client activity (plan 5.1: only a client message opens the window).
   */
  handleChange(change: WebhookChange): CloudEvent[] {
    if (change && typeof change === 'object' && this.phoneNumberId === null && change.phoneNumberId) {
      this.phoneNumberId = change.phoneNumberId;
    }
    const events = mapChange(change);
    const emitted: CloudEvent[] = [];
    for (const e of events) {
      if (e.type === 'message' && e.source === 'live' && !e.message.fromMe) {
        const wamid = e.message.waId;
        if (wamid !== '' && this.seen.has(`m:${wamid}`)) continue;
        if (wamid !== '') this.seen.add(`m:${wamid}`);
        this.window.noteInbound(e.message.chatJid, this.now());
        if (wamid !== '') this.lastInbound.set(e.message.chatJid, wamid);
      } else if (e.type === 'unsupported_notice') {
        if (this.seen.has(`u:${e.waMessageId}`)) continue;
        this.seen.add(`u:${e.waMessageId}`);
      }
      emitted.push(e);
      this.emit(e);
    }
    return emitted;
  }

  private emit(e: CloudEvent): void {
    if (isEngineEvent(e)) {
      for (const h of [...this.handlers]) {
        try {
          h(e);
        } catch {
          // a failing listener must not break the webhook path
        }
      }
      return;
    }
    for (const h of [...this.cloudHandlers]) {
      try {
        h(e);
      } catch {
        // same for cloud listeners
      }
    }
  }

  /** Whether a free-form message may be sent now (for the UI and the outbox). */
  windowState(chatJid: string) {
    return this.window.state(chatJid, this.now());
  }

  /** Handy for the outbox: checks the window without sending. */
  assertWindowOpen(chatJid: string): void {
    cloudRecipient(chatJid);
    this.window.assertOpen(chatJid, this.now());
  }

  /** re-export so callers do not need types.ts for the common error. */
  static get templateRequired(): typeof TemplateRequiredError {
    return TemplateRequiredError;
  }
}
