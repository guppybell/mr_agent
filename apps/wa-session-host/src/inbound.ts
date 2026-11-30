// Inbound messages: the privacy gate, chat resolution, ingest with the duplicate key, the encrypted raw
// copy for BaileysEngine's getMessage, media at once for one-to-one, lifecycle (revoke / edit / timer),
// and view-once. Plan 8.2 steps 1-3, 4.7, 4.8, 4.16; contract docs/sessions/S1-connector.md.
//
// Order of one incoming message (never reordered):
//   1. gate     - isPrivate(canonical chat, alt) read from Redis/Postgres BEFORE any text is used, logged
//                 or stored. Private: nothing is stored, nothing logged, no events, no queues. A gate
//                 failure drops the message at once (fail closed, never stored, never retried).
//   2. resolve  - canonicalChatJid (4.7): one person never gets two chats.
//   3. revoke / edit / timer changes touch what is stored; view-once is dropped here (4.16, 4.8).
//   4. ingest   - PipelineFns.ingestMessage inside withTenant (duplicate key in message_keys).
//   5. store    - encrypted raw copy in wa_raw_messages; expiry from the chat timer; media for dm live.
//   6. events   - appendUiEvent with ids only; never message text.
// Never miss (8.2): steps 2-6 run in their own transaction and are retried with bounded backoff on a
// transient failure; messages of one chat are stored in arrival order (the engine handler is not awaited).
// A message that fails every attempt is reported through onFailed and returns 'error'.
// Never log message text, phone numbers, tokens or keys: ids and counts only.
import type { Pool, PoolClient } from 'pg';
import type { NormalizedMessage } from '@mr-agent/core';
import { aad, seal, open } from '@mr-agent/wa-engine';
import type { DataKeys, KeyContext } from '@mr-agent/wa-engine';
import { withTenant } from '@mr-agent/db';
import type { EngineEvent, GroupInfo, MediaJob, UiEvent } from '@mr-agent/shared';
import type { PipelineFns } from './pipeline-port';
import { PrivateChatList } from './private-list';
import type { RedisClient } from './private-list';
import { saveMedia, shouldDownloadNow } from './media';
import type { MediaStore } from './media';
import { canonicalChatJid, recordIdentity } from './identity';
import { applyEdit, applyRevoke, scheduleExpiry, setChatTimer, sweepExpired } from './lifecycle';
import type { DraftInvalidator } from './lifecycle';
import { applyGroupUpdate, getGroup, saveGroups } from './groups-store';

// JSON-safe encoding for the raw copy, the same convention as Baileys' BufferJSON (a Buffer becomes
// { type: 'Buffer', data: [...] }), so a re-read hands Baileys the same object it stored. Written out
// here because the host package never imports 'baileys' directly (see src/identity.ts).
type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function encodeValue(v: unknown): Json {
  if (Buffer.isBuffer(v)) return { type: 'Buffer', data: [...v] };
  if (Array.isArray(v)) return v.map(encodeValue);
  if (v && typeof v === 'object' && v.constructor === Object) {
    const out: { [k: string]: Json } = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (x !== undefined) out[k] = encodeValue(x);
    return out;
  }
  if (v === undefined) return null;
  if (v === null || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') return v;
  return String(v);
}

function decodeValue(v: Json): unknown {
  if (Array.isArray(v)) return v.map(decodeValue);
  if (v && typeof v === 'object') {
    const obj = v as { [k: string]: Json };
    if (obj.type === 'Buffer' && Array.isArray(obj.data)) return Buffer.from(obj.data as number[]);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(obj)) out[k] = decodeValue(x);
    return out;
  }
  return v;
}

/** Encodes a value so Buffers survive the JSON round trip. */
function encodeRaw(v: unknown): string {
  return JSON.stringify(encodeValue(v));
}

/** Decodes what encodeRaw wrote. */
function decodeRaw(s: string): unknown {
  return decodeValue(JSON.parse(s) as Json);
}

