// Personal-data masking (plan 10 step 6: mask before anything else sees the text).
// Contract: packages/importer/test/mask.test.ts.
//
// Design: matching runs on ONE ASCII-digit copy of the text (same length, so match
// offsets map straight back). Separate small regexes run in priority order
// EMAIL, IBAN, EID, PHONE, PASSPORT; a match is taken only when it does not overlap
// an already taken span. Output is rebuilt from the ORIGINAL text, so prices,
// dates and unit numbers are untouched. No character is re-scanned per match, so a
// call is linear in the text length.

export type MaskKind = 'PHONE' | 'EMAIL' | 'EID' | 'IBAN' | 'PASSPORT';

const KINDS: MaskKind[] = ['PHONE', 'EMAIL', 'EID', 'IBAN', 'PASSPORT'];

const AR_DIGIT = /[\u0660-\u0669\u06F0-\u06F9]/;

/** ASCII-digit copy of the text, same length (Arabic-Indic digits become 0-9). */
function asciiCopy(text: string): string {
  if (!AR_DIGIT.test(text)) return text;
  let s = '';
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c >= 0x0660 && c <= 0x0669) s += String(c - 0x0660);
    else if (c >= 0x06f0 && c <= 0x06f9) s += String(c - 0x06f0);
    else s += ch;
  }
  return s;
}

// -- small regexes (ASCII copy) ------------------------------------------------

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

// "AE" + 21 digits (2 check + 19) with an optional single space between groups.
const IBAN_RE = /(?<![A-Za-z0-9])[Aa][Ee](?: ?\d){21}(?!\d)/g;

// 784 + 4 digit year + 7 digits + 1 check digit, optional "-" / " " separators.
const EID_RE = /(?<![\d])784(?: ?-? ?)?(?:1[89]|20)\d\d(?: ?-? ?)?\d{7}(?: ?-? ?)?\d(?!\d)/g;

// Phone forms: one regex per form, optional single separators ([ .-()] → " ") and
// trailing separators consumed, then digit counts are verified in code.
const UAE_MOBILE_RE = /(?<![\dA-Za-z])05(?:[ .-]?\d){8}(?!\d)/;
const UAE_971_RE = /(?<![0-9A-Za-z])971[ .-]?(?:[ .-]?\d){9}(?!\d)/;
const UAE_LAND_RE = /(?<![\dA-Za-z])0[2-9](?:[ .-]?\d){7}(?!\d)/;
const INT_RE = /(?<![\dA-Za-z])(?:\+|00)(?:[ .\-()]?\d){1,15}(?!\d)/;

const PHONE_FORMS: { re: RegExp; min: number; max: number }[] = [
  { re: UAE_MOBILE_RE, min: 10, max: 10 },
  { re: UAE_971_RE, min: 10, max: 12 },
  { re: UAE_LAND_RE, min: 9, max: 9 },
  { re: INT_RE, min: 8, max: 15 },
];

const PASSPORT_RE = /(?<![A-Za-z0-9])[A-Z]{1,2}\d{7,8}(?![A-Za-z0-9])/g;
// any 6-9 letters/digits word after "passport" / "جواز" (plus optional no/no./number/#/:)
const PASSPORT_WORD_RE =
  /(?:passport|جواز)(?:\s+(?:no\.?|number|#|:))?\s*[:\s]\s*([A-Za-z0-9]{6,9})(?![A-Za-z0-9])/gi;

function allMatches(re: RegExp, text: string): RegExpExecArray[] {
  const g = re.flags.includes('g') ? re : new RegExp(re.source, re.flags + 'g');
  return Array.from(text.matchAll(g));
}

function digitCount(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 48 && c <= 57) n++;
  }
  return n;
}

function digitsOf(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 48 && c <= 57) out += s[i];
  }
  return out;
}

function alnumOf(s: string): string {
  return s.replace(/[^A-Za-z0-9]/g, '');
}

/** Canonical phone: strip non-digits, drop leading 00, leading 05 -> 9715. */
function canonicalPhone(ascii: string): string {
  let d = digitsOf(ascii);
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('05')) d = '971' + d.slice(1);
  return d;
}

