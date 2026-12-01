// Embedded Signup (Coexistence) backend steps (plan 5.3; r10 dual-channel steps 4-7; S6-meta notes).
// Contract: packages/meta-adapter/test/embedded-signup.test.ts header comment.
// Rules honoured here:
//  - the Graph client is injected (GraphApi): no real Meta call, no fetch of our own;
//  - every step drives the switch state machine (switch-machine.ts) with its events and runs only the
//    effects it asks for, so the Web/official channel invariant (R11) stays in one place;
//  - contacts sync (smb_app_state_sync) then history sync run each EXACTLY ONCE. A request is recorded
//    in the progress only after Meta answered it with a request id, and the progress also keeps a ledger
//    of the calls Meta answered, so a retried request can never become a second once-only call
//    (smb_app_data runs once per sync type: a re-run needs offboarding and full re-onboarding, r09).
//    Meta documents no "sync already ran" answer: every Graph error (including HTTP 400 without a code)
//    is thrown as a typed failure that leaves the sync undone and resumable;
//  - the agent's checklist (plan 5.3 step 1) is never assumed: run() takes checklistAccepted and
//    refuses to start from web_linked without it, with no Graph call and no code exchange;
//  - the access token goes straight to the injected TokenSaver; only a reference is kept and returned;
//  - a failure leaves a resumable progress; resume() never repeats a once-only sync. Failures are typed;
//    their messages carry step names and Graph codes only, never a token or message text (none is ever
//    passed to this module).
import {
  GraphError,
  META_CODES,
  type GraphApi,
  type PhoneStatus,
  type SwitchEvent,
  type SwitchSnapshot,
} from './types';
import { initialSnapshot, transition } from './switch-machine';

// ---------------------------------------------------------------- token reference

/**
 * Takes the exchanged access token. `accountId`/`wabaId` say which tenant the reference belongs to.
 * The saver is the ONLY place the token goes: nothing here stores, logs or returns it. The store keeps
 * its own copy of the waba id, so a reference lost in a crash can never point another tenant's token at
 * this one.
 */
export type TokenSaver = (ref: { accountId: string; wabaId: string }, accessToken: string) => Promise<void>;

/** What callers keep instead of the token. The token itself is never in here. */
export interface TokenRef {
  tokenRef: string;
  accountId: string;
  wabaId: string;
}

/** A saved token reference as the persisted progress holds it (forced onto this account/WABA). */
export interface SavedTokenRef extends TokenRef {
  saved: true;
}

/** Progress kept between attempts so a failure can be resumed. Ids and counters only, no secrets. */
export interface SignupProgress {
  accountId: string;
  snapshot: SwitchSnapshot;
  /** the Embedded Signup code (valid 5 minutes), kept only until the exchange succeeds */
  code: string | null;
  /** set once the exchange succeeded and the token went to the saver */
  token: SavedTokenRef | null;
  /** ledger of the once-only calls that were actually answered (never reset on resume) */
  calls: { contacts: boolean; history: boolean };
}

export type SignupStep = 'exchange' | 'subscribe' | 'contacts_sync' | 'history_sync' | 'verify';

// ---------------------------------------------------------------- errors

function messageOf(e: unknown): string {
  if (e instanceof GraphError) return e.message; // http=, code= only: no token, no body
  if (e instanceof EmbeddedSignupError) return e.message; // our own codes only
  const name = e instanceof Error ? e.name : typeof e;
  return `error=${name}`; // never the underlying text: it could carry a URL or a secret
}

/** A step failed. `retryable` is true when a later attempt may succeed (rate limit, 5xx, network). */
export class EmbeddedSignupError extends Error {
  constructor(
    readonly step: SignupStep,
    /** Graph code when Meta answered with an error, else null */
    readonly code: number | null,
    readonly retryable: boolean,
  ) {
    super(`embedded_signup_failed:${step}:code=${code ?? 'none'}`);
    this.name = 'EmbeddedSignupError';
  }
}

/** Graph answered ok but the answer is unusable (missing request id, missing token, wrong state). */
export class SignupContractError extends Error {
  constructor(readonly step: SignupStep, readonly detail: string) {
    super(`embedded_signup_contract:${step}:${detail}`);
    this.name = 'SignupContractError';
  }
}

