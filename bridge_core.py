from __future__ import annotations

import base64
import json
import os
import secrets
import shutil
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

VERSION = "1.2.0"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 18765
BASE_DIR = Path(__file__).resolve().parent
JOBS_DIR = BASE_DIR / "jobs"
TOKEN_FILE = BASE_DIR / ".bridge_token"

VALID_MODES = ("text", "image", "deep_research", "fetch")
ACTIVE_STATUSES = ("claimed", "running")
TERMINAL_STATUSES = ("succeeded", "failed", "blocked_user_action", "cancelled", "timeout")

DEFAULT_TIMEOUTS = {
    "text": 180,
    "image": 240,
    "deep_research": 900,
    "fetch": 60,
}

ALLOWED_IMAGE_MIME = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
}

ALLOWED_ATTACHMENT_EXTS = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}

MAX_ATTACHMENTS = 10
MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024  # 20 MB per attachment
MAX_STAGED_BYTES = 256 * 1024 * 1024


def _image_extension(raw: bytes) -> str | None:
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if raw.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if raw.startswith((b"GIF87a", b"GIF89a")):
        return ".gif"
    if raw.startswith(b"RIFF") and raw[8:12] == b"WEBP":
        return ".webp"
    return None


def _sanitize_stem(stem: str) -> str:
    cleaned = "".join(ch if (ch.isalnum() or ch in ("-", "_")) else "_" for ch in stem).strip("_")
    return (cleaned or "ref")[:60]


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def new_job_id() -> str:
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    return f"{stamp}_{secrets.token_hex(3)}"


def get_server_url(host: str | None = None, port: int | None = None) -> str:
    env_url = os.environ.get("GEMINI_BRIDGE_URL", "").strip()
    if env_url and host is None and port is None:
        return env_url.rstrip("/")
    resolved_host = host or os.environ.get("GEMINI_BRIDGE_HOST", DEFAULT_HOST)
    resolved_port = port or int(os.environ.get("GEMINI_BRIDGE_PORT", str(DEFAULT_PORT)))
    return f"http://{resolved_host}:{resolved_port}"


def ensure_token(token_file: Path = TOKEN_FILE) -> str:
    env_token = os.environ.get("GEMINI_BRIDGE_TOKEN", "").strip()
    if env_token:
        return env_token
    if token_file.exists():
        existing = token_file.read_text(encoding="utf-8").strip()
        if existing:
            return existing
    token = secrets.token_urlsafe(32)
    token_file.parent.mkdir(parents=True, exist_ok=True)
    token_file.write_text(token + "\n", encoding="utf-8")
    return token


def load_token(token_file: Path = TOKEN_FILE) -> str:
    env_token = os.environ.get("GEMINI_BRIDGE_TOKEN", "").strip()
    if env_token:
        return env_token
    if token_file.exists():
        existing = token_file.read_text(encoding="utf-8").strip()
        if existing:
            return existing
    raise FileNotFoundError(
        f"Bridge token file not found: {token_file}. Start bridge_server.py first or set GEMINI_BRIDGE_TOKEN."
    )


def _atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


