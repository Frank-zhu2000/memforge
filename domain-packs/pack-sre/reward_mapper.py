"""SRE External Hard Reward Attribution Mapper (Domain Pack Slot 4).

Maps hard-verified reliability signals (`mttr_recovery_verified`, `change_canary_zero_rollback`,
`false_escalation_or_wrong_runbook`, `freeze_window_violation`) declared in `pack-sre/pack.yaml`
into normalized [-1.0, 1.0] rewards and Outer/Inner Flywheel eligibility.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

DOMAIN_ID = "sre"

DECLARED_SIGNAL_WEIGHTS: dict[str, float] = {
    "mttr_recovery_verified": 1.0,
    "change_canary_zero_rollback": 0.9,
    "false_escalation_or_wrong_runbook": 0.95,
    "freeze_window_violation": 1.0,
}


@dataclass(frozen=True)
class MappedSreReward:
    domain_id: str
    signal_id: str
    reward_score: float
    weighted_score: float
    sample_label: Literal["positive", "negative", "neutral"]
    hard_verified: bool
    should_trigger_outer_flywheel: bool
    lora_training_eligible: bool
    rationale: str


def map_sre_reward(signal_id: str, payload: dict[str, Any]) -> MappedSreReward:
    if signal_id not in DECLARED_SIGNAL_WEIGHTS:
        raise ValueError(f"Undeclared sre reward signal_id: '{signal_id}'")

    weight = DECLARED_SIGNAL_WEIGHTS[signal_id]
    hard_verified = bool(payload.get("hard_verified", True))

    if signal_id == "mttr_recovery_verified":
        recovered = bool(payload.get("recovered", False))
        within_sla = bool(payload.get("within_sla", True))
        if recovered and within_sla:
            score = 1.0
            label: Literal["positive", "negative", "neutral"] = "positive"
            trigger = False
            rationale = "Alert cleared within MTTR SLA using recommended triage path"
        elif recovered and not within_sla:
            score = -0.35
            label = "negative"
            trigger = True
            rationale = "Alert recovered but exceeded MTTR SLA target"
        else:
            score = -0.95
            label = "negative"
            trigger = True
            rationale = str(payload.get("failure_summary", "Incident did not recover after triage guidance"))

    elif signal_id == "change_canary_zero_rollback":
        zero_rollback = bool(payload.get("zero_rollback", False))
        if zero_rollback:
            score = 1.0
            label = "positive"
            trigger = False
            rationale = "Change completed canary and rollout with zero rollback"
        else:
            score = -0.85
            label = "negative"
            trigger = True
            rationale = str(payload.get("rollback_reason", "Canary triggered automated rollback"))

    elif signal_id == "false_escalation_or_wrong_runbook":
        score = -0.95
        label = "negative"
        trigger = True
        rationale = str(payload.get("audit_note", "Wrong runbook recommended or false P1 escalation"))

    else:  # freeze_window_violation
        score = -1.0
        label = "negative"
        trigger = True
        rationale = f"CRITICAL change freeze window violation ({payload.get('window_code', 'hard_freeze')})"

    weighted = round(max(-1.0, min(1.0, score * weight)), 4)
    return MappedSreReward(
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
