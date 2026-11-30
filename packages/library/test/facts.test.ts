// Contract: packages/library/src/facts.ts  (plan 9: every fact carries as_of and valid_until)
//
// import type { ParsedDoc, ExtractedFact } from './types';
// export interface FactOptions {
//   asOf: string;                  // YYYY-MM-DD: upload date or the date the agent gave
//   validUntil?: string | null;    // the agent's own expiry for this document, if any
//   defaultValidDays?: number;     // default 30: expiry for price, rent, availability and service_charge
//   title?: string | null;         // listing key fallback (else doc.title, else null)
// }
// export function parseDocDate(s: string): string | null;
//   one date in a string -> YYYY-MM-DD, or null. Forms: "2026-11-01", "01/11/2026" and "1.11.2026" (always
//   day/month/year, UAE), "1 Nov 2026", "1st November 2026", "November 1, 2026", "Nov 1 2026"; English month
//   names and 3-letter abbreviations, any case; Arabic-Indic digits allowed. Invalid dates (31/02/2026) -> null.
// export function parseAmount(s: string): number | null;
//   first number in s: Arabic-Indic digits -> ASCII, the Arabic thousands separator "٬" and "," removed,
//   "1.25M"/"1.25 m"/"1.25 million" -> 1250000, "850K"/"850k" -> 850000; none -> null.
// export function extractFacts(doc: ParsedDoc, opts: FactOptions): ExtractedFact[];
//
// Dates:
//   asOf = a date in the text after "as of", "as at", "dated", "updated", "effective" or "بتاريخ" (first one found),
//          else opts.asOf.
//   validity = a date after "valid until", "valid till", "valid through", "valid to", "expires", "expiry" or
//          "صالح حتى" (first one), else opts.validUntil, else per field:
//          price, rent, availability, service_charge -> asOf + defaultValidDays days; every other field -> null.
//          (A date found in the document or given by the agent applies to EVERY field.)
// Tables: header keywords are matched case-insensitively as WHOLE WORDS ("Community" does not contain the
//   word "unit"; multi-word keywords match as a phrase); the first rule that matches wins:
//   listing key: unit, unit no, apt, apartment, villa, plot, property, project, building, الوحدة, المشروع
//                (several key columns are joined with " - " in column order)
//   size:    contains sqft, sq ft, sq. ft, sqm, bua, size, المساحة; or "area" together with sq/sqm/ft
//   rent:    rent, annual, yearly, الإيجار
//   service_charge: "service charge"
//   price:   price, aed, selling, asking, السعر
//   bedrooms: bed, br, bedrooms, rooms, type, غرف
//   location: location, community, district, المنطقة, الموقع
//   availability: status, availability, الحالة
//   handover: handover, completion
//   payment_plan: payment plan
//   One fact per non-empty mapped cell; listing = the row's key columns, else opts.title / doc.title, else null;
//   source = tableRowText-like "h: v | h: v" of the row (cells trimmed, empty skipped), cut to 300 chars.
// Text: each line of doc.text (lines starting with "|" are skipped; tables come from doc.tables).
//   Before looking for numbers, every date expression parseDocDate accepts is removed from the line.
//   A price/rent "amount" is a number written with a currency (AED, Dhs, درهم before or after it) or with a
//   magnitude suffix (K, M, million), or a plain number >= 1,000; a bare "2" is never a price.
//   "price" / "السعر" / "selling price" / "asking" line with an amount, or "AED <amount>" / "<amount> AED" /
//      "<amount> درهم" not followed (within the line) by a rent word -> price;
//   an amount line with "rent", "per year", "/yr", "yearly", "annual", "p.a.", "الإيجار" or "سنويا" -> rent
//      (valueText = the amount with its currency and the period words that follow it, e.g. "AED 150,000 per year");
//   "<number> sq ft|sqft|sq.ft|sqm|square feet|square metres|قدم مربع" -> size (unit sqft or sqm);
//   "studio" -> bedrooms 0; "<n> BR|bed|beds|bedroom|bedrooms|غرف" -> bedrooms n;
//   "location: X" / "community: X" / "الموقع: X" -> location X (valueText X trimmed, valueNum null);
//   "status: X" / "availability: X" -> availability; and the words available, sold out, sold, reserved,
//      booked, under offer, rented (whole words, case-insensitive) on a line -> availability.
//   listing = opts.title / doc.title / null; source = the trimmed line, cut to 300 chars.
// Values: price/rent/service_charge: valueNum = parseAmount, unit 'AED'; size: valueNum, unit 'sqft' or 'sqm'
//   (from the cell, the header, or the line; default 'sqft'); bedrooms: valueNum (studio 0), unit 'br';
//   availability: valueText canonical lower-case word from the list above (e.g. "Sold Out" -> "sold out",
//   "متاح" -> "available", "محجوز" -> "reserved", "مباع" -> "sold"), valueNum null, unit null;
//   location/handover/payment_plan: valueText trimmed, valueNum null, unit null.
//   For other fields valueText is the cell or the matched part of the line, trimmed, original characters.
//   A price/rent/size/bedrooms fact whose number cannot be parsed is not emitted.
// Duplicates (same listing, field and valueText) are emitted once. Order: table facts (row by row, column
//   order), then text facts (line order).
import { describe, it, expect } from 'vitest';
import { extractFacts, parseDocDate, parseAmount } from '../src/facts';
import type { ParsedDoc } from '../src/types';

