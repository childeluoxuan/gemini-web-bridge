from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from bridge_core import (
    DEFAULT_TIMEOUTS,
    TOKEN_FILE,
    TERMINAL_STATUSES,
    VALID_MODES,
    VERSION,
    BridgeClient,
    BridgeClientError,
    load_token,
)


def _compact_job(job: dict[str, Any]) -> dict[str, Any]:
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


def _print_output(data: Any, as_json: bool) -> None:
    if as_json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return
    if isinstance(data, dict):
        for k, v in data.items():
            if v is not None and v != [] and v != {}:
                print(f"{k}: {v}")
    else:
        print(data)


def _terminal_exit_code(status: str | None) -> int:
    if status == "succeeded":
        return 0
    if status == "blocked_user_action":
        return 2
    return 3


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")

    parser = argparse.ArgumentParser(description="CLI client for Local Gemini Web Bridge")
    parser.add_argument("--version", action="version", version=f"gemini-web-bridge {VERSION}")
    parser.add_argument("--url", default=None, help="Bridge server URL (default: http://127.0.0.1:18765)")
    parser.add_argument("--token-file", default=str(TOKEN_FILE), help="Path to local bearer token file")
    parser.add_argument("--json", action="store_true", help="Output structured JSON")

    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("health", help="Check bridge server and Chrome worker status")
    sub.add_parser("token", help="Print the local bearer token for the Chrome extension popup")

    p_submit = sub.add_parser("submit", help="Submit a new job to Gemini Web")
    prompt_group = p_submit.add_mutually_exclusive_group(required=False)
    prompt_group.add_argument("--prompt", help="Prompt text (optional for --mode fetch)")
    prompt_group.add_argument("--prompt-file", help="Path to UTF-8 text/markdown file containing the prompt")
    p_submit.add_argument("--mode", choices=VALID_MODES, default="text", help="Task mode")
    p_submit.add_argument(
        "--model-tier",
        default=None,
        help="Optional model tier hint or fallback list (default in extension: helium_medium,neon_medium)",
    )
    p_submit.add_argument("--conversation-url", default=None, help="Optional Gemini conversation URL to continue")
    p_submit.add_argument(
        "--image",
        "--attach",
        action="append",
        dest="attachments",
        default=[],
        metavar="PATH",
        help="Local reference image to attach (.png/.jpg/.jpeg/.webp/.gif); repeatable for multiple images",
    )
    p_submit.add_argument("--output-dir", default=None, help="Optional extra directory to export outputs into")
    p_submit.add_argument("--timeout", type=int, default=None, help="Job timeout in seconds")
    p_submit.add_argument("--wait", action="store_true", help="Wait for completion and cancel this submission on wait timeout")
    p_export = sub.add_parser("export", help="Export a completed job without running Gemini again")
    p_export.add_argument("job_id")
    p_export.add_argument("--output-dir", help="Defaults to the original export directory")

    p_status = sub.add_parser("status", help="Get current job status")
    p_status.add_argument("job_id", help="Job ID")

    p_wait = sub.add_parser("wait", help="Wait for an existing job to finish")
    p_wait.add_argument("job_id", help="Job ID")
    p_wait.add_argument("--timeout", type=int, default=None, help="Max wait time in seconds")

    p_result = sub.add_parser("result", help="Read job metadata and result markdown")
    p_result.add_argument("job_id", help="Job ID")
    p_result.add_argument("--max-chars", type=int, default=0, help="Truncate result output to N chars (0 = full)")

    p_list = sub.add_parser("list", help="List recent jobs")
    p_list.add_argument("--limit", type=int, default=20, help="Max jobs to show")

    p_cancel = sub.add_parser("cancel", help="Cancel a queued or running job")
    p_cancel.add_argument("job_id", help="Job ID")
    p_cancel.add_argument("--reason", default=None, help="Optional cancel reason")

    args = parser.parse_args(argv)
    token_path = Path(args.token_file)

    if args.command == "token":
        try:
            tok = load_token(token_path)
        except FileNotFoundError as exc:
            sys.stderr.write(f"Error: {exc}\n")
            return 1
        _print_output({"token": tok} if args.json else tok, args.json)
        return 0

    client = BridgeClient(base_url=args.url, token_file=token_path)

    try:
        if args.command == "health":
            res = client.health()
            _print_output(res, args.json)
            return 0

        if args.command == "submit":
            if args.prompt_file:
                prompt_text = Path(args.prompt_file).read_text(encoding="utf-8")
            elif args.prompt:
                prompt_text = args.prompt
            elif args.mode == "fetch":
                prompt_text = ""
            else:
                sys.stderr.write("Error: --prompt or --prompt-file is required unless --mode fetch is used.\n")
                return 1
            attachment_paths: list[str] = []
            for raw_att in args.attachments or []:
                p = Path(raw_att).expanduser().resolve()
                if not p.exists() or not p.is_file():
                    err_msg = f"Attachment file not found: {p}"
                    if args.json:
                        print(json.dumps({"error": err_msg}, ensure_ascii=False))
                    else:
                        sys.stderr.write(f"Error: {err_msg}\n")
                    return 1
                attachment_paths.append(str(p))

            job = client.submit_job(
                prompt=prompt_text,
                mode=args.mode,
                model_tier=args.model_tier,
                conversation_url=args.conversation_url,
                output_dir=args.output_dir,
                timeout_sec=args.timeout,
                attachments=attachment_paths or None,
            )
            if args.wait:
                wait_limit = args.timeout or DEFAULT_TIMEOUTS[args.mode] + 30
                job = client.wait_job(job["job_id"], timeout_sec=wait_limit)
                if job["status"] not in TERMINAL_STATUSES:
                    job = client.cancel_job(job["job_id"], "CLI submit --wait deadline reached.")
                _print_output(_compact_job(job), args.json)
                return _terminal_exit_code(job.get("status"))
            _print_output(_compact_job(job), args.json)
            return 0

        if args.command == "export":
            job = client.export_job(args.job_id, args.output_dir)
            _print_output(_compact_job(job), args.json)
            return 0 if job.get("export_status") == "succeeded" else 1

        if args.command == "status":
            job = client.get_job(args.job_id)
            _print_output(_compact_job(job), args.json)
            return 0

        if args.command == "wait":
            job = client.wait_job(args.job_id, timeout_sec=args.timeout)
            _print_output(_compact_job(job), args.json)
            return _terminal_exit_code(job.get("status"))

        if args.command == "result":
            job = client.get_job(args.job_id)
            res_path = job.get("result_path")
            text = ""
            if res_path and Path(res_path).exists():
                text = Path(res_path).read_text(encoding="utf-8")
                if args.max_chars and args.max_chars > 0 and len(text) > args.max_chars:
                    text = text[: args.max_chars] + "\n...[truncated]"
            if args.json:
                out = _compact_job(job)
                out["result_markdown"] = text
                _print_output(out, True)
            else:
                _print_output(_compact_job(job), False)
                if text:
                    print("\n--- RESULT ---\n")
                    print(text)
            return 0

        if args.command == "list":
            jobs = client.list_jobs(limit=args.limit)
            if args.json:
                _print_output([_compact_job(j) for j in jobs], True)
            else:
                if not jobs:
                    print("(no jobs)")
                for j in jobs:
                    print(
                        f"{j['job_id']}  [{j['status']:<19}]  mode={j['mode']:<13}  chars={j.get('result_chars', 0)}  imgs={len(j.get('images') or [])}"
                    )
            return 0

        if args.command == "cancel":
            job = client.cancel_job(args.job_id, reason=args.reason)
            _print_output(_compact_job(job), args.json)
            return 0

    except BridgeClientError as exc:
        err = {"error": str(exc), "status_code": exc.status_code}
        if args.json:
            print(json.dumps(err, ensure_ascii=False))
        else:
            sys.stderr.write(f"Error: {exc}\n")
        return 1
    except FileNotFoundError as exc:
        if args.json:
            print(json.dumps({"error": str(exc)}, ensure_ascii=False))
        else:
            sys.stderr.write(f"Error: {exc}\n")
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
