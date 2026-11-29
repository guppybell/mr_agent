// Contract: packages/importer/src/read-export.ts  (plan 10 step 1: .txt or .zip, unzipped with size caps)
//
// export interface ExportFile {
//   transcript: string;                        // decoded text of the chat transcript
//   transcriptName: string;                    // file name of the transcript (inside the zip, or the upload's name)
//   chatName: string | null;                   // from the upload's file name (see chatNameFromFileName), else from the transcript name
//   media: { name: string; size: number }[];   // other zip entries (uncompressed size), never extracted to disk
// }
// export interface ReadLimits {
//   maxBytes?: number;            // upload size cap, default 200 MB
//   maxUnzippedBytes?: number;    // sum of declared uncompressed sizes of ALL entries, default 1 GB
//   maxEntries?: number;          // default 10,000
//   maxTranscriptBytes?: number;  // decompressed transcript cap, default 64 MB
// }
// export type ExportFileErrorCode = 'too_large' | 'bad_zip' | 'zip_bomb' | 'unsafe_path' | 'no_transcript' | 'not_text';
// export class ExportFileError extends Error { readonly code: ExportFileErrorCode }
// export function readExportFile(bytes: Uint8Array, fileName: string, limits?: ReadLimits): ExportFile;
// export function chatNameFromFileName(fileName: string): string | null;
//
// Rules:
// - bytes.length > maxBytes -> 'too_large'. A zip is recognised by its magic bytes "PK\x03\x04" (not by name).
// - Zip (use the `fflate` package, unzipSync with a filter so only the transcript is inflated):
//   entries over maxEntries -> 'zip_bomb'; declared uncompressed total over maxUnzippedBytes -> 'zip_bomb';
//   an entry name that is absolute ("/x", "C:\x", "\\x") or has a ".." path segment -> 'unsafe_path';
//   transcript = "_chat.txt" if present, else a ".txt" entry whose name starts with "WhatsApp Chat",
//   else the only ".txt" entry; none -> 'no_transcript'; the inflated transcript over maxTranscriptBytes -> 'zip_bomb';
//   a corrupt zip -> 'bad_zip'. Directory entries (ending in "/") are ignored and not listed as media.
//   media lists every other non-directory entry with its declared uncompressed size, by base name.
// - Text decoding (plain upload or the transcript entry): UTF-16LE with BOM FF FE, UTF-16BE with BOM FE FF,
//   else UTF-8 (a UTF-8 BOM is removed). A plain upload containing a NUL byte in its first 4 KB (after
//   UTF-16 detection) -> 'not_text'.
// - chatNameFromFileName: strip the folder, the extension (.txt/.zip), a copy suffix like " (1)" and
//   surrounding spaces, then:
//   "WhatsApp Chat with X" -> X;  "WhatsApp Chat - X" -> X;  "محادثة واتساب مع X" -> X;
//   "_chat" or anything else -> null. Empty X -> null.
import { describe, it, expect } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { readExportFile, chatNameFromFileName, ExportFileError } from '../src/read-export';

const TXT = '05/03/2024, 14:08 - Ahmed Khan: Hi\n05/03/2024, 14:09 - Sara: Hello';

function codeOf(fn: () => unknown): string | undefined {
  try { fn(); } catch (e) { return e instanceof ExportFileError ? e.code : 'other:' + (e as Error).message; }
  return undefined;
}

describe('chatNameFromFileName', () => {
  it.each([
    ['WhatsApp Chat with Ahmed Khan.txt', 'Ahmed Khan'],
    ['C:\\Users\\me\\Downloads\\WhatsApp Chat with Ahmed Khan (1).zip', 'Ahmed Khan'],
    ['/tmp/WhatsApp Chat - Marina Leads Group.zip', 'Marina Leads Group'],
    ['محادثة واتساب مع أحمد.txt', 'أحمد'],
    ['_chat.txt', null],
    ['notes.txt', null],
    ['WhatsApp Chat with .txt', null],
  ])('%s', (name, expected) => {
    expect(chatNameFromFileName(name)).toBe(expected);
  });
});

