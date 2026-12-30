"""Dual-mode Bi-Temporal + Evidence-Counted Graph Store.

Provides:
1. `InMemoryBiTemporalGraphStore` — zero-Docker deterministic graph backend with
   sub-millisecond deep-copy clone sandboxes, bi-temporal `as_of(turn_ts)` filtering,
   `proof_count` reinforcement, conflict invalidation, and multi-hop BFS traversal.
2. `FalkorDBCloneAdapter` — real FalkorDB `GRAPH.COPY` / `GRAPH.DELETE` wire driver
   that delegates millisecond clone sandboxes to FalkorDB when `MEMFORGE_FALKORDB_HOST`
   is configured, sharing identical domain/bitemporal invariants.
"""

from __future__ import annotations

import copy
import json
import math
import re
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Iterator, Protocol

from shared.contracts.bitemporal_edge import (
    BiTemporalEvidenceEdge,
    DomainEntity,
    EvidenceHistoryEntry,
    utc_now,
)

from .semantic import (
    CachedEmbeddingIndex,
    EmbeddingProvider,
    RerankProvider,
    cosine_similarity,
)


@dataclass(frozen=True)
class MultiHopPath:
    edge_uuids: tuple[str, ...]
    node_uuids: tuple[str, ...]
    relations: tuple[str, ...]
    facts: tuple[str, ...]
    score: float


@dataclass(frozen=True)
class MultiHopQueryResult:
    domain_id: str
    as_of: datetime
    business_time: datetime
    matched_entities: list[DomainEntity]
    visible_edges: list[BiTemporalEvidenceEdge]
    paths: list[MultiHopPath]
    used_node_ids: list[str]
    used_edge_ids: list[str]
    retrieval_mode: str = "lexical_only"
    reranked: bool = False
    edge_scores: dict[str, float] | None = None


_TOKEN_RE = re.compile(r"[A-Za-z0-9_]+|[\u4e00-\u9fff]{1,2}")


def _extract_tokens(text: str) -> set[str]:
    lowered = text.lower()
    raw = _TOKEN_RE.findall(lowered)
    tokens: set[str] = set()
    for tok in raw:
        tokens.add(tok)
        # Add single CJK characters for robust Chinese substring overlap without heavy tokenizers
        if len(tok) == 2 and all("\u4e00" <= ch <= "\u9fff" for ch in tok):
            tokens.add(tok[0])
            tokens.add(tok[1])
    # Also add contiguous CJK bigrams across phrases
    cjk_runs = re.findall(r"[\u4e00-\u9fff]+", lowered)
    for run in cjk_runs:
        for i in range(len(run)):
            tokens.add(run[i])
            if i + 1 < len(run):
                tokens.add(run[i : i + 2])
    return tokens


def _lexical_overlap_score(query_tokens: set[str], text: str) -> float:
    if not query_tokens or not text:
        return 0.0
    target_tokens = _extract_tokens(text)
    if not target_tokens:
        return 0.0
    overlap = len(query_tokens & target_tokens)
    if overlap == 0:
        return 0.0
    return overlap / math.sqrt(len(query_tokens) * len(target_tokens))


