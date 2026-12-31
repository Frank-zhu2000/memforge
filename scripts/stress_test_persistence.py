# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27.0", "falkordb>=1.0.8"]
# ///
"""Production Persistence Stress Test — Real ClickHouse DDL + Real FalkorDB GRAPH.COPY.

Spawns real MemForge `kernel/proxy` (connected to real ClickHouse) and real
`services/ontology-rsi` (connected to real FalkorDB), hammers both with concurrent
dual-domain traffic, and verifies:
  1. ClickHouse 4-table DDL (`shared/contracts/atif_ledger.sql`), exact row counts,
     zero dropped/failed flushes, per-domain MergeTree partitions, and ZERO raw PII rows.
  2. FalkorDB live Cypher entity/edge mirror, millisecond `GRAPH.COPY` / `GRAPH.DELETE`
     p50/p95/p99 latencies under concurrent `/v1/eval/gate` sandboxes, zero production
     graph pollution, and ZERO leaked `eval_*` ephemeral graphs.

Usage:
    $env:UV_CACHE_DIR="F:\\cache\\uv"; $env:UV_NO_EDITABLE="1"
    uv run scripts/stress_test_persistence.py --clickhouse-url http://127.0.0.1:18123 --falkordb-host 127.0.0.1 --falkordb-port 16379
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import statistics
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import httpx
from falkordb import FalkorDB

ROOT = Path(__file__).resolve().parent.parent


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((p / 100.0) * (len(ordered) - 1)))))
    return round(ordered[idx], 2)


def start_mock_upstream_and_decision() -> tuple[ThreadingHTTPServer, int]:
    """Ultra-fast local mock OpenAI + System One (JEV) server for load testing."""

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_POST(self) -> None:
            self.close_connection = True
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            body = json.loads(raw.decode("utf-8") or "{}")

            if self.path.endswith("/v1/chat/completions"):
                payload = {
                    "id": "chatcmpl-stress",
                    "object": "chat.completion",
                    "model": body.get("model", "stress-mock-llm"),
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "content": "manual_review: 需按最新规则核验缺失凭证。",
                            },
                            "finish_reason": "stop",
                        }
                    ],
                    "usage": {"prompt_tokens": 96, "completion_tokens": 24, "total_tokens": 120},
                }
            elif self.path.endswith("/v1/systemone"):
                q_ids = list((body.get("questions") or {"memory_change": {}}).keys())
                payload = {
                    "answers": {
                        qid: {
                            "choice": "conflict",
                            "confidence": 0.89,
                            "probabilities": {
                                "conflict": 0.89,
                                "boundary_change": 0.06,
                                "new_rule": 0.03,
                                "reinforcement": 0.01,
                                "none": 0.01,
                            },
                        }
                        for qid in q_ids
                    }
                }
            else:
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "close")
                self.end_headers()
                return

            encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(encoded)

    class HighBacklogServer(ThreadingHTTPServer):
        request_queue_size = 256
        daemon_threads = True

    server = HighBacklogServer(("127.0.0.1", 0), Handler)
    port = int(server.server_address[1])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port


def wait_for_health(url: str, timeout_sec: float = 30.0) -> dict[str, Any]:
    deadline = time.time() + timeout_sec
    last_err = ""
    with httpx.Client(timeout=3.0, trust_env=False) as hc:
        while time.time() < deadline:
            try:
                r = hc.get(url)
                if r.status_code == 200:
                    return r.json()
            except Exception as exc:
                last_err = str(exc)
            time.sleep(0.35)
    raise RuntimeError(f"Unhealthy {url}: {last_err}")


def ch_query(ch_url: str, sql: str, *, database: str = "memforge", user: str = "default", password: str = "") -> str:
    params: dict[str, str] = {"database": database}
    headers: dict[str, str] = {}
    if user:
        headers["X-ClickHouse-User"] = user
    if password:
        headers["X-ClickHouse-Key"] = password
    with httpx.Client(timeout=15.0, trust_env=False) as hc:
        r = hc.post(ch_url.rstrip("/"), params=params, headers=headers, content=sql.encode("utf-8"))
        r.raise_for_status()
        return r.text.strip()


def main() -> int:
    parser = argparse.ArgumentParser(description="MemForge ClickHouse + FalkorDB production persistence stress test")
    parser.add_argument("--clickhouse-url", default="http://127.0.0.1:18123")
    parser.add_argument("--clickhouse-db", default="memforge")
    parser.add_argument("--clickhouse-user", default="default")
    parser.add_argument("--clickhouse-password", default="")
    parser.add_argument("--falkordb-host", default="127.0.0.1")
    parser.add_argument("--falkordb-port", type=int, default=16379)
    parser.add_argument("--concurrency", type=int, default=16)
    parser.add_argument("--chat-requests", type=int, default=320)
    parser.add_argument("--reward-requests", type=int, default=100)
    parser.add_argument("--decision-requests", type=int, default=60)
    parser.add_argument("--graph-edges", type=int, default=160)
    parser.add_argument("--clone-runs", type=int, default=30)
    args = parser.parse_args()

    # 0. Pre-flight check direct ClickHouse & FalkorDB connectivity
    ch_tables = ch_query(args.clickhouse_url, "SHOW TABLES", database=args.clickhouse_db, user=args.clickhouse_user, password=args.clickhouse_password).splitlines()
    expected_tables = {"atif_trajectories", "decision_gate_logs", "external_reward_events", "cas_asset_versions"}
    assert expected_tables.issubset(set(ch_tables)), f"Missing ClickHouse DDL tables: {expected_tables - set(ch_tables)}"

    # Truncate tables cleanly before run so counts are exact
    for tbl in sorted(expected_tables):
        ch_query(args.clickhouse_url, f"TRUNCATE TABLE IF EXISTS {tbl}", database=args.clickhouse_db, user=args.clickhouse_user, password=args.clickhouse_password)

    fdb = FalkorDB(host=args.falkordb_host, port=args.falkordb_port)
    ping = fdb.connection.execute_command("PING")
    assert ping in (True, b"PONG", "PONG"), f"FalkorDB ping failed: {ping}"
    # Clean any pre-existing test graphs
    for g in fdb.connection.execute_command("GRAPH.LIST") or []:
        gname = g.decode("utf-8") if isinstance(g, bytes) else str(g)
        if gname.startswith(("memforge_", "eval_")):
            fdb.connection.execute_command("GRAPH.DELETE", gname)

    print(f"[Pre-flight] ClickHouse OK (4 DDL tables verified: {sorted(expected_tables)}) | FalkorDB PING OK")

    mock_server, mock_port = start_mock_upstream_and_decision()
    mock_url = f"http://127.0.0.1:{mock_port}"

    data_root = ROOT / "data"
    data_root.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix="stress-persist-", dir=data_root))

    ont_port = find_free_port()
    proxy_port = find_free_port()
    ont_url = f"http://127.0.0.1:{ont_port}"
    proxy_url = f"http://127.0.0.1:{proxy_port}"

    redis_prefix = f"mf-stress-{int(time.time())}"
    child_env = {k: v for k, v in os.environ.items() if k.upper() not in ("VIRTUAL_ENV",)}
    child_env.update(
        {
            "NO_PROXY": "127.0.0.1,localhost",
            "UV_CACHE_DIR": os.environ.get("UV_CACHE_DIR", r"F:\cache\uv"),
            "UV_NO_EDITABLE": "1",
            "MEMFORGE_REPO_ROOT": str(ROOT),
            "MEMFORGE_ONTOLOGY_PORT": str(ont_port),
            "MEMFORGE_ONTOLOGY_RSI_URL": ont_url,
            "MEMFORGE_ONTOLOGY_STATE_PATH": str(tmp_dir / "ontology-snapshot.json"),
            "MEMFORGE_FALKORDB_HOST": args.falkordb_host,
            "MEMFORGE_FALKORDB_PORT": str(args.falkordb_port),
            "MEMFORGE_REDIS_URL": f"redis://{args.falkordb_host}:{args.falkordb_port}",
            "MEMFORGE_REDIS_KEY_PREFIX": redis_prefix,
            "MEMFORGE_PROXY_PORT": str(proxy_port),
            "MEMFORGE_PROXY_URL": proxy_url,
            "MEMFORGE_UPSTREAM_URL": mock_url,
            "MEMFORGE_UPSTREAM_API_KEY": "",
            "MEMFORGE_CLICKHOUSE_URL": args.clickhouse_url,
            "MEMFORGE_CLICKHOUSE_DATABASE": args.clickhouse_db,
            "MEMFORGE_CLICKHOUSE_USER": args.clickhouse_user,
            "MEMFORGE_CLICKHOUSE_PASSWORD": args.clickhouse_password,
            "MEMFORGE_DECISION_PROVIDER": "local-hs-decide",
            "MEMFORGE_DECISION_ENDPOINT": mock_url,
            "MEMFORGE_DECISION_MODEL": "hs-decide-1-flash",
            "MEMFORGE_CAS_STATE_PATH": "",
        }
    )

    ont_proc: subprocess.Popen[str] | None = None
    proxy_proc: subprocess.Popen[str] | None = None
    ont_log_f = (tmp_dir / "ontology-rsi.log").open("w", encoding="utf-8")
    proxy_log_f = (tmp_dir / "kernel-proxy.log").open("w", encoding="utf-8")

    try:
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
            env=child_env,
            stdout=ont_log_f,
            stderr=subprocess.STDOUT,
            text=True,
        )
        proxy_proc = subprocess.Popen(
            ["node", "--import", "tsx/esm", "packages/proxy/src/server.ts"],
            cwd=str(ROOT / "kernel"),
            env=child_env,
            stdout=proxy_log_f,
            stderr=subprocess.STDOUT,
            text=True,
        )

        ont_h = wait_for_health(f"{ont_url}/health")
        proxy_h = wait_for_health(f"{proxy_url}/health")
        assert ont_h["backend"] == "falkordb" and ont_h["falkordb_sync_cypher"] is True, f"Bad ontology health: {ont_h}"
        assert proxy_h["ledger"]["kind"] == "clickhouse", f"Bad proxy ledger health: {proxy_h}"
        assert proxy_h["state_backend"] == "redis", f"Expected Redis shared state backend: {proxy_h}"
        print(
            "[Boot] ontology-rsi (backend=falkordb, sync_cypher=True) & "
            "kernel/proxy (ledger=clickhouse, state_backend=redis) HEALTHY"
        )

        # ═══════════════════════════════════════════════════════════════════════
        # SUITE A: ClickHouse High-Concurrency Write & PII Redaction Stress
        # ═══════════════════════════════════════════════════════════════════════
        chat_latencies: list[float] = []
        t_ch_start = time.perf_counter()

        def do_chat(i: int) -> None:
            domain = "ecommerce" if i % 2 == 0 else "engineering"
            role = "document_auditor" if domain == "ecommerce" else "builder"
            scenario = "document_audit" if domain == "ecommerce" else "code_development"
            sample_text = (
                f"压测工单 #{i}：客户手机 13800138000，核验单据与规则边界。"
                if domain == "ecommerce"
                else f"压测PR #{i}：检测到疑似测试密钥 ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA，请走合规扫描。"
            )
            t0 = time.perf_counter()
            with httpx.Client(timeout=30.0, trust_env=False) as hc:
                r = hc.post(
                    f"{proxy_url}/v1/domains/{domain}/chat/completions",
                    headers={
                        "X-MemForge-Role": role,
                        "X-MemForge-Scenario": scenario,
                        "X-MemForge-Trace-Id": f"tr-stress-{i}",
                        "X-MemForge-Turn-Id": f"turn-stress-{i}",
                        "X-MemForge-Session-Id": f"sess-stress-{i % 32}",
                    },
                    json={
                        "model": "stress-mock-llm",
                        "messages": [
                            {
                                "role": "user",
                                "content": sample_text,
                            }
                        ],
                    },
                )
            assert r.status_code == 200, f"Chat #{i} failed: {r.status_code} {r.text[:200]}"
            chat_latencies.append((time.perf_counter() - t0) * 1000.0)

        def do_reward(i: int) -> None:
            domain = "ecommerce" if i % 2 == 0 else "engineering"
            signal = "audit_human_review_match" if domain == "ecommerce" else "ci_unit_and_lint_pass"
            with httpx.Client(timeout=30.0, trust_env=False) as hc:
                r = hc.post(
                    f"{proxy_url}/v1/domains/{domain}/rewards",
                    json={
                        "trace_id": f"tr-stress-{i}",
                        "turn_id": f"turn-stress-{i}",
                        "signal_id": signal,
                        "reward_score": 1.0 if i % 3 != 0 else -0.5,
                        "hard_verified": True,
                    },
                )
            assert r.status_code == 200, f"Reward #{i} failed: {r.status_code} {r.text[:200]}"

        def do_decision(i: int) -> None:
            domain = "ecommerce" if i % 2 == 0 else "engineering"
            with httpx.Client(timeout=30.0, trust_env=False) as hc:
                r = hc.post(
                    f"{proxy_url}/v1/domains/{domain}/decision/evaluate",
                    json={
                        "trace_id": f"tr-stress-{i}",
                        "turn_id": f"turn-stress-{i}",
                        "gate_type": "jev_l3_change",
                        "state": f"stress state delta #{i}: rule update",
                    },
                )
            assert r.status_code == 200, f"Decision #{i} failed: {r.status_code} {r.text[:200]}"

        with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
            futures = (
                [pool.submit(do_chat, i) for i in range(args.chat_requests)]
                + [pool.submit(do_reward, i) for i in range(args.reward_requests)]
                + [pool.submit(do_decision, i) for i in range(args.decision_requests)]
            )
            for fut in as_completed(futures):
                fut.result()

        # Also exercise Outer Flywheel /refine to produce real cas_asset_versions rows in ClickHouse
        with httpx.Client(timeout=30.0, trust_env=False) as hc:
            for r_idx in range(4):
                ref = hc.post(
                    f"{proxy_url}/v1/domains/ecommerce/refine",
                    headers={"X-MemForge-Role": "document_auditor", "X-MemForge-Scenario": "document_audit"},
                    json={
                        "page_id": f"stress-cas-page-{r_idx}",
                        "trigger_reason": "manual_refine",
                        "is_manual_refine": True,
                        "hard_verified": True,
                        "evidence_summary": f"压测规则变更 #{r_idx}：专票子公司抬头须附有效盖章授权函。",
                        "refresh_mode": "delta",
                        "delta_ops": [
                            {
                                "kind": "append_item",
                                "sectionId": "rules",
                                "item": f"压测规范 #{r_idx}：专票子公司抬头缺授权函转 manual_review",
                            }
                        ],
                    },
                )
                assert ref.status_code == 200, f"Refine #{r_idx} failed: {ref.status_code} {ref.text[:200]}"

            # Deterministic flush into remote ClickHouse
            fl = hc.post(f"{proxy_url}/v1/ledger/flush")
            assert fl.status_code == 200
            ledger_stats = fl.json()["ledger"]

        ch_elapsed = time.perf_counter() - t_ch_start
        assert ledger_stats["droppedRows"] == 0, f"Dropped rows detected: {ledger_stats}"
        assert ledger_stats["failedFlushes"] == 0, f"Failed flushes detected: {ledger_stats}"
        assert ledger_stats["queuedRows"] == 0, f"Unflushed rows remain: {ledger_stats}"

        # Verify exact SQL row counts, zero raw PII, and dual-domain partitions inside ClickHouse
        c_traj = int(ch_query(args.clickhouse_url, "SELECT count() FROM atif_trajectories", database=args.clickhouse_db))
        c_pii = int(
            ch_query(
                args.clickhouse_url,
                "SELECT countIf(position(user_input_redacted, '13800138000') > 0 OR position(user_input_redacted, 'ghp_AAAA') > 0) FROM atif_trajectories",
                database=args.clickhouse_db,
            )
        )
        c_doms = int(ch_query(args.clickhouse_url, "SELECT uniqExact(domain_id) FROM atif_trajectories", database=args.clickhouse_db))
        c_dec = int(ch_query(args.clickhouse_url, "SELECT count() FROM decision_gate_logs", database=args.clickhouse_db))
        c_rew = int(ch_query(args.clickhouse_url, "SELECT count() FROM external_reward_events", database=args.clickhouse_db))
        c_cas = int(ch_query(args.clickhouse_url, "SELECT count() FROM cas_asset_versions", database=args.clickhouse_db))
        parts_info = ch_query(
            args.clickhouse_url,
            "SELECT partition, sum(rows) FROM system.parts WHERE active AND database = 'memforge' AND table = 'atif_trajectories' GROUP BY partition ORDER BY partition",
            database=args.clickhouse_db,
        )

        assert c_traj == args.chat_requests, f"Expected {args.chat_requests} trajectories, got {c_traj}"
        assert c_pii == 0, f"RAW PII LEAKED INTO CLICKHOUSE: {c_pii} rows!"
        assert c_doms == 2, f"Expected 2 isolated domains, got {c_doms}"
        assert c_rew == args.reward_requests, f"Expected {args.reward_requests} rewards, got {c_rew}"
        assert c_dec >= args.decision_requests, f"Expected >={args.decision_requests} decision logs, got {c_dec}"
        assert c_cas >= 4, f"Expected >=4 CAS rows, got {c_cas}"

        total_rows = c_traj + c_dec + c_rew + c_cas
        print(
            f"[Suite A — ClickHouse Stress] PASS | "
            f"total_rows={total_rows} (traj={c_traj}, dec={c_dec}, rew={c_rew}, cas={c_cas}) | "
            f"dropped=0 failed_flushes=0 raw_pii_rows=0 | "
            f"chat_p50={percentile(chat_latencies, 50)}ms p95={percentile(chat_latencies, 95)}ms p99={percentile(chat_latencies, 99)}ms | "
            f"wall={ch_elapsed:.2f}s ({total_rows / ch_elapsed:.1f} rows/s)"
        )
        print(f"      ClickHouse MergeTree partitions (atif_trajectories): {parts_info.replace(chr(10), ' ; ')}")

        # ═══════════════════════════════════════════════════════════════════════
        # SUITE B: FalkorDB Live Cypher Mirror + Millisecond GRAPH.COPY Stress
        # ═══════════════════════════════════════════════════════════════════════
        t_seed = time.perf_counter()
        with httpx.Client(timeout=60.0, trust_env=False) as hc:
            entities_batch = [
                {
                    "uuid": f"sku-stress-{i}",
                    "entity_type": "ProductSKU",
                    "canonical_key": f"sku-stress-{i}",
                    "name": f"压测商品SKU-{i}",
                    "spu_key": f"spu-stress-{i // 4}",
                    "list_price_cents": 19900 + i * 100,
                    "is_fresh_or_perishable": i % 2 == 0,
                }
                for i in range(args.graph_edges)
            ] + [
                {
                    "uuid": "rule-stress-audit-root",
                    "entity_type": "AuditRule",
                    "canonical_key": "RULE_STRESS_AUDIT_ROOT",
                    "name": "压测统一合规审单规则",
                    "rule_code": "RULE_STRESS_AUDIT_ROOT",
                    "applies_to_doc_type": "return_refund_claim",
                    "decision_criteria": "生鲜与专票审单按最新生效条款执行",
                }
            ]
            er = hc.post(f"{ont_url}/v1/domains/ecommerce/entities", json={"entities": entities_batch})
            assert er.status_code == 200, f"Entity seed failed: {er.status_code} {er.text[:200]}"

            edges_batch = [
                {
                    "uuid": f"edge-stress-{i}",
                    "source_uuid": f"sku-stress-{i}",
                    "target_uuid": "rule-stress-audit-root",
                    "relation": "GOVERNED_BY_RULE",
                    "fact": f"压测规则边 #{i}：商品 sku-stress-{i} 受合规模板约束，缺失凭证转 manual_review",
                    "valid_at": "2026-11-01T00:00:00Z",
                    "created_at": "2026-11-01T00:00:00Z",
                }
                for i in range(args.graph_edges)
            ]
            edr = hc.post(f"{ont_url}/v1/domains/ecommerce/edges", json={"edges": edges_batch})
            assert edr.status_code == 200, f"Edge seed failed: {edr.status_code} {edr.text[:200]}"

        seed_sec = time.perf_counter() - t_seed
        prod_before = fdb.connection.execute_command(
            "GRAPH.QUERY", "memforge_ecommerce", "MATCH ()-[r:EVIDENCE]->() RETURN count(r)"
        )
        edges_before = int(prod_before[1][0][0])
        assert edges_before == args.graph_edges, f"Expected {args.graph_edges} edges in FalkorDB, got {edges_before}"
        print(f"[Suite B1 — FalkorDB Cypher Sync] PASS | synced {edges_before} bi-temporal edges in {seed_sec:.2f}s")

        # Run concurrent + sequential `/v1/eval/gate` clone sandboxes with candidate mutations!
        copy_latencies_ms: list[float] = []
        gate_latencies_ms: list[float] = []

        def run_clone_gate(k: int) -> None:
            t0 = time.perf_counter()
            with httpx.Client(timeout=45.0, trust_env=False) as hc:
                r = hc.post(
                    f"{ont_url}/v1/eval/gate",
                    json={
                        "domain_id": "ecommerce",
                        "candidate_asset_id": f"stress-cand-{k}",
                        "candidate_prompt_patch": f"压测安全补丁 #{k}：缺授权函转 manual_review 并列明缺失凭证",
                        "trigger_reason": "stress_clone_sandbox",
                        "candidate_edges": [
                            {
                                "uuid": f"edge-sandbox-only-{k}",
                                "source_uuid": "sku-stress-0",
                                "target_uuid": "rule-stress-audit-root",
                                "relation": "AUDITED_AGAINST",
                                "fact": f"沙盒临时候选边 #{k}（严禁污染生产图）",
                                "valid_at": "2026-11-15T00:00:00Z",
                                "created_at": "2026-11-15T00:00:00Z",
                            }
                        ],
                    },
                )
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            assert r.status_code == 200, f"Eval gate #{k} failed: {r.status_code} {r.text[:250]}"
            body = r.json()
            assert body["clone_backend"] == "falkordb", f"Expected falkordb clone backend, got {body['clone_backend']}"
            assert body["passed"] is True, f"Eval gate #{k} unexpectedly failed: {body['summary']}"
            assert body["clone_copy_ms"] is not None
            copy_latencies_ms.append(float(body["clone_copy_ms"]))
            gate_latencies_ms.append(elapsed_ms)

        with ThreadPoolExecutor(max_workers=6) as pool:
            futs = [pool.submit(run_clone_gate, k) for k in range(args.clone_runs)]
            for fut in as_completed(futs):
                fut.result()

        # Verify ZERO sandbox pollution in FalkorDB production graph AND ZERO leaked `eval_*` graphs!
        prod_after = fdb.connection.execute_command(
            "GRAPH.QUERY", "memforge_ecommerce", "MATCH ()-[r:EVIDENCE]->() RETURN count(r)"
        )
        edges_after = int(prod_after[1][0][0])
        assert edges_after == edges_before, f"POLLUTION DETECTED: edges changed {edges_before} -> {edges_after}"

        remaining_graphs = [
            g.decode("utf-8") if isinstance(g, bytes) else str(g)
            for g in (fdb.connection.execute_command("GRAPH.LIST") or [])
        ]
        leaked_clones = [g for g in remaining_graphs if g.startswith("eval_")]
        assert len(leaked_clones) == 0, f"LEAKED EPHEMERAL CLONES: {leaked_clones}"

        print(
            f"[Suite B2 — FalkorDB GRAPH.COPY Clone Sandbox Stress ({args.clone_runs} runs, 6 concurrent)] PASS | "
            f"GRAPH.COPY (over tunnel) p50={percentile(copy_latencies_ms, 50)}ms p95={percentile(copy_latencies_ms, 95)}ms "
            f"mean={statistics.mean(copy_latencies_ms):.2f}ms | "
            f"full_25case_gate_p50={percentile(gate_latencies_ms, 50)}ms | "
            f"prod_edges={edges_before}->{edges_after} (0 pollution) | leaked_clones=0"
        )

        # ═══════════════════════════════════════════════════════════════════════
        # SUITE C: Direct ClickHouse SQL PostTrain Prepare + Golden Harvest &
        #          Stateless Cold-Start Ontology-RSI Replica #2 Hydration
        # ═══════════════════════════════════════════════════════════════════════
        # C1. Seed 1 hard-verified negative reward with correction_text directly via Proxy & flush to ClickHouse
        with httpx.Client(timeout=30.0, trust_env=False) as hc:
            neg_r = hc.post(
                f"{proxy_url}/v1/domains/ecommerce/rewards",
                json={
                    "trace_id": "tr-stress-0",
                    "turn_id": "turn-stress-0",
                    "signal_id": "audit_human_review_match",
                    "reward_score": -1.0,
                    "hard_verified": True,
                    "correction_text": "压测纠偏：专票子公司抬头缺失盖章授权函必须转 manual_review 并列明缺失凭证。",
                },
            )
            assert neg_r.status_code == 200
            fl2 = hc.post(f"{proxy_url}/v1/ledger/flush")
            assert fl2.status_code == 200

        pt_artifacts = tmp_dir / "pt-ch-artifacts"
        pt_prep = subprocess.run(
            [
                "uv",
                "run",
                "memforge-pt",
                "--repo-root",
                str(ROOT),
                "--artifacts-dir",
                str(pt_artifacts),
                "prepare",
                "--domain",
                "ecommerce",
                "--slot",
                "ecom_doc_audit_v1",
                "--since",
                "2026-01-01T00:00:00Z",
                "--mode",
                "dpo",
                "--clickhouse-url",
                args.clickhouse_url,
                "--clickhouse-database",
                args.clickhouse_db,
                "--run-id",
                "pt-ch-live-01",
            ],
            cwd=str(ROOT / "plugins" / "posttrain-plugin"),
            env=child_env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        assert pt_prep.returncode == 0, f"memforge-pt prepare --clickhouse-url failed: {pt_prep.stderr[:400]}"
        pt_prep_json = json.loads(pt_prep.stdout)
        assert pt_prep_json["status"] == "pending_approval" and pt_prep_json["total_samples"] >= 1

        pt_harv = subprocess.run(
            [
                "uv",
                "run",
                "memforge-pt",
                "--repo-root",
                str(ROOT),
                "--artifacts-dir",
                str(pt_artifacts),
                "harvest-golden",
                "--domain",
                "ecommerce",
                "--since",
                "2026-01-01T00:00:00Z",
                "--clickhouse-url",
                args.clickhouse_url,
                "--clickhouse-database",
                args.clickhouse_db,
            ],
            cwd=str(ROOT / "plugins" / "posttrain-plugin"),
            env=child_env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        assert pt_harv.returncode == 0, f"memforge-pt harvest-golden --clickhouse-url failed: {pt_harv.stderr[:400]}"
        pt_harv_json = json.loads(pt_harv.stdout)
        assert pt_harv_json["newly_harvested"] >= 1
        print(
            f"[Suite C1 — ClickHouse Direct PostTrain Prepare & Golden Harvest] PASS | "
            f"dpo_samples={pt_prep_json['total_samples']} | harvested_golden_candidates={pt_harv_json['newly_harvested']}"
        )

        # C2. Stateless Cold-Start Replica #2: boot fresh ontology-rsi with NO JSON snapshot and verify FalkorDB Cypher hydration + query!
        ont2_port = find_free_port()
        ont2_url = f"http://127.0.0.1:{ont2_port}"
        ont2_env = {**child_env, "MEMFORGE_ONTOLOGY_PORT": str(ont2_port), "MEMFORGE_ONTOLOGY_STATE_PATH": ""}
        ont2_log_f = (tmp_dir / "ontology-rsi-replica2.log").open("w", encoding="utf-8")
        ont2_proc = subprocess.Popen(
            [
                "uv",
                "run",
                "uvicorn",
                "ontology_rsi.app:create_ontology_rsi_app",
                "--factory",
                "--host",
                "127.0.0.1",
                "--port",
                str(ont2_port),
            ],
            cwd=str(ROOT / "services" / "ontology-rsi"),
            env=ont2_env,
            stdout=ont2_log_f,
            stderr=subprocess.STDOUT,
            text=True,
        )
        try:
            h2 = wait_for_health(f"{ont2_url}/health")
            assert h2["query_backend"] == "falkordb_cypher", f"Expected falkordb_cypher, got {h2}"
            assert int(h2["falkordb_hydrated_items"]) >= args.graph_edges, f"Incomplete hydration: {h2}"
            with httpx.Client(timeout=30.0, trust_env=False) as hc:
                q2 = hc.post(
                    f"{ont2_url}/v1/domains/ecommerce/query",
                    json={"query": "压测规则边 合规模板 manual_review", "as_of": "2026-11-15T00:00:00Z", "top_k": 5},
                )
            assert q2.status_code == 200, f"Replica #2 Cypher query failed: {q2.status_code} {q2.text[:200]}"
            q2_json = q2.json()
            assert q2_json["query_backend"] == "falkordb_cypher"
            assert len(q2_json["visible_edges"]) >= 1
            print(
                f"[Suite C2 — Stateless FalkorDB Cold-Start Replica #2] PASS | "
                f"hydrated_items={h2['falkordb_hydrated_items']} (zero JSON snapshot) | "
                f"query_backend={q2_json['query_backend']} | visible_edges={len(q2_json['visible_edges'])}"
            )
        finally:
            if ont2_proc.poll() is None:
                ont2_proc.terminate()
                try:
                    ont2_proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    ont2_proc.kill()
            ont2_log_f.close()

        # C3. Stateless Cold-Start Kernel Replica #2: boot fresh kernel/proxy connected to REAL Redis/FalkorDB
        # with ZERO local cas-state.json, verify hydrated CAS tracks & L0 memories + live atomic hot-reload + Histogram/ROI metrics!
        proxy2_port = find_free_port()
        proxy2_url = f"http://127.0.0.1:{proxy2_port}"
        proxy2_env = {
            **child_env,
            "MEMFORGE_PROXY_PORT": str(proxy2_port),
            "MEMFORGE_PROXY_URL": proxy2_url,
            "MEMFORGE_CAS_STATE_PATH": "",
        }
        proxy2_log_f = (tmp_dir / "kernel-proxy-replica2.log").open("w", encoding="utf-8")
        proxy2_proc = subprocess.Popen(
            ["node", "--import", "tsx/esm", "packages/proxy/src/server.ts"],
            cwd=str(ROOT / "kernel"),
            env=proxy2_env,
            stdout=proxy2_log_f,
            stderr=subprocess.STDOUT,
            text=True,
        )
        try:
            ph2 = wait_for_health(f"{proxy2_url}/health")
            assert ph2["state_backend"] == "redis", f"Replica #2 expected redis state backend: {ph2}"
            with httpx.Client(timeout=30.0, trust_env=False) as hc:
                ov2 = hc.get(f"{proxy2_url}/api/panel/overview")
                assert ov2.status_code == 200
                ov2_json = ov2.json()
                cas_ids = {t["assetId"] for t in ov2_json["cas_tracks"]}
                assert "stress-cas-page-0" in cas_ids, f"Replica #2 missed Redis-hydrated CAS tracks: {cas_ids}"
                assert int(ov2_json["memory_layers"]["L0"]) >= args.chat_requests, (
                    f"Replica #2 missed Redis-hydrated L0 memories: {ov2_json['memory_layers']}"
                )

                # Zero-downtime hot-reload across both Kernel Replica #2 and Ontology-RSI
                rel = hc.post(f"{proxy2_url}/api/panel/domains/reload")
                assert rel.status_code == 200, f"Hot-reload failed: {rel.status_code} {rel.text[:200]}"
                rel_json = rel.json()
                assert rel_json["generation"] == 2
                assert rel_json["ontology_rsi"]["ok"] is True and rel_json["ontology_rsi"]["generation"] == 2

                # Flush audit record into ClickHouse and verify ClickHouse-backed historical audit pagination!
                assert hc.post(f"{proxy2_url}/v1/ledger/flush").status_code == 200
                ch_audit = hc.get(f"{proxy2_url}/api/panel/audit?source=clickhouse&action=domain_pack_reload&limit=10")
                assert ch_audit.status_code == 200
                ch_audit_json = ch_audit.json()
                assert ch_audit_json["source"] == "clickhouse", f"Expected ClickHouse audit source: {ch_audit_json}"
                assert len(ch_audit_json["events"]) >= 1, f"ClickHouse admin_audit_logs query empty: {ch_audit_json}"

                # Check Prometheus Histogram buckets & ROI telemetry on Replica #1
                m1 = hc.get(f"{proxy_url}/metrics")
                assert m1.status_code == 200
                m1_text = m1.text
                assert "# TYPE memforge_proxy_request_duration_ms histogram" in m1_text
                assert 'memforge_proxy_request_duration_ms_bucket{' in m1_text
                assert "memforge_proxy_route_requests_total{" in m1_text
                assert "memforge_proxy_tokens_total{" in m1_text
                assert 'memforge_state_backend_info{kind="redis"} 1' in m1_text
            print(
                f"[Suite C3 — Stateless Redis Kernel Replica #2 + Dual-Runtime Hot-Reload + Histogram] PASS | "
                f"hydrated_cas_tracks={len(cas_ids)} hydrated_l0={ov2_json['memory_layers']['L0']} | "
                f"reload_gen=2 (kernel+ontology)"
            )
        finally:
            if proxy2_proc.poll() is None:
                proxy2_proc.terminate()
                try:
                    proxy2_proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proxy2_proc.kill()
            proxy2_log_f.close()
            # Clean up Redis stress keys so DB stays tidy
            for suffix in ("cas:tracks", "memory:items", "proxy:routes", "refine:jobs"):
                try:
                    fdb.connection.execute_command("DEL", f"{redis_prefix}:{suffix}")
                except Exception:
                    pass

        print("PRODUCTION PERSISTENCE STRESS TEST PASSED 100%!")
        return 0
    finally:
        mock_server.shutdown()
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
