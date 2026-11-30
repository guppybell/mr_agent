// Reads a WhatsApp "Export chat" upload (.txt or .zip) without touching the disk.
// Contract: packages/importer/test/read-export.test.ts (header comment), plan 10 step 1.
import { unzipSync } from 'fflate';

export interface ExportFile {
  transcript: string; // decoded text of the chat transcript
  transcriptName: string; // file name of the transcript (inside the zip, or the upload's name)
  chatName: string | null; // from the upload's file name, else from the transcript name
  media: { name: string; size: number }[]; // other zip entries (uncompressed size), never extracted
}

export interface ReadLimits {
  maxBytes?: number; // upload size cap, default 200 MB
  maxUnzippedBytes?: number; // sum of declared uncompressed sizes of ALL entries, default 1 GB
  maxEntries?: number; // default 10,000
  maxTranscriptBytes?: number; // decompressed transcript cap, default 64 MB
}

export type ExportFileErrorCode =
  | 'too_large'
  | 'bad_zip'
  | 'zip_bomb'
  | 'unsafe_path'
  | 'no_transcript'
  | 'not_text';

export class ExportFileError extends Error {
  readonly code: ExportFileErrorCode;

  constructor(code: ExportFileErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'ExportFileError';
    this.code = code;
  }
}

const DEFAULTS = {
  maxBytes: 200 * 1024 * 1024,
  maxUnzippedBytes: 1024 * 1024 * 1024,
  maxEntries: 10_000,
  maxTranscriptBytes: 64 * 1024 * 1024,
};

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const NUL_CHECK_BYTES = 4096;

function isZip(bytes: Uint8Array): boolean {
  if (bytes.length < ZIP_MAGIC.length) return false;
  // Magic bytes are checked, not the file name (uploads often lose their extension).
  return ZIP_MAGIC.every((b, i) => bytes[i] === b);
}

// Absolute names ("/x", "C:\x", "\x") or a ".." path segment are refused (zip-slip).
function isUnsafePath(name: string): boolean {
  if (name.startsWith('/') || name.startsWith('\\')) return true;
  if (/^[A-Za-z]:/.test(name)) return true;
  return name.split(/[/\\]/).includes('..');
}

function baseName(name: string): string {
  const parts = name.split(/[/\\]/);
  return parts[parts.length - 1] ?? name;
}

// UTF-16LE (FF FE) / UTF-16BE (FE FF) by BOM, else UTF-8 with an optional BOM removed.
function decodeText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  return new TextDecoder('utf-8').decode(bytes.subarray(start));
}

function isUtf16(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));
}

function checkNul(bytes: Uint8Array): void {
  if (isUtf16(bytes)) return; // UTF-16 text contains NUL bytes on purpose
  const end = Math.min(bytes.length, NUL_CHECK_BYTES);
  for (let i = 0; i < end; i++) {
    if (bytes[i] === 0) throw new ExportFileError('not_text', 'binary upload');
  }
}

export function chatNameFromFileName(fileName: string): string | null {
  let name = baseName(fileName).replace(/\.(txt|zip)$/i, '');
  name = name.replace(/\s*\(\d+\)$/, '').trim();
  const prefix = 'WhatsApp Chat';
  let rest: string | null = null;
  if (name.startsWith(prefix)) {
    const after = name.slice(prefix.length);
    // "WhatsApp Chat with X" / "WhatsApp Chat - X"; a bare "WhatsApp Chat" has no chat name.
    rest = /^\s+(?:with\s+|-\s*)\S/.test(after) ? after.replace(/^\s+(?:with\s+|-\s*)/, '') : null;
  } else {
    const arabic = /^محادثة واتساب مع\s+/.exec(name);
    if (arabic) rest = name.slice(arabic[0].length);
  }
  if (rest === null) return null;
  const trimmed = rest.trim();
  return trimmed.length > 0 ? trimmed : null;
}

interface ZipEntryInfo {
  name: string;
  originalSize: number;
}

