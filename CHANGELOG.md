# Changelog

All notable changes to this project will be documented in this file.

## [1.1.0] - 2026-12-28

### Added
- **Multi-reference image / attachment upload**:
  - CLI repeatable flags `--image <path>` / `--attach <path>` (supports `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, up to 10 images / 20 MB each).
  - Server-side validation, collision-free archival to `jobs/<job_id>/attachments/`, `output_dir` export, and authenticated binary download endpoint `GET /api/worker/jobs/<job_id>/attachments/<filename>`.
  - MCP `gemini_web_submit` `attachments` parameter.
  - Chrome extension multi-strategy file injection (paste -> drag-and-drop -> file input) with preview & upload-completion verification (never silently omits reference images on failure).
- **Zero-quota `--mode fetch`**: Pull existing text and generated images from an already-completed Gemini `conversation_url` without sending a new prompt.
- **Model tier fallback chain**: Default preference with graceful fallback when Gemini renames model tiers; customizable per task via `--model-tier`.
- **Cross-platform scripts & OSS scaffolding**: Added `start_bridge.sh` / `stop_bridge.sh`, extension icons, GitHub Actions CI, `LICENSE`, `CONTRIBUTING.md`, and bilingual READMEs.

### Fixed
- Bypass system HTTP proxies for local `127.0.0.1` bridge requests.
- Requeue claimed jobs automatically if a long-polling worker disconnects mid-delivery.
- Support Shadow DOM and Angular custom elements (`display: contents` / `inline`) when detecting responses and generated images.

## [1.0.0] - 2026-12-20

### Added
- Initial release: zero-dependency Python stdlib HTTP bridge server, CLI (`bridge_cli.py`), stdio MCP server (`bridge_mcp.py`), Chrome MV3 extension, strict serial queue, heartbeat watchdog, cancellation propagation, and zero-token background wait workflow.