class InMemoryBiTemporalGraphStore:
    """Partitioned bi-temporal graph store with instant clone sandboxes."""

    backend_kind: str = "memory"

    def __init__(
        self,
        *,
        snapshot_path: Path | None = None,
        embedder: EmbeddingProvider | None = None,
        reranker: RerankProvider | None = None,
    ) -> None:
        # domain_id -> uuid -> DomainEntity
        self._entities: dict[str, dict[str, DomainEntity]] = {}
        # domain_id -> (entity_type, canonical_key) -> uuid
        self._canonical_index: dict[str, dict[tuple[str, str], str]] = {}
        # domain_id -> uuid -> BiTemporalEvidenceEdge
        self._edges: dict[str, dict[str, BiTemporalEvidenceEdge]] = {}
        self._snapshot_path = snapshot_path.resolve() if snapshot_path else None
        self._embedding_index = CachedEmbeddingIndex(embedder)
        self._reranker = reranker

    def save_snapshot(self, target_path: Path | None = None) -> Path | None:
        path = target_path or self._snapshot_path
        if path is None:
            return None
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "entities": {
                dom: [ent.model_dump(mode="json") for ent in ents.values()]
                for dom, ents in self._entities.items()
            },
            "edges": {
                dom: [edge.model_dump(mode="json") for edge in edges.values()]
                for dom, edges in self._edges.items()
            },
            "embedding_cache": self._embedding_index.dump_cache(),
        }
        path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        return path

    def load_snapshot(
        self,
        *,
        entity_classes_by_domain: dict[str, dict[str, type[DomainEntity]]],
        edge_class_by_domain: dict[str, type[BiTemporalEvidenceEdge]],
        source_path: Path | None = None,
    ) -> int:
        path = source_path or self._snapshot_path
        if path is None or not path.is_file():
            return 0
        raw = json.loads(path.read_text(encoding="utf-8"))
        loaded_count = 0
        for dom, ents in raw.get("entities", {}).items():
            cls_map = entity_classes_by_domain.get(dom, {})
            for item in ents:
                ent_cls = cls_map.get(str(item.get("entity_type", "")), DomainEntity)
                self.upsert_entity(ent_cls.model_validate(item))
                loaded_count += 1
        for dom, edges in raw.get("edges", {}).items():
            edge_cls = edge_class_by_domain.get(dom, BiTemporalEvidenceEdge)
            for item in edges:
                self._ensure_domain(dom)
                edge = edge_cls.model_validate(item)
                self._edges[dom][edge.uuid] = edge
                loaded_count += 1
        if isinstance(raw.get("embedding_cache"), dict):
            self._embedding_index.load_cache(raw["embedding_cache"])
        return loaded_count

    def _ensure_domain(self, domain_id: str) -> None:
        self._entities.setdefault(domain_id, {})
        self._canonical_index.setdefault(domain_id, {})
        self._edges.setdefault(domain_id, {})

    def upsert_entity(self, entity: DomainEntity) -> DomainEntity:
        self._ensure_domain(entity.domain_id)
        key = (entity.entity_type, entity.canonical_key)
        existing_uuid = self._canonical_index[entity.domain_id].get(key)
        if existing_uuid is not None:
            existing = self._entities[entity.domain_id][existing_uuid]
            merged_data = existing.model_dump()
            incoming = entity.model_dump()
            incoming["uuid"] = existing.uuid
            incoming["created_at"] = existing.created_at
            incoming["updated_at"] = utc_now()
            merged_attrs = {**merged_data.get("attributes", {}), **incoming.get("attributes", {})}
            incoming["attributes"] = merged_attrs
            updated = type(entity).model_validate(incoming)
            self._entities[entity.domain_id][existing.uuid] = updated
            return updated

        self._entities[entity.domain_id][entity.uuid] = entity
        self._canonical_index[entity.domain_id][key] = entity.uuid
        return entity

    def get_entity(self, domain_id: str, uuid: str) -> DomainEntity | None:
        return self._entities.get(domain_id, {}).get(uuid)

    def list_entities(self, domain_id: str) -> list[DomainEntity]:
        return list(self._entities.get(domain_id, {}).values())

    def upsert_edge(
        self,
        edge: BiTemporalEvidenceEdge,
        *,
        source_memory_id: str | None = None,
        trace_id: str | None = None,
        supersede_conflicting: bool = False,
    ) -> BiTemporalEvidenceEdge:
        self._ensure_domain(edge.domain_id)
        domain_edges = self._edges[edge.domain_id]

        # Check for active identical canonical fact -> reinforce proof_count instead of duplicating
        for existing in domain_edges.values():
            if (
                existing.expired_at is None
                and existing.invalid_at is None
                and existing.relation == edge.relation
                and existing.source_uuid == edge.source_uuid
                and existing.target_uuid == edge.target_uuid
                and existing.fact.strip() == edge.fact.strip()
            ):
                mem_id = source_memory_id or (edge.source_memory_ids[0] if edge.source_memory_ids else f"reinforce-{utc_now().isoformat()}")
                existing.reinforce(mem_id, trace_id=trace_id, note="dedup_reinforcement")
                return existing

        # Optionally supersede conflicting active edges with same (source, relation, target)
        if supersede_conflicting:
            for existing in domain_edges.values():
                if (
                    existing.expired_at is None
                    and existing.relation == edge.relation
                    and existing.source_uuid == edge.source_uuid
                    and existing.target_uuid == edge.target_uuid
                    and existing.fact.strip() != edge.fact.strip()
                ):
                    existing.invalidate(
                        invalid_at=edge.valid_at,
                        expired_at=edge.created_at,
                        trace_id=trace_id,
                        reason=f"superseded_by:{edge.uuid}",
                    )

        if not edge.history:
            edge.history.append(
                EvidenceHistoryEntry(
                    at=edge.created_at,
                    action="created",
                    source_trace_id=trace_id,
                    delta_proof=0,
                    note="initial_ingest",
                )
            )
        domain_edges[edge.uuid] = edge
        return edge

    def get_edge(self, domain_id: str, uuid: str) -> BiTemporalEvidenceEdge | None:
        return self._edges.get(domain_id, {}).get(uuid)

    def list_edges(self, domain_id: str, *, as_of: datetime | None = None, business_time: datetime | None = None) -> list[BiTemporalEvidenceEdge]:
        edges = list(self._edges.get(domain_id, {}).values())
        if as_of is None:
            return edges
        return [e for e in edges if e.is_visible_at(as_of=as_of, business_time=business_time)]

    def invalidate_edge(
        self,
        *,
        domain_id: str,
        edge_uuid: str,
        invalid_at: datetime,
        expired_at: datetime | None = None,
        trace_id: str | None = None,
        reason: str = "",
    ) -> BiTemporalEvidenceEdge | None:
        edge = self.get_edge(domain_id, edge_uuid)
        if edge is None:
            return None
        edge.invalidate(invalid_at=invalid_at, expired_at=expired_at, trace_id=trace_id, reason=reason)
        return edge

    def query_multihop(
        self,
        *,
        domain_id: str,
        query_text: str,
        as_of: datetime,
        business_time: datetime | None = None,
        max_hops: int = 3,
        top_k: int = 10,
        relations: set[str] | None = None,
        extra_readable_domains: tuple[str, ...] = (),
    ) -> MultiHopQueryResult:
        """Bi-temporal point-in-time multi-hop graph retrieval.

        Every edge traversed MUST satisfy `is_visible_at(as_of=as_of, business_time=ref_biz)`
        guaranteeing zero future time-travel leakage.
        """
        ref_biz = business_time or as_of
        query_tokens = _extract_tokens(query_text)
        search_domains = (domain_id, *extra_readable_domains)

        entities_by_uuid: dict[str, DomainEntity] = {}
        visible_edges: list[BiTemporalEvidenceEdge] = []
        adj: dict[str, list[BiTemporalEvidenceEdge]] = {}

        for dom in search_domains:
            for ent in self._entities.get(dom, {}).values():
                if ent.created_at <= as_of:
                    entities_by_uuid[ent.uuid] = ent
            for edge in self._edges.get(dom, {}).values():
                if not edge.is_visible_at(as_of=as_of, business_time=ref_biz):
                    continue
                if relations and edge.relation not in relations:
                    continue
                visible_edges.append(edge)
                adj.setdefault(edge.source_uuid, []).append(edge)
                adj.setdefault(edge.target_uuid, []).append(edge)

        # Optional hybrid vector embeddings (fail-soft to lexical-only if unavailable)
        query_vec: list[float] | None = None
        entity_vecs: dict[str, list[float]] = {}
        edge_vecs: dict[str, list[float]] = {}
        retrieval_mode = "lexical_only"

        if self._embedding_index.enabled and (entities_by_uuid or visible_edges):
            try:
                query_vec = self._embedding_index.embed_query(query_text)
                if query_vec is not None:
                    ent_items = [
                        (f"ent:{uid}", f"{ent.entity_type} {ent.name} {ent.summary}")
                        for uid, ent in entities_by_uuid.items()
                    ]
                    edge_items = [
                        (f"edge:{e.uuid}", f"{e.relation}: {e.fact}")
                        for e in visible_edges
                    ]
                    all_vecs = self._embedding_index.get_or_embed_batch([*ent_items, *edge_items])
                    entity_vecs = {uid: all_vecs[f"ent:{uid}"] for uid in entities_by_uuid if f"ent:{uid}" in all_vecs}
                    edge_vecs = {e.uuid: all_vecs[f"edge:{e.uuid}"] for e in visible_edges if f"edge:{e.uuid}" in all_vecs}
                    retrieval_mode = "hybrid_embedding"
            except Exception:
                # Fail-soft: preserve deterministic lexical retrieval if embedding service errors
                query_vec = None

        # Score seed entities & seed edges (hybrid semantic + lexical + evidence weight)
        entity_scores: dict[str, float] = {}
        for uid, ent in entities_by_uuid.items():
            blob = f"{ent.entity_type} {ent.canonical_key} {ent.name} {ent.summary} {json.dumps(ent.attributes, ensure_ascii=False)}"
            lex = _lexical_overlap_score(query_tokens, blob)
            sem = cosine_similarity(query_vec, entity_vecs[uid]) if (query_vec and uid in entity_vecs) else 0.0
            score = (0.65 * sem + 0.35 * lex) if query_vec else lex
            if score > (0.28 if query_vec else 0.0):
                entity_scores[uid] = score

        edge_scores: dict[str, float] = {}
        for edge in visible_edges:
            lex = _lexical_overlap_score(query_tokens, f"{edge.relation} {edge.fact}")
            sem = cosine_similarity(query_vec, edge_vecs[edge.uuid]) if (query_vec and edge.uuid in edge_vecs) else 0.0
            base_rel = (0.65 * sem + 0.35 * lex) if query_vec else lex
            # Weight boost by Cognee feedback_weight and Hindsight log2(2 + proof_count)
            evidence_factor = (0.5 + edge.feedback_weight) * math.log2(2.0 + edge.proof_count)
            combined = base_rel * evidence_factor
            edge_scores[edge.uuid] = round(combined, 4)
            if base_rel > (0.28 if query_vec else 0.0):
                entity_scores[edge.source_uuid] = max(entity_scores.get(edge.source_uuid, 0.0), base_rel * 0.85)
                entity_scores[edge.target_uuid] = max(entity_scores.get(edge.target_uuid, 0.0), base_rel * 0.85)

        seed_nodes = [
            uid for uid, sc in sorted(entity_scores.items(), key=lambda kv: kv[1], reverse=True) if sc > 0
        ][: max(5, top_k)]

        # Bounded multi-hop BFS expanding from seed nodes across visible bi-temporal edges
        paths: list[MultiHopPath] = []
        seen_path_sigs: set[tuple[str, ...]] = set()

        for start_uid in seed_nodes:
            queue: deque[tuple[str, tuple[str, ...], tuple[str, ...], tuple[str, ...], tuple[str, ...], float]] = deque()
            queue.append((start_uid, (start_uid,), (), (), (), entity_scores.get(start_uid, 0.1)))

            while queue:
                curr, node_seq, edge_seq, rel_seq, fact_seq, acc_score = queue.popleft()
                if len(edge_seq) >= max_hops:
                    continue
                for edge in adj.get(curr, ()):
                    if edge.uuid in edge_seq:
                        continue
                    nxt = edge.target_uuid if edge.source_uuid == curr else edge.source_uuid
                    if nxt in node_seq:
                        continue
                    next_edge_seq = (*edge_seq, edge.uuid)
                    sig = tuple(sorted(next_edge_seq))
                    hop_weight = (0.5 + edge.feedback_weight) * math.log2(2.0 + edge.proof_count)
                    hop_score = acc_score + edge_scores.get(edge.uuid, 0.05) + 0.15 * hop_weight + entity_scores.get(nxt, 0.0)
                    next_node_seq = (*node_seq, nxt)
                    next_rel_seq = (*rel_seq, edge.relation)
                    next_fact_seq = (*fact_seq, edge.fact)

                    if sig not in seen_path_sigs:
                        seen_path_sigs.add(sig)
                        paths.append(
                            MultiHopPath(
                                edge_uuids=next_edge_seq,
                                node_uuids=next_node_seq,
                                relations=next_rel_seq,
                                facts=next_fact_seq,
                                score=round(hop_score, 4),
                            )
                        )
                    queue.append((nxt, next_node_seq, next_edge_seq, next_rel_seq, next_fact_seq, hop_score))

        paths.sort(key=lambda p: p.score, reverse=True)
        top_paths = paths[:top_k]

        candidate_edge_ids = {eid for p in top_paths for eid in p.edge_uuids} | {
            e.uuid for e in visible_edges if edge_scores.get(e.uuid, 0.0) > (0.28 if query_vec else 0.0)
        }
        ranked_edges = sorted(
            [e for e in visible_edges if e.uuid in candidate_edge_ids],
            key=lambda e: edge_scores.get(e.uuid, 0.0),
            reverse=True,
        )[:top_k]

        # Optional Reranker pass over top candidate edges (DashScope gte-rerank or BGE/Cohere /rerank)
        reranked = False
        if self._reranker is not None and ranked_edges:
            try:
                docs = [f"[{e.relation}] {e.fact}" for e in ranked_edges]
                rerank_hits = self._reranker.rerank(query_text, docs, top_n=len(docs))
                if rerank_hits:
                    reordered: list[BiTemporalEvidenceEdge] = []
                    for idx, rel_score in rerank_hits:
                        ed = ranked_edges[idx]
                        # Blend rerank score with Cognee feedback_weight & proof_count
                        ev_boost = 0.7 + 0.3 * ed.feedback_weight
                        edge_scores[ed.uuid] = round(rel_score * ev_boost, 4)
                        reordered.append(ed)
                    reordered.sort(key=lambda e: edge_scores.get(e.uuid, 0.0), reverse=True)
                    ranked_edges = reordered
                    reranked = True
                    retrieval_mode = (
                        "hybrid_embedding_rerank" if query_vec is not None else "lexical_rerank"
                    )
            except Exception:
                reranked = False

        used_edge_ids = [e.uuid for e in ranked_edges]
        used_node_ids = sorted(
            {nid for p in top_paths for nid in p.node_uuids}
            | {e.source_uuid for e in ranked_edges}
            | {e.target_uuid for e in ranked_edges}
            | set(seed_nodes)
        )
        matched_entities = [entities_by_uuid[uid] for uid in used_node_ids if uid in entities_by_uuid]

        return MultiHopQueryResult(
            domain_id=domain_id,
            as_of=as_of,
            business_time=ref_biz,
            matched_entities=matched_entities,
            visible_edges=ranked_edges,
            paths=top_paths,
            used_node_ids=used_node_ids,
            used_edge_ids=used_edge_ids,
            retrieval_mode=retrieval_mode,
            reranked=reranked,
            edge_scores={e.uuid: edge_scores.get(e.uuid, 0.0) for e in ranked_edges},
        )

    @contextmanager
    def clone_for_eval(self, *, domain_id: str, run_id: str) -> Iterator[InMemoryBiTemporalGraphStore]:
        """Creates an isolated deep-copy clone sandbox of the graph for regression evaluation.

        Any candidate edge insertions, invalidations, or weight changes applied inside the
        `with` block are strictly isolated and discarded when the context exits.
        """
        clone = InMemoryBiTemporalGraphStore(
            embedder=self._embedding_index._provider,
            reranker=self._reranker,
        )
        clone._entities = copy.deepcopy(self._entities)
        clone._canonical_index = copy.deepcopy(self._canonical_index)
        clone._edges = copy.deepcopy(self._edges)
        clone._embedding_index.load_cache(self._embedding_index.dump_cache())
        try:
            yield clone
        finally:
            clone._entities.clear()
            clone._canonical_index.clear()
            clone._edges.clear()


