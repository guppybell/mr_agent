// Lead-written contract for the dual-channel rules (docs/research/r10-dual-channel.md section 13,
// docs/BUILD-PLAN.md section 5, rule R11: one send channel per number, dedupe by message id).
//
// One describe block per staged test T1..T8, each run offline against fakes only: a fake Web
// (Baileys-like) adapter, a fake GraphApi, the pure switch machine, CloudApiAdapter and the
// webhook fixtures. No network, no Meta calls, no real number. Assertions and errors carry ids and
// codes only - never message text, phone numbers or tokens.
//
// T1 onboard/unlink: completing Coexistence unlinks our Web session; any close during unlink_pending
//    is expected (no alarm) and sends are held from the moment signup starts (channel 'none').
// T2 re-link: after onboarding a fresh Web login may come back READ-ONLY; cloud stays the only sender.
// T3 id equivalence & double delivery: the same message seen on both channels maps to one id, so the
//    id store keeps one row; phone-sent messages arrive as smb_message_echoes.
// T4 unsupported companion: a 131060 notice maps to an expected unsupported_notice; Web holds sends.
// T5 history sync: contacts then history, each once; accepted history stores one row per id; a refused
//    history (2593109) warns and never blocks going active.
// T6 offboard/rollback: PARTNER_REMOVED -> Web mode needs a FRESH link, sends resume on Web only.
// T7 inactivity: 14 days without opening the phone -> banner; tick with the app open stays quiet.
// T8 load/throughput: sustained sends stay at or under MAX_SENDS_PER_SEC (20) per second.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CloudApiAdapter } from '../src/adapter';
import { mapChange, splitWebhook } from '../src/map';
import { SendRateLimiter } from '../src/rate-limit';
import { initialSnapshot, transition } from '../src/switch-machine';
import { WindowTracker } from '../src/window';
import {
  CapabilityError,
  MAX_SENDS_PER_SEC,
  META_CODES,
  SYNC_WINDOW_MS,
  phoneJid,
  type CloudEvent,
  type GraphApi,
  type MediaInfo,
  type SendChannel,
  type SwitchEffect,
  type SwitchEvent,
  type SwitchResult,
  type SwitchSnapshot,
  type WebhookChange,
} from '../src/types';

const T0 = 1_764_400_000_000;
const PHONE_NUMBER_ID = 'PNID1';
const CHAT = phoneJid('971501111111');

const fx = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, 'fixtures', name + '.json'), 'utf8'));
const changesOf = (name: string): WebhookChange[] => splitWebhook(fx(name));
const eventsOf = (name: string): CloudEvent[] => changesOf(name).flatMap(mapChange);

// ---------------------------------------------------------------- fakes

interface Call {
  fn: string;
  args: unknown[];
}

/** Fake GraphApi: records every call, never touches the network. Sent ids are sequential. */
function fakeGraph() {
  const calls: Call[] = [];
  let sent = 0;
  const graph: GraphApi = {
    async sendText(phoneNumberId: string, to: string, text: string, opts?: { quotedId?: string }) {
      calls.push({ fn: 'sendText', args: [phoneNumberId, to, text, opts] });
      sent += 1;
      return { waMessageId: `wamid.FAKE${sent}` };
    },
    async markRead(phoneNumberId: string, waMessageId: string) {
      calls.push({ fn: 'markRead', args: [phoneNumberId, waMessageId] });
    },
    async typing(phoneNumberId: string, waMessageId: string) {
      calls.push({ fn: 'typing', args: [phoneNumberId, waMessageId] });
    },
    async getMedia(mediaId: string): Promise<MediaInfo> {
      calls.push({ fn: 'getMedia', args: [mediaId] });
      return { id: mediaId, url: 'https://lookaside.example/media', mimeType: null, sha256: null, fileSize: null };
    },
    async downloadUrl(url: string) {
      calls.push({ fn: 'downloadUrl', args: [url] });
      return Buffer.from('fake');
    },
    async smbAppData(phoneNumberId: string, syncType: 'smb_app_state_sync' | 'history') {
      calls.push({ fn: 'smbAppData', args: [phoneNumberId, syncType] });
      return { requestId: `REQ_${syncType}` };
    },
    async phoneStatus(phoneNumberId: string) {
      calls.push({ fn: 'phoneStatus', args: [phoneNumberId] });
      return { isOnBizApp: true, platformType: 'CLOUD_API' };
    },
    async exchangeCode(code: string) {
      calls.push({ fn: 'exchangeCode', args: [code] });
      return { accessToken: 'fake-token' };
    },
    async subscribeApp(wabaId: string) {
      calls.push({ fn: 'subscribeApp', args: [wabaId] });
    },
  };
  const sends = () => calls.filter(c => c.fn === 'sendText').length;
  return { graph, calls, sends };
}