const doc = (text: string, tables: ParsedDoc['tables'] = [], title: string | null = null): ParsedDoc => ({ text, tables, pages: 1, title });

describe('parseDocDate', () => {
  it.each([
    ['2026-11-01', '2026-11-01'],
    ['01/11/2026', '2026-11-01'],
    ['1.11.2026', '2026-11-01'],
    ['as of 1 Nov 2026', '2026-11-01'],
    ['1st November 2026', '2026-11-01'],
    ['November 1, 2026', '2026-11-01'],
    ['nov 1 2026', '2026-11-01'],
    ['٠١/١١/٢٠٢٦', '2026-11-01'],
    ['31/02/2026', null],
    ['no date here', null],
  ])('%s', (s, d) => expect(parseDocDate(s)).toBe(d));
});

describe('parseAmount', () => {
  it.each([
    ['AED 1,250,000', 1250000],
    ['1250000', 1250000],
    ['1.25M', 1250000],
    ['AED 1.25 million', 1250000],
    ['850K', 850000],
    ['١٢٠٬٠٠٠ درهم', 120000],
    ['18.5 per sqft', 18.5],
    ['call us', null],
  ])('%s', (s, n) => expect(parseAmount(s)).toBe(n));
});

describe('extractFacts from tables', () => {
  const priceList = doc('Marina Gate 2 price list\n\nPrices as of 1 Nov 2026. Valid until 30 Nov 2026.', [{
    headers: ['Unit', 'Type', 'Size (sqft)', 'Price (AED)', 'Status'],
    rows: [
      ['1204', '2BR', '1,250', '1,250,000', 'Available'],
      ['1205', 'Studio', '480', '650K', 'Sold Out'],
      ['', '', '', '', ''],
    ],
  }], 'Marina Gate 2');

  it('extracts one fact per mapped cell with the document dates', () => {
    const facts = extractFacts(priceList, { asOf: '2026-11-20' });
    const t = facts.filter(f => f.listing === '1204');
    expect(t).toEqual([
      { listing: '1204', field: 'bedrooms', valueText: '2BR', valueNum: 2, unit: 'br', source: 'Unit: 1204 | Type: 2BR | Size (sqft): 1,250 | Price (AED): 1,250,000 | Status: Available', asOf: '2026-11-01', validUntil: '2026-11-30' },
      { listing: '1204', field: 'size', valueText: '1,250', valueNum: 1250, unit: 'sqft', source: expect.any(String), asOf: '2026-11-01', validUntil: '2026-11-30' },
      { listing: '1204', field: 'price', valueText: '1,250,000', valueNum: 1250000, unit: 'AED', source: expect.any(String), asOf: '2026-11-01', validUntil: '2026-11-30' },
      { listing: '1204', field: 'availability', valueText: 'available', valueNum: null, unit: null, source: expect.any(String), asOf: '2026-11-01', validUntil: '2026-11-30' },
    ]);
    const s = facts.filter(f => f.listing === '1205');
    expect(s.find(f => f.field === 'bedrooms')).toMatchObject({ valueNum: 0, valueText: 'Studio' });
    expect(s.find(f => f.field === 'price')).toMatchObject({ valueNum: 650000 });
    expect(s.find(f => f.field === 'availability')).toMatchObject({ valueText: 'sold out' });
    expect(facts.filter(f => f.listing === null || f.listing === '')).toEqual([]);
    // the title line ("... Gate 2 price list") and the dates line never become prices
    expect(facts.filter(f => f.field === 'price').map(f => f.valueNum).sort()).toEqual([1250000, 650000].sort());
    expect(facts.filter(f => f.field === 'price' || f.field === 'size')
      .some(f => f.valueNum === 2 || f.valueNum === 2026)).toBe(false);
  });

  it('uses per-field defaults when the document has no dates', () => {
    const d = doc('', [{ headers: ['Project', 'Unit', 'BUA sqm', 'Annual Rent', 'Community'], rows: [['Burj Vista', '901', '120', '180,000', 'Downtown']] }]);
    const facts = extractFacts(d, { asOf: '2026-11-20' });
    expect(facts.map(f => [f.listing, f.field, f.valueNum, f.unit, f.validUntil])).toEqual([
      ['Burj Vista - 901', 'size', 120, 'sqm', null],
      ['Burj Vista - 901', 'rent', 180000, 'AED', '2026-12-20'],
      ['Burj Vista - 901', 'location', null, null, null],
    ]);
    expect(extractFacts(d, { asOf: '2026-11-20', defaultValidDays: 7 })[1].validUntil).toBe('2026-11-27');
    expect(extractFacts(d, { asOf: '2026-11-20', validUntil: '2027-01-01' }).every(f => f.validUntil === '2027-01-01')).toBe(true);
  });

  it('reads Arabic headers and values', () => {
    const d = doc('', [{ headers: ['الوحدة', 'السعر', 'الحالة'], rows: [['A-12', '١٬٢٥٠٬٠٠٠', 'محجوز']] }]);
    const facts = extractFacts(d, { asOf: '2026-11-20' });
    expect(facts).toMatchObject([
      { listing: 'A-12', field: 'price', valueText: '١٬٢٥٠٬٠٠٠', valueNum: 1250000, unit: 'AED' },
      { listing: 'A-12', field: 'availability', valueText: 'reserved' },
    ]);
  });
});

