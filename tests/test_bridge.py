from __future__ import annotations

import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from bridge_core import VERSION, BridgeClient  # noqa: E402
from bridge_server import create_server  # noqa: E402

# Valid 1x1 PNG pixel
TINY_PNG_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII="
)
TINY_PNG_B64 = base64.b64encode(TINY_PNG_BYTES).decode("ascii")


def http_raw(
    url: str,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: dict | None = None,
) -> tuple[int, dict[str, str], dict]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    hdrs = dict(headers or {})
    if data is not None:
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, dict(resp.headers.items()), (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        return exc.code, dict(exc.headers.items()), (json.loads(raw) if raw else {})


class BridgeIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self.tmp.name)
        self.jobs_dir = self.tmp_path / "jobs"
        self.token_file = self.tmp_path / ".bridge_token"

        self.server = create_server(
            host="127.0.0.1",
            port=0,  # OS-assigned free port
            jobs_dir=self.jobs_dir,
            token_file=self.token_file,
            claimed_stale_sec=1.5,
            running_stale_sec=2.5,
        )
        self.port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.token = self.server.token
        self.auth_headers = {"Authorization": f"Bearer {self.token}"}

        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()
        self.client = BridgeClient(base_url=self.base_url, token=self.token)

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        self.tmp.cleanup()

    def test_security_auth_and_origin(self) -> None:
        # Health endpoint works without auth
        code, _, data = http_raw(f"{self.base_url}/api/health")
        self.assertEqual(code, 200)
        self.assertTrue(data["ok"])

        # Missing token -> 401
        code, _, _ = http_raw(f"{self.base_url}/api/jobs")
        self.assertEqual(code, 401)

        # Wrong token -> 401
        code, _, _ = http_raw(
            f"{self.base_url}/api/jobs",
            headers={"Authorization": "Bearer wrong-token"},
        )
        self.assertEqual(code, 401)

        # Evil web origin -> 403 even with token
        code, _, _ = http_raw(
            f"{self.base_url}/api/jobs",
            headers={
                "Authorization": f"Bearer {self.token}",
                "Origin": "https://evil.example.com",
            },
        )
        self.assertEqual(code, 403)

        # Valid chrome-extension origin -> 200 + CORS headers
        code, hdrs, _ = http_raw(
            f"{self.base_url}/api/jobs",
            headers={
                "Authorization": f"Bearer {self.token}",
                "Origin": "chrome-extension://abcdefghijklmnop",
            },
        )
        self.assertEqual(code, 200)
        self.assertEqual(hdrs.get("Access-Control-Allow-Origin"), "chrome-extension://abcdefghijklmnop")

        # Preflight OPTIONS
        code, _, _ = http_raw(
            f"{self.base_url}/api/worker/next",
            method="OPTIONS",
            headers={"Origin": "chrome-extension://abcdefghijklmnop"},
        )
        self.assertEqual(code, 204)

    def test_serial_queue_text_image_and_export(self) -> None:
        export_dir = self.tmp_path / "custom_export"
        job1 = self.client.submit_job(
            prompt="Draft a concise architecture summary.",
            mode="image",
            model_tier="pro",
            output_dir=str(export_dir),
        )
        job2 = self.client.submit_job(
            prompt="Second queued task.",
            mode="text",
        )

        # Worker claims job1
        code, _, claim1 = http_raw(
            f"{self.base_url}/api/worker/next?wait=1&worker_id=test-worker",
            headers=self.auth_headers,
        )
        self.assertEqual(code, 200)
        self.assertEqual(claim1["job"]["job_id"], job1["job_id"])
        self.assertEqual(claim1["job"]["prompt"], "Draft a concise architecture summary.")

        # Strict serial: second claim must return None while job1 is active
        code, _, claim_blocked = http_raw(
            f"{self.base_url}/api/worker/next?wait=0.2&worker_id=test-worker",
            headers=self.auth_headers,
        )
        self.assertEqual(code, 200)
        self.assertIsNone(claim_blocked["job"])

        # Heartbeat transitions claimed -> running
        code, _, hb = http_raw(
            f"{self.base_url}/api/worker/jobs/{job1['job_id']}/heartbeat",
            method="POST",
            headers=self.auth_headers,
            body={"worker_id": "test-worker", "progress": "generating", "conversation_url": "https://gemini.google.com/app/conv123"},
        )
        self.assertEqual(code, 200)
        self.assertFalse(hb["should_cancel"])
        self.assertEqual(hb["status"], "running")

        # Complete job1 with markdown + image
        code, _, completed = http_raw(
            f"{self.base_url}/api/worker/jobs/{job1['job_id']}/complete",
            method="POST",
            headers=self.auth_headers,
            body={
                "status": "succeeded",
                "result_markdown": "# Output\n\nGenerated successfully.",
                "images": [{"mime_type": "image/png", "data_base64": TINY_PNG_B64}],
                "conversation_url": "https://gemini.google.com/app/conv123",
                "actual_model_tier": "2.5 Pro",
                "warnings": [],
            },
        )
        self.assertEqual(code, 200)
        self.assertEqual(completed["status"], "succeeded")
        self.assertEqual(completed["actual_model_tier"], "2.5 Pro")
        self.assertEqual(len(completed["images"]), 1)

        # Verify persisted files in jobs/<job_id>/
        result_path = Path(completed["result_path"])
        self.assertEqual(result_path.read_text(encoding="utf-8"), "# Output\n\nGenerated successfully.")
        img_path = Path(completed["images"][0]["path"])
        self.assertEqual(img_path.read_bytes(), TINY_PNG_BYTES)

        # Verify custom output_dir export
        self.assertEqual((export_dir / "result.md").read_text(encoding="utf-8"), "# Output\n\nGenerated successfully.")
        self.assertEqual((export_dir / "images" / "img_01.png").read_bytes(), TINY_PNG_BYTES)
        self.assertTrue((export_dir / "meta.json").exists())

        # Now job2 can be claimed
        code, _, claim2 = http_raw(
            f"{self.base_url}/api/worker/next?wait=1&worker_id=test-worker",
            headers=self.auth_headers,
        )
        self.assertEqual(code, 200)
        self.assertEqual(claim2["job"]["job_id"], job2["job_id"])

    def test_cancel_signals_worker_and_watchdog_reaps_stale(self) -> None:
        job = self.client.submit_job(prompt="Long job to cancel", mode="deep_research")
        _, _, claimed = http_raw(
            f"{self.base_url}/api/worker/next?wait=1&worker_id=test-worker",
            headers=self.auth_headers,
        )
        self.assertEqual(claimed["job"]["job_id"], job["job_id"])

        # Cancel from client side
        cancelled = self.client.cancel_job(job["job_id"], reason="No longer needed")
        self.assertEqual(cancelled["status"], "cancelled")

        # Worker heartbeat receives should_cancel = True
        _, _, hb = http_raw(
            f"{self.base_url}/api/worker/jobs/{job['job_id']}/heartbeat",
            method="POST",
            headers=self.auth_headers,
            body={"worker_id": "test-worker", "progress": "still running"},
        )
        self.assertTrue(hb["should_cancel"])

        # Watchdog test: claim a job and abandon it (> claimed_stale_sec = 1.5s)
        stale_job = self.client.submit_job(prompt="Abandoned job", mode="text")
        next_job = self.client.submit_job(prompt="Next job after stale", mode="text")
        _, _, c = http_raw(
            f"{self.base_url}/api/worker/next?wait=1&worker_id=crashed-worker",
            headers=self.auth_headers,
        )
        self.assertEqual(c["job"]["job_id"], stale_job["job_id"])
        time.sleep(1.7)

        # Next claim reaps stale_job as timeout and immediately yields next_job
        _, _, c2 = http_raw(
            f"{self.base_url}/api/worker/next?wait=1&worker_id=recovered-worker",
            headers=self.auth_headers,
        )
        self.assertEqual(c2["job"]["job_id"], next_job["job_id"])
        stale_meta = self.client.get_job(stale_job["job_id"])
        self.assertEqual(stale_meta["status"], "timeout")

    def test_blocked_user_action_records_diagnostics(self) -> None:
        job = self.client.submit_job(prompt="Check blocked state", mode="text")
        http_raw(f"{self.base_url}/api/worker/next?wait=1", headers=self.auth_headers)
        _, _, done = http_raw(
            f"{self.base_url}/api/worker/jobs/{job['job_id']}/complete",
            method="POST",
            headers=self.auth_headers,
            body={
                "status": "blocked_user_action",
                "error": "Google login required",
                "diagnostics": {"url": "https://accounts.google.com/v3/signin", "has_composer": False},
            },
        )
        self.assertEqual(done["status"], "blocked_user_action")
        self.assertEqual(done["diagnostics"]["has_composer"], False)

    def test_cli_submit_wait_and_result(self) -> None:
        # Background mock worker that fulfills 1 job
        def mock_worker() -> None:
            _, _, claimed = http_raw(
                f"{self.base_url}/api/worker/next?wait=5&worker_id=cli-mock",
                headers=self.auth_headers,
            )
            j = claimed.get("job")
            if not j:
                return
            http_raw(
                f"{self.base_url}/api/worker/jobs/{j['job_id']}/complete",
                method="POST",
                headers=self.auth_headers,
                body={
                    "status": "succeeded",
                    "result_markdown": "CLI round-trip OK!",
                    "conversation_url": "https://gemini.google.com/app/cli-test",
                },
            )

        t = threading.Thread(target=mock_worker, daemon=True)
        t.start()

        proc = subprocess.run(
            [
                sys.executable,
                str(ROOT / "bridge_cli.py"),
                "--url",
                self.base_url,
                "--token-file",
                str(self.token_file),
                "--json",
                "submit",
                "--mode",
                "text",
                "--prompt",
                "Hello CLI",
                "--wait",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=15,
            check=False,
        )
        t.join(timeout=5)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["status"], "succeeded")
        self.assertEqual(payload["result_chars"], len("CLI round-trip OK!"))

        # Read result via CLI
        res_proc = subprocess.run(
            [
                sys.executable,
                str(ROOT / "bridge_cli.py"),
                "--url",
                self.base_url,
                "--token-file",
                str(self.token_file),
                "--json",
                "result",
                payload["job_id"],
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=10,
            check=False,
        )
        self.assertEqual(res_proc.returncode, 0, msg=res_proc.stderr)
        res_data = json.loads(res_proc.stdout)
        self.assertEqual(res_data["result_markdown"], "CLI round-trip OK!")

    def test_mcp_stdio_protocol(self) -> None:
        env = dict(os.environ)
        env["GEMINI_BRIDGE_URL"] = self.base_url
        env["GEMINI_BRIDGE_TOKEN"] = self.token

        proc = subprocess.Popen(
            [sys.executable, str(ROOT / "bridge_mcp.py")],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        assert proc.stdin and proc.stdout

        def rpc(req: dict) -> dict:
            line = (json.dumps(req) + "\n").encode("utf-8")
            proc.stdin.write(line)
            proc.stdin.flush()
            resp_line = proc.stdout.readline().decode("utf-8")
            return json.loads(resp_line)

        try:
            init = rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}})
            self.assertEqual(init["result"]["serverInfo"]["name"], "gemini-web-bridge")

            tools_resp = rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
            tool_names = [t["name"] for t in tools_resp["result"]["tools"]]
            self.assertEqual(
                tool_names,
                [
                    "gemini_web_health",
                    "gemini_web_submit",
                    "gemini_web_status",
                    "gemini_web_result",
                    "gemini_web_cancel",
                ],
            )
            # Security invariant: MCP must never expose a token-reading tool
            self.assertNotIn("token", " ".join(tool_names).lower())

            health_call = rpc(
                {
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {"name": "gemini_web_health", "arguments": {}},
                }
            )
            health_json = json.loads(health_call["result"]["content"][0]["text"])
            self.assertTrue(health_json["ok"])

            submit_call = rpc(
                {
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "tools/call",
                    "params": {
                        "name": "gemini_web_submit",
                        "arguments": {"prompt": "MCP test prompt", "mode": "text"},
                    },
                }
            )
            submitted = json.loads(submit_call["result"]["content"][0]["text"])
            self.assertEqual(submitted["status"], "queued")

            cancel_call = rpc(
                {
                    "jsonrpc": "2.0",
                    "id": 5,
                    "method": "tools/call",
                    "params": {
                        "name": "gemini_web_cancel",
                        "arguments": {"job_id": submitted["job_id"]},
                    },
                }
            )
            cancelled = json.loads(cancel_call["result"]["content"][0]["text"])
            self.assertEqual(cancelled["status"], "cancelled")
            submit_schema = tools_resp["result"]["tools"][1]["inputSchema"]
            self.assertNotIn("prompt", submit_schema.get("required", []))
            for num, args, expect_error in (
                (6, {"mode": "fetch", "conversation_url": "https://gemini.google.com/app/demo"}, False),
                (7, {"mode": "fetch"}, True),
                (8, {"mode": "text"}, True),
            ):
                response = rpc({"jsonrpc": "2.0", "id": num, "method": "tools/call",
                                "params": {"name": "gemini_web_submit", "arguments": args}})
                self.assertEqual(response["result"]["isError"], expect_error)
        finally:
            if proc.stdin:
                proc.stdin.close()
            if proc.stdout:
                proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()
            proc.wait(timeout=5)

    def test_attachments_persistence_download_and_export(self) -> None:
        dir_a = self.tmp_path / "char_sheet"
        dir_b = self.tmp_path / "scene_ref"
        dir_a.mkdir()
        dir_b.mkdir()
        # Intentionally use the same basename in two directories to verify collision-free naming
        img_a = dir_a / "ref.png"
        img_b = dir_b / "ref.jpg"
        img_a.write_bytes(TINY_PNG_BYTES)
        img_b.write_bytes(b"\xff\xd8\xff\xe0FAKEJPEGDATA\xff\xd9")

        export_dir = self.tmp_path / "att_export"
        job = self.client.submit_job(
            prompt="Generate keyframe matching character sheet and scene reference.",
            mode="image",
            attachments=[str(img_a), str(img_b)],
            output_dir=str(export_dir),
        )
        self.assertEqual(len(job["attachments"]), 2)
        self.assertEqual(job["attachments"][0]["mime_type"], "image/png")
        self.assertEqual(job["attachments"][1]["mime_type"], "image/jpeg")
        self.assertNotEqual(job["attachments"][0]["filename"], job["attachments"][1]["filename"])
        self.assertTrue(Path(job["attachments"][0]["path"]).exists())
        self.assertTrue(Path(job["attachments"][1]["path"]).exists())

        # Worker claims job and receives download_url for each attachment
        code, _, claimed = http_raw(
            f"{self.base_url}/api/worker/next?wait=1&worker_id=att-worker",
            headers=self.auth_headers,
        )
        self.assertEqual(code, 200)
        claimed_atts = claimed["job"]["attachments"]
        self.assertEqual(len(claimed_atts), 2)
        dl_url_0 = claimed_atts[0]["download_url"]
        dl_url_1 = claimed_atts[1]["download_url"]

        # Unauthenticated attachment download -> 401
        code, _, _ = http_raw(f"{self.base_url}{dl_url_0}")
        self.assertEqual(code, 401)

        # Authenticated binary download returns exact bytes & Content-Type
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        req0 = urllib.request.Request(f"{self.base_url}{dl_url_0}", headers=self.auth_headers)
        with opener.open(req0, timeout=5) as resp0:
            self.assertEqual(resp0.status, 200)
            self.assertEqual(resp0.headers.get("Content-Type"), "image/png")
            self.assertEqual(resp0.read(), TINY_PNG_BYTES)

        req1 = urllib.request.Request(f"{self.base_url}{dl_url_1}", headers=self.auth_headers)
        with opener.open(req1, timeout=5) as resp1:
            self.assertEqual(resp1.status, 200)
            self.assertEqual(resp1.headers.get("Content-Type"), "image/jpeg")
            self.assertEqual(resp1.read(), b"\xff\xd8\xff\xe0FAKEJPEGDATA\xff\xd9")

        # Unknown attachment / traversal attempt -> 404 or 400
        code, _, _ = http_raw(
            f"{self.base_url}/api/worker/jobs/{job['job_id']}/attachments/nonexistent.png",
            headers=self.auth_headers,
        )
        self.assertEqual(code, 404)

        # Complete job and verify attachments exported to output_dir
        http_raw(
            f"{self.base_url}/api/worker/jobs/{job['job_id']}/complete",
            method="POST",
            headers=self.auth_headers,
            body={"status": "succeeded", "result_markdown": "Done with refs",
                  "images": [{"mime_type": "image/png", "data_base64": TINY_PNG_B64}]},
        )
        self.assertTrue((export_dir / "attachments" / claimed_atts[0]["filename"]).exists())
        self.assertTrue((export_dir / "attachments" / claimed_atts[1]["filename"]).exists())

    def test_attachments_validation_and_base64(self) -> None:
        # Missing file -> 400
        code, _, data = http_raw(
            f"{self.base_url}/api/jobs",
            method="POST",
            headers=self.auth_headers,
            body={"prompt": "test", "mode": "image", "attachments": [str(self.tmp_path / "missing.png")]},
        )
        self.assertEqual(code, 400)
        self.assertIn("not found", data["error"].lower())

        # Unsupported extension -> 400
        bad_file = self.tmp_path / "notes.txt"
        bad_file.write_text("hello", encoding="utf-8")
        code, _, data = http_raw(
            f"{self.base_url}/api/jobs",
            method="POST",
            headers=self.auth_headers,
            body={"prompt": "test", "mode": "image", "attachments": [str(bad_file)]},
        )
        self.assertEqual(code, 400)
        self.assertIn("unsupported", data["error"].lower())

        # Direct base64 attachment object -> 201
        code, _, job = http_raw(
            f"{self.base_url}/api/jobs",
            method="POST",
            headers=self.auth_headers,
            body={
                "prompt": "test base64 att",
                "mode": "image",
                "attachments": [
                    {"filename": "hero.png", "mime_type": "image/png", "data_base64": TINY_PNG_B64}
                ],
            },
        )
        self.assertEqual(code, 201)
        self.assertEqual(len(job["attachments"]), 1)
        self.assertEqual(Path(job["attachments"][0]["path"]).read_bytes(), TINY_PNG_BYTES)

    def test_cli_image_and_attach_flags(self) -> None:
        img1 = self.tmp_path / "char_turnaround.png"
        img2 = self.tmp_path / "room_empty.webp"
        img1.write_bytes(TINY_PNG_BYTES)
        img2.write_bytes(b"RIFF\x10\x00\x00\x00WEBPVP8 ")

        proc = subprocess.run(
            [
                sys.executable,
                str(ROOT / "bridge_cli.py"),
                "--url",
                self.base_url,
                "--token-file",
                str(self.token_file),
                "--json",
                "submit",
                "--mode",
                "image",
                "--image",
                str(img1),
                "--attach",
                str(img2),
                "--prompt",
                "Keyframe with both references",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=10,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(len(payload["attachments"]), 2)
        self.assertTrue(all(Path(p).exists() for p in payload["attachments"]))

        # Missing attachment file fails fast in CLI
        bad_proc = subprocess.run(
            [
                sys.executable,
                str(ROOT / "bridge_cli.py"),
                "--url",
                self.base_url,
                "--token-file",
                str(self.token_file),
                "--json",
                "submit",
                "--mode",
                "image",
                "--image",
                str(self.tmp_path / "does_not_exist.png"),
                "--prompt",
                "Should fail",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=10,
            check=False,
        )
        self.assertNotEqual(bad_proc.returncode, 0)
        self.assertIn("not found", bad_proc.stdout.lower())

    def test_mcp_submit_with_attachments(self) -> None:
        ref_img = self.tmp_path / "mcp_ref.png"
        ref_img.write_bytes(TINY_PNG_BYTES)

        env = dict(os.environ)
        env["GEMINI_BRIDGE_URL"] = self.base_url
        env["GEMINI_BRIDGE_TOKEN"] = self.token
        proc = subprocess.Popen(
            [sys.executable, str(ROOT / "bridge_mcp.py")],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        assert proc.stdin and proc.stdout

        def rpc(req: dict) -> dict:
            proc.stdin.write((json.dumps(req) + "\n").encode("utf-8"))
            proc.stdin.flush()
            return json.loads(proc.stdout.readline().decode("utf-8"))

        try:
            rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}})
            res = rpc(
                {
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "gemini_web_submit",
                        "arguments": {
                            "prompt": "MCP image with ref",
                            "mode": "image",
                            "attachments": [str(ref_img)],
                        },
                    },
                }
            )
            data = json.loads(res["result"]["content"][0]["text"])
            self.assertEqual(data["status"], "queued")
            self.assertEqual(len(data["attachments"]), 1)
            self.assertTrue(Path(data["attachments"][0]).exists())
        finally:
            if proc.stdin:
                proc.stdin.close()
            if proc.stdout:
                proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()
            proc.wait(timeout=5)

    def worker_post(self, job_id, action, body, expected=200):
        code, _, result = http_raw(
            f"{self.base_url}/api/worker/jobs/{job_id}/{action}", method="POST",
            headers=self.auth_headers, body=body,
        )
        self.assertEqual(code, expected, result)
        return result

    def claim(self, **options):
        job = self.client.submit_job("demo", **options)
        claimed = self.server.store.claim_next_job("test", 0)
        self.assertEqual(claimed["job_id"], job["job_id"])
        return job["job_id"]

    def test_terminal_callbacks_cannot_change_files_or_status(self):
        for terminal in ("succeeded", "failed", "blocked_user_action", "timeout", "cancelled"):
            with self.subTest(terminal=terminal):
                target = self.tmp_path / terminal
                j = self.claim(output_dir=str(target))
                if terminal == "cancelled":
                    original = self.client.cancel_job(j)
                else:
                    original = self.worker_post(j, "complete", {"status": terminal, "result_markdown": "first"})
                folder = Path(original["job_dir"])
                def snapshot():
                    return {p: p.read_bytes() for root in (folder, target) for p in root.rglob("*") if p.is_file()}
                before = snapshot()
                for status in ("failed", "succeeded"):
                    result = self.worker_post(j, "complete", {
                        "status": status, "images": [{"data_base64": TINY_PNG_B64}],
                        "result_markdown": "second",
                    })
                    self.assertEqual(original, result)
                    self.assertEqual(snapshot(), before)
                self.assertTrue(self.worker_post(j, "heartbeat", {})["should_cancel"])
                self.assertEqual(target.exists(), terminal == "succeeded")

    def test_completion_itself_checks_deadline(self):
        j = self.claim(timeout_sec=2)
        self.server.store._runtime[j]["claimed_mono"] -= 3
        done = self.worker_post(j, "complete", {"status": "succeeded", "result_markdown": "late"})
        self.assertEqual(done["status"], "timeout")
        self.assertIsNone(done["result_path"])

    def test_validate_saved_outputs(self):
        for mode, text, images, expected in (
            ("image", "only text", [], "failed"),
            ("image", "", [{"data_base64": "invalid"}], "failed"),
            ("image", "", [{"data_base64": "SFRNTA=="}], "failed"),
            ("image", "", [{"data_base64": TINY_PNG_B64}], "succeeded"),
            ("text", " ", [], "failed"),
            ("deep_research", "", [], "failed"),
            ("fetch", "", [], "failed"),
            ("fetch", "", [{"data_base64": TINY_PNG_B64}], "succeeded"),
        ):
            with self.subTest(mode=mode, text=text, expected=expected):
                j = self.claim(mode=mode, conversation_url="https://gemini.google.com/app/test")
                done = self.worker_post(j, "complete", {
                    "status": "succeeded", "result_markdown": text, "images": images,
                })
                self.assertEqual(done["status"], expected)
                if expected == "failed":
                    self.assertTrue(done["error"])

    def test_large_image_parts_retry_and_cancel(self):
        j = self.claim(mode="image")
        self.worker_post(j, "heartbeat", {})
        def upload(job, start, data, code=200):
            return self.worker_post(job, "image-part", {
                "index": 0, "offset": start, "data_base64": base64.b64encode(data).decode(),
            }, code)
        upload(j, 1, b"x", 400)
        for _ in range(2):
            self.assertEqual(upload(j, 0, TINY_PNG_BYTES[:10])["offset"], 10)
        offset = upload(j, 10, TINY_PNG_BYTES[10:])["offset"]
        done = self.worker_post(j, "complete", {
            "status": "succeeded", "images": [{"staged_bytes": offset}],
        })
        self.assertEqual(Path(done["images"][0]["path"]).read_bytes(), TINY_PNG_BYTES)
        self.assertNotIn(j, self.server.store._staged)
        j = self.claim(mode="image")
        self.worker_post(j, "heartbeat", {})
        upload(j, 0, TINY_PNG_BYTES)
        self.client.cancel_job(j)
        self.assertNotIn(j, self.server.store._staged)
        upload(j, 0, TINY_PNG_BYTES, 400)

    def cli(self, *args):
        return subprocess.run(
            [sys.executable, str(ROOT / "bridge_cli.py"), "--url", self.base_url,
             "--token-file", str(self.token_file), "--json", *args],
            cwd=self.tmp_path, capture_output=True, encoding="utf-8", timeout=10,
        )

    def test_export_failure_and_cli_retry(self):
        invalid = self.tmp_path / "file"
        invalid.write_text("keep", encoding="utf-8")
        j = self.claim(output_dir=str(invalid))
        done = self.worker_post(j, "complete", {"status": "succeeded", "result_markdown": "saved"})
        self.assertEqual(done["status"], "succeeded")
        self.assertEqual(done["export_status"], "failed")
        self.assertTrue(done["export_error"])
        self.assertEqual(invalid.read_text(), "keep")
        self.assertEqual(Path(done["result_path"]).read_text(), "saved")
        self.assertEqual(self.cli("export", j).returncode, 1)
        exported = self.cli("export", j, "--output-dir", "recovered")
        self.assertEqual(exported.returncode, 0, exported.stderr)
        self.assertEqual(json.loads(exported.stdout)["export_status"], "succeeded")
        directory = self.tmp_path / "recovered"
        self.assertEqual((directory / "result.md").read_text(), "saved")
        self.assertEqual(json.loads((directory / "meta.json").read_text(encoding="utf-8")), self.client.get_job(j))
        self.assertEqual(len(self.client.list_jobs()), 1)

    def test_cli_wait_cancels_queued_and_resolves_output_from_caller(self):
        proc = self.cli("submit", "--prompt", "test", "--output-dir", "out", "--wait", "--timeout", "1")
        self.assertEqual(proc.returncode, 3, proc.stderr)
        job = self.client.get_job(json.loads(proc.stdout)["job_id"])
        self.assertEqual(job["status"], "cancelled")
        self.assertEqual(Path(job["output_dir"]), self.tmp_path.resolve() / "out")
        self.assertIsNone(self.server.store.claim_next_job("mock", 0))

    def test_pause_requeue_preserves_order_and_running_job(self):
        j = self.claim()
        self.client.submit_job("second")
        self.worker_post(j, "requeue", {})
        self.assertEqual(self.client.get_job(j)["status"], "queued")
        self.assertEqual(self.server.store.claim_next_job("mock", 0)["job_id"], j)
        self.worker_post(j, "heartbeat", {})
        self.worker_post(j, "requeue", {})
        self.assertEqual(self.client.get_job(j)["status"], "running")

    def test_second_instance_cannot_recover_live_jobs(self):
        j = self.claim()
        self.worker_post(j, "heartbeat", {})
        meta = self.jobs_dir / j / "meta.json"
        before = meta.read_bytes()
        for port in (0, self.port):
            with self.assertRaises((RuntimeError, OSError)):
                with create_server(port=port, jobs_dir=self.jobs_dir, token_file=self.token_file):
                    self.fail("Duplicate server started")
            self.assertEqual(meta.read_bytes(), before)

    def test_background_launcher_releases_capture_handles_and_rejects_duplicate(self):
        root = self.tmp_path / "separate bridge"
        root.mkdir()
        for name in ("bridge_core.py", "bridge_server.py"):
            shutil.copy2(ROOT / name, root / name)
        command = [sys.executable, str(root / "bridge_server.py")]
        launch = [*command, "--background", "--port", "0"]
        marker = root / "jobs" / ".bridge.instance"
        try:
            subprocess.run(launch, capture_output=True, timeout=10, check=True)
            owner = marker.read_text()
            duplicate = subprocess.run(launch, capture_output=True, timeout=10)
            self.assertNotEqual(duplicate.returncode, 0)
            self.assertEqual(marker.read_text(), owner)
        finally:
            subprocess.run([*command, "--stop"], capture_output=True, timeout=10, check=True)
        self.assertFalse(marker.exists())

    def test_stop_scoped_to_own_directory(self):
        other = self.tmp_path / "other"
        args = [sys.executable, str(ROOT / "bridge_server.py"), "--port", "0",
                "--jobs-dir", str(other), "--token-file", str(self.tmp_path / "other.token")]
        proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            for _ in range(100):
                if (other / ".bridge.instance").exists():
                    break
                time.sleep(0.03)
            self.assertTrue((other / ".bridge.instance").exists())
            subprocess.run([*args, "--stop"], check=True, timeout=8, capture_output=True)
            self.assertEqual(proc.wait(timeout=5), 0)
            self.assertFalse((other / ".bridge.instance").exists())
            self.assertTrue(self.client.health()["ok"])
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5)
            proc.stderr.close()

    def test_extension_manifest_and_files(self) -> None:
        ext_dir = ROOT / "extension"
        manifest = json.loads((ext_dir / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["manifest_version"], 3)
        self.assertEqual(manifest["version"], VERSION)
        self.assertEqual(self.client.health()["version"], VERSION)
        self.assertIn("https://gemini.google.com/*", manifest["host_permissions"])
        self.assertIn("https://*.googleusercontent.com/*", manifest["host_permissions"])
        self.assertIn("http://127.0.0.1/*", manifest["host_permissions"])
        for fname in ("background.js", "content.js", "selectors.js", "popup.html", "popup.js"):
            self.assertTrue((ext_dir / fname).exists(), f"Missing extension file: {fname}")

        bg_js = (ext_dir / "background.js").read_text(encoding="utf-8")
        content_js = (ext_dir / "content.js").read_text(encoding="utf-8")
        sel_js = (ext_dir / "selectors.js").read_text(encoding="utf-8")
        self.assertIn("fetchJobAttachments", bg_js)
        self.assertIn("attachFiles", content_js)
        self.assertIn("waitForAttachmentsUploaded", content_js)
        self.assertIn("attachmentPreviewContainers", sel_js)


if __name__ == "__main__":
    unittest.main()