/** The number is not on Coexistence Cloud API yet (or not on the Business app at all). */
export class NumberNotVerifiedError extends Error {
  constructor(readonly isOnBizApp: boolean, readonly platformType: string | null) {
    super(`number_not_verified:biz_app=${isOnBizApp}:platform=${platformType ?? 'none'}`);
    this.name = 'NumberNotVerifiedError';
  }
}

/**
 * The state machine refused an event (wrong state, or a once-only sync already requested). The
 * snapshot is unchanged, so the stored progress stays exactly as it was.
 */
export class SignupStateError extends Error {
  constructor(readonly code: string, readonly state: SwitchSnapshot['state']) {
    super(`embedded_signup_state:${code}:${state}`);
    this.name = 'SignupStateError';
  }
}

// ---------------------------------------------------------------- runner

export interface EmbeddedSignupOptions {
  graph: GraphApi;
  /** the injected token saver: the only destination of the access token */
  saveToken: TokenSaver;
  nowMs: () => number;
  /** the account this signup belongs to (id only) */
  accountId: string;
}

export type SignupOutcome = 'api_active' | 'coexist_onboarded';

/** What run()/resume() answered. `snapshot === progress.snapshot`: persist it as the resume point. */
export interface SignupResult {
  progress: SignupProgress;
  /** present exactly when the number reached api_active */
  token: TokenRef | null;
  outcome: SignupOutcome;
}

/** Wraps a step failure: Graph errors keep their code and retryability, nothing else leaks through. */
function fail(step: SignupStep, e: unknown): EmbeddedSignupError | SignupContractError {
  if (e instanceof SignupContractError) return e;
  if (e instanceof GraphError) return new EmbeddedSignupError(step, e.code, e.retryable);
  // an exchange rejected by the token saver, or anything unexpected: may be retried
  return new EmbeddedSignupError(step, null, true);
}

const stepOf = (syncType: 'smb_app_state_sync' | 'history'): SignupStep => (syncType === 'history' ? 'history_sync' : 'contacts_sync');

/** Opaque id kept when a once-only sync was answered but its request id never reached the machine. */
const lostId = (phoneNumberId: string | null): string => `lost-${phoneNumberId ?? 'none'}`;

/** True when nothing changed except the verify answer (the sync progress is what the loop drives). */
function sameSnapshot(a: SwitchSnapshot, b: string): boolean {
  const { verified: _a, ...restA } = a;
  const { verified: _b, ...restB } = JSON.parse(b) as SwitchSnapshot;
  return JSON.stringify(restA) === JSON.stringify(restB);
}

/**
 * The Embedded Signup backend steps for one account, against an injected GraphApi.
 *
 *   const runner = new EmbeddedSignupRunner({ graph, saveToken, nowMs: Date.now, accountId });
 *   const p = initProgress(accountId);           // persist this (crypto/DB) between attempts
 *   const r = await runner.run(p, { code, wabaId, phoneNumberId });   // or runner.resume(p) after a failure
 *
 * The progress is mutated in place, so every attempt must be given the progress of the last one: that is
 * what keeps each once-only sync to one call across retries. Save the TokenRef next to it.
 */
export class EmbeddedSignupRunner {
  constructor(private readonly opts: EmbeddedSignupOptions) {}

  /**
   * r10 steps 4-7 in order: exchange the code (step 5), subscribe our app to the WABA, signup_finished,
   * contacts sync, then history sync, verify the number. `input` holds the assets from the Embedded
   * Signup session event (FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING: waba_id, phone_number_id, code) and
   * the agent's own answer to the checklist (plan 5.3 step 1).
   */
  async run(
    p: SignupProgress,
    input: { code: string; wabaId: string; phoneNumberId: string; checklistAccepted: boolean },
  ): Promise<SignupResult> {
    // plan 5.3 step 1: the checklist is the agent's decision, never assumed. Without it from web_linked
    // nothing is done: the state machine refuses the start, no Graph call is made and no code is exchanged.
    if (p.snapshot.state === 'web_linked' && !input.checklistAccepted) {
      throw new SignupStateError('checklist_not_accepted', p.snapshot.state);
    }
    try {
      if (!p.code && !p.token) p.code = input.code;
      // step 1-4 of plan 5.3: consent, then Meta's unlink of our Web socket, then the signup assets.
      // A progress resumed mid-signup is already unlink_pending; from web_linked the start signup
      // holds sends and expects the (normal) Web close, but only when the checklist was accepted.
      if (p.snapshot.state === 'web_linked' || p.snapshot.state === 'unlink_pending') {
        this.apply(p, { type: 'start_signup', checklistAccepted: input.checklistAccepted });
      }
      // a stored id always belongs to the account (the store never trusts a reference from another tenant)
      this.apply(p, { type: 'signup_finished', wabaId: input.wabaId, phoneNumberId: input.phoneNumberId });
      if (!p.token) await this.exchange(p, input.wabaId);
      await this.subscribe(p);
      await this.driveCoexist(p);
    } finally {
      // the code is short-lived and single-use: dropped as soon as the exchange succeeded
      if (p.token) p.code = null;
    }
    return this.finish(p);
  }

