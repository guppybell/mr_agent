"""apps/doc-parser: a tiny HTTP service that turns uploaded documents into text and tables.

Plan: docs/BUILD-PLAN.md section 9 "Reading PDFs and price lists" (Docling is Python, so it runs
beside our TypeScript code), brief item 3 in docs/sessions/S4-import-library.md. Output shape is
`ParsedDoc` in packages/library/src/types.ts. Port `PORTS.docParser` = 4500 (packages/shared/src/config.ts).

HTTP only from the standard library (http.server + ThreadingHTTPServer) so the tests run with nothing
installed. Docling itself is imported lazily by `docling_engine.py`.

API
  GET  /health                 -> 200 {ok, engine}
  POST /parse  raw bytes
       headers: x-file-name (URI-encoded, used only to detect the type),
                x-internal-token (must equal env INTERNAL_TOKEN),
                Content-Length (required)
       -> 200 {text, tables: [{headers, rows, page?}], pages, title}
       -> 400 bad request (undecodable file name), 401 bad token, 411 no length,
          413 over MAX_BYTES, 415 unsupported type, 422 parse failed, 500 internal,
          503 engine unavailable, 503 {error:'busy'} when MAX_CONCURRENT parses are already
          running, 504 parse timeout, 408 a client that stalled mid-request past READ_TIMEOUT.

Security rules (docs/CONTRACTS.md sections 1 and 5):
  - the token is compared in constant time (`hmac.compare_digest`) and the service refuses to start
    without INTERNAL_TOKEN (a missing secret must not become "no auth");
  - the upload is written to a private `tempfile` directory that is deleted afterwards, under a
    random name; the client's file name is never used as a path;
  - logs carry ids, sizes and status codes only — never file names, never content.
"""

from __future__ import annotations

import hmac
import json
import os
import socket
import sys
import tempfile
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote

from docling_engine import Engine, EngineError, EngineUnavailable, ParsedDoc, ParsedTable

# ---------------------------------------------------------------------------
# Configuration (env)
# ---------------------------------------------------------------------------

DEFAULT_PORT = 4500          # PORTS.docParser
DEFAULT_HOST = "127.0.0.1"   # loopback only: the API calls us from the same network
DEFAULT_MAX_BYTES = 50 * 1024 * 1024
DEFAULT_TIMEOUT = 120.0      # seconds of engine work before we answer 504
DEFAULT_READ_TIMEOUT = 30.0  # seconds a client may stall mid-request before the socket times out
DEFAULT_MAX_CONCURRENT = 2   # parses allowed to run (and queue) at once; the rest get 503

# Types we accept at all (anything else is 415). The body must also match the type (see
# detect_suffix): PDF by magic bytes, docx/xlsx/pptx by their zip magic, images by their magic.
ALLOWED_SUFFIXES = (".pdf", ".docx", ".xlsx", ".pptx", ".html", ".png", ".jpg")
# Zip-based types share the PK magic, so the suffix decides between them; the suffix must be one of
# these to accept a zip body.
ZIP_SUFFIXES = (".docx", ".xlsx", ".pptx")


def log(event: str, **fields: object) -> None:
    """One JSON line per event. Callers pass ids/codes/sizes only — never names or content."""
    line = {"service": "doc-parser", "event": event}
    line.update({k: v for k, v in fields.items() if v is not None})
    try:
        sys.stderr.write(json.dumps(line, ensure_ascii=True) + "\n")
        sys.stderr.flush()
    except Exception:  # noqa: BLE001 - logging must never break a request
        pass


def _clean_suffix(file_name: str) -> str:
    """Lower-case suffix of the client name, or '' — never touches the filesystem."""
    base = file_name.replace("\\", "/").rsplit("/", 1)[-1]
    dot = base.rfind(".")
    if dot <= 0:
        return ""
    return base[dot:].lower()


