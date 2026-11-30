// Contract test for src/adapter.ts (CloudApiAdapter, plan 5.1 / 5.2).
import { describe, it, expect, vi } from 'vitest';
import { expectTypeOf } from 'vitest';
import type { ChannelAdapter, EngineEvent } from '@mr-agent/shared';
import { CloudApiAdapter } from '../src/adapter';
import { CapabilityError, TemplateRequiredError, type CloudEvent, type GraphApi, type MediaInfo, type WebhookChange } from '../src/types';
import { WindowTracker } from '../src/window';
import { SendRateLimiter } from '../src/rate-limit';

const CHAT = '971501111111@s.whatsapp.net';

interface Call {
  fn: string;
  args: unknown[];
}

function fakeGraph(overrides: Partial<GraphApi> = {}) {
  const calls: Call[] = [];
  const base: GraphApi = {
    async sendText(...args: unknown[]) {
      calls.push({ fn: 'sendText', args });
      return { waMessageId: 'wamid.OUT1' };
    },
    async markRead(...args: unknown[]) {
      calls.push({ fn: 'markRead', args });
    },
    async typing(...args: unknown[]) {
      calls.push({ fn: 'typing', args });
    },
    async getMedia(mediaId: string): Promise<MediaInfo> {
      calls.push({ fn: 'getMedia', args: [mediaId] });
      return { id: mediaId, url: 'https://lookaside.example/media', mimeType: 'image/jpeg', sha256: null, fileSize: 4 };
    },
    async downloadUrl(url: string) {
      calls.push({ fn: 'downloadUrl', args: [url] });
      return Buffer.from('data');
    },
    async smbAppData() {
      return { requestId: 'r' };
    },
    async phoneStatus() {
      return { isOnBizApp: true, platformType: 'CLOUD_API' };
    },
    async exchangeCode() {
      return { accessToken: 't' };
    },
    async subscribeApp() {
      return undefined;
    },
  };
  const graph: GraphApi = { ...base, ...overrides } as GraphApi;
  return { graph, calls };
}

function clock(start = 1_764_400_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const inbound = (over: Record<string, unknown> = {}): WebhookChange => ({
  wabaId: 'WABA1',
  field: 'messages',
  phoneNumberId: 'PNID1',
  displayPhone: '971500000000',
  value: {
    metadata: { display_phone_number: '+971 50 000 0000', phone_number_id: 'PNID1' },
    contacts: [{ profile: { name: 'Sara' }, wa_id: '971501111111', user_id: 'AE.BSUID111' }],
    messages: [
      {
        from: '971501111111',
        from_user_id: 'AE.BSUID111',
        id: 'wamid.IN1',
        timestamp: '1764400000',
        type: 'text',
        text: { body: 'hello there' },
        ...over,
      },
    ],
  },
});

const echo = (): WebhookChange => ({
  wabaId: 'WABA1',
  field: 'smb_message_echoes',
  phoneNumberId: 'PNID1',
  displayPhone: null,
  value: {
    metadata: { phone_number_id: 'PNID1' },
    message_echoes: [
      { to: '971501111111', to_user_id: 'AE.BSUID111', id: 'wamid.OUT9', timestamp: '1764400100', type: 'text', text: { body: 'echo text' } },
    ],
  },
});

describe('CloudApiAdapter shape', () => {
  it('implements ChannelAdapter with channel cloud', () => {
    const { graph } = fakeGraph();
    const a = new CloudApiAdapter({ graph });
    expect(a.channel).toBe('cloud');
    expectTypeOf(a).toMatchTypeOf<ChannelAdapter>();
  });

  it('start/stop are no-ops that resolve', async () => {
    const { graph } = fakeGraph();
    const a = new CloudApiAdapter({ graph });
    await expect(a.start()).resolves.toBeUndefined();
    await expect(a.stop()).resolves.toBeUndefined();
  });
});

describe('sendText', () => {
  it('sends digits to the injected phone number inside an open window', async () => {
    const { graph, calls } = fakeGraph();
    const c = clock();
    const w = new WindowTracker();
    w.noteInbound(CHAT, c.now());
    const a = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1', window: w, now: c.now });
    const res = await a.sendText(CHAT, 'hi');
    expect(res.waMessageId).toBe('wamid.OUT1');
    expect(calls).toEqual([{ fn: 'sendText', args: ['PNID1', '971501111111', 'hi', undefined] }]);
  });

  it('passes quotedId through and sends a bsuid jid to the bare id', async () => {
    const { graph, calls } = fakeGraph();
    const c = clock();
    const w = new WindowTracker();
    const jid = 'AE.BSUID111@bsuid';
    w.noteInbound(jid, c.now());
    const a = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1', window: w, now: c.now });
    await a.sendText(jid, 'hi', { quotedId: 'wamid.Q' });
    expect(calls[0]!.args).toEqual(['PNID1', 'AE.BSUID111', 'hi', { quotedId: 'wamid.Q' }]);
  });

  it('throws TemplateRequiredError with no window and after it closed', async () => {
    const { graph, calls } = fakeGraph();
    const c = clock();
    const w = new WindowTracker();
    const a = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1', window: w, now: c.now });
    const e1 = await a.sendText(CHAT, 'hi').catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(TemplateRequiredError);
    expect((e1 as TemplateRequiredError).reason).toBe('no_window');
    expect((e1 as TemplateRequiredError).chatJid).toBe(CHAT);

    w.noteInbound(CHAT, c.now());
    c.advance(24 * 60 * 60 * 1000);
    const e2 = await a.sendText(CHAT, 'hi').catch((e: unknown) => e);
    expect(e2).toBeInstanceOf(TemplateRequiredError);
    expect((e2 as TemplateRequiredError).reason).toBe('window_closed');
    expect(calls).toEqual([]);
  });

  it('throws CapabilityError for a group jid and never calls graph', async () => {
    const { graph, calls } = fakeGraph();
    const c = clock();
    const w = new WindowTracker();
    const jid = '120363000000000000@g.us';
    w.noteInbound(jid, c.now());
    const a = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1', window: w, now: c.now });
    const e = await a.sendText(jid, 'hi').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CapabilityError);
    expect(calls).toEqual([]);
  });

  it('honours the R11 maySend gate', async () => {
    const { graph, calls } = fakeGraph();
    const c = clock();
    const w = new WindowTracker();
    w.noteInbound(CHAT, c.now());
    let allowed = false;
    const a = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1', window: w, now: c.now, maySend: () => allowed });
    await expect(a.sendText(CHAT, 'hi')).rejects.toBeInstanceOf(CapabilityError);
    expect(calls).toEqual([]);
    allowed = true;
    await expect(a.sendText(CHAT, 'hi')).resolves.toEqual({ waMessageId: 'wamid.OUT1' });
    expect(calls).toHaveLength(1);
  });

  it('waits on the rate limiter before sending', async () => {
    const { graph, calls } = fakeGraph();
    const c = clock();
    const w = new WindowTracker();
    w.noteInbound(CHAT, c.now());
    let t = 0;
    const slept: number[] = [];
    const limiter = new SendRateLimiter({
      perSec: 1,
      now: () => t,
      sleep: async (ms) => {
        slept.push(ms);
        t += ms;
      },
    });
    const a = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1', window: w, now: c.now, rateLimiter: limiter });
    await a.sendText(CHAT, 'one');
    await a.sendText(CHAT, 'two');
    expect(slept).toEqual([1000]);
    expect(calls).toHaveLength(2);
  });
});

