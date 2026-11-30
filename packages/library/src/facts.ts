// Fact extraction from parsed listing documents (plan 9: every fact carries as_of and valid_until, so a
// stale price can never back a draft). Contract: the comment header of packages/library/test/facts.test.ts.
// Never log message text, phone numbers or keys.
import type { ExtractedFact, FactField, ParsedDoc } from './types.ts';

export interface FactOptions {
  asOf: string;                  // YYYY-MM-DD: upload date or the date the agent gave
  validUntil?: string | null;    // the agent's own expiry for this document, if any
  defaultValidDays?: number;     // default 30: expiry for price, rent, availability and service_charge
  title?: string | null;         // listing key fallback (else doc.title, else null)
}

// Fields whose value goes stale: they expire defaultValidDays after asOf when the document has no expiry.
const DATED_FIELDS = new Set<FactField>(['price', 'rent', 'availability', 'service_charge']);

// ---------------------------------------------------------------------------------------------
// Digits and numbers

const AR_DIGITS = '\u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669';
const FA_DIGITS = '\u06F0\u06F1\u06F2\u06F3\u06F4\u06F5\u06F6\u06F7\u06F8\u06F9';
const AR_THOUSANDS = '\u066C';

/** Arabic-Indic and extended Arabic-Indic digits to ASCII (1:1 length, offsets stay valid). */
function toAsciiDigits(s: string): string {
  return s.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (d) => {
    const code = d.charCodeAt(0);
    const zero = code >= 0x06f0 ? 0x06f0 : 0x0660;
    return String(code - zero);
  });
}

function magnitude(word: string): number | null {
  const w = word.toLowerCase();
  if (w === 'm' || w === 'million') return 1_000_000;
  if (w === 'k') return 1_000;
  return null;
}

/** parseAmount contract: first number in s, Arabic digits -> ASCII, thousands separators removed,
 *  K / M / million suffixes multiplied. */
