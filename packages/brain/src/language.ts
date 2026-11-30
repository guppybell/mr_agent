// Language detection for drafts and client messages. Contract: test/facts.test.ts header.
import type { Lang } from './types';

const ARABIC = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const LATIN = /[A-Za-z\u00C0-\u024F]/;

/** 'ar' / 'en' when one alphabet is >= 70% of the letters; 'mixed' otherwise; no letters -> 'en'. */
export function detectLanguage(text: string): Lang {
  let arabic = 0;
  let latin = 0;
  for (const ch of text) {
    if (ARABIC.test(ch)) arabic++;
    else if (LATIN.test(ch)) latin++;
  }
  const total = arabic + latin;
  if (total === 0) return 'en';
  if (arabic / total >= 0.7) return 'ar';
  if (latin / total >= 0.7) return 'en';
  return 'mixed';
}