  /**
   * Continues a failed run from its saved progress. A sync the machine already saw answered is never
   * repeated; without a recorded request id (lost after Meta answered), the saved progress is retried in
   * order: contacts before history, then an unfinished verify. A sync request that Meta refused is a
   * typed failure and leaves the work undone, so the history sync stays resumable until Meta answers ok.
   */
  async resume(p: SignupProgress): Promise<SignupResult> {
    const s = p.snapshot;
    if (s.state === 'api_active') return this.finish(p);
    if (s.state !== 'coexist_onboarded') throw new SignupStateError(`not_resumable:${s.state}`, s.state);
    await this.driveCoexist(p);
    return this.finish(p);
  }

  /** The 24-hour window check (alert_sync_deadline_missed at most once). Safe to call at any time. */
  tick(p: SignupProgress): SignupResult {
    this.apply(p, { type: 'tick' });
    return this.finish(p);
  }

  // ------------------------------------------------------------ internals

  private finish(p: SignupProgress): SignupResult {
    const t = p.token;
    const active = p.snapshot.state === 'api_active';
    return {
      progress: p,
      token: active && t ? { tokenRef: t.tokenRef, accountId: t.accountId, wabaId: t.wabaId } : null,
      outcome: active ? 'api_active' : 'coexist_onboarded',
    };
  }

  /** Applies one event; a refused event is an error, not progress: the snapshot stays as it was. */
  private apply(p: SignupProgress, e: SwitchEvent): SwitchSnapshot {
    const r = transition(p.snapshot, e, this.opts.nowMs());
    if (!r.ok) throw new SignupStateError(r.error, p.snapshot.state);
    p.snapshot = r.snapshot;
    return r.snapshot;
  }

  /** Step 4 (r10 step 5): the token goes to the saver; only a reference into the saved progress remains. */
  private async exchange(p: SignupProgress, wabaId: string): Promise<void> {
    if (!p.code) throw new SignupContractError('exchange', 'no_code');
    let accessToken: string;
    try {
      ({ accessToken } = await this.opts.graph.exchangeCode(p.code));
    } catch (e) {
      throw fail('exchange', e); // the code stays: Meta answered nothing, so the retry may still exchange it
    }
    // Meta answered: the code is spent now. Drop it before anything else can fail, so a stored progress
    // never keeps the short-lived code after it was exchanged (it is never retried at Meta either).
    p.code = null;
    if (!accessToken) throw new SignupContractError('exchange', 'no_token');
    try {
      await this.opts.saveToken({ accountId: p.accountId, wabaId }, accessToken);
    } catch (e) {
      throw fail('exchange', e); // the code is single-use: the runner gives up, a human re-runs Embedded Signup
    }
    p.token = { tokenRef: `meta-token:${p.accountId}:${wabaId}`, accountId: p.accountId, wabaId, saved: true };
  }

  /** Step 5: subscribe our app to the WABA so its webhooks arrive. Idempotent on Meta's side. */
  private async subscribe(p: SignupProgress): Promise<void> {
    const t = p.token;
    if (!t) throw new SignupContractError('subscribe', 'no_token');
    try {
      await this.opts.graph.subscribeApp(t.wabaId);
    } catch (e) {
      throw fail('subscribe', e);
    }
  }