export function parseAmount(s: string): number | null {
  const t = toAsciiDigits(s).split(AR_THOUSANDS).join('').replace(/,/g, '');
  const m = /(\d+(?:\.\d+)?)(?:\s*(million|k|m)\b)?/i.exec(t);
  if (!m) return null;
  const base = Number(m[1]);
  if (!Number.isFinite(base)) return null;
  const mult = m[2] ? magnitude(m[2]) : null;
  const n = mult ? base * mult : base;
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------------------------
// Dates

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'];
// longest names first so "march" is not cut to "mar" by an earlier alternative
const MONTH_SRC = [...MONTHS, ...MONTHS.map((m) => m.slice(0, 3))]
  .sort((a, b) => b.length - a.length)
  .join('|');

const DATE_RE = new RegExp(
  [
    // 2026-11-01
    '(?<iso>\\b(?<iy>\\d{4})-(?<im>0?[1-9]|1[0-2])-(?<id>0?[1-9]|[12]\\d|3[01])\\b)',
    // 01/11/2026 or 1.11.2026 (day/month/year, UAE)
    '(?<num>\\b(?<nd>\\d{1,2})\\s*[/.]\\s*(?<nm>\\d{1,2})\\s*[/.]\\s*(?<ny>\\d{4}))',
    // 1 Nov 2026 / 1st November 2026
    `(?<df>\\b(?<dd>\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?<dmn>${MONTH_SRC})\\.?\\s*,?\\s*(?<dy>\\d{4})\\b)`,
    // November 1, 2026 / Nov 1 2026
    `(?<mf>\\b(?<mmn>${MONTH_SRC})\\.?\\s+(?<md>\\d{1,2})(?:st|nd|rd|th)?\\s*,?\\s*(?<my>\\d{4})\\b)`,
  ].join('|'),
  'gi',
);

function monthIndex(name: string): number {
  const w = name.toLowerCase().replace(/\.$/, '');
  const full = MONTHS.indexOf(w);
  if (full >= 0) return full;
  return MONTHS.findIndex((m) => m.slice(0, 3) === w.slice(0, 3));
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Valid calendar date as YYYY-MM-DD, or null (31/02/2026 is rejected). */
function makeDate(y: string, m: string, d: string): string | null {
  const yy = Number(y);
  const mm = Number(m);
  const dd = Number(d);
  if (!Number.isInteger(yy) || !(mm >= 1 && mm <= 12) || !(dd >= 1 && dd <= 31)) return null;
  const dt = new Date(Date.UTC(yy, mm - 1, dd));
  if (dt.getUTCFullYear() !== yy || dt.getUTCMonth() !== mm - 1 || dt.getUTCDate() !== dd) return null;
  return `${String(yy).padStart(4, '0')}-${pad2(mm)}-${pad2(dd)}`;
}

interface RawDate { text: string; at: number; iso: string }

/** Every date expression in s, in order of appearance. Invalid calendar dates are skipped. */
function findDates(s: string): RawDate[] {
  const src = toAsciiDigits(s);
  const re = new RegExp(DATE_RE.source, 'gi');
  const out: RawDate[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const g = m.groups ?? {};
    let iso: string | null = null;
    if (g.iso) iso = makeDate(g.iy, g.im, g.id);
    else if (g.num) iso = makeDate(g.ny, g.nm, g.nd);
    else if (g.df) iso = makeDate(g.dy, String(monthIndex(g.dmn) + 1), g.dd);
    else if (g.mf) iso = makeDate(g.my, String(monthIndex(g.mmn) + 1), g.md);
    if (!iso) continue;
    out.push({ text: m[0], at: m.index, iso });
  }
  return out;
}

/** One date in a string as YYYY-MM-DD, or null. */
export function parseDocDate(s: string): string | null {
  return findDates(s)[0]?.iso ?? null;
}

function addDays(iso: string, days: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m || !Number.isFinite(days)) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Math.trunc(days)));
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// "as of 1 Nov 2026" -> asOf; "valid until 30 Nov 2026" -> validity. The date may sit on either side.
const AS_OF_WORDS = ['as of', 'as at', 'dated', 'updated', 'effective', '\u0628\u062a\u0627\u0631\u064a\u062e'];
const VALID_WORDS = ["valid until", 'valid till', 'valid through', 'valid to', 'expires', 'expiry',
  '\u0635\u0627\u0644\u062d \u062d\u062a\u0649'];

/** Date after one of `words`: the first rule (in `words` order) that has a date near the word wins;
 *  at the same distance the later date wins. A date may also precede the word ("dated 2026-11-01"). */
