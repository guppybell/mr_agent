"""The real engine: Docling turns a document into text, tables and a page count.

Docling is a Python library with a heavy dependency tree, so it is imported *lazily* inside
`DoclingEngine.parse`. That keeps `server.py` and the tests importable on a machine with nothing
installed (the engine tests are skipped when `docling` cannot be imported), and it means the HTTP
service itself never depends on Docling to start: `build_engine()` falls back to the unavailable
engine, which answers 503 instead of crashing at boot.

Privacy: the engine receives a private temporary *path*, never the client's file name, and it must
never log names or content. Exceptions are re-raised without the path in the message, because the
path would leak nothing useful but messages may end up in a log line.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol


@dataclass
class ParsedTable:
    headers: list[str]
    rows: list[list[str]]
    page: int | None = None


@dataclass
class ParsedDoc:
    text: str
    tables: list[ParsedTable] = field(default_factory=list)
    pages: int = 0
    title: str | None = None


class EngineError(Exception):
    """The document could not be parsed (maps to HTTP 422)."""


class EngineUnavailable(Exception):
    """The engine is not installed or not ready (maps to HTTP 503)."""


class Engine(Protocol):
    name: str

    def parse(self, path: str, suffix: str) -> ParsedDoc:
        """Parse the file at `path`; `suffix` is the detected type (".pdf", ".docx", ...)."""
        ...


def _cell_text(cell: Any) -> str:
    text = getattr(cell, "text", None)
    if text is None:
        return ""
    return " ".join(str(text).split())


def _page_of(item: Any) -> int | None:
    prov = getattr(item, "prov", None) or []
    if not prov:
        return None
    page_no = getattr(prov[0], "page_no", None)
    return int(page_no) if isinstance(page_no, int) else None


def tables_from_docling(doc: Any) -> list[ParsedTable]:
    """Read Docling's `DoclingDocument.tables` into our plain shape.

    A Docling table grid is a rectangular grid (rows x columns) of cells; merged cells repeat their
    text, so empty cells are dropped from the end and the first row is the header row when it is
    non-empty. Any failure here degrades to "no tables" — text is what matters most.
    """
    out: list[ParsedTable] = []
    for table in getattr(doc, "tables", None) or []:
        try:
            grid = [[_cell_text(cell) for cell in row] for row in table.data.grid]
        except Exception:  # noqa: BLE001 - a malformed table must not fail the document
            continue
        grid = [row for row in grid if any(cell != "" for cell in row)]
        if not grid:
            continue
        width = max(len(row) for row in grid)
        grid = [row + [""] * (width - len(row)) for row in grid]
        headers = grid[0]
        body = grid[1:] if any(headers) else grid
        if not any(headers):
            headers = ["" for _ in range(width)]
        out.append(ParsedTable(headers=headers, rows=body, page=_page_of(table)))
    return out


class DoclingEngine:
    """Real engine. `name` is reported by /health as "docling"."""

    name = "docling"

    def __init__(self, timeout: float | None = None) -> None:
        # Lazy import (see module docstring). ImportError is turned into EngineUnavailable.
        try:
            from docling.document_converter import DocumentConverter  # type: ignore
        except Exception as exc:  # noqa: BLE001 - missing package or broken install
            raise EngineUnavailable("docling is not installed") from exc
        self._converter = DocumentConverter()
        self.timeout = timeout  # honoured by the caller (socket timeout), kept for clarity

    def parse(self, path: str, suffix: str) -> ParsedDoc:
        try:
            result = self._converter.convert(path)
            doc = result.document
            text = doc.export_to_markdown()
            tables = tables_from_docling(doc)
            pages = len(getattr(doc, "pages", None) or {}) or 1
            title: str | None = None
            try:
                title = (doc.export_to_dict() or {}).get("name") or None
            except Exception:  # noqa: BLE001 - title is optional
                title = None
        except EngineUnavailable:
            raise
        except Exception as exc:  # noqa: BLE001 - any parser failure is a 422 with a fixed message
            raise EngineError("parse failed") from exc
        return ParsedDoc(text=text or "", tables=tables, pages=pages, title=title)