def detect_suffix(sniff: bytes, file_name: str) -> str | None:
    """Return the accepted suffix the body should be parsed as, or None for 415.

    PDF is decided by magic bytes (the brief), not by the name. The other types also need their
    magic when they have one; HTML is the fallback for a text-looking body.
    """
    suffix = _clean_suffix(file_name)
    looks_text = sniff.lstrip()[:16].lower().startswith(b"<")

    if sniff.startswith(b"%PDF-"):
        # A .pdf name is not required (guard: check magic, not the extension), but a name that
        # says pdf while the bytes say otherwise is refused below.
        return ".pdf"
    if suffix == ".pdf":
        return None  # named pdf, but not PDF bytes -> 415 (we never hand a fake to the parser)
    if sniff.startswith(b"PK\x03\x04"):  # zip container: docx / xlsx / pptx, told apart by name
        return suffix if suffix in ZIP_SUFFIXES else None
    if suffix == ".png":
        return ".png" if sniff.startswith(b"\x89PNG\r\n\x1a\n") else None
    if suffix == ".jpg":
        return ".jpg" if sniff.startswith(b"\xff\xd8\xff") else None
    if suffix == ".html":
        return ".html"
    if suffix == "" and looks_text:
        return ".html"
    return None


# ---------------------------------------------------------------------------
# Engines
# ---------------------------------------------------------------------------


class FakeEngine:
    """Test/demo engine: no parsing, just enough to check the HTTP contract.

    It echoes a fixed preview of the document so tests can see the body arrived intact, and it can
    be configured to sleep (504) or fail (422). It never sees the client file name.
    """

    name = "fake"

    def __init__(self, delay: float = 0.0, fail: bool = False,
                 fail_with: type[Exception] = EngineError) -> None:
        self.delay = delay
        self.fail = fail
        self.fail_with = fail_with
        self.calls = 0

    def parse(self, path: str, suffix: str) -> ParsedDoc:
        self.calls += 1
        if self.delay:
            import time

            time.sleep(self.delay)
        if self.fail:
            raise self.fail_with("fake failure")
        with open(path, "rb") as fh:
            head = fh.read(64)
        text = "fake engine parsed %d bytes of %s\n\n%s" % (
            os.path.getsize(path), suffix, "".join(chr(b) if 32 <= b < 127 else "." for b in head))
        return ParsedDoc(
            text=text,
            tables=[ParsedTable(headers=["Unit", "Price"], rows=[["1BR", "1,250,000"]], page=1)],
            pages=1,
            title=None,
        )


def unavailable_engine() -> Engine:
    """Engine used when Docling is not importable: every /parse answers 503."""

    class _Unavailable:
        name = "unavailable"

        def parse(self, path: str, suffix: str) -> ParsedDoc:
            raise EngineUnavailable("engine unavailable")

    return _Unavailable()  # type: ignore[return-value]


def fake_allowed() -> bool:
    """The fake engine is opt-in: DOC_PARSER_ALLOW_FAKE=1 must be set explicitly.

    The old rule (NODE_ENV unset/test/development) meant a production boot with
    DOC_PARSER_ENGINE=fake silently served fake parses; now anything else is refused.
    """
    return os.environ.get("DOC_PARSER_ALLOW_FAKE", "").strip() == "1"


def build_engine(engine: str | None = None) -> Engine:
    """`engine` env: 'docling' (default), 'fake' (dev only, needs DOC_PARSER_ALLOW_FAKE=1)."""
    choice = (engine or os.environ.get("DOC_PARSER_ENGINE") or "docling").strip().lower()
    if choice == "fake":
        if not fake_allowed():
            log("engine_refused", reason="fake_not_allowed")
            return unavailable_engine()
        return FakeEngine()  # type: ignore[return-value]
    if choice == "docling":
        try:
            from docling_engine import DoclingEngine

            eng = DoclingEngine()
            log("engine_ready", engine=eng.name)
            return eng
        except EngineUnavailable:
            log("engine_unavailable", engine="docling")
            return unavailable_engine()
        except Exception:  # noqa: BLE001 - a broken install must not stop the server booting
            log("engine_unavailable", engine="docling")
            return unavailable_engine()
    log("engine_unavailable", engine=choice)
    return unavailable_engine()


