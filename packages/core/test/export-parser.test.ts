// Contract: packages/core/src/export-parser.ts
//
// export type ExportKind = 'text' | 'media' | 'system' | 'deleted';
// export interface ExportMessage {
//   ts: string;            // local wall-clock time "YYYY-MM-DDTHH:MM:SS" (no time zone; seconds "00" when the export has none)
//   sender: string | null; // null for system lines (no "Name: " part)
//   text: string;          // message text; continuation lines joined with "\n"; "" for a bare attachment
//   kind: ExportKind;
//   attachment?: string;   // file name when the line names an attached file
// }
// export interface ParseReport {
//   lines: number;          // physical lines in the input (after removing a trailing empty line)
//   messages: number;
//   format: 'android' | 'ios' | 'unknown';
//   dateOrder: 'DMY' | 'MDY' | 'YMD';
//   unparsedLines: number;  // lines before the first message header (continuation lines are NOT unparsed)
// }
// export function parseExport(text: string, opts?: { dateOrder?: 'DMY' | 'MDY' }):
//   { messages: ExportMessage[]; report: ParseReport };
//
// Rules: strip a leading BOM; accept CRLF; remove U+200E/U+200F marks wherever they appear;
// convert Arabic-Indic digits (U+0660-0669, U+06F0-06F9) to ASCII and the Arabic comma "،" to ","
// when MATCHING THE HEADER (date, time, separator) only - otherwise such lines would be silently merged
// into the previous message. The sender name and the message text keep their original characters
// (an Arabic comma or Arabic digits inside the text are NOT converted);
// treat U+202F / U+00A0 as a normal space; 12-hour times (AM/PM, am/pm, a.m./p.m., Arabic ص = AM, م = PM)
// become 24-hour; 2-digit years are 20xx; date order is auto-detected over ALL headers
// (a first field > 12 means DMY, a second field > 12 means MDY, a 4-digit first field means YMD),
// defaulting to DMY (UAE) when ambiguous; opts.dateOrder overrides detection for 2-field-ambiguous files.
import { describe, it, expect } from 'vitest';
import { parseExport } from '../src/export-parser';

describe('android exports', () => {
  it('parses 24h DMY lines, senders with colons in text, and multiline messages', () => {
    const text = [
      '05/03/2024, 14:07 - Messages and calls are end-to-end encrypted. No one outside of this chat, not even WhatsApp, can read or listen to them.',
      '05/03/2024, 14:08 - Ahmed Khan: Hi, is the Marina 2BR still available?',
      '05/03/2024, 14:09 - Sara (Agent): Yes! Price: AED 120,000 per year',
      'Viewing possible tomorrow',
      'after 4pm',
      '13/03/2024, 09:00 - Ahmed Khan: Great',
    ].join('\n');
    const { messages, report } = parseExport(text);
    expect(report.format).toBe('android');
    expect(report.dateOrder).toBe('DMY');
    expect(report.messages).toBe(4);
    expect(report.unparsedLines).toBe(0);
    expect(messages[0]).toMatchObject({ sender: null, kind: 'system', ts: '2024-03-05T14:07:00' });
    expect(messages[1]).toEqual({ ts: '2024-03-05T14:08:00', sender: 'Ahmed Khan', text: 'Hi, is the Marina 2BR still available?', kind: 'text' });
    expect(messages[2].sender).toBe('Sara (Agent)');
    expect(messages[2].text).toBe('Yes! Price: AED 120,000 per year\nViewing possible tomorrow\nafter 4pm');
    expect(messages[3].ts).toBe('2024-03-13T09:00:00');
  });

  it('parses 12h MDY with 2-digit years and a narrow no-break space before PM', () => {
    const text = '3/15/24, 2:07 PM - John: hello\n3/15/24, 12:01 AM - John: late\n3/16/24, 12:30 PM - Mary: noon';
    const { messages, report } = parseExport(text);
    expect(report.dateOrder).toBe('MDY');
    expect(messages.map(m => m.ts)).toEqual(['2024-03-15T14:07:00', '2024-03-15T00:01:00', '2024-03-16T12:30:00']);
  });

  it('recognises media placeholders, attached files and deleted messages', () => {
    const text = [
      '05/03/2024, 14:07 - Ahmed: <Media omitted>',
      '05/03/2024, 14:08 - Ahmed: IMG-20240305-WA0001.jpg (file attached)',
      '05/03/2024, 14:08 - Ahmed: Brochure.pdf (file attached)',
      'Here is the floor plan',
      '05/03/2024, 14:09 - Ahmed: This message was deleted',
      '05/03/2024, 14:10 - Sara: You deleted this message',
    ].join('\r\n');
    const { messages } = parseExport(text);
    expect(messages[0]).toMatchObject({ kind: 'media', sender: 'Ahmed' });
    expect(messages[1]).toMatchObject({ kind: 'media', attachment: 'IMG-20240305-WA0001.jpg', text: '' });
    expect(messages[2]).toMatchObject({ kind: 'media', attachment: 'Brochure.pdf', text: 'Here is the floor plan' });
    expect(messages[3].kind).toBe('deleted');
    expect(messages[4].kind).toBe('deleted');
    expect(messages.every(m => !m.text.includes('\r'))).toBe(true);
  });

  it('does not silently merge lines written with Arabic-Indic digits and Arabic AM/PM', () => {
    const text = [
      '05/03/2024, 14:07 - Ahmed: first',
      '٠٥/٠٣/٢٠٢٤، ٢:٠٨ م - أحمد: مرحبا، هل الشقة متاحة؟',
      '۰۶/۰۳/۲۰۲۴، ۹:۱۵ ص - Sara: صباح الخير',
    ].join('\n');
    const { messages } = parseExport(text);
    expect(messages).toHaveLength(3);
    expect(messages[0].text).toBe('first');
    expect(messages[1]).toMatchObject({ ts: '2024-03-05T14:08:00', sender: 'أحمد', text: 'مرحبا، هل الشقة متاحة؟' });
    expect(messages[2]).toMatchObject({ ts: '2024-03-06T09:15:00', sender: 'Sara' });
  });
});

