// Shared shapes of @mr-agent/library (lead-written contract).

/** What apps/doc-parser (or the local text/CSV parser) returns for one document. */
export interface ParsedTable { headers: string[]; rows: string[][]; page?: number }
export interface ParsedDoc {
  text: string;            // the document as plain text / markdown, paragraphs separated by blank lines
  tables: ParsedTable[];   // tables found in the document (also present in text, possibly as markdown)
  pages: number;
  title?: string | null;
}

/** listing_facts.field values (migration 400). */
export type FactField =
  | 'price' | 'rent' | 'size' | 'bedrooms' | 'location' | 'availability' | 'service_charge' | 'handover' | 'payment_plan';

export interface ExtractedFact {
  listing: string | null;  // project / building / unit key
  field: FactField;
  valueText: string;       // as written in the document
  valueNum: number | null; // normalised number (AED, sqft, bedrooms) where the field has one
  unit: string | null;     // 'AED' | 'sqft' | 'sqm' | 'br' | null
  source: string;          // the line or table row the fact came from (<= 300 chars)
  asOf: string;            // YYYY-MM-DD
  validUntil: string | null;
}

export interface Chunk { index: number; text: string }

/** One retrieved listing_facts row. */
export interface SearchHit {
  id: string;
  kind: 'chunk' | 'fact';
  docId: string | null;
  listing: string | null;
  field: FactField | null;
  valueText: string | null;
  valueNum: number | null;
  unit: string | null;
  text: string;
  asOf: string;            // YYYY-MM-DD
  validUntil: string | null;
  score: number;           // reciprocal-rank-fusion score, higher is better
  vectorRank: number | null;  // 1-based rank in the vector list, null if absent
  textRank: number | null;    // 1-based rank in the full-text list, null if absent
}
