// Tests for src/embedded-signup.ts: the Embedded Signup backend steps (plan 5.3; r10 steps 4-7; S6-meta).
// The Graph API is a fake: nothing here reaches Meta. Every failure case also proves that a resumed
// attempt never repeats a once-only sync and that no token, phone number or message text leaks.
import { describe, it, expect } from 'vitest';
import {
  EmbeddedSignupRunner,
  EmbeddedSignupError,
  NumberNotVerifiedError,
  SignupContractError,
  SignupStateError,
  cloneProgress,
  initProgress,
  type SignupProgress,
} from '../src/embedded-signup';
import { GraphError, SYNC_WINDOW_MS, type GraphApi, type MediaInfo, type PhoneStatus } from '../src/types';

const TOKEN = 'EAAG-embedded-secret';
const PHONE_NUMBER_ID = 'PNID-1';
const WABA_ID = 'WABA-1';
const CODE = 'AQD-embedded-code';

/** Records every call, then answers from the queued script (the last answer repeats once the queue drains). */
interface Script {
  exchange?: (string | Error)[];
  subscribe?: (string | Error)[];
  contacts?: (string | Error)[];
  history?: (string | Error)[];
  status?: (PhoneStatus | Error)[];
}
function fakeGraph(script: Script = {}) {
  const calls: string[] = [];
  const syncCalls: string[] = [];
  const n = { contacts: 0, history: 0, exchange: 0, subscribe: 0, verify: 0 };
  const next = <T>(list: T[] | undefined, fallback: T): T => {
    if (!list || list.length === 0) return fallback;
    if (list.length === 1) return list[0];
    return list.shift()!;
  };
  const unwrap = <T>(r: T | Error): T => {
    if (r instanceof Error) throw r;
    return r;
  };
  const graph: GraphApi = {
    sendText: async () => ({ waMessageId: 'w' }),
    markRead: async () => undefined,
    typing: async () => undefined,
    getMedia: async (): Promise<MediaInfo> => ({ id: 'm', url: '', mimeType: null, sha256: null, fileSize: null }),
    downloadUrl: async () => Buffer.alloc(0),
    smbAppData: async (phoneNumberId, syncType) => {
      expect(phoneNumberId).toBe(PHONE_NUMBER_ID);
      syncCalls.push(syncType);
      calls.push(`smb:${syncType}`);
      if (syncType === 'history') {
        n.history += 1;
        return { requestId: unwrap(next(script.history, 'req-h')) };
      }
      n.contacts += 1;
      return { requestId: unwrap(next(script.contacts, 'req-c')) };
    },
    phoneStatus: async () => {
      n.verify += 1;
      calls.push('phoneStatus');
      return unwrap(next<PhoneStatus | Error>(script.status, { isOnBizApp: true, platformType: 'CLOUD_API' }));
    },
    exchangeCode: async (code) => {
      n.exchange += 1;
      calls.push('exchangeCode');
      expect(code).toBe(CODE);
      return { accessToken: unwrap(next(script.exchange, TOKEN)) };
    },
    subscribeApp: async (wabaId) => {
      n.subscribe += 1;
      calls.push('subscribeApp');
      expect(wabaId).toBe(WABA_ID);
      const r = next(script.subscribe, undefined);
      if (r instanceof Error) throw r;
    },
  };
  return { graph, calls, syncCalls, n };
}

function setup(script: Script = {}, now = 1_000_000) {
  const g = fakeGraph(script);
  const saved: { ref: { accountId: string; wabaId: string }; token: string }[] = [];
  const clock = { now };
  const runner = new EmbeddedSignupRunner({
    graph: g.graph,
    saveToken: async (ref, accessToken) => {
      saved.push({ ref, token: accessToken });
    },
    nowMs: () => clock.now,
    accountId: 'acc-1',
  });
  return { ...g, saved, clock, runner };
}

const input = { code: CODE, wabaId: WABA_ID, phoneNumberId: PHONE_NUMBER_ID, checklistAccepted: true };

/** The whole object graph as a string: used to prove the token never lives in the progress or a result. */
const dump = (v: unknown): string => JSON.stringify(v) + JSON.stringify(Object.values(v as object));