# ---------------------------------------------------------------------------
# Request handling
# ---------------------------------------------------------------------------


class _BadRequest(Exception):
    def __init__(self, status: int, reason: str) -> None:
        super().__init__(reason)
        self.status = status
        self.reason = reason


def _safe_int(value: object, default: int) -> int:
    try:
        return int(str(value))
    except (TypeError, ValueError):
        return default


def make_handler(engine: Engine, token: str, max_bytes: int = DEFAULT_MAX_BYTES,
                 timeout: float = DEFAULT_TIMEOUT, read_timeout: float = DEFAULT_READ_TIMEOUT,
                 max_concurrent: int = DEFAULT_MAX_CONCURRENT) -> type[BaseHTTPRequestHandler]:
    """Build the handler class. Everything it needs is bound here, so tests start extra servers."""

    expected = token.encode("utf-8")
    # Passing max_concurrent=None (from make_server) means "take the env, else the default".
    if max_concurrent is None:
        max_concurrent = _safe_int(os.environ.get("MAX_CONCURRENT"), DEFAULT_MAX_CONCURRENT)
    max_concurrent = max(1, int(max_concurrent))
    # Held from just before the engine thread starts until it really finishes (or is abandoned
    # after a 504). Bounded by max_concurrent, and a thread that never lets go still ends with the
    # process, so a single parse leak is a warning, not an outage.
    slots = threading.BoundedSemaphore(max_concurrent)
    slots_state = {"busy": 0}
    slots_lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        server_version = "mr-agent-doc-parser/0.1"
        sys_version = ""
        protocol_version = "HTTP/1.1"
        timeout = read_timeout  # socket read timeout: a stalled upload cannot pin a thread

        def setup(self) -> None:
            super().setup()
            try:
                self.connection.settimeout(read_timeout)
            except OSError:
                pass

        # -- responses -----------------------------------------------------
        def _send_json(self, status: int, payload: dict) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def _error(self, status: int, code: str, rid: str) -> None:
            self._send_json(status, {"error": code})
            log("parse_rejected" if status != 503 or code != "busy" else "request_busy",
                id=rid, status=status, code=code)

        # -- logging -------------------------------------------------------
        def log_message(self, fmt: str, *args: object) -> None:
            # Never write the default access log: the request line holds the path, and one day
            # someone will put something private in a query string. We log our own lines instead.
            return

        def log_error(self, fmt: str, *args: object) -> None:
            return

        # -- routing -------------------------------------------------------
        def do_GET(self) -> None:  # noqa: N802 - http.server naming
            path = self.path.split("?", 1)[0]
            if path == "/health":
                self._send_json(200, {"ok": True, "engine": engine.name})
            else:
                self._send_json(404, {"error": "not found"})

        def do_POST(self) -> None:  # noqa: N802 - http.server naming
            path = self.path.split("?", 1)[0]
            rid = uuid.uuid4().hex[:12]
            if path != "/parse":
                # Drain nothing; just refuse. Keep-alive stays safe because we never promise more.
                self.close_connection = True
                self._send_json(404, {"error": "not found"})
                return
            try:
                self._parse(rid)
            except _BadRequest as bad:
                self.close_connection = True
                self._error(bad.status, bad.reason, rid)
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as exc:  # noqa: BLE001 - a bug is still a clean 500, no content
                self.close_connection = True
                log("parse_crashed", id=rid, kind=type(exc).__name__)
                self._error(500, "internal", rid)

        # -- the parse flow ------------------------------------------------
        def _parse(self, rid: str) -> None:
            # 1. token first: an unauthenticated caller learns nothing else.
            got = self.headers.get("x-internal-token", "")
            if not hmac.compare_digest(got.encode("utf-8", "replace"), expected):
                raise _BadRequest(401, "unauthorized")

            # 2. length is mandatory (411) and capped (413).
            length_raw = self.headers.get("content-length")
            if length_raw is None or length_raw.strip() == "":
                raise _BadRequest(411, "length required")
            length = _safe_int(length_raw, -1)
            if length < 0:
                raise _BadRequest(411, "length required")
            if length > max_bytes:
                raise _BadRequest(413, "too large")
            if length == 0:
                raise _BadRequest(415, "unsupported type")

            try:
                body = self._read_body(length)
            except (socket.timeout, TimeoutError):
                raise _BadRequest(408, "timeout") from None

            # 3. type: the name is only a hint, magic bytes decide (PDF in particular).
            name = self.headers.get("x-file-name", "")
            try:
                decoded_name = unquote(name, errors="strict") if name else ""
            except UnicodeDecodeError:
                raise _BadRequest(400, "bad file name") from None
            suffix = detect_suffix(body[:512], decoded_name)
            if suffix is None:
                raise _BadRequest(415, "unsupported type")

            # 4. temp dir per request, deleted afterwards; random name only, never the client's.
            tmpdir = tempfile.mkdtemp(prefix="docparser-")
            try:
                try:
                    path = os.path.join(tmpdir, "upload" + suffix)
                    with open(path, "wb") as fh:
                        fh.write(body)
                    doc, error = self._run_engine(path, suffix)
                finally:
                    _rmtree(tmpdir)  # success, failure, timeout and bugs all leave nothing behind
            except OSError:
                # Could not write the upload (disk full, permissions): not the document's fault.
                raise _BadRequest(500, "internal") from None
            # One log line per document parse, written after the temp dir is gone, so a test that
            # reads stderr right after the response sees the whole outcome.
            log("parse_started", id=rid, bytes=len(body), type=suffix)

            if error == "timeout":
                self._error(504, "parse timeout", rid)
                return
            if error == "unavailable":
                self._error(503, "engine unavailable", rid)
                return
            if error == "failed":
                self._error(422, "parse failed", rid)
                return
            if error == "busy":
                self._error(503, "busy", rid)
                return
            if doc is None:
                # A late result from an engine that timed out (its thread is still running) must
                # not be answered: the caller already has its 504 and the temp file is gone.
                self._error(504, "parse timeout", rid)
                return

            payload = {
                "text": doc.text,
                "tables": [_table_json(t) for t in doc.tables],
                "pages": doc.pages,
                "title": doc.title,
            }
            self._send_json(200, payload)
            log("parse_ok", id=rid, bytes=len(body), pages=doc.pages, tables=len(doc.tables))

        def _read_body(self, length: int) -> bytes:
            chunked = "chunked" in (self.headers.get("transfer-encoding", "") or "").lower()
            if chunked:
                raise _BadRequest(411, "length required")
            body = self.rfile.read(length)
            if len(body) != length:
                raise _BadRequest(400, "truncated body")
            return body

        def _run_engine(self, path: str, suffix: str) -> tuple[ParsedDoc | None, str | None]:
            """Run the engine in a worker thread so we can honour `timeout` with a 504.

            The thread cannot be killed; it is a daemon, and it only holds a path inside the
            temp dir (which the caller deletes). A late result is dropped on the floor.
            The concurrency slot is acquired before the thread starts and released when the
            thread really ends -- also after a 504 -- so the cap counts real work only.
            """
            if not slots.acquire(blocking=False):
                log("parse_busy", limit=max_concurrent)
                return None, "busy"
            with slots_lock:
                slots_state["busy"] += 1
            box: dict[str, object] = {}

            def work() -> None:
                try:
                    try:
                        box["doc"] = engine.parse(path, suffix)
                    except EngineUnavailable:
                        box["error"] = "unavailable"
                    except EngineError:
                        box["error"] = "failed"
                    except BaseException:  # noqa: BLE001 - never let a thread die silently
                        box["error"] = "failed"
                    finally:
                        box["done"] = True
                finally:
                    # Released only here: the request may already have answered 504 while the
                    # engine thread kept running, and that thread still occupies its slot.
                    with slots_lock:
                        slots_state["busy"] -= 1
                    slots.release()

            t = threading.Thread(target=work, name="doc-parser-engine", daemon=True)
            t.start()
            t.join(timeout)
            if not box.get("done"):
                return None, "timeout"
            if box.get("error"):
                return None, str(box["error"])
            doc = box.get("doc")
            if not isinstance(doc, ParsedDoc):
                return None, "failed"
            return doc, None

    return Handler


