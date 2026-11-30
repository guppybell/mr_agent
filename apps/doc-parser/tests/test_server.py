"""HTTP contract tests for apps/doc-parser, using the fake engine, plus the real Docling engine.

Everything here runs offline with the standard library only. Each test class starts its own server
on a free port (port 0) and talks to it with http.client. Docling is never required: the two
Docling tests are skipped when the package cannot be imported (as on this machine).
"""

from __future__ import annotations

import http.client
import io
import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stderr
from urllib.parse import quote as url_quote

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(HERE)
for p in (APP, HERE):
    if p not in sys.path:
        sys.path.insert(0, p)

# The fake engine is opt-in (DOC_PARSER_ALLOW_FAKE=1); these tests exist to exercise it.
# Set before main() is called in any test, and restored in tearDownModule.
_SAVED_ALLOW_FAKE = os.environ.get("DOC_PARSER_ALLOW_FAKE")
os.environ["DOC_PARSER_ALLOW_FAKE"] = "1"

import server  # noqa: E402
from docling_engine import EngineError, EngineUnavailable, ParsedDoc  # noqa: E402
from make_pdf import make_pdf  # noqa: E402

try:
    import docling  # noqa: F401

    DOCLING_PRESENT = True
except Exception:  # noqa: BLE001 - any import failure means "not usable here"
    DOCLING_PRESENT = False

TOKEN = "test-internal-token-0123456789"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
JPG = b"\xff\xd8\xff\xe0" + b"\x00" * 32
HTML = b"<html><body><h1>Price list</h1><table><tr><td>1BR</td></tr></table></body></html>"
DOCX = b"PK\x03\x04" + b"\x00" * 60


def start(engine, max_bytes=None, timeout=None, max_concurrent=None) -> tuple[server.ThreadingHTTPServer, int]:
    """Start a server on a free port in a background thread; returns (httpd, port)."""
    port = server.free_port()
    kw = {}
    if max_bytes is not None:
        kw["max_bytes"] = max_bytes
    if timeout is not None:
        kw["timeout"] = timeout
    if max_concurrent is not None:
        kw["max_concurrent"] = max_concurrent
    httpd = server.make_server(engine, TOKEN, port=port, **kw)
    started.append(httpd)  # stopped in tearDownModule even if a test forgets its own cleanup
    threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
    return httpd, port


started: list[server.ThreadingHTTPServer] = []


def wait_temp_settled(baseline: set[str] | None = None, limit: float = 5.0) -> tuple[set[str], set[str]]:
    """Poll the temp dir until every `docparser-*` directory has gone; returns (stable, all).

    The HTTP request completes slightly before a server handler thread has opened and deleted its
    temp directory (the SocketServer than accepts a connection and only then hands it to the
    handler), so a single listdir can lag one step behind. Poll until it settles; `stable` holds
    the `docparser-*` names not in `baseline` that survived `limit` seconds (expected: empty).
    """
    deadline = time.monotonic() + limit
    while True:
        now = set(os.listdir(tempfile.gettempdir()))
        mine = {p for p in now if p.startswith("docparser-") and
                (baseline is None or p not in baseline)}
        if not mine or time.monotonic() > deadline:
            return mine, now
        time.sleep(0.05)


def tearDownModule() -> None:
    for httpd in started:
        try:
            httpd.shutdown()
        except Exception:  # noqa: BLE001 - already shut down by the test class
            pass
        httpd.server_close()
    started.clear()
    if _SAVED_ALLOW_FAKE is None:
        os.environ.pop("DOC_PARSER_ALLOW_FAKE", None)
    else:
        os.environ["DOC_PARSER_ALLOW_FAKE"] = _SAVED_ALLOW_FAKE


def request(port: int, method: str, path: str, body: bytes | None = None,
            headers: dict[str, str] | None = None) -> tuple[int, dict]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        resp = conn.getresponse()
        raw = resp.read()
        return resp.status, json.loads(raw.decode("utf-8")) if raw else {}
    finally:
        conn.close()


