// WhatsApp chat export parser (pure logic, no I/O, no dependencies).
// Contract: packages/core/test/export-parser.test.ts (header comment).

export type ExportKind = 'text' | 'media' | 'system' | 'deleted';

export interface ExportMessage {
  ts: string; // local wall-clock time "YYYY-MM-DDTHH:MM:SS"
  sender: string | null; // null for system lines
  text: string;
  kind: ExportKind;
  attachment?: string;
}

export interface ParseReport {
  lines: number;
  messages: number;
  format: 'android' | 'ios' | 'unknown';
  dateOrder: 'DMY' | 'MDY' | 'YMD';
  unparsedLines: number;
}

type DateOrder = 'DMY' | 'MDY' | 'YMD';

// Marks that are removed everywhere (LRM, RLM, BOM) - 1:1 removal in both copies.
const MARK_RE = /[\u200E\u200F\uFEFF]/g;

// One-pass normalisation for header matching: mark removal is done first (same as on the
// original), then only 1:1 character replacements, so offsets stay identical.
function stripMarks(line: string): string {
  let out = line;
  if (out.indexOf('\u200E') >= 0 || out.indexOf('\u200F') >= 0 || out.indexOf('\uFEFF') >= 0) {
    out = out.replace(MARK_RE, '');
  }
  return out;
}

function normalise(line: string): string {
  return line
    .replace(/[\u202F\u00A0]/g, ' ')
    .replace(/[\u0660-\u0669]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x0660 + 48))
    .replace(/[\u06F0-\u06F9]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x06F0 + 48))
    .replace(/\u060C/g, ',');
}

const SEP = '([/.-])';
const TIME_RE =
  '(\\d{1,2}):(\\d{2})(?::(\\d{2}))?(?: ?(AM|PM|am|pm|a\\.m\\.|p\\.m\\.|ص|م))?';

// Android: `D{1,4}[/.-]D{1,2}[/.-]D{2,4},? T - `
const ANDROID_RE = new RegExp(
  '^(\\d{1,4})[/.-](\\d{1,2})[/.-](\\d{2,4}),? ' + TIME_RE + ' - ',
);
// iOS: `[D...,? T] `
const IOS_RE = new RegExp('^\\[(\\d{1,4})[/.-](\\d{1,2})[/.-](\\d{2,4}),? ' + TIME_RE + '\\] ');

interface Header {
  fields: [string, string, string];
  hour: number;
  minute: number;
  second: number;
  ios: boolean;
  bodyOffset: number;
}

function to24(h: number, ampm: string | undefined): number {
  if (!ampm) return h;
  const pm = ampm === 'PM' || ampm === 'pm' || ampm === 'p.m.' || ampm === 'م';
  if (pm) return h === 12 ? 12 : h + 12;
  return h === 12 ? 0 : h;
}

function matchHeader(norm: string): Header | null {
  let m = ANDROID_RE.exec(norm);
  let ios = false;
  if (!m) {
    m = IOS_RE.exec(norm);
    if (!m) return null;
    ios = true;
  }
  const h = parseInt(m[4], 10);
  const mm = parseInt(m[5], 10);
  const ss = m[6] ? parseInt(m[6], 10) : 0;
  if (h > 23 || mm > 59 || ss > 59) return null;
  return {
    fields: [m[1], m[2], m[3]],
    hour: to24(h, m[7]),
    minute: mm,
    second: ss,
    ios,
    bodyOffset: m[0].length,
  };
}

function detectOrder(headers: Header[], override?: 'DMY' | 'MDY'): DateOrder {
  // A 4-digit first field is year-first on that line alone (toTs handles it per line); the file's
  // order is YMD only when every header is year-first. Day/month order is detected over the rest.
  let dmy = false;
  let mdy = false;
  let other = 0;
  for (const h of headers) {
    if (h.fields[0].length === 4) continue;
    other++;
    const a = parseInt(h.fields[0], 10);
    const b = parseInt(h.fields[1], 10);
    if (a > 12) dmy = true;
    if (b > 12) mdy = true;
  }
  if (headers.length > 0 && other === 0) return 'YMD';
  if (dmy && !mdy) return 'DMY';
  if (mdy && !dmy) return 'MDY';
  return override ?? 'DMY';
}

function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n);
}

