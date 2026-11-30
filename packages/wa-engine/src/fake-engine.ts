// FakeEngine: a scriptable, in-memory ChannelAdapter for tests. No I/O, no timers except the
// macrotask used to echo our own sends. Contract: packages/wa-engine/test/fake-engine.test.ts.
import type { NormalizedMessage } from '@mr-agent/core';
import type {
  Channel,
  ChannelAdapter,
  ConnectionState,
  EngineEvent,
  GroupInfo,
  SendTextOptions,
} from '@mr-agent/shared';

export interface FakeEngineOptions {
  /** default true */
  autoOpen?: boolean;
  /** default true */
  echoSends?: boolean;
  /** default 'web' */
  channel?: Channel;
}

type IncomingSpec = Partial<NormalizedMessage> & { waId: string; chatJid: string };

export class FakeEngine implements ChannelAdapter {
  /** 'idle' before the first start() */
  state: ConnectionState | 'idle' = 'idle';
  startCount = 0;
  stopCount = 0;
  loggedOut = false;
  sent: { chatJid: string; text: string; opts?: SendTextOptions; waMessageId: string }[] = [];
  presence: { chatJid: string; kind: 'composing' | 'paused' }[] = [];
  reads: { chatJid: string; ids: string[] }[] = [];
  deleted: { chatJid: string; waMessageId: string }[] = [];
  pairingRequests: string[] = [];
  groups: GroupInfo[] = [];
  fetchGroupsCalls = 0;
  media = new Map<string, Buffer>();

  private readonly opts: FakeEngineOptions;
  private readonly listeners: ((e: EngineEvent) => void)[] = [];
  private readonly offline: IncomingSpec[] = [];
  private nextId = 1;
  private pendingFail: Error | null = null;

  constructor(opts?: FakeEngineOptions) {
    this.opts = opts ?? {};
  }

  get channel(): Channel {
    return this.opts.channel ?? 'web';
  }

  get handlerCount(): number {
    return this.listeners.length;
  }

  on(handler: (e: EngineEvent) => void): () => void {
    this.listeners.push(handler);
    return () => {
      const i = this.listeners.indexOf(handler);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  /** Delivers synchronously to every handler, in registration order; a throwing handler is isolated. */
  emit(e: EngineEvent): void {
    for (const h of [...this.listeners]) {
      try {
        h(e);
      } catch {
        // a failing test handler must not break the engine or the other handlers
      }
    }
  }

  open(): void {
    this.state = 'open';
    this.emit({ type: 'connection', state: 'open' });
  }

  close(code?: number): void {
    this.state = 'close';
    this.emit({ type: 'connection', state: 'close', code });
  }

  /** Builds a full NormalizedMessage from a partial spec, with the documented defaults. */
  private build(m: IncomingSpec): NormalizedMessage {
    const isGroup = m.isGroup ?? m.chatJid.endsWith('@g.us');
    const fromMe = m.fromMe ?? false;
    return {
      waId: m.waId,
      chatJid: m.chatJid,
      isGroup,
      fromMe,
      senderJid: m.senderJid !== undefined ? m.senderJid : fromMe ? null : m.chatJid,
      senderAltJid: m.senderAltJid ?? null,
      tsSec: m.tsSec ?? Math.floor(Date.now() / 1000),
      pushName: m.pushName ?? null,
      type: m.type ?? 'text',
      text: m.text ?? null,
      quotedId: m.quotedId ?? null,
      mentions: m.mentions ?? [],
      media: m.media ?? null,
      viewOnce: m.viewOnce ?? false,
      ephemeral: m.ephemeral ?? false,
      targetId: m.targetId ?? null,
      expirationSec: m.expirationSec ?? null,
    };
  }

  private emitMessage(m: IncomingSpec, source: 'live' | 'history'): NormalizedMessage {
    const message = this.build(m);
    this.emit({
      type: 'message',
      source,
      message,
      raw: { key: { id: message.waId, remoteJid: message.chatJid, fromMe: message.fromMe } },
    });
    return message;
  }

  receive(m: IncomingSpec, source: 'live' | 'history' = 'live'): NormalizedMessage {
    return this.emitMessage(m, source);
  }

  /** Held while stopped; emitted as live messages right after the next 'open' (via start()). */
  queueOffline(m: IncomingSpec): void {
    this.offline.push(m);
  }

  failNextSend(err: Error): void {
    this.pendingFail = err;
  }

  async start(): Promise<void> {
    this.startCount++;
    this.state = 'connecting';
    this.emit({ type: 'connection', state: 'connecting' });
    if (this.opts.autoOpen ?? true) this.open();
    const queued = this.offline.splice(0, this.offline.length);
    for (const m of queued) this.emitMessage(m, 'live');
  }

  private doStop(code?: number): void {
    this.stopCount++;
    this.close(code);
  }

  async stop(): Promise<void> {
    this.doStop(undefined);
  }

  async logout(): Promise<void> {
    this.loggedOut = true;
    this.doStop(401);
  }

  async requestPairingCode(phoneE164Digits: string): Promise<string> {
    this.pairingRequests.push(phoneE164Digits);
    return '12345678';
  }

  async sendText(
    chatJid: string,
    text: string,
    opts?: SendTextOptions,
  ): Promise<{ waMessageId: string }> {
    if (this.state !== 'open') throw new Error('not connected');
    if (this.pendingFail) {
      const err = this.pendingFail;
      this.pendingFail = null;
      throw err;
    }
    const waMessageId = `FAKE-${this.nextId++}`;
    this.sent.push({ chatJid, text, opts, waMessageId });
    if (this.opts.echoSends ?? true) {
      setTimeout(() => {
        this.receive({ waId: waMessageId, chatJid, fromMe: true, senderJid: null, type: 'text', text });
      }, 0);
    }
    return { waMessageId };
  }

  async markRead(chatJid: string, waMessageIds: string[]): Promise<void> {
    this.reads.push({ chatJid, ids: waMessageIds });
  }

  async sendPresence(chatJid: string, kind: 'composing' | 'paused'): Promise<void> {
    this.presence.push({ chatJid, kind });
  }

  async deleteForEveryone(chatJid: string, waMessageId: string): Promise<void> {
    this.deleted.push({ chatJid, waMessageId });
  }

  async fetchGroups(): Promise<GroupInfo[]> {
    this.fetchGroupsCalls++;
    return this.groups.map(g => ({ ...g, participants: g.participants.map(p => ({ ...p })) }));
  }

  async downloadMedia(raw: unknown): Promise<Buffer> {
    const id = (raw as { key?: { id?: unknown } } | null)?.key?.id;
    const buf = typeof id === 'string' ? this.media.get(id) : undefined;
    if (!buf) throw new Error('media not found');
    return buf;
  }
}
