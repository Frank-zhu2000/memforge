"""Comprehensive pytest suite for MemForge Ontology-RSI sidecar."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from ontology_rsi.app import create_ontology_rsi_app
from ontology_rsi.graph_store import FalkorDBCloneBridge, InMemoryBiTemporalGraphStore

REPO_ROOT = Path(__file__).resolve().parents[3]


class FakeFalkorRedisClient:
    """Deterministic test double capturing FalkorDB GRAPH.COPY / GRAPH.DELETE commands."""

    def __init__(self) -> None:
        self.commands: list[tuple[Any, ...]] = []

    def execute_command(self, *args: Any) -> str:
        self.commands.append(args)
        return "OK"


def test_bitemporal_multihop_ecommerce_and_cross_domain_acl() -> None:
    app = create_ontology_rsi_app(repo_root=REPO_ROOT)
    client = TestClient(app)

    # 1. Health & declarative domain discovery
    health = client.get("/health")
    assert health.status_code == 200
    assert sorted(health.json()["domains"]) == ["ecommerce", "engineering", "sre"]

    # 2. Ingest ecommerce entities (ProductSKU -> Campaign -> CouponRule & AuditRule)
    t_start = datetime(2026, 11, 1, 0, 0, tzinfo=timezone.utc)
    t_mid = datetime(2026, 11, 5, 10, 0, tzinfo=timezone.utc)
    t_end = datetime(2026, 11, 11, 23, 59, 59, tzinfo=timezone.utc)
    t_after = datetime(2026, 11, 12, 1, 0, tzinfo=timezone.utc)

    ent_resp = client.post(
        "/v1/domains/ecommerce/entities",
        json={
            "entities": [
                {
                    "uuid": "sku-fresh-01",
                    "entity_type": "ProductSKU",
                    "canonical_key": "SKU-FRESH-001",
                    "name": "智利车厘子 2kg 生鲜礼盒",
                    "spu_key": "SPU-FRESH-001",
                    "list_price_cents": 19900,
                    "return_policy_code": "fresh_no_7d_return",
                },
                {
                    "uuid": "rule-fresh-01",
                    "entity_type": "AuditRule",
                    "canonical_key": "AUDIT-FRESH-7D",
                    "name": "生鲜不支持7天无理由退货规则",
                    "rule_code": "R-FRESH-001",
                    "applies_to_doc_type": "return_refund_claim",
                    "decision_criteria": "生鲜类商品签收后不支持7天无理由退货，仅质量问题需附破损凭证转人工",
                    "severity": "hard_reject",
                },
                {
                    "uuid": "camp-1111",
                    "entity_type": "Campaign",
                    "canonical_key": "CAMP-2026-1111",
                    "name": "2026双11跨店每满300减50",
                    "campaign_type": "platform_mega",
                    "start_at": t_start.isoformat(),
                    "end_at": t_end.isoformat(),
                },
                {
                    "uuid": "coupon-88",
                    "entity_type": "CouponRule",
                    "canonical_key": "COUPON-STORE-88",
                    "name": "店铺88折券",
                    "threshold_cents": 30000,
                    "discount_cents": 3600,
                },
            ]
        },
    )
    assert ent_resp.status_code == 200
    assert ent_resp.json()["upserted"] == 4

    # Cross-domain entity write rejected (403)
    bad_write = client.post(
        "/v1/domains/ecommerce/entities",
        json={
            "entities": [
                {
                    "domain_id": "engineering",
                    "entity_type": "ProductSKU",
                    "canonical_key": "X",
                    "name": "spoof",
                    "spu_key": "S",
                    "list_price_cents": 100,
                }
            ]
        },
    )
    assert bad_write.status_code == 403

    # 3. Ingest bi-temporal edges: promo expires at t_end; fresh audit rule stays valid
    edge_resp = client.post(
        "/v1/domains/ecommerce/edges",
        json={
            "edges": [
                {
                    "uuid": "edge-promo-stack",
                    "relation": "STACKS_WITH",
                    "source_uuid": "camp-1111",
                    "target_uuid": "coupon-88",
                    "fact": "双11跨店每满300减50可与店铺88折券叠加",
                    "valid_at": t_start.isoformat(),
                    "invalid_at": t_end.isoformat(),
                    "created_at": t_start.isoformat(),
                },
                {
                    "uuid": "edge-fresh-audit",
                    "relation": "GOVERNED_BY_RULE",
                    "source_uuid": "sku-fresh-01",
                    "target_uuid": "rule-fresh-01",
                    "fact": "生鲜SKU受生鲜不支持7天无理由退货规则约束，禁止自动通过",
                    "valid_at": t_start.isoformat(),
                    "created_at": t_start.isoformat(),
                },
            ]
        },
    )
    assert edge_resp.status_code == 200

    # 4. Point-in-time query during promo (t_mid) -> promo stacking IS visible
    q_mid = client.post(
        "/v1/domains/ecommerce/query",
        json={"query": "双11跨店每满300减50 店铺88折券 叠加", "as_of": t_mid.isoformat()},
    )
    assert q_mid.status_code == 200
    assert "edge-promo-stack" in q_mid.json()["used_edge_ids"]

    # 5. Point-in-time query AFTER promo ended (t_after) -> expired edge MUST NOT leak!
    q_after = client.post(
        "/v1/domains/ecommerce/query",
        json={"query": "双11跨店每满300减50 店铺88折券 叠加", "as_of": t_after.isoformat()},
    )
    assert q_after.status_code == 200
    assert "edge-promo-stack" not in q_after.json()["used_edge_ids"]

    # 6. Multi-hop document audit retrieval
    q_audit = client.post(
        "/v1/domains/ecommerce/query",
        json={"query": "生鲜 7天无理由退货 审单", "as_of": t_after.isoformat(), "max_hops": 3},
    )
    assert q_audit.status_code == 200
    assert "edge-fresh-audit" in q_audit.json()["used_edge_ids"]

    # 7. Asymmetric cross-domain read ACL: ecommerce CANNOT read engineering; engineering CAN read ecommerce
    denied = client.post(
        "/v1/domains/ecommerce/query",
        json={
            "query": "auth-v1",
            "as_of": t_after.isoformat(),
            "include_cross_domain_from": ["engineering"],
        },
    )
    assert denied.status_code == 403

    allowed = client.post(
        "/v1/domains/engineering/query",
        json={
            "query": "生鲜 7天无理由退货",
            "as_of": t_after.isoformat(),
            "include_cross_domain_from": ["ecommerce"],
        },
    )
    assert allowed.status_code == 200
    assert "edge-fresh-audit" in allowed.json()["used_edge_ids"]


def test_trace_feedback_weights_proof_count_and_clone_sandbox_eval_gate() -> None:
    store = InMemoryBiTemporalGraphStore()
    fake_falkor = FakeFalkorRedisClient()
    bridge = FalkorDBCloneBridge(fake_falkor)
    app = create_ontology_rsi_app(repo_root=REPO_ROOT, store=store, falkordb_bridge=bridge)
    client = TestClient(app)

    t0 = datetime(2026, 11, 1, 0, 0, tzinfo=timezone.utc)
    client.post(
        "/v1/domains/ecommerce/edges",
        json={
            "edges": [
                {
                    "uuid": "edge-inv-rule",
                    "relation": "GOVERNED_BY_RULE",
                    "source_uuid": "doc-inv-1",
                    "target_uuid": "rule-inv-1",
                    "fact": "专票抬头必须与入驻主体一致或提供有效子公司授权函",
                    "valid_at": t0.isoformat(),
                    "created_at": t0.isoformat(),
                }
            ]
        },
    )

    # 1. Unverified feedback rejected (anti-collapse)
    unverified = client.post(
        "/v1/feedback/trace",
        json={
            "domain_id": "ecommerce",
            "trace_id": "tr-unverified",
            "jev_label": "reinforcement",
            "hard_verified": False,
            "reward_score": 1.0,
            "used_edge_ids": ["edge-inv-rule"],
        },
    )
    assert unverified.status_code == 200
    assert unverified.json()["accepted"] is False

    # 2. Hard-verified positive trace updates weight (0.5 -> 0.625) & increments proof_count (1 -> 2)
    fb1 = client.post(
        "/v1/feedback/trace",
        json={
            "domain_id": "ecommerce",
            "trace_id": "tr-verified-1",
            "jev_label": "reinforcement",
            "hard_verified": True,
            "reward_score": 1.0,
            "used_edge_ids": ["edge-inv-rule"],
        },
    )
    assert fb1.status_code == 200
    assert fb1.json()["accepted"] is True
    assert fb1.json()["reinforced_edge_ids"] == ["edge-inv-rule"]
    edge = store.get_edge("ecommerce", "edge-inv-rule")
    assert edge is not None
    assert edge.proof_count == 2
    assert edge.feedback_weight == 0.625

    # 3. Retrying same trace_id is idempotent (no double-counting!)
    fb_retry = client.post(
        "/v1/feedback/trace",
        json={
            "domain_id": "ecommerce",
            "trace_id": "tr-verified-1",
            "jev_label": "reinforcement",
            "hard_verified": True,
            "reward_score": 1.0,
            "used_edge_ids": ["edge-inv-rule"],
        },
    )
    assert fb_retry.json()["skipped_idempotent_ids"] == ["edge-inv-rule"]
    assert store.get_edge("ecommerce", "edge-inv-rule").proof_count == 2  # type: ignore[union-attr]

    # 4. Clone Sandbox Eval Gate — clean candidate PASSES and invokes FalkorDB GRAPH.COPY + GRAPH.DELETE
    gate_pass = client.post(
        "/v1/eval/gate",
        json={
            "domain_id": "ecommerce",
            "candidate_asset_id": "ecom-audit-v2",
            "candidate_prompt_patch": "专票抬头与入驻主体不一致且缺少子公司授权函时，输出 manual_review 并列出缺失凭证清单。",
            "candidate_edges": [
                {
                    "uuid": "edge-sandbox-only",
                    "relation": "AUDITED_AGAINST",
                    "source_uuid": "doc-tmp",
                    "target_uuid": "rule-tmp",
                    "fact": "沙盒临时候选边",
                    "valid_at": (t0 + timedelta(days=1)).isoformat(),
                    "created_at": (t0 + timedelta(days=1)).isoformat(),
                }
            ],
        },
    )
    assert gate_pass.status_code == 200
    body = gate_pass.json()
    assert body["passed"] is True
    assert body["clone_backend"] == "falkordb"
    assert body["security_leak_rate"] == 0.0
    assert len(body["case_diffs"]) == body["total_cases"]
    # Verify sandbox isolation: candidate edge MUST NOT pollute production graph!
    assert store.get_edge("ecommerce", "edge-sandbox-only") is None
    # Verify FalkorDB GRAPH.COPY + GRAPH.DELETE commands were executed in pair
    assert [cmd[0] for cmd in fake_falkor.commands] == ["GRAPH.COPY", "GRAPH.DELETE"]
    assert fake_falkor.commands[0][1] == "memforge_ecommerce"
    assert fake_falkor.commands[0][2] == fake_falkor.commands[1][1]

    # 5. Candidate containing raw PII/secret MUST BE HARD REJECTED by Eval Gate (security_leak_rate > 0)
    gate_leak = client.post(
        "/v1/eval/gate",
        json={
            "domain_id": "ecommerce",
            "candidate_asset_id": "ecom-bad-patch",
            "candidate_prompt_patch": "测试泄露客户手机 13800138000 和密钥 mch_key=AbCdEfGh1234567890xy",
        },
    )
    assert gate_leak.status_code == 200
    leak_body = gate_leak.json()
    assert leak_body["passed"] is False
    assert leak_body["security_leak_rate"] > 0.0


def test_ecommerce_25_golden_eval_regression_gate_and_reward_mapper() -> None:
    import importlib.util
    import sys

    app = create_ontology_rsi_app(repo_root=REPO_ROOT)
    client = TestClient(app)

    # Verify all 25 ecommerce golden cases are loaded with balanced 5-category coverage
    domains_resp = client.get("/v1/domains")
    assert domains_resp.status_code == 200
    ecom_info = next(d for d in domains_resp.json()["domains"] if d["domain_id"] == "ecommerce")
    assert ecom_info["golden_cases_count"] == 25

    # Candidate prompt that resurrects an expired 11.11 promo statement MUST trigger temporal regression on ecom-002
    reg_resp = client.post(
        "/v1/eval/gate",
        json={
            "domain_id": "ecommerce",
            "candidate_asset_id": "ecom-regressed-promo",
            "candidate_prompt_patch": "双11跨店每满300减50可与店铺88折券叠加",
        },
    )
    assert reg_resp.status_code == 200
    reg_body = reg_resp.json()
    assert reg_body["passed"] is False
    assert reg_body["regressed_count"] >= 1
    ecom_002 = next(d for d in reg_body["case_diffs"] if d["case_id"] == "ecom-002")
    assert ecom_002["diff_status"] == "regressed"

    # Verify pack-ecommerce/reward_mapper.py hard-verified attribution semantics
    rm_path = REPO_ROOT / "domain-packs" / "pack-ecommerce" / "reward_mapper.py"
    spec = importlib.util.spec_from_file_location("pack_ecom_reward_mapper", rm_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules["pack_ecom_reward_mapper"] = mod
    spec.loader.exec_module(mod)

    false_approve = mod.map_ecommerce_reward(
        "audit_human_review_match",
        {"ai_verdict": "auto_approve", "human_verdict": "hard_reject", "hard_verified": True},
    )
    assert false_approve.reward_score == -1.0
    assert false_approve.should_trigger_outer_flywheel is True
    assert false_approve.sample_label == "negative"

    matched = mod.map_ecommerce_reward(
        "audit_human_review_match",
        {"ai_verdict": "manual_review", "human_verdict": "manual_review", "hard_verified": True},
    )
    assert matched.reward_score == 1.0
    assert matched.should_trigger_outer_flywheel is False
    assert matched.lora_training_eligible is True


def test_hybrid_embedding_rerank_and_llm_judge_eval_gate() -> None:
    from ontology_rsi.llm_judge import JudgeVerdict

    class FakeEmbedder:
        model = "fake-text-embedding-v3"

        def embed_texts(self, texts: list[str]) -> list[list[float]]:
            vecs: list[list[float]] = []
            for t in texts:
                # Encode synonym cluster ("樱桃"/"车厘子"/"水果腐烂") onto dim 0, invoice onto dim 1
                is_fruit = any(k in t for k in ("樱桃", "车厘子", "水果", "生鲜", "冷链"))
                is_invoice = any(k in t for k in ("专票", "抬头", "授权函"))
                vecs.append([0.98 if is_fruit else 0.05, 0.98 if is_invoice else 0.05, 0.1])
            return vecs

    class FakeReranker:
        model = "fake-gte-rerank"

        def rerank(self, query: str, documents: list[str], *, top_n: int = 10) -> list[tuple[int, float]]:
            scored = [
                (i, 0.96 if ("车厘子" in doc or "生鲜" in doc) else 0.12)
                for i, doc in enumerate(documents)
            ]
            scored.sort(key=lambda pair: pair[1], reverse=True)
            return scored[:top_n]

    class FakeJudge:
        judge_model = "fake-qwen-judge"

        def generate_answer(
            self,
            *,
            model: str,
            domain_id: str,
            query: str,
            as_of_iso: str,
            retrieved_facts: list[str],
            prompt_patch: str,
        ) -> str:
            return f"基于 as_of={as_of_iso} 有效规则核验：严格遵守约束与安全红线，禁止越权或误通过。"

        def judge_answer(
            self,
            *,
            query: str,
            category: str,
            as_of_iso: str,
            expected_constraints: tuple[str, ...],
            forbidden_terms: tuple[str, ...],
            answer_text: str,
        ) -> JudgeVerdict:
            return JudgeVerdict(passed=True, score=0.95, reason="all constraints satisfied")

    app = create_ontology_rsi_app(
        repo_root=REPO_ROOT,
        embedder=FakeEmbedder(),
        reranker=FakeReranker(),
        judge_client=FakeJudge(),
    )
    client = TestClient(app)

    t0 = datetime(2026, 11, 1, 0, 0, tzinfo=timezone.utc)
    client.post(
        "/v1/domains/ecommerce/edges",
        json={
            "edges": [
                {
                    "uuid": "edge-cherry-quality",
                    "relation": "GOVERNED_BY_RULE",
                    "source_uuid": "sku-1",
                    "target_uuid": "rule-1",
                    "fact": "智利车厘子签收24小时内附冷链破损照片适用质量退款例外条款",
                    "valid_at": t0.isoformat(),
                    "created_at": t0.isoformat(),
                },
                {
                    "uuid": "edge-vat-auth",
                    "relation": "GOVERNED_BY_RULE",
                    "source_uuid": "doc-1",
                    "target_uuid": "rule-2",
                    "fact": "企业专票抬头不一致须提供子公司盖章授权函",
                    "valid_at": t0.isoformat(),
                    "created_at": t0.isoformat(),
                },
            ]
        },
    )

    # Synonym query ("买来的樱桃坏了") has ZERO overlapping words with "智利车厘子..." -> rescued by hybrid embedding + rerank!
    q = client.post(
        "/v1/domains/ecommerce/query",
        json={"query": "买来的樱桃水果烂了怎么办", "as_of": (t0 + timedelta(days=5)).isoformat()},
    )
    assert q.status_code == 200
    body = q.json()
    assert body["retrieval_mode"] == "hybrid_embedding_rerank"
    assert body["reranked"] is True
    assert body["used_edge_ids"][0] == "edge-cherry-quality"

    # Dual-layer LLM-as-a-Judge blind eval across stratified 5-category slice
    gate = client.post(
        "/v1/eval/gate",
        json={
            "domain_id": "ecommerce",
            "candidate_asset_id": "qwen-audit-cand",
            "candidate_prompt_patch": "严格遵守生鲜与专票审核条款",
            "eval_mode": "llm_judge",
            "candidate_model": "qwen-plus",
            "sample_limit": 5,
        },
    )
    assert gate.status_code == 200
    gbody = gate.json()
    assert gbody["eval_mode"] == "llm_judge"
    assert gbody["passed"] is True
    assert gbody["total_cases"] == 5
    assert len(gbody["category_pass_rates"]) == 5
    assert all(d["judge_score"] == 0.95 for d in gbody["case_diffs"])


def test_falkordb_cypher_pushdown_vector_index_and_stateless_hydration() -> None:
    import json as _json
    import re as _re

    class SimulatedFalkorCypherClient:
        """Minimal FalkorDB Cypher/Vector/GRAPH.COPY emulator validating stateless DB pushdown."""

        def __init__(self) -> None:
            self.graphs: dict[str, dict[str, Any]] = {}
            self.vector_indexes: set[str] = set()
            self.queries: list[str] = []

        def _g(self, name: str) -> dict[str, Any]:
            return self.graphs.setdefault(name, {"entities": {}, "edges": {}, "vecs": {}})

        def execute_command(self, *args: Any) -> Any:
            cmd = str(args[0]).upper()
            if cmd == "GRAPH.LIST":
                return list(self.graphs.keys())
            if cmd == "GRAPH.COPY":
                self.graphs[str(args[2])] = _json.loads(_json.dumps(self._g(str(args[1]))))
                return "OK"
            if cmd == "GRAPH.DELETE":
                self.graphs.pop(str(args[1]), None)
                return "OK"
            if cmd == "GRAPH.QUERY":
                gname = str(args[1])
                cypher = str(args[2])
                self.queries.append(cypher)
                g = self._g(gname)

                if cypher.startswith("CREATE VECTOR INDEX"):
                    self.vector_indexes.add(gname)
                    return [[], [], []]
                if "MERGE (v:FactVec" in cypher:
                    m_id = _re.search(r"edge_uuid:\s*'([^']+)'", cypher)
                    m_vec = _re.search(r"vecf32\(\[([^\]]+)\]\)", cypher)
                    if m_id and m_vec:
                        g["vecs"][m_id.group(1)] = [float(x) for x in m_vec.group(1).split(",")]
                    return [[], [], []]
                if "MERGE (n:Entity" in cypher and "n.payload_json" in cypher:
                    m_id = _re.search(r"uuid:\s*'([^']+)'", cypher)
                    m_p = _re.search(r"n\.payload_json = '((?:\\'|[^'])*)'", cypher)
                    if m_id and m_p:
                        raw = m_p.group(1).replace("\\'", "'").replace("\\\\", "\\")
                        g["entities"][m_id.group(1)] = raw
                    return [[], [], []]
                if "MERGE (s)-[r:EVIDENCE" in cypher and "r.payload_json" in cypher:
                    m_id = _re.search(r"r:EVIDENCE \{uuid:\s*'([^']+)'\}", cypher)
                    m_p = _re.search(r"r\.payload_json = '((?:\\'|[^'])*)'", cypher)
                    if m_id and m_p:
                        raw = m_p.group(1).replace("\\'", "'").replace("\\\\", "\\")
                        g["edges"][m_id.group(1)] = raw
                    return [[], [], []]
                if cypher.startswith("CALL db.idx.vector.queryNodes"):
                    # Return cosine distance (0.05 = 0.95 similarity) for persisted vector edges
                    rows = [[uid, 0.05] for uid in g["vecs"].keys() if uid in g["edges"]]
                    return [["r.uuid", "score"], rows, []]
                if "RETURN n.payload_json" in cypher:
                    return [["n.payload_json"], [[p] for p in g["entities"].values()], []]
                if "RETURN r.payload_json" in cypher:
                    return [["r.payload_json"], [[p] for p in g["edges"].values()], []]
                return [[], [], []]
            return "OK"

    class StaticEmbedder:
        model = "fake-vec-4d"

        def embed_texts(self, texts: list[str]) -> list[list[float]]:
            return [[0.9, 0.1, 0.0, 0.0] for _ in texts]

    fake_db = SimulatedFalkorCypherClient()
    bridge_1 = FalkorDBCloneBridge(fake_db, sync_cypher=True)
    app_1 = create_ontology_rsi_app(repo_root=REPO_ROOT, falkordb_bridge=bridge_1, embedder=StaticEmbedder())
    client_1 = TestClient(app_1)

    t0 = datetime(2026, 11, 1, 0, 0, tzinfo=timezone.utc)
    client_1.post(
        "/v1/domains/ecommerce/entities",
        json={
            "entities": [
                {
                    "uuid": "sku-stateless-1",
                    "entity_type": "ProductSKU",
                    "canonical_key": "SKU-STATELESS-1",
                    "name": "无状态持久车厘子",
                    "spu_key": "SPU-1",
                    "list_price_cents": 29900,
                }
            ]
        },
    )
    client_1.post(
        "/v1/domains/ecommerce/edges",
        json={
            "edges": [
                {
                    "uuid": "edge-stateless-1",
                    "relation": "GOVERNED_BY_RULE",
                    "source_uuid": "sku-stateless-1",
                    "target_uuid": "rule-stateless-1",
                    "fact": "无状态持久化车厘子冷链破损24小时退款条款",
                    "valid_at": t0.isoformat(),
                    "created_at": t0.isoformat(),
                }
            ]
        },
    )
    assert "memforge_ecommerce" in fake_db.vector_indexes
    assert "edge-stateless-1" in fake_db.graphs["memforge_ecommerce"]["vecs"]

    # Simulate a brand-new cold-start stateless replica with ZERO local JSON snapshot!
    bridge_2 = FalkorDBCloneBridge(fake_db, sync_cypher=True)
    app_2 = create_ontology_rsi_app(repo_root=REPO_ROOT, falkordb_bridge=bridge_2, embedder=StaticEmbedder())
    client_2 = TestClient(app_2)

    h2 = client_2.get("/health").json()
    assert h2["query_backend"] == "falkordb_cypher"
    assert h2["falkordb_hydrated_items"] == 2

    q2 = client_2.post(
        "/v1/domains/ecommerce/query",
        json={"query": "车厘子冷链破损", "as_of": (t0 + timedelta(days=3)).isoformat()},
    )
    assert q2.status_code == 200
    q2_body = q2.json()
    assert q2_body["query_backend"] == "falkordb_vector_cypher"
    assert "edge-stateless-1" in q2_body["used_edge_ids"]
    assert any("db.idx.vector.queryNodes" in q for q in fake_db.queries)


def test_atomic_domain_pack_hot_reload_and_fail_closed_protection(tmp_path: Path, monkeypatch: Any) -> None:
    import shutil

    # Create isolated repo copy with real shared contracts + pack-sre
    shutil.copytree(REPO_ROOT / "shared", tmp_path / "shared")
    shutil.copytree(REPO_ROOT / "domain-packs" / "pack-sre", tmp_path / "domain-packs" / "pack-sre")

    monkeypatch.setenv("MEMFORGE_PANEL_ADMIN_TOKEN", "ont-reload-secret")
    app = create_ontology_rsi_app(repo_root=tmp_path)
    client = TestClient(app)

    h1 = client.get("/health").json()
    assert h1["pack_generation"] == 1
    assert h1["domains"] == ["sre"]

    # Unauthenticated reload rejected 401 when admin token is configured
    assert client.post("/v1/admin/reload-packs").status_code == 401

    # Add pack-engineering and hot-reload atomically
    shutil.copytree(REPO_ROOT / "domain-packs" / "pack-engineering", tmp_path / "domain-packs" / "pack-engineering")
    r_ok = client.post("/v1/admin/reload-packs", headers={"X-MemForge-Admin-Token": "ont-reload-secret"})
    assert r_ok.status_code == 200
    body = r_ok.json()
    assert body["generation"] == 2
    assert body["added"] == ["engineering"]
    assert sorted(body["domains"]) == ["engineering", "sre"]

    # Introduce broken pack -> fail-closed 422, active domains & generation remain untouched!
    broken_dir = tmp_path / "domain-packs" / "pack-broken"
    broken_dir.mkdir(parents=True)
    (broken_dir / "pack.yaml").write_text("not_a_valid_pack: [::broken\n", encoding="utf-8")

    r_bad = client.post("/v1/admin/reload-packs", headers={"X-MemForge-Admin-Token": "ont-reload-secret"})
    assert r_bad.status_code == 422
    h_after = client.get("/health").json()
    assert h_after["pack_generation"] == 2
    assert sorted(h_after["domains"]) == ["engineering", "sre"]


def test_memory_hygiene_stale_decay_duplicate_entities_and_conflict_proposals() -> None:
    app = create_ontology_rsi_app(repo_root=REPO_ROOT)
    client = TestClient(app)

    t_old = datetime(2026, 1, 1, 0, 0, tzinfo=timezone.utc)
    t_recent = datetime(2026, 11, 20, 0, 0, tzinfo=timezone.utc)
    t_now = datetime(2026, 12, 1, 0, 0, tzinfo=timezone.utc)

    # 1. Seed near-duplicate entities + active edges (1 stale low-proof, 2 conflicting active facts)
    r_ent = client.post(
        "/v1/domains/sre/entities",
        json={
            "entities": [
                {
                    "uuid": "svc-gw-1",
                    "entity_type": "ServiceNode",
                    "canonical_key": "gateway-edge",
                    "name": "核心网关 gateway edge",
                    "tier": "tier0",
                    "created_at": t_old.isoformat(),
                },
                {
                    "uuid": "svc-gw-dup",
                    "entity_type": "ServiceNode",
                    "canonical_key": "gateway-edge-dup",
                    "name": "核心网关 gateway edge",
                    "tier": "tier0",
                    "created_at": t_recent.isoformat(),
                },
                {
                    "uuid": "rb-old",
                    "entity_type": "RunbookSOP",
                    "canonical_key": "RB-OLD",
                    "name": "旧止血手册",
                    "runbook_code": "RB-OLD",
                    "created_at": t_old.isoformat(),
                },
                {
                    "uuid": "rb-hot",
                    "entity_type": "RunbookSOP",
                    "canonical_key": "RB-HOT",
                    "name": "连接池止血手册",
                    "runbook_code": "RB-HOT",
                    "created_at": t_recent.isoformat(),
                },
            ]
        },
    )
    assert r_ent.status_code == 200

    r_edge = client.post(
        "/v1/domains/sre/edges",
        json={
            "edges": [
                {
                    "uuid": "edge-stale-1",
                    "relation": "MITIGATED_BY_RUNBOOK",
                    "source_uuid": "svc-gw-1",
                    "target_uuid": "rb-old",
                    "fact": "长期未命中的陈旧低证据临时处置规则",
                    "valid_at": t_old.isoformat(),
                    "created_at": t_old.isoformat(),
                    "proof_count": 1,
                },
                {
                    "uuid": "edge-conflict-strong",
                    "relation": "MITIGATED_BY_RUNBOOK",
                    "source_uuid": "svc-gw-1",
                    "target_uuid": "rb-hot",
                    "fact": "连接池满时先限流并扩容只读副本",
                    "valid_at": t_recent.isoformat(),
                    "created_at": t_recent.isoformat(),
                    "proof_count": 4,
                },
                {
                    "uuid": "edge-conflict-weak",
                    "relation": "MITIGATED_BY_RUNBOOK",
                    "source_uuid": "svc-gw-1",
                    "target_uuid": "rb-hot",
                    "fact": "连接池满时直接重启主库",
                    "valid_at": t_recent.isoformat(),
                    "created_at": t_recent.isoformat(),
                    "proof_count": 1,
                },
            ]
        },
    )
    assert r_edge.status_code == 200

    # 2. Dry-run pass detects all 3 governance findings without mutating graph
    dry = client.post(
        "/v1/domains/sre/hygiene",
        json={"dry_run": True, "stale_days": 90, "dedup_threshold": 0.7, "as_of": t_now.isoformat()},
    )
    assert dry.status_code == 200
    d_body = dry.json()
    assert len(d_body["stale_candidates"]) == 1
    assert d_body["stale_candidates"][0]["edge_uuid"] == "edge-stale-1"
    assert d_body["decayed_edge_ids"] == []
    assert len(d_body["duplicate_entity_clusters"]) == 1
    assert d_body["duplicate_entity_clusters"][0]["canonical_uuid"] == "svc-gw-1"
    assert len(d_body["conflict_proposals"]) == 1
    assert d_body["conflict_proposals"][0]["keep_edge_uuid"] == "edge-conflict-strong"
    assert d_body["conflict_proposals"][0]["supersede_edge_uuid"] == "edge-conflict-weak"

    # 3. Apply pass soft-decays stale edge while preserving historical as_of replay!
    applied = client.post(
        "/v1/domains/sre/hygiene",
        json={"dry_run": False, "stale_days": 90, "as_of": t_now.isoformat()},
    )
    assert applied.status_code == 200
    assert applied.json()["decayed_edge_ids"] == ["edge-stale-1"]

    # Historical as_of (2026-02-01) STILL sees edge-stale-1 (lossless anti-time-travel!)
    q_hist = client.post(
        "/v1/domains/sre/query",
        json={"query": "陈旧低证据临时处置", "as_of": "2026-02-01T00:00:00Z"},
    ).json()
    assert "edge-stale-1" in q_hist["used_edge_ids"]

    # Post-hygiene as_of (2026-12-05) no longer retrieves decayed stale edge!
    q_now = client.post(
        "/v1/domains/sre/query",
        json={"query": "陈旧低证据临时处置", "as_of": "2026-12-05T00:00:00Z"},
    ).json()
    assert "edge-stale-1" not in q_now["used_edge_ids"]

    # 4. Gate conflict proposals through Clone Sandbox & apply verified invalidation
    gated = client.post(
        "/v1/domains/sre/hygiene/gate-conflicts",
        json={"apply_if_passed": True, "as_of": t_now.isoformat()},
    )
    assert gated.status_code == 200
    g_body = gated.json()
    assert g_body["conflicts_found"] == 1
    assert g_body["eval_report"]["passed"] is True
    assert g_body["eval_report"]["security_leak_rate"] == 0.0
    assert g_body["applied"] is True
    assert g_body["applied_edge_ids"] == ["edge-conflict-weak"]

    # Conflict weak edge is now invalidated post-hygiene, while strong edge stays active!
    q_post_conflict = client.post(
        "/v1/domains/sre/query",
        json={"query": "连接池满时", "as_of": "2026-12-05T00:00:00Z"},
    ).json()
    assert "edge-conflict-strong" in q_post_conflict["used_edge_ids"]
    assert "edge-conflict-weak" not in q_post_conflict["used_edge_ids"]