def _table_json(table: ParsedTable) -> dict:
    """ParsedTable -> JSON; `page` is omitted when the parser did not know it (types.ts: page?)."""
    out: dict = {"headers": list(table.headers), "rows": [list(r) for r in table.rows]}
    if table.page is not None:
        out["page"] = table.page
    return out


def _rmtree(path: str) -> None:
    import shutil

    try:
        shutil.rmtree(path, ignore_errors=True)
    except Exception:  # noqa: BLE001
        pass


def make_server(engine: Engine, token: str, host: str = DEFAULT_HOST,
                port: int = DEFAULT_PORT, max_bytes: int = DEFAULT_MAX_BYTES,
                timeout: float = DEFAULT_TIMEOUT, read_timeout: float = DEFAULT_READ_TIMEOUT,
                max_concurrent: int | None = None) -> ThreadingHTTPServer:
    """A ThreadingHTTPServer bound and ready; port 0 picks a free port (tests).

    `max_concurrent=None` (the default) takes env MAX_CONCURRENT, else DEFAULT_MAX_CONCURRENT=2.
    """
    handler = make_handler(engine, token, max_bytes=max_bytes, timeout=timeout,
                           read_timeout=read_timeout, max_concurrent=max_concurrent)

    class Server(ThreadingHTTPServer):
        daemon_threads = True

        def handle_error(self, request: object, client_address: object) -> None:
            # socketserver prints a full traceback (with Python paths) by default. A client that
            # drops the connection is routine; anything else is logged as a type name only.
            exc = sys.exc_info()[1]
            if isinstance(exc, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
                return
            log("connection_error", kind=type(exc).__name__ if exc else None)

    httpd = Server((host, port), handler)
    return httpd


def free_port(host: str = DEFAULT_HOST) -> int:
    """Ask the OS for a free loopback port (used by tests)."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind((host, 0))
        return int(s.getsockname()[1])


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if "--fake" in argv:
        if fake_allowed():
            engine: Engine = FakeEngine()  # type: ignore[assignment]
        else:
            # --fake without DOC_PARSER_ALLOW_FAKE=1 must not serve fabricated parses.
            log("engine_refused", reason="fake_not_allowed")
            sys.stderr.write(
                "doc-parser: --fake needs DOC_PARSER_ALLOW_FAKE=1; refusing to start\n")
            return 2
    else:
        engine = build_engine()

    token = os.environ.get("INTERNAL_TOKEN", "")
    if not token:
        log("refused_to_start", reason="INTERNAL_TOKEN missing")
        sys.stderr.write("doc-parser: INTERNAL_TOKEN must be set; refusing to start\n")
        return 2  # refuse to start without the shared secret (never run with auth off)

    host = os.environ.get("HOST") or DEFAULT_HOST
    port = _safe_int(os.environ.get("PORT"), DEFAULT_PORT)
    if port <= 0 or port > 65535:
        port = DEFAULT_PORT
    max_bytes = _safe_int(os.environ.get("MAX_BYTES"), DEFAULT_MAX_BYTES)
    timeout = float(_safe_int(os.environ.get("PARSE_TIMEOUT"), int(DEFAULT_TIMEOUT)))
    read_timeout = float(_safe_int(os.environ.get("READ_TIMEOUT"), int(DEFAULT_READ_TIMEOUT)))
    max_concurrent = _safe_int(os.environ.get("MAX_CONCURRENT"), DEFAULT_MAX_CONCURRENT)

    httpd = make_server(engine, token, host=host, port=port, max_bytes=max_bytes, timeout=timeout,
                        read_timeout=read_timeout, max_concurrent=max_concurrent)
    log("listening", host=host, port=httpd.server_address[1], engine=engine.name)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