class JobStore:
    """Thread-safe serial FIFO job queue with disk persistence and watchdog."""

    def __init__(
        self,
        jobs_dir: Path = JOBS_DIR,
        claimed_stale_sec: float = 35.0,
        running_stale_sec: float = 75.0,
    ) -> None:
        self.jobs_dir = Path(jobs_dir).resolve()
        self.jobs_dir.mkdir(parents=True, exist_ok=True)
        self.claimed_stale_sec = float(claimed_stale_sec)
        self.running_stale_sec = float(running_stale_sec)

        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._jobs: dict[str, dict[str, Any]] = {}
        self._runtime: dict[str, dict[str, float]] = {}
        self._staged: dict[str, dict[int, Any]] = {}

        self._worker_last_seen: float = 0.0
        self._worker_id: str | None = None
        self._worker_status: str = "disconnected"

        self._load_existing_jobs()

    def _load_existing_jobs(self) -> None:
        for meta_path in sorted(self.jobs_dir.glob("*/meta.json")):
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            except Exception:
                continue
            job_id = meta.get("job_id")
            if not job_id:
                continue
            if meta.get("status") in ACTIVE_STATUSES:
                meta["status"] = "failed"
                meta["error"] = "Bridge server restarted while job was in progress."
                meta["completed_at"] = utc_now_iso()
                _atomic_write_json(meta_path, meta)
            self._jobs[job_id] = meta

    def _job_dir(self, job_id: str) -> Path:
        return self.jobs_dir / job_id

    def _persist_locked(self, job: dict[str, Any]) -> None:
        job_dir = self._job_dir(job["job_id"])
        _atomic_write_json(job_dir / "meta.json", job)

    def touch_worker(self, worker_id: str | None, status: str = "idle") -> None:
        with self._lock:
            self._worker_last_seen = time.monotonic()
            if worker_id:
                self._worker_id = worker_id
            self._worker_status = status

    def worker_info(self) -> dict[str, Any]:
        with self._lock:
            self._reap_stale_locked()
            now = time.monotonic()
            if self._worker_last_seen <= 0:
                return {
                    "connected": False,
                    "worker_id": None,
                    "status": "disconnected",
                    "last_seen_ago_sec": None,
                }
            ago = round(now - self._worker_last_seen, 1)
            connected = ago < 45.0
            return {
                "connected": connected,
                "worker_id": self._worker_id,
                "status": self._worker_status if connected else "disconnected",
                "last_seen_ago_sec": ago,
            }

    def queue_summary(self) -> dict[str, int]:
        with self._lock:
            self._reap_stale_locked()
            queued = sum(1 for j in self._jobs.values() if j["status"] == "queued")
            active = sum(1 for j in self._jobs.values() if j["status"] in ACTIVE_STATUSES)
            return {"queued": queued, "active": active, "total": len(self._jobs)}

    def _release_locked(self, job_id: str) -> None:
        self._runtime.pop(job_id, None)
        for stream in self._staged.pop(job_id, {}).values():
            stream.close()

    def close(self) -> None:
        with self._lock:
            for job_id in list(self._staged):
                self._release_locked(job_id)

    def _reap_stale_locked(self) -> None:
        now = time.monotonic()
        changed = False
        for job_id, job in self._jobs.items():
            status = job["status"]
            if status not in ACTIVE_STATUSES:
                continue
            rt = self._runtime.get(job_id)
            if not rt:
                continue
            claimed_mono = rt.get("claimed_mono", now)
            hb_mono = rt.get("last_hb_mono", claimed_mono)
            timeout_sec = float(job.get("timeout_sec") or DEFAULT_TIMEOUTS.get(job["mode"], 180))

            reason: str | None = None
            if (now - claimed_mono) > timeout_sec:
                reason = f"Job timed out after {int(timeout_sec)}s."
            elif status == "claimed" and (now - claimed_mono) > self.claimed_stale_sec:
                reason = f"Worker claimed job but did not start within {int(self.claimed_stale_sec)}s."
            elif status == "running" and (now - hb_mono) > self.running_stale_sec:
                reason = f"Worker heartbeat lost for >{int(self.running_stale_sec)}s."

            if reason:
                job["status"] = "timeout"
                job["progress"] = "timeout"
                self._release_locked(job_id)
                job["error"] = reason
                job["completed_at"] = utc_now_iso()
                self._persist_locked(job)
                changed = True
        if changed:
            self._cond.notify_all()

    def _prepare_attachments(
        self, attachments: list[str | dict[str, Any]] | None
    ) -> list[dict[str, Any]]:
        if not attachments:
            return []
        if not isinstance(attachments, list):
            raise ValueError("attachments must be a list of file paths or attachment objects")
        if len(attachments) > MAX_ATTACHMENTS:
            raise ValueError(f"Too many attachments ({len(attachments)}); maximum is {MAX_ATTACHMENTS}")

        prepared: list[dict[str, Any]] = []
        for idx, item in enumerate(attachments, start=1):
            if isinstance(item, (str, Path)):
                item_obj: dict[str, Any] = {"path": str(item)}
            elif isinstance(item, dict):
                item_obj = item
            else:
                raise ValueError(f"Attachment #{idx} must be a path string or object")

            if item_obj.get("data_base64"):
                b64 = str(item_obj["data_base64"])
                if "," in b64 and b64.startswith("data:"):
                    b64 = b64.split(",", 1)[1]
                try:
                    raw = base64.b64decode(b64, validate=True)
                except Exception as exc:
                    raise ValueError(f"Attachment #{idx} has invalid base64 data: {exc}") from exc
                if not raw:
                    raise ValueError(f"Attachment #{idx} is empty")
                if len(raw) > MAX_ATTACHMENT_BYTES:
                    raise ValueError(f"Attachment #{idx} exceeds {MAX_ATTACHMENT_BYTES} bytes limit")
                mime = (item_obj.get("mime_type") or "image/png").split(";")[0].strip().lower()
                if mime not in ALLOWED_IMAGE_MIME:
                    raise ValueError(f"Attachment #{idx} has unsupported mime_type: {mime!r}")
                ext = ALLOWED_IMAGE_MIME[mime]
                orig_name = Path(str(item_obj.get("filename") or f"attachment_{idx}{ext}")).name
                safe_name = f"{idx:02d}_{_sanitize_stem(Path(orig_name).stem)}{ext}"
                prepared.append(
                    {
                        "filename": safe_name,
                        "original_name": orig_name,
                        "mime_type": "image/jpeg" if mime == "image/jpg" else mime,
                        "raw": raw,
                    }
                )
            else:
                raw_path = item_obj.get("path")
                if not raw_path:
                    raise ValueError(f"Attachment #{idx} must specify 'path' or 'data_base64'")
                src = Path(str(raw_path)).expanduser().resolve()
                if not src.exists() or not src.is_file():
                    raise ValueError(f"Attachment file not found: {src}")
                ext = src.suffix.lower()
                if ext not in ALLOWED_ATTACHMENT_EXTS:
                    raise ValueError(
                        f"Unsupported attachment type {ext!r} for {src.name}; "
                        f"supported: {', '.join(sorted(ALLOWED_ATTACHMENT_EXTS))}"
                    )
                size = src.stat().st_size
                if size <= 0:
                    raise ValueError(f"Attachment file is empty: {src}")
                if size > MAX_ATTACHMENT_BYTES:
                    raise ValueError(
                        f"Attachment {src.name} ({size} bytes) exceeds {MAX_ATTACHMENT_BYTES} bytes limit"
                    )
                safe_name = f"{idx:02d}_{_sanitize_stem(src.stem)}{ext}"
                prepared.append(
                    {
                        "filename": safe_name,
                        "original_name": src.name,
                        "mime_type": ALLOWED_ATTACHMENT_EXTS[ext],
                        "src_path": src,
                    }
                )
        return prepared

    def create_job(
        self,
        prompt: str,
        mode: str = "text",
        model_tier: str | None = None,
        conversation_url: str | None = None,
        output_dir: str | None = None,
        timeout_sec: int | None = None,
        metadata: dict[str, Any] | None = None,
        attachments: list[str | dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        if mode not in VALID_MODES:
            raise ValueError(f"mode must be one of {VALID_MODES}, got {mode!r}")
        if mode == "fetch":
            if not conversation_url or not conversation_url.strip():
                raise ValueError("conversation_url is required when mode='fetch'")
            prompt = prompt or f"[fetch-only] {conversation_url}"
        elif not prompt or not prompt.strip():
            raise ValueError("prompt must not be empty")

        resolved_timeout = int(timeout_sec) if timeout_sec is not None else DEFAULT_TIMEOUTS[mode]
        if resolved_timeout <= 0:
            raise ValueError("timeout_sec must be > 0")

        prepared_attachments = self._prepare_attachments(attachments)

        resolved_output_dir: str | None = None
        if output_dir:
            out_path = Path(output_dir).expanduser().resolve()
            resolved_output_dir = str(out_path)

        with self._lock:
            self._reap_stale_locked()
            job_id = new_job_id()
            while job_id in self._jobs:
                job_id = new_job_id()

            job_dir = self._job_dir(job_id)
            job_dir.mkdir(parents=True, exist_ok=True)
            prompt_path = job_dir / "prompt.md"
            prompt_path.write_text(prompt, encoding="utf-8")

            saved_attachments: list[dict[str, Any]] = []
            if prepared_attachments:
                att_dir = job_dir / "attachments"
                att_dir.mkdir(parents=True, exist_ok=True)
                for att in prepared_attachments:
                    dst = att_dir / att["filename"]
                    if "raw" in att:
                        dst.write_bytes(att["raw"])
                        byte_len = len(att["raw"])
                    else:
                        shutil.copy2(att["src_path"], dst)
                        byte_len = dst.stat().st_size
                    saved_attachments.append(
                        {
                            "filename": att["filename"],
                            "original_name": att["original_name"],
                            "path": str(dst),
                            "mime_type": att["mime_type"],
                            "bytes": byte_len,
                        }
                    )

            job: dict[str, Any] = {
                "job_id": job_id,
                "status": "queued",
                "mode": mode,
                "model_tier": model_tier or None,
                "actual_model_tier": None,
                "conversation_url": conversation_url or None,
                "requested_conversation_url": conversation_url or None,
                "timeout_sec": resolved_timeout,
                "created_at": utc_now_iso(),
                "claimed_at": None,
                "started_at": None,
                "completed_at": None,
                "progress": "queued",
                "worker_id": None,
                "job_dir": str(job_dir),
                "prompt_path": str(prompt_path),
                "result_path": None,
                "result_chars": 0,
                "attachments": saved_attachments,
                "images": [],
                "output_dir": resolved_output_dir,
                "exported_dir": None,
                "export_status": "not_started" if resolved_output_dir else "not_requested",
                "export_error": None,
                "warnings": [],
                "error": None,
                "diagnostics": None,
                "metadata": metadata or {},
            }
            self._jobs[job_id] = job
            self._persist_locked(job)
            self._cond.notify_all()
            return dict(job)

    def get_attachment(self, job_id: str, filename: str) -> tuple[bytes, str] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return None
            for att in job.get("attachments") or []:
                if att.get("filename") == filename:
                    att_path = Path(att["path"])
                    if att_path.exists() and att_path.is_file():
                        return att_path.read_bytes(), att.get("mime_type") or "application/octet-stream"
            return None

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            self._reap_stale_locked()
            job = self._jobs.get(job_id)
            return dict(job) if job else None

    def list_jobs(self, limit: int = 20) -> list[dict[str, Any]]:
        with self._lock:
            self._reap_stale_locked()
            ordered = sorted(
                self._jobs.values(),
                key=lambda j: j.get("created_at", ""),
                reverse=True,
            )
            return [dict(j) for j in ordered[: max(1, min(limit, 200))]]

    def wait_for_job(self, job_id: str, wait_sec: float = 20.0) -> dict[str, Any] | None:
        deadline = time.monotonic() + max(0.0, float(wait_sec))
        with self._lock:
            while True:
                self._reap_stale_locked()
                job = self._jobs.get(job_id)
                if not job:
                    return None
                if job["status"] in TERMINAL_STATUSES:
                    return dict(job)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return dict(job)
                self._cond.wait(timeout=min(remaining, 1.0))

    def claim_next_job(self, worker_id: str, wait_sec: float = 20.0) -> dict[str, Any] | None:
        deadline = time.monotonic() + max(0.0, min(float(wait_sec), 30.0))
        with self._lock:
            self._worker_last_seen = time.monotonic()
            self._worker_id = worker_id or "chrome-ext"
            self._worker_status = "idle"

            while True:
                self._reap_stale_locked()
                has_active = any(j["status"] in ACTIVE_STATUSES for j in self._jobs.values())
                if not has_active:
                    queued = [j for j in self._jobs.values() if j["status"] == "queued"]
                    if queued:
                        queued.sort(key=lambda j: j.get("created_at", ""))
                        job = queued[0]
                        now_mono = time.monotonic()
                        job["status"] = "claimed"
                        job["claimed_at"] = utc_now_iso()
                        job["worker_id"] = self._worker_id
                        job["progress"] = "claimed_by_extension"
                        self._runtime[job["job_id"]] = {
                            "claimed_mono": now_mono,
                            "last_hb_mono": now_mono,
                        }
                        self._worker_status = "busy"
                        self._persist_locked(job)
                        self._cond.notify_all()

                        payload = dict(job)
                        prompt_path = Path(job["prompt_path"])
                        payload["prompt"] = (
                            prompt_path.read_text(encoding="utf-8") if prompt_path.exists() else ""
                        )
                        payload["attachments"] = [
                            {
                                "filename": att["filename"],
                                "original_name": att.get("original_name") or att["filename"],
                                "mime_type": att["mime_type"],
                                "bytes": att["bytes"],
                                "download_url": (
                                    f"/api/worker/jobs/{urllib.parse.quote(job['job_id'])}"
                                    f"/attachments/{urllib.parse.quote(att['filename'])}"
                                ),
                            }
                            for att in (job.get("attachments") or [])
                        ]
                        return payload

                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self._worker_last_seen = time.monotonic()
                    return None
                self._cond.wait(timeout=min(remaining, 1.0))
                self._worker_last_seen = time.monotonic()

    def requeue_job(self, job_id: str) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job or job["status"] != "claimed":
                return
            job["status"] = "queued"
            self._worker_status = "idle"
            job["claimed_at"] = None
            job["worker_id"] = None
            job["progress"] = "queued"
            self._runtime.pop(job_id, None)
            self._persist_locked(job)
            self._cond.notify_all()

    def heartbeat_job(
        self,
        job_id: str,
        worker_id: str | None = None,
        progress: str | None = None,
        conversation_url: str | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            self._reap_stale_locked()
            self._worker_last_seen = time.monotonic()
            if worker_id:
                self._worker_id = worker_id

            job = self._jobs.get(job_id)
            if not job:
                raise KeyError(f"Unknown job_id: {job_id}")

            if job["status"] not in ACTIVE_STATUSES:
                return {
                    "ok": True,
                    "job_id": job_id,
                    "status": job["status"],
                    "should_cancel": True,
                }

            now_mono = time.monotonic()
            if job["status"] == "claimed":
                job["status"] = "running"
                job["started_at"] = utc_now_iso()
            rt = self._runtime.setdefault(
                job_id, {"claimed_mono": now_mono, "last_hb_mono": now_mono}
            )
            rt["last_hb_mono"] = now_mono
            self._worker_status = "busy"

            if progress:
                job["progress"] = progress
            if conversation_url:
                job["conversation_url"] = conversation_url

            self._persist_locked(job)
            self._cond.notify_all()
            return {
                "ok": True,
                "job_id": job_id,
                "status": job["status"],
                "should_cancel": False,
            }

    def stage_image(self, job_id: str, index: int, offset: int, data: str) -> int:
        """Accept retryable slices of oversized completions. No published files yet."""
        if not isinstance(index, int) or not 0 <= index < 256 or not isinstance(offset, int) or offset < 0:
            raise ValueError("Invalid image index or offset")
        if not isinstance(data, str) or not data:
            raise ValueError("Missing image data")
        raw = base64.b64decode(data, validate=True)
        with self._lock:
            self._reap_stale_locked()
            if self._jobs[job_id]["status"] != "running":
                raise ValueError("Job is no longer running")
            parts = self._staged.setdefault(job_id, {})
            if index not in parts:
                parts[index] = tempfile.TemporaryFile(dir=self.jobs_dir)
            stream = parts[index]
            if offset > stream.seek(0, os.SEEK_END):
                raise ValueError("Missing previous image part")
            total = sum(s.seek(0, os.SEEK_END) for i, s in parts.items() if i != index)
            if total + offset + len(raw) > MAX_STAGED_BYTES:
                raise ValueError("Staged image limit exceeded")
            stream.seek(offset)
            stream.write(raw)
            stream.truncate()
            return stream.tell()

    def complete_job(
        self,
        job_id: str,
        status: str,
        result_markdown: str = "",
        images: list[dict[str, Any]] | None = None,
        conversation_url: str | None = None,
        actual_model_tier: str | None = None,
        warnings: list[str] | None = None,
        error: str | None = None,
        diagnostics: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if status not in TERMINAL_STATUSES:
            raise ValueError(f"Invalid terminal status: {status!r}")

        with self._lock:
            self._reap_stale_locked()
            job = self._jobs.get(job_id)
            if not job:
                raise KeyError(f"Unknown job_id: {job_id}")
            if job["status"] in TERMINAL_STATUSES:
                return dict(job)
            if job["status"] not in ACTIVE_STATUSES:
                raise ValueError("Job has not been claimed")
            self._worker_last_seen = time.monotonic()
            self._worker_status = "idle"
            job = dict(job)

            job_dir = self._job_dir(job_id)
            job_dir.mkdir(parents=True, exist_ok=True)

            warnings = list(warnings or [])
            saved_images: list[dict[str, Any]] = []
            if images:
                img_dir = job_dir / "images"
                img_dir.mkdir(parents=True, exist_ok=True)
                for idx, item in enumerate(images, start=1):
                    b64 = item.get("data_base64") or ""
                    mime = (item.get("mime_type") or "image/png").split(";")[0].strip().lower()
                    ext = ALLOWED_IMAGE_MIME.get(mime)
                    if "," in b64 and b64.startswith("data:"):
                        b64 = b64.split(",", 1)[1]
                    try:
                        if "staged_bytes" in item:
                            stream = self._staged[job_id][idx - 1]
                            stream.seek(0)
                            raw = stream.read()
                            if len(raw) != item["staged_bytes"]:
                                raise ValueError("Incomplete image")
                        else:
                            raw = base64.b64decode(b64, validate=True)
                        if not ext or _image_extension(raw) != ext:
                            raise ValueError("Invalid image signature")
                    except (KeyError, ValueError):
                        warnings.append(f"Image {idx} is invalid or incomplete and was not saved.")
                        continue
                    filename = f"img_{idx:02d}{ext}"
                    img_path = img_dir / filename
                    img_path.write_bytes(raw)
                    saved_images.append(
                        {
                            "filename": filename,
                            "path": str(img_path),
                            "mime_type": mime if mime in ALLOWED_IMAGE_MIME else "image/png",
                            "bytes": len(raw),
                            "source_url": item.get("source_url"),
                        }
                    )

            result_path = job_dir / "result.md"
            result_text = result_markdown or ""
            if status == "succeeded":
                if job["mode"] == "image" and not saved_images:
                    status, error = "failed", "No valid generated image was saved."
                elif not result_text.strip() and (job["mode"] in ("text", "deep_research") or not saved_images):
                    status, error = "failed", "No usable response was saved."
            result_path.write_text(result_text, encoding="utf-8")

            job["status"] = status
            job["completed_at"] = utc_now_iso()
            job["progress"] = status
            job["result_path"] = str(result_path)
            job["result_chars"] = len(result_text)
            if saved_images:
                job["images"] = saved_images
            if conversation_url:
                job["conversation_url"] = conversation_url
            if actual_model_tier:
                job["actual_model_tier"] = actual_model_tier
            if warnings:
                job["warnings"] = list(warnings)
            if error:
                job["error"] = error
            if diagnostics:
                job["diagnostics"] = diagnostics

            self._persist_locked(job)
            self._jobs[job_id] = job
            self._release_locked(job_id)
            self._cond.notify_all()
            if job.get("output_dir") and status == "succeeded":
                return self.export_job(job_id)
            return dict(job)

    def export_job(self, job_id: str, output_dir: str | None = None) -> dict[str, Any]:
        with self._lock:
            job = dict(self._jobs[job_id])
            if job["status"] != "succeeded":
                raise ValueError("Only a successful job can be exported")
            if output_dir:
                job["output_dir"] = str(Path(output_dir).expanduser().resolve())
            if not job.get("output_dir"):
                raise ValueError("Specify an output directory")
            job.update(export_status="succeeded", exported_dir=job["output_dir"], export_error=None)
            try:
                self._export_to_output_dir(self._job_dir(job_id), job)
            except (OSError, ValueError, shutil.Error) as exc:
                job.update(export_status="failed", exported_dir=None, export_error=str(exc))
            self._persist_locked(job)
            self._jobs[job_id] = job
            return dict(job)

    def _export_to_output_dir(self, job_dir: Path, job: dict[str, Any]) -> None:
        target_dir = Path(job["output_dir"])
        target_dir.mkdir(parents=True, exist_ok=True)
        for name in ("prompt.md", "result.md"):
            src = job_dir / name
            if src.exists():
                shutil.copy2(src, target_dir / name)
        for sub_name in ("images", "attachments"):
            src_sub = job_dir / sub_name
            if src_sub.exists():
                dst_sub = target_dir / sub_name
                dst_sub.mkdir(parents=True, exist_ok=True)
                for item in src_sub.iterdir():
                    if item.is_file():
                        shutil.copy2(item, dst_sub / item.name)
        _atomic_write_json(target_dir / "meta.json", job)

    def cancel_job(self, job_id: str, reason: str | None = None) -> dict[str, Any]:
        with self._lock:
            self._reap_stale_locked()
            job = self._jobs.get(job_id)
            if not job:
                raise KeyError(f"Unknown job_id: {job_id}")
            if job["status"] in TERMINAL_STATUSES:
                return dict(job)
            job["status"] = "cancelled"
            self._release_locked(job_id)
            job["progress"] = "cancelled"
            job["error"] = reason or "Cancelled by user."
            job["completed_at"] = utc_now_iso()
            self._persist_locked(job)
            self._cond.notify_all()
            return dict(job)


class BridgeClientError(RuntimeError):
    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


class BridgeClient:
    """Zero-dependency HTTP client for talking to local bridge_server.py."""

    def __init__(
        self,
        base_url: str | None = None,
        token: str | None = None,
        token_file: Path = TOKEN_FILE,
    ) -> None:
        self.base_url = (base_url or get_server_url()).rstrip("/")
        self._token = token
        self._token_file = token_file

    @property
    def token(self) -> str:
        if self._token is None:
            self._token = load_token(self._token_file)
        return self._token

    def _request(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        auth: bool = True,
        timeout: float = 35.0,
    ) -> dict[str, Any]:
        url = f"{self.base_url}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json; charset=utf-8"
        if auth:
            headers["Authorization"] = f"Bearer {self.token}"

        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        # Always bypass system/env HTTP proxies for local 127.0.0.1 bridge calls
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(detail)
                msg = parsed.get("error") or detail
            except Exception:
                msg = detail
            raise BridgeClientError(f"HTTP {exc.code}: {msg}", status_code=exc.code) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            reason = getattr(exc, "reason", exc)
            raise BridgeClientError(
                f"Cannot reach bridge server at {self.base_url}: {reason}"
            ) from exc

    def health(self) -> dict[str, Any]:
        return self._request("GET", "/api/health", auth=False, timeout=5.0)

    def submit_job(
        self,
        prompt: str,
        mode: str = "text",
        model_tier: str | None = None,
        conversation_url: str | None = None,
        output_dir: str | None = None,
        timeout_sec: int | None = None,
        metadata: dict[str, Any] | None = None,
        attachments: list[str | dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "prompt": prompt,
            "mode": mode,
        }
        if model_tier:
            payload["model_tier"] = model_tier
        if conversation_url:
            payload["conversation_url"] = conversation_url
        if output_dir:
            payload["output_dir"] = str(Path(output_dir).expanduser().resolve())
        if timeout_sec is not None:
            payload["timeout_sec"] = int(timeout_sec)
        if metadata:
            payload["metadata"] = metadata
        if attachments:
            resolved_att: list[Any] = []
            for item in attachments:
                if isinstance(item, (str, Path)):
                    resolved_att.append(str(Path(item).expanduser().resolve()))
                else:
                    resolved_att.append(item)
            payload["attachments"] = resolved_att
        return self._request("POST", "/api/jobs", body=payload, timeout=15.0)

    def get_job(self, job_id: str, wait_sec: float = 0.0) -> dict[str, Any]:
        q = f"?wait={wait_sec}" if wait_sec and wait_sec > 0 else ""
        return self._request(
            "GET",
            f"/api/jobs/{urllib.parse.quote(job_id)}{q}",
            timeout=max(10.0, float(wait_sec) + 10.0),
        )

    def wait_job(self, job_id: str, timeout_sec: float | None = None) -> dict[str, Any]:
        deadline = time.monotonic() + float(timeout_sec) if timeout_sec else None
        while True:
            chunk = 20.0
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return self.get_job(job_id, wait_sec=0)
                chunk = min(chunk, remaining)
            job = self.get_job(job_id, wait_sec=chunk)
            if job.get("status") in TERMINAL_STATUSES:
                return job

    def list_jobs(self, limit: int = 20) -> list[dict[str, Any]]:
        res = self._request("GET", f"/api/jobs?limit={int(limit)}", timeout=10.0)
        return res.get("jobs", [])

    def export_job(self, job_id: str, output_dir: str | None = None) -> dict[str, Any]:
        body = {"output_dir": str(Path(output_dir).expanduser().resolve())} if output_dir else {}
        return self._request("POST", f"/api/jobs/{urllib.parse.quote(job_id)}/export", body=body)

    def cancel_job(self, job_id: str, reason: str | None = None) -> dict[str, Any]:
        body = {"reason": reason} if reason else {}
        return self._request(
            "POST",
            f"/api/jobs/{urllib.parse.quote(job_id)}/cancel",
            body=body,
            timeout=10.0,
        )