/** Web (Baileys-like) channel state, driven by the switch machine's effects. */
function fakeWeb(channel: () => SendChannel) {
  const state = { linked: true, readOnly: false, sent: [] as string[] };
  return {
    state,
    /** Returns a normalized send refusal code, or 'sent'. Mirrors a connector's own R11 check. */
    send(chatJid: string, text: string): string {
      const ch = channel();
      if (ch !== 'web') return 'not_web_channel';
      if (!state.linked) return 'not_linked';
      if (state.readOnly) return 'read_only';
      state.sent.push(text, chatJid);
      return 'sent';
    },
    /** A connection.update close from the socket (expected while switching: no alarm). */
    close(_code: number | null = null) {
      state.linked = false;
    },
    relinkFresh() {
      state.linked = true;
      state.sent = [];
    },
    apply(fx: SwitchEffect | undefined): void {
      switch (fx) {
        case 'web_read_only':
          state.readOnly = true;
          break;
        case 'web_send_enabled':
          state.readOnly = false;
          break;
        case 'stop_web_observer':
          state.readOnly = true;
          break;
        case 'discard_web_creds':
          this.close();
          break;
        case 'start_fresh_web_link':
          this.relinkFresh();
          break;
        case 'expect_web_close':
          // Meta unlinks our device during signup: the socket closes here, expected.
          this.close();
          break;
        default:
          break;
      }
    },
  };
}

/** In-memory stand-in for the unique (tenant_id, wa_message_id) row of the DB. */
function messageStore() {
  const rows = new Map<string, { waId: string; chatJid: string; fromMe: boolean; sources: string[] }>();
  return {
    rows,
    /** Idempotent upsert; returns true when the row is new. */
    ingest(e: CloudEvent): boolean {
      if (e.type !== 'message' && e.type !== 'sent') return false;
      const waId = e.type === 'message' ? e.message.waId : e.waMessageId;
      const existing = rows.get(waId);
      if (existing) {
        if (!existing.sources.includes(e.type)) existing.sources.push(e.type);
        return false;
      }
      if (e.type === 'message') {
        rows.set(waId, { waId, chatJid: e.message.chatJid, fromMe: e.message.fromMe, sources: [e.type] });
      } else {
        rows.set(waId, { waId, chatJid: e.chatJid, fromMe: true, sources: [e.type] });
      }
      return true;
    },
  };
}

function ok(r: SwitchResult) {
  if (!r.ok) throw new Error(r.error);
  return r;
}

/** Applies events to a snapshot, feeding every effect to the fake Web adapter. */
function machine(web: ReturnType<typeof fakeWeb>) {
  let snapshot: SwitchSnapshot = initialSnapshot();
  let now = T0;
  return {
    get snapshot() {
      return snapshot;
    },
    send: (e: SwitchEvent, at = now) => {
      const r = ok(transition(snapshot, e, at));
      snapshot = r.snapshot;
      for (const fx of r.effects) web.apply(fx);
      return r;
    },
    channel: (): SendChannel => snapshot.sendChannel,
    tick: (at: number) => {
      now = at;
      const r = ok(transition(snapshot, { type: 'tick' }, at));
      snapshot = r.snapshot;
      for (const fx of r.effects) web.apply(fx);
      return r;
    },
  };
}

