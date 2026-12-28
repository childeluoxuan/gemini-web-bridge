from __future__ import annotations

import argparse
import hmac
import json
import os
import secrets
import socket
import subprocess
import sys
import time
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from bridge_core import (
    DEFAULT_HOST,
    DEFAULT_PORT,
    JOBS_DIR,
    TOKEN_FILE,
    VERSION,
    JobStore,
    ensure_token,
)

MAX_BODY_BYTES = 50 * 1024 * 1024  # 50 MB for multi-image base64 payloads


class BridgeHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = os.name != "nt"
    store: JobStore
    token: str
    _lock_file = None

    def server_bind(self) -> None:
        if os.name == "nt":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def lock_directory(self, directory: Path) -> None:
        directory.mkdir(parents=True, exist_ok=True)
        self._lock_file = (directory / ".bridge.lock").open("a+b")
        self._lock_file.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(self._lock_file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self._lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise RuntimeError(f"Jobs directory already locked: {directory}") from exc

    def server_close(self) -> None:
        super().server_close()
        if hasattr(self, "store"):
            self.store.close()
        if self._lock_file:
            self._lock_file.close()
            self._lock_file = None


class BridgeRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: BridgeHTTPServer  # type: ignore[assignment]

    def address_string(self) -> str:
        return self.client_address[0]

    def log_message(self, format: str, *args: Any) -> None:
        # Compact stderr logs without leaking tokens; ignore broken/blocked console streams
        try:
            sys.stderr.write(f"[bridge] {self.address_string()} - {format % args}\n")
            sys.stderr.flush()
        except Exception:
            pass

    def _is_origin_allowed(self, origin: str | None) -> bool:
        if not origin:
            return True
        return origin.startswith("chrome-extension://")

    def _send_cors_headers(self) -> None:
        origin = self.headers.get("Origin")
        if origin and self._is_origin_allowed(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.close_connection = True
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _send_bytes(self, status: int, content_type: str, raw: bytes) -> None:
        self.close_connection = True
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _check_origin_and_auth(self, require_auth: bool = True) -> bool:
        origin = self.headers.get("Origin")
        if not self._is_origin_allowed(origin):
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Origin not allowed"})
            return False
        if not require_auth:
            return True
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Missing Bearer token"})
            return False
        provided = auth[7:].strip()
        if not hmac.compare_digest(provided, self.server.token):
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Invalid Bearer token"})
            return False
        return True

    def _read_json_body(self) -> dict[str, Any] | None:
        length_str = self.headers.get("Content-Length", "0")
        try:
            length = int(length_str)
        except ValueError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid Content-Length"})
            return None
        if length < 0 or length > MAX_BODY_BYTES:
            self._send_json(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                {"error": f"Request body exceeds limit ({MAX_BODY_BYTES} bytes)"},
            )
            return None
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": f"Invalid JSON: {exc}"})
            return None
        if not isinstance(data, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "JSON body must be an object"})
            return None
        return data

    def do_OPTIONS(self) -> None:
        origin = self.headers.get("Origin")
        if not self._is_origin_allowed(origin):
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Origin not allowed"})
            return
        self.send_response(HTTPStatus.NO_CONTENT)
        self._send_cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path.rstrip("/") or "/"
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/api/health":
            if not self._check_origin_and_auth(require_auth=False):
                return
            worker = self.server.store.worker_info()
            queue = self.server.store.queue_summary()
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "version": VERSION,
                    "worker_connected": worker["connected"],
                    "worker_status": worker["status"],
                    "queue_len": queue["queued"],
                    "active_jobs": queue["active"],
                },
            )
            return

        if not self._check_origin_and_auth(require_auth=True):
            return

        if path == "/api/jobs":
            limit = int(qs.get("limit", ["20"])[0])
            jobs = self.server.store.list_jobs(limit=limit)
            self._send_json(HTTPStatus.OK, {"jobs": jobs})
            return

        if path == "/api/worker/next":
            wait_sec = float(qs.get("wait", ["20"])[0])
            worker_id = qs.get("worker_id", ["chrome-ext"])[0]
            job = self.server.store.claim_next_job(worker_id=worker_id, wait_sec=wait_sec)
            try:
                self._send_json(HTTPStatus.OK, {"job": job})
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError):
                if job and job.get("job_id"):
                    self.server.store.requeue_job(job["job_id"])
            return

        if path.startswith("/api/worker/jobs/") and "/attachments/" in path:
            rest = path[len("/api/worker/jobs/") :]
            job_part, _, file_part = rest.partition("/attachments/")
            job_id = urllib.parse.unquote(job_part)
            filename = urllib.parse.unquote(file_part)
            if not job_id or not filename or "/" in filename or "\\" in filename:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid attachment path"})
                return
            att = self.server.store.get_attachment(job_id, filename)
            if not att:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Attachment not found: {filename}"})
                return
            raw_bytes, mime_type = att
            self._send_bytes(HTTPStatus.OK, mime_type, raw_bytes)
            return

        if path.startswith("/api/jobs/"):
            job_id = urllib.parse.unquote(path[len("/api/jobs/") :])
            if "/" in job_id:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
                return
            wait_sec = float(qs.get("wait", ["0"])[0])
            if wait_sec > 0:
                job = self.server.store.wait_for_job(job_id, wait_sec=min(wait_sec, 60.0))
            else:
                job = self.server.store.get_job(job_id)
            if not job:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Job not found: {job_id}"})
                return
            self._send_json(HTTPStatus.OK, job)
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    def do_POST(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path.rstrip("/") or "/"

        if not self._check_origin_and_auth(require_auth=True):
            return

        body = self._read_json_body()
        if body is None:
            return

        if path == "/api/jobs":
            try:
                job = self.server.store.create_job(
                    prompt=body.get("prompt", ""),
                    mode=body.get("mode", "text"),
                    model_tier=body.get("model_tier"),
                    conversation_url=body.get("conversation_url"),
                    output_dir=body.get("output_dir"),
                    timeout_sec=body.get("timeout_sec"),
                    metadata=body.get("metadata"),
                    attachments=body.get("attachments"),
                )
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
            self._send_json(HTTPStatus.CREATED, job)
            return

        if path.startswith("/api/jobs/") and path.endswith("/export"):
            job_id = urllib.parse.unquote(path[len("/api/jobs/") : -len("/export")])
            try:
                job = self.server.store.export_job(job_id, body.get("output_dir"))
            except KeyError:
                self._send_json(404, {"error": "Unknown job"})
                return
            except (ValueError, OSError) as exc:
                self._send_json(400, {"error": str(exc)})
                return
            self._send_json(200, job)
            return

        if path.startswith("/api/jobs/") and path.endswith("/cancel"):
            job_id = urllib.parse.unquote(path[len("/api/jobs/") : -len("/cancel")])
            try:
                job = self.server.store.cancel_job(job_id, reason=body.get("reason"))
            except KeyError as exc:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
                return
            self._send_json(HTTPStatus.OK, job)
            return

        if path.startswith("/api/worker/jobs/") and path.endswith("/requeue"):
            job_id = urllib.parse.unquote(path[len("/api/worker/jobs/") : -len("/requeue")])
            self.server.store.requeue_job(job_id)
            self._send_json(200, {"ok": True})
            return

        if path.startswith("/api/worker/jobs/") and path.endswith("/image-part"):
            job_id = urllib.parse.unquote(path[len("/api/worker/jobs/") : -len("/image-part")])
            try:
                offset = self.server.store.stage_image(
                    job_id, body.get("index"), body.get("offset"), body.get("data_base64")
                )
            except KeyError:
                self._send_json(404, {"error": "Unknown job"})
                return
            except (ValueError, OSError) as exc:
                self._send_json(400, {"error": str(exc)})
                return
            self._send_json(200, {"offset": offset})
            return

        if path.startswith("/api/worker/jobs/") and path.endswith("/heartbeat"):
            job_id = urllib.parse.unquote(path[len("/api/worker/jobs/") : -len("/heartbeat")])
            try:
                res = self.server.store.heartbeat_job(
                    job_id=job_id,
                    worker_id=body.get("worker_id"),
                    progress=body.get("progress"),
                    conversation_url=body.get("conversation_url"),
                )
            except KeyError as exc:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
                return
            self._send_json(HTTPStatus.OK, res)
            return

        if path.startswith("/api/worker/jobs/") and path.endswith("/complete"):
            job_id = urllib.parse.unquote(path[len("/api/worker/jobs/") : -len("/complete")])
            try:
                job = self.server.store.complete_job(
                    job_id=job_id,
                    status=body.get("status", "failed"),
                    result_markdown=body.get("result_markdown", ""),
                    images=body.get("images"),
                    conversation_url=body.get("conversation_url"),
                    actual_model_tier=body.get("actual_model_tier"),
                    warnings=body.get("warnings"),
                    error=body.get("error"),
                    diagnostics=body.get("diagnostics"),
                )
            except KeyError as exc:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
                return
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
            self._send_json(HTTPStatus.OK, job)
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})


