// Contract: packages/importer/src/fingerprint.ts  (plan 10 step 5: chat, minute, side, cleaned-text hash)
//
// export function localToUtc(ts: string, offsetMinutes?: number): Date;
//   ts is the export's wall-clock "YYYY-MM-DDTHH:MM:SS" (no zone). offsetMinutes is the zone's offset from
//   UTC, default 240 (Dubai, UTC+4, no daylight saving). "2024-03-05T14:07:00" at +240 -> 2024-03-05T10:07:00Z.
//   Throws on a malformed ts.
// export function cleanForFingerprint(text: string): string;
//   NFC; remove U+200B-U+200F, U+202A-U+202E, U+2066-U+2069, U+FEFF; U+00A0 and U+202F -> space;
//   collapse every run of whitespace (including newlines) to one space; trim. Case is kept.
// export interface FingerprintInput { chatId: string; at: Date; fromMe: boolean; kind: 'text' | 'media'; text: string }
// export function fingerprintKey(i: FingerprintInput): string;
//   `${chatId}|${minute}|${fromMe ? 'me' : 'them'}|${h}` where minute is `at` floored to the minute as
//   "YYYY-MM-DDTHH:MMZ" (UTC) and h is the hex sha256 of cleanForFingerprint(text) for 'text', or of the
//   literal "<media>" for 'media' (media captions differ between export and live, so they are ignored).
// export function fingerprints(items: FingerprintInput[]): string[];
//   for each item, in order: hex sha256 of `${fingerprintKey(item)}#${n}` where n counts earlier items in
//   THE SAME LIST with the same key (0 for the first). Two identical "ok" lines in one minute get two
//   different fingerprints, and the same file always gives the same list.
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { localToUtc, cleanForFingerprint, fingerprintKey, fingerprints } from '../src/fingerprint';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('localToUtc', () => {
  it('converts Dubai wall-clock time to UTC by default and honours another offset', () => {
    expect(localToUtc('2024-03-05T14:07:00').toISOString()).toBe('2024-03-05T10:07:00.000Z');
    expect(localToUtc('2024-03-05T02:30:15').toISOString()).toBe('2024-03-04T22:30:15.000Z');
    expect(localToUtc('2024-03-05T14:07:00', 0).toISOString()).toBe('2024-03-05T14:07:00.000Z');
    expect(localToUtc('2024-03-05T14:07:00', 330).toISOString()).toBe('2024-03-05T08:37:00.000Z');
  });
  it('throws on malformed input', () => {
    expect(() => localToUtc('05/03/2024 14:07')).toThrow();
    expect(() => localToUtc('2024-13-05T14:07:00')).toThrow();
  });
});

describe('cleanForFingerprint', () => {
  it('removes invisible marks and normalises spaces', () => {
    expect(cleanForFingerprint('‎ Hello  there\n\nfriend  ')).toBe('Hello there friend');
    expect(cleanForFingerprint('‫مرحبا‬')).toBe('مرحبا');
    expect(cleanForFingerprint('é')).toBe('é');
    expect(cleanForFingerprint('OK')).toBe('OK');
  });
});

describe('fingerprints', () => {
  const at = new Date('2024-03-05T10:07:42Z');
  it('builds the key from chat, UTC minute, side and the cleaned text hash', () => {
    expect(fingerprintKey({ chatId: 'c1', at, fromMe: true, kind: 'text', text: ' Hi‎ there ' }))
      .toBe(`c1|2024-03-05T10:07Z|me|${sha('Hi there')}`);
    expect(fingerprintKey({ chatId: 'c1', at, fromMe: false, kind: 'media', text: 'caption' }))
      .toBe(`c1|2024-03-05T10:07Z|them|${sha('<media>')}`);
  });

  it('matches the same message seen live (with seconds) and in an export (without)', () => {
    const live = fingerprints([{ chatId: 'c1', at: new Date('2024-03-05T10:07:42Z'), fromMe: false, kind: 'text', text: 'Is it available?' }]);
    const exp = fingerprints([{ chatId: 'c1', at: localToUtc('2024-03-05T14:07:00'), fromMe: false, kind: 'text', text: 'Is it  available?' }]);
    expect(exp).toEqual(live);
  });

  it('separates repeats in the same minute, deterministically', () => {
    const items = [
      { chatId: 'c1', at, fromMe: true, kind: 'text' as const, text: 'ok' },
      { chatId: 'c1', at, fromMe: false, kind: 'text' as const, text: 'ok' },
      { chatId: 'c1', at, fromMe: true, kind: 'text' as const, text: 'ok' },
    ];
    const fp = fingerprints(items);
    expect(new Set(fp).size).toBe(3);
    expect(fp[0]).toBe(sha(fingerprintKey(items[0]) + '#0'));
    expect(fp[2]).toBe(sha(fingerprintKey(items[0]) + '#1'));
    expect(fingerprints(items)).toEqual(fp);
  });

  it('differs by chat, side, minute and text', () => {
    const base = { chatId: 'c1', at, fromMe: true, kind: 'text' as const, text: 'hello' };
    const [a] = fingerprints([base]);
    expect(fingerprints([{ ...base, chatId: 'c2' }])[0]).not.toBe(a);
    expect(fingerprints([{ ...base, fromMe: false }])[0]).not.toBe(a);
    expect(fingerprints([{ ...base, at: new Date('2024-03-05T10:08:00Z') }])[0]).not.toBe(a);
    expect(fingerprints([{ ...base, text: 'hello!' }])[0]).not.toBe(a);
  });
});
