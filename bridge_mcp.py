from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

from bridge_core import (
    TOKEN_FILE,
    VALID_MODES,
    VERSION,
    BridgeClient,
    BridgeClientError,
)

MAX_MCP_WAIT_SEC = 45.0

TOOLS: list[dict[str, Any]] = [
    {
        "name": "gemini_web_health",
        "description": "Check whether the local Gemini Web Bridge server and Chrome extension worker are online.",
        "inputSchema": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
    {
        "name": "gemini_web_submit",
        "description": (
            "Dispatch text, image, deep_research or fetch an existing Gemini conversation. "
            "Wait time per MCP call is capped at 45s to avoid tool timeouts; for long jobs, prefer wait_sec=0 "
            "or use the zero-token CLI background wait."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "prompt": {"type": "string", "description": "Required except for fetch."},
                "mode": {
                    "type": "string",
                    "enum": list(VALID_MODES),
                    "default": "text",
                    "description": "Task mode: text, image, deep_research or fetch (requires conversation_url).",
                },
                "model_tier": {
                    "type": "string",
                    "description": "Optional model tier hint (e.g. fast, thinking, pro).",
                },
                "conversation_url": {
                    "type": "string",
                    "description": "Optional existing Gemini conversation URL to continue.",
                },
                "output_dir": {
                    "type": "string",
                    "description": "Optional extra directory to export result.md, meta.json, and images.",
                },
                "attachments": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional list of local reference image paths (.png/.jpg/.jpeg/.webp/.gif) to upload with the prompt.",
                },
                "timeout_sec": {
                    "type": "integer",
                    "description": "Job timeout in seconds (defaults: text=180, image=240, deep_research=900).",
                },
                "wait_sec": {
                    "type": "number",
                    "default": 0,
                    "description": "Optional short wait in seconds (0..45) before returning.",
                },
            },
            "if": {"properties": {"mode": {"const": "fetch"}}, "required": ["mode"]},
            "then": {"required": ["conversation_url"]},
            "else": {"required": ["prompt"]},
            "additionalProperties": False,
        },
    },
    {
        "name": "gemini_web_status",
        "description": "Query the status of a submitted Gemini Web job (optional wait_sec capped at 45s).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": {"type": "string", "description": "Job ID returned by gemini_web_submit."},
                "wait_sec": {
                    "type": "number",
                    "default": 0,
                    "description": "Optional long-poll wait in seconds (0..45).",
                },
            },
            "required": ["job_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "gemini_web_result",
        "description": "Retrieve disk paths, metadata, images, and result markdown preview for a job.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": {"type": "string", "description": "Job ID."},
                "max_chars": {
                    "type": "integer",
                    "default": 12000,
                    "description": "Max markdown characters to inline (read result_path directly for full text).",
                },
            },
            "required": ["job_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "gemini_web_cancel",
        "description": "Cancel a queued or running Gemini Web job.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": {"type": "string", "description": "Job ID to cancel."},
                "reason": {"type": "string", "description": "Optional reason for cancellation."},
            },
            "required": ["job_id"],
            "additionalProperties": False,
        },
    },
]


def _write_message(msg: dict[str, Any]) -> None:
    line = json.dumps(msg, ensure_ascii=False, separators=(",", ":")) + "\n"
    sys.stdout.buffer.write(line.encode("utf-8"))
    sys.stdout.buffer.flush()


def _text_result(payload: Any, is_error: bool = False) -> dict[str, Any]:
    text = json.dumps(payload, ensure_ascii=False, indent=2) if not isinstance(payload, str) else payload
    return {
        "content": [{"type": "text", "text": text}],
        "isError": is_error,
    }


