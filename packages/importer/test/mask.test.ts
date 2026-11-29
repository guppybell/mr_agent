// Contract: packages/importer/src/mask.ts  (plan 10 step 6: mask before anything else sees it)
//
// export type MaskKind = 'PHONE' | 'EMAIL' | 'EID' | 'IBAN' | 'PASSPORT';
// export class Masker {
//   mask(text: string): string;                 // replaces each found value with a token "[KIND_n]"
//   map(): Record<string, string>;              // token -> the original value exactly as first seen
//   counts(): Record<MaskKind, number>;         // distinct values per kind
// }
// export function maskText(text: string): { text: string; map: Record<string, string> };  // one-off Masker
//
// Rules:
// - n counts distinct values per kind from 1, per Masker. The SAME value gets the SAME token across calls
//   on one Masker. "Same" compares a canonical form: phones/EID/IBAN by their ASCII digits (and letters),
//   so "+971 50 123 4567", "00971501234567" and "0501234567" are three different strings but the first
//   two are the same value (canonical 971501234567) and "0501234567" is canonicalised to 971501234567 too
//   (a UAE local mobile "05..." equals "9715..."). Emails compare case-insensitively.
// - Matching runs on a copy where Arabic-Indic digits (U+0660-0669, U+06F0-06F9) are ASCII; the map keeps
//   the original characters. Everything that is not a match is left exactly as it was (prices!).
// - Kinds, in priority order (a span is masked once, by the first kind that matches it):
//   EMAIL     local@domain.tld
//   IBAN      UAE IBAN: "AE" + 21 digits, case-insensitive, optional single spaces between groups
//   EID       Emirates ID: 784, 4-digit year, 7 digits, 1 check digit; separators "-" or " " optional
//   PHONE     "+" or "00" then 8-15 digits (single spaces, "-", ".", "(", ")" allowed between digits);
//             UAE mobile "05X XXX XXXX" (10 digits) and "9715XXXXXXXX" (12 digits) with optional separators;
//             UAE landline "0[2-9] XXX XXXX" (9 digits). A phone must not touch other digits or letters.
//   PASSPORT  1-2 capital letters followed by 7-8 digits as a whole word (e.g. "N1234567", "AB1234567"),
//             or any 6-9 letters/digits word right after the word passport / Passport / PASSPORT / جواز
//             (optionally followed by "no", "no.", "number", "#", ":" ).
// - NOT masked: prices and sizes ("AED 1,250,000", "1250000", "120,000/yr", "1,200 sqft"), dates and times,
//   unit numbers ("unit 1204"), plain short numbers, percentages ("+5%").
import { describe, it, expect } from 'vitest';
import { Masker, maskText } from '../src/mask';

describe('masks personal data', () => {
  it.each([
    ['call me on +971 50 123 4567 thanks', 'call me on [PHONE_1] thanks'],
    ['call me on +971-50-123-4567', 'call me on [PHONE_1]'],
    ['my number 0501234567', 'my number [PHONE_1]'],
    ['my number 050 123 4567.', 'my number [PHONE_1].'],
    ['whatsapp 971501234567', 'whatsapp [PHONE_1]'],
    ['office 04 123 4567', 'office [PHONE_1]'],
    ['UK: +44 20 7946 0958', 'UK: [PHONE_1]'],
    ['India 0091 98765 43210', 'India [PHONE_1]'],
    ['US +1 415-555-2671', 'US [PHONE_1]'],
    ['mail AHMED.Khan+deals@Example.co.ae now', 'mail [EMAIL_1] now'],
    ['EID 784-1990-1234567-1 ok', 'EID [EID_1] ok'],
    ['EID 784199012345671', 'EID [EID_1]'],
    ['IBAN AE07 0331 2345 6789 0123 456', 'IBAN [IBAN_1]'],
    ['iban ae070331234567890123456', 'iban [IBAN_1]'],
    ['passport N1234567 attached', 'passport [PASSPORT_1] attached'],
    ['Passport no: X9Y8Z7W6', 'Passport no: [PASSPORT_1]'],
    ['رقم جواز P12345678', 'رقم جواز [PASSPORT_1]'],
  ])('%s', (input, expected) => {
    expect(maskText(input).text).toBe(expected);
  });

  it('masks phone numbers written with Arabic-Indic digits and keeps the original in the map', () => {
    const r = maskText('رقمي ٠٥٠١٢٣٤٥٦٧ شكرا');
    expect(r.text).toBe('رقمي [PHONE_1] شكرا');
    expect(r.map['[PHONE_1]']).toBe('٠٥٠١٢٣٤٥٦٧');
    expect(maskText('+۹۷۱ ۵۰ ۱۲۳ ۴۵۶۷').text).toBe('[PHONE_1]');
  });

  it('gives the same token to the same value across calls, and new tokens to new values', () => {
    const m = new Masker();
    expect(m.mask('+971 50 123 4567')).toBe('[PHONE_1]');
    expect(m.mask('or 0501234567 or 00971501234567')).toBe('or [PHONE_1] or [PHONE_1]');
    expect(m.mask('wife +971 55 765 4321')).toBe('wife [PHONE_2]');
    expect(m.mask('A@B.com and a@b.com')).toBe('[EMAIL_1] and [EMAIL_1]');
    expect(m.map()).toEqual({ '[PHONE_1]': '+971 50 123 4567', '[PHONE_2]': '+971 55 765 4321', '[EMAIL_1]': 'A@B.com' });
    expect(m.counts()).toEqual({ PHONE: 2, EMAIL: 1, EID: 0, IBAN: 0, PASSPORT: 0 });
  });

  it('masks several kinds in one message', () => {
    const r = maskText('Name: Ahmed, +971501234567, ahmed@x.com, EID 784-1985-7654321-0, IBAN AE070331234567890123456');
    expect(r.text).toBe('Name: Ahmed, [PHONE_1], [EMAIL_1], EID [EID_1], IBAN [IBAN_1]');
    expect(Object.keys(r.map)).toHaveLength(4);
  });
});

describe('leaves business numbers alone', () => {
  it.each([
    'Price: AED 1,250,000',
    'AED 1250000 negotiable',
    'rent 120,000/yr in 4 cheques',
    '١٢٠٬٠٠٠ درهم سنويا',
    'BUA 1,200 sqft, plot 3,500 sq ft',
    'unit 1204, floor 12, building 7',
    'viewing 05/03/2024 at 14:30',
    'handover Q4 2026, 60/40 payment plan',
    'service charge 18.5 per sqft',
    'price up +5% since 2023',
    'ref 2024-03-05 14:07',
    'permit 7117263544',
    'room 784 is free',
    'call 2 3 4 5 6 7 8 9',
  ])('%s', (input) => {
    const r = maskText(input);
    expect(r.text).toBe(input);
    expect(r.map).toEqual({});
  });

  it('does not touch text without personal data, including empty text', () => {
    expect(maskText('').text).toBe('');
    expect(maskText('مرحبا، هل الشقة متاحة؟').text).toBe('مرحبا، هل الشقة متاحة؟');
  });

  it('is idempotent: masking masked text changes nothing', () => {
    const once = maskText('call +971 50 123 4567 or mail a@b.co').text;
    expect(maskText(once).text).toBe(once);
  });

  it('is fast enough for a 50,000-line export', () => {
    const m = new Masker();
    const t0 = performance.now();
    for (let i = 0; i < 50000; i++) m.mask(`message ${i}: price AED ${i * 1000}, call +97150${String(i).padStart(7, '0')}`);
    expect(performance.now() - t0).toBeLessThan(4000);
    expect(m.counts().PHONE).toBe(50000);
  });
});
