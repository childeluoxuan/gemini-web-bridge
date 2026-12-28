# Changelog

All notable changes to this project will be documented in this file.

## [1.2.1] - 2026-12-28

### Fixed
- Remove `side-navigation-v2` from attachment exclusion selector (`side-navigation-v2` is the root shell wrapping both `<bard-sidenav>` and `<bard-sidenav-content>` in Gemini 2026, which caused `countAttachmentPreviews()` to exclude composer filename chips).
- Add `content_version`, `before_count`, `final_count`, `file_inputs_found`, and `chip_candidates` (with `excluded` / `excluded_by`) to `diagnostics.attachment_upload`.

## [1.2.0] - 2026-12-28

### Fixed
- Detect Gemini 2026 filename-chip attachment previews (including `.png` -> `.jpg` renames) and composer upload spinners to prevent duplicate `drag_drop`/`file_input` retries, and restore sibling-card generated image fallback while preserving continuation history isolation.
- Scope continuation replies and images to the new turn. Verify uploads one file at a time, reject missing or duplicate previews and check cancellation before dispatch and submission.
- Protect terminal states against late or repeated callbacks. Validate saved output by mode, acknowledge completion from persisted metadata, and stage large image transfers in chunks.
- Keep generation and export results separate. Retry an export with `bridge_cli.py export <job_id> [--output-dir PATH]`. Resolve output paths at the client.
- Return claims received while paused. Persist blocked state until manual resume and focus the worker tab without navigating away.
- Cancel unfinished `submit --wait` submissions at the wait deadline. Accept promptless MCP fetch with a conversation URL.
- Lock the jobs directory before recovery, check detached startup and stop only the registered instance. Reload the extension and restart the server together when upgrading.

### Tests
- Added Python integration tests and dependency-free Node.js tests for MV3 dispatch, DOM behavior, and failed transfers. Both suites run in CI.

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