// Step 1: list every entry (declared data only, nothing is inflated).
function listEntries(bytes: Uint8Array): ZipEntryInfo[] {
  const entries: ZipEntryInfo[] = [];
  try {
    unzipSync(bytes, {
      filter(file) {
        entries.push({ name: file.name, originalSize: file.originalSize });
        return false;
      },
    });
  } catch {
    throw new ExportFileError('bad_zip');
  }
  return entries;
}

function pickTranscript(files: ZipEntryInfo[]): ZipEntryInfo | undefined {
  const txt = files.filter((f) => /\.txt$/i.test(f.name));
  const chat = txt.find((f) => baseName(f.name).toLowerCase() === '_chat.txt');
  if (chat) return chat;
  const android = txt.filter((f) => baseName(f.name).startsWith('WhatsApp Chat'));
  if (android.length > 0) return android[0];
  return txt.length === 1 ? txt[0] : undefined;
}

// Step 2: inflate only the chosen transcript.
function inflateEntry(bytes: Uint8Array, name: string): Uint8Array {
  let data: Uint8Array | undefined;
  try {
    const out = unzipSync(bytes, { filter: (file) => file.name === name });
    data = out[name];
  } catch {
    throw new ExportFileError('bad_zip');
  }
  if (!data) throw new ExportFileError('bad_zip');
  return data;
}

export function readExportFile(bytes: Uint8Array, fileName: string, limits: ReadLimits = {}): ExportFile {
  const maxBytes = limits.maxBytes ?? DEFAULTS.maxBytes;
  const maxUnzippedBytes = limits.maxUnzippedBytes ?? DEFAULTS.maxUnzippedBytes;
  const maxEntries = limits.maxEntries ?? DEFAULTS.maxEntries;
  const maxTranscriptBytes = limits.maxTranscriptBytes ?? DEFAULTS.maxTranscriptBytes;

  if (bytes.length > maxBytes) throw new ExportFileError('too_large');

  if (!isZip(bytes)) {
    checkNul(bytes);
    return {
      transcript: decodeText(bytes),
      transcriptName: fileName,
      chatName: chatNameFromFileName(fileName),
      media: [],
    };
  }

  const entries = listEntries(bytes);
  if (entries.length > maxEntries) throw new ExportFileError('zip_bomb', 'too many entries');
  const declaredTotal = entries.reduce((sum, e) => sum + (e.originalSize || 0), 0);
  // A central directory damaged in transit yields absurd declared sizes (near 2^32): that is corruption,
  // not a bomb. Legitimate oversized archives (any cap) stay 'zip_bomb' below.
  const ABSURD = 1 << 29; // 512 MB in one entry
  if (entries.some((e) => e.originalSize > ABSURD)) throw new ExportFileError('bad_zip', 'declared sizes unreadable');
  if (declaredTotal > maxUnzippedBytes) throw new ExportFileError('zip_bomb', 'declared size too large');
  if (entries.some((e) => isUnsafePath(e.name))) throw new ExportFileError('unsafe_path');

  const isDir = (name: string) => name.endsWith('/') || name.endsWith('\\');
  const files = entries.filter((e) => !isDir(e.name));
  const transcriptEntry = pickTranscript(files);
  if (!transcriptEntry) throw new ExportFileError('no_transcript');

  const raw = inflateEntry(bytes, transcriptEntry.name);
  if (raw.length > maxTranscriptBytes) throw new ExportFileError('zip_bomb', 'transcript too large');

  const transcriptBase = baseName(transcriptEntry.name);
  const media = files
    .filter((e) => e.name !== transcriptEntry.name)
    .map((e) => ({ name: baseName(e.name), size: e.originalSize || 0 }));

  return {
    transcript: decodeText(raw),
    transcriptName: transcriptBase,
    chatName: chatNameFromFileName(fileName) ?? chatNameFromFileName(transcriptBase),
    media,
  };
}