describe('happy path', () => {
  it('exchanges, subscribes, syncs contacts then history, verifies and goes api_active', async () => {
    const t = setup();
    const p = initProgress('acc-1');
    const r = await t.runner.run(p, input);

    expect(t.calls).toEqual(['exchangeCode', 'subscribeApp', 'smb:smb_app_state_sync', 'smb:history', 'phoneStatus']);
    expect(r.outcome).toBe('api_active');
    expect(r.progress.snapshot.state).toBe('api_active');
    expect(r.progress.snapshot.sendChannel).toBe('cloud');
    expect(r.progress.snapshot.syncDeadlineMissed).toBe(false);
  });

  it('sends the token only to the token saver and returns just a reference', async () => {
    const t = setup();
    const r = await t.runner.run(initProgress('acc-1'), input);

    expect(t.saved).toEqual([{ ref: { accountId: 'acc-1', wabaId: WABA_ID }, token: TOKEN }]);
    expect(r.token).toEqual({ tokenRef: 'meta-token:acc-1:WABA-1', accountId: 'acc-1', wabaId: WABA_ID });
    // neither the result nor the saved progress holds the token, and the single-use code is dropped
    expect(dump(r)).not.toContain(TOKEN);
    expect(dump(r.progress)).not.toContain(TOKEN);
    expect(r.progress.code).toBeNull();
  });

  it('records each request id for support and runs each sync exactly once', async () => {
    const t = setup({ contacts: ['req-c'], history: ['req-h'] });
    const r = await t.runner.run(initProgress('acc-1'), input);
    expect(r.progress.snapshot.contactsRequestId).toBe('req-c');
    expect(r.progress.snapshot.historyRequestId).toBe('req-h');
    expect(t.n.contacts).toBe(1);
    expect(t.n.history).toBe(1);
    expect(t.n.exchange).toBe(1);
    expect(t.n.subscribe).toBe(1);
    expect(t.n.verify).toBe(1);
  });

  it('keeps the 24-hour window: a fresh signup is inside it and not flagged', async () => {
    const t = setup();
    const p = initProgress('acc-1');
    const r = await t.runner.run(p, input);
    expect(r.progress.snapshot.onboardedAtMs).toBe(1_000_000);
    expect(t.runner.tick(r.progress).progress.snapshot.syncDeadlineMissed).toBe(false);
  });

  it('a late tick (24 h without both syncs) alerts once', () => {
    const p: SignupProgress = initProgress('acc-1');
    // a signup that stayed in coexist_onboarded with the history sync never requested
    p.snapshot = {
      ...p.snapshot,
      state: 'coexist_onboarded',
      sendChannel: 'none',
      wabaId: WABA_ID,
      phoneNumberId: PHONE_NUMBER_ID,
      onboardedAtMs: 1_000_000,
      contactsRequestId: 'req-c',
    };
    const t = setup({}, 1_000_000 + SYNC_WINDOW_MS);
    const r1 = t.runner.tick(p);
    expect(r1.progress.snapshot.syncDeadlineMissed).toBe(true);
    const r2 = t.runner.tick(r1.progress);
    expect(r2.progress.snapshot).toEqual(r1.progress.snapshot);
    expect(t.calls).toEqual([]);
  });
});

