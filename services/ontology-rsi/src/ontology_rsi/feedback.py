"""Trace Feedback Ingestion, Streaming Weight Updates, and Conflict Invalidation.

Combines:
- Cognee (Apache-2.0) `apply_feedback_weights`: streaming `w + alpha * (r - w)`,
  4-decimal rounding, implicit-vs-explicit alpha scaling (0.5x), and per-trace idempotency.
- Hindsight (MIT) `proof_count` reinforcement + `source_memory_ids` + `history` audit trail.
- Graphiti (Apache-2.0) bi-temporal non-destructive conflict invalidation (`invalid_at` + `expired_at`).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Literal

from shared.contracts.bitemporal_edge import EvidenceHistoryEntry, utc_now

from .graph_store import InMemoryBiTemporalGraphStore

DEFAULT_FEEDBACK_ALPHA = 0.25
IMPLICIT_FEEDBACK_ALPHA_FACTOR = 0.5
FEEDBACK_WEIGHT_DECIMALS = 4


def normalize_reward_to_unit(reward_score: float) -> float:
    """Map MemForge normalized reward [-1.0, 1.0] into [0.0, 1.0] for Cognee weight updates."""
    clamped = max(-1.0, min(1.0, float(reward_score)))
    return round((clamped + 1.0) / 2.0, FEEDBACK_WEIGHT_DECIMALS)


def stream_update_weight(previous_weight: float, normalized_rating: float, alpha: float) -> float:
    """Cognee streaming weight update with [0, 1] clipping and 4-decimal rounding."""
    if alpha <= 0.0 or alpha > 1.0:
        raise ValueError("alpha must be in range (0, 1]")
    updated = float(previous_weight) + alpha * (normalized_rating - float(previous_weight))
    return round(max(0.0, min(1.0, updated)), FEEDBACK_WEIGHT_DECIMALS)


@dataclass(frozen=True)
class TraceFeedbackRequest:
    domain_id: str
    trace_id: str
    jev_label: Literal["conflict", "boundary_change", "new_rule", "reinforcement", "none"]
    feedback_text: str = ""
    hard_verified: bool = True
    reward_score: float = 0.0
    feedback_source: Literal["explicit", "implicit"] = "explicit"
    used_edge_ids: tuple[str, ...] = ()
    invalidate_edge_ids: tuple[str, ...] = ()
    event_ts: datetime | None = None


@dataclass(frozen=True)
class TraceFeedbackResult:
    accepted: bool
    reason: str
    updated_edge_ids: list[str] = field(default_factory=list)
    reinforced_edge_ids: list[str] = field(default_factory=list)
    invalidated_edge_ids: list[str] = field(default_factory=list)
    skipped_idempotent_ids: list[str] = field(default_factory=list)


class TraceFeedbackProcessor:
    """Idempotent trace feedback processor enforcing anti-collapse hard-verified signal rules."""

    def __init__(self, store: InMemoryBiTemporalGraphStore, *, alpha: float = DEFAULT_FEEDBACK_ALPHA) -> None:
        self._store = store
        self._alpha = alpha
        # (domain_id, trace_id) -> set of edge_ids already processed
        self._applied_registry: dict[tuple[str, str], set[str]] = {}

    def apply(self, req: TraceFeedbackRequest) -> TraceFeedbackResult:
        if not req.hard_verified:
            return TraceFeedbackResult(
                accepted=False,
                reason="anti_collapse_rejected: hard_verified external signal required",
            )

        now = req.event_ts or utc_now()
        effective_alpha = (
            self._alpha
            if req.feedback_source == "explicit"
            else self._alpha * IMPLICIT_FEEDBACK_ALPHA_FACTOR
        )
        normalized_rating = normalize_reward_to_unit(req.reward_score)

        trace_key = (req.domain_id, req.trace_id)
        already_applied = self._applied_registry.setdefault(trace_key, set())

        updated_ids: list[str] = []
        reinforced_ids: list[str] = []
        invalidated_ids: list[str] = []
        skipped_ids: list[str] = []

        # 1. Explicit conflict invalidation (non-destructive bi-temporal expiry)
        for edge_id in req.invalidate_edge_ids:
            if edge_id in already_applied:
                skipped_ids.append(edge_id)
                continue
            edge = self._store.invalidate_edge(
                domain_id=req.domain_id,
                edge_uuid=edge_id,
                invalid_at=now,
                expired_at=now,
                trace_id=req.trace_id,
                reason=f"trace_conflict:{req.feedback_text[:120]}",
            )
            if edge is not None:
                invalidated_ids.append(edge_id)
                already_applied.add(edge_id)

        # 2. Streaming feedback_weight + proof_count updates on retrieved edges
        for edge_id in req.used_edge_ids:
            if edge_id in already_applied:
                skipped_ids.append(edge_id)
                continue
            edge = self._store.get_edge(req.domain_id, edge_id)
            if edge is None:
                continue

            old_w = edge.feedback_weight
            new_w = stream_update_weight(old_w, normalized_rating, effective_alpha)
            edge.feedback_weight = new_w
            edge.history.append(
                EvidenceHistoryEntry(
                    at=now,
                    action="feedback_weighted",
                    source_trace_id=req.trace_id,
                    delta_proof=0,
                    note=f"w:{old_w:.4f}->{new_w:.4f} score={req.reward_score:.2f} src={req.feedback_source}",
                )
            )
            updated_ids.append(edge_id)

            # Positive hard-verified reinforcement increments proof_count
            if req.reward_score >= 0.5 and req.jev_label in ("reinforcement", "new_rule"):
                edge.reinforce(
                    source_memory_id=f"trace:{req.trace_id}",
                    trace_id=req.trace_id,
                    note="hard_verified_positive_trace",
                )
                reinforced_ids.append(edge_id)

            already_applied.add(edge_id)

        return TraceFeedbackResult(
            accepted=True,
            reason="applied",
            updated_edge_ids=updated_ids,
            reinforced_edge_ids=reinforced_ids,
            invalidated_edge_ids=invalidated_ids,
            skipped_idempotent_ids=skipped_ids,
        )
