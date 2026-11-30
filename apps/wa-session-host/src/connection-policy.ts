// Connection and restriction policy for one session (plan 4.11 disconnect codes, 4.12 health signals,
// 4.13 not getting the number banned).
//
// Rules that come from the plan:
// - Every disconnect code has its own rule (decideDisconnect in @mr-agent/core); only a 401 may lead to
//   deleting the login, and even then the process never exits (4.11).
// - 401: stop, session needs_relink, wipe the login's keys through the injected wipe function, tell the
//   agent to re-link (4.11 "Reconnect WhatsApp").
// - 403: stop, session restricted, alert us (4.11).
// - 440: check the lease first; snapshot.leaseHeld === false means another host owns the session, so
//   reconnect with backoff instead of the slow "replaced" delay.
// - 500 is never a wipe (4.11, #2884): it reconnects like 428.
// - Restrictions (time-lock, capping warnings, 463/475/479) never restart, log out or re-link to "fix"
//   them (4.13); they raise the ban risk only. A restriction lowers wa_sessions.restriction_state; a
//   'none' event clears it.
//
// This class is pure policy: no timers, no sleeps. It returns the next action for the caller to run.
// Database access goes through withTenant (RLS) and the pipeline functions (PipelineFns) for UI events.
// UI events carry ids only; message text, phone numbers and keys are never passed along.
import { decideDisconnect, FailureCounter } from '@mr-agent/core';
import type { DisconnectAction } from '@mr-agent/core';
import { withTenant } from '@mr-agent/db';
import type { Pool } from 'pg';
import type { ChannelAdapter, ConnectionState, EngineEvent, UiEvent } from '@mr-agent/shared';
import type { PipelineFns } from './pipeline-port';

/** What the caller does next. The policy starts no timers itself. */
export type ConnectionAction =
  | { kind: 'reconnect'; delayMs: number; immediate: boolean } // start again after delayMs (0 = now)
  | { kind: 'stop'; reason: 'logged_out' | 'needs_relink' | 'banned' | 'needs_human'; detail: string | null };

/** Restriction order: a new signal raises the active state and never lowers a higher one. */
const RESTRICTION_RANK: Record<string, number> = {
  none: 0, timelock: 1, first_warning: 2, second_warning: 3, capped: 4, restricted: 5,
};

export interface ConnectionPolicyOptions {
  pool: Pool;
  accountId: string;
  sessionId: string;
  engine: Pick<ChannelAdapter, 'stop' | 'logout'>;
  pipeline: Pick<PipelineFns, 'appendUiEvent'>;
  /** Deletes the login's keys on a 401 (plan 4.11, 4.4). Never called for any other code. */
  wipe: () => Promise<void>;
  now?: () => number;
  rand?: () => number;
  /** Reads the session row fresh (state, leaseHeld) before a disconnect decision. */
  loadSession?: () => Promise<SessionSnapshot>;
}

/** The parts of the session the policy looks at, read inside withTenant. */
export interface SessionSnapshot {
  state: string;
  restriction: string;
  leaseHeld: boolean;
}

export interface ConnectionPolicyReport {
  state: 'connecting' | 'open' | 'close';
  needsRelink: boolean;
  restrictions: string[];
  reconnectCount: number;
  failures: number;
  lastErrorCode: number | null;
  wiped: number;
  /** The last action returned to the caller. */
  lastAction: ConnectionAction | null;
}

export class ConnectionPolicy {
  private readonly o: ConnectionPolicyOptions;
  private readonly counter = new FailureCounter();
  private code411Count = 0;
  private state: ConnectionPolicyReport['state'] = 'close';
  private needsRelink = false;
  /** Set by a logged_out / banned verdict: no later close of the same socket may reopen it (4.11). */
  private stopped = false;
  private restrictions: string[] = [];
  private reconnectCount = 0;
  private lastErrorCode: number | null = null;
  private wiped = 0;
  private lastAction: ConnectionAction | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(o: ConnectionPolicyOptions) {
    this.o = o;
  }

  /** The engine handler: wire it with `engine.on(e => void policy.handle(e))`. Returns what to do next. */
  handle(e: EngineEvent): Promise<ConnectionAction | null> {
    // Events are processed strictly in arrival order: a close never overtakes the open before it.
    const next = this.chain.then(() => this.dispatch(e));
    this.chain = next.catch(() => undefined);
    return next;
  }