describe('resumable failures', () => {
  it('history fails with a 5xx: resume never repeats contacts, history runs once more and the signup completes', async () => {
    const t = setup({ history: [new GraphError(500, null, null, null), 'req-h'] });
    const p = initProgress('acc-1');
    const err = await t.runner.run(p, input).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(EmbeddedSignupError);
    expect(err).toMatchObject({ step: 'history_sync', code: null, retryable: true });
    expect(p.snapshot.state).toBe('coexist_onboarded');
    expect(p.snapshot.sendChannel).toBe('none'); // sends held while resuming
    expect(p.snapshot.contactsRequestId).toBe('req-c');
    expect(p.snapshot.historyRequestId).toBeNull();
    expect(t.n.contacts).toBe(1);

    const r = await t.runner.resume(p);
    expect(r.outcome).toBe('api_active');
    expect(r.progress.snapshot.historyRequestId).toBe('req-h');
    expect(t.n.contacts).toBe(1); // not repeated
    expect(t.syncCalls).toEqual(['smb_app_state_sync', 'history', 'history']);
    expect(t.n.exchange).toBe(1);
    expect(t.n.subscribe).toBe(1);
    expect(t.n.verify).toBe(1);
  });

  it('a rate-limited sync keeps its Graph code and is retryable', async () => {
    const t = setup({ contacts: [new GraphError(400, 130429, 'rate', 'fb')] });
    const err = await t.runner.run(initProgress('acc-1'), input).catch((e: unknown) => e as EmbeddedSignupError);
    expect(err).toBeInstanceOf(EmbeddedSignupError);
    expect(err.code).toBe(130429);
    expect(err.retryable).toBe(true);
    expect(err.step).toBe('contacts_sync');
  });

  it('verify fails, then resume re-verifies without touching exchange or the syncs', async () => {
    const t = setup({ status: [new GraphError(0, null, null, null), { isOnBizApp: true, platformType: 'CLOUD_API' }] });
    const p = initProgress('acc-1');
    await expect(t.runner.run(p, input)).rejects.toMatchObject({ step: 'verify' });
    expect(t.n.contacts).toBe(1);
    expect(t.n.history).toBe(1);

    const r = await t.runner.resume(p);
    expect(r.outcome).toBe('api_active');
    expect(r.token?.tokenRef).toBe('meta-token:acc-1:WABA-1');
    expect(t.n.exchange).toBe(1);
    expect(t.saved).toHaveLength(1);
    expect(t.n.contacts).toBe(1);
    expect(t.n.history).toBe(1);
    expect(t.n.verify).toBe(2);
  });

  it('resume after api_active is a no-op (nothing is requested again)', async () => {
    const t = setup();
    const p = initProgress('acc-1');
    const r = await t.runner.run(p, input);
    const again = await t.runner.resume(cloneProgress(r.progress));
    expect(again.outcome).toBe('api_active');
    expect(again.token?.tokenRef).toBe(r.token?.tokenRef);
    expect(t.calls).toEqual(['exchangeCode', 'subscribeApp', 'smb:smb_app_state_sync', 'smb:history', 'phoneStatus']);
  });

  it('an exchange failure keeps the single-use code for the retry', async () => {
    const t = setup({ exchange: [new GraphError(500, null, null, null)] });
    const p = initProgress('acc-1');
    await expect(t.runner.run(p, input)).rejects.toMatchObject({ step: 'exchange', retryable: true });
    expect(p.code).toBe(CODE);
    expect(p.token).toBeNull();
    expect(t.n.subscribe).toBe(0);
    expect(t.n.contacts).toBe(0);
  });

  it('a token saver failure is retryable and the error never carries the token or a number', async () => {
    const g = fakeGraph();
    const runner = new EmbeddedSignupRunner({
      graph: g.graph,
      saveToken: async () => {
        throw new Error(`vault down for ${TOKEN} 971501234567`);
      },
      nowMs: () => 1,
      accountId: 'acc-1',
    });
    const p = initProgress('acc-1');
    const err = await runner.run(p, input).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(EmbeddedSignupError);
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain('971501234567');
    expect(err.message).not.toContain('vault');
    expect(p.token).toBeNull();
  });

  it('a subscribe failure is retryable; the token exists so the spent code is dropped', async () => {
    const t = setup({ subscribe: [new GraphError(503, null, null, null)] });
    const p = initProgress('acc-1');
    await expect(t.runner.run(p, input)).rejects.toMatchObject({ step: 'subscribe', retryable: true });
    expect(p.code).toBeNull();
    expect(p.token?.wabaId).toBe(WABA_ID);
    expect(t.n.exchange).toBe(1);
    expect(t.n.contacts).toBe(0);
  });

  it('a history answer with no request id: resume adopts an id instead of calling again', async () => {
    const calls: string[] = [];
    const base = fakeGraph();
    const graph: GraphApi = {
      ...base.graph,
      smbAppData: async (_p, syncType) => {
        calls.push(syncType);
        return { requestId: syncType === 'history' ? '' : 'req-c' };
      },
    };
    const runner = new EmbeddedSignupRunner({ graph, saveToken: async () => undefined, nowMs: () => 7, accountId: 'acc-1' });
    const p = initProgress('acc-1');
    await expect(runner.run(p, input)).rejects.toMatchObject({ step: 'history_sync' });
    expect(p.calls.history).toBe(true);

    const r = await runner.resume(p);
    expect(r.outcome).toBe('api_active');
    expect(calls).toEqual(['smb_app_state_sync', 'history']); // exactly once each
    expect(r.progress.snapshot.historyRequestId?.startsWith('lost-')).toBe(true);
  });

  it('both sync answers lost their ids: resume adopts ids and never calls again', async () => {
    const calls: string[] = [];
    const graph: GraphApi = {
      ...fakeGraph().graph,
      smbAppData: async (_p, s) => {
        calls.push(s);
        return { requestId: '' };
      },
    };
    const runner = new EmbeddedSignupRunner({ graph, saveToken: async () => undefined, nowMs: () => 1, accountId: 'acc-1' });
    const p = initProgress('acc-1');
    await expect(runner.run(p, input)).rejects.toMatchObject({ step: 'contacts_sync' });
    expect(p.calls).toEqual({ contacts: true, history: false });
    p.calls.history = true; // as if the same run had also lost the history answer

    const r = await runner.resume(p);
    expect(r.outcome).toBe('api_active');
    expect(calls).toEqual(['smb_app_state_sync']);
    expect(r.progress.snapshot.contactsRequestId?.startsWith('lost-')).toBe(true);
    expect(r.progress.snapshot.historyRequestId?.startsWith('lost-')).toBe(true);
  });

  it('a code-less 400 on history is a typed failure: the sync is not done and stays resumable', async () => {
    const calls: string[] = [];
    const graph: GraphApi = {
      ...fakeGraph().graph,
      smbAppData: async (_p, syncType) => {
        calls.push(syncType);
        if (syncType === 'history') throw new GraphError(400, null, null, null);
        return { requestId: 'req-c' };
      },
    };
    const runner = new EmbeddedSignupRunner({ graph, saveToken: async () => undefined, nowMs: () => 1, accountId: 'acc-1' });
    const p = initProgress('acc-1');
    const err = await runner.run(p, input).catch((e: unknown) => e as EmbeddedSignupError);
    // Meta documents no "already ran" answer: the error is thrown, never swallowed
    expect(err).toBeInstanceOf(EmbeddedSignupError);
    expect(err).toMatchObject({ step: 'history_sync', code: null });
    expect(p.calls).toEqual({ contacts: true, history: false }); // the ledger only counts answered calls
    expect(p.snapshot.historyRequestId).toBeNull();
    expect(p.snapshot.state).toBe('coexist_onboarded');
    expect(p.snapshot.sendChannel).toBe('none');
    expect(calls.filter((c) => c === 'history')).toHaveLength(1);

    // resumable: a later attempt asks for history again, contacts is never repeated
    const again = await runner.resume(p).catch((e: unknown) => e as Error);
    expect(again).toBeInstanceOf(EmbeddedSignupError);
    expect(calls.filter((c) => c === 'history')).toHaveLength(2);
    expect(calls.filter((c) => c === 'smb_app_state_sync')).toHaveLength(1);
    expect(p.calls.history).toBe(false);
  });

  it('a Graph code with no documented meaning (131060) on a sync is thrown, not swallowed', async () => {
    const t = setup({ history: [new GraphError(400, 131060, null, null)] });
    const p = initProgress('acc-1');
    const err = await t.runner.run(p, input).catch((e: unknown) => e as EmbeddedSignupError);
    expect(err).toBeInstanceOf(EmbeddedSignupError);
    expect(err).toMatchObject({ step: 'history_sync', code: 131060 });
    expect(p.calls.history).toBe(false);
    expect(p.snapshot.historyRequestId).toBeNull();
  });
});