describe('capabilities', () => {
  const mk = async () => {
    const { graph, calls } = fakeGraph();
    const a = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1' });
    return { a, calls };
  };

  it('logout, pairing code and delete throw CapabilityError', async () => {
    const { a, calls } = await mk();
    await expect(a.logout()).rejects.toBeInstanceOf(CapabilityError);
    await expect(a.requestPairingCode('971501111111')).rejects.toBeInstanceOf(CapabilityError);
    await expect(a.deleteForEveryone(CHAT, 'wamid.X')).rejects.toBeInstanceOf(CapabilityError);
    expect(calls).toEqual([]);
  });

  it('fetchGroups returns []', async () => {
    const { a } = await mk();
    await expect(a.fetchGroups()).resolves.toEqual([]);
  });

  it('markRead calls graph once per id', async () => {
    const { a, calls } = await mk();
    await a.markRead(CHAT, ['wamid.A', 'wamid.B']);
    expect(calls).toEqual([
      { fn: 'markRead', args: ['PNID1', 'wamid.A'] },
      { fn: 'markRead', args: ['PNID1', 'wamid.B'] },
    ]);
  });

  it('downloadMedia gets the media then downloads the url', async () => {
    const { a, calls } = await mk();
    const buf = await a.downloadMedia({ phoneNumberId: 'PNID1', mediaId: 'MID1', message: {} });
    expect(buf).toBeInstanceOf(Buffer);
    expect(buf.toString()).toBe('data');
    expect(calls).toEqual([
      { fn: 'getMedia', args: ['MID1'] },
      { fn: 'downloadUrl', args: ['https://lookaside.example/media'] },
    ]);
  });

  it('downloadMedia rejects for non-media raw', async () => {
    const { a, calls } = await mk();
    await expect(a.downloadMedia({ phoneNumberId: 'PNID1', mediaId: null, message: {} })).rejects.toBeInstanceOf(CapabilityError);
    expect(calls).toEqual([]);
  });
});

describe('sendPresence', () => {
  it('composing uses the last inbound wamid of the chat', async () => {
    const { graph, calls } = fakeGraph();
    const a = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1' });
    a.handleChange(inbound());
    await a.sendPresence(CHAT, 'composing');
    expect(calls).toEqual([{ fn: 'typing', args: ['PNID1', 'wamid.IN1'] }]);
  });

  it('is a no-op without an inbound message and for paused', async () => {
    const { graph, calls } = fakeGraph();
    const c = clock();
    const w = new WindowTracker();
    w.noteInbound(CHAT, c.now());
    const a = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1', window: w, now: c.now });
    await a.sendPresence(CHAT, 'composing');
    const other = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1' });
    other.handleChange(inbound());
    await other.sendPresence(CHAT, 'paused');
    expect(calls).toEqual([]);
  });
});

