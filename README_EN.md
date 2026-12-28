# Gemini Web Bridge v1.2.0

> A zero-dependency local bridge that dispatches heavy text drafting, Deep Research, reference-image prompts, and image generation to your logged-in `gemini.google.com` Chrome tab, persisting Markdown and full-resolution images to disk.

English | [简体中文](README.md)

[![Python 3.11+](https://img.shields.io/badge/python-3.11%2B-blue.svg)](#quick-start)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-brightgreen.svg)](#features)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-orange.svg)](#1-load-the-chrome-extension)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

## Features

- **Zero external dependencies**: Python 3.11+ standard library + vanilla Chrome Manifest V3 extension. No `pip install`, no Node.js, and no `--remote-debugging-port` Chrome flags required.
- **Zero-token background wait**: Run `bridge_cli.py --json submit ... --wait` as a background OS process so AI agents wait with **0 intermediate LLM turns** and wake up automatically when results are saved to disk.
- **Multi-reference image upload (`--image` / `--attach`)**: Attach up to 10 local reference images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`). Verifies preview thumbnails and upload completion before submitting; fails explicitly rather than silently dropping reference images.
- **Four modes**: `text`, `image`, `deep_research`, and zero-quota `fetch` (re-extract text/images from an existing `conversation_url`). Supports conversation continuation and model-tier fallback chains.
- **Dual interface**: CLI (`bridge_cli.py`) and zero-dependency stdio MCP server (`bridge_mcp.py`), plus a ready-to-use agent [SKILL.md](skill/gemini-web-bridge/SKILL.md).
- **Safe by default**: Loopback-only (`127.0.0.1`), random bearer token + `chrome-extension://` Origin validation, strict serial FIFO queue, heartbeat watchdog, live cancellation, and immediate `blocked_user_action` pause on login/CAPTCHA prompts (never bypasses verification).

## Quick Start

### 1. Load the Chrome Extension
1. Clone this repository to `<BRIDGE_DIR>`.
2. Open `chrome://extensions` in Chrome and enable **Developer mode**.
3. Click **Load unpacked** and select `<BRIDGE_DIR>/extension`.

### 2. Start the Local Bridge Server
- **Windows**: `.\start_bridge.ps1` (or `.\start_bridge.ps1 -Background`)
- **macOS / Linux**: `./start_bridge.sh` (or `./start_bridge.sh 18765 --background`)
- **Cross-platform**: `python bridge_server.py --host 127.0.0.1 --port 18765`

### 3. Configure the Bearer Token
Print the auto-generated token:
```bash
python bridge_cli.py token
```
Click the **Gemini Web Bridge** icon in Chrome, paste the token, click **Save**, and click **Test Connection**.

### Upgrading from v1.1

Finish outstanding work and stop the old server in its original terminal before starting the new one. Reload the extension in `chrome://extensions`. Existing tokens and jobs are reusable. One server owns each jobs directory. Stop scripts only signal that directory's v1.2 instance. For a custom directory use `python bridge_server.py --jobs-dir <dir> --stop`.

## Usage

```bash
# Text / long-form draft
python bridge_cli.py --json submit --mode text --prompt "Summarize local HTTP long-polling tradeoffs" --wait

# Image generation with multiple local reference images
python bridge_cli.py --json submit --mode image \
  --image ./refs/character_sheet.png \
  --image ./refs/scene_empty.webp \
  --prompt "Generate shot 3 matching the character in image 1 and lighting in image 2" \
  --output-dir ./out/shot03 --wait

# Deep Research
python bridge_cli.py --json submit --mode deep_research --prompt "Compare local LLM serving engines" --wait

# Zero-quota fetch from an existing conversation URL
python bridge_cli.py --json submit --mode fetch --conversation-url "https://gemini.google.com/app/xxxxxxxx" --wait

# Retry export without sending a new prompt
python bridge_cli.py --json export <job_id> --output-dir ./recovered
```

### Reliability and recovery

- `submit --wait` cancels the submission if still unfinished at the wait deadline. With an explicit `--timeout`, the same limit applies to waiting and to execution after claim. Otherwise the wait budget includes 30 extra seconds. Standalone `wait` only observes. Cancelling cannot retract messages already sent.
- Text and research require a nonempty answer, image generation requires a saved image, and fetch requires text or images. Terminal results are immutable. Check `export_status` and `export_error` separately. Relative output paths use the client working directory. Use separate directories to avoid overwriting files. Retry with `export <job_id>` to reuse the previous directory.
- Continuations require identifiable history. Attachments are confirmed one at a time. Large image completions use staged chunks with a 256 MiB aggregate limit. Login challenges and unacknowledged completions pause polling. Open the worker tab to inspect it, save any unconfirmed result, and resume manually. Pausing intake leaves active work running.
- MCP `gemini_web_submit` accepts `mode=fetch` with only a conversation URL. Other modes require a prompt.

## MCP Configuration (Optional)

```json
{
  "mcpServers": {
    "gemini-web-bridge": {
      "command": "python",
      "args": ["/absolute/path/to/gemini-web-bridge/bridge_mcp.py"]
    }
  }
}
```

## Testing

```bash
python -m unittest discover -s tests -v
# Development only, Node.js 22, no npm dependencies
node --test tests/extension.test.js
```

All `gemini.google.com` DOM selectors live in [`extension/selectors.js`](extension/selectors.js). See [CONTRIBUTING.md](CONTRIBUTING.md) for selector maintenance guidelines.

## License

[MIT](LICENSE)