def _compact(job: dict[str, Any]) -> dict[str, Any]:
    return {
        "job_id": job.get("job_id"),
        "status": job.get("status"),
        "mode": job.get("mode"),
        "model_tier": job.get("model_tier"),
        "actual_model_tier": job.get("actual_model_tier"),
        "progress": job.get("progress"),
        "conversation_url": job.get("conversation_url"),
        "job_dir": job.get("job_dir"),
        "result_path": job.get("result_path"),
        "exported_dir": job.get("exported_dir"),
        "export_status": job.get("export_status"),
        "export_error": job.get("export_error"),
        "result_chars": job.get("result_chars", 0),
        "attachments": [att.get("path") for att in (job.get("attachments") or [])],
        "images": [img.get("path") for img in (job.get("images") or [])],
        "warnings": job.get("warnings") or [],
        "error": job.get("error"),
    }


def _handle_tool_call(client: BridgeClient, name: str, args: dict[str, Any]) -> dict[str, Any]:
    try:
        if name == "gemini_web_health":
            return _text_result(client.health())

        if name == "gemini_web_submit":
            job = client.submit_job(
                prompt=args.get("prompt", ""),
                mode=args.get("mode", "text"),
                model_tier=args.get("model_tier"),
                conversation_url=args.get("conversation_url"),
                output_dir=args.get("output_dir"),
                timeout_sec=args.get("timeout_sec"),
                attachments=args.get("attachments"),
            )
            wait_sec = min(max(float(args.get("wait_sec") or 0), 0.0), MAX_MCP_WAIT_SEC)
            if wait_sec > 0:
                job = client.get_job(job["job_id"], wait_sec=wait_sec)
            return _text_result(_compact(job))

        if name == "gemini_web_status":
            wait_sec = min(max(float(args.get("wait_sec") or 0), 0.0), MAX_MCP_WAIT_SEC)
            job = client.get_job(args["job_id"], wait_sec=wait_sec)
            return _text_result(_compact(job))

        if name == "gemini_web_result":
            job = client.get_job(args["job_id"])
            out = _compact(job)
            max_chars = int(args.get("max_chars", 12000))
            res_path = job.get("result_path")
            if res_path and Path(res_path).exists():
                content = Path(res_path).read_text(encoding="utf-8")
                if max_chars > 0 and len(content) > max_chars:
                    out["result_markdown"] = content[:max_chars] + "\n...[truncated; read result_path for full text]"
                    out["truncated"] = True
                else:
                    out["result_markdown"] = content
                    out["truncated"] = False
            else:
                out["result_markdown"] = ""
            return _text_result(out)

        if name == "gemini_web_cancel":
            job = client.cancel_job(args["job_id"], reason=args.get("reason"))
            return _text_result(_compact(job))

        return _text_result({"error": f"Unknown tool: {name}"}, is_error=True)
    except (BridgeClientError, FileNotFoundError, KeyError, ValueError) as exc:
        return _text_result({"error": str(exc)}, is_error=True)


def main() -> int:
    client = BridgeClient(token_file=TOKEN_FILE)

    for raw_line in sys.stdin.buffer:
        line = raw_line.decode("utf-8", errors="replace").strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as exc:
            sys.stderr.write(f"[bridge-mcp] Invalid JSON input: {exc}\n")
            continue

        req_id = req.get("id")
        method = req.get("method")
        params = req.get("params") or {}

        # Notifications have no id and expect no response
        if req_id is None:
            continue

        if method == "initialize":
            client_proto = params.get("protocolVersion") or "2024-11-05"
            _write_message(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": client_proto,
                        "capabilities": {"tools": {}},
                        "serverInfo": {
                            "name": "gemini-web-bridge",
                            "version": VERSION,
                        },
                    },
                }
            )
            continue

        if method == "ping":
            _write_message({"jsonrpc": "2.0", "id": req_id, "result": {}})
            continue

        if method == "tools/list":
            _write_message({"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}})
            continue

        if method == "tools/call":
            tool_name = params.get("name", "")
            tool_args = params.get("arguments") or {}
            res = _handle_tool_call(client, tool_name, tool_args)
            _write_message({"jsonrpc": "2.0", "id": req_id, "result": res})
            continue

        _write_message(
            {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32601, "message": f"Method not found: {method}"},
            }
        )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
