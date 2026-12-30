"""Immutable manifest, approval, training, blind-eval, and rollout models for PostTrain Plugin."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Literal

from pydantic import BaseModel, Field

TrainingMode = Literal["sft_lora", "dpo", "grpo"]
RunStatus = Literal[
    "pending_approval",
    "approved",
    "rejected",
    "trained",
    "eval_passed",
    "eval_failed",
    "shadow",
    "canary",
    "full",
    "rolled_back",
]
RolloutStage = Literal["shadow", "canary", "full", "rollback"]


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


class ApprovalReceipt(BaseModel):
    decision: Literal["approved", "rejected"]
    approval_ref: str
    approver: str
    decided_at: datetime = Field(default_factory=utc_now)
    reason: str = ""
    verified_dataset_sha256: str
    verified_eval_sha256: str


class TrainingArtifactReceipt(BaseModel):
    backend: str
    queue: str
    execution_mode: str = "dry_run"
    adapter_version: str
    target_model: str
    adapter_path: str = ""
    adapter_sha256: str
    job_spec_path: str
    trainer_config_path: str
    remote_host: str = ""
    submitted_at: datetime = Field(default_factory=utc_now)
    metrics: dict[str, Any] = Field(default_factory=dict)


class BlindEvalSummary(BaseModel):
    eval_run_id: str
    passed: bool
    pass_rate: float
    baseline_pass_rate: float
    min_pass_rate_required: float
    security_leak_rate: float
    improved_count: int
    regressed_count: int
    golden_dataset_sha256: str
    diff_report_path: str
    evaluated_at: datetime = Field(default_factory=utc_now)
    summary: str = ""


class RolloutHistoryEntry(BaseModel):
    stage: RolloutStage
    canary_percent: int
    actor: str
    reason: str = ""
    at: datetime = Field(default_factory=utc_now)
    proxy_response: dict[str, Any] = Field(default_factory=dict)
    vllm_response: dict[str, Any] | None = None


class FrozenRunManifest(BaseModel):
    """Immutable-hashed lifecycle record stored at `<run_dir>/manifest.json`."""

    run_id: str
    domain_id: str
    lora_slot_id: str
    base_model_family: str
    training_mode: TrainingMode
    source_table: Literal["atif_trajectories", "decision_gate_logs", "hybrid"]
    since_ts: datetime
    as_of_max_ts: datetime
    created_at: datetime = Field(default_factory=utc_now)

    train_file: str
    eval_file: str
    approval_report_file: str
    dataset_sha256: str
    eval_sha256: str
    hyperparams: dict[str, Any] = Field(default_factory=dict)

    total_samples: int
    positive_samples: int
    negative_samples: int
    dropped_unverified: int = 0
    dropped_time_travel_leaks: int = 0

    status: RunStatus = "pending_approval"
    approval: ApprovalReceipt | None = None
    training: TrainingArtifactReceipt | None = None
    blind_eval: BlindEvalSummary | None = None
    rollout_history: list[RolloutHistoryEntry] = Field(default_factory=list)


class PromotionProposal(BaseModel):
    """Outer -> Inner Flywheel distillation promotion verdict."""

    domain_id: str
    lora_slot_id: str
    eligible: bool
    daily_calls: int
    min_daily_calls: int
    stable_days: int
    min_stable_days: int
    hard_accuracy: float
    min_accuracy: float
    reasons: list[str] = Field(default_factory=list)
    recommended_command: str = ""


class FallbackCircuitBreakerDecision(BaseModel):
    """Inner -> Outer Flywheel emergency fallback verdict."""

    domain_id: str
    lora_slot_id: str
    should_rollback: bool
    negative_rate_delta: float
    max_negative_rate_delta: float
    campaign_mutation_flagged: bool
    reasons: list[str] = Field(default_factory=list)
    recommended_action: Literal["keep_routing", "rollback_to_zero_and_refine"]
