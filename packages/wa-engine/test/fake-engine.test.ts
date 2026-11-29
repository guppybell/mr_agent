// Contract for FakeEngine (src/fake-engine.ts): a scriptable, in-memory ChannelAdapter that every
// session can use in tests. No I/O, no timers except where stated.
//
// export interface FakeEngineOptions { autoOpen?: boolean /* default true */; echoSends?: boolean /* default true */; channel?: Channel /* default 'web' */ }
// export class FakeEngine implements ChannelAdapter {
//   constructor(opts?: FakeEngineOptions)
//   readonly channel
//   // observable state
//   state: ConnectionState | 'idle'        // 'idle' before the first start()
//   startCount: number; stopCount: number; loggedOut: boolean
//   sent: { chatJid: string; text: string; opts?: SendTextOptions; waMessageId: string }[]
//   presence: { chatJid: string; kind: 'composing' | 'paused' }[]
//   reads: { chatJid: string; ids: string[] }[]
//   deleted: { chatJid: string; waMessageId: string }[]
//   pairingRequests: string[]              // phone digits passed to requestPairingCode
//   groups: GroupInfo[]                    // what fetchGroups() returns (a copy)
//   fetchGroupsCalls: number
//   media: Map<string, Buffer>             // downloadMedia(raw) returns media.get(raw.key.id) or rejects Error('media not found')
//   readonly handlerCount: number
//   // scripting
//   emit(e: EngineEvent): void             // delivers synchronously to every handler, in registration order;
//                                          // a handler that throws does not stop the others
//   open(): void                           // state = 'open'; emits { type:'connection', state:'open' }
//   close(code?: number): void             // state = 'close'; emits { type:'connection', state:'close', code }
//   receive(m: Partial<NormalizedMessage> & { waId: string; chatJid: string }, source?: 'live'|'history'): NormalizedMessage
//        // fills defaults (isGroup from '@g.us', fromMe false, senderJid = chatJid for dm when not fromMe, else null,
//        // senderAltJid null, tsSec = now in seconds, pushName null, type 'text', text null, quotedId null,
//        // mentions [], media null, viewOnce false, ephemeral false, targetId null, expirationSec null),
//        // emits { type:'message', source (default 'live'), message, raw: { key: { id, remoteJid, fromMe } } }, returns message
//   queueOffline(m: same as receive arg): void  // held while stopped; emitted as live messages right after the next 'open'
//   failNextSend(err: Error): void         // the next sendText rejects with err (once)
// }
// Behaviour:
//  - start(): startCount++; emits connection 'connecting'; if autoOpen, then open() (both before start resolves);
//    then flushes queueOffline messages in the order queued.
//  - stop(): stopCount++; state 'close'; emits connection close with code undefined. Keeps handlers.
//  - logout(): loggedOut = true, then like stop() but the close event carries code 401.
//  - sendText rejects Error('not connected') unless state is 'open'. Ids are 'FAKE-1', 'FAKE-2', ... per instance.
//    When echoSends, after resolving it emits the own echo on a later macrotask (setTimeout 0):
//    a live message { waId, chatJid, fromMe: true, senderJid: null, type 'text', text }.
//  - requestPairingCode returns '12345678' and records the phone.
//  - on(handler) returns an unsubscribe function.
import { describe, it, expect } from 'vitest';
import type { EngineEvent } from '@mr-agent/shared';
import { FakeEngine } from '../src/fake-engine';

const tick = () => new Promise(r => setTimeout(r, 5));

