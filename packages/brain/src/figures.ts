// Number extraction for "facts or silence". Contract: test/facts.test.ts header.
export interface Figure { raw: string; value: number }

// Western, Arabic-Indic (٠-٩) and Persian (۰-۹) digits -> digit value, or -1.
function digitValue(ch: string): number {
  const c = ch.codePointAt(0)!;
  if (c >= 0x30 && c <= 0x39) return c - 0x30;          // 0-9
  if (c >= 0x0660 && c <= 0x0669) return c - 0x0660;    // Arabic-Indic
  if (c >= 0x06f0 && c <= 0x06f9) return c - 0x06f0;    // Extended Arabic-Indic (Persian)
  return -1;
}

// Number body: digits with ',' / '٬' thousands separators and a '.' / '٫' decimal point.
// A space between groups of 3 digits is NOT a separator ("2 3" is two numbers), so spaces are
// simply not part of a match.
const NUM_RE = /[0-9\u0660-\u0669\u06f0-\u06f9]+(?:[,\u066c][0-9\u0660-\u0669\u06f0-\u06f9]{3})*(?:[.\u066b][0-9\u0660-\u0669\u06f0-\u06f9]+)?/g;

// Multipliers right after the number (optional spaces, case-insensitive).
const MULT_RE = /^\s*(thousand|million|billion|مليار|مليون|ألف|الف|mn|bn|mil|k|m)(?![A-Za-z\u0600-\u06FF])/i;

function multiplier(unit: string): number {
  const u = unit.toLowerCase();
  if (u === 'k' || u === 'thousand' || u === 'ألف' || u === 'الف') return 1_000;
  if (u === 'm' || u === 'mn' || u === 'million' || u === 'mil' || u === 'مليون') return 1_000_000;
  return 1_000_000_000; // bn / billion / مليار
}

function toNumber(raw: string): number {
  let intPart = '';
  let frac = '';
  let seenDot = false;
  for (const ch of raw) {
    const d = digitValue(ch);
    if (d >= 0) {
      if (seenDot) frac += String(d);
      else intPart += String(d);
    } else if (ch === '.' || ch === '\u066b') {
      seenDot = true;
    }
    // separators ',' / '٬' are dropped
  }
  const n = Number(frac ? `${intPart}.${frac}` : intPart);
  return Number.isFinite(n) ? n : 0;
}

/** Every number in the text, in order, normalised (Arabic digits and multipliers handled). */
export function extractFigures(text: string): Figure[] {
  if (!text) return [];
  const out: Figure[] = [];
  for (const m of text.matchAll(NUM_RE)) {
    const numRaw = m[0];
    let value = toNumber(numRaw);
    let raw = numRaw;
    const rest = text.slice((m.index ?? 0) + numRaw.length);
    const mult = MULT_RE.exec(rest);
    if (mult) {
      value *= multiplier(mult[1]!);
      raw = numRaw + mult[0];
    }
    out.push({ raw: raw.trim(), value });
  }
  return out;
}