class RedisCommandClient(Protocol):
    """Minimal protocol satisfied by `redis.Redis` / `falkordb` connection clients."""

    def execute_command(self, *args: Any) -> Any: ...


def _cypher_str(value: str) -> str:
    """Safely quotes a string literal for FalkorDB Cypher statements."""
    escaped = (
        value.replace("\\", "\\\\")
        .replace("'", "\\'")
        .replace("\r", " ")
        .replace("\n", "\\n")
    )
    return f"'{escaped}'"


class FalkorDBCloneBridge:
    """Millisecond graph clone sandbox driver over FalkorDB `GRAPH.COPY` / `GRAPH.DELETE`.

    Graph naming is strictly partitioned per domain:
      - Production graph: `memforge_<domain_id>`
      - Ephemeral eval clone: `eval_<domain_id>_<sanitized_run_id>`

    When `sync_cypher=True` (enabled for real FalkorDB connections), entities and
    bi-temporal edges are mirrored into FalkorDB via Cypher `GRAPH.QUERY`, and
    candidate mutations execute inside the cloned graph before `GRAPH.DELETE` cleanup.
    """

    def __init__(self, redis_client: RedisCommandClient, *, sync_cypher: bool = False) -> None:
        self._client = redis_client
        self.sync_cypher = sync_cypher
        self.last_copy_ms: float | None = None

    @staticmethod
    def prod_graph_name(domain_id: str) -> str:
        safe = re.sub(r"[^a-zA-Z0-9_]", "_", domain_id)
        return f"memforge_{safe}"

    @staticmethod
    def clone_graph_name(domain_id: str, run_id: str) -> str:
        safe_dom = re.sub(r"[^a-zA-Z0-9_]", "_", domain_id)
        safe_run = re.sub(r"[^a-zA-Z0-9_]", "_", run_id)[:40]
        return f"eval_{safe_dom}_{safe_run}"

    def _query(self, graph_name: str, cypher: str) -> Any:
        return self._client.execute_command("GRAPH.QUERY", graph_name, cypher)

    def ensure_graph(self, domain_id: str) -> str:
        graph_name = self.prod_graph_name(domain_id)
        if self.sync_cypher:
            self._query(
                graph_name,
                f"MERGE (:DomainAnchor {{domain_id: {_cypher_str(domain_id)}}})",
            )
        return graph_name

    def sync_entity(self, domain_id: str, entity: DomainEntity) -> None:
        if not self.sync_cypher:
            return
        graph_name = self.prod_graph_name(domain_id)
        cypher = (
            f"MERGE (n:Entity {{uuid: {_cypher_str(entity.uuid)}}}) "
            f"SET n.domain_id = {_cypher_str(entity.domain_id)}, "
            f"n.entity_type = {_cypher_str(entity.entity_type)}, "
            f"n.canonical_key = {_cypher_str(entity.canonical_key)}, "
            f"n.name = {_cypher_str(entity.name)}"
        )
        self._query(graph_name, cypher)

    def sync_edge(
        self,
        domain_id: str,
        edge: BiTemporalEvidenceEdge,
        *,
        graph_name_override: str | None = None,
    ) -> None:
        if not self.sync_cypher:
            return
        graph_name = graph_name_override or self.prod_graph_name(domain_id)
        invalid_iso = edge.invalid_at.isoformat() if edge.invalid_at else ""
        expired_iso = edge.expired_at.isoformat() if edge.expired_at else ""
        cypher = (
            f"MERGE (s:Entity {{uuid: {_cypher_str(edge.source_uuid)}}}) "
            f"MERGE (t:Entity {{uuid: {_cypher_str(edge.target_uuid)}}}) "
            f"MERGE (s)-[r:EVIDENCE {{uuid: {_cypher_str(edge.uuid)}}}]->(t) "
            f"SET r.domain_id = {_cypher_str(edge.domain_id)}, "
            f"r.relation = {_cypher_str(edge.relation)}, "
            f"r.fact = {_cypher_str(edge.fact)}, "
            f"r.valid_at = {_cypher_str(edge.valid_at.isoformat())}, "
            f"r.invalid_at = {_cypher_str(invalid_iso)}, "
            f"r.created_at = {_cypher_str(edge.created_at.isoformat())}, "
            f"r.expired_at = {_cypher_str(expired_iso)}, "
            f"r.proof_count = {int(edge.proof_count)}, "
            f"r.feedback_weight = {float(edge.feedback_weight)}"
        )
        self._query(graph_name, cypher)

    def invalidate_edge_in_graph(
        self,
        graph_name: str,
        *,
        edge_uuid: str,
        invalid_at_iso: str,
        expired_at_iso: str,
    ) -> None:
        if not self.sync_cypher:
            return
        cypher = (
            f"MATCH ()-[r:EVIDENCE {{uuid: {_cypher_str(edge_uuid)}}}]->() "
            f"SET r.invalid_at = {_cypher_str(invalid_at_iso)}, "
            f"r.expired_at = {_cypher_str(expired_at_iso)}"
        )
        self._query(graph_name, cypher)

    def list_graphs(self) -> list[str]:
        raw = self._client.execute_command("GRAPH.LIST")
        if not isinstance(raw, (list, tuple)):
            return []
        return [item.decode("utf-8") if isinstance(item, bytes) else str(item) for item in raw]

    def count_graph_stats(self, graph_name: str) -> dict[str, int]:
        if not self.sync_cypher:
            return {"nodes": 0, "edges": 0}
        res_n = self._query(graph_name, "MATCH (n:Entity) RETURN count(n)")
        res_e = self._query(graph_name, "MATCH ()-[r:EVIDENCE]->() RETURN count(r)")
        nodes = int(res_n[1][0][0]) if isinstance(res_n, list) and len(res_n) > 1 and res_n[1] else 0
        edges = int(res_e[1][0][0]) if isinstance(res_e, list) and len(res_e) > 1 and res_e[1] else 0
        return {"nodes": nodes, "edges": edges}

    @contextmanager
    def cloned_graph_sandbox(self, *, domain_id: str, run_id: str) -> Iterator[str]:
        import time

        src = self.ensure_graph(domain_id) if self.sync_cypher else self.prod_graph_name(domain_id)
        dst = self.clone_graph_name(domain_id, run_id)
        t0 = time.perf_counter()
        self._client.execute_command("GRAPH.COPY", src, dst)
        self.last_copy_ms = round((time.perf_counter() - t0) * 1000.0, 3)
        try:
            yield dst
        finally:
            try:
                self._client.execute_command("GRAPH.DELETE", dst)
            except Exception:
                # Best-effort cleanup of ephemeral clone
                pass
