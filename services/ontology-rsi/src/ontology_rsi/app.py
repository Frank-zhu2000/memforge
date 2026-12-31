"""FastAPI sidecar service for MemForge Ontology-RSI.

Exposes domain-agnostic endpoints:
- `GET  /health`
- `GET  /v1/domains`
- `POST /v1/domains/{domain_id}/entities`
- `POST /v1/domains/{domain_id}/edges`
- `POST /v1/domains/{domain_id}/query`
- `POST /v1/feedback/trace`
- `POST /v1/eval/gate`
"""

from __future__ import annotations

import hmac
import os
from dataclasses import asdict
from datetime import datetime
from pathlib import Path
from typing import Any, Literal

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field, ValidationError

from shared.contracts.bitemporal_edge import utc_now

from . import resolve_repo_root
from .eval_gate import CandidateInvalidationSpec, CloneSandboxEvalGate, EvalGateInput
from .feedback import TraceFeedbackProcessor, TraceFeedbackRequest
from .graph_store import FalkorDBCloneBridge, InMemoryBiTemporalGraphStore
from .hygiene import MemoryHygieneEngine, hygiene_report_to_dict
from .llm_judge import BlindEvalJudgeClient, build_judge_client_from_env
from .pack_loader import OntologyPackRegistry
from .semantic import EmbeddingProvider, RerankProvider, build_semantic_clients_from_env


class EntityIngestRequest(BaseModel):
    entities: list[dict[str, Any]] = Field(..., min_length=1)


class EdgeIngestRequest(BaseModel):
    edges: list[dict[str, Any]] = Field(..., min_length=1)
    trace_id: str | None = None
    supersede_conflicting: bool = False


class MultiHopQueryRequest(BaseModel):
    query: str = Field(..., min_length=1)
    as_of: datetime | None = None
    business_time: datetime | None = None
    max_hops: int = Field(default=3, ge=1, le=5)
    top_k: int = Field(default=10, ge=1, le=50)
    relations: list[str] | None = None
    include_cross_domain_from: list[str] = Field(default_factory=list)


class TraceFeedbackHttpPayload(BaseModel):
    domain_id: str
    trace_id: str
    jev_label: Literal["conflict", "boundary_change", "new_rule", "reinforcement", "none"]
    feedback_text: str = ""
    hard_verified: bool = True
    reward_score: float = Field(default=0.0, ge=-1.0, le=1.0)
    feedback_source: Literal["explicit", "implicit"] = "explicit"
    used_edge_ids: list[str] = Field(default_factory=list)
    invalidate_edge_ids: list[str] = Field(default_factory=list)
    event_ts: datetime | None = None


class CandidateInvalidationPayload(BaseModel):
    edge_uuid: str
    invalid_at: datetime
    reason: str = "candidate_invalidation"


class EvalGateHttpPayload(BaseModel):
    domain_id: str
    candidate_asset_id: str = ""
    candidate_prompt_patch: str = ""
    trigger_reason: str = "manual"
    candidate_edges: list[dict[str, Any]] = Field(default_factory=list)
    candidate_invalidations: list[CandidateInvalidationPayload] = Field(default_factory=list)
    eval_mode: Literal["deterministic", "llm_judge"] = "deterministic"
    candidate_model: str | None = None
    baseline_model: str | None = None
    sample_limit: int | None = Field(default=None, ge=1, le=200)


class HygieneHttpPayload(BaseModel):
    dry_run: bool = True
    stale_days: int = Field(default=90, ge=1, le=3650)
    max_stale_proof_count: int = Field(default=1, ge=0, le=100)
    max_stale_feedback_weight: float = Field(default=0.55, ge=0.0, le=1.0)
    dedup_threshold: float = Field(default=0.8, ge=0.5, le=1.0)
    as_of: datetime | None = None


class HygieneGateConflictsHttpPayload(BaseModel):
    apply_if_passed: bool = False
    stale_days: int = Field(default=90, ge=1, le=3650)
    eval_mode: Literal["deterministic", "llm_judge"] = "deterministic"
    as_of: datetime | None = None


