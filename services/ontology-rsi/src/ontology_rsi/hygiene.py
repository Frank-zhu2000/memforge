"""Domain-agnostic Bi-Temporal Memory Hygiene & Drift Governance Engine.

Performs three deterministic, audit-safe maintenance checks on any registered domain graph:
1. Stale low-evidence edge decay: identifies active edges older than `stale_days` with
   `proof_count <= max_stale_proof_count` and low `feedback_weight`. Never hard-deletes;
   soft-invalidates (`invalid_at` / `expired_at`) when `dry_run=False` so historical
   `as_of(turn_ts)` replays remain 100% lossless.
2. Duplicate entity clustering: groups active entities of the same `entity_type` whose
   canonical names/tokens exceed `dedup_threshold` Jaccard similarity and proposes a
   canonical merge target (preferring higher degree, then earlier creation timestamp).
3. Conflicting active edge drift detection: locates multiple active edges sharing the same
   `(source_uuid, relation, target_uuid)` with distinct `fact` claims and emits ready-to-gate
   invalidation proposals (favoring higher `proof_count` / newer `valid_at`) for the
   Clone-Sandbox Eval Gate (`/v1/eval/gate`).
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
from typing import Any

from shared.contracts.bitemporal_edge import BiTemporalEvidenceEdge, DomainEntity, utc_now

from .graph_store import FalkorDBCloneBridge, InMemoryBiTemporalGraphStore, _extract_tokens


@dataclass(frozen=True)
class StaleEdgeCandidate:
    edge_uuid: str
    relation: str
    fact: str
    proof_count: int
    feedback_weight: float
    age_days: float
    applied: bool


@dataclass(frozen=True)
class DuplicateEntityCluster:
    entity_type: str
    canonical_uuid: str
    canonical_name: str
    duplicate_uuids: tuple[str, ...]
    duplicate_names: tuple[str, ...]
    similarity: float


@dataclass(frozen=True)
class ConflictEdgeProposal:
    source_uuid: str
    relation: str
    target_uuid: str
    keep_edge_uuid: str
    keep_fact: str
    supersede_edge_uuid: str
    supersede_fact: str
    recommended_invalidation: dict[str, Any]


@dataclass(frozen=True)
class HygieneReport:
    domain_id: str
    as_of: str
    dry_run: bool
    scanned_entities: int
    scanned_active_edges: int
    stale_candidates: tuple[StaleEdgeCandidate, ...]
    decayed_edge_ids: tuple[str, ...]
    duplicate_entity_clusters: tuple[DuplicateEntityCluster, ...]
    conflict_proposals: tuple[ConflictEdgeProposal, ...]


def _jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    union = len(a | b)
    return (len(a & b) / union) if union > 0 else 0.0


class MemoryHygieneEngine:
    """Runs dry-run inspection or soft-decay hygiene passes over a domain's bi-temporal graph."""

    def __init__(
        self,
        store: InMemoryBiTemporalGraphStore,
        falkordb_bridge: FalkorDBCloneBridge | None = None,
    ) -> None:
        self._store = store
        self._falkor = falkordb_bridge

    def run(
        self,
        *,
        domain_id: str,
        as_of: datetime | None = None,
        dry_run: bool = True,
        stale_days: int = 90,
        max_stale_proof_count: int = 1,
        max_stale_feedback_weight: float = 0.55,
        dedup_threshold: float = 0.8,
    ) -> HygieneReport:
        now = as_of or utc_now()
        entities = [e for e in self._store.list_entities(domain_id) if e.created_at <= now]
        active_edges = [
            e
            for e in self._store.list_edges(domain_id)
            if e.invalid_at is None and e.expired_at is None and e.created_at <= now
        ]

        # 1. Stale low-evidence edge decay
        stale_cutoff = now - timedelta(days=max(1, stale_days))
        stale_candidates: list[StaleEdgeCandidate] = []
        decayed_ids: list[str] = []

        for edge in active_edges:
            last_activity = edge.history[-1].at if edge.history else edge.created_at
            if (
                last_activity <= stale_cutoff
                and edge.proof_count <= max_stale_proof_count
                and edge.feedback_weight <= max_stale_feedback_weight
            ):
                age_days = round((now - last_activity).total_seconds() / 86_400.0, 2)
                applied = False
                if not dry_run:
                    updated = self._store.invalidate_edge(
                        domain_id=domain_id,
                        edge_uuid=edge.uuid,
                        invalid_at=now,
                        expired_at=now,
                        reason=f"hygiene_stale_decay(age_days={age_days},proof={edge.proof_count})",
                    )
                    if updated is not None:
                        applied = True
                        decayed_ids.append(updated.uuid)
                        if self._falkor is not None and self._falkor.sync_cypher:
                            self._falkor.sync_edge(domain_id, updated)
                stale_candidates.append(
                    StaleEdgeCandidate(
                        edge_uuid=edge.uuid,
                        relation=edge.relation,
                        fact=edge.fact,
                        proof_count=edge.proof_count,
                        feedback_weight=edge.feedback_weight,
                        age_days=age_days,
                        applied=applied,
                    )
                )

        if decayed_ids and (self._falkor is None or not self._falkor.sync_cypher):
            self._store.save_snapshot()

        # 2. Duplicate entity clustering (same entity_type, high name token Jaccard)
        degree_by_uuid: dict[str, int] = {}
        for edge in active_edges:
            degree_by_uuid[edge.source_uuid] = degree_by_uuid.get(edge.source_uuid, 0) + 1
            degree_by_uuid[edge.target_uuid] = degree_by_uuid.get(edge.target_uuid, 0) + 1

        by_type: dict[str, list[DomainEntity]] = {}
        for ent in entities:
            by_type.setdefault(ent.entity_type, []).append(ent)

        dup_clusters: list[DuplicateEntityCluster] = []
        for etype, group in sorted(by_type.items()):
            # Sort canonically: higher graph degree first, then earlier created_at, then uuid
            ordered = sorted(
                group,
                key=lambda e: (-degree_by_uuid.get(e.uuid, 0), e.created_at, e.uuid),
            )
            tokens_map = {e.uuid: _extract_tokens(f"{e.name} {e.canonical_key}") for e in ordered}
            claimed: set[str] = set()
            for i, anchor in enumerate(ordered):
                if anchor.uuid in claimed:
                    continue
                dups: list[DomainEntity] = []
                best_sim = 0.0
                for other in ordered[i + 1 :]:
                    if other.uuid in claimed:
                        continue
                    sim = _jaccard(tokens_map[anchor.uuid], tokens_map[other.uuid])
                    if sim >= dedup_threshold:
                        dups.append(other)
                        best_sim = max(best_sim, sim)
                        claimed.add(other.uuid)
                if dups:
                    claimed.add(anchor.uuid)
                    dup_clusters.append(
                        DuplicateEntityCluster(
                            entity_type=etype,
                            canonical_uuid=anchor.uuid,
                            canonical_name=anchor.name,
                            duplicate_uuids=tuple(d.uuid for d in dups),
                            duplicate_names=tuple(d.name for d in dups),
                            similarity=round(best_sim, 4),
                        )
                    )

        # 3. Conflicting active edge drift detection (same source, relation, target; distinct facts)
        grouped_edges: dict[tuple[str, str, str], list[BiTemporalEvidenceEdge]] = {}
        for edge in active_edges:
            if edge.uuid in decayed_ids:
                continue
            grouped_edges.setdefault((edge.source_uuid, edge.relation, edge.target_uuid), []).append(edge)

        conflicts: list[ConflictEdgeProposal] = []
        for (src, rel, dst), edge_list in sorted(grouped_edges.items()):
            if len(edge_list) < 2:
                continue
            # Winner: highest proof_count, then highest feedback_weight, then latest valid_at
            ranked = sorted(
                edge_list,
                key=lambda e: (e.proof_count, e.feedback_weight, e.valid_at, e.created_at),
                reverse=True,
            )
            winner = ranked[0]
            for rival in ranked[1:]:
                if rival.fact.strip() == winner.fact.strip():
                    continue
                conflicts.append(
                    ConflictEdgeProposal(
                        source_uuid=src,
                        relation=rel,
                        target_uuid=dst,
                        keep_edge_uuid=winner.uuid,
                        keep_fact=winner.fact,
                        supersede_edge_uuid=rival.uuid,
                        supersede_fact=rival.fact,
                        recommended_invalidation={
                            "edge_uuid": rival.uuid,
                            "invalid_at": now.isoformat(),
                            "reason": f"hygiene_conflict_superseded_by:{winner.uuid}",
                        },
                    )
                )

        return HygieneReport(
            domain_id=domain_id,
            as_of=now.isoformat(),
            dry_run=dry_run,
            scanned_entities=len(entities),
            scanned_active_edges=len(active_edges),
            stale_candidates=tuple(stale_candidates),
            decayed_edge_ids=tuple(decayed_ids),
            duplicate_entity_clusters=tuple(dup_clusters),
            conflict_proposals=tuple(conflicts),
        )


def hygiene_report_to_dict(report: HygieneReport) -> dict[str, Any]:
    return asdict(report)