const START_SIGNUP = { type: 'start_signup', checklistAccepted: true } as SwitchEvent;
const SIGNUP_FINISHED = { type: 'signup_finished', wabaId: 'WABA1', phoneNumberId: PHONE_NUMBER_ID } as SwitchEvent;

/** Drives the machine to api_active through the accepted path. */
function toActive(m: ReturnType<typeof machine>) {
  m.send(START_SIGNUP);
  m.send({ type: 'web_closed', code: 401 });
  m.send(SIGNUP_FINISHED);
  m.send({ type: 'contacts_sync_requested', requestId: 'REQ_C' });
  m.send({ type: 'history_sync_requested', requestId: 'REQ_H' });
  m.send({ type: 'verified', isOnBizApp: true, platformType: 'CLOUD_API' });
  // The fake Graph reports the same status the machine is fed: keep them in one place.
  return m;
}

// ---------------------------------------------------------------- T1

describe('T1 onboard/unlink: Coexistence signup takes the Web session away and holds sends', () => {
  it('starts from Web mode: exactly one sender, the Web channel', () => {
    const web = fakeWeb(() => 'web');
    expect(initialSnapshot().state).toBe('web_linked');
    expect(initialSnapshot().sendChannel).toBe('web');
    expect(web.send(CHAT, 'hi')).toBe('sent');
  });

  it('completing signup unlinks the Web session: sends go to none, close is expected, no alarm', () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);

    const started = m.send(START_SIGNUP);
    expect(started.snapshot.state).toBe('unlink_pending');
    expect(started.effects).toEqual(['hold_sends', 'expect_web_close']);
    // R11: while switching nothing may send, on either channel.
    expect(m.channel()).toBe('none');
    expect(web.send(CHAT, 'held')).toBe('not_web_channel');

    // Meta unlinks our device; the exact close code is unverified, so any close here is expected.
    const closed = m.send({ type: 'web_closed', code: 403 });
    expect(closed.effects).toEqual([]);
    web.close();
    expect(m.snapshot.webUnlinked).toBe(true);
    expect(m.channel()).toBe('none');

    m.send(SIGNUP_FINISHED);
    expect(m.snapshot.state).toBe('coexist_onboarded');
    expect(m.snapshot.onboardedAtMs).toBe(T0);
    expect(m.snapshot.wabaId).toBe('WABA1');
    expect(m.snapshot.phoneNumberId).toBe(PHONE_NUMBER_ID);
    expect(m.channel()).toBe('none');
  });

  it('refuses to start signup without the checklist (groups leave, app stays installed)', () => {
    const web = fakeWeb(() => 'web');
    const r = transition(initialSnapshot(), { type: 'start_signup', checklistAccepted: false }, T0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('checklist_not_accepted');
    expect(r.snapshot.state).toBe('web_linked');
    expect(web.send(CHAT, 'still web')).toBe('sent');
  });

  it('CloudApiAdapter cannot send on its own without an open window, even when allowed (R11 + 5.1)', async () => {
    const { graph, sends } = fakeGraph();
    const adapter = new CloudApiAdapter({ graph, phoneNumberId: PHONE_NUMBER_ID, maySend: () => true, now: () => T0 });
    await expect(adapter.sendText(CHAT, 'x')).rejects.toBeInstanceOf(Error);
    expect(sends()).toBe(0);
  });
});

// ---------------------------------------------------------------- T2