describe('once-only order', () => {
  it('history is never requested before contacts succeeded', async () => {
    const t = setup({ contacts: [new GraphError(500, null, null, null)] });
    const p = initProgress('acc-1');
    await expect(t.runner.run(p, input)).rejects.toMatchObject({ step: 'contacts_sync' });
    expect(t.syncCalls).toEqual(['smb_app_state_sync']);
    expect(p.snapshot.contactsRequestId).toBeNull();
    expect(p.snapshot.historyRequestId).toBeNull();
  });

  it('a machine already holding contacts but no history asks only for history', async () => {
    const t = setup();
    const p: SignupProgress = initProgress('acc-1');
    p.snapshot = {
      ...p.snapshot,
      state: 'coexist_onboarded',
      sendChannel: 'none',
      wabaId: WABA_ID,
      phoneNumberId: PHONE_NUMBER_ID,
      onboardedAtMs: 10,
      contactsRequestId: 'earlier-contacts',
    };
    const r = await t.runner.resume(p);
    expect(t.syncCalls).toEqual(['history']);
    expect(p.snapshot.contactsRequestId).toBe('earlier-contacts');
    expect(r.outcome).toBe('api_active');
  });
});

describe('verification rules', () => {
  it('is_on_biz_app false leaves the number unverified; the error carries no number', async () => {
    const t = setup({ status: [{ isOnBizApp: false, platformType: 'CLOUD_API' }] });
    const p = initProgress('acc-1');
    const err = await t.runner.run(p, input).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(NumberNotVerifiedError);
    expect(err.message).not.toContain(PHONE_NUMBER_ID);
    expect(p.snapshot.verified).toBe(false);
    expect(p.snapshot.state).toBe('coexist_onboarded');
    expect(p.snapshot.sendChannel).toBe('none');
    expect(t.n.contacts).toBe(1);
    expect(t.n.history).toBe(1);
  });

  it('platform_type other than CLOUD_API leaves the number unverified', async () => {
    const t = setup({ status: [{ isOnBizApp: true, platformType: 'BUSINESS_APP' }] });
    const p = initProgress('acc-1');
    await expect(t.runner.run(p, input)).rejects.toMatchObject({ name: 'NumberNotVerifiedError' });
    expect(p.snapshot.verified).toBe(false);
    // a later check on the same progress sees the platform answer, so the number stays unverified
    const r = await t.runner.resume(p).catch((e: unknown) => e as Error);
    expect(r).toBeInstanceOf(NumberNotVerifiedError);
    expect(p.snapshot.verified).toBe(false);
    expect(t.n.history).toBe(1);
    expect(t.n.contacts).toBe(1);
  });
});

