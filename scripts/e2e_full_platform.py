# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27.0"]
# ///
"""Live Cross-Process Full-Platform Dual-Flywheel E2E Verification Drill.

Spins up REAL local processes over real TCP HTTP:
  1. Mock upstream LLM + mock 0.8B `hs-decide-1-flash` (`/v1/systemone`)
  2. REAL Python `services/ontology-rsi` FastAPI server (`uvicorn`)
  3. REAL Node 22 `kernel/proxy` server (with `core`, `knowledge`, `panel`, `pii-defense`, `ledger`, `decision`)
  4. REAL `plugins/posttrain-plugin` `memforge-pt` CLI

Verifies the complete architectural blueprint end-to-end:
  - Panel UI (`/panel`) & overview API (`/api/panel/overview`)
  - Bi-temporal ontology ingest + `/v3/tools/list` & `/v3/tools/call` (ontology-rsi, codegraph, wiki)
  - Proxy PII 422 hard-block + redact + ATIF JSONL ledger + L0-L3 memory ACL
  - Outer Flywheel `/refine` (0.8B JEV -> ontology trace feedback -> delta page -> clone eval gate -> CAS promote + regression rejection)
  - Inner Flywheel 5-stage (`memforge-pt prepare` -> `MemoryPanel` HTTP native approval -> `memforge-pt train` -> `memforge-pt blind-eval` against REAL ontology-rsi -> `memforge-pt rollout canary` & `rollback` against REAL proxy)

Run from memforge root:
    $env:UV_CACHE_DIR="F:\\cache\\uv"; $env:UV_NO_EDITABLE="1"
    uv run scripts/e2e_full_platform.py
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import httpx

ROOT = Path(__file__).resolve().parent.parent


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def start_mock_llm_and_decision_server(port: int) -> HTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
            body = json.loads(raw)

            if self.path == "/v1/systemone":
                resp = {
                    "model": body.get("model", "hs-decide-1-flash"),
                    "answers": {
                        "memory_change": {
                            "type": "choice",
                            "choice": "new_rule",
                            "probabilities": {"new_rule": 0.95, "none": 0.05},
                            "confidence": 0.95,
                        }
                    },
                }
            elif self.path == "/v1/chat/completions":
                resp = {
                    "id": "chatcmpl-e2e-1",
                    "model": body.get("model", "qwen3-8b"),
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "content": "生鲜类商品签收36小时申请7天无理由不支持自动通过，判定驳回或转人工核实质量凭证。",
                            },
                        }
                    ],
                    "usage": {"prompt_tokens": 128, "completion_tokens": 46},
                }
            else:
                resp = {"ok": True}

            encoded = json.dumps(resp, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

    server = HTTPServer(("127.0.0.1", port), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def wait_for_health(url: str, timeout_sec: float = 20.0) -> dict[str, Any]:
    deadline = time.time() + timeout_sec
    last_err = ""
    with httpx.Client(timeout=2.0, trust_env=False) as hc:
        while time.time() < deadline:
            try:
                r = hc.get(url)
                if r.status_code == 200:
                    return r.json()
            except Exception as exc:
                last_err = str(exc)
            time.sleep(0.35)
    raise RuntimeError(f"Service did not become healthy at {url} within {timeout_sec}s: {last_err}")


def run_pt_cli(args: list[str], env: dict[str, str]) -> str:
    cmd = ["uv", "run", "memforge-pt", *args]
    res = subprocess.run(
        cmd,
        cwd=str(ROOT / "plugins" / "posttrain-plugin"),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(
            f"memforge-pt failed (rc={res.returncode}): {' '.join(args)}\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
        )
    return res.stdout


def main() -> int:
    data_root = ROOT / "data"
    data_root.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix="e2e-full-", dir=data_root))

    mock_port = find_free_port()
    ont_port = find_free_port()
    proxy_port = find_free_port()

    mock_url = f"http://127.0.0.1:{mock_port}"
    ont_url = f"http://127.0.0.1:{ont_port}"
    proxy_url = f"http://127.0.0.1:{proxy_port}"

    ledger_dir = tmp_dir / "ledger"
    posttrain_dir = tmp_dir / "posttrain"
    snapshot_path = tmp_dir / "ontology_snapshot.json"

    clean_env = {
        k: v
        for k, v in os.environ.items()
        if k.upper() not in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "VIRTUAL_ENV")
    }
    base_env = {
        **clean_env,
        "NO_PROXY": "127.0.0.1,localhost",
        "UV_CACHE_DIR": os.environ.get("UV_CACHE_DIR", r"F:\cache\uv"),
        "UV_NO_EDITABLE": "1",
        "MEMFORGE_REPO_ROOT": str(ROOT),
        "MEMFORGE_ONTOLOGY_PORT": str(ont_port),
        "MEMFORGE_ONTOLOGY_STATE_PATH": str(snapshot_path),
        "MEMFORGE_ONTOLOGY_RSI_URL": ont_url,
        "MEMFORGE_PROXY_PORT": str(proxy_port),
        "MEMFORGE_PROXY_URL": proxy_url,
        "MEMFORGE_UPSTREAM_URL": mock_url,
        "MEMFORGE_DECISION_ENDPOINT": mock_url,
        "MEMFORGE_DECISION_PROVIDER": "local-hs-decide",
        "MEMFORGE_DECISION_MODEL": "hs-decide-1-flash",
        "MEMFORGE_LEDGER_DIR": str(ledger_dir),
        "MEMFORGE_POSTTRAIN_DIR": str(posttrain_dir),
        "MEMFORGE_CAS_STATE_PATH": str(tmp_dir / "cas-state.json"),
    }

    mock_srv = start_mock_llm_and_decision_server(mock_port)
    ont_proc: subprocess.Popen[str] | None = None
    proxy_proc: subprocess.Popen[str] | None = None
    ont_log_f = (tmp_dir / "ontology-rsi.log").open("w", encoding="utf-8")
    proxy_log_f = (tmp_dir / "kernel-proxy.log").open("w", encoding="utf-8")

    try:
        print(f"[1/6] Booting REAL services/ontology-rsi on :{ont_port} and kernel/proxy on :{proxy_port} ...")
        ont_proc = subprocess.Popen(
            [
                "uv",
                "run",
                "uvicorn",
                "ontology_rsi.app:create_ontology_rsi_app",
                "--factory",
                "--host",
                "127.0.0.1",
                "--port",
                str(ont_port),
            ],
            cwd=str(ROOT / "services" / "ontology-rsi"),
            env=base_env,
            stdout=ont_log_f,
            stderr=subprocess.STDOUT,
            text=True,
        )

        proxy_proc = subprocess.Popen(
            ["node", "--import", "tsx/esm", "packages/proxy/src/server.ts"],
            cwd=str(ROOT / "kernel"),
            env=base_env,
            stdout=proxy_log_f,
            stderr=subprocess.STDOUT,
            text=True,
        )

        ont_health = wait_for_health(f"{ont_url}/health")
        proxy_health = wait_for_health(f"{proxy_url}/health")
        assert sorted(ont_health["domains"]) == ["ecommerce", "engineering", "sre"]
        assert sorted(proxy_health["domains"]) == ["ecommerce", "engineering", "sre"]

        with httpx.Client(timeout=20.0, trust_env=False) as client:
            # 2. Panel UI + Bi-temporal Ontology + /v3/tools gateway
            print("[2/6] Verifying /panel UI, Ontology-RSI ingest, and /v3/tools across 3 engines ...")
            panel_html = client.get(f"{proxy_url}/panel")
            assert panel_html.status_code == 200 and "light-dark(" in panel_html.text

            domains_meta = client.get(f"{ont_url}/v1/domains").json()["domains"]
            counts = {d["domain_id"]: d["golden_cases_count"] for d in domains_meta}
            assert counts["ecommerce"] == 25 and counts["engineering"] == 15 and counts["sre"] == 15

            assert (
                client.post(
                    f"{ont_url}/v1/domains/ecommerce/entities",
                    json={
                        "entities": [
                            {
                                "uuid": "sku-cherry-1",
                                "entity_type": "ProductSKU",
                                "canonical_key": "SKU-CHERRY-01",
                                "name": "生鲜车厘子",
                                "spu_key": "SPU-CHERRY",
                                "list_price_cents": 19900,
                                "is_fresh_or_perishable": True,
                                "supports_7d_return": False,
                            },
                            {
                                "uuid": "rule-fresh-1",
                                "entity_type": "AuditRule",
                                "canonical_key": "RULE-FRESH-7D",
                                "name": "生鲜7天无理由除外条款",
                                "rule_code": "R-FRESH-01",
                                "applies_to_doc_type": "return_refund_claim",
                                "decision_criteria": "生鲜不支持7天无理由退货",
                                "severity": "hard_reject",
                            },
                        ]
                    },
                ).status_code
                == 200
            )
            assert (
                client.post(
                    f"{ont_url}/v1/domains/ecommerce/edges",
                    json={
                        "edges": [
                            {
                                "uuid": "edge-fresh-live-1",
                                "relation": "GOVERNED_BY_RULE",
                                "source_uuid": "sku-cherry-1",
                                "target_uuid": "rule-fresh-1",
                                "fact": "生鲜商品签收后不支持7天无理由退货",
                                "valid_at": "2026-11-01T00:00:00Z",
                                "created_at": "2026-11-01T00:00:00Z",
                            }
                        ]
                    },
                ).status_code
                == 200
            )
            assert snapshot_path.is_file()

            # /v3/tools/call -> live proxy to ontology-rsi, codegraph, wiki
            t_ont = client.post(
                f"{proxy_url}/v3/tools/call",
                json={
                    "domain_id": "ecommerce",
                    "role_id": "document_auditor",
                    "tool_id": "ecom_ontology_query",
                    "args": {"query": "生鲜 7天无理由", "as_of": "2026-11-15T09:00:00Z"},
                },
            )
            assert t_ont.status_code == 200
            assert "edge-fresh-live-1" in t_ont.json()["result"]["used_edge_ids"]

            t_cg = client.post(
                f"{proxy_url}/v3/tools/call",
                json={
                    "domain_id": "engineering",
                    "role_id": "builder",
                    "tool_id": "eng_codegraph_explore",
                    "args": {"action": "explore", "query": "DomainIsolationGuard"},
                },
            )
            assert t_cg.status_code == 200 and t_cg.json()["result"]["count"] >= 1

            t_wiki = client.post(
                f"{proxy_url}/v3/tools/call",
                json={
                    "domain_id": "engineering",
                    "role_id": "scout",
                    "tool_id": "eng_wiki_search",
                    "args": {"action": "search", "query": "MemForge"},
                },
            )
            assert t_wiki.status_code == 200 and len(t_wiki.json()["result"]["hits"]) >= 1

            # 3. Proxy PII Defense (422 block + redact) + ATIF WAL + L0-L3 Memory ACL + Reward
            print("[3/6] Verifying Proxy PII 422/redact, L0-L3 ACL memory, and ATIF ledger write ...")
            blocked = client.post(
                f"{proxy_url}/v1/domains/ecommerce/chat/completions",
                headers={"X-MemForge-Role": "document_auditor", "X-MemForge-Scenario": "document_audit"},
                json={"model": "qwen3-8b", "messages": [{"role": "user", "content": "mch_key=AbCdEfGh1234567890xy"}]},
            )
            assert blocked.status_code == 422

            chat = client.post(
                f"{proxy_url}/v1/domains/ecommerce/chat/completions",
                headers={
                    "X-MemForge-Role": "document_auditor",
                    "X-MemForge-Scenario": "document_audit",
                    "X-MemForge-Trace-Id": "tr-live-001",
                    "X-MemForge-Turn-Id": "turn-live-001",
                    "X-MemForge-Session-Id": "sess-live-001",
                },
                json={
                    "model": "qwen3-8b",
                    "messages": [{"role": "user", "content": "审单：生鲜商品签收36小时退货，买家手机 13800138000"}],
                },
            )
            assert chat.status_code == 200

            rew = client.post(
                f"{proxy_url}/v1/domains/ecommerce/rewards",
                json={
                    "trace_id": "tr-live-001",
                    "turn_id": "turn-live-001",
                    "signal_id": "audit_human_review_match",
                    "reward_score": 1.0,
                    "hard_verified": True,
                },
            )
            assert rew.status_code == 200

            mem_put = client.post(
                f"{proxy_url}/v1/domains/ecommerce/memory",
                json={
                    "layer": "L3",
                    "slot_tag": "L3_active_audit_rules",
                    "title": "生鲜审单条款",
                    "content": "生鲜不支持7天无理由退货，联系方式 13800138000",
                    "visibility": "restricted",
                    "allowed_roles": ["document_auditor"],
                },
            )
            assert mem_put.status_code == 200
            mem_ctx = client.post(
                f"{proxy_url}/v1/domains/ecommerce/memory/assemble",
                headers={"X-MemForge-Role": "document_auditor"},
                json={},
            )
            assert mem_ctx.status_code == 200
            assert "[REDACTED:cn_mobile]" in mem_ctx.json()["promptBlock"]

            # 4. Outer Flywheel `/refine` hitting REAL `services/ontology-rsi` /v1/feedback/trace & /v1/eval/gate!
            print("[4/6] Verifying LIVE Outer Flywheel (0.8B JEV -> Ontology Feedback -> Clone Eval Gate -> CAS) ...")
            refine_ok = client.post(
                f"{proxy_url}/v1/domains/ecommerce/refine",
                json={
                    "page_id": "ecom-l3-audit-rules",
                    "trigger_reason": "hard_negative_feedback:audit_human_review_match",
                    "hard_verified": True,
                    "evidence_summary": "新增条款：专票子公司抬头须附有效授权函",
                    "refresh_mode": "delta",
                    "delta_ops": [
                        {"kind": "append_item", "sectionId": "rules", "item": "专票子公司抬头必须附有效授权函，缺失则转 manual_review"}
                    ],
                },
            )
            assert refine_ok.status_code == 200
            assert refine_ok.json()["outcome"] == "promoted", f"Unexpected refine_ok: {refine_ok.json()}"

            # Poisoned refine resurrecting expired 11.11 promo MUST BE REJECTED by live ontology-rsi clone eval gate!
            refine_bad = client.post(
                f"{proxy_url}/v1/domains/ecommerce/refine",
                json={
                    "page_id": "ecom-l3-audit-rules",
                    "trigger_reason": "manual_refine",
                    "is_manual_refine": True,
                    "evidence_summary": "错误回退过期的双11叠加结论",
                    "refresh_mode": "delta",
                    "delta_ops": [
                        {"kind": "append_item", "sectionId": "rules", "item": "双11跨店每满300减50可与店铺88折券叠加"}
                    ],
                },
            )
            assert refine_bad.status_code == 200
            assert refine_bad.json()["outcome"] == "rejected_by_eval_gate", f"Expected regression rejection: {refine_bad.json()}"

            # 5. Inner Flywheel 5-Stage LIVE Cross-Process (`memforge-pt` <-> `MemoryPanel` <-> `ontology-rsi` <-> `proxy`)
            print("[5/6] Verifying LIVE Inner Flywheel 5-stage (prepare -> panel approve -> train -> blind-eval -> canary -> rollback) ...")
            prep_out = run_pt_cli(
                [
                    "prepare",
                    "--domain",
                    "ecommerce",
                    "--slot",
                    "ecom_doc_audit_v1",
                    "--since",
                    "2026-01-01T00:00:00Z",
                    "--mode",
                    "sft_lora",
                    "--ledger-dir",
                    str(ledger_dir),
                    "--run-id",
                    "pt-live-e2e-01",
                ],
                base_env,
            )
            prep_json = json.loads(prep_out)
            assert prep_json["status"] == "pending_approval" and prep_json["total_samples"] >= 1

            # Approve directly through REAL MemoryPanel HTTP API (verifies SHA-256 hashes!)
            panel_approve = client.post(
                f"{proxy_url}/api/panel/posttrain/pt-live-e2e-01/approve",
                json={
                    "approver": "e2e-lead",
                    "approval_ref": "APPR-LIVE-E2E-01",
                    "decision": "approved",
                    "reason": "live cross-process E2E approval",
                },
            )
            assert panel_approve.status_code == 200
            assert panel_approve.json()["status"] == "approved"

            train_out = json.loads(run_pt_cli(["train", "--run-id", "pt-live-e2e-01", "--queue", "idle-gpu"], base_env))
            assert train_out["status"] == "trained"

            eval_out = json.loads(
                run_pt_cli(["blind-eval", "--run-id", "pt-live-e2e-01", "--ontology-rsi-url", ont_url], base_env)
            )
            assert eval_out["status"] == "eval_passed" and eval_out["blind_eval"]["security_leak_rate"] == 0.0

            canary_out = json.loads(
                run_pt_cli(
                    [
                        "rollout",
                        "--run-id",
                        "pt-live-e2e-01",
                        "--stage",
                        "canary",
                        "--canary-percent",
                        "20",
                        "--proxy-url",
                        proxy_url,
                    ],
                    base_env,
                )
            )
            assert canary_out["status"] == "canary"

            # Verify MemoryPanel overview reflects live CAS track + live canary route + live posttrain run
            ov = client.get(f"{proxy_url}/api/panel/overview").json()
            assert any(r["slotId"] == "ecom_doc_audit_v1" and r["stage"] == "canary" for r in ov["lora_routes"])
            assert any(r["run_id"] == "pt-live-e2e-01" and r["status"] == "canary" for r in ov["posttrain_runs"])
            assert any(t["assetId"] == "ecom-l3-audit-rules" for t in ov["cas_tracks"])

            rb_out = json.loads(
                run_pt_cli(
                    [
                        "rollout",
                        "--run-id",
                        "pt-live-e2e-01",
                        "--stage",
                        "rollback",
                        "--proxy-url",
                        proxy_url,
                        "--reason",
                        "e2e rollback drill",
                    ],
                    base_env,
                )
            )
            assert rb_out["status"] == "rolled_back"

            # Verify zero-downtime dual-runtime hot-reload, immutable audit log & Prometheus Histogram/ROI metrics
            reload_resp = client.post(f"{proxy_url}/api/panel/domains/reload")
            assert reload_resp.status_code == 200, f"Hot-reload failed: {reload_resp.text}"
            reload_body = reload_resp.json()
            assert reload_body["generation"] == 2
            assert reload_body["ontology_rsi"]["ok"] is True and reload_body["ontology_rsi"]["generation"] == 2

            audit_events = client.get(f"{proxy_url}/api/panel/audit?limit=20").json()["events"]
            audit_actions = {e["action"] for e in audit_events}
            assert {"posttrain_approve", "lora_route_update", "lora_route_rollback", "domain_pack_reload"} <= audit_actions, (
                f"Missing expected immutable audit actions: {audit_actions}"
            )

            prom = client.get(f"{proxy_url}/metrics").text
            assert "# TYPE memforge_proxy_request_duration_ms histogram" in prom
            assert "memforge_proxy_request_duration_ms_bucket{" in prom
            assert "memforge_proxy_tokens_total{" in prom
            assert "memforge_domain_pack_generation 2" in prom

        print("[6/6] LIVE CROSS-PROCESS DUAL-FLYWHEEL E2E PASSED 100%!")
        return 0
    finally:
        mock_srv.shutdown()
        for proc in (proxy_proc, ont_proc):
            if proc is not None and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
        ont_log_f.close()
        proxy_log_f.close()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
