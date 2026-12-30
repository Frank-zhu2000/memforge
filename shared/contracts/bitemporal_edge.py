"""Unified Bi-Temporal + Evidence-Counted Graph Contracts (MemForge Kernel).

Combines:
- Graphiti bi-temporal validity & transaction timestamps (prevents training time-travel leakage)
- Hindsight observation evidence counting (proof_count + source_memory_ids + evolution history)
- Cognee streaming feedback weighting (feedback_weight)

All Domain Pack entities and edges MUST inherit from these base classes.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Literal
from uuid import uuid4

from pydantic import BaseModel, Field, model_validator


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


class EvidenceHistoryEntry(BaseModel):
    """Immutable audit record of how a fact/edge evolved."""

    at: datetime = Field(default_factory=utc_now)
    action: Literal["created", "reinforced", "refined", "contradicted", "invalidated", "feedback_weighted"]
    source_trace_id: str | None = None
    delta_proof: int = 0
    note: str = ""


class DomainEntity(BaseModel):
    """Base class for any domain-specific ontology node."""

    uuid: str = Field(default_factory=lambda: str(uuid4()))
    domain_id: str = Field(..., min_length=2, description="Hard isolation partition key")
    entity_type: str = Field(..., min_length=2)
    canonical_key: str = Field(..., min_length=1, description="Deterministic business/code dedup key")
    name: str
    summary: str = ""
    attributes: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime = Field(default_factory=utc_now)
    updated_at: datetime = Field(default_factory=utc_now)


class BiTemporalEvidenceEdge(BaseModel):
    """Base class for all graph relationships across every Domain Pack.

    Two orthogonal time axes:
    1. Event / Business validity: ``valid_at`` .. ``invalid_at`` (e.g., 618 promo window, API deprecation).
    2. System transaction time:   ``created_at`` .. ``expired_at`` (what the system knew at ``as_of``).
    """

    uuid: str = Field(default_factory=lambda: str(uuid4()))
    domain_id: str = Field(..., min_length=2)
    relation: str = Field(..., min_length=2)
    source_uuid: str
    target_uuid: str
    fact: str = Field(..., min_length=2, description="Human-readable canonical statement")

    # Axis 1: Business/Event validity window
    valid_at: datetime = Field(default_factory=utc_now)
    invalid_at: datetime | None = Field(
        default=None,
        description="When the fact ceased to be true in the real world (None = still valid)",
    )

    # Axis 2: System transaction time (anti-leakage anchor for offline RL/SFT replay)
    created_at: datetime = Field(default_factory=utc_now)
    expired_at: datetime | None = Field(
        default=None,
        description="When the system superseded/invalidated this edge (never hard-deleted)",
    )

    # Hindsight-style evidence grounding + Cognee-style feedback weight
    proof_count: int = Field(default=1, ge=1)
    source_memory_ids: list[str] = Field(default_factory=list)
    feedback_weight: float = Field(default=0.5, ge=0.0, le=1.0)
    history: list[EvidenceHistoryEntry] = Field(default_factory=list)
    attributes: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _validate_windows(self) -> BiTemporalEvidenceEdge:
        if self.invalid_at is not None and self.invalid_at < self.valid_at:
            raise ValueError("invalid_at cannot precede valid_at")
        if self.expired_at is not None and self.expired_at < self.created_at:
            raise ValueError("expired_at cannot precede created_at")
        return self

    def is_visible_at(self, *, as_of: datetime, business_time: datetime | None = None) -> bool:
        """Return True iff this edge was known at ``as_of`` and valid at ``business_time``.

        Offline post-training replay MUST pass ``as_of=turn.as_of_ts`` to prevent future leakage.
        """
        if self.created_at > as_of:
            return False
        if self.expired_at is not None and self.expired_at <= as_of:
            return False
        ref_business = business_time or as_of
        if self.valid_at > ref_business:
            return False
        if self.invalid_at is not None and self.invalid_at <= ref_business:
            return False
        return True

    def reinforce(self, source_memory_id: str, trace_id: str | None = None, note: str = "") -> None:
        if source_memory_id not in self.source_memory_ids:
            self.source_memory_ids.append(source_memory_id)
        self.proof_count += 1
        self.history.append(
            EvidenceHistoryEntry(
                action="reinforced",
                source_trace_id=trace_id,
                delta_proof=1,
                note=note,
            )
        )

    def invalidate(self, *, invalid_at: datetime, expired_at: datetime | None = None, trace_id: str | None = None, reason: str = "") -> None:
        ts = expired_at or utc_now()
        self.invalid_at = invalid_at
        self.expired_at = ts
        self.history.append(
            EvidenceHistoryEntry(
                at=ts,
                action="invalidated",
                source_trace_id=trace_id,
                note=reason,
            )
        )