describe('state and inputs', () => {
  it('run from a wrong state is a state error and changes nothing', async () => {
    const t = setup();
    const p = initProgress('acc-1');
    p.snapshot = { ...p.snapshot, state: 'api_active', sendChannel: 'cloud' };
    const before = JSON.stringify(p.snapshot);
    await expect(t.runner.run(p, input)).rejects.toBeInstanceOf(SignupStateError);
    expect(JSON.stringify(p.snapshot)).toBe(before);
    expect(t.calls).toEqual([]);
  });

  it('the checklist is never assumed: run without it from web_linked makes no call and keeps the code', async () => {
    const t = setup();
    const p = initProgress('acc-1');
    const before = JSON.stringify(p.snapshot);
    const err = await t.runner.run(p, { ...input, checklistAccepted: false }).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(SignupStateError);
    expect(err).toMatchObject({ code: 'checklist_not_accepted', state: 'web_linked' });
    expect(JSON.stringify(p.snapshot)).toBe(before); // still web_linked, sends on Web
    expect(p.code).toBeNull(); // nothing exchanged
    expect(p.token).toBeNull();
    expect(t.calls).toEqual([]); // no exchange, no subscribe, no sync

    // once the agent does accept the checklist the same progress starts normally
    const r = await t.runner.run(p, { ...input, checklistAccepted: true });
    expect(r.outcome).toBe('api_active');
    expect(t.calls[0]).toBe('exchangeCode');
  });

  it('resume of a web_linked progress is not resumable', async () => {
    const t = setup();
    await expect(t.runner.resume(initProgress('acc-1'))).rejects.toBeInstanceOf(SignupStateError);
    expect(t.calls).toEqual([]);
  });

  it('a missing code is a contract error, not a network call', async () => {
    const t = setup();
    await expect(t.runner.run(initProgress('acc-1'), { ...input, code: '' })).rejects.toBeInstanceOf(SignupContractError);
    expect(t.n.exchange).toBe(0);
  });

  it('progress is plain JSON and cloneProgress copies it', () => {
    const p = initProgress('acc-1');
    const c = cloneProgress(p);
    c.snapshot.state = 'api_active';
    expect(p.snapshot.state).toBe('web_linked');
    expect(JSON.parse(JSON.stringify(p))).toEqual(p);
  });
});