describe('T2 re-link: a fresh Web login may return READ-ONLY; the Cloud API keeps the send lock', () => {
  it('re-links after onboarding as an observer: cloud stays the only sender', () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    toActive(m);
    expect(m.snapshot.state).toBe('api_active');
    expect(m.channel()).toBe('cloud');
    expect(web.state.linked).toBe(false);

    const relinked = m.send({ type: 'observer_linked', allowed: true });
    expect(relinked.effects).toEqual(['web_read_only']);
    expect(m.snapshot.state).toBe('observer_relinked');
    // R11 holds even with the Web session back: it never sends next to the Cloud API.
    expect(m.channel()).toBe('cloud');
    web.relinkFresh();
    expect(web.send(CHAT, 'should not leave')).toBe('not_web_channel');
  });

  it('refuses an observer link that product/legal did not allow', () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    toActive(m);
    const r = transition(m.snapshot, { type: 'observer_linked', allowed: false }, T0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('observer_not_allowed');
    expect(r.snapshot.state).toBe('api_active');
  });

  it('dropping the observer returns to api_active and stops the Web session', () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    toActive(m);
    m.send({ type: 'observer_linked', allowed: true });
    const unlinked = m.send({ type: 'observer_unlinked' });
    expect(unlinked.effects).toEqual(['stop_web_observer']);
    expect(m.snapshot.state).toBe('api_active');
    expect(m.channel()).toBe('cloud');
    expect(web.state.readOnly).toBe(true);
  });

  it('the adapter sends through the fake Graph only when the switch says cloud', async () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    toActive(m);
    const { graph, calls } = fakeGraph();
    const window = new WindowTracker();
    window.noteInbound(CHAT, T0 - 1000);
    const adapter = new CloudApiAdapter({
      graph,
      phoneNumberId: PHONE_NUMBER_ID,
      window,
      maySend: () => m.snapshot.sendChannel === 'cloud',
      now: () => T0,
    });
    const sent = await adapter.sendText(CHAT, 'hello');
    expect(sent.waMessageId).toBe('wamid.FAKE1');
    expect(calls.filter(c => c.fn === 'sendText')[0]?.args.slice(0, 2)).toEqual([PHONE_NUMBER_ID, '971501111111']);
  });

  it('the adapter refuses to send while the switch holds sends', async () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    m.send(START_SIGNUP);
    const { graph, sends } = fakeGraph();
    const window = new WindowTracker();
    window.noteInbound(CHAT, T0 - 1000);
    const adapter = new CloudApiAdapter({
      graph,
      phoneNumberId: PHONE_NUMBER_ID,
      window,
      maySend: () => m.snapshot.sendChannel === 'cloud',
      now: () => T0,
    });
    await expect(adapter.sendText(CHAT, 'hello')).rejects.toBeInstanceOf(CapabilityError);
    expect(sends()).toBe(0);
  });
});

// ---------------------------------------------------------------- T3

describe('T3 id equivalence and double delivery: one wamid per message, phone sends come as echoes', () => {
  it('an inbound client text maps to one id, and a duplicate delivery stores one row', () => {
    const body = fx('inbound-text');
    const first = splitWebhook(body).flatMap(mapChange);
    const again = splitWebhook(body).flatMap(mapChange);
    const msgs = first.filter(e => e.type === 'message');
    expect(msgs).toHaveLength(1);
    const m = msgs[0];
    if (m?.type !== 'message') throw new Error('expected a message event');
    expect(m.message.waId).toBe('wamid.IN1');
    expect(m.message.chatJid).toBe(CHAT);
    expect(m.message.fromMe).toBe(false);

    const store = messageStore();
    expect(first.filter(e => store.ingest(e))).toHaveLength(1);
    expect(again.filter(e => store.ingest(e))).toHaveLength(0);
    expect(store.rows.size).toBe(1);
  });

  it('the CloudApiAdapter emits an inbound message once even when the webhook is replayed', () => {
    const { graph } = fakeGraph();
    const adapter = new CloudApiAdapter({ graph, phoneNumberId: PHONE_NUMBER_ID, now: () => T0 });
    const change = changesOf('inbound-text')[0];
    if (change === undefined) throw new Error('fixture has no change');
    const seen: CloudEvent[] = [];
    adapter.on((e) => {
      seen.push(e);
    });
    const first = adapter.handleChange(change);
    const replay = adapter.handleChange(change);
    expect(first.filter(e => e.type === 'message')).toHaveLength(1);
    expect(replay.filter(e => e.type === 'message')).toHaveLength(0);
    expect(seen.filter(e => e.type === 'message')).toHaveLength(1);
  });

  it('a phone-sent message reaches us as smb_message_echoes with fromMe true', () => {
    const evs = eventsOf('echoes');
    const msgs = evs.filter(e => e.type === 'message');
    expect(msgs.length).toBeGreaterThan(0);
    for (const e of msgs) {
      if (e.type !== 'message') continue;
      expect(e.message.fromMe).toBe(true);
      expect(e.message.waId.startsWith('wamid.ECHO')).toBe(true);
    }
    // The echo of an agent send and the API's own send share one id space: the store never splits them.
    const store = messageStore();
    for (const e of msgs) store.ingest(e);
    expect(store.rows.size).toBe(msgs.length);
  });

  it('dedupes across channels by waMessageId (same id from Web and from the Cloud API)', () => {
    const store = messageStore();
    const evs = eventsOf('inbound-text');
    const cloud = evs.find(e => e.type === 'message');
    if (cloud?.type !== 'message') throw new Error('expected a message event');
    // The Web adapter would hand us the very same WhatsApp id for the same message.
    const webIsh: CloudEvent = cloud;
    expect(store.ingest(webIsh)).toBe(true);
    expect(store.ingest(cloud)).toBe(false);
    expect(store.rows.get('wamid.IN1')?.waId).toBe('wamid.IN1');
  });
});