function phoneMatches(ascii: string): [number, number][] {
  const out: [number, number][] = [];
  for (const form of PHONE_FORMS) {
    const re = new RegExp(form.re.source, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(ascii)) !== null) {
      const s = m.index;
      const span = ascii.slice(s, s + m[0].length);
      const n = digitCount(span);
      if (n >= form.min && n <= form.max) out.push([s, s + span.length]);
      re.lastIndex = s + 1;
    }
  }
  return out.sort((a, b) => a[0] - b[0]);
}

/** All non-overlapping spans for one kind, in text order. */
function kindSpans(kind: MaskKind, ascii: string): [number, number][] {
  const out: [number, number][] = [];
  const push = (s: number, e: number): void => {
    if (e > s) out.push([s, e]);
  };
  if (kind === 'EMAIL') {
    for (const m of allMatches(EMAIL_RE, ascii)) push(m.index, m.index + m[0].length);
  } else if (kind === 'IBAN') {
    for (const m of allMatches(IBAN_RE, ascii)) push(m.index, m.index + m[0].length);
  } else if (kind === 'EID') {
    for (const m of allMatches(EID_RE, ascii)) push(m.index, m.index + m[0].length);
  } else if (kind === 'PHONE') {
    for (const [s, e] of phoneMatches(ascii)) push(s, e);
    // the span already kept is the one whose first digit is furthest left
    return out
      .filter(([s0, e0]) => !out.some(([s1, e1]) => s1 < s0 && e1 > s0))
      .sort((a, b) => a[0] - b[0]);
  } else {
    for (const m of allMatches(PASSPORT_RE, ascii)) push(m.index, m.index + m[0].length);
    for (const m of allMatches(PASSPORT_WORD_RE, ascii)) {
      const word = m[1];
      const at = m.index + m[0].lastIndexOf(word);
      push(at, at + word.length);
    }
  }
  return out;
}

function canonical(kind: MaskKind, ascii: string): string {
  if (kind === 'EMAIL') return ascii.toLowerCase();
  if (kind === 'PHONE') return canonicalPhone(ascii);
  return alnumOf(ascii).toUpperCase();
}

export class Masker {
  private tokens = new Map<string, string>(); // kind + canonical -> token
  private values = new Map<string, string>(); // token -> original value (first seen)
  private tally: Record<MaskKind, number>;

  constructor() {
    this.tally = { PHONE: 0, EMAIL: 0, EID: 0, IBAN: 0, PASSPORT: 0 };
  }

  mask(text: string): string {
    if (text.length === 0) return text;
    const ascii = asciiCopy(text);
    const taken = new Uint8Array(ascii.length);
    const found: { s: number; e: number; kind: MaskKind; token: string }[] = [];

    for (const kind of KINDS) {
      for (const [s, e] of kindSpans(kind, ascii)) {
        let free = true;
        for (let i = s; i < e; i++) {
          if (taken[i]) {
            free = false;
            break;
          }
        }
        if (!free) continue;
        for (let i = s; i < e; i++) taken[i] = 1;
        const canon = canonical(kind, ascii.slice(s, e));
        const key = kind + '\u0000' + canon;
        let token = this.tokens.get(key);
        if (token === undefined) {
          this.tally[kind] += 1;
          token = '[' + kind + '_' + this.tally[kind] + ']';
          this.tokens.set(key, token);
          this.values.set(token, text.slice(s, e));
        }
        found.push({ s, e, kind, token });
      }
    }

    if (found.length === 0) return text;
    found.sort((a, b) => a.s - b.s);
    let out = '';
    let at = 0;
    for (const f of found) {
      out += text.slice(at, f.s) + f.token;
      at = f.e;
    }
    return out + text.slice(at);
  }

  map(): Record<string, string> {
    return Object.fromEntries(this.values);
  }

  counts(): Record<MaskKind, number> {
    return { ...this.tally };
  }
}

export function maskText(text: string): { text: string; map: Record<string, string> } {
  const m = new Masker();
  const masked = m.mask(text);
  return { text: masked, map: m.map() };
}
