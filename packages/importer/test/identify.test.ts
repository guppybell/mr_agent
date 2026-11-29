// Contract: packages/importer/src/identify.ts  (plan 10 step 4: pick the chat, confirm which side is "me")
//
// import type { ExportMessage } from '@mr-agent/core';
// export interface SenderStat { name: string; messages: number; first: string; last: string } // first/last = ts
// export function senderStats(messages: ExportMessage[]): SenderStat[];
//   one entry per distinct non-null sender; sorted by messages desc, then name asc.
// export function guessMe(stats: SenderStat[], agentNames: string[]): { meName: string | null; confident: boolean };
//   compares names after normalising (NFC, strip U+200E/U+200F/U+202A-U+202E/U+2066-U+2069, trim, collapse spaces,
//   lower-case). An exact normalised match with any agent name -> that sender, confident true.
//   Else exactly one sender whose normalised name starts with or contains a normalised agent name of at least 3
//   characters -> that sender, confident false. Else { meName: null, confident: false }.
// export function isGroupExport(messages: ExportMessage[]): boolean;
//   true when there are more than 2 distinct senders, or a system message (sender null) matches
//   /created group|created this group|changed the subject|added|left$|removed|joined using this group's invite link|أنشأ|أضاف|غادر/i.
// export interface ChatCandidate { chatId: string; title: string | null; kind: 'dm' | 'group' }
// export function rankChats(chatName: string | null, candidates: ChatCandidate[], opts?: { group?: boolean }):
//   { chatId: string; score: number }[];
//   score in (0, 1]: normalised names (as above, plus emoji and punctuation removed) equal -> 1;
//   one contains the other -> 0.8; else token Jaccard similarity * 0.7. Candidates with score 0 or a null title
//   are left out. When opts.group is given, candidates of the other kind have their score halved.
//   Sorted by score desc, then by title asc. chatName null -> [].
import { describe, it, expect } from 'vitest';
import type { ExportMessage } from '@mr-agent/core';
import { senderStats, guessMe, isGroupExport, rankChats } from '../src/identify';

const msg = (ts: string, sender: string | null, text = 'x'): ExportMessage =>
  ({ ts, sender, text, kind: sender ? 'text' : 'system' });

const dm = [
  msg('2024-03-05T14:07:00', null, 'Messages and calls are end-to-end encrypted.'),
  msg('2024-03-05T14:08:00', 'Ahmed Khan'),
  msg('2024-03-05T14:09:00', 'Sara (Agent)'),
  msg('2024-03-05T14:10:00', 'Ahmed Khan'),
  msg('2024-03-06T09:00:00', 'Ahmed Khan'),
];

describe('senders', () => {
  it('counts messages per sender with first and last times', () => {
    expect(senderStats(dm)).toEqual([
      { name: 'Ahmed Khan', messages: 3, first: '2024-03-05T14:08:00', last: '2024-03-06T09:00:00' },
      { name: 'Sara (Agent)', messages: 1, first: '2024-03-05T14:09:00', last: '2024-03-05T14:09:00' },
    ]);
    expect(senderStats([])).toEqual([]);
  });

  it('guesses which side is the agent', () => {
    const stats = senderStats(dm);
    expect(guessMe(stats, ['sara (agent)'])).toEqual({ meName: 'Sara (Agent)', confident: true });
    expect(guessMe(stats, ['‎Sara  (Agent) '])).toEqual({ meName: 'Sara (Agent)', confident: true });
    expect(guessMe(stats, ['Sara'])).toEqual({ meName: 'Sara (Agent)', confident: false });
    expect(guessMe(stats, ['Jo'])).toEqual({ meName: null, confident: false });
    expect(guessMe(stats, [])).toEqual({ meName: null, confident: false });
    const two = senderStats([msg('2024-01-01T00:00:00', 'Sara Ali'), msg('2024-01-01T00:00:00', 'Sara Khan')]);
    expect(guessMe(two, ['Sara'])).toEqual({ meName: null, confident: false });
  });
});

describe('group detection', () => {
  it('is false for a two-person chat and true for three senders or group system lines', () => {
    expect(isGroupExport(dm)).toBe(false);
    expect(isGroupExport([...dm, msg('2024-03-06T10:00:00', 'Omar')])).toBe(true);
    expect(isGroupExport([msg('2024-03-06T10:00:00', null, 'Ahmed created group "Marina Leads"'), msg('2024-03-06T10:01:00', 'Ahmed')])).toBe(true);
    expect(isGroupExport([msg('2024-03-06T10:00:00', null, 'Sara left')])).toBe(true);
    expect(isGroupExport([msg('2024-03-06T10:00:00', null, 'أحمد أنشأ المجموعة')])).toBe(true);
  });
});

describe('rankChats', () => {
  const candidates = [
    { chatId: 'c1', title: 'Ahmed Khan', kind: 'dm' as const },
    { chatId: 'c2', title: 'Ahmed Khan 🏠 Marina', kind: 'dm' as const },
    { chatId: 'c3', title: 'Khan Brothers', kind: 'group' as const },
    { chatId: 'c4', title: null, kind: 'dm' as const },
    { chatId: 'c5', title: 'Omar', kind: 'dm' as const },
  ];
  it('ranks exact, containing and overlapping names', () => {
    const r = rankChats('ahmed  KHAN', candidates);
    expect(r.map(x => x.chatId)).toEqual(['c1', 'c2', 'c3']);
    expect(r[0].score).toBe(1);
    expect(r[1].score).toBeCloseTo(0.8);
    expect(r[2].score).toBeCloseTo(0.7 * (1 / 3));
  });
  it('halves the other kind when the export is a group or a DM', () => {
    const r = rankChats('Khan Brothers', candidates, { group: false });
    expect(r.find(x => x.chatId === 'c3')!.score).toBeCloseTo(0.5);
    expect(rankChats('Khan Brothers', candidates, { group: true })[0]).toEqual({ chatId: 'c3', score: 1 });
  });
  it('returns nothing without a name', () => {
    expect(rankChats(null, candidates)).toEqual([]);
  });
});
