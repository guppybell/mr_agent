// Lead-written. BaileysEngine: the real WhatsApp Web engine behind ChannelAdapter (plan 4.3).
// Socket settings follow the table in plan 4.3 exactly. Events are read through sock.ev.process
// (one batch per tick) and mapped to EngineEvent with core normalizeMessage.
// Never log message content, phone numbers or keys: only ids, codes and counts.
import makeWASocket, {
  Browsers, DisconnectReason, downloadMediaMessage, makeCacheableSignalKeyStore, proto,
} from 'baileys';
import type {
  BaileysEventMap, CacheStore, GroupMetadata, PossiblyExtendedCacheStore, WAMessage, WAMessageKey, WASocket, WAVersion,
} from 'baileys';
import type { Boom } from '@hapi/boom';
import { HttpsProxyAgent } from 'https-proxy-agent';
import pino, { type Logger } from 'pino';
import type { Agent } from 'node:https';
import { normalizeMessage, type Restriction } from '@mr-agent/core';
import type { ChannelAdapter, EngineEvent, GroupInfo, SendTextOptions } from '@mr-agent/shared';
import type { PgAuthState } from './auth-store';
import type { GroupMetadataCache } from './redis-cache';

/** WhatsApp Web version pinned with Baileys 7.0.0-rc14 (plan 4.3: never fetch the latest at connect). */
export const PINNED_WA_VERSION: WAVersion | undefined = undefined; // undefined = the version bundled with rc14

export interface BaileysEngineOptions {
  auth: PgAuthState;
  /** Looks up a message we stored (encrypted raw) for WhatsApp's resend system. */
  getMessage: (key: WAMessageKey) => Promise<proto.IMessage | undefined>;
  groupCache: GroupMetadataCache;
  retryCache?: CacheStore;
  devicesCache?: PossiblyExtendedCacheStore;
  /** Only the first link asks the phone for full history (plan 4.5). */
  firstLink: boolean;
  /**
   * This session's egress proxy URL (plan 4.14). `null` = this session has no proxy record (dev only).
   * When a proxy record exists but the agent cannot be built, the engine refuses to start (fail closed).
   */
  proxyUrl: string | null;
  requireProxy?: boolean;
  logger?: Logger;
  version?: WAVersion;
}

const RECEIPT: Record<number, 'delivered' | 'read' | 'played'> = {
  [proto.WebMessageInfo.Status.DELIVERY_ACK]: 'delivered',
  [proto.WebMessageInfo.Status.READ]: 'read',
  [proto.WebMessageInfo.Status.PLAYED]: 'played',
};

export function toGroupInfo(g: GroupMetadata, meJids: string[]): GroupInfo {
  const participants = (g.participants ?? []).map(p => ({
    jid: p.id,
    altJid: (p.id.endsWith('@lid') ? p.phoneNumber : p.lid) ?? null,
    admin: p.admin ?? null,
  }));
  const me = participants.find(p => meJids.includes(p.jid) || (p.altJid !== null && meJids.includes(p.altJid)));
  return {
    jid: g.id,
    subject: g.subject ?? '',
    size: g.size ?? participants.length,
    announce: g.announce === true,
    agentIsAdmin: me?.admin === 'admin' || me?.admin === 'superadmin',
    participants,
    ephemeralSec: g.ephemeralDuration ?? null,
    parentJid: g.linkedParent ?? null,
  };
}

export function cappingToRestriction(status: string | undefined): Restriction | null {
  switch (status) {
    case 'NONE': return 'none';
    case 'FIRST_WARNING': return 'first_warning';
    case 'SECOND_WARNING': return 'second_warning';
    case 'CAPPED': return 'capped';
    default: return null;
  }
}

/** Status codes on failed sends that mean a restriction (plan 4.13), not a routine error. */
export function sendErrorRestriction(err: unknown): Restriction | null {
  const code = (err as Boom)?.output?.statusCode ?? (err as { data?: { code?: number } })?.data?.code;
  const text = String((err as Error)?.message ?? '');
  if (code === 463 || /\b463\b/.test(text)) return 'timelock';
  if (code === 475 || /\b475\b/.test(text)) return 'capped';
  if (code === 479 || /\b479\b/.test(text)) return 'restricted';
  return null;
}

export class BaileysEngine implements ChannelAdapter {
  readonly channel = 'web' as const;
  #o: BaileysEngineOptions;
  #sock: WASocket | null = null;
  #handlers = new Set<(e: EngineEvent) => void>();
  #log: Logger;
  #agent: Agent | undefined;
  #unsub: (() => void) | null = null;
  /** True once WhatsApp has replayed what arrived while we were offline (plan 4.3 "two readiness states"). */
  caughtUp = false;

