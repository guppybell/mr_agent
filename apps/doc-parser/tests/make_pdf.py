"""Generates small, valid sample PDFs (text paragraph + a price table) using only the standard library.

The bytes are written by hand: one page, Helvetica for paragraphs, Helvetica-Bold for the table
headers, and a vector line under the header row so a table detector has something to see. Text is
ASCII only, so plain bytes and WinAnsiEncoding agree. `make_pdf()` returns real bytes (never a file),
because the service must never see the client's file name as a path.
"""

from __future__ import annotations

import zlib

DEFAULT_ROWS = [
    ["Unit", "Size (sqft)", "Price (AED)"],
    ["1BR Marina", "820", "1,250,000"],
    ["2BR Marina", "1,180", "1,900,000"],
    ["3BR Palm", "2,040", "4,300,000"],
]


def _escape(text: str) -> bytes:
    out = []
    for ch in text:
        if ch in "()\\":
            out.append("\\" + ch)
        elif 32 <= ord(ch) < 127:
            out.append(ch)
        else:  # keep the file ASCII-clean; our samples never need more
            out.append("?")
    return "".join(out).encode("ascii")


def _text(x: int, y: int, size: int, text: str, bold: bool = False) -> bytes:
    font = b"/F2" if bold else b"/F1"
    return (b"BT " + font + b" " + str(size).encode() + b" Tf "
            + str(x).encode() + b" " + str(y).encode() + b" Td ("
            + _escape(text) + b") Tj ET\n")


def _lines(x1: int, y: int, x2: int) -> bytes:
    return (b"0.6 w " + str(x1).encode() + b" " + str(y).encode() + b" m "
            + str(x2).encode() + b" " + str(y).encode() + b" l S\n")


def make_pdf(paragraphs: list[str] | None = None, rows: list[list[str]] | None = None,
             title: str | None = None) -> bytes:
    """Return the bytes of a one-page A4 PDF: optional title, paragraphs, then a price table."""
    if paragraphs is None:
        paragraphs = [
            "Marina Heights - price list 2026",
            "Handover Q4 2027. Payment plan 20/60/20.",
        ]
    if rows is None:
        rows = DEFAULT_ROWS
    width = len(rows[0]) if rows else 0
    for row in rows:
        if len(row) != width:
            raise ValueError("every table row must have the same number of cells")

    # Column x positions spread across the text width; line under the header row.
    col_x = [72 + i * (450 // max(width, 1)) for i in range(width)]
    body = b""
    y = 780
    if title:
        body += _text(72, y, 16, title, bold=True)
        y -= 28
    for para in paragraphs:
        body += _text(72, y, 11, para)
        y -= 18
    y -= 10
    for r, row in enumerate(rows):
        bold = r == 0
        for c, cell in enumerate(row):
            body += _text(col_x[c], y, 11, cell, bold=bold)
        y -= 18
        if bold:
            body += _lines(72, y + 10, 72 + 450)

    content = body

    # Compressed content stream (FlateDecode) exercises the real decoders used by Docling.
    packed = zlib.compress(content, 9)
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
        b"/Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >>",
        b"<< /Length " + str(len(packed)).encode() + b" /Filter /FlateDecode >>\nstream\n"
        + packed + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    ]

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for i, obj in enumerate(objects, start=1):
        offsets.append(len(out))
        out += str(i).encode() + b" 0 obj\n" + obj + b"\nendobj\n"
    xref_at = len(out)
    out += b"xref\n0 " + str(len(objects) + 1).encode() + b"\n"
    out += b"0000000000 65535 f \n"
    for off in offsets:
        out += ("%010d 00000 n \n" % off).encode("ascii")
    out += (b"trailer\n<< /Size " + str(len(objects) + 1).encode()
            + b" /Root 1 0 R >>\nstartxref\n" + str(xref_at).encode() + b"\n%%EOF\n")
    return bytes(out)


if __name__ == "__main__":  # manual use: write a sample into the CWD for eyeballing only
    import sys

    path = sys.argv[1] if len(sys.argv) > 1 else "sample.pdf"
    with open(path, "wb") as fh:
        fh.write(make_pdf())
    print(path)