def create_ontology_rsi_app(
    *,
    repo_root: Path | None = None,
    store: InMemoryBiTemporalGraphStore | None = None,
    falkordb_bridge: FalkorDBCloneBridge | None = None,
    embedder: EmbeddingProvider | None = None,
    reranker: RerankProvider | None = None,
    judge_client: BlindEvalJudgeClient | None = None,
) -> FastAPI:
    resolved_root = (repo_root or resolve_repo_root()).resolve()

    registry = OntologyPackRegistry.load_from_repo(resolved_root)
    env_embedder, env_reranker = build_semantic_clients_from_env()
    active_embedder = embedder if embedder is not None else env_embedder
    active_reranker = reranker if reranker is not None else env_reranker
    active_judge = judge_client if judge_client is not None else build_judge_client_from_env()

    snapshot_env = os.environ.get("MEMFORGE_ONTOLOGY_STATE_PATH", "").strip()
    snapshot_path = Path(snapshot_env).resolve() if snapshot_env else None
    graph_store = store or InMemoryBiTemporalGraphStore(
        snapshot_path=snapshot_path,
        embedder=active_embedder,
        reranker=active_reranker,
    )
    def current_entity_classes() -> dict[str, dict[str, Any]]:
        return {p.domain_id: p.entity_classes for p in registry.list_packs()}

    def current_edge_classes() -> dict[str, Any]:
        return {p.domain_id: p.edge_class for p in registry.list_packs()}

    admin_token = os.environ.get("MEMFORGE_PANEL_ADMIN_TOKEN", "").strip()

    resolved_falkor = falkordb_bridge
    if resolved_falkor is None:
        falkor_host = os.environ.get("MEMFORGE_FALKORDB_HOST", "").strip()
        if falkor_host:
            falkor_port = int(os.environ.get("MEMFORGE_FALKORDB_PORT", "6379"))
            try:
                from falkordb import FalkorDB  # type: ignore[import-not-found]

                db = FalkorDB(host=falkor_host, port=falkor_port)
                resolved_falkor = FalkorDBCloneBridge(db.connection, sync_cypher=True)
            except ImportError as exc:
                raise RuntimeError(
                    "MEMFORGE_FALKORDB_HOST is set but optional extra 'falkordb' is not installed. "
                    "Install via: uv sync --extra falkordb"
                ) from exc

    hydrated_from_falkordb = 0
    if resolved_falkor is not None and resolved_falkor.sync_cypher:
        hydrated_from_falkordb = resolved_falkor.hydrate_store(
            graph_store,
            entity_classes_by_domain=current_entity_classes(),
            edge_class_by_domain=current_edge_classes(),
        )
    elif store is None and snapshot_path is not None and snapshot_path.is_file():
        graph_store.load_snapshot(
            entity_classes_by_domain=current_entity_classes(),
            edge_class_by_domain=current_edge_classes(),
        )
    feedback_processor = TraceFeedbackProcessor(graph_store)
    hygiene_engine = MemoryHygieneEngine(graph_store, falkordb_bridge=resolved_falkor)

    eval_gate = CloneSandboxEvalGate(
        registry=registry,
        store=graph_store,
        falkordb_bridge=resolved_falkor,
        judge_client=active_judge,
    )

    app = FastAPI(
        title="MemForge Ontology-RSI Sidecar",
        version="0.1.0",
        description="Domain-agnostic bi-temporal ontology graph, trace feedback & clone-sandbox eval gate",
    )

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "backend": "falkordb" if resolved_falkor is not None else graph_store.backend_kind,
            "query_backend": "falkordb_cypher" if (resolved_falkor is not None and resolved_falkor.sync_cypher) else "memory",
            "falkordb_sync_cypher": bool(resolved_falkor.sync_cypher) if resolved_falkor is not None else False,
            "falkordb_vector_index_ready": bool(resolved_falkor.vector_index_ready) if resolved_falkor is not None else False,
            "falkordb_hydrated_items": hydrated_from_falkordb,
            "falkordb_last_copy_ms": resolved_falkor.last_copy_ms if resolved_falkor is not None else None,
            "embedding_enabled": active_embedder is not None,
            "embedding_model": active_embedder.model if active_embedder is not None else None,
            "rerank_enabled": active_reranker is not None,
            "rerank_model": active_reranker.model if active_reranker is not None else None,
            "judge_enabled": active_judge is not None,
            "judge_model": active_judge.judge_model if active_judge is not None else None,
            "pack_generation": registry.generation,
            "pack_reloaded_at": registry.last_reloaded_at,
            "domains": [p.domain_id for p in registry.list_packs()],
        }

    @app.post("/v1/admin/reload-packs")
    def reload_domain_packs(
        x_memforge_admin_token: str | None = Header(default=None),
    ) -> dict[str, Any]:
        if admin_token:
            candidate = (x_memforge_admin_token or "").strip()
            if not candidate or not hmac.compare_digest(candidate, admin_token):
                raise HTTPException(status_code=401, detail="Valid X-MemForge-Admin-Token required")
        try:
            return registry.reload_from_repo(resolved_root)
        except Exception as exc:
            raise HTTPException(
                status_code=422,
                detail={
                    "error": "ontology_pack_reload_failed",
                    "message": str(exc),
                    "active_generation": registry.generation,
                    "active_domains": [p.domain_id for p in registry.list_packs()],
                },
            ) from exc

    @app.get("/v1/domains")
    def list_domains() -> dict[str, Any]:
        return {
            "domains": [
                {
                    "domain_id": p.domain_id,
                    "name": p.name,
                    "version": p.version,
                    "entities": sorted(p.entity_classes.keys()),
                    "relations": sorted(p.allowed_relations),
                    "golden_cases_count": len(p.golden_cases),
                    "golden_dataset_sha256": p.golden_dataset_sha256,
                    "allow_cross_domain_read_from": sorted(p.allow_cross_domain_read_from),
                }
                for p in registry.list_packs()
            ]
        }

    @app.post("/v1/domains/{domain_id}/entities")
    def upsert_entities(domain_id: str, payload: EntityIngestRequest) -> dict[str, Any]:
        try:
            pack = registry.require(domain_id)
        except KeyError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc

        stored: list[dict[str, Any]] = []
        for idx, raw in enumerate(payload.entities):
            # Enforce write isolation: payload cannot spoof another domain_id
            if "domain_id" in raw and raw["domain_id"] != domain_id:
                raise HTTPException(
                    status_code=403,
                    detail=f"Cross-domain entity write forbidden at index {idx}: '{raw['domain_id']}' != '{domain_id}'",
                )
            entity_type = str(raw.get("entity_type", ""))
            ent_cls = pack.entity_classes.get(entity_type)
            if ent_cls is None:
                raise HTTPException(
                    status_code=422,
                    detail=f"Entity type '{entity_type}' is not declared in domain '{domain_id}'",
                )
            try:
                ent = ent_cls.model_validate({**raw, "domain_id": domain_id})
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail=exc.errors()) from exc
            saved = graph_store.upsert_entity(ent)
            if resolved_falkor is not None:
                resolved_falkor.sync_entity(domain_id, saved)
            stored.append(saved.model_dump(mode="json"))

        if resolved_falkor is None or not resolved_falkor.sync_cypher:
            graph_store.save_snapshot()
        return {"domain_id": domain_id, "upserted": len(stored), "entities": stored}

    @app.post("/v1/domains/{domain_id}/edges")
    def upsert_edges(domain_id: str, payload: EdgeIngestRequest) -> dict[str, Any]:
        try:
            pack = registry.require(domain_id)
        except KeyError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc

        stored: list[dict[str, Any]] = []
        for idx, raw in enumerate(payload.edges):
            if "domain_id" in raw and raw["domain_id"] != domain_id:
                raise HTTPException(
                    status_code=403,
                    detail=f"Cross-domain edge write forbidden at index {idx}: '{raw['domain_id']}' != '{domain_id}'",
                )
            try:
                edge = pack.edge_class.model_validate({**raw, "domain_id": domain_id})
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail=exc.errors()) from exc

            saved = graph_store.upsert_edge(
                edge,
                trace_id=payload.trace_id,
                supersede_conflicting=payload.supersede_conflicting,
            )
            if resolved_falkor is not None:
                resolved_falkor.sync_edge(domain_id, saved)
            stored.append(saved.model_dump(mode="json"))

        # Persist edge dense vectors into FalkorDB native HNSW `:FactVec` index when both are active
        if resolved_falkor is not None and resolved_falkor.sync_cypher and graph_store._embedding_index.enabled and stored:
            try:
                vec_items = [(f"edge:{s['uuid']}", f"{s['relation']}: {s['fact']}") for s in stored]
                vecs = graph_store._embedding_index.get_or_embed_batch(vec_items)
                for s in stored:
                    vec = vecs.get(f"edge:{s['uuid']}")
                    if vec:
                        resolved_falkor.sync_edge_vector(domain_id, str(s["uuid"]), vec)
            except Exception:
                # Fail-soft: preserve edge ingestion even if embedding service is transiently unavailable
                pass

        if resolved_falkor is None or not resolved_falkor.sync_cypher:
            graph_store.save_snapshot()
        return {"domain_id": domain_id, "upserted": len(stored), "edges": stored}

    @app.post("/v1/domains/{domain_id}/query")
    def query_multihop(domain_id: str, payload: MultiHopQueryRequest) -> dict[str, Any]:
        try:
            registry.require(domain_id)
        except KeyError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc

        for target in payload.include_cross_domain_from:
            if not registry.can_read(requester_domain=domain_id, target_domain=target):
                raise HTTPException(
                    status_code=403,
                    detail=f"Domain '{domain_id}' is not authorized to read domain '{target}'",
                )

        as_of = payload.as_of or utc_now()
        res = graph_store.query_multihop(
            domain_id=domain_id,
            query_text=payload.query,
            as_of=as_of,
            business_time=payload.business_time,
            max_hops=payload.max_hops,
            top_k=payload.top_k,
            relations=set(payload.relations) if payload.relations else None,
            extra_readable_domains=tuple(payload.include_cross_domain_from),
            falkordb_bridge=resolved_falkor,
            entity_classes_by_domain=current_entity_classes(),
            edge_class_by_domain=current_edge_classes(),
        )

        return {
            "domain_id": res.domain_id,
            "as_of": res.as_of.isoformat(),
            "business_time": res.business_time.isoformat(),
            "query_backend": res.query_backend,
            "retrieval_mode": res.retrieval_mode,
            "reranked": res.reranked,
            "edge_scores": res.edge_scores or {},
            "matched_entities": [e.model_dump(mode="json") for e in res.matched_entities],
            "visible_edges": [e.model_dump(mode="json") for e in res.visible_edges],
            "paths": [asdict(p) for p in res.paths],
            "used_node_ids": res.used_node_ids,
            "used_edge_ids": res.used_edge_ids,
        }

    @app.post("/v1/feedback/trace")
    def ingest_trace_feedback(payload: TraceFeedbackHttpPayload) -> dict[str, Any]:
        if not registry.has(payload.domain_id):
            raise HTTPException(status_code=403, detail=f"Unknown domain_id '{payload.domain_id}'")

        result = feedback_processor.apply(
            TraceFeedbackRequest(
                domain_id=payload.domain_id,
                trace_id=payload.trace_id,
                jev_label=payload.jev_label,
                feedback_text=payload.feedback_text,
                hard_verified=payload.hard_verified,
                reward_score=payload.reward_score,
                feedback_source=payload.feedback_source,
                used_edge_ids=tuple(payload.used_edge_ids),
                invalidate_edge_ids=tuple(payload.invalidate_edge_ids),
                event_ts=payload.event_ts,
            )
        )
        if resolved_falkor is not None and resolved_falkor.sync_cypher and result.accepted:
            for eid in (*result.reinforced_edge_ids, *result.invalidated_edge_ids):
                updated_edge = graph_store.get_edge(payload.domain_id, eid)
                if updated_edge is not None:
                    resolved_falkor.sync_edge(payload.domain_id, updated_edge)
        else:
            graph_store.save_snapshot()
        return asdict(result)

    @app.post("/v1/eval/gate")
    def run_eval_gate(payload: EvalGateHttpPayload) -> dict[str, Any]:
        if not registry.has(payload.domain_id):
            raise HTTPException(status_code=403, detail=f"Unknown domain_id '{payload.domain_id}'")

        try:
            report = eval_gate.run_gate(
                EvalGateInput(
                    domain_id=payload.domain_id,
                    candidate_asset_id=payload.candidate_asset_id,
                    candidate_prompt_patch=payload.candidate_prompt_patch,
                    trigger_reason=payload.trigger_reason,
                    candidate_edges=tuple(payload.candidate_edges),
                    candidate_invalidations=tuple(
                        CandidateInvalidationSpec(
                            edge_uuid=inv.edge_uuid,
                            invalid_at=inv.invalid_at,
                            reason=inv.reason,
                        )
                        for inv in payload.candidate_invalidations
                    ),
                    eval_mode=payload.eval_mode,
                    candidate_model=payload.candidate_model,
                    baseline_model=payload.baseline_model,
                    sample_limit=payload.sample_limit,
                )
            )
        except ValidationError as exc:
            raise HTTPException(status_code=422, detail=exc.errors()) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        return asdict(report)

    @app.post("/v1/domains/{domain_id}/hygiene")
    def run_domain_hygiene(domain_id: str, payload: HygieneHttpPayload) -> dict[str, Any]:
        if not registry.has(domain_id):
            raise HTTPException(status_code=403, detail=f"Unknown domain_id '{domain_id}'")
        report = hygiene_engine.run(
            domain_id=domain_id,
            as_of=payload.as_of,
            dry_run=payload.dry_run,
            stale_days=payload.stale_days,
            max_stale_proof_count=payload.max_stale_proof_count,
            max_stale_feedback_weight=payload.max_stale_feedback_weight,
            dedup_threshold=payload.dedup_threshold,
        )
        return hygiene_report_to_dict(report)

    @app.post("/v1/domains/{domain_id}/hygiene/gate-conflicts")
    def gate_hygiene_conflicts(
        domain_id: str,
        payload: HygieneGateConflictsHttpPayload,
    ) -> dict[str, Any]:
        if not registry.has(domain_id):
            raise HTTPException(status_code=403, detail=f"Unknown domain_id '{domain_id}'")
        now = payload.as_of or utc_now()
        report = hygiene_engine.run(
            domain_id=domain_id,
            as_of=now,
            dry_run=True,
            stale_days=payload.stale_days,
        )
        if not report.conflict_proposals:
            return {
                "domain_id": domain_id,
                "as_of": now.isoformat(),
                "conflicts_found": 0,
                "applied": False,
                "applied_edge_ids": [],
                "eval_report": None,
            }

        invalidation_specs = tuple(
            CandidateInvalidationSpec(
                edge_uuid=str(p.recommended_invalidation["edge_uuid"]),
                invalid_at=now,
                reason=str(p.recommended_invalidation["reason"]),
            )
            for p in report.conflict_proposals
        )
        eval_report = eval_gate.run_gate(
            EvalGateInput(
                domain_id=domain_id,
                candidate_asset_id=f"hygiene-conflicts-{domain_id}",
                trigger_reason="hygiene_conflict_resolution",
                candidate_invalidations=invalidation_specs,
                eval_mode=payload.eval_mode,
            )
        )

        applied_edge_ids: list[str] = []
        if payload.apply_if_passed and eval_report.passed and eval_report.security_leak_rate == 0.0:
            for spec in invalidation_specs:
                updated = graph_store.invalidate_edge(
                    domain_id=domain_id,
                    edge_uuid=spec.edge_uuid,
                    invalid_at=spec.invalid_at,
                    expired_at=now,
                    trace_id=eval_report.eval_run_id,
                    reason=spec.reason,
                )
                if updated is not None:
                    applied_edge_ids.append(updated.uuid)
                    if resolved_falkor is not None and resolved_falkor.sync_cypher:
                        resolved_falkor.sync_edge(domain_id, updated)
            if applied_edge_ids and (resolved_falkor is None or not resolved_falkor.sync_cypher):
                graph_store.save_snapshot()

        return {
            "domain_id": domain_id,
            "as_of": now.isoformat(),
            "conflicts_found": len(report.conflict_proposals),
            "applied": len(applied_edge_ids) > 0,
            "applied_edge_ids": applied_edge_ids,
            "eval_report": asdict(eval_report),
        }

    return app


def main() -> None:
    import uvicorn

    port = int(os.environ.get("MEMFORGE_ONTOLOGY_PORT", "8790"))
    app = create_ontology_rsi_app()
    uvicorn.run(app, host="127.0.0.1", port=port)


if __name__ == "__main__":
    main()
