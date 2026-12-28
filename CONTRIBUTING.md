# Contributing to Gemini Web Bridge

Contributions are welcome! This project intentionally stays **zero-dependency** (Python standard library + vanilla Chrome MV3 JavaScript), so please avoid adding external Python or npm dependencies unless strictly necessary.

## Development & Testing

Run the full test suite before opening a PR:

```bash
python -m py_compile bridge_core.py bridge_server.py bridge_cli.py bridge_mcp.py tests/test_bridge.py
python -m unittest discover -s tests -v
node --test tests/extension.test.js
```

The extension tests use Node.js 22 built-ins with a simulated Chrome runtime and DOM. No external packages or live Gemini account are needed.

## Updating Gemini Web DOM Selectors

Because `gemini.google.com` updates its frontend periodically, all DOM selectors and keyword tables are isolated in one file:

- `extension/selectors.js`

When a selector breaks:
1. Check `jobs/<job_id>/meta.json` for the `warnings` and `diagnostics` fields (which capture `custom_tags_in_main`, `visible_buttons`, and `attachment_upload` details without sensitive user data).
2. Add the new selector or keyword to `extension/selectors.js` while keeping older fallbacks intact where possible.
3. Reload the unpacked extension at `chrome://extensions` and verify on a live task.

## Security & Responsible Use Guidelines

- Never add CAPTCHA solving, anti-bot bypassing, or authentication circumvention logic. When human verification or login is required, the extension must always pause and report `blocked_user_action`.
- Keep the bridge server bound strictly to loopback (`127.0.0.1` / `localhost` / `::1`) and never expose the bearer token through MCP tools or logs.