function toTs(fields: [string, string, string], fileOrder: DateOrder, h: Header): string {
  const order: DateOrder = fields[0].length === 4 ? 'YMD' : fileOrder === 'YMD' ? 'DMY' : fileOrder;
  let y: number;
  let mo: number;
  let d: number;
  if (order === 'YMD') {
    y = parseInt(fields[0], 10);
    mo = parseInt(fields[1], 10);
    d = parseInt(fields[2], 10);
  } else if (order === 'MDY') {
    mo = parseInt(fields[0], 10);
    d = parseInt(fields[1], 10);
    y = parseInt(fields[2], 10);
  } else {
    d = parseInt(fields[0], 10);
    mo = parseInt(fields[1], 10);
    y = parseInt(fields[2], 10);
  }
  if (fields[order === 'YMD' ? 0 : 2].length <= 2) y += 2000;
  return (
    String(y).padStart(4, '0') +
    '-' +
    pad2(mo) +
    '-' +
    pad2(d) +
    'T' +
    pad2(h.hour) +
    ':' +
    pad2(h.minute) +
    ':' +
    pad2(h.second)
  );
}

const ATTACHED_RE = /^<attached: (.*)>$/;

function classify(msg: ExportMessage): void {
  if (msg.sender === null) {
    msg.kind = 'system';
    return;
  }
  const t = msg.text.trim();
  // Bare attachment: the whole text (after continuation lines) is `<name> (file attached)`.
  const firstLine = msg.text.split('\n', 1)[0].trim();
  const attached = /^(.+) \(file attached\)$/.exec(firstLine);
  if (attached) {
    msg.kind = 'media';
    msg.attachment = attached[1];
    const rest = msg.text.slice(msg.text.indexOf('\n') + 1);
    msg.text = msg.text.indexOf('\n') >= 0 ? trimBlankTail(rest) : '';
    return;
  }
  const att = ATTACHED_RE.exec(t);
  if (att) {
    msg.kind = 'media';
    msg.attachment = att[1];
    msg.text = '';
    return;
  }
  if (t === '<Media omitted>' || / omitted$/.test(t)) {
    msg.kind = 'media';
    return;
  }
  if (
    t === 'This message was deleted' ||
    t === 'This message was deleted.' ||
    t === 'You deleted this message' ||
    t === 'You deleted this message.'
  ) {
    msg.kind = 'deleted';
    return;
  }
  msg.kind = 'text';
}

function trimBlankTail(s: string): string {
  let end = s.length;
  while (end > 0) {
    const nl = s.lastIndexOf('\n', end - 1);
    const line = s.slice(nl + 1, end);
    if (line.trim() !== '') break;
    end = nl < 0 ? 0 : nl;
  }
  return s.slice(0, end);
}

export function parseExport(
  text: string,
  opts?: { dateOrder?: 'DMY' | 'MDY' },
): { messages: ExportMessage[]; report: ParseReport } {
  let input = text;
  if (input.charCodeAt(0) === 0xfeff) input = input.slice(1);
  const rawLines = input.split(/\r?\n/);
  // Drop ONE trailing empty line for line counting (a trailing newline is not a line).
  let count = rawLines.length;
  if (count > 0 && rawLines[count - 1] === '') count--;

  interface Pending {
    header: Header;
    body: string;
    continuation: string[];
  }
  const pending: Pending[] = [];
  let cur: Pending | null = null;
  let format: 'android' | 'ios' | 'unknown' = 'unknown';
  let unparsed = 0;

  // Single pass over the lines: recognise headers, otherwise treat as continuation.
  for (let i = 0; i < rawLines.length; i++) {
    const original = stripMarks(rawLines[i]);
    const h = matchHeader(normalise(original));
    if (h) {
      if (cur) pending.push(cur);
      if (format === 'unknown') format = h.ios ? 'ios' : 'android';
      cur = { header: h, body: original.slice(h.bodyOffset), continuation: [] };
    } else if (cur) {
      cur.continuation.push(original);
    } else {
      unparsed++;
    }
  }
  if (cur) pending.push(cur);

  const dateOrder = detectOrder(
    pending.map((p) => p.header),
    opts?.dateOrder,
  );

  const messages: ExportMessage[] = [];
  for (const p of pending) {
    let body = p.body;
    if (p.continuation.length) {
      // Trailing blank continuation lines are dropped; inner blank lines are kept.
      const rest = trimBlankTail(p.continuation.join('\n'));
      if (rest !== '') body = body + '\n' + rest;
    }
    body = trimBlankTail(body);
    const idx = body.indexOf(': ');
    let sender: string | null;
    let msgText: string;
    if (idx >= 0) {
      sender = body.slice(0, idx);
      msgText = body.slice(idx + 2);
    } else {
      sender = null;
      msgText = body;
    }
    const msg: ExportMessage = {
      ts: toTs(p.header.fields, dateOrder, p.header),
      sender,
      text: msgText,
      kind: 'text',
    };
    classify(msg);
    messages.push(msg);
  }

  return {
    messages,
    report: {
      lines: count,
      messages: messages.length,
      format,
      dateOrder,
      unparsedLines: unparsed,
    },
  };
}
