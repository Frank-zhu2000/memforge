"""Tests for zero-dependency Python memforge_sdk."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

import pytest

from memforge_sdk import MemForgeApiError, MemForgeClient, MemForgeRewardCallback


def _start_stub_server() -> tuple[HTTPServer, str, list[dict[str, Any]]]:
    recorded: list[dict[str, Any]] = []
    poll_state = {"count": 0}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _handle(self, method: str) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8") if length > 0 else ""
            body = json.loads(raw) if raw.strip() else None
            recorded.append(
                {
                    "method": method,
                    "path": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": body,
                }
            )
            if self.path.endswith("/chat/completions"):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("X-MemForge-Trace-Id", "tr-py-1")
                self.send_header("X-MemForge-Route-Mode", "lora_full")
                self.end_headers()
                self.wfile.write(json.dumps({"id": "cmpl-py-1"}).encode("utf-8"))
                return
            if self.path.endswith("/rewards"):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"recorded": True}).encode("utf-8"))
                return
            if self.path.endswith("/refine"):
                self.send_response(202)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"job_id": "job-py-1", "status": "queued"}).encode("utf-8"))
                return
            if self.path.endswith("/v1/jobs/job-py-1"):
                poll_state["count"] += 1
                status = "succeeded" if poll_state["count"] >= 2 else "running"
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"job_id": "job-py-1", "status": status}).encode("utf-8"))
                return
            if self.path.endswith("/hygiene"):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"dry_run": True, "decayed_edge_ids": []}).encode("utf-8"))
                return
            if self.path.endswith("/api/panel/domains/reload"):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"status": "reloaded", "generation": 2}).encode("utf-8"))
                return
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": "not_found"}).encode("utf-8"))

        def do_GET(self) -> None:
            self._handle("GET")

        def do_POST(self) -> None:
            self._handle("POST")

    srv = HTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, f"http://127.0.0.1:{port}", recorded


def test_python_sdk_end_to_end_and_reward_callback() -> None:
    srv, base_url, recorded = _start_stub_server()
    try:
        client = MemForgeClient(
            proxy_url=base_url,
            ontology_rsi_url=base_url,
            api_key="mf_py_key",
            admin_token="mf_py_admin",
            default_domain_id="sre",
            default_role_id="oncall_responder",
        )

        chat = client.chat_completions({"model": "qwen-plus", "messages": [{"role": "user", "content": "ping"}]})
        assert chat.trace_id == "tr-py-1"
        assert chat.route_mode == "lora_full"
        assert recorded[0]["headers"]["x-memforge-api-key"] == "mf_py_key"
        assert recorded[0]["headers"]["x-memforge-role"] == "oncall_responder"

        cb = MemForgeRewardCallback(client, default_signal_id="mttr_recovery_verified")
        rew = cb.on_verification_result(passed=False, trace_id=chat.trace_id, correction_text="need rollback step")
        assert rew["recorded"] is True
        assert recorded[1]["body"]["reward_score"] == -1.0

        job = client.trigger_refine(evidence_summary="hygiene update")
        done = client.wait_for_job(job["job_id"], poll_interval_sec=0.02)
        assert done["status"] == "succeeded"

        hyg = client.run_hygiene(dry_run=True, stale_days=45)
        assert hyg["dry_run"] is True

        rel = client.reload_domains()
        assert rel["generation"] == 2

        with pytest.raises(MemForgeApiError) as exc_info:
            client.list_domains()
        assert exc_info.value.status == 404
    finally:
        srv.shutdown()