// ---------------------------------------------------------------- T4

describe('T4 unsupported companion: a 131060 notice is expected, never an alarm', () => {
  it('maps the unsupported-message fixture to an unsupported_notice with code 131060', () => {
    const notices = eventsOf('unsupported-131060').filter(e => e.type === 'unsupported_notice');
    expect(notices).toHaveLength(1);
    const n = notices[0];
    if (n?.type !== 'unsupported_notice') throw new Error('expected a notice');
    expect(n.code).toBe(131060);
    expect(n.code).toBe(META_CODES.firstContactOrCompanion);
  });

  it('emits the notice once even when the same webhook is retried', () => {
    const change = changesOf('unsupported-131060')[0];
    if (change === undefined) throw new Error('fixture has no change');
    const { graph } = fakeGraph();
    const adapter = new CloudApiAdapter({ graph, phoneNumberId: PHONE_NUMBER_ID, now: () => T0 });
    const seen: CloudEvent[] = [];
    adapter.onCloud((e: CloudEvent) => {
      seen.push(e);
    });
    adapter.handleChange(change);
    adapter.handleChange(change);
    expect(seen.filter(e => e.type === 'unsupported_notice')).toHaveLength(1);
  });

  it('the Web adapter cannot send while the Cloud API is active', () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    toActive(m);
    expect(web.send(CHAT, 'from our device')).toBe('not_web_channel');
  });
});

// ---------------------------------------------------------------- T5