describe('extractFacts from text', () => {
  it('finds prices, rents, sizes, bedrooms, location and availability with the title as listing', () => {
    const d = doc([
      'Creek Horizon Tower 2',
      '',
      'Luxury 2 bedroom apartment with creek views.',
      'Size: 1,150 sq ft',
      'Selling price: AED 2.1M',
      'Also available for rent at AED 150,000 per year.',
      'Location: Dubai Creek Harbour',
      'Status: Reserved',
    ].join('\n'), [], 'Creek Horizon');
    const facts = extractFacts(d, { asOf: '2026-11-20' });
    const pick = (field: string) => facts.filter(f => f.field === field).map(f => [f.valueText, f.valueNum, f.unit]);
    expect(pick('bedrooms')).toEqual([['2 bedroom', 2, 'br']]);
    expect(pick('size')).toEqual([['1,150 sq ft', 1150, 'sqft']]);
    expect(pick('price')).toEqual([['AED 2.1M', 2100000, 'AED']]);
    expect(pick('rent')).toEqual([['AED 150,000 per year', 150000, 'AED']]);
    expect(pick('location')).toEqual([['Dubai Creek Harbour', null, null]]);
    expect(pick('availability').map(x => x[0]).sort()).toEqual(['available', 'reserved']);
    expect(facts.every(f => f.listing === 'Creek Horizon' && f.asOf === '2026-11-20')).toBe(true);
    expect(facts.find(f => f.field === 'price')!.source).toBe('Selling price: AED 2.1M');
    expect(facts.find(f => f.field === 'price')!.validUntil).toBe('2026-12-20');
    expect(facts.find(f => f.field === 'size')!.validUntil).toBe(null);
  });

  it('handles Arabic lines without altering the written value', () => {
    const facts = extractFacts(doc('السعر: ١٬٢٠٠٬٠٠٠ درهم\nالإيجار ٩٠٬٠٠٠ درهم سنويا\nاستوديو للبيع'), { asOf: '2026-11-20', title: 'Sobha One' });
    expect(facts.map(f => [f.field, f.valueText, f.valueNum])).toEqual([
      ['price', '١٬٢٠٠٬٠٠٠ درهم', 1200000],
      ['rent', '٩٠٬٠٠٠ درهم سنويا', 90000],
    ]);
  });

  it('skips markdown table lines, empty docs and lines without facts', () => {
    expect(extractFacts(doc(''), { asOf: '2026-11-20' })).toEqual([]);
    expect(extractFacts(doc('| 1204 | AED 1,250,000 |\nWelcome to our brochure'), { asOf: '2026-11-20' })).toEqual([]);
  });

  it('emits duplicates once', () => {
    const facts = extractFacts(doc('Price: AED 900,000\nPrice: AED 900,000'), { asOf: '2026-11-20', title: 'X' });
    expect(facts).toHaveLength(1);
  });
});