  /**
   * Steps 6-7: contacts sync, then history sync (each once), THEN verify the number (r10 step 7). The
   * loop re-runs after every advance so history always follows contacts. A failed verify leaves those
   * syncs recorded, so a resumed attempt never sends a once-only request again.
   */
  private async driveCoexist(p: SignupProgress): Promise<void> {
    for (;;) {
      const before = JSON.stringify(p.snapshot);
      if (p.snapshot.state === 'api_active') return;
      await this.advanceSyncs(p);
      // verify after the syncs; the machine records the answer, so a loop re-run must not re-check it
      if (!p.snapshot.verified) await this.verify(p);
      if (sameSnapshot(p.snapshot, before)) return; // nothing this step can advance any more
    }
  }

  /** Requests the missing sync(s), contacts strictly before history. Never calls a sync twice. */
  private async advanceSyncs(p: SignupProgress): Promise<void> {
    const s = p.snapshot;
    if (s.contactsRequestId && s.historyRequestId) return;
    if (!s.contactsRequestId) {
      // a contacts answer was seen but its id never recorded: adopt an opaque id (kept for support),
      // because the once-only call must not be made a second time
      if (p.calls.contacts) this.apply(p, { type: 'contacts_sync_requested', requestId: lostId(s.phoneNumberId) });
      else await this.requestSync(p, 'smb_app_state_sync');
    }
    if (p.snapshot.contactsRequestId && !p.snapshot.historyRequestId) {
      if (p.calls.history) this.apply(p, { type: 'history_sync_requested', requestId: lostId(p.snapshot.phoneNumberId) });
      else await this.requestSync(p, 'history');
    }
  }

  /**
   * One smb_app_data call (r10 step 6). The request id is recorded through the machine only AFTER Meta
   * answered, so the machine never believes an unanswered call was accepted. A request that failed with a
   * Graph error did not run and stays resumable; an answer without a request id is a broken contract.
   */
  private async requestSync(p: SignupProgress, syncType: 'smb_app_state_sync' | 'history'): Promise<void> {
    const step = stepOf(syncType);
    const phoneNumberId = p.snapshot.phoneNumberId;
    if (!phoneNumberId) throw new SignupContractError(step, 'no_phone_number_id');
    let requestId: string;
    try {
      ({ requestId } = await this.opts.graph.smbAppData(phoneNumberId, syncType));
    } catch (e) {
      // Meta documents no "already ran" answer: every Graph error is a typed, resumable failure and the
      // ledger is left untouched, so p.calls records only calls Meta answered with success.
      throw fail(step, e);
    }
    // ledger first: a call Meta answered counts as done even if its id never arrived
    p.calls[syncType === 'history' ? 'history' : 'contacts'] = true;
    if (!requestId) throw new SignupContractError(step, 'no_request_id'); // the call ran; the ledger remembers it
    this.apply(p, { type: syncType === 'history' ? 'history_sync_requested' : 'contacts_sync_requested', requestId });
  }

  /** r10 step 7: is_on_biz_app must be true and platform_type CLOUD_API (switch-machine rule). */
  private async verify(p: SignupProgress): Promise<void> {
    const phoneNumberId = p.snapshot.phoneNumberId;
    if (!phoneNumberId) throw new SignupContractError('verify', 'no_phone_number_id');
    let status: PhoneStatus;
    try {
      status = await this.opts.graph.phoneStatus(phoneNumberId);
    } catch (e) {
      throw fail('verify', e);
    }
    if (!(status.isOnBizApp && status.platformType === 'CLOUD_API')) {
      // the machine stays unverified (resumable); the caller re-checks with resume() until Meta catches up
      this.apply(p, { type: 'verified', isOnBizApp: status.isOnBizApp, platformType: status.platformType });
      throw new NumberNotVerifiedError(status.isOnBizApp, status.platformType);
    }
    this.apply(p, { type: 'verified', isOnBizApp: true, platformType: status.platformType });
  }
}

/** Fresh progress for one account (Web mode, nothing exchanged yet). Persist the returned object. */
export function initProgress(accountId: string): SignupProgress {
  return {
    accountId,
    snapshot: initialSnapshot(),
    code: null,
    token: null,
    calls: { contacts: false, history: false },
  };
}

/** Copies saved progress (e.g. loaded from storage) without sharing the caller's object. */
export function cloneProgress(p: SignupProgress): SignupProgress {
  return {
    accountId: p.accountId,
    snapshot: { ...p.snapshot },
    code: p.code,
    token: p.token ? { ...p.token } : null,
    calls: { ...p.calls },
  };
}

export { initialSnapshot } from './switch-machine';