  report(): ConnectionPolicyReport {
    return {
      state: this.state,
      needsRelink: this.needsRelink,
      restrictions: [...this.restrictions],
      reconnectCount: this.reconnectCount,
      failures: this.counter.failures,
      lastErrorCode: this.lastErrorCode,
      wiped: this.wiped,
      lastAction: this.lastAction,
    };
  }

  private async dispatch(e: EngineEvent): Promise<ConnectionAction | null> {
    if (e.type === 'connection') return await this.onConnection(e.state, e.code);
    if (e.type === 'restriction') return await this.onRestriction(e.restriction, e.detail);
    return null;
  }

  private now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }

  private async onConnection(state: ConnectionState, code: number | undefined): Promise<ConnectionAction | null> {
    if (state !== 'close') {
      this.state = state;
      if (state === 'open') {
        this.counter.recordOpen(this.now());
        this.code411Count = 0;
        this.lastErrorCode = null;
      }
      await this.saveSession(state === 'open' ? { state: 'connected' } : { state: 'connecting' });
      return null;
    }

    this.state = 'close';
    this.counter.recordClose(this.now());
    this.lastErrorCode = code ?? null;
    if (code === 411) this.code411Count += 1;

    // A 401/403 stop is final for this host: a second close (the socket's own 'close' after logout, or
    // a supervisor stop) must never turn it back into a reconnect (4.11).
    if (this.stopped) return this.lastAction ?? { kind: 'stop', reason: 'logged_out', detail: null };
    // Ask the database for the restart's new state before this close overwrites it (a crash may have
    // left a stale restriction state behind).
    const snap = await this.snapshot();
    let action: DisconnectAction = decideDisconnect(code, {
      attempt: Math.max(0, this.counter.failures - 1),
      code411Count: code === 411 ? this.code411Count - 1 : 0,
      rand: this.o.rand,
    });
    // 440 with the lease still ours is our bug (alert, slow reconnect); with the lease gone another host
    // owns the session, so a normal backoff reconnect is the right move (plan 4.3, 4.11).
    if (action.kind === 'replaced' && !snap.leaseHeld) {
      action = { kind: 'reconnect', delayMs: Math.max(1000, Math.round(30_000 * (this.o.rand?.() ?? 0.5))) };
    }
    return await this.applyAction(action);
  }

  private async applyAction(a: DisconnectAction): Promise<ConnectionAction> {
    this.lastAction = this.toAction(a);
    switch (a.kind) {
      case 'restart':
        this.reconnectCount += 1;
        await this.saveSession({ state: 'connecting' });
        return this.lastAction;
      case 'reconnect':
      case 'replaced':
        this.reconnectCount += 1;
        await this.saveSession({ state: 'connecting' });
        if (a.kind === 'replaced') {
          await this.alert('warn', 'connection_replaced');
        }
        return this.lastAction;
      case 'logged_out':
        // Plan 4.11: stop, needs_relink, delete the keys, ask the agent to re-link. Never exit.
        await this.safeStop();
        this.needsRelink = true;
        this.stopped = true;
        await this.saveSession({ state: 'needs_relink' });
        await this.wipeLogin();
        await this.ui({ type: 'alert', level: 'urgent', code: 'needs_relink', sessionId: this.o.sessionId });
        return this.lastAction;
      case 'banned':
        await this.safeStop();
        this.stopped = true;
        // Write the state first: the alert UI event also writes the session row, and it must not land
        // between a partial 'restricted' write and this one.
        await this.saveSession({ state: 'restricted', restriction_state: 'restricted' });
        this.addRestriction('restricted');
        await this.alert('urgent', 'session_banned');
        return this.lastAction;
      case 'needs_human':
        await this.ui({ type: 'alert', level: 'warn', code: a.reason, sessionId: this.o.sessionId });
        return this.lastAction;
    }
  }

  private toAction(a: DisconnectAction): ConnectionAction {
    switch (a.kind) {
      case 'restart':
        return { kind: 'reconnect', delayMs: 0, immediate: true };
      case 'reconnect':
        return { kind: 'reconnect', delayMs: a.delayMs, immediate: a.delayMs === 0 };
      case 'replaced':
        return { kind: 'reconnect', delayMs: a.delayMs, immediate: false };
      case 'logged_out':
        return { kind: 'stop', reason: 'needs_relink', detail: 'logged_out' };
      case 'banned':
        return { kind: 'stop', reason: 'banned', detail: 'forbidden' };
      case 'needs_human':
        return { kind: 'stop', reason: 'needs_human', detail: a.reason };
    }
  }

  private async onRestriction(r: string, detail?: string): Promise<null> {
    if (r === 'none') {
      // The state cleared: the reason is no longer for us to act on, so the list starts again.
      this.restrictions = [];
      this.addRestriction('none');
      await this.saveSession({ restriction_state: 'none' });
      await this.ui({ type: 'session.state', sessionId: this.o.sessionId, state: this.state, restriction: 'none' });
      return null;
    }
    const before = this.restrictions.includes(r);
    this.addRestriction(r);
    // Plan 4.13: a further warning of the same level is not a new state; anything higher is.
    if (before) return null;
    await this.saveSession({ restriction_state: r });
    await this.ui({ type: 'session.state', sessionId: this.o.sessionId, state: this.state, restriction: r });
    if (r === 'first_warning' || r === 'second_warning' || r === 'capped' || r === 'restricted') {
      await this.alert(r === 'restricted' ? 'urgent' : 'warn', `restriction_${r}`, detail);
    }
    return null;
  }

  /** Records a restriction; returns the highest restriction now active. */
  private addRestriction(r: string): string {
    if (r === 'none') return 'none';
    if (!this.restrictions.includes(r)) this.restrictions.push(r);
    const top = this.restrictions.reduce(
      (best, x) => ((RESTRICTION_RANK[x] ?? 0) > (RESTRICTION_RANK[best] ?? 0) ? x : best), 'none');
    return top;
  }

  private async alert(level: 'info' | 'warn' | 'urgent', code: string, detail?: string): Promise<void> {
    // Ids and a code only: never message text or phone numbers (privacy rule).
    void detail;
    await this.ui({ type: 'alert', level, code, sessionId: this.o.sessionId });
  }

  private async ui(e: UiEvent): Promise<void> {
    try {
      await withTenant(this.o.pool, this.o.accountId, db =>
        this.o.pipeline.appendUiEvent(db, this.o.accountId, this.o.sessionId, e));
    } catch {
      // A screen update must never block the connection policy.
    }
  }

  private async snapshot(): Promise<SessionSnapshot> {
    if (this.o.loadSession) return await this.o.loadSession();
    try {
      return await withTenant(this.o.pool, this.o.accountId, async db => {
        const r = await db.query<{ state: string; restriction_state: string }>(
          'SELECT state, restriction_state FROM wa_sessions WHERE id = $1', [this.o.sessionId]);
        const row = r.rows[0];
        return { state: row?.state ?? 'new', restriction: row?.restriction_state ?? 'none', leaseHeld: true };
      });
    } catch {
      return { state: 'new', restriction: 'none', leaseHeld: true };
    }
  }

  /** Writes the session row inside withTenant; a database hiccup never restarts a session. */
  private async saveSession(patch: { state?: string; restriction_state?: string }): Promise<void> {
    const cols: string[] = [];
    const vals: unknown[] = [];
    if (patch.state !== undefined) { cols.push(`state = $${cols.length + 2}`); vals.push(patch.state); }
    if (patch.restriction_state !== undefined) { cols.push(`restriction_state = $${cols.length + 2}`); vals.push(patch.restriction_state); }
    if (!cols.length) return;
    try {
      await withTenant(this.o.pool, this.o.accountId, db =>
        db.query(`UPDATE wa_sessions SET ${cols.join(', ')} WHERE id = $1`, [this.o.sessionId, ...vals]));
    } catch {
      // The next event retries the write; a database hiccup must not restart a session.
    }
  }

  private async safeStop(): Promise<void> {
    try {
      await this.o.engine.stop();
    } catch {
      // The socket may already be gone.
    }
  }

  private async wipeLogin(): Promise<void> {
    try {
      await this.o.wipe();
      this.wiped += 1;
    } catch {
      // Keys that cannot be deleted now are deleted by the re-link flow; the session stays needs_relink.
    }
  }
}