describe('FakeEngine', () => {
  it('starts, opens, and reports connection events in order', async () => {
    const e = new FakeEngine();
    const got: EngineEvent[] = [];
    e.on(x => got.push(x));
    expect(e.state).toBe('idle');
    await e.start();
    expect(e.state).toBe('open');
    expect(got.map(g => g.type === 'connection' && g.state)).toEqual(['connecting', 'open']);
    expect(e.startCount).toBe(1);
  });

  it('autoOpen false stays connecting until open()', async () => {
    const e = new FakeEngine({ autoOpen: false });
    await e.start();
    expect(e.state).toBe('connecting');
    await expect(e.sendText('a@s.whatsapp.net', 'x')).rejects.toThrow('not connected');
    e.open();
    expect(e.state).toBe('open');
  });

  it('receive fills defaults', async () => {
    const e = new FakeEngine();
    const got: EngineEvent[] = [];
    e.on(x => got.push(x));
    const m = e.receive({ waId: 'A1', chatJid: '9715@s.whatsapp.net', text: 'hi' });
    expect(m).toMatchObject({ waId: 'A1', isGroup: false, fromMe: false, senderJid: '9715@s.whatsapp.net', type: 'text', text: 'hi', mentions: [], media: null });
    const g = e.receive({ waId: 'G1', chatJid: '123@g.us', senderJid: '55@lid' }, 'history');
    expect(g.isGroup).toBe(true);
    const last = got[got.length - 1];
    expect(last).toMatchObject({ type: 'message', source: 'history', raw: { key: { id: 'G1', remoteJid: '123@g.us', fromMe: false } } });
  });

  it('sends, records, echoes later, and fails once on demand', async () => {
    const e = new FakeEngine();
    await e.start();
    const got: EngineEvent[] = [];
    e.on(x => got.push(x));
    const r = await e.sendText('9715@s.whatsapp.net', 'hello', { quotedId: 'Q' });
    expect(r.waMessageId).toBe('FAKE-1');
    expect(e.sent).toEqual([{ chatJid: '9715@s.whatsapp.net', text: 'hello', opts: { quotedId: 'Q' }, waMessageId: 'FAKE-1' }]);
    expect(got.length).toBe(0);
    await tick();
    expect(got[0]).toMatchObject({ type: 'message', source: 'live', message: { waId: 'FAKE-1', fromMe: true, senderJid: null, text: 'hello' } });
    e.failNextSend(new Error('463'));
    await expect(e.sendText('9715@s.whatsapp.net', 'x')).rejects.toThrow('463');
    expect((await e.sendText('9715@s.whatsapp.net', 'y')).waMessageId).toBe('FAKE-2');
  });

  it('no echo when echoSends is false', async () => {
    const e = new FakeEngine({ echoSends: false });
    await e.start();
    const got: EngineEvent[] = [];
    e.on(x => got.push(x));
    await e.sendText('a@s.whatsapp.net', 'x');
    await tick();
    expect(got).toEqual([]);
  });

  it('offline messages arrive after the next open, in order', async () => {
    const e = new FakeEngine();
    const got: string[] = [];
    e.on(x => { if (x.type === 'message') got.push(x.message.waId); if (x.type === 'connection') got.push(x.state); });
    await e.start();
    await e.stop();
    e.queueOffline({ waId: 'O1', chatJid: 'a@s.whatsapp.net' });
    e.queueOffline({ waId: 'O2', chatJid: 'a@s.whatsapp.net' });
    await e.start();
    expect(got).toEqual(['connecting', 'open', 'close', 'connecting', 'open', 'O1', 'O2']);
    expect(e.stopCount).toBe(1);
  });

  it('logout closes with 401; unsubscribe and throwing handlers', async () => {
    const e = new FakeEngine();
    const got: EngineEvent[] = [];
    e.on(() => { throw new Error('bad handler'); });
    const off = e.on(x => got.push(x));
    expect(e.handlerCount).toBe(2);
    await e.start();
    await e.logout();
    expect(e.loggedOut).toBe(true);
    expect(got[got.length - 1]).toEqual({ type: 'connection', state: 'close', code: 401 });
    off();
    expect(e.handlerCount).toBe(1);
    e.close(428);
    expect(got[got.length - 1]).toEqual({ type: 'connection', state: 'close', code: 401 });
  });

  it('records reads, presence, deletes, pairing, groups and media', async () => {
    const e = new FakeEngine();
    await e.start();
    await e.markRead('a@s.whatsapp.net', ['1', '2']);
    await e.sendPresence('a@s.whatsapp.net', 'composing');
    await e.deleteForEveryone('a@s.whatsapp.net', 'FAKE-9');
    expect(await e.requestPairingCode('971500000000')).toBe('12345678');
    e.groups = [{ jid: '1@g.us', subject: 'S', size: 2, announce: false, agentIsAdmin: false, participants: [], ephemeralSec: null, parentJid: null }];
    const gs = await e.fetchGroups();
    gs.pop();
    expect(e.groups.length).toBe(1);
    expect(e.fetchGroupsCalls).toBe(1);
    e.media.set('M1', Buffer.from('img'));
    expect((await e.downloadMedia({ key: { id: 'M1' } })).toString()).toBe('img');
    await expect(e.downloadMedia({ key: { id: 'nope' } })).rejects.toThrow('media not found');
    expect(e.reads).toEqual([{ chatJid: 'a@s.whatsapp.net', ids: ['1', '2'] }]);
    expect(e.presence).toEqual([{ chatJid: 'a@s.whatsapp.net', kind: 'composing' }]);
    expect(e.deleted).toEqual([{ chatJid: 'a@s.whatsapp.net', waMessageId: 'FAKE-9' }]);
    expect(e.pairingRequests).toEqual(['971500000000']);
  });
});