def parse(port: int, body: bytes, file_name: str = "price list.pdf", token: str = TOKEN,
          content_length: int | None = None) -> tuple[int, dict]:
    headers = {
        "x-file-name": url_quote(file_name),
        "x-internal-token": token,
        "content-type": "application/octet-stream",
    }
    if content_length is not None:
        headers["content-length"] = str(content_length)
    return request(port, "POST", "/parse", body=body, headers=headers)


class HealthTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd, cls.port = start(server.FakeEngine())

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def test_health(self):
        status, body = request(self.port, "GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body, {"ok": True, "engine": "fake"})

    def test_unknown_path_404(self):
        status, body = request(self.port, "GET", "/nope")
        self.assertEqual(status, 404)
        self.assertIn("error", body)
        status, body = request(self.port, "POST", "/nope", body=b"x",
                               headers={"content-length": "1"})
        self.assertEqual(status, 404)


class AuthTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd, cls.port = start(server.FakeEngine())
        cls.pdf = make_pdf()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def test_missing_token_401(self):
        status, body = request(self.port, "POST", "/parse", body=self.pdf,
                               headers={"content-length": str(len(self.pdf))})
        self.assertEqual(status, 401)
        self.assertIn("error", body)

    def test_wrong_token_401(self):
        status, _ = parse(self.port, self.pdf, token="wrong")
        self.assertEqual(status, 401)

    def test_token_is_not_checked_as_prefix(self):
        status, _ = parse(self.port, self.pdf, token=TOKEN[:-1])
        self.assertEqual(status, 401)
        status, _ = parse(self.port, self.pdf, token=TOKEN + "x")
        self.assertEqual(status, 401)

    def test_bad_token_wins_over_other_errors(self):
        # No length and no token: 401, not 411 -- an unauthenticated caller learns nothing else.
        status, _ = request(self.port, "POST", "/parse", body=b"")
        self.assertEqual(status, 401)

    def test_service_refuses_to_start_without_token(self):
        saved = os.environ.pop("INTERNAL_TOKEN", None)
        try:
            with redirect_stderr(io.StringIO()):
                rc = server.main([])
        finally:
            if saved is not None:
                os.environ["INTERNAL_TOKEN"] = saved
        self.assertNotEqual(rc, 0)


class SizeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd, cls.port = start(server.FakeEngine(), max_bytes=1024)

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def test_missing_content_length_411(self):
        # http.client always adds Content-Length, so build the request by hand on a raw socket.
        with socket.create_connection(("127.0.0.1", self.port), timeout=10) as s:
            s.sendall(b"POST /parse HTTP/1.1\r\nHost: x\r\nx-internal-token: " + TOKEN.encode()
                      + b"\r\nx-file-name: a.pdf\r\nConnection: close\r\n\r\n%PDF-1.4")
            data = b""
            while True:
                chunk = s.recv(4096)
                if not chunk:
                    break
                data += chunk
        self.assertTrue(data.startswith(b"HTTP/1.1 411"), data[:40])

    def test_over_max_bytes_413(self):
        big = make_pdf()
        big = big + b"%" + b"0" * 2000  # past the 1 KB test limit
        status, body = parse(self.port, big)
        self.assertEqual(status, 413)
        self.assertIn("error", body)

    def test_default_max_bytes_is_50mb(self):
        self.assertEqual(server.DEFAULT_MAX_BYTES, 50 * 1024 * 1024)

    def test_empty_body_415(self):
        status, _ = parse(self.port, b"", file_name="empty.pdf")
        self.assertEqual(status, 415)


class TypeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd, cls.port = start(server.FakeEngine())

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def assertStatus(self, status: int, body: bytes, name: str):
        got, payload = parse(self.port, body, file_name=name)
        self.assertEqual(got, status, payload)

    def test_accepted_types(self):
        self.assertStatus(200, make_pdf(), "price list.pdf")
        self.assertStatus(200, DOCX, "brochure.docx")
        self.assertStatus(200, DOCX, "units.xlsx")
        self.assertStatus(200, DOCX, "deck.pptx")
        self.assertStatus(200, HTML, "page.html")
        self.assertStatus(200, PNG, "plan.png")
        self.assertStatus(200, JPG, "photo.jpg")

    def test_pdf_decided_by_magic_not_name(self):
        # A PDF with a misleading name is still parsed as PDF (magic bytes win).
        self.assertStatus(200, make_pdf(), "document")
        # A .pdf name over non-PDF bytes is refused.
        self.assertStatus(415, b"not a pdf at all", "fake.pdf")
        self.assertStatus(415, b"not a pdf at all", "fake.PDF")

    def test_unsupported_type_415(self):
        self.assertStatus(415, b"hello", "notes.txt")
        self.assertStatus(415, b"MZ" + b"\x00" * 40, "tool.exe")
        self.assertStatus(415, b"a,b,c\n1,2,3\n", "prices.csv")
        self.assertStatus(415, b"hello", "no-extension")
        # A zip body that claims to be a docx but isn't zip-shaped gets no special treatment:
        self.assertStatus(415, b"plain text", "x.docx")

    def test_zip_body_needs_zip_type_name(self):
        self.assertStatus(415, DOCX, "archive.zip")

    def test_case_insensitive_suffix(self):
        self.assertStatus(200, DOCX, "Brochure.DOCX")
        self.assertStatus(200, HTML, "Page.Html")

    def test_uri_encoded_name_with_spaces_and_unicode(self):
        self.assertStatus(200, HTML, "قائمة الأسعار 2026.html")

    def test_client_name_is_never_a_path(self):
        # Traversal-shaped names are only read for their suffix; they never become a path.
        for evil in ("../../etc/passwd.pdf", "..\\..\\windows\\win.ini.pdf", "C:\\x\\list.pdf",
                     "/abs/path/list.pdf"):
            got, payload = parse(self.port, make_pdf(), file_name=evil)
            self.assertEqual(got, 200, evil)
            self.assertIn("%PDF-", payload["text"])  # the body arrived intact under a random path


class ParseTests(unittest.TestCase):
    def setUp(self):
        self.engine = server.FakeEngine()
        self.httpd, self.port = start(self.engine)

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()

    def test_success_shape_matches_parsed_doc(self):
        status, body = parse(self.port, make_pdf(), "price list.pdf")
        self.assertEqual(status, 200)
        self.assertEqual(set(body), {"text", "tables", "pages", "title"})
        self.assertIsInstance(body["text"], str)
        self.assertEqual(body["pages"], 1)
        self.assertIsNone(body["title"])
        self.assertEqual(len(body["tables"]), 1)
        table = body["tables"][0]
        self.assertEqual(set(table), {"headers", "rows", "page"})
        self.assertEqual(table["headers"], ["Unit", "Price"])
        self.assertEqual(table["rows"], [["1BR", "1,250,000"]])
        self.assertEqual(table["page"], 1)
        self.assertIn("%PDF-", body["text"])

    def test_upload_is_deleted_afterwards(self):
        for fail in (False, True):  # success and failure paths both leave no temp directory
            self.engine.fail = fail
            _, before = wait_temp_settled()
            status, _ = parse(self.port, make_pdf())
            self.assertEqual(status, 422 if fail else 200)
            leftovers, _ = wait_temp_settled(before)
            self.assertEqual(leftovers, set())

    def test_failure_422(self):
        self.engine.fail = True
        status, body = parse(self.port, make_pdf())
        self.assertEqual(status, 422)
        self.assertIn("error", body)

    def test_timeout_504(self):
        self.engine.delay = 2.0
        self.httpd.shutdown()
        self.httpd.server_close()
        self.httpd, self.port = start(self.engine, timeout=0.2)
        started = time.monotonic()
        status, body = parse(self.port, make_pdf())
        took = time.monotonic() - started
        self.assertEqual(status, 504)
        self.assertIn("error", body)
        self.assertLess(took, 1.5)

    def test_engine_unavailable_503(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.httpd, self.port = start(server.unavailable_engine())
        status, _ = parse(self.port, make_pdf())
        self.assertEqual(status, 503)

    def test_no_names_or_content_in_logs(self):
        self.engine.fail = True
        # The outcome is logged before the response is written, so the capture below is complete.
        with redirect_stderr(io.StringIO()) as err:
            parse(self.port, b"%PDF-1.4 secret-body-marker", file_name="secret-name.pdf")
        text = err.getvalue()
        self.assertIn("parse_started", text)   # the document reached the engine
        self.assertIn("parse_rejected", text)
        self.assertIn("422", text)
        self.assertNotIn("secret-name", text)
        self.assertNotIn("secret-body-marker", text)

    def test_concurrent_requests(self):
        # Raise the cap for this one test: the default of 2 would answer 503 to the rest.
        engine = server.FakeEngine()
        httpd, port = start(engine, max_concurrent=8)
        try:
            results = []

            def one(i: int):
                results.append(parse(port, make_pdf(), "doc%d.pdf" % i)[0])

            threads = [threading.Thread(target=one, args=(i,)) for i in range(6)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        finally:
            httpd.shutdown()
            httpd.server_close()
        self.assertEqual(results, [200] * 6)
        self.assertEqual(engine.calls, 6)


class ConfigTests(unittest.TestCase):
    def test_defaults(self):
        self.assertEqual(server.DEFAULT_PORT, 4500)
        self.assertEqual(server.DEFAULT_HOST, "127.0.0.1")
        self.assertEqual(server.DEFAULT_READ_TIMEOUT, 30.0)
        self.assertEqual(server.DEFAULT_MAX_CONCURRENT, 2)

    def test_detect_suffix_units(self):
        self.assertEqual(server.detect_suffix(b"%PDF-1.7 x", "a.bin"), ".pdf")
        self.assertIsNone(server.detect_suffix(b"<%html>", "a.pdf"))
        self.assertIsNone(server.detect_suffix(b"text", "a.png"))
        self.assertEqual(server.detect_suffix(PNG, "a.PNG"), ".png")
        self.assertEqual(server.detect_suffix(b"<p>hi", ""), ".html")


class LedgerTests(unittest.TestCase):
    """Docling result -> our tables, checked against a hand-made stand-in for Docling's objects."""

    def test_tables_from_docling_document(self):
        from docling_engine import tables_from_docling

        class Cell:
            def __init__(self, text):
                self.text = text

        class Data:
            grid = [[Cell("Unit"), Cell("Price")], [Cell("1BR"), Cell("1,250,000")],
                    [Cell("2BR"), Cell("")]]

        class Prov:
            page_no = 2

        class Table:
            data = Data()
            prov = [Prov()]

        class Doc:
            tables = [Table()]

        tables = tables_from_docling(Doc())
        self.assertEqual(len(tables), 1)
        self.assertEqual(tables[0].headers, ["Unit", "Price"])
        self.assertEqual(tables[0].rows, [["1BR", "1,250,000"], ["2BR", ""]])
        self.assertEqual(tables[0].page, 2)


class BuildEngineTests(unittest.TestCase):
    def test_missing_docling_gives_unavailable_engine(self):
        if DOCLING_PRESENT:
            self.skipTest("docling is installed; the fallback cannot be observed here")
        with redirect_stderr(io.StringIO()):
            eng = server.build_engine("docling")
        self.assertEqual(eng.name, "unavailable")
        with self.assertRaises(EngineUnavailable):
            eng.parse("x.pdf", ".pdf")

    def test_fake_choice(self):
        saved = os.environ.get("DOC_PARSER_ALLOW_FAKE")
        os.environ["DOC_PARSER_ALLOW_FAKE"] = "1"
        try:
            with redirect_stderr(io.StringIO()):
                eng = server.build_engine("fake")
        finally:
            if saved is None:
                os.environ.pop("DOC_PARSER_ALLOW_FAKE", None)
            else:
                os.environ["DOC_PARSER_ALLOW_FAKE"] = saved
        self.assertEqual(eng.name, "fake")

    def test_fake_needs_explicit_opt_in(self):
        # DOC_PARSER_ENGINE=fake with NODE_ENV unset must NOT silently serve fake parses.
        saved = {k: os.environ.get(k) for k in ("DOC_PARSER_ALLOW_FAKE", "NODE_ENV",
                                                "DOC_PARSER_ENGINE")}
        os.environ.pop("DOC_PARSER_ALLOW_FAKE", None)
        os.environ.pop("NODE_ENV", None)
        os.environ["DOC_PARSER_ENGINE"] = "fake"
        try:
            with redirect_stderr(io.StringIO()):
                eng = server.build_engine()
        finally:
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        self.assertEqual(eng.name, "unavailable")

    def test_fake_flag_needs_opt_in(self):
        saved = os.environ.pop("DOC_PARSER_ALLOW_FAKE", None)
        token = os.environ.get("INTERNAL_TOKEN")
        os.environ["INTERNAL_TOKEN"] = TOKEN
        try:
            with redirect_stderr(io.StringIO()):
                rc = server.main(["--fake"])
        finally:
            if saved is not None:
                os.environ["DOC_PARSER_ALLOW_FAKE"] = saved
            if token is None:
                os.environ.pop("INTERNAL_TOKEN", None)
            else:
                os.environ["INTERNAL_TOKEN"] = token
        self.assertEqual(rc, 2)


class BusyTests(unittest.TestCase):
    """MAX_CONCURRENT parses at a time; the slot is held while the engine thread runs."""

    def setUp(self):
        self.engine = server.FakeEngine()
        self.httpd, self.port = start(self.engine, max_concurrent=1)

    def tearDown(self):
        self.engine.delay = 0.0
        self.httpd.shutdown()
        self.httpd.server_close()

    def test_busy_503_when_full(self):
        self.engine.delay = 0.6
        first = []
        t = threading.Thread(target=lambda: first.append(parse(self.port, make_pdf())))
        t.start()
        time.sleep(0.2)
        status, body = parse(self.port, make_pdf())
        t.join()
        self.assertEqual(status, 503)
        self.assertEqual(body, {"error": "busy"})
        self.assertEqual(first[0][0], 200)

    def test_slot_released_after_504(self):
        self.engine.delay = 1.0
        self.httpd.shutdown()
        self.httpd.server_close()
        self.httpd, self.port = start(self.engine, timeout=0.2, max_concurrent=1)
        status, _ = parse(self.port, make_pdf())
        self.assertEqual(status, 504)
        # The abandoned engine thread still holds the only slot until it really finishes.
        status, body = parse(self.port, make_pdf())
        self.assertEqual(status, 503)
        self.assertEqual(body, {"error": "busy"})
        time.sleep(1.2)  # past the engine's sleep: the thread ended and released its slot
        self.engine.delay = 0.0
        status, _ = parse(self.port, make_pdf())
        self.assertEqual(status, 200)


@unittest.skipUnless(DOCLING_PRESENT, "docling is not installed")
class RealDoclingEngineTests(unittest.TestCase):
    """Real Docling on generated sample PDFs. Skipped here; runs in the Docker image."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="docling-test-")
        self.addCleanup(self.tmp.cleanup)
        from docling_engine import DoclingEngine

        self.engine = DoclingEngine()

    def parse_bytes(self, data: bytes) -> ParsedDoc:
        path = os.path.join(self.tmp.name, "upload.pdf")
        with open(path, "wb") as fh:
            fh.write(data)
        return self.engine.parse(path, ".pdf")

    def test_text_and_price_table(self):
        doc = self.parse_bytes(make_pdf())
        self.assertIn("Marina Heights", doc.text)
        self.assertGreaterEqual(doc.pages, 1)
        self.assertTrue(doc.tables, "expected a price table")
        headers = doc.tables[0].headers
        self.assertTrue(any("price" in h.lower() for h in headers), headers)
        flat = " ".join(cell for row in doc.tables[0].rows for cell in row)
        self.assertIn("1,250,000", flat)

    def test_garbage_is_a_parse_error(self):
        with self.assertRaises((EngineError, EngineUnavailable)):
            self.parse_bytes(b"%PDF-1.4\nbroken\n%%EOF\n")

    def test_http_end_to_end_with_real_engine(self):
        httpd, port = start(self.engine)
        try:
            status, body = parse(port, make_pdf(), "price-list.pdf")
        finally:
            httpd.shutdown()
            httpd.server_close()
        self.assertEqual(status, 200, body)
        self.assertIn("Marina", body["text"])
        self.assertIsInstance(body["tables"], list)


if __name__ == "__main__":
    unittest.main()