describe('iPhone exports', () => {
  it('parses bracketed headers with seconds, LRM marks and omitted media', () => {
    const text = [
      '﻿[05/03/2024, 14:07:22] Ahmed Khan: ‎Messages and calls are end-to-end encrypted.',
      '[05/03/2024, 14:08:01] Ahmed Khan: Hello there',
      '‎[05/03/2024, 14:09:10] Sara: ‎image omitted',
      '[05/03/2024, 14:09:30] Sara: ‎<attached: 00000012-PHOTO-2024-03-05-14-09-30.jpg>',
      '[05/03/2024, 14:10:00] Ahmed Khan: two',
      'lines',
    ].join('\n');
    const { messages, report } = parseExport(text);
    expect(report.format).toBe('ios');
    expect(report.messages).toBe(5);
    expect(messages[1]).toEqual({ ts: '2024-03-05T14:08:01', sender: 'Ahmed Khan', text: 'Hello there', kind: 'text' });
    expect(messages[2]).toMatchObject({ kind: 'media', sender: 'Sara' });
    expect(messages[3]).toMatchObject({ kind: 'media', attachment: '00000012-PHOTO-2024-03-05-14-09-30.jpg' });
    expect(messages[4].text).toBe('two\nlines');
    expect(messages.some(m => /[‎‏﻿]/.test(m.text + (m.sender ?? '')))).toBe(false);
  });

  it('parses 12h iPhone times with seconds', () => {
    const { messages } = parseExport('[3/15/24, 2:07:09 PM] John: hi\n[3/15/24, 11:59:59 AM] John: morning');
    expect(messages.map(m => m.ts)).toEqual(['2024-03-15T14:07:09', '2024-03-15T11:59:59']);
  });

  it('treats the "You deleted this message" / "This message was deleted" forms as deleted', () => {
    const { messages } = parseExport('[05/03/2024, 14:07:22] Ahmed: ‎This message was deleted.\n[05/03/2024, 14:07:23] Sara: ‎You deleted this message.');
    expect(messages.map(m => m.kind)).toEqual(['deleted', 'deleted']);
  });
});

describe('date order and edge cases', () => {
  it('defaults to DMY when every date is ambiguous, and honours opts.dateOrder', () => {
    const text = '03/04/2024, 10:00 - A: x';
    expect(parseExport(text).messages[0].ts).toBe('2024-04-03T10:00:00');
    expect(parseExport(text).report.dateOrder).toBe('DMY');
    expect(parseExport(text, { dateOrder: 'MDY' }).messages[0].ts).toBe('2024-03-04T10:00:00');
  });

  it('detects MDY from a later line even when early lines are ambiguous', () => {
    const text = '03/04/2024, 10:00 - A: x\n03/25/2024, 10:00 - A: y';
    const { messages, report } = parseExport(text);
    expect(report.dateOrder).toBe('MDY');
    expect(messages[0].ts).toBe('2024-03-04T10:00:00');
    expect(messages[1].ts).toBe('2024-03-25T10:00:00');
  });

  it('supports year-first dates', () => {
    const { messages, report } = parseExport('2024-03-05, 14:07 - A: x\n2024/03/06 09:01 - B: y');
    expect(report.dateOrder).toBe('YMD');
    expect(messages.map(m => m.ts)).toEqual(['2024-03-05T14:07:00', '2024-03-06T09:01:00']);
  });

  it('counts lines before the first header as unparsed and keeps going', () => {
    const { messages, report } = parseExport('garbage line\nanother\n05/03/2024, 14:07 - A: ok\n');
    expect(report.unparsedLines).toBe(2);
    expect(report.lines).toBe(3);
    expect(messages).toHaveLength(1);
  });

  it('returns an empty result with format unknown for empty or headerless input', () => {
    expect(parseExport('').report).toMatchObject({ messages: 0, format: 'unknown' });
    expect(parseExport('just some text').messages).toEqual([]);
  });

  it('keeps empty continuation lines inside a message but trims trailing blank lines', () => {
    const { messages } = parseExport('05/03/2024, 14:07 - A: line1\n\nline3\n\n');
    expect(messages[0].text).toBe('line1\n\nline3');
  });

  it('is fast on a 50,000-message export', () => {
    const lines: string[] = [];
    for (let i = 0; i < 50000; i++) lines.push(`05/03/2024, 14:${String(i % 60).padStart(2, '0')} - User ${i % 7}: message number ${i}`);
    const t0 = performance.now();
    const { report } = parseExport(lines.join('\n'));
    expect(report.messages).toBe(50000);
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});