def create_server(
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    jobs_dir: Path = JOBS_DIR,
    token_file: Path = TOKEN_FILE,
    claimed_stale_sec: float = 35.0,
    running_stale_sec: float = 75.0,
) -> BridgeHTTPServer:
    if host not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError(f"Refusing to bind non-loopback host: {host}")
    # Never run crash recovery until both the socket and the job directory are ours.
    server = BridgeHTTPServer((host, port), BridgeRequestHandler)
    try:
        server.lock_directory(jobs_dir)
        server.token = ensure_token(token_file)
        server.store = JobStore(jobs_dir, claimed_stale_sec, running_stale_sec)
        return server
    except BaseException:
        server.server_close()
        raise


def stop_instance(directory: Path) -> None:
    marker = directory / ".bridge.instance"
    if not marker.exists():
        print("No bridge instance registered in this jobs directory.")
        return
    instance = marker.read_text(encoding="ascii")
    (directory / ".bridge.stop").write_text(instance, encoding="ascii")
    for _ in range(60):
        try:
            if marker.read_text(encoding="ascii") != instance:
                break
        except FileNotFoundError:
            break
        time.sleep(0.1)
    else:
        raise SystemExit("Bridge did not acknowledge stop. No process was killed.")
    print("Bridge stopped.")


