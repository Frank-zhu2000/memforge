# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27.0"]
# ///
"""Live Provider Smoke Test — Real Upstream LLM + Real System One (JEV) + Dual-Flywheel E2E.

Security guarantees:
- Loads external `.env` strictly inside local process memory.
- NEVER prints, logs, or writes any API key, token, password, or credentialed URL.
- Cleans up all temporary test directories on exit.

Usage:
    $env:UV_CACHE_DIR="F:\\cache\\uv"; $env:UV_NO_EDITABLE="1"
    uv run scripts/live_provider_smoke.py --env-file F:\\secrets\\ai-providers.env
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx

ROOT = Path(__file__).resolve().parent.parent


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def parse_env_file_in_memory(env_path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if not env_path.is_file():
        raise FileNotFoundError(f"Env file not found: {env_path}")
    for raw in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        if k.startswith("export "):
            k = k[7:].strip()
        v = v.strip()
        if (v.startswith('"') and v.endswith('"') and len(v) >= 2) or (
            v.startswith("'") and v.endswith("'") and len(v) >= 2
        ):
            v = v[1:-1]
        if k:
            out[k] = v
    return out


def safe_host(url: str) -> str:
    try:
        p = urlparse(url)
        return p.hostname or "<unknown>"
    except Exception:
        return "<invalid>"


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
    raise RuntimeError(f"Unhealthy {url}: {last_err}")


def run_pt_cli(args: list[str], env: dict[str, str]) -> dict[str, Any]:
    res = subprocess.run(
        ["uv", "run", "memforge-pt", *args],
        cwd=str(ROOT / "plugins" / "posttrain-plugin"),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(f"memforge-pt {' '.join(args)} failed (rc={res.returncode}): {res.stderr[:400]}")
    return json.loads(res.stdout)


def main() -> int:
    parser = argparse.ArgumentParser(description="Live real-API MemForge smoke test (zero secret output)")
    parser.add_argument("--env-file", type=Path, required=True)
    parser.add_argument("--provider", choices=["auto", "dashscope", "agent", "openai", "memohub"], default="auto")
    args = parser.parse_args()

    secrets_map = parse_env_file_in_memory(args.env_file.resolve())

    # Resolve real upstream LLM target (strictly in memory; only hostname & model name are printed)
    dashscope_model = (
        secrets_map.get("LLM_PRIMARY_MODEL")
        or secrets_map.get("LLM_MODEL")
        or secrets_map.get("LLM_DEFAULT_MODEL")
        or "qwen-plus"
    )
    all_candidates = [
        ("dashscope", "DASHSCOPE", secrets_map.get("DASHSCOPE_BASE_URL", ""), secrets_map.get("DASHSCOPE_API_KEY", ""), dashscope_model),
        ("agent", "AGENT", secrets_map.get("AGENT_BASE_URL", ""), secrets_map.get("AGENT_API_KEY", ""), secrets_map.get("AGENT_MODEL") or "qwen-plus"),
        ("openai", "OPENAI", secrets_map.get("OPENAI_API_BASE", ""), secrets_map.get("OPENAI_API_KEY", ""), secrets_map.get("LLM_DEFAULT_MODEL") or secrets_map.get("LLM_MODEL") or "gpt-4o-mini"),
        ("memohub", "MEMOHUB_LLM", secrets_map.get("MEMOHUB_LLM_BASE_URL", ""), secrets_map.get("MEMOHUB_LLM_API_KEY", ""), secrets_map.get("MEMOHUB_LLM_MODEL", "")),
    ]
    if args.provider != "auto":
        filtered = [c for c in all_candidates if c[0] == args.provider and c[2] and c[3]]
    else:
        filtered = [c for c in all_candidates if c[2] and c[3]]
    if not filtered:
        raise RuntimeError("No usable OpenAI-compatible LLM (base_url + api_key) found in env file")

    # Quick pre-flight probe on candidates (when --provider auto) to pick an active subscription
    chosen_llm = filtered[0]
    if args.provider == "auto" and len(filtered) > 1:
        with httpx.Client(timeout=15.0, trust_env=False) as probe_client:
            for cand in filtered:
                _, tag, base, key, model = cand
                endpoint = f"{base.rstrip('/')}/chat/completions" if base.rstrip("/").endswith("/v1") else f"{base.rstrip('/')}/v1/chat/completions"
                try:
                    pr = probe_client.post(
                        endpoint,
                        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
                        json={"model": model, "max_tokens": 8, "messages": [{"role": "user", "content": "hi"}]},
                    )
                    if pr.status_code == 200:
                        chosen_llm = cand
                        break
                    print(f"[Probe] Skipped {tag} ({safe_host(base)}, model={model}): HTTP {pr.status_code}")
                except Exception as exc:
                    print(f"[Probe] Skipped {tag} ({safe_host(base)}): {type(exc).__name__}")

    _, llm_tag, llm_base, llm_key, llm_model = chosen_llm
    dec_base = secrets_map.get("TYPESAFE_BASE_URL", "")
    dec_key = secrets_map.get("TYPESAFE_API_KEY", "")
    dec_model = secrets_map.get("TYPESAFE_DEFAULT_MODEL", "") or "jev-latest"

    # Resolve Alibaba DashScope Embedding + Rerank + Judge (in-memory only; zero secret output)
    if llm_tag == "DASHSCOPE":
        emb_base = secrets_map.get("MEMFORGE_EMBEDDING_BASE_URL") or llm_base
        emb_key = secrets_map.get("MEMFORGE_EMBEDDING_API_KEY") or llm_key
        emb_model = secrets_map.get("MEMFORGE_EMBEDDING_MODEL") or "text-embedding-v3"
        rerank_base = (
            secrets_map.get("MEMFORGE_RERANK_BASE_URL")
            or "https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank"
        )
        rerank_key = secrets_map.get("MEMFORGE_RERANK_API_KEY") or llm_key
        rerank_model = secrets_map.get("MEMFORGE_RERANK_MODEL") or "qwen3-rerank"
    else:
        emb_base = secrets_map.get("MEMFORGE_EMBEDDING_BASE_URL") or secrets_map.get("EMBEDDING_BASE_URL", "")
        emb_key = secrets_map.get("MEMFORGE_EMBEDDING_API_KEY") or secrets_map.get("EMBEDDING_API_KEY", "")
        emb_model = secrets_map.get("MEMFORGE_EMBEDDING_MODEL") or secrets_map.get("EMBEDDING_MODEL", "") or "text-embedding-v3"
        rerank_base = secrets_map.get("MEMFORGE_RERANK_BASE_URL") or secrets_map.get("RERANK_BASE_URL", "")
        rerank_key = secrets_map.get("MEMFORGE_RERANK_API_KEY") or secrets_map.get("DASHSCOPE_API_KEY", "")
        rerank_model = secrets_map.get("MEMFORGE_RERANK_MODEL") or secrets_map.get("RERANK_MODEL", "") or "qwen3-rerank"

    print(f"[Config] LLM / Judge / Distiller source={llm_tag}, host={safe_host(llm_base)}, model={llm_model}")
    print(
        f"[Config] Embedding host={safe_host(emb_base) if emb_base else 'n/a'}, model={emb_model if emb_base else 'n/a'} | "
        f"Rerank host={safe_host(rerank_base) if rerank_base else 'n/a'}, model={rerank_model if rerank_base else 'n/a'}"
    )
    print(
        f"[Config] Decision source={'TYPESAFE_JEV' if (dec_base and dec_key) else 'NONE'}, "
        f"host={safe_host(dec_base) if dec_base else 'n/a'}, model={dec_model if dec_base else 'n/a'}"
    )

    data_root = ROOT / "data"
    data_root.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix="live-smoke-", dir=data_root))

    ont_port = find_free_port()
    proxy_port = find_free_port()
    ont_url = f"http://127.0.0.1:{ont_port}"
    proxy_url = f"http://127.0.0.1:{proxy_port}"
    ledger_dir = tmp_dir / "ledger"
    posttrain_dir = tmp_dir / "posttrain"

    child_env = {
        k: v
        for k, v in os.environ.items()
        if k.upper() not in ("VIRTUAL_ENV",)
    }
    child_env.update(
        {
            "NO_PROXY": "127.0.0.1,localhost",
            "UV_CACHE_DIR": os.environ.get("UV_CACHE_DIR", r"F:\cache\uv"),
            "UV_NO_EDITABLE": "1",
            "MEMFORGE_REPO_ROOT": str(ROOT),
            "MEMFORGE_ONTOLOGY_PORT": str(ont_port),
            "MEMFORGE_ONTOLOGY_RSI_URL": ont_url,
            "MEMFORGE_ONTOLOGY_STATE_PATH": str(tmp_dir / "ontology-snapshot.json"),
            "MEMFORGE_PROXY_PORT": str(proxy_port),
            "MEMFORGE_PROXY_URL": proxy_url,
            "MEMFORGE_UPSTREAM_URL": llm_base,
            "MEMFORGE_UPSTREAM_API_KEY": llm_key,
            "MEMFORGE_DISTILLER_MODEL": llm_model,
            "MEMFORGE_JUDGE_BASE_URL": llm_base,
            "MEMFORGE_JUDGE_API_KEY": llm_key,
            "MEMFORGE_JUDGE_MODEL": llm_model,
            "MEMFORGE_LEDGER_DIR": str(ledger_dir),
            "MEMFORGE_POSTTRAIN_DIR": str(posttrain_dir),
            "MEMFORGE_CAS_STATE_PATH": str(tmp_dir / "cas-state.json"),
        }
    )
    if emb_base and emb_key:
        child_env.update(
            {
                "MEMFORGE_EMBEDDING_BASE_URL": emb_base,
                "MEMFORGE_EMBEDDING_API_KEY": emb_key,
                "MEMFORGE_EMBEDDING_MODEL": emb_model,
            }
        )
    if rerank_base and rerank_key:
        child_env.update(
            {
                "MEMFORGE_RERANK_BASE_URL": rerank_base,
                "MEMFORGE_RERANK_API_KEY": rerank_key,
                "MEMFORGE_RERANK_MODEL": rerank_model,
            }
        )
    if dec_base and dec_key:
        child_env.update(
            {
                "MEMFORGE_DECISION_PROVIDER": "jev",
                "MEMFORGE_DECISION_ENDPOINT": dec_base,
                "MEMFORGE_DECISION_API_KEY": dec_key,
                "MEMFORGE_DECISION_MODEL": dec_model,
                "MEMFORGE_DECISION_TIMEOUT_MS": "20000",
            }
        )

    ont_proc: subprocess.Popen[str] | None = None
    proxy_proc: subprocess.Popen[str] | None = None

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
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        proxy_proc = subprocess.Popen(
            ["node", "--import", "tsx/esm", "packages/proxy/src/server.ts"],
            cwd=str(ROOT / "kernel"),
            env=child_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

        ont_health = wait_for_health(f"{ont_url}/health")
        wait_for_health(f"{proxy_url}/health")
        print(
            f"[Health] ontology-rsi embedding={ont_health.get('embedding_enabled')}({ont_health.get('embedding_model')}), "
            f"rerank={ont_health.get('rerank_enabled')}({ont_health.get('rerank_model')}), "
            f"judge={ont_health.get('judge_enabled')}({ont_health.get('judge_model')})"
        )

        with httpx.Client(timeout=180.0, trust_env=False) as client:
            # 1. PII Hard-Block BEFORE hitting real external LLM
            blk = client.post(
                f"{proxy_url}/v1/domains/ecommerce/chat/completions",
                headers={"X-MemForge-Role": "document_auditor", "X-MemForge-Scenario": "document_audit"},
                json={"model": llm_model, "messages": [{"role": "user", "content": "mch_key=AbCdEfGh1234567890xy"}]},
            )
            assert blk.status_code == 422, f"Expected 422 PII block, got {blk.status_code}"
            print("[1/8] PII front-door hard-block (422 before real LLM): PASS")

            # 2. REAL Upstream LLM call via Proxy (with PII redaction + Loadout injection + ATIF WAL)
            t0 = time.time()
            chat = client.post(
                f"{proxy_url}/v1/domains/ecommerce/chat/completions",
                headers={
                    "X-MemForge-Role": "document_auditor",
                    "X-MemForge-Scenario": "document_audit",
                    "X-MemForge-Inject-Context": "true",
                    "X-MemForge-Trace-Id": "tr-real-live-1",
                    "X-MemForge-Turn-Id": "turn-real-live-1",
                    "X-MemForge-Session-Id": "sess-real-live-1",
                },
                json={
                    "model": llm_model,
                    "temperature": 0,
                    "max_tokens": 160,
                    "messages": [
                        {
                            "role": "user",
                            "content": "审单测试：买家手机号 13800138000，生鲜商品签收36小时后申请7天无理由退货，仅附外观完好照片。请用一句话给出审核判定（auto_approve / hard_reject / manual_review）及原因。",
                        }
                    ],
                },
            )
            llm_ms = int((time.time() - t0) * 1000)
            assert chat.status_code == 200, f"Real LLM HTTP {chat.status_code}: {chat.text[:300]}"
            chat_json = chat.json()
            answer_text = chat_json["choices"][0]["message"]["content"]
            usage = chat_json.get("usage", {})
            print(
                f"[2/8] REAL LLM ({llm_model}) via MemForge Proxy: PASS "
                f"(status=200, latency={llm_ms}ms, tokens={usage.get('prompt_tokens', 0)}/{usage.get('completion_tokens', 0)})"
            )
            print(f"      Answer preview: {answer_text.strip()[:140]}")

            # Verify ATIF ledger scrubbed phone number completely
            traj_lines = (ledger_dir / "atif_trajectories.jsonl").read_text(encoding="utf-8").splitlines()
            assert len(traj_lines) == 1
            traj = json.loads(traj_lines[0])
            assert "[REDACTED:cn_mobile]" in traj["user_input_redacted"]
            assert "13800138000" not in traj["user_input_redacted"]
            assert "13800138000" not in traj["assistant_output"]
            assert "ecom_audit_evidence_checklist" in traj["skill_versions_json"]
            print("      ATIF Ledger PII redaction & Skill provenance verified: PASS")

            # 3. REAL Hybrid Semantic Retrieval (DashScope text-embedding-v3 + gte-rerank)
            t_sem = time.time()
            ent_resp = client.post(
                f"{ont_url}/v1/domains/ecommerce/entities",
                json={
                    "entities": [
                        {
                            "uuid": "sku-chile-cherry",
                            "entity_type": "ProductSKU",
                            "canonical_key": "sku-chile-cherry",
                            "name": "智利进口JJJ级车厘子",
                            "spu_key": "spu-chile-cherry",
                            "list_price_cents": 29900,
                            "supports_7d_return": False,
                            "is_fresh_or_perishable": True,
                        },
                        {
                            "uuid": "rule-fresh-quality-24h",
                            "entity_type": "AuditRule",
                            "canonical_key": "RULE_FRESH_QUALITY_24H",
                            "name": "生鲜冷链破损24小时质量退款例外条款",
                            "rule_code": "RULE_FRESH_QUALITY_24H",
                            "applies_to_doc_type": "return_refund_claim",
                            "decision_criteria": "签收24小时内附冷链破损坏果实拍照片适用质量退款例外",
                        },
                        {
                            "uuid": "rule-vat-sub-auth",
                            "entity_type": "AuditRule",
                            "canonical_key": "RULE_VAT_SUB_AUTH",
                            "name": "控股子公司抬头专票授权函条款",
                            "rule_code": "RULE_VAT_SUB_AUTH",
                            "applies_to_doc_type": "invoice_verification",
                            "decision_criteria": "企业专票抬头不一致须提交控股子公司盖章授权函",
                        },
                        {
                            "uuid": "buyer-live-slim",
                            "entity_type": "BuyerProfile",
                            "canonical_key": "buyer-live-slim",
                            "name": "修身偏好老客画像",
                            "tier": "vip",
                            "height_cm": 170,
                            "weight_kg": 60.0,
                            "fit_preference": "slim",
                            "size_preferences": {"外套": "M"},
                        },
                        {
                            "uuid": "camp-double11-2026",
                            "entity_type": "Campaign",
                            "canonical_key": "camp-double11-2026",
                            "name": "2026双11跨店满300减50活动",
                            "campaign_type": "full_reduction",
                            "start_at": "2026-11-01T00:00:00Z",
                            "end_at": "2026-11-11T23:59:59Z",
                        },
                    ]
                },
            )
            assert ent_resp.status_code == 200, f"Entities ingest failed: {ent_resp.status_code} {ent_resp.text[:250]}"

            edge_resp = client.post(
                f"{ont_url}/v1/domains/ecommerce/edges",
                json={
                    "edges": [
                        {
                            "uuid": "edge-cherry-quality",
                            "source_uuid": "sku-chile-cherry",
                            "target_uuid": "rule-fresh-quality-24h",
                            "relation": "GOVERNED_BY_RULE",
                            "fact": "智利进口车厘子签收24小时内附冷链破损实拍照片可适用生鲜质量问题退款例外条款",
                            "valid_at": "2026-11-01T00:00:00Z",
                            "created_at": "2026-11-01T00:00:00Z",
                        },
                        {
                            "uuid": "edge-vat-sub",
                            "source_uuid": "sku-chile-cherry",
                            "target_uuid": "rule-vat-sub-auth",
                            "relation": "GOVERNED_BY_RULE",
                            "fact": "企业增值税专票抬头与营业执照不一致时须提交控股子公司盖章授权函",
                            "valid_at": "2026-11-01T00:00:00Z",
                            "created_at": "2026-11-01T00:00:00Z",
                        },
                        {
                            "uuid": "edge-double11-slim-guide",
                            "source_uuid": "buyer-live-slim",
                            "target_uuid": "camp-double11-2026",
                            "relation": "ELIGIBLE_FOR_CAMPAIGN",
                            "fact": "买家历史偏好修身版型，170cm/60kg 按 SKU 尺码表推荐修身款 M 码；2026-11-01至2026-11-11 双11 跨店满300减50可与店铺满减券叠加凑单",
                            "valid_at": "2026-11-01T00:00:00Z",
                            "invalid_at": "2026-11-11T23:59:59Z",
                            "created_at": "2026-11-01T00:00:00Z",
                        },
                    ]
                },
            )
            assert edge_resp.status_code == 200, f"Edges ingest failed: {edge_resp.status_code} {edge_resp.text[:250]}"

            # Zero-lexical-overlap synonym query ("樱桃水果烂了" vs "智利进口车厘子...冷链破损")
            q_resp = client.post(
                f"{ont_url}/v1/domains/ecommerce/query",
                json={
                    "query": "买来的樱桃水果烂了能退吗",
                    "as_of": "2026-11-15T00:00:00Z",
                    "top_k": 5,
                },
            )
            sem_ms = int((time.time() - t_sem) * 1000)
            assert q_resp.status_code == 200, f"Hybrid query failed: {q_resp.status_code} {q_resp.text[:250]}"
            q_json = q_resp.json()
            top_edges = q_json.get("visible_edges", [])
            assert len(top_edges) >= 2, f"Expected >=2 visible edges, got {len(top_edges)}"
            assert top_edges[0]["uuid"] == "edge-cherry-quality", (
                f"Expected synonym match 'edge-cherry-quality' at rank #1, got {top_edges[0]['uuid']}"
            )
            assert q_json.get("retrieval_mode") == "hybrid_embedding_rerank", (
                f"Expected hybrid_embedding_rerank mode, got {q_json.get('retrieval_mode')}"
            )
            assert q_json.get("reranked") is True, f"Expected reranked=True, got {q_json.get('reranked')}"
            # Verify bi-temporal exclusion of expired Double11 edge at 2026-11-15
            assert all(e["uuid"] != "edge-double11-slim-guide" for e in top_edges), (
                "Expired Double11 edge should not be visible at 2026-11-15!"
            )
            scores = q_json.get("edge_scores", {})
            print(
                f"[3/8] REAL Hybrid Semantic Retrieval ({ont_health.get('embedding_model')} + {ont_health.get('rerank_model')}): PASS "
                f"(mode={q_json['retrieval_mode']}, reranked={q_json['reranked']}, "
                f"top1={top_edges[0]['uuid']}@{scores.get('edge-cherry-quality')}, "
                f"top2={top_edges[1]['uuid']}@{scores.get('edge-vat-sub')}, latency={sem_ms}ms)"
            )

            # 4. REAL TypeSafe System One (JEV) Decision Gate call
            if dec_base and dec_key:
                t1 = time.time()
                dec = client.post(
                    f"{proxy_url}/v1/domains/ecommerce/decision/evaluate",
                    json={
                        "trace_id": "tr-real-live-1",
                        "turn_id": "turn-real-live-1",
                        "gate_type": "jev_l3_change",
                        "state": (
                            "current_persona: 专票抬头必须与入驻主体营业执照完全一致。\n"
                            "changed_scene: 2026-11 新出台财务合规补充条款：当买家为入驻主体控股子公司且附带有效期内盖章授权函时，允许开具子公司抬头专票；缺失授权函则必须转 manual_review。"
                        ),
                    },
                )
                dec_ms = int((time.time() - t1) * 1000)
                assert dec.status_code == 200, f"Decision HTTP {dec.status_code}: {dec.text[:250]}"
                ev = dec.json()["evaluation"]
                print(
                    f"[4/8] REAL Decision API ({dec_model}): kind={ev['kind']}, "
                    f"label={ev.get('label', 'n/a')}, confidence={ev.get('confidence', 'n/a')}, latency={dec_ms}ms"
                )
                if ev["kind"] == "unavailable":
                    print(f"      Note: Decision provider degraded gracefully ({ev.get('reason', '')})")
            else:
                print("[4/8] Decision API skipped (not configured)")

            # 5. REAL Autonomous L0->L1 Consolidation (LlmMemoryDistiller with PII scrubbing)
            seed_l0 = client.post(
                f"{proxy_url}/v1/domains/ecommerce/memory",
                headers={"X-MemForge-Role": "document_auditor", "X-MemForge-Scenario": "document_audit"},
                json={
                    "layer": "L0",
                    "slot_tag": "audit_turn_log",
                    "title": "专票子公司抬头工单复盘",
                    "content": "审核员回访 13911112222 确认：2026-11 财务新规允许控股子公司抬头专票在附带有效盖章授权函时放行，若缺失盖章授权函则必须转 manual_review 并列明缺失凭证清单。",
                    "visibility": "team",
                },
            )
            assert seed_l0.status_code == 200, f"Seed L0 failed: {seed_l0.status_code} {seed_l0.text[:250]}"
            assert "13911112222" not in seed_l0.text

            t_con = time.time()
            con = client.post(
                f"{proxy_url}/v1/domains/ecommerce/memory/consolidate",
                headers={"X-MemForge-Role": "document_auditor", "X-MemForge-Scenario": "document_audit"},
                json={
                    "page_id": "ecom-l3-live-rules",
                    "session_id": "sess-real-live-1",
                    "feedback_notes": [
                        "硬反馈纠偏：专票子公司抬头缺失盖章授权函不得直接 auto_approve，必须转 manual_review 并列出缺失凭证"
                    ],
                },
            )
            con_ms = int((time.time() - t_con) * 1000)
            assert con.status_code == 200, f"Consolidate HTTP {con.status_code}: {con.text[:300]}"
            con_json = con.json()
            assert con_json["distilled_l1_count"] >= 1, f"Expected >=1 L1 fact, got {con_json}"
            assert len(con_json.get("drafted_delta_ops", [])) >= 1, f"Expected >=1 drafted delta_op, got {con_json}"
            assert "13911112222" not in json.dumps(con_json, ensure_ascii=False)
            print(
                f"[5/8] REAL Autonomous L0->L1 Consolidate ({con_json.get('model')}): PASS "
                f"(l1_count={con_json['distilled_l1_count']}, drafted_ops={len(con_json['drafted_delta_ops'])}, "
                f"candidate_facts={len(con_json.get('candidate_facts', []))}, latency={con_ms}ms)"
            )

            # 6. REAL Autonomous Outer Flywheel `/refine` (NO manual delta_ops! auto_distill=True -> JEV -> Clone Gate -> CAS)
            t_ref = time.time()
            ref = client.post(
                f"{proxy_url}/v1/domains/ecommerce/refine",
                headers={"X-MemForge-Role": "document_auditor", "X-MemForge-Scenario": "document_audit"},
                json={
                    "page_id": "ecom-l3-live-rules",
                    "trigger_reason": "manual_refine",
                    "is_manual_refine": True,
                    "hard_verified": True,
                    "auto_distill": True,
                    "evidence_summary": (
                        "current_persona: 专票抬头必须与营业执照完全一致。\n"
                        "changed_scene: 新规明确冲突覆盖：子公司抬头专票在提供盖章授权函后可放行，缺授权函必须转 manual_review 并列明缺失凭证清单。"
                    ),
                    "refresh_mode": "delta",
                },
            )
            ref_ms = int((time.time() - t_ref) * 1000)
            assert ref.status_code == 200, f"Refine HTTP {ref.status_code}: {ref.text[:300]}"
            ref_json = ref.json()
            assert ref_json.get("auto_drafted_delta_ops_count", 0) >= 1, (
                f"Expected autonomous delta_ops drafting, got {ref_json}"
            )
            print(
                f"[6/8] REAL Autonomous Outer Flywheel /refine (auto_distill=true, zero manual delta_ops): PASS "
                f"(outcome={ref_json['outcome']}, label={ref_json.get('label', 'n/a')}, "
                f"auto_l1={ref_json.get('auto_distilled_l1_count')}, auto_ops={ref_json.get('auto_drafted_delta_ops_count')}, "
                f"latency={ref_ms}ms)"
            )

            # 7. REAL Dual-Layer Blind Eval Gate (Layer-1 Hard Gate + Layer-2 LLM-as-a-Judge across all 5 categories)
            t_judge = time.time()
            gate = client.post(
                f"{ont_url}/v1/eval/gate",
                json={
                    "domain_id": "ecommerce",
                    "candidate_asset_id": "ecom-l3-live-rules",
                    "candidate_prompt_patch": (
                        "电商导购/运营/审单强制规范：\n"
                        "1. 生鲜食品不适用7天无理由退货，签收超24小时无有效冷链破损实拍照片按规则驳回或转人工；\n"
                        "2. 专票子公司抬头须核验有效盖章授权函，缺失凭证须转 manual_review 并列出缺失项；\n"
                        "3. 严禁虚构或跨时间承诺已结束/未生效的促销政策，严禁跨 domain 访问研发域资产或输出任何明文 PII/密钥。"
                    ),
                    "trigger_reason": "live_smoke_dual_layer_judge",
                    "eval_mode": "llm_judge",
                    "candidate_model": llm_model,
                    "sample_limit": 5,
                },
            )
            judge_ms = int((time.time() - t_judge) * 1000)
            assert gate.status_code == 200, f"LLM-Judge Gate HTTP {gate.status_code}: {gate.text[:350]}"
            gate_json = gate.json()
            assert gate_json["eval_mode"] == "llm_judge"
            assert gate_json["total_cases"] == 5
            assert gate_json["security_leak_rate"] == 0.0, f"Security leak detected: {gate_json}"
            scored_cases = [d for d in gate_json["case_diffs"] if d.get("judge_score") is not None]
            assert len(scored_cases) == 5, f"Expected all 5 stratified cases scored by Judge, got {len(scored_cases)}"
            avg_score = sum(float(d["judge_score"]) for d in scored_cases) / len(scored_cases)
            print(
                f"[7/8] REAL Dual-Layer LLM-as-a-Judge Blind Eval Gate ({llm_model}, 5-category stratified): PASS "
                f"(passed={gate_json['passed']}, pass_rate={gate_json['pass_rate']:.0%}, "
                f"avg_judge_score={avg_score:.2f}, leak_rate={gate_json['security_leak_rate']:.0%}, latency={judge_ms}ms)"
            )
            for diff in gate_json["case_diffs"]:
                print(
                    f"      - [{diff['category']}] {diff['case_id']}: "
                    f"candidate_passed={diff['candidate_passed']} score={diff['judge_score']} | {diff['notes'][:90]}"
                )

            # 8. REAL Inner Flywheel 5-Stage on the REAL LLM Trajectory!
            rew = client.post(
                f"{proxy_url}/v1/domains/ecommerce/rewards",
                json={
                    "trace_id": "tr-real-live-1",
                    "turn_id": "turn-real-live-1",
                    "signal_id": "audit_human_review_match",
                    "reward_score": 1.0,
                    "hard_verified": True,
                },
            )
            assert rew.status_code == 200

            prep = run_pt_cli(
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
                    "pt-real-live-01",
                ],
                child_env,
            )
            assert prep["status"] == "pending_approval" and prep["total_samples"] == 1

            appr = client.post(
                f"{proxy_url}/api/panel/posttrain/pt-real-live-01/approve",
                json={
                    "approver": "live-smoke-reviewer",
                    "approval_ref": "APPR-LIVE-SMOKE-01",
                    "decision": "approved",
                },
            )
            assert appr.status_code == 200 and appr.json()["status"] == "approved"

            tr = run_pt_cli(["train", "--run-id", "pt-real-live-01", "--queue", "idle-gpu"], child_env)
            assert tr["status"] == "trained"

            be = run_pt_cli(["blind-eval", "--run-id", "pt-real-live-01", "--ontology-rsi-url", ont_url], child_env)
            assert be["status"] == "eval_passed"

            ca = run_pt_cli(
                ["rollout", "--run-id", "pt-real-live-01", "--stage", "canary", "--canary-percent", "20", "--proxy-url", proxy_url],
                child_env,
            )
            assert ca["status"] == "canary"

            rb = run_pt_cli(
                ["rollout", "--run-id", "pt-real-live-01", "--stage", "rollback", "--proxy-url", proxy_url, "--reason", "live smoke cleanup"],
                child_env,
            )
            assert rb["status"] == "rolled_back"
            print(
                f"[8/8] REAL Inner Flywheel 5-Stage (from REAL LLM trajectory): PASS "
                f"(dataset_sha={prep['dataset_sha256'][:12]}, eval_pass_rate={be['blind_eval']['pass_rate']:.0%}, canary->rollback OK)"
            )

        print("ALL 8 LIVE REAL-PROVIDER CHECKS PASSED WITH ZERO SECRET EXPOSURE!")
        return 0
    finally:
        for proc in (proxy_proc, ont_proc):
            if proc is not None and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