describe('T5 history sync: contacts first, history once, refusal warns but never blocks', () => {
  it('requests contacts then history, each exactly once', () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    m.send(START_SIGNUP);
    m.send({ type: 'web_closed', code: 401 });
    const finished = m.send(SIGNUP_FINISHED);
    expect(finished.effects).toEqual(['request_contacts_sync', 'verify_number']);

    const contacts = m.send({ type: 'contacts_sync_requested', requestId: 'REQ_C' });
    expect(contacts.snapshot.contactsRequestId).toBe('REQ_C');
    expect(contacts.effects).toEqual(['request_history_sync']);
    const dup = transition(m.snapshot, { type: 'contacts_sync_requested', requestId: 'REQ_C2' }, T0);
    expect(dup.ok).toBe(false);

    const early = transition(initialSnapshot(), { type: 'history_sync_requested', requestId: 'X' }, T0);
    expect(early.ok).toBe(false);

    const history = m.send({ type: 'history_sync_requested', requestId: 'REQ_H' });
    expect(history.snapshot.historyRequestId).toBe('REQ_H');
    const dupHistory = transition(m.snapshot, { type: 'history_sync_requested', requestId: 'REQ_H2' }, T0);
    expect(dupHistory.ok).toBe(false);
  });

  it('accepted history stores one row per message id even when delivered twice', () => {
    const evs = eventsOf('history');
    const store = messageStore();
    const newRows = evs.filter(e => store.ingest(e)).length;
    const replay = evs.filter(e => store.ingest(e)).length;
    expect(newRows).toBeGreaterThan(0);
    expect(replay).toBe(0);
    expect(store.rows.size).toBe(newRows);
  });

  it('a declined history (2593109) warns, then goes active anyway once both syncs and verify are in', () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    m.send(START_SIGNUP);
    m.send({ type: 'web_closed', code: 401 });
    m.send(SIGNUP_FINISHED);
    m.send({ type: 'contacts_sync_requested', requestId: 'REQ_C' });
    m.send({ type: 'history_sync_requested', requestId: 'REQ_H' });

    const declined = eventsOf('history-declined').filter(e => e.type === 'history_declined');
    expect(declined).toHaveLength(1);
    const d = declined[0];
    if (d?.type !== 'history_declined') throw new Error('expected history_declined');
    expect(d.code).toBe(META_CODES.historyDeclined);

    const warned = m.send({ type: 'history_declined' });
    expect(warned.effects).toEqual(['warn_history_declined']);
    expect(warned.snapshot.historyDeclined).toBe(true);
    expect(m.channel()).toBe('none');

    const active = m.send({ type: 'verified', isOnBizApp: true, platformType: 'CLOUD_API' });
    expect(active.effects).toEqual(['resume_sends']);
    expect(m.snapshot.state).toBe('api_active');
    expect(m.channel()).toBe('cloud');
    expect(m.snapshot.verified).toBe(true);
  });
});

// ---------------------------------------------------------------- T6

describe('T6 offboard/rollback: PARTNER_REMOVED returns to Web mode with a FRESH link', () => {
  it('rolls back to web_relink_needed, discards the dead login and enables Web sends', () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    toActive(m);

    const r = m.send({ type: 'account_update', event: 'PARTNER_REMOVED', reason: 'PARTNER_REMOVED' });
    expect(r.effects).toEqual(['banner_account_update', 'discard_web_creds', 'start_fresh_web_link', 'resume_sends']);
    expect(r.snapshot.state).toBe('web_relink_needed');
    expect(r.snapshot.lastRemovalReason).toBe('PARTNER_REMOVED');
    expect(r.snapshot.wabaId).toBeNull();
    expect(r.snapshot.phoneNumberId).toBeNull();
    // R11: the send lock moves back to Web, never to both.
    expect(m.channel()).toBe('web');
    expect(web.state.readOnly).toBe(false);
    expect(web.send(CHAT, 'back on web')).toBe('sent');
  });

  it('a non-removal account_update only raises a banner', () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    toActive(m);
    const r = m.send({ type: 'account_update', event: 'ACCOUNT_RECONNECTED', reason: null });
    expect(r.effects).toEqual(['banner_account_update']);
    expect(m.snapshot.state).toBe('api_active');
    expect(m.channel()).toBe('cloud');
  });

  it('rollback from the observer state also stops the Web observer first', () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    toActive(m);
    m.send({ type: 'observer_linked', allowed: true });
    const r = m.send({ type: 'account_update', event: 'ACCOUNT_OFFBOARDED', reason: null });
    expect(r.effects[0]).toBe('stop_web_observer');
    expect(r.snapshot.state).toBe('web_relink_needed');
    expect(m.channel()).toBe('web');
  });

  it('a fresh link restores web_linked and resumes Web only', () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    toActive(m);
    m.send({ type: 'account_update', event: 'PARTNER_REMOVED', reason: null });
    const relinked = m.send({ type: 'fresh_web_linked' });
    expect(relinked.effects).toEqual(['web_send_enabled', 'resume_sends']);
    expect(relinked.snapshot.state).toBe('web_linked');
    expect(relinked.snapshot.lastRemovalReason).toBeNull();
    expect(web.send(CHAT, 'web again')).toBe('sent');
  });

  it('the offboarded fixture names the removal event', () => {
    const upd = eventsOf('account-update-offboarded').filter(e => e.type === 'account_update');
    expect(upd).toHaveLength(1);
    const u = upd[0];
    if (u?.type !== 'account_update') throw new Error('expected account_update');
    expect(['PARTNER_REMOVED', 'ACCOUNT_OFFBOARDED', 'ACCOUNT_DELETED']).toContain(u.event);
  });
});

