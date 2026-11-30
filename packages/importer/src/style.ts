// Agent style samples (plan 9 "Voice": 10-30 real lines from the agent, masked, in the
// script they actually use, only the agent's own messages, never pooled across agents).
// Contract: packages/importer/test/style.test.ts.
//
// Pure: no I/O. Every text is masked with ONE Masker (plan 10 step 6: personal data
// never reaches a sample), then filtered, deduped (most recent copy kept), spread
// round-robin across chats so one busy chat cannot fill the list, and returned newest first.

import { Masker } from './mask';

export type StyleLanguage = 'en' | 'ar' | 'mixed';

export interface StyleCandidate {
  text: string;
  chatId: string;
  ts: string; // ISO time, used for recency
  messageId?: string;
  source: 'live' | 'history' | 'export';
}

export interface StyleSample {
  language: StyleLanguage;
  text: string;
  chatId: string;
  messageId?: string;
  source: StyleCandidate['source'];
}

export interface StyleOptions {
  limit?: number;
  perChatMax?: number;
  minChars?: number;
  maxChars?: number;
}

const DEFAULTS = { limit: 30, perChatMax: 5, minChars: 8, maxChars: 400 };

// Arabic letters: U+0600-U+06FF and U+0750-U+077F, minus Arabic-Indic digits and the
// Arabic punctuation U+060C (،), U+061B (؛), U+061F (؟).
const ARABIC_LETTER = /[\u0600-\u06FF\u0750-\u077F]/u;
const ARABIC_DIGIT = /[\u0660-\u0669\u06F0-\u06F9]/u;
const ARABIC_PUNCT = /[\u060C\u061B\u061F]/u;
const LATIN_LETTER = /[A-Za-z]/;

/**
 * Script of a text: all letters Arabic -> 'ar'; all letters Latin (or none) -> 'en';
 * any other Arabic/Latin mixture -> 'mixed'. Digits and punctuation are not letters.
 * (The equal split rule is the one the contract test fixes: a mostly-Latin line with
 * Arabic loan words, e.g. "Habibi the شقة ...", is 'mixed', not 'en'.)
 */
export function detectLanguage(text: string): StyleLanguage {
  let arabic = 0;
  let latin = 0;
  for (const ch of text) {
    if (LATIN_LETTER.test(ch)) latin += 1;
    else if (ARABIC_DIGIT.test(ch) || ARABIC_PUNCT.test(ch)) continue;
    else if (ARABIC_LETTER.test(ch)) arabic += 1;
  }
  if (arabic === 0) return 'en';
  if (latin === 0) return 'ar';
  return 'mixed';
}

// -- filters -------------------------------------------------------------------

// Media placeholders from WhatsApp exports and the connector's own markers.
const MEDIA_PLACEHOLDER =
  /<\s*media\s+omitted\s*>|(?:\b[\w.-]+\s+)?\bomitted\b|<\s*attached\b[^>]*>|\(\s*file\s+attached\s*\)/i;

// Tombstones of deleted messages (English export and app strings).
const DELETED_MESSAGE = /^(?:this message was deleted|you deleted this message)\.?$/i;

const ANY_LETTER = /[\p{L}]/u;

// A text that is only a URL (optionally prefixed with http(s):// or www.).
const ONLY_URL = /^(?:https?:\/\/|www\.)\S+$/i;

/** Lower-cased, whitespace-collapsed key used for duplicate detection. */
function dedupeKey(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function trimmed(text: string): string {
  return text.trim();
}

/** True when the trimmed text passes every drop rule of the contract. */
function keepText(text: string, minChars: number, maxChars: number): boolean {
  if (text.length < minChars || text.length > maxChars) return false;
  if (MEDIA_PLACEHOLDER.test(text)) return false;
  if (DELETED_MESSAGE.test(text)) return false;
  if (!ANY_LETTER.test(text)) return false;
  if (ONLY_URL.test(text)) return false;
  return true;
}

// -- picker --------------------------------------------------------------------

/**
 * Pick up to `limit` masked style samples: newest first, round-robin across chats
 * (chats ordered by their newest candidate, at most `perChatMax` per chat).
 * Never throws; unusable candidates are dropped.
 */
export function pickStyleSamples(candidates: StyleCandidate[], opts: StyleOptions = {}): StyleSample[] {
  const limit = opts.limit ?? DEFAULTS.limit;
  const perChatMax = opts.perChatMax ?? DEFAULTS.perChatMax;
  const minChars = opts.minChars ?? DEFAULTS.minChars;
  const maxChars = opts.maxChars ?? DEFAULTS.maxChars;
  if (limit <= 0) return [];

  const masker = new Masker();

  // 1 + 2: mask with one Masker, then filter. Masking happens before trimming so tokens
  // stay stable, but the length rules apply to the trimmed text.
  type Kept = { sample: StyleSample; at: number; key: string };
  const kept: Kept[] = [];
  for (const cand of candidates) {
    if (typeof cand.ts !== 'string') continue;
    const at = Date.parse(cand.ts);
    if (Number.isNaN(at)) continue;
    const text = trimmed(masker.mask(cand.text));
    if (!keepText(text, minChars, maxChars)) continue;
    kept.push({
      at,
      key: dedupeKey(text),
      sample: {
        language: detectLanguage(text),
        text,
        chatId: cand.chatId,
        ...(cand.messageId === undefined ? {} : { messageId: cand.messageId }),
        source: cand.source,
      },
    });
  }

  // Duplicates: keep the most recent copy. Sort newest first (stable) then keep the
  // first copy of each key.
  kept.sort((a, b) => b.at - a.at);
  const seen = new Set<string>();
  const unique: Kept[] = [];
  for (const k of kept) {
    if (seen.has(k.key)) continue;
    seen.add(k.key);
    unique.push(k);
  }

  // 3: group by chat (chats in order of their newest candidate, since `unique` is
  // newest first), then round-robin.
  const queues = new Map<string, Kept[]>();
  const order: string[] = [];
  for (const k of unique) {
    let q = queues.get(k.sample.chatId);
    if (!q) {
      q = [];
      queues.set(k.sample.chatId, q);
      order.push(k.sample.chatId);
    }
    q.push(k);
  }

  const perChat = new Map<string, number>();
  const taken: Kept[] = [];
  let progress = true;
  while (taken.length < limit && progress) {
    progress = false;
    for (const chatId of order) {
      if (taken.length >= limit) break;
      const q = queues.get(chatId)!;
      const used = perChat.get(chatId) ?? 0;
      if (used >= perChatMax || q.length === 0) continue;
      taken.push(q.shift()!);
      perChat.set(chatId, used + 1);
      progress = true;
    }
  }

  // 4: newest first.
  taken.sort((a, b) => b.at - a.at);
  return taken.map((k) => k.sample);
}
