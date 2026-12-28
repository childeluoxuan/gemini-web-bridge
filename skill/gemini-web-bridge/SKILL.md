---
name: gemini-web-bridge
description: Dispatch quota-heavy pure-text drafting, deep research, initial analysis, or reference-guided image generation to the user's local logged-in Chrome Gemini Web tab via Gemini Web Bridge, with zero-token background wait and disk persistence. Use when the user asks to offload long-form writing, Deep Research, brainstorming/analysis, or image generation to local Chrome Gemini web.
---

# Gemini Web Local Bridge Skill

Use this skill whenever the user wants to offload heavy text generation (long-form drafts, Deep Research, initial analysis) or image generation (optionally with multiple local reference images) to their local logged-in Chrome `gemini.google.com` tab and retrieve the persisted Markdown / images from disk.

## Key Paths

Replace `<BRIDGE_DIR>` below with your local clone path (or set `GEMINI_BRIDGE_DIR`):

- Bridge root: `<BRIDGE_DIR>`
- CLI client: `<BRIDGE_DIR>/bridge_cli.py`
- Start scripts: `<BRIDGE_DIR>/start_bridge.ps1` (Windows) / `<BRIDGE_DIR>/start_bridge.sh` (macOS/Linux)
- Default job output: `<BRIDGE_DIR>/jobs/<job_id>/` (`meta.json`, `prompt.md`, `result.md`, `attachments/`, `images/`)

## Zero-Token Execution Workflow (Mandatory)

**Never poll `status` in a multi-turn agent loop** — every polling turn burns full-context LLM tokens. Instead, rely on a single background command with `--wait` so the OS process blocks silently and your agent wakes up automatically when Gemini finishes.

### Step 1: Check bridge & Chrome worker health

Run one quick command:
```bash
python <BRIDGE_DIR>/bridge_cli.py --json health
```
- If the server is unreachable, start it as a persistent daemon:
  ```bash
  python <BRIDGE_DIR>/bridge_server.py --host 127.0.0.1 --port 18765
  ```
  Wait ~2s for the Chrome extension to reconnect and re-run `health`.
- If `worker_connected` is `false`, tell the user to open Chrome and verify the **Gemini Web Bridge** extension is enabled, unpaused, and configured with the token (`python <BRIDGE_DIR>/bridge_cli.py token`). Stop and wait for the user rather than queuing blindly.

### Step 2: Prepare prompt & submit with zero-token background wait

- For short prompts, pass `--prompt "..."`.
- For long or multiline Markdown prompts, write the prompt to a temporary/scratch UTF-8 `.md` file and pass `--prompt-file "<path>"` to avoid shell quoting issues.
- Run **one** background command with `--wait` (recommended notification timeout: `300s` for `text`/`image`, `950s` for `deep_research`):

```bash
python <BRIDGE_DIR>/bridge_cli.py --json submit \
  --mode text \
  --model-tier pro \
  --image "<optional_ref_image_1>" \
  --image "<optional_ref_image_2>" \
  --prompt-file "<prompt_file_path>" \
  --output-dir "<optional_export_dir>" \
  --wait
```

Optional flags:
- `--mode`: `text` (default) | `image` | `deep_research` | `fetch` (`fetch` pulls existing text/images from `--conversation-url` without sending a new prompt or spending quota)
- `--image <path>` / `--attach <path>`: repeatable local reference image attachment (`.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`, up to 10 images). Copied to `jobs/<job_id>/attachments/` and uploaded to Gemini Web BEFORE prompt submission; if upload/preview verification fails, the job fails explicitly rather than silently sending text-only.
- `--model-tier`: preferred model tier or comma-separated fallback chain (default in extension: `helium_medium,neon_medium`; override whenever the user requests a specific tier such as `neon`, `carbon`, `hydrogen`, `pro`, `fast`).
- `--conversation-url`: existing `https://gemini.google.com/app/...` URL from a previous job's `meta.json` to continue the same thread (or fetch existing results in `--mode fetch`).
- `--output-dir`: optional directory to also copy `result.md`, `meta.json`, `prompt.md`, `attachments/`, and `images/`.

**After launching the background command, stop calling tools and end your turn.** The system will automatically wake you when the process finishes (0 intermediate LLM tokens consumed).

### Step 3: Handle completion

Parse the JSON returned by `bridge_cli.py`:
- **`status == "succeeded"`**:
  - Read `result_path`.
  - If `export_status` is `failed`, inspect `export_error` and retry only the export via `python <BRIDGE_DIR>/bridge_cli.py --json export <job_id> --output-dir <dir>`.
  - If `images` is non-empty, report their paths or integrate them as requested.
  - Save `conversation_url` if the user may want follow-up turns in the same Gemini thread.
- **`status == "blocked_user_action"`**:
  - The extension pauses intake until the user resolves the prompt and resumes from the popup.
  - **Stop immediately.** Inform the user of the `error` (e.g., Google login expired or CAPTCHA/human verification required) and ask them to resolve it manually in Chrome. Never attempt to bypass authentication or CAPTCHAs.
- **`status == "failed"`, `"cancelled"` or `"timeout"`**:
  - A `submit --wait` deadline cancels unfinished work. Check the existing conversation before resubmitting.
  - Inspect `jobs/<job_id>/meta.json` (`warnings` and `diagnostics`). If a Gemini UI selector changed, update `<BRIDGE_DIR>/extension/selectors.js`.

## MCP Alternative

If the optional MCP server (`<BRIDGE_DIR>/bridge_mcp.py`) is configured:
- Use `gemini_web_health`, `gemini_web_result`, or `gemini_web_cancel` freely.
- Avoid using `gemini_web_status` in a repeated polling loop for long tasks; prefer the CLI `--wait` background command above to keep token usage near zero.
