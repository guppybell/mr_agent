// Spec for src/lib/format.ts and src/lib/offline-queue.ts (plus the lead-written apiPath).
import { describe, expect, it } from 'vitest';
import type { ChatSummary } from '@mr-agent/shared';
import { apiPath, ApiError } from '../src/lib/api';
import { secondsUntil, sendingInLabel, modeMarker, timeLabel, verdictLabel } from '../src/lib/format';
import { createOfflineQueue, memoryKV, type QueuedAction } from '../src/lib/offline-queue';

describe('apiPath (lead-written, already passing)', () => {
  it('builds paths and queries from ROUTES', () => {
    expect(apiPath('messages', { id: 'c 1' }, { before: 'm9' })).toEqual({ method: 'GET', path: '/v1/chats/c%201/messages?before=m9' });
    expect(apiPath('chats', {}, { cursor: null })).toEqual({ method: 'GET', path: '/v1/chats' });
    expect(apiPath('cancelQueued', { id: 'm1' })).toEqual({ method: 'POST', path: '/v1/messages/m1/cancel' });
    expect(() => apiPath('chat')).toThrow(/:id/);
  });
});

describe('format', () => {
  const now = Date.parse('2026-11-29T10:00:00.000Z');
  it('secondsUntil rounds up and never goes below 0', () => {
    expect(secondsUntil('2026-11-29T10:00:40.000Z', now)).toBe(40);
    expect(secondsUntil('2026-11-29T10:00:00.200Z', now)).toBe(1);
    expect(secondsUntil('2026-11-29T09:59:00.000Z', now)).toBe(0);
  });
  it('sendingInLabel', () => {
    expect(sendingInLabel('2026-11-29T10:00:40.000Z', now)).toBe('sending in 40 s');
    expect(sendingInLabel('2026-11-29T10:00:01.000Z', now)).toBe('sending in 1 s');
    expect(sendingInLabel('2026-11-29T09:00:00.000Z', now)).toBe('sending now');
  });
  const chat = (p: Partial<ChatSummary>): ChatSummary => ({ id: 'c', sessionId: 's', kind: 'dm', title: 't', privacy: 'normal', watched: true, replyMode: 'approve', autopilotPausedUntil: null, lastMessageAt: null, lastMessagePreview: null, unread: 0, pendingDraftId: null, ...p });
  it('modeMarker: Approve, Autopilot, Paused (pause still in the future), AI off, Private', () => {
    expect(modeMarker(chat({}), now)).toBe('Approve');
    expect(modeMarker(chat({ replyMode: 'autopilot' }), now)).toBe('Autopilot');
    expect(modeMarker(chat({ replyMode: 'autopilot', autopilotPausedUntil: '2026-11-29T10:30:00.000Z' }), now)).toBe('Paused');
    expect(modeMarker(chat({ replyMode: 'autopilot', autopilotPausedUntil: '2026-11-29T09:30:00.000Z' }), now)).toBe('Autopilot');
    expect(modeMarker(chat({ privacy: 'ai_off', replyMode: 'autopilot' }), now)).toBe('AI off');
    expect(modeMarker(chat({ privacy: 'private' }), now)).toBe('Private');
  });
  it('timeLabel: "" for null, HH:MM (24h, Asia/Dubai) for today, "D Mon" otherwise', () => {
    expect(timeLabel(null, now)).toBe('');
    expect(timeLabel('2026-11-29T08:05:00.000Z', now)).toBe('12:05');
    expect(timeLabel('2026-11-20T08:05:00.000Z', now)).toBe('20 Nov');
  });
  it('verdictLabel covers every verdict', () => {
    expect(verdictLabel('pending')).toBe('Waiting for you');
    expect(verdictLabel('approved')).toBe('Approved');
    expect(verdictLabel('edited')).toBe('Edited and sent');
    expect(verdictLabel('discarded')).toBe('Discarded');
    expect(verdictLabel('auto_sent')).toBe('Sent by autopilot');
    expect(verdictLabel('held')).toBe('Held: needs you');
    expect(verdictLabel('unsent_by_agent')).toBe('Deleted by you');
  });
});

describe('offline queue', () => {
  const a = (id: string): QueuedAction => ({ id, kind: 'draftSend', targetId: 'd-' + id, text: null, idempotencyKey: 'k-' + id, at: '2026-11-29T10:00:00.000Z' });
  it('persists actions in the KV under "mr-agent.offline-queue" as JSON, in order', () => {
    const kv = memoryKV();
    const q = createOfflineQueue(kv, async () => {});
    q.add(a('1')); q.add(a('2'));
    expect(JSON.parse(kv.getItem('mr-agent.offline-queue')!).map((x: QueuedAction) => x.id)).toEqual(['1', '2']);
    expect(createOfflineQueue(kv, async () => {}).list().map(x => x.id)).toEqual(['1', '2']);
  });
  it('adding the same id twice keeps one', () => {
    const q = createOfflineQueue(memoryKV(), async () => {});
    q.add(a('1')); q.add(a('1'));
    expect(q.list().length).toBe(1);
  });
  it('flush runs in order and removes sent ones', async () => {
    const seen: string[] = [];
    const q = createOfflineQueue(memoryKV(), async (x) => { seen.push(x.id); });
    q.add(a('1')); q.add(a('2'));
    expect(await q.flush()).toEqual({ sent: 2, dropped: 0, left: 0 });
    expect(seen).toEqual(['1', '2']);
    expect(q.list()).toEqual([]);
  });
  it('a network error (TypeError) stops the flush and keeps the rest', async () => {
    const q = createOfflineQueue(memoryKV(), async (x) => { if (x.id === '2') throw new TypeError('Failed to fetch'); });
    q.add(a('1')); q.add(a('2')); q.add(a('3'));
    expect(await q.flush()).toEqual({ sent: 1, dropped: 0, left: 2 });
    expect(q.list().map(x => x.id)).toEqual(['2', '3']);
  });
  it('a 4xx ApiError drops that action and continues; a 5xx keeps it and stops', async () => {
    const q = createOfflineQueue(memoryKV(), async (x) => {
      if (x.id === '1') throw new ApiError(409, 'not_pending', 'x');
      if (x.id === '3') throw new ApiError(503, 'down', 'x');
    });
    q.add(a('1')); q.add(a('2')); q.add(a('3')); q.add(a('4'));
    expect(await q.flush()).toEqual({ sent: 1, dropped: 1, left: 2 });
    expect(q.list().map(x => x.id)).toEqual(['3', '4']);
  });
  it('a second flush while one is running waits for the same result (no double send)', async () => {
    let calls = 0;
    const q = createOfflineQueue(memoryKV(), async () => { calls++; await new Promise(r => setTimeout(r, 20)); });
    q.add(a('1'));
    const [r1, r2] = await Promise.all([q.flush(), q.flush()]);
    expect(calls).toBe(1);
    expect(r1).toEqual(r2);
  });
  it('subscribe is told the new list after add and after flush', async () => {
    const q = createOfflineQueue(memoryKV(), async () => {});
    const sizes: number[] = [];
    const off = q.subscribe(l => sizes.push(l.length));
    q.add(a('1'));
    await q.flush();
    off();
    q.add(a('2'));
    expect(sizes).toEqual([1, 0]);
  });
  it('broken JSON in storage is treated as empty', () => {
    const kv = memoryKV(); kv.setItem('mr-agent.offline-queue', '{nope');
    expect(createOfflineQueue(kv, async () => {}).list()).toEqual([]);
  });
});