/** The engine seam used here (BaileysEngine or FakeEngine implement all of it). */
export interface InboundEngine {
  readonly channel: 'web' | 'cloud';
  on(handler: (e: EngineEvent) => void): () => void;
  downloadMedia(raw: unknown): Promise<Buffer>;
  deleteForEveryone(chatJid: string, waMessageId: string): Promise<void>;
  fetchGroups(): Promise<GroupInfo[]>;
  /**
   * Resolves when no engine event is queued in the wrapper's chain (gatedEngine: a message waiting on the
   * privacy read). Optional: a plain engine has no such chain and nothing to wait for (8.2 never miss).
   */
  idle?(): Promise<void>;
}

export interface InboundOptions {
  /** App-role pool; every query runs through withTenant (RLS). */
  pool: Pool;
  accountId: string;
  sessionId: string;
  redis: RedisClient;
  keys: DataKeys;
  pipeline: PipelineFns;
  engine: InboundEngine;
  /** The 'media' bucket store. Without it, media is downloaded for one-to-one but no pointer is written. */
  media?: MediaStore;
  /** Instance key for the private-list Redis entry ('' in production). */
  cachePrefix?: string;
  privateListTtlSec?: number;
  /** Handler for engine connection / restriction / history_progress / groups events. */
  onEngineEvent?: (e: EngineEvent) => void;
  /** Called for media taken on demand (plan 8.2 step 7: the media queue, deterministic job id). */
  onMediaJob?: (job: MediaJob) => void;
  /** Gap between one-to-one media downloads (ms); default 100. */
  mediaGapMs?: number;
  /** How drafts are marked stale on revoke / edit. */
  drafts?: DraftInvalidator;
  /**
   * Gaps between the attempts to store one message (plan 8.2: never miss). Length = retries: four gaps
   * mean five attempts in all. Default [100, 500, 2000] ms; tests pass [] for no waits.
   */
  retryDelaysMs?: number[];
  /** Injectable wait between attempts (tests pass an immediate one). */
  sleep?: (ms: number) => Promise<void>;
  /** Called after the last failed attempt with ids only (wa_message_id, source, attempts, error message). */
  onFailed?: (f: InboundFailure) => void;
}

export interface InboundHandleResult {
  status: 'inserted' | 'duplicate' | 'dropped_private' | 'handled' | 'ignored' | 'error';
  chatId?: string;
  messageId?: string;
  seq?: number | null;
}

type Kind = 'dm' | 'group';

interface ChatRow { id: string; jid: string; privacy: string }

const iso = (d: Date): string => d.toISOString();

/** A message that could not be stored after every attempt (ids and a message only, never its text). */
export interface InboundFailure {
  waMessageId: string;
  source: 'live' | 'history';
  attempts: number;
  error: string;
}

/** Bounded retries for a message store (plan 8.2: never miss). One gap per retry, then give up. */
const RETRY_DELAYS_MS = [100, 500, 2000];

const sleep = (ms: number): Promise<void> => new Promise<void>(r => setTimeout(r, ms));

/** The error for a log line or onFailed: its name and message only (an SQL error carries no row data). */
const errorName = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

/** A message whose store is running: its id and the promise the caller (and a redelivery) awaits. */
interface Pending {
  waMessageId: string;
  done: Promise<InboundHandleResult>;
}

export class Inbound {
  readonly opts: InboundOptions;
  readonly privateList: PrivateChatList;
  readonly ctx: KeyContext;
  /** One media download per message, in order (plan 4.8: one-to-one at once). */
  #mediaChain: Promise<unknown> = Promise.resolve();
  /** Messages in arrival order: each store starts only when the previous one has finished. */
  #chatChain: Map<string, Promise<void>> = new Map();
  /**
   * The queue key each jid has been seen under (a person's LID and phone id share one), so a message
   * arriving under the other id of the same person takes its place in the same queue (plan 4.7, 8.2).
   */
  #personKeys: Map<string, string> = new Map();
  /** The running store per message, so a retried delivery waits for it instead of racing it. */
  #pending: Map<string, Pending> = new Map();
  #unsub: (() => void) | null = null;
  #groupUpdates: Promise<void> = Promise.resolve();