function dateNearWords(s: string, words: string[]): string | null {
  const src = toAsciiDigits(s);
  const dates = findDates(s);
  if (dates.length === 0) return null;
  for (const word of words) {
    const term = word.includes(' ') ? escapeRe(word).replace(/ /g, '\\s+') : `\\b${escapeRe(word)}\\b`;
    const re = new RegExp(term, 'gi');
    let hit: { iso: string; gap: number; after: boolean } | null = null;
    let w: RegExpExecArray | null;
    while ((w = re.exec(src))) {
      const wStart = w.index;
      const wEnd = w.index + w[0].length;
      for (const d of dates) {
        const dEnd = d.at + d.text.length;
        let gap: number;
        let after: boolean;
        if (d.at >= wEnd) { gap = d.at - wEnd; after = true; }
        else if (dEnd <= wStart) { gap = wStart - dEnd; after = false; }
        else continue; // overlapping, cannot happen with these patterns
        const between = after ? src.slice(wEnd, d.at) : src.slice(dEnd, wStart);
        if (between.length > 40 || (after && between.includes('\n'))) continue;
        if (!hit || gap < hit.gap || (gap === hit.gap && after && !hit.after)) hit = { iso: d.iso, gap, after };
      }
      if (re.lastIndex === w.index) re.lastIndex += 1;
    }
    if (hit) return hit.iso;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Amounts, rent/size words, availability
/** An amount: [start, end) covers the currency, number, suffix and period words; valueText = line.slice(start, end). */
interface Amount { start: number; end: number; num: number }

const CUR = '(AED|Dhs|\u062f\u0631\u0647\u0645)';
const CUR_RE = new RegExp(CUR, 'i');
// period words that continue a rent amount: "per year", "/yr", "p.a.", "yearly", "annual", "سنويا"
const PERIOD_AFTER = /^\s*(?:per\s+(?:year|annum|month)|a\s+year|each\s+year|every\s+year|an\s+annum|\/\s*(?:yr|year|mo|month)|p\.a\.?|yearly|annual|annually)(?!\w)/i;
const AR_YEARLY = '\u0633\u0646\u0648\u064a\u0627';
// A currency written right before a number position ("AED 2.1M"): it is the start of the written value.
const CUR_BEFORE_RE = /(?:AED|Dhs|\u062f\u0631\u0647\u0645)\s*$/i;
// A currency right after a number ("1,250,000 AED").
const CUR_AFTER_RE = /^\s*(?:AED|Dhs|\u062f\u0631\u0647\u0645)/i;
// A magnitude suffix right after a number ("2.1M", "850 k", "1.25 million").
const MAG_AFTER_RE = /^\s*(million|k|m)(?![A-Za-z])/i;

/** ASCII view of a line for number scans: Arabic digits and the Arabic thousands separator become ASCII,
 *  one code unit each, so every offset still points at the same character of the original line. */
function numericView(s: string): string {
  return s
    .split(AR_THOUSANDS).join(',')
    .replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (d) => {
      const code = d.charCodeAt(0);
      const zero = code >= 0x06f0 ? 0x06f0 : 0x0660;
      return String(code - zero);
    });
}

/**
 * Price-like amounts in a line, leftmost first. A number is a price when a currency is written before or
 * after it, when a magnitude suffix follows it, or when it is >= 1,000; a bare "2" is never a price.
 * [start, end) covers the currency, the number, the suffix and the period words that follow it
 * ("AED 150,000 per year"); offsets are line offsets.
 */
function findAmounts(raw: string): Amount[] {
  const s = numericView(raw);
  const numRe = /\d[\d,]*(?:\.\d+)?|\.\d+/g;
  const out: Amount[] = [];
  let m: RegExpExecArray | null;
  while ((m = numRe.exec(s))) {
    const base = Number(m[0].replace(/,/g, ''));
    if (!Number.isFinite(base)) continue;
    let end = m.index + m[0].length;
    const suf = MAG_AFTER_RE.exec(s.slice(end));
    if (suf) end += suf[0].length;
    const mult = suf ? magnitude(suf[1]) : null;
    const num = mult ? base * mult : base;
    const before = CUR_BEFORE_RE.exec(s.slice(0, m.index));
    const after = CUR_AFTER_RE.exec(s.slice(end));
    if (!mult && !before && !after && num < 1000) continue;
    if (after) end += after[0].length;
    const tail = s.slice(end);
    const per = PERIOD_AFTER.exec(tail);
    const ar = tail.indexOf(AR_YEARLY);
    if (per) end += per[0].length;
    else if (ar >= 0 && ar <= 3) end += ar + AR_YEARLY.length;
    const start = before ? m.index - before[0].length : m.index;
    out.push({ start, end, num });
  }
  return out;
}



const RENT_WORD_RE = /(?:\brent\b|\/yr\b|\byearly\b|\bannual\b|\bp\.a\.?(?![A-Za-z])|\bper\s+year\b|\u0627\u0644\u0625\u064a\u062c\u0627\u0631)/i;
const RENT_ANY_RE = /(?:\brent\b|\/yr\b|\byearly\b|\bannual\b|\bp\.a\.?(?![A-Za-z])|\bper\s+year\b|\u0627\u0644\u0625\u064a\u062c\u0627\u0631|\u0633\u0646\u0648\u064a\u0627)/i;
const PRICE_WORD_RE = /(?:\bprice\b|\u0627\u0644\u0633\u0639\u0631|\bselling\b|\basking\b)/i;
const PRICE_QTY_RE = /\b(?:price|prices)\s*(?:list|per)\b/i;
const CURRENCY_RE = new RegExp(CUR, 'i');

// Size units. No lookbehind and no leading boundary group: in this V8 an anchored alternation whose
// left side is `\s` or a negated space class fails to match, so the left word edge is checked in
// sizeNumber by looking at the character just before the unit.
const SIZE_UNIT_RE = /(?:sq\.?\s*ft|square\s+feet|\u0642\u062f\u0645\s+\u0645\u0631\u0628\u0639|square\s+met(?:er|re)s?|sq\.?\s*m|sqm|m2|\u0645\u062a\u0631\s+\u0645\u0631\u0628\u0639)(?![a-zA-Z])/i;
const QTY_UNIT_RE = /(?:\bsq\.\s*ft\b|\bsq\.\s*m\b)/i;
const SIZE_ANY_RE = /(?:\bsq\.?\s*ft\b|\bsqft\b|\bsqm\b|\bsquare\s+feet\b|\bsquare\s+met(?:er|re)s?\b|\u0642\u062f\u0645\s+\u0645\u0631\u0628\u0639|\u0645\u062a\u0631\s+\u0645\u0631\u0628\u0639|\bbua\b|\bsize\b|\u0627\u0644\u0645\u0633\u0627\u062d\u0629)/i;
const AREA_RE = /\barea\b/i;
const AREA_UNIT_RE = /(?:\bsq\b|\bsqm\b|\bft\b|\bft2\b|\bsqft\b)/i;

const BEDROOM_RE = /(\d+(?:\.\d+)?)\s*-?\s*(?:bedrooms?|beds?|br)\b|(\d+(?:\.\d+)?)\s*\u063a\u0631\u0641/i;
const STUDIO_RE = /\bstudio\b/i;
const STUDIO_AR = '\u0627\u0633\u062a\u0648\u062f\u064a\u0648';

const AVAIL_PHRASES = ['under offer', 'sold out', 'available', 'reserved', 'booked', 'rented', 'sold',
  '\u0645\u062a\u0627\u062d', '\u0645\u062d\u062c\u0648\u0632', '\u0645\u0628\u0627\u0639'];
// whole words only ("Unavailable" is not "available"). No lookbehind at the start: an unanchored
// negative lookbehind misses a match at index 0 in this V8, so the left edge is a capture group.
const AVAIL_RE = new RegExp(`(?:^|(?<=\\P{L}))(?<w>${AVAIL_PHRASES.join('|')})(?!\\p{L})`, 'iu');
const AR_AVAIL: Record<string, string> = {
  '\u0645\u062a\u0627\u062d': 'available',
  '\u0645\u062d\u062c\u0648\u0632': 'reserved',
  '\u0645\u0628\u0627\u0639': 'sold',
};

function canonicalAvail(word: string): string {
  const w = word.toLowerCase();
  return AR_AVAIL[w] ?? w;
}

function firstAvail(s: string): string | null {
  const re = new RegExp(AVAIL_RE.source, 'iu');
  const m = re.exec(s);
  return m ? canonicalAvail(m[1] ?? m[0]) : null;
}

// ---------------------------------------------------------------------------------------------
// Text helpers

/** Whitespace collapsed and trimmed, for valueText / source. */
function tidy(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function cut(s: string, n = 300): string {
  return s.length <= n ? s : s.slice(0, n);
}

/** The line without its label part, e.g. "Location: Dubai" -> "Dubai". */
function afterLabel(line: string): string {
  const m = /^[^:]{1,48}:\s*/.exec(line);
  return m ? line.slice(m[0].length) : line;
}

interface Draft {
  field: FactField;
  valueText: string;
  valueNum: number | null;
  unit: string | null;
}

// ---------------------------------------------------------------------------------------------
// Column mapping (tables)

interface ColumnRule { field: FactField; keywords: string[] }

// Order matters: the first rule that matches a header wins (contract: "the first rule that matches wins").
const COLUMN_RULES: ColumnRule[] = [
  { field: 'size', keywords: ['sqft', 'sq ft', 'sq. ft', 'sqm', 'bua', 'size', '\u0627\u0644\u0645\u0633\u0627\u062d\u0629'] },
  { field: 'rent', keywords: ['rent', 'annual', 'yearly', '\u0627\u0644\u0625\u064a\u062c\u0627\u0631'] },
  { field: 'service_charge', keywords: ['service charge'] },
  { field: 'price', keywords: ['price', 'aed', 'selling', 'asking', '\u0627\u0644\u0633\u0639\u0631'] },
  { field: 'bedrooms', keywords: ['bed', 'br', 'bedrooms', 'rooms', 'type', '\u063a\u0631\u0641'] },
  { field: 'location', keywords: ['location', 'community', 'district', '\u0627\u0644\u0645\u0646\u0637\u0642\u0629', '\u0627\u0644\u0645\u0648\u0642\u0639'] },
  { field: 'availability', keywords: ['status', 'availability', '\u0627\u0644\u062d\u0627\u0644\u0629'] },
  { field: 'handover', keywords: ['handover', 'completion'] },
  { field: 'payment_plan', keywords: ['payment plan'] },
];
const KEY_KEYWORDS = ['unit', 'unit no', 'apt', 'apartment', 'villa', 'plot', 'property', 'project', 'building',
  '\u0627\u0644\u0648\u062d\u062f\u0629', '\u0627\u0644\u0645\u0634\u0631\u0648\u0639'];

/** Whole-word (or whole phrase) keyword test, case-insensitive: "Community" has no "unit".
 *  The left edge is `(?:^|[^\p{L}\p{N}])` rather than a lookbehind (see AVAIL_RE). */
function hasKeyword(normalisedHeader: string, keyword: string): boolean {
  const words = keyword.split(/\s+/).map(escapeRe).join('\\s+');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${words}(?![\\p{L}\\p{N}])`, 'iu').test(normalisedHeader);
}

function lower(s: string): string {
  return tidy(s).toLowerCase();
}

function columnField(header: string): FactField | null {
  const h = lower(header);
  for (const rule of COLUMN_RULES) {
    if (rule.keywords.some((k) => hasKeyword(h, k))) return rule.field;
  }
  if (hasKeyword(h, 'area') && new RegExp(AREA_UNIT_RE.source, 'i').test(h)) return 'size';
  return null;
}

function isKeyColumn(header: string): boolean {
  const h = lower(header);
  return KEY_KEYWORDS.some((k) => hasKeyword(h, k));
}

function sizeUnit(text: string): 'sqft' | 'sqm' {
  const t = lower(text);
  if (/\bsqm\b|\bsq\.?\s*m\b|\bsquare\s+met(?:er|re)s?\b|\u0645\u062a\u0631\s+\u0645\u0631\u0628\u0639|\bm2\b/.test(t)) return 'sqm';
  return 'sqft';
}

/** One mapped table cell -> a draft fact, or null when the cell carries no usable value. */
function cellFact(field: FactField, cell: string, header: string): Draft | null {
  const value = cell.trim();
  if (!value) return null;
  switch (field) {
    case 'size': {
      const num = parseAmount(value);
      if (num === null) return null;
      return { field, valueText: value, valueNum: num, unit: sizeUnit(`${value} ${header}`) };
    }
    case 'bedrooms': {
      const m = BEDROOM_RE.exec(toAsciiDigits(value));
      if (m) {
        const n = Number(m[1] ?? m[2]);
        if (Number.isFinite(n)) return { field, valueText: value, valueNum: n, unit: 'br' };
      }
      if (STUDIO_RE.test(value) || value.includes(STUDIO_AR)) return { field, valueText: value, valueNum: 0, unit: 'br' };
      const bare = /^\d+(?:\.\d+)?$/.exec(toAsciiDigits(value).trim());
      if (bare) return { field, valueText: value, valueNum: Number(bare[0]), unit: 'br' };
      return null;
    }
    case 'price':
    case 'rent':
    case 'service_charge': {
      if (field === 'price' && PRICE_QTY_RE.test(numericView(value))) return null;
      const amounts = findAmounts(value);
      const amount = amounts[0];
      const num = amount ? amount.num : parseAmount(value);
      if (num === null) return null;
      return { field, valueText: value, valueNum: num, unit: 'AED' };
    }
    case 'availability': {
      const word = firstAvail(value);
      if (word) return { field, valueText: word, valueNum: null, unit: null };
      return { field, valueText: value, valueNum: null, unit: null };
    }
    default:
      return { field, valueText: value, valueNum: null, unit: null };
  }
}

// ---------------------------------------------------------------------------------------------
// Text lines

/** Remove the amounts that are prices/rents, then strip every date expression (so 2026 / 12 / 05 never
 *  become sizes or bedroom counts) and keep what is left for line-wide checks. Indexes are line indexes. */
function scrubLine(line: string, amounts: Amount[]): string {
  let ascii = numericView(line);
  for (const a of [...amounts].sort((x, y) => y.start - x.start)) {
    ascii = ascii.slice(0, a.start) + ' ' + ascii.slice(a.end);
  }
  const dates = findDates(ascii);
  for (const d of [...dates].sort((x, y) => y.at - x.at)) {
    ascii = ascii.slice(0, d.at) + ' ' + ascii.slice(d.at + d.text.length);
  }
  return ascii;
}

/** Size on a line: the number written just before the size unit ("1,150 sq ft", "120 sqm").
 *  `rest` is the ASCII numeric view of the line with prices/rents/dates blanked. */
function sizeNumber(rest: string): { num: number; unit: string } | null {
  const re = new RegExp(SIZE_UNIT_RE.source, 'i');
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest))) {
    // whole unit only: the character before it is not a letter ("sqft" inside "30sqftx" is skipped)
    if (m.index > 0 && /[A-Za-z]/.test(rest[m.index - 1])) {
      re.lastIndex = m.index + 1;
      continue;
    }
    const before = rest.slice(0, m.index);
    const nums = [...before.matchAll(/(\d[\d,]*(?:\.\d+)?)/g)];
    const last = nums[nums.length - 1];
    if (!last || last.index === undefined) return null;
    // the number must be adjacent to the unit (only spaces between)
    if (before.slice(last.index + last[0].length).trim()) return null;
    const num = Number(last[1].replace(/,/g, ''));
    if (!Number.isFinite(num)) return null;
    return { num, unit: m[0].trim() };
  }
  return null;
}

function availabilityDraft(line: string): Draft | null {
  const word = firstAvail(line);
  return word ? { field: 'availability', valueText: word, valueNum: null, unit: null } : null;
}

function locationDraft(line: string): Draft | null {
  const m = /^\s*(?:location|community|\u0627\u0644\u0645\u0648\u0642\u0639|\u0627\u0644\u0645\u0646\u0637\u0642\u0629)\s*:\s*(.+)$/i.exec(line);
  const value = m ? tidy(m[1]) : '';
  return value ? { field: 'location', valueText: value, valueNum: null, unit: null } : null;
}

function factFromLine(line: string): Draft[] {
  const ascii = numericView(line);
  const amounts = findAmounts(ascii);
  const rest = scrubLine(line, amounts);
  const rentWords = RENT_ANY_RE.test(rest);
  const priceLabel = PRICE_WORD_RE.test(rest);

  // Size on a "size" / "area" line is not a price, even without a currency ("Size: 1,150 sq ft"):
  // the contract's size rule is "<number> sq ft|sqft|..." and a bare number >= 1,000 is only a price
  // on a line with no size label and no currency.
  const sizeLabel = SIZE_ANY_RE.test(rest) || AREA_RE.test(rest);

  // price / rent: the first price-like amount, labelled by price words or by rent words near it
  const amount = amounts[0];
  if (amount) {
    const before = rest.slice(0, amount.start);
    const after = rest.slice(amount.end);
    const rentNear = RENT_WORD_RE.test(before) || RENT_WORD_RE.test(after) || after.includes(AR_YEARLY);
    const valueText = tidy(line.slice(amount.start, amount.end));
    const hasCurrency = CURRENCY_RE.test(ascii.slice(amount.start, amount.end));
    if (rentNear) {
      // the same line may also carry a status word ("Also available for rent at ...")
      const availOnRent = availabilityDraft(rest);
      const rent: Draft = { field: 'rent', valueText, valueNum: amount.num, unit: 'AED' };
      return availOnRent ? [rent, availOnRent] : [rent];
    }
    const priceOrRent: Draft | null = (priceLabel || hasCurrency)
      ? { field: 'price', valueText, valueNum: amount.num, unit: 'AED' }
      : null;
    if (priceOrRent) {
      // the same line may also carry a status word ("Also available for rent at ...")
      const avail = availabilityDraft(rest);
      return avail ? [priceOrRent, avail] : [priceOrRent];
    }
    // on a "size" / "area" line without a currency the bare number >= 1,000 is a size, not a price
    // ("Size: 1,150 sq ft"); scrubLine blanked it, so the size rules below read the raw line
    if (!sizeLabel) return [];
  }

  // size: "<n> sq ft|sqft|sqm|square feet|Ù‚Ø¯Ù… Ù…Ø±Ø¨Ø¹" -- the number sits just before the unit
  const size = sizeNumber(rest) ?? sizeNumber(numericView(scrubLine(line, [])));
  if (size) {
    // valueText = the size as written, from its number to its unit ("1,150 sq ft")
    const at = line.search(/(?:\d|\u0660-\u0669|\u06F0-\u06F9)[\d,.\u0660-\u0669\u06F0-\u06F9\u066C\s]*(?:sq|square|m2|\u0642\u062f\u0645|\u0645\u062a\u0631)/i);
    const sliceStart = at > 0 ? at : 0;
    const valueText = tidy(line.slice(sliceStart)).replace(/^[:|]\s*/, '');
    void sliceStart;
    return [{ field: 'size', valueText, valueNum: size.num, unit: sizeUnit(size.unit) }];
  }

  // bedrooms: "2 bedroom", "2BR", "3 BR", "2 ØºØ±Ù"; studio -> 0
  const beds = BEDROOM_RE.exec(rest);
  if (beds) {
    const n = Number(beds[1] ?? beds[2]);
    if (Number.isFinite(n)) {
      const kind = /\u063a\u0631\u0641/.test(beds[0]) ? '\u063a\u0631\u0641' : tidy(beds[0]).replace(/^[\d\s-]+/, '');
      return [{ field: 'bedrooms', valueText: `${n} ${kind}`, valueNum: n, unit: 'br' }];
    }
  }
  if (STUDIO_RE.test(rest)) {
    return [{ field: 'bedrooms', valueText: 'studio', valueNum: 0, unit: 'br' }];
  }

  // availability: labelled status, then the keywords anywhere on the line
  const status = /^\s*(?:status|availability|\u0627\u0644\u062d\u0627\u0644\u0629)\s*:/i.exec(line);
  if (status) {
    const avail = availabilityDraft(line.slice(status[0].length));
    if (avail) return [avail];
  }
  const avail = availabilityDraft(line);
  if (avail) return [avail];

  return [];
}

// ---------------------------------------------------------------------------------------------
// Extraction

function fact(listing: string | null, d: Draft, source: string, asOf: string, validUntil: string | null): ExtractedFact {
  return { listing, field: d.field, valueText: d.valueText, valueNum: d.valueNum, unit: d.unit, source, asOf, validUntil };
}

function tableFacts(doc: ParsedDoc, listingFallback: string | null, asOf: string, validUntil: string | null): ExtractedFact[] {
  const out: ExtractedFact[] = [];
  for (const table of doc.tables) {
    const headers = table.headers ?? [];
    const keyCols = headers.map((h, i) => (isKeyColumn(h) ? i : -1)).filter((i) => i >= 0);
    const mapped = headers.map((h, i) => ({ i, field: keyCols.includes(i) ? null : columnField(h) })).filter((c) => c.field !== null);
    const unlabelled = keyCols.length === 0 && mapped.length === 0;
    for (const row of table.rows ?? []) {
      const cells = (row ?? []).map((c) => String(c ?? ''));
      if (cells.every((c) => !c.trim())) continue;
      const source = cut(tidy(headers
        .map((h, i) => (cells[i] && cells[i].trim() && h && h.trim() ? `${h.trim()}: ${cells[i].trim()}` : ''))
        .filter(Boolean)
        .join(' | ')));
      const key = keyCols.map((i) => cells[i]?.trim()).filter((v) => v).join(' - ');
      const listing = key || listingFallback;
      if (unlabelled) continue; // nothing to map against: the same data comes from doc.text
      for (const col of mapped) {
        const cell = cells[col.i] ?? '';
        const d = cellFact(col.field!, cell, headers[col.i] ?? '');
        if (d) out.push(fact(listing, d, source, asOf, validUntil));
      }
    }
  }
  return out;
}

function textFacts(doc: ParsedDoc, listing: string | null, asOf: string, validUntil: string | null): ExtractedFact[] {
  const out: ExtractedFact[] = [];
  for (const raw of doc.text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('|')) continue;
    const source = cut(line);
    // price/rent/size/bedrooms/availability from the line (some lines carry two), then location lines
    const drafts = factFromLine(line);
    if (drafts.length === 0) {
      const loc = locationDraft(line);
      if (loc) drafts.push(loc);
    }
    for (const d of drafts) out.push(fact(listing, d, source, asOf, validUntil));
  }
  return out;
}

export function extractFacts(doc: ParsedDoc, opts: FactOptions): ExtractedFact[] {
  const asOf = dateNearWords(doc.text ?? '', AS_OF_WORDS) ?? opts.asOf;
  const docValid = dateNearWords(doc.text ?? '', VALID_WORDS);
  const agentValid = opts.validUntil ?? null;
  const fallbackDays = opts.defaultValidDays ?? 30;
  const listingFallback = opts.title || doc.title || null;

  const validFor = (f: FactField): string | null => {
    if (docValid) return docValid;
    if (agentValid) return agentValid;
    if (DATED_FIELDS.has(f)) return addDays(asOf, fallbackDays);
    return null;
  };

  // document date > agent date > per-field default; kept empty here and filled in below
  const raw = [
    ...tableFacts(doc, listingFallback, asOf, ''),
    ...textFacts(doc, listingFallback, asOf, ''),
  ];

  const seen = new Set<string>();
  const out: ExtractedFact[] = [];
  for (const f of raw) {
    const k = `${f.listing ?? ''}\u0000${f.field}\u0000${f.valueText}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ...f, listing: f.listing || null, validUntil: docValid ?? agentValid ?? validFor(f.field) });
  }
  return out;
}
