// Contract: packages/importer/src/style.ts (pure part; plan 9 "Voice": 10-30 real lines from the agent, masked,
// in the script they actually use, only the agent's own messages, never pooled across agents)
//
// export type StyleLanguage = 'en' | 'ar' | 'mixed';
// export interface StyleCandidate {
//   text: string; chatId: string; ts: string;          // ts: ISO time, used for recency
//   messageId?: string; source: 'live' | 'history' | 'export';
// }
// export interface StyleSample { language: StyleLanguage; text: string; chatId: string; messageId?: string; source: StyleCandidate['source'] }
// export function detectLanguage(text: string): StyleLanguage;
//   counts Arabic letters (U+0600-U+06FF and U+0750-U+077F, excluding the Arabic-Indic digits U+0660-U+0669 and
//   U+06F0-U+06F9 and the punctuation U+060C, U+061B, U+061F) and Latin letters [A-Za-z]. No letters -> 'en'.
//   Arabic share >= 0.85 -> 'ar'; Latin share >= 0.85 -> 'en'; else 'mixed'. (Arabizi written in Latin counts as 'en'.)
// export function pickStyleSamples(candidates: StyleCandidate[], opts?: { limit?: number; perChatMax?: number; minChars?: number; maxChars?: number }): StyleSample[];
//   defaults: limit 30, perChatMax 5, minChars 8, maxChars 400.
//   1. every text is masked with ONE Masker from ./mask (personal data never reaches a sample);
//   2. dropped: length (after trim) < minChars or > maxChars; media placeholders ("<Media omitted>", "... omitted",
//      "<attached: ...>", "(file attached)"); deleted-message texts ("This message was deleted", "You deleted this message");
//      texts with no letter at all (only emoji, digits, punctuation); texts that are only a URL;
//      duplicates (compared lower-cased with whitespace collapsed; the most recent copy is kept);
//   3. order: candidates sorted by ts desc; chats ordered by their most recent candidate; then round-robin:
//      take the next newest sample from each chat in turn, at most perChatMax per chat, until limit;
//   4. output sorted by ts desc; text is the masked, trimmed text.
import { describe, it, expect } from 'vitest';
import { detectLanguage, pickStyleSamples, type StyleCandidate } from '../src/style';

const c = (text: string, chatId: string, ts: string, source: StyleCandidate['source'] = 'live'): StyleCandidate => ({ text, chatId, ts, source });

describe('detectLanguage', () => {
  it.each([
    ['Hi, the 2BR is still available', 'en'],
    ['مرحبا، الشقة متاحة للمعاينة غدا', 'ar'],
    ['السعر ١٢٠٬٠٠٠ درهم', 'ar'],
    ['Habibi the شقة is ready for viewing tomorrow', 'mixed'],
    ['inshallah bukra, ok?', 'en'],
    ['👍👍 123', 'en'],
  ])('%s -> %s', (text, lang) => {
    expect(detectLanguage(text)).toBe(lang);
  });
});

describe('pickStyleSamples', () => {
  it('masks, filters and keeps the agent voice', () => {
    const out = pickStyleSamples([
      c('Sure! Call me on +971 50 123 4567 anytime', 'a', '2024-03-05T10:00:00Z'),
      c('ok', 'a', '2024-03-05T10:01:00Z'),
      c('<Media omitted>', 'a', '2024-03-05T10:02:00Z'),
      c('image omitted', 'a', '2024-03-05T10:02:30Z'),
      c('IMG-1.jpg (file attached)', 'a', '2024-03-05T10:02:40Z'),
      c('This message was deleted', 'a', '2024-03-05T10:03:00Z'),
      c('😂😂😂😂😂😂😂😂', 'a', '2024-03-05T10:04:00Z'),
      c('https://example.com/listing/123', 'a', '2024-03-05T10:05:00Z'),
      c('x'.repeat(401), 'a', '2024-03-05T10:06:00Z'),
      c('  أهلا وسهلا، المعاينة الساعة ٥  ', 'a', '2024-03-05T10:07:00Z', 'export'),
    ]);
    expect(out).toEqual([
      { language: 'ar', text: 'أهلا وسهلا، المعاينة الساعة ٥', chatId: 'a', source: 'export' },
      { language: 'en', text: 'Sure! Call me on [PHONE_1] anytime', chatId: 'a', source: 'live' },
    ]);
  });

  it('drops duplicates keeping the most recent copy, and passes messageId through', () => {
    const out = pickStyleSamples([
      { ...c('Let me check and revert', 'a', '2024-03-01T10:00:00Z'), messageId: 'm1' },
      { ...c('let me  check and revert', 'b', '2024-03-02T10:00:00Z'), messageId: 'm2' },
    ]);
    expect(out).toEqual([{ language: 'en', text: 'let me  check and revert', chatId: 'b', messageId: 'm2', source: 'live' }]);
  });

  it('spreads samples across chats round-robin, caps per chat and overall, newest first', () => {
    const cands: StyleCandidate[] = [];
    for (let i = 0; i < 10; i++) cands.push(c(`chat A message number ${i}`, 'A', `2024-03-10T10:${String(i).padStart(2, '0')}:00Z`));
    for (let i = 0; i < 2; i++) cands.push(c(`chat B message number ${i}`, 'B', `2024-03-01T10:${String(i).padStart(2, '0')}:00Z`));
    for (let i = 0; i < 3; i++) cands.push(c(`chat C message number ${i}`, 'C', `2024-03-05T10:${String(i).padStart(2, '0')}:00Z`));
    // chats by recency: A (03-10), C (03-05), B (03-01) -> A9, C2, B1, A8, C1, B0, A7
    const out = pickStyleSamples(cands, { limit: 7, perChatMax: 4 });
    expect(out).toHaveLength(7);
    const per = (o: typeof out, id: string) => o.filter(s => s.chatId === id).length;
    expect([per(out, 'A'), per(out, 'B'), per(out, 'C')]).toEqual([3, 2, 2]);
    expect(out[0].text).toBe('chat A message number 9');
    expect(out.map(s => s.text)).toContain('chat C message number 1');
    expect(out.map(s => s.text)).not.toContain('chat C message number 0');
    const all = pickStyleSamples(cands, { perChatMax: 4 });
    expect([per(all, 'A'), per(all, 'B'), per(all, 'C')]).toEqual([4, 2, 3]);
  });

  it('returns nothing for no usable input', () => {
    expect(pickStyleSamples([])).toEqual([]);
    expect(pickStyleSamples([c('ok', 'a', '2024-01-01T00:00:00Z')])).toEqual([]);
  });
});