  constructor(o: InboundOptions) {
    this.opts = o;
    this.ctx = { accountId: o.accountId, sessionId: o.sessionId };
    this.privateList = new PrivateChatList(o.redis, o.sessionId, o.privateListTtlSec, o.cachePrefix ?? '');
  }

  get prefix(): string {
    return this.opts.cachePrefix ?? '';
  }

  get mediaGapMs(): number {
    return this.opts.mediaGapMs ?? 100;
  }

  get keys(): DataKeys {
    return this.opts.keys;
  }

  private tx<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    return withTenant(this.opts.pool, this.opts.accountId, fn);
  }

  /** Subscribes to the engine; message events go through the privacy gate on their own transaction. */
  start(): void {
    if (this.#unsub) return;
    this.#unsub = this.opts.engine.on(e => { void this.onEngineEvent(e); });
  }

  async stop(): Promise<void> {
    this.#unsub?.();
    this.#unsub = null;
    await this.#groupUpdates.catch(() => {});
  }

  async refreshPrivateList(): Promise<void> {
    await this.tx(db => this.privateList.refresh(db));
  }

  async invalidatePrivateList(): Promise<void> {
    await this.privateList.invalidate();
  }

  /**
   * Drainable engine event handler: resolves once the event is stored (or dropped by the gate).
   * Throwing never leaves a promise in the void.
   */
  async onEngineEvent(e: EngineEvent): Promise<void> {
    switch (e.type) {
      case 'message':
        await this.handleMessage(e.message, { source: e.source, raw: e.raw });
        return;
      case 'groups':
        await this.#groupWrite(db => saveGroups(db, this.opts.accountId, this.opts.sessionId, e.groups, { reconcile: true }));
        return;
      case 'group_update':
        await this.#groupWrite(db => applyGroupUpdate(db, this.opts.accountId, this.opts.sessionId, e.group));
        return;
      default:
        this.opts.onEngineEvent?.(e);
    }
  }

  /** Group writes are serialised so a bootstrap never overwrites a newer update's members. */
  #groupWrite(fn: (db: PoolClient) => Promise<unknown>): Promise<void> {
    const next = this.#groupUpdates.then(() => this.tx(db => fn(db)).then(() => undefined));
    this.#groupUpdates = next.catch(() => {});
    return this.#groupUpdates;
  }

  /**
   * One message: privacy gate first, then resolve, then store (plan 8.2 steps 1-3). Resolves with the
   * pipeline status; never throws for a message that could not be stored (returns 'error' after the last
   * attempt, which is also reported through onFailed).
   *
   * Never miss (8.2): each attempt runs in its own transaction, so a transient database or Redis failure
   * rolls back cleanly and the whole message is tried again after a bounded backoff. The callers do not
   * await the engine handler, so stores are serialised per chat: a later message of the same chat waits
   * for the earlier one and then takes the next seq. A privacy-check failure is never retried: fail
   * closed, the message is dropped and never stored.
   *
   * Order is reserved synchronously on call (8.2 keep order): before the gate's first await, the message
   * takes its place in its chat's queue, so a later arrival (whose gate may be faster) can never overtake
   * it. The gate itself still runs, in its own transaction and with no retry, before anything is stored.
   */
  async handleMessage(m: NormalizedMessage, src: { source: 'live' | 'history'; raw?: unknown }): Promise<InboundHandleResult> {
    const dm = !m.isGroup && !m.fromMe;
    // A resent message is answered by its own running store (this also keeps its place, so it never
    // overtakes another one). Everything before the first await in this method runs synchronously.
    const running = this.#pending.get(m.waId);
    if (running) return await running.done;

    // Per-chat arrival order: the store starts only when the chat's previous one (and this message's own
    // gate) has finished. A person's LID and phone id are one queue: a message under the phone id waits
    // for the one under the LID that arrived first, or both would claim a seq in gate-finish order.
    const done = this.#enqueue(m, dm, () => this.#gatedStore(m, src, dm));
    this.#pending.set(m.waId, { waMessageId: m.waId, done });
    void done.then(
      () => { if (this.#pending.get(m.waId)?.done === done) this.#pending.delete(m.waId); },
      () => { if (this.#pending.get(m.waId)?.done === done) this.#pending.delete(m.waId); },
    );
    return await done;
  }

  /**
   * Reserves one message's place in the order, synchronously. It waits for every tail its order keys hold
   * now (one person's ids share the `dm:` key of that person) and its tail replaces them, so anything
   * arriving later queues behind it. The tail also covers the gate, so the next message of a chat is not
   * gated (nor stored) before this one's answer is known.
   */
  #enqueue(m: NormalizedMessage, dm: boolean, work: () => Promise<InboundHandleResult>): Promise<InboundHandleResult> {
    // Groups and the agent's own messages keep their own chat queues; a dm is ordered per person.
    const ids = dm
      ? [...new Set([m.chatJid, m.senderJid, m.senderAltJid].filter((j): j is string => typeof j === 'string'))]
      : [];
    const primary = dm ? this.#personRoot(ids) : `${m.isGroup ? 'group' : 'chat'}:${m.chatJid}`;
    const keys = new Set([primary, ...(dm ? ids.map(j => `dm:${j}`) : [])]);
    if (dm) for (const j of ids) this.#personKeys.set(j, primary);
    const prevs = [...keys].map(k => this.#chatChain.get(k) ?? Promise.resolve());
    const done = Promise.all(prevs).then(work);
    const tail = done.then(() => { this.#release(tail); }, () => { this.#release(tail); });
    for (const k of keys) this.#chatChain.set(k, tail);
    return done;
  }

  /**
   * The queue key of one person (plan 4.7: one person, a LID and a phone id). The first queue one of the
   * message's ids was seen under wins, so a message that arrives under the other id of a person already
   * queued takes its place behind it instead of claiming a seq first.
   */
  #personRoot(ids: string[]): string {
    for (const j of ids) {
      const root = this.#personKeys.get(j);
      if (root) return root;
    }
    return `dm:${ids[0]}`;
  }

  /** Forgets a finished tail (when nothing newer took its place). */
  #release(tail: Promise<void>): void {
    for (const [k, t] of this.#chatChain) if (t === tail) this.#chatChain.delete(k);
  }

  /** The privacy gate, then the store with retries, in the place already reserved by handleMessage. */
  async #gatedStore(
    m: NormalizedMessage,
    src: { source: 'live' | 'history'; raw?: unknown },
    dm: boolean,
  ): Promise<InboundHandleResult> {
    try {
      // Step 1: the gate, in its own transaction and with no retry. A chat with no row of its own is
      // checked under every id it may have (the person's LID and phone id), so a private chat cannot slip
      // in under the other id. When the list cannot be read the error propagates: the caller fails closed.
      const incoming = dm ? await this.tx(db => canonicalChatJid(db, this.opts.sessionId, m.chatJid, m.senderAltJid ?? null)) : m.chatJid;
      const aliases = dm
        ? [...new Set([incoming, m.chatJid, m.senderAltJid, m.senderJid].filter((j): j is string => typeof j === 'string'))]
        : [m.chatJid];
      const isPrivate = await this.tx(async db => {
        for (const jid of aliases) if (await this.privateList.isPrivate(db, jid)) return true;
        return false;
      });
      // Private chats are not even resolved into a chats row: nothing is stored for them.
      if (isPrivate) return { status: 'dropped_private' };
    } catch (e) {
      // Fail closed: an unknown privacy answer drops the message and returns at once, never retried.
      console.warn('inbound: privacy gate failed, message dropped', m.waId, errorName(e));
      return { status: 'error' };
    }
    return await this.#storeWithRetry(m, src);
  }

  /**
   * Waits for every queued message store (tests and graceful stop). Repeat until both are empty: a message
   * still in the gate chain is not in #pending yet, and one entering it after idle() resolves is stored on
   * the next pass (8.2 never miss).
   */
  async drainMessages(): Promise<void> {
    let grew = true;
    while (grew) {
      const before = this.#pending.size;
      await this.opts.engine.idle?.();
      while (this.#pending.size) await Promise.allSettled([...this.#pending.values()].map(p => p.done));
      grew = this.#pending.size > 0 && this.#pending.size > before;
    }
  }

  #retryDelays(): number[] {
    return this.opts.retryDelaysMs ?? RETRY_DELAYS_MS;
  }

  /**
   * Stores one message with bounded backoff. Every attempt is a fresh transaction: a failure rolls it
   * back, and the retry writes the message from scratch. After the last attempt the failure is reported
   * through onFailed (ids and the error message only) and the status is 'error'.
   */
  async #storeWithRetry(m: NormalizedMessage, src: { source: 'live' | 'history'; raw?: unknown }): Promise<InboundHandleResult> {
    const kind: Kind = m.isGroup ? 'group' : 'dm';
    const delays = this.#retryDelays();
    const attempts = delays.length + 1;
    const wait = this.opts.sleep ?? sleep;
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await wait(delays[i - 1]);
      try {
        return await this.tx(db => this.#store(db, m, kind, src));
      } catch (e) {
        last = e;
        // Ids only: message text, phone numbers and secrets never reach a log line.
        console.warn('inbound: store attempt failed', m.waId, i + 1, attempts, errorName(e));
      }
    }
    const failure: InboundFailure = {
      waMessageId: m.waId,
      source: src.source,
      attempts,
      error: errorName(last),
    };
    try {
      this.opts.onFailed?.(failure);
    } catch (e) {
      console.error('inbound: onFailed threw', m.waId, errorName(e));
    }
    return { status: 'error' };
  }

  #rawKey(waId: string): Buffer {
    return aad('raw', this.opts.accountId, this.opts.sessionId, waId);
  }

  async #store(db: PoolClient, m: NormalizedMessage, kind: Kind, src: { source: 'live' | 'history'; raw?: unknown }): Promise<InboundHandleResult> {
    const chatJid = kind === 'dm' && !m.fromMe
      ? await canonicalChatJid(db, this.opts.sessionId, m.chatJid, m.senderAltJid ?? null)
      : m.chatJid;
    // Second look at the gate in this transaction (the cache may have been invalidated meanwhile).
    if (kind === 'dm' && !m.fromMe) {
      for (const jid of new Set([chatJid, m.chatJid, m.senderAltJid, m.senderJid].filter((j): j is string => typeof j === 'string'))) {
        if (await this.privateList.isPrivate(db, jid)) return { status: 'dropped_private' };
      }
    } else if (await this.privateList.isPrivate(db, chatJid)) {
      return { status: 'dropped_private' };
    }

    // Identity (4.7): the sender and its other id become one person. Best effort, but in Postgres a failed
    // statement aborts the whole transaction, so it runs under a SAVEPOINT: on a failure we roll back to
    // that point and the message still lands (a transient failure is retried by the caller instead).
    if (m.senderJid) {
      await db.query('SAVEPOINT inbound_identity');
      try {
        await recordIdentity(db, this.opts.accountId, this.opts.sessionId, {
          jid: m.senderJid, altJid: m.senderAltJid, name: m.pushName,
        });
        await db.query('RELEASE SAVEPOINT inbound_identity');
      } catch (e) {
        await db.query('ROLLBACK TO SAVEPOINT inbound_identity');
        console.warn('inbound: identity not recorded', m.waId, errorName(e));
      }
    }

    // Lifecycle first (4.16): the events touch rows that already exist.
    if (m.type === 'revoke') return await this.#revoke(db, m);
    if (m.type === 'edit') return await this.#edit(db, m, chatJid, kind, src);
    if (m.type === 'ephemeral_setting' && m.expirationSec !== null) {
      const chat = await db.query<ChatRow>('SELECT id, jid, privacy FROM chats WHERE session_id = $1 AND jid = $2',
        [this.opts.sessionId, chatJid]);
      if (chat.rows[0]) await setChatTimer({ db, accountId: this.opts.accountId, sessionId: this.opts.sessionId }, chat.rows[0].id, m.expirationSec);
    }

    // View-once is never stored (4.8, 4.16): no raw copy (it carries the media keys), no download, no
    // text. Only a placeholder row goes in, so a later revoke still finds a marker.
    const viewOnce = m.viewOnce;
    const text = viewOnce ? null : m.text;

    const waTs = new Date(m.tsSec * 1000);
    const res = await this.opts.pipeline.ingestMessage(db, this.opts.accountId, {
      sessionId: this.opts.sessionId,
      chatJid,
      chatKind: kind,
      waMessageId: m.waId,
      fromMe: m.fromMe,
      senderJid: m.senderJid,
      type: m.type,
      text,
      waTs,
      source: src.source,
    });
    if (res.status === 'dropped_private') return { status: 'dropped_private' };
    if (res.status === 'duplicate') return { status: 'duplicate', messageId: res.messageId };

    const chatId = res.chatId;
    const messageId = res.messageId;
    // Lifecycle markers (revoke/edit/setting/reaction) keep the allowed 'received' status; their type and
    // null text say what they are (001_core.sql messages_status_check).

    if (!viewOnce) {
      // Raw encrypted copy for BaileysEngine.getMessage (4.3).
      const { dek, version } = await this.keys.current(db, this.ctx);
      const raw = src.raw ?? { key: { id: m.waId, remoteJid: m.chatJid, fromMe: m.fromMe } };
      const blob = seal(dek, Buffer.from(encodeRaw(raw), 'utf8'), await this.#rawKey(m.waId));
      await db.query(
        `INSERT INTO wa_raw_messages (session_id, wa_message_id, account_id, ciphertext, dek_version)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (session_id, wa_message_id) DO NOTHING`,
        [this.opts.sessionId, m.waId, this.opts.accountId, blob, version]);
      // Disappearing messages: the chat's timer gives this message its expiry (4.16).
      await scheduleExpiry({ db, accountId: this.opts.accountId, sessionId: this.opts.sessionId }, chatId, messageId, waTs);
    }

    await this.#emit(db, { type: 'message.new', chatId, messageId });
    await this.#emit(db, { type: 'chat.updated', chatId });

    if (shouldDownloadNow(kind, src.source, { viewOnce, media: m.media })) {
      // One-to-one live: downloaded at once (4.8), in arrival order.
      const mt = m.media?.mimetype ?? null;
      const waId = m.waId;
      const messageRaw = src.raw;
      this.#enqueueMedia(() => this.#downloadNow(messageId, waId, messageRaw, mt));
    } else if (m.media && !viewOnce) {
      // Group or history: only on demand (4.8, 4.6); the media queue carries the job.
      this.opts.onMediaJob?.({ accountId: this.opts.accountId, sessionId: this.opts.sessionId, messageId });
    }
    return { status: 'inserted', chatId, messageId, seq: res.seq };
  }

  /** Runs media jobs one at a time, with the download gap between them. */
  #enqueueMedia(job: () => Promise<void>): void {
    const gap = this.mediaGapMs;
    this.#mediaChain = this.#mediaChain
      .then(() => job())
      .catch(() => { /* media failures are retried by the media queue, never by the pipeline */ })
      .then(() => new Promise<void>(r => setTimeout(r, gap)));
  }

  /** Waits for every queued media download (tests and graceful stop). */
  async drainMedia(): Promise<void> {
    await this.#mediaChain.catch(() => {});
  }

  /** One-to-one live media, downloaded at once into the 'media' bucket (plan 4.8). */
  async #downloadNow(messageId: string, waId: string, raw: unknown, mimetype: string | null): Promise<void> {
    const store = this.opts.media;
    if (!store) return;
    const bytes = await this.opts.engine.downloadMedia(raw ?? { key: { id: waId } });
    await this.tx(db => saveMedia(db, this.opts.accountId, this.opts.sessionId, messageId, bytes, mimetype, store));
  }

  async #revoke(db: PoolClient, m: NormalizedMessage): Promise<InboundHandleResult> {
    const target = m.targetId;
    if (target && m.fromMe) {
      // Our own copy is deleted for everyone on WhatsApp too, so the phone must agree (4.16).
      try { await this.opts.engine.deleteForEveryone(m.chatJid, target); } catch { /* the local delete still happens */ }
    }
    if (!target) return { status: 'ignored' };
    const media = this.opts.media
      ? async (_db: PoolClient, s3Key: string) => { await this.opts.media?.delete(s3Key); }
      : undefined;
    const r = await applyRevoke({ db, accountId: this.opts.accountId, sessionId: this.opts.sessionId }, target, {
      media, drafts: this.opts.drafts,
    });
    if (!r.revoked) return { status: 'ignored' };
    if (r.chatId && r.messageId) await this.#emit(db, { type: 'message.updated', chatId: r.chatId, messageId: r.messageId, status: 'deleted' });
    return { status: 'handled', chatId: r.chatId ?? undefined, messageId: r.messageId ?? undefined };
  }

  async #edit(db: PoolClient, m: NormalizedMessage, chatJid: string, kind: Kind, src: { source: 'live' | 'history'; raw?: unknown }): Promise<InboundHandleResult> {
    const target = m.targetId;
    if (!target) return { status: 'ignored' };
    const r = await applyEdit({ db, accountId: this.opts.accountId, sessionId: this.opts.sessionId }, target, m.text, { drafts: this.opts.drafts });
    if (r.edited) {
      if (r.chatId && r.messageId) await this.#emit(db, { type: 'message.updated', chatId: r.chatId, messageId: r.messageId, status: 'edited' });
      return { status: 'handled', chatId: r.chatId ?? undefined, messageId: r.messageId ?? undefined };
    }
    // Unknown target: the edited content lands as a placeholder row marked edited.
    const waTs = new Date(m.tsSec * 1000);
    const res = await this.opts.pipeline.ingestMessage(db, this.opts.accountId, {
      sessionId: this.opts.sessionId, chatJid, chatKind: kind, waMessageId: m.waId, fromMe: m.fromMe,
      senderJid: m.senderJid, type: 'edit', text: null, waTs, source: src.source,
    });
    if (res.status !== 'inserted') return { status: res.status };
    await db.query("UPDATE messages SET status = 'edited', edited = true WHERE id = $1", [res.messageId]);
    await this.#emit(db, { type: 'message.new', chatId: res.chatId, messageId: res.messageId });
    return { status: 'inserted', chatId: res.chatId, messageId: res.messageId, seq: res.seq };
  }

  /** Appends one UI event (ids only) inside the caller's transaction. */
  async #emit(db: PoolClient, e: UiEvent): Promise<number> {
    return await this.opts.pipeline.appendUiEvent(db, this.opts.accountId, this.opts.sessionId, e);
  }

  /** Group bootstrap / reconciliation (4.6): fetch from the engine, store, return the stored rows. */
  async refreshGroups(): Promise<void> {
    const groups = await this.opts.engine.fetchGroups();
    await this.#groupWrite(db => saveGroups(db, this.opts.accountId, this.opts.sessionId, groups, { reconcile: true }));
  }

  async group(jid: string) {
    return await this.tx(db => getGroup(db, this.opts.sessionId, jid));
  }

  /**
   * On-demand media (group or history, plan 4.8): decrypt the stored raw, hand it to the engine, store the
   * bytes and emit a 'chat.updated' (ids only). View-once has no raw and is refused.
   */
  async downloadMedia(messageId: string, mimetype: string | null = null): Promise<{ s3Key: string } | null> {
    const store = this.opts.media;
    if (!store) return null;
    const raw = await this.#getMessageById(messageId);
    if (!raw) return null;
    return await this.tx(async db => {
      const r = await db.query<{ id: string; chat_id: string }>(
        'SELECT id, chat_id FROM messages WHERE id = $1', [messageId]);
      const row = r.rows[0];
      if (!row) return null;
      const bytes = await this.opts.engine.downloadMedia(raw);
      const saved = await saveMedia(db, this.opts.accountId, this.opts.sessionId, row.id, bytes, mimetype, store);
      await this.#emit(db, { type: 'chat.updated', chatId: row.chat_id });
      return { s3Key: saved.s3Key };
    });
  }

  /** The engine's getMessage (4.3): the decrypted raw proto, or undefined. Never logs the content. */
  async getMessage(key: { remoteJid?: string | null; id?: string | null }): Promise<unknown> {
    const id = key?.id;
    if (!id) return undefined;
    return await this.tx(db => this.#openRaw(db, id));
  }

  async #openRaw(db: PoolClient, id: string): Promise<unknown> {
    const r = await db.query<{ ciphertext: Buffer; dek_version: number; account_id: string; session_id: string }>(
      'SELECT ciphertext, dek_version, account_id, session_id FROM wa_raw_messages WHERE session_id = $1 AND wa_message_id = $2',
      [this.opts.sessionId, id]);
    const row = r.rows[0];
    if (!row) return undefined;
    const dek = await this.keys.get(db, { accountId: row.account_id, sessionId: row.session_id }, row.dek_version);
    return decodeRaw(open(dek, row.ciphertext, aad('raw', row.account_id, row.session_id, id)).toString('utf8'));
  }

  async #getMessageById(messageId: string): Promise<unknown> {
    return await this.tx(async db => {
      const r = await db.query<{ wa_message_id: string | null }>('SELECT wa_message_id FROM messages WHERE id = $1', [messageId]);
      const id = r.rows[0]?.wa_message_id;
      if (!id) return undefined;
      return await this.#openRaw(db, id);
    });
  }

  /** Restriction signal (4.13): session state plus an alert, ids only. */
  async onRestriction(restriction: string): Promise<void> {
    try {
      await this.tx(async db => {
        await db.query('UPDATE wa_sessions SET restriction_state = $2, state = $3 WHERE id = $1',
          [this.opts.sessionId, restriction, restriction === 'none' ? 'connected' : 'restricted']);
        await this.#emit(db, { type: 'session.state', sessionId: this.opts.sessionId, state: restriction === 'none' ? 'connected' : 'restricted', restriction });
        if (restriction !== 'none') await this.#emit(db, { type: 'alert', level: 'warn', code: 'restriction', sessionId: this.opts.sessionId });
      });
    } catch { /* a restriction must never crash the host */ }
  }
}