describe('plain text uploads', () => {
  it('reads UTF-8 with and without BOM', () => {
    const f = readExportFile(strToU8('\uFEFF' + TXT), 'WhatsApp Chat with Ahmed Khan.txt');
    expect(f.transcript).toBe(TXT);
    expect(f.transcriptName).toBe('WhatsApp Chat with Ahmed Khan.txt');
    expect(f.chatName).toBe('Ahmed Khan');
    expect(f.media).toEqual([]);
    expect(readExportFile(strToU8('أحمد: مرحبا'), 'x.txt').transcript).toBe('أحمد: مرحبا');
  });

  it('reads UTF-16LE and UTF-16BE with BOM', () => {
    const le = new Uint8Array(2 + TXT.length * 2);
    const be = new Uint8Array(2 + TXT.length * 2);
    le.set([0xff, 0xfe]); be.set([0xfe, 0xff]);
    for (let i = 0; i < TXT.length; i++) {
      const c = TXT.charCodeAt(i);
      le[2 + 2 * i] = c & 0xff; le[3 + 2 * i] = c >> 8;
      be[2 + 2 * i] = c >> 8; be[3 + 2 * i] = c & 0xff;
    }
    expect(readExportFile(le, 'a.txt').transcript).toBe(TXT);
    expect(readExportFile(be, 'a.txt').transcript).toBe(TXT);
  });

  it('rejects binary files and files over the cap', () => {
    expect(codeOf(() => readExportFile(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 1, 2]), 'x.txt'))).toBe('not_text');
    expect(codeOf(() => readExportFile(strToU8(TXT), 'x.txt', { maxBytes: 10 }))).toBe('too_large');
  });
});

describe('zip uploads', () => {
  it('finds the iPhone _chat.txt transcript and lists media without extracting it', () => {
    const zip = zipSync({
      '_chat.txt': strToU8(TXT),
      '00000012-PHOTO-2024-03-05-14-09-30.jpg': new Uint8Array(1234),
      'Brochure.pdf': new Uint8Array(50),
    });
    const f = readExportFile(zip, 'WhatsApp Chat - Ahmed Khan.zip');
    expect(f.transcript).toBe(TXT);
    expect(f.transcriptName).toBe('_chat.txt');
    expect(f.chatName).toBe('Ahmed Khan');
    expect(f.media.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: '00000012-PHOTO-2024-03-05-14-09-30.jpg', size: 1234 },
      { name: 'Brochure.pdf', size: 50 },
    ]);
  });

  it('finds an Android "WhatsApp Chat with X.txt" inside a folder and takes the name from it when the upload has none', () => {
    const zip = zipSync({ 'export/WhatsApp Chat with Sara.txt': strToU8(TXT), 'export/IMG-1.jpg': new Uint8Array(3), 'empty': {} });
    const f = readExportFile(zip, 'upload.zip');
    expect(f.transcript).toBe(TXT);
    expect(f.chatName).toBe('Sara');
    expect(f.media).toEqual([{ name: 'IMG-1.jpg', size: 3 }]);
  });

  it('uses the only .txt entry when the names are unusual, and fails without one', () => {
    expect(readExportFile(zipSync({ 'chat log.txt': strToU8(TXT) }), 'a.zip').transcript).toBe(TXT);
    expect(codeOf(() => readExportFile(zipSync({ 'a.jpg': new Uint8Array(1) }), 'a.zip'))).toBe('no_transcript');
  });

  it('refuses unsafe paths, too many entries, too much declared data and corrupt zips', () => {
    expect(codeOf(() => readExportFile(zipSync({ '../evil.txt': strToU8(TXT) }), 'a.zip'))).toBe('unsafe_path');
    expect(codeOf(() => readExportFile(zipSync({ 'a/../../b.jpg': new Uint8Array(1), '_chat.txt': strToU8(TXT) }), 'a.zip'))).toBe('unsafe_path');
    const many: Record<string, Uint8Array> = { '_chat.txt': strToU8(TXT) };
    for (let i = 0; i < 20; i++) many[`f${i}.jpg`] = new Uint8Array(1);
    expect(codeOf(() => readExportFile(zipSync(many), 'a.zip', { maxEntries: 10 }))).toBe('zip_bomb');
    const big = zipSync({ '_chat.txt': strToU8(TXT), 'zeros.bin': new Uint8Array(100_000) }, { level: 9 });
    expect(big.length).toBeLessThan(5_000);
    expect(codeOf(() => readExportFile(big, 'a.zip', { maxUnzippedBytes: 50_000 }))).toBe('zip_bomb');
    expect(codeOf(() => readExportFile(zipSync({ '_chat.txt': strToU8('x'.repeat(5000)) }), 'a.zip', { maxTranscriptBytes: 1000 }))).toBe('zip_bomb');
    const corrupt = zipSync({ '_chat.txt': strToU8(TXT) });
    corrupt.fill(0x41, 30, corrupt.length - 30);
    expect(codeOf(() => readExportFile(corrupt, 'a.zip'))).toBe('bad_zip');
  });
});
