// Export dedupe fingerprints (plan 10 step 5). Contract: test/fingerprint.test.ts header.
import { createHash } from 'node:crypto';

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/;

/** Export wall-clock time -> UTC instant. Default zone: Dubai (UTC+4, no daylight saving). */
export function localToUtc(ts: string, offsetMinutes = 240): Date {
  const m = TS_RE.exec(ts);
  if (!m) throw new Error('localToUtc: expected YYYY-MM-DDTHH:MM:SS');
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) throw new Error('localToUtc: out of range');
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const back = new Date(ms);
  if (back.getUTCDate() !== d) throw new Error('localToUtc: no such day');
  return new Date(ms - offsetMinutes * 60_000);
}

const INVISIBLE = /[​-‏‪-‮⁦-⁩﻿]/g;

export function cleanForFingerprint(text: string): string {
  return text.normalize('NFC').replace(INVISIBLE, '').replace(/[  ]/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface FingerprintInput { chatId: string; at: Date; fromMe: boolean; kind: 'text' | 'media'; text: string }

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

export function fingerprintKey(i: FingerprintInput): string {
  const minute = i.at.toISOString().slice(0, 16) + 'Z';
  const h = sha256(i.kind === 'media' ? '<media>' : cleanForFingerprint(i.text));
  return `${i.chatId}|${minute}|${i.fromMe ? 'me' : 'them'}|${h}`;
}

export function fingerprints(items: FingerprintInput[]): string[] {
  const seen = new Map<string, number>();
  return items.map(item => {
    const key = fingerprintKey(item);
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return sha256(`${key}#${n}`);
  });
}
