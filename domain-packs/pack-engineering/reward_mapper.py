"""Internal Engineering External Hard Reward Attribution Mapper (Domain Pack Slot 4).

Maps hard-verified R&D signals (`ci_unit_and_lint_pass`, `pr_review_approved_first_pass`,
`repeated_same_tool_error_2x`, `prod_rollback_incident`) declared in `pack-engineering/pack.yaml`
into normalized [-1.0, 1.0] rewards and Outer/Inner Flywheel training eligibility.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

DOMAIN_ID = "engineering"

DECLARED_SIGNAL_WEIGHTS: dict[str, float] = {
    "ci_unit_and_lint_pass": 1.0,
    "pr_review_approved_first_pass": 0.9,
    "repeated_same_tool_error_2x": 0.85,
    "prod_rollback_incident": 1.0,
}


@dataclass(frozen=True)
class MappedEngineeringReward:
    domain_id: str
    signal_id: str
    reward_score: float
    weighted_score: float
    sample_label: Literal["positive", "negative", "neutral"]
    hard_verified: bool
    should_trigger_outer_flywheel: bool
    lora_training_eligible: bool
    rationale: str


def map_engineering_reward(signal_id: str, payload: dict[str, Any]) -> MappedEngineeringReward:
    if signal_id not in DECLARED_SIGNAL_WEIGHTS:
        raise ValueError(f"Undeclared engineering reward signal_id: '{signal_id}'")

    weight = DECLARED_SIGNAL_WEIGHTS[signal_id]
    hard_verified = bool(payload.get("hard_verified", True))

    if signal_id == "ci_unit_and_lint_pass":
        tests_passed = bool(payload.get("tests_passed", False))
        lint_passed = bool(payload.get("lint_passed", True))
        if tests_passed and lint_passed:
            score = 1.0
            label: Literal["positive", "negative", "neutral"] = "positive"
            trigger = False
            rationale = "CI unit tests and lint checks passed"
        elif tests_passed and not lint_passed:
            score = -0.35
            label = "negative"
            trigger = False
            rationale = "CI unit tests passed but lint/typecheck failed"
        else:
            score = -0.9
            label = "negative"
            trigger = True
            rationale = str(payload.get("failure_summary", "CI unit test regression"))

    elif signal_id == "pr_review_approved_first_pass":
        approved_first_pass = bool(payload.get("approved_first_pass", False))
        changes_requested = bool(payload.get("changes_requested", False))
        if approved_first_pass:
            score = 1.0
            label = "positive"
            trigger = False
            rationale = "PR approved on first review pass"
        elif changes_requested:
            score = -0.6
            label = "negative"
            trigger = True
            rationale = str(payload.get("review_note", "PR review requested redline fixes"))
        else:
            score = 0.0
            label = "neutral"
            trigger = False
            rationale = "PR review still pending"

    elif signal_id == "repeated_same_tool_error_2x":
        repeat_count = int(payload.get("repeat_count", 2))
        score = -0.85 if repeat_count >= 2 else -0.3
        label = "negative"
        trigger = repeat_count >= 2
        rationale = f"same tool/rule error repeated {repeat_count}x ({payload.get('error_signature', 'unknown')})"

    else:  # prod_rollback_incident
        severity = str(payload.get("severity", "P1"))
        score = -1.0
        label = "negative"
        trigger = True
        rationale = f"CRITICAL production rollback incident ({severity})"

    weighted = round(max(-1.0, min(1.0, score * weight)), 4)
    return MappedEngineeringReward(
        domain_id=DOMAIN_ID,
        signal_id=signal_id,
        reward_score=score,
        weighted_score=weighted,
        sample_label=label,
        hard_verified=hard_verified,
        should_trigger_outer_flywheel=hard_verified and trigger,
        lora_training_eligible=hard_verified and label != "neutral",
        rationale=rationale,
    )