/** Connection state changes reach the screens through ui_events (ids only). */
export async function emitSessionState(
  tx: <T>(fn: (db: PoolClient) => Promise<T>) => Promise<T>,
  o: { accountId: string; sessionId: string; pipeline: PipelineFns },
  state: string, restriction = 'none',
): Promise<void> {
  await tx(db => o.pipeline.appendUiEvent(db, o.accountId, o.sessionId, {
    type: 'session.state', sessionId: o.sessionId, state, restriction,
  }));
}

/** Maps an engine connection event to wa_sessions.state (401 means the phone unlinked us). */
export function sessionStateFor(e: Extract<EngineEvent, { type: 'connection' }>): string {
  if (e.state === 'open') return 'connected';
  if (e.state === 'connecting') return 'connecting';
  return e.code === 401 ? 'needs_relink' : 'stopped';
}

/** The expiry sweeper entry point (4.16): accounts_with_expired_messages, then sweepExpired per account. */
export async function sweepDueMessages(
  pool: Pool,
  mediaDelete?: (s3Key: string) => Promise<void>,
  now: Date = new Date(),
): Promise<{ accounts: number; messages: number; chats: string[] }> {
  const listAccounts = async (): Promise<string[]> => {
    const client = await pool.connect();
    try {
      const r = await client.query<{ id: string }>('SELECT accounts_with_expired_messages($1::timestamptz) AS id', [iso(now)]);
      return r.rows.map(x => x.id);
    } finally {
      client.release();
    }
  };
  const media = mediaDelete
    ? async (_db: PoolClient, s3Key: string) => { await mediaDelete(s3Key); }
    : undefined;
  return await sweepExpired(
    (accountId: string) => <T>(fn: (db: PoolClient) => Promise<T>) => withTenant(pool, accountId, fn),
    listAccounts,
    { now, media });
}