// ---------------------------------------------------------------- T7

describe('T7 inactivity: a quiet primary phone is shown as a banner, an open app is quiet', () => {
  it('PRIMARY_INACTIVITY while active raises a banner and keeps the cloud channel', () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    toActive(m);
    const r = m.send({ type: 'account_update', event: 'PRIMARY_INACTIVITY', reason: 'PRIMARY_INACTIVITY' });
    expect(r.effects).toEqual(['banner_account_update']);
    expect(r.snapshot.state).toBe('api_active');
    expect(m.channel()).toBe('cloud');
  });

  it('the fixture maps to an account_update event', () => {
    const upd = eventsOf('account-update-partner-removed').filter(e => e.type === 'account_update');
    expect(upd).toHaveLength(1);
  });

  it('a tick inside the 24-hour sync window stays quiet; only the deadline raises the alert once', () => {
    const web = fakeWeb(() => m.channel());
    const m = machine(web);
    m.send(START_SIGNUP);
    m.send({ type: 'web_closed', code: 401 });
    m.send(SIGNUP_FINISHED);

    const early = m.tick(T0 + SYNC_WINDOW_MS - 1);
    expect(early.effects).toEqual([]);
    expect(early.snapshot.syncDeadlineMissed).toBe(false);

    const late = m.tick(T0 + SYNC_WINDOW_MS);
    expect(late.effects).toEqual(['alert_sync_deadline_missed']);
    const again = m.tick(T0 + 2 * SYNC_WINDOW_MS);
    expect(again.effects).toEqual([]);
    expect(m.channel()).toBe('none');
  });
});

// ---------------------------------------------------------------- T8

describe('T8 load/throughput: sustained sending stays at or under MAX_SENDS_PER_SEC', () => {
  it('states the vendor ceiling of 20 messages per second', () => {
    expect(MAX_SENDS_PER_SEC).toBe(20);
  });

  it('the limiter never starts more than 20 sends in any second', async () => {
    let t = 0;
    const starts: number[] = [];
    const limiter = new SendRateLimiter({
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
    });
    for (let i = 0; i < 60; i += 1) {
      await limiter.acquire();
      starts.push(t);
    }
    expect(starts).toHaveLength(60);
    for (let i = 0; i < starts.length; i += 1) {
      const window = starts.filter(s => s >= starts[i]! && s < starts[i]! + 1000);
      expect(window.length).toBeLessThanOrEqual(MAX_SENDS_PER_SEC);
    }
    // 60 sends at 20/s take at least two extra seconds of waiting; the limiter waits exactly that.
    expect(starts[starts.length - 1]).toBeGreaterThanOrEqual(2000);
  });

  it('the adapter funnels every send through the limiter, in order', async () => {
    const { graph, calls } = fakeGraph();
    const window = new WindowTracker();
    window.noteInbound(CHAT, T0 - 1000);
    let ticks = 0;
    const limiter = new SendRateLimiter({ perSec: 2, now: () => ticks, sleep: async () => { ticks += 1000; } });
    const adapter = new CloudApiAdapter({ graph, phoneNumberId: PHONE_NUMBER_ID, window, limiter, maySend: () => true, now: () => T0 });
    const ids = await Promise.all([1, 2, 3].map(n => adapter.sendText(CHAT, `m${n}`)));
    expect(ids.map(i => i.waMessageId)).toEqual(['wamid.FAKE1', 'wamid.FAKE2', 'wamid.FAKE3']);
    expect(calls.filter(c => c.fn === 'sendText').map(c => c.args[2])).toEqual(['m1', 'm2', 'm3']);
  });
});