describe('handleChange', () => {
  it('emits EngineEvents to on() and notes the inbound message in the window', async () => {
    const { graph } = fakeGraph();
    const c = clock();
    const w = new WindowTracker();
    const a = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1', window: w, now: c.now });
    const got: EngineEvent[] = [];
    const off = a.on((e) => got.push(e));
    const out = a.handleChange(inbound());
    expect(out).toHaveLength(1);
    expect(out[0]!.type).toBe('message');
    expect(got).toHaveLength(1);
    const msg = got[0]!;
    if (msg.type !== 'message') throw new Error('expected message');
    expect(msg.source).toBe('live');
    expect(msg.message.chatJid).toBe(CHAT);
    expect(msg.message.waId).toBe('wamid.IN1');
    expect(msg.message.fromMe).toBe(false);
    expect(w.state(CHAT, c.now()).open).toBe(true);
    off();
    a.handleChange(inbound({ id: 'wamid.IN2' }));
    expect(got).toHaveLength(1);
  });

  it('sends receipts and other EngineEvents to on(), cloud-only ones to onCloud()', () => {
    const { graph } = fakeGraph();
    const a = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1' });
    const engine: EngineEvent[] = [];
    const cloud: CloudEvent[] = [];
    a.on((e) => engine.push(e));
    a.onCloud((e) => cloud.push(e));

    const statuses: WebhookChange = {
      wabaId: 'WABA1',
      field: 'messages',
      phoneNumberId: 'PNID1',
      displayPhone: null,
      value: {
        metadata: { phone_number_id: 'PNID1' },
        statuses: [
          { id: 'wamid.OUT1', recipient_id: '971501111111', status: 'delivered', timestamp: '1764400200' },
          { id: 'wamid.OUT1', recipient_id: '971501111111', status: 'sent', timestamp: '1764400199' },
        ],
      },
    };
    a.handleChange(statuses);
    expect(engine.map((e) => e.type)).toEqual(['receipt']);
    expect(cloud.map((e) => e.type)).toEqual(['sent']);

    engine.length = 0;
    cloud.length = 0;
    a.handleChange({
      wabaId: 'WABA1',
      field: 'account_update',
      phoneNumberId: null,
      displayPhone: null,
      value: { event: 'PARTNER_REMOVED', waba_info: { waba_id: 'WABA1' } },
    });
    expect(engine).toEqual([]);
    expect(cloud.map((e) => e.type)).toEqual(['account_update']);
  });

  it('never treats echoes or history as client activity', () => {
    const { graph } = fakeGraph();
    const c = clock();
    const w = new WindowTracker();
    const a = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1', window: w, now: c.now });
    const engine: EngineEvent[] = [];
    a.on((e) => engine.push(e));

    const echoed = a.handleChange(echo());
    expect(echoed.map((e) => e.type)).toEqual(['message']);
    const m = engine[0]!;
    if (m.type !== 'message') throw new Error('expected message');
    expect(m.source).toBe('live');
    expect(m.message.fromMe).toBe(true);
    expect(w.state(CHAT, c.now()).reason).toBe('no_window');

    engine.length = 0;
    const history = a.handleChange({
      wabaId: 'WABA1',
      field: 'history',
      phoneNumberId: 'PNID1',
      displayPhone: null,
      value: {
        history: [
          {
            threads: [
              {
                id: '971501111111',
                messages: [{ from: '971501111111', from_user_id: 'AE.BSUID111', id: 'wamid.H1', timestamp: '1764000000', type: 'text', text: { body: 'old' } }],
              },
            ],
          },
        ],
      },
    });
    const hist = history.filter((e) => e.type === 'message');
    expect(hist).toHaveLength(1);
    if (hist[0]!.type !== 'message') throw new Error('expected message');
    expect(hist[0]!.source).toBe('history');
    expect(w.state(CHAT, c.now()).reason).toBe('no_window');
  });

  it('learns the phone number id from the change when none was injected', async () => {
    const { graph, calls } = fakeGraph();
    const c = clock();
    const w = new WindowTracker();
    const a = new CloudApiAdapter({ graph, window: w, now: c.now });
    a.handleChange(inbound());
    await a.sendText(CHAT, 'hi');
    expect(calls[0]!.args[0]).toBe('PNID1');
  });

  it('an unknown field yields no events and does not throw', () => {
    const { graph } = fakeGraph();
    const a = new CloudApiAdapter({ graph, phoneNumberId: 'PNID1' });
    const h = vi.fn();
    a.on(h);
    expect(a.handleChange({ wabaId: null, field: 'nope', phoneNumberId: null, displayPhone: null, value: {} })).toEqual([]);
    expect(h).not.toHaveBeenCalled();
  });
});