def start_background(args: argparse.Namespace, directory: Path) -> None:
    root = Path(__file__).resolve().parent
    log = root / "bridge_server.err.log"
    command = [
        sys.executable, str(Path(__file__).resolve()), "--host", args.host, "--port", str(args.port),
        "--jobs-dir", str(directory), "--token-file", str(Path(args.token_file).resolve()),
    ]
    # A daemon must not retain the calling shell's stdout/stderr capture handles.
    with log.open("ab") as err, (root / "bridge_server.out.log").open("ab") as out:
        proc = subprocess.Popen(
            command, stdin=subprocess.DEVNULL, stdout=out, stderr=err, close_fds=True,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            start_new_session=os.name != "nt",
        )
    marker = directory / ".bridge.instance"
    for _ in range(100):
        if proc.poll() is not None:
            raise SystemExit(f"Bridge failed to start. Check {log}")
        try:
            if marker.read_text(encoding="ascii").startswith(f"{proc.pid}-"):
                print(f"Gemini Web Bridge started (PID {proc.pid}) on http://{args.host}:{args.port}")
                return
        except FileNotFoundError:
            pass
        time.sleep(0.05)
    raise SystemExit(f"Startup of PID {proc.pid} not confirmed. Check {log} before retrying.")


def main() -> None:
    parser = argparse.ArgumentParser(description="Local Gemini Web Bridge HTTP Server")
    parser.add_argument("--version", action="version", version=f"gemini-web-bridge {VERSION}")
    parser.add_argument("--host", default=DEFAULT_HOST, help="Loopback bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="Listen port (default: 18765)")
    parser.add_argument("--jobs-dir", default=str(JOBS_DIR), help="Directory for persisted jobs")
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--stop", action="store_true", help="Stop only the instance owning this jobs directory")
    action.add_argument("--background", action="store_true", help="Run in a detached background process")
    parser.add_argument("--token-file", default=str(TOKEN_FILE), help="Path to local bearer token file")
    args = parser.parse_args()

    directory = Path(args.jobs_dir).resolve()
    if args.stop:
        stop_instance(directory)
        return
    if args.background:
        start_background(args, directory)
        return
    srv = create_server(
        host=args.host,
        port=args.port,
        jobs_dir=Path(args.jobs_dir),
        token_file=Path(args.token_file),
    )
    actual_port = srv.server_address[1]
    sys.stderr.write(
        f"[bridge] Gemini Web Bridge v{VERSION} listening on http://{args.host}:{actual_port}\n"
        f"[bridge] Jobs directory: {Path(args.jobs_dir).resolve()}\n"
        f"[bridge] Token file:     {Path(args.token_file).resolve()}\n"
    )
    marker = directory / ".bridge.instance"
    stop = directory / ".bridge.stop"
    instance = f"{os.getpid()}-{secrets.token_hex(16)}"
    try:
        marker.write_text(instance, encoding="ascii")
        srv.timeout = 0.25
        while True:
            if stop.exists() and stop.read_text(encoding="ascii") == instance:
                stop.unlink()
                break
            srv.handle_request()
    except KeyboardInterrupt:
        sys.stderr.write("[bridge] Shutting down...\n")
    finally:
        try:
            marker.unlink(missing_ok=True)
        finally:
            srv.server_close()


if __name__ == "__main__":
    main()