  constructor(o: BaileysEngineOptions) {
    this.#o = o;
    this.#log = o.logger ?? pino({ level: 'silent' });
    if (o.proxyUrl) {
      // Baileys types both settings as an https.Agent (Socket.d.ts); HttpsProxyAgent extends it.
      try { this.#agent = new HttpsProxyAgent(o.proxyUrl) as Agent; }
      catch { throw new Error('proxy agent could not be built; refusing to connect directly'); }
    } else if (o.requireProxy) {
      throw new Error('session requires a proxy but none is configured; refusing to connect directly');
    }
  }

  on(handler: (e: EngineEvent) => void): () => void {
    this.#handlers.add(handler);
    return () => { this.#handlers.delete(handler); };
  }

  #emit(e: EngineEvent): void {
    for (const h of [...this.#handlers]) {
      try { h(e); } catch (err) { this.#log.error({ type: e.type, err: (err as Error).name }, 'engine handler failed'); }
    }
  }

  async start(): Promise<void> {
    if (this.#sock) await this.stop();
    const { state, saveCreds } = this.#o.auth;
    const sock = makeWASocket({
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, this.#log) },
      version: this.#o.version ?? PINNED_WA_VERSION,
      logger: this.#log,
      browser: Browsers.macOS('Desktop'),
      markOnlineOnConnect: false,
      syncFullHistory: this.#o.firstLink,
      // Baileys skips FULL chunks by default even with syncFullHistory (plan 4.5): accept everything
      // except on-demand pushes we did not ask for.
      shouldSyncHistoryMessage: () => true,
      shouldIgnoreJid: jid => jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast'),
      getMessage: this.#o.getMessage,
      cachedGroupMetadata: jid => this.#o.groupCache.get(jid),
      msgRetryCounterCache: this.#o.retryCache,
      userDevicesCache: this.#o.devicesCache,
      maxMsgRetryCount: 5,
      retryRequestDelayMs: 250,
      emitOwnEvents: true,
      enableAutoSessionRecreation: true,
      keepAliveIntervalMs: 30_000,
      connectTimeoutMs: 20_000,
      defaultQueryTimeoutMs: 60_000,
      agent: this.#agent,
      fetchAgent: this.#agent,
    });
    this.#sock = sock;
    this.caughtUp = false;
    this.#unsub = sock.ev.process(async events => {
      if (this.#sock !== sock) return;                     // a replaced socket must not emit
      if (events['creds.update']) await saveCreds();
      await this.#handle(sock, events);
    });
  }

  async #handle(sock: WASocket, ev: Partial<BaileysEventMap>): Promise<void> {
    const u = ev['connection.update'];
    if (u) {
      if (u.qr) this.#emit({ type: 'connection', state: 'connecting', qr: u.qr });
      if (u.connection === 'close') {
        const code = (u.lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
        this.#emit({ type: 'connection', state: 'close', code });
      } else if (u.connection) {
        this.#emit({ type: 'connection', state: u.connection });
      }
      if (u.receivedPendingNotifications) this.caughtUp = true;
      if (u.reachoutTimeLock) {
        this.#emit({ type: 'restriction', restriction: u.reachoutTimeLock.isActive ? 'timelock' : 'none', detail: 'reachout_timelock' });
      }
    }
    const cap = ev['message-capping.update'];
    if (cap) {
      const r = cappingToRestriction(cap.capping_status);
      if (r) this.#emit({ type: 'restriction', restriction: r, detail: 'message_capping' });
    }
    const hist = ev['messaging-history.set'];
    if (hist) {
      for (const m of hist.lidPnMappings ?? []) this.#emit({ type: 'identity', lid: m.lid, pn: m.pn });
      for (const c of hist.contacts ?? []) if (c.lid && c.phoneNumber) this.#emit({ type: 'identity', lid: c.lid, pn: c.phoneNumber });
      // History arrives newest-first (plan 4.5): emit oldest-first.
      const msgs = [...(hist.messages ?? [])].sort((a, b) => Number(a.messageTimestamp ?? 0) - Number(b.messageTimestamp ?? 0));
      for (const raw of msgs) this.#emitMessage(raw, 'history');
      this.#emit({ type: 'history_progress', percent: hist.progress ?? null, done: hist.isLatest === true });
    }
    const status = ev['messaging-history.status'];
    if (status) this.#emit({ type: 'history_progress', percent: status.status === 'complete' ? 100 : null, done: status.status === 'complete' });
    const map = ev['lid-mapping.update'];
    if (map) this.#emit({ type: 'identity', lid: map.lid, pn: map.pn });
    for (const c of ev['contacts.upsert'] ?? []) if (c.lid && c.phoneNumber) this.#emit({ type: 'identity', lid: c.lid, pn: c.phoneNumber });
    const up = ev['messages.upsert'];
    if (up) for (const raw of up.messages) this.#emitMessage(raw, 'live');
    for (const m of ev['messages.update'] ?? []) {
      const s = m.update.status;
      const status = typeof s === 'number' ? RECEIPT[s] : undefined;
      if (status && m.key.remoteJid && m.key.id) this.#emit({ type: 'receipt', chatJid: m.key.remoteJid, waMessageId: m.key.id, status, byJid: null });
    }
    for (const r of ev['message-receipt.update'] ?? []) {
      const status = r.receipt.playedTimestamp ? 'played' : r.receipt.readTimestamp ? 'read' : r.receipt.receiptTimestamp ? 'delivered' : null;
      if (status && r.key.remoteJid && r.key.id) this.#emit({ type: 'receipt', chatJid: r.key.remoteJid, waMessageId: r.key.id, status, byJid: r.receipt.userJid ?? null });
    }
    const groups = ev['groups.upsert'];
    if (groups?.length) {
      await this.#o.groupCache.setMany(groups);
      this.#emit({ type: 'groups', groups: groups.map(g => toGroupInfo(g, this.#meJids(sock))) });
    }
    for (const g of ev['groups.update'] ?? []) {
      if (!g.id) continue;
      await this.#o.groupCache.del(g.id);
      const part: Partial<GroupInfo> & { jid: string } = { jid: g.id };
      if (g.subject !== undefined) part.subject = g.subject;
      if (g.announce !== undefined) part.announce = g.announce === true;
      if (g.ephemeralDuration !== undefined) part.ephemeralSec = g.ephemeralDuration ?? null;
      this.#emit({ type: 'group_update', group: part });
    }
    const gp = ev['group-participants.update'];
    if (gp) {
      await this.#o.groupCache.del(gp.id);
      this.#emit({ type: 'group_update', group: { jid: gp.id } });
    }
  }

  #emitMessage(raw: WAMessage, source: 'live' | 'history'): void {
    const message = normalizeMessage(raw);
    if (message) this.#emit({ type: 'message', source, message, raw });
  }

  #meJids(sock: WASocket): string[] {
    const me = sock.user;
    if (!me) return [];
    const strip = (j: string) => j.replace(/:\d+@/, '@');
    return [me.id, me.lid].filter((j): j is string => !!j).map(strip);
  }

  #need(): WASocket {
    if (!this.#sock) throw new Error('not connected');
    return this.#sock;
  }

  async stop(): Promise<void> {
    const sock = this.#sock;
    this.#sock = null;
    if (!sock) return;
    this.#unsub?.();
    this.#unsub = null;
    try { sock.end(undefined); } catch { /* already closed */ }
    this.#emit({ type: 'connection', state: 'close' });
  }

  async logout(): Promise<void> {
    const sock = this.#need();
    await sock.logout();
    await this.stop();
  }

  async requestPairingCode(phoneE164Digits: string): Promise<string> {
    const digits = phoneE164Digits.replace(/\D/g, '');
    if (!/^\d{8,15}$/.test(digits)) throw new Error('phone must be 8-15 digits with country code');
    return this.#need().requestPairingCode(digits);
  }

  async sendText(chatJid: string, text: string, opts?: SendTextOptions): Promise<{ waMessageId: string }> {
    const sock = this.#need();
    const quoted = opts?.quotedId ? await this.#quoted(chatJid, opts.quotedId) : undefined;
    const sent = await sock.sendMessage(chatJid, { text, mentions: opts?.mentions }, quoted ? { quoted } : undefined);
    const id = sent?.key.id;
    if (!id) throw new Error('send returned no message id');
    return { waMessageId: id };
  }

  async #quoted(chatJid: string, id: string): Promise<WAMessage | undefined> {
    const message = await this.#o.getMessage({ remoteJid: chatJid, id, fromMe: false });
    return message ? { key: { remoteJid: chatJid, id }, message } : undefined;
  }

  async markRead(chatJid: string, waMessageIds: string[]): Promise<void> {
    // Only readMessages (plan 4.10): it respects the agent's read-receipt privacy setting.
    await this.#need().readMessages(waMessageIds.map(id => ({ remoteJid: chatJid, id, fromMe: false })));
  }

  async sendPresence(chatJid: string, kind: 'composing' | 'paused'): Promise<void> {
    await this.#need().sendPresenceUpdate(kind, chatJid);
  }

  async deleteForEveryone(chatJid: string, waMessageId: string): Promise<void> {
    await this.#need().sendMessage(chatJid, { delete: { remoteJid: chatJid, id: waMessageId, fromMe: true } });
  }

  async fetchGroups(): Promise<GroupInfo[]> {
    const sock = this.#need();
    const all = Object.values(await sock.groupFetchAllParticipating());
    await this.#o.groupCache.setMany(all);
    return all.map(g => toGroupInfo(g, this.#meJids(sock)));
  }

  async downloadMedia(raw: unknown): Promise<Buffer> {
    const sock = this.#need();
    return downloadMediaMessage(raw as WAMessage, 'buffer', {}, { logger: this.#log, reuploadRequest: sock.updateMediaMessage });
  }
}

export { DisconnectReason };
