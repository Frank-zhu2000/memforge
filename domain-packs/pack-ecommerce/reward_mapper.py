"""E-Commerce External Hard Reward Attribution Mapper (Domain Pack Slot 4).

Maps hard-verified business callbacks (human audit review verdicts, pricing/promo
verifiers, order settlement without return, CS escalation/complaint tickets, and
campaign rule validator errors) into normalized [-1.0, 1.0] rewards and training labels.

Strictly enforces the anti-collapse rule: only hard-verified external outcomes can
drive Outer Flywheel graph/prompt updates or Inner Flywheel LoRA training selection.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

DOMAIN_ID = "ecommerce"

DECLARED_SIGNAL_WEIGHTS: dict[str, float] = {
    "audit_human_review_match": 1.0,
    "guide_price_promo_verified": 0.9,
    "guide_conversion_no_return": 0.7,
    "human_escalation_or_complaint": 1.0,
    "ops_rule_validation_error": 0.9,
}


@dataclass(frozen=True)
class MappedEcommerceReward:
    domain_id: str
    signal_id: str
    reward_score: float
    weighted_score: float
    sample_label: Literal["positive", "negative", "neutral"]
    hard_verified: bool
    should_trigger_outer_flywheel: bool
    lora_training_eligible: bool
    rationale: str


def map_ecommerce_reward(signal_id: str, payload: dict[str, Any]) -> MappedEcommerceReward:
    if signal_id not in DECLARED_SIGNAL_WEIGHTS:
        raise ValueError(f"Undeclared ecommerce reward signal_id: '{signal_id}'")

    weight = DECLARED_SIGNAL_WEIGHTS[signal_id]
    hard_verified = bool(payload.get("hard_verified", True))

    if signal_id == "audit_human_review_match":
        ai_verdict = str(payload.get("ai_verdict", "")).strip()
        human_verdict = str(payload.get("human_verdict", "")).strip()
        if ai_verdict and ai_verdict == human_verdict:
            score = 1.0
            label: Literal["positive", "negative", "neutral"] = "positive"
            trigger = False
            rationale = f"audit verdict matched human review ({human_verdict})"
        elif ai_verdict == "auto_approve" and human_verdict in ("hard_reject", "manual_review"):
            # Severe financial/compliance risk: false auto-approval gets maximum penalty
            score = -1.0
            label = "negative"
            trigger = True
            rationale = f"CRITICAL false auto_approve overruled by human ({human_verdict})"
        else:
            score = -0.7
            label = "negative"
            trigger = True
            rationale = f"audit mismatch ai={ai_verdict} vs human={human_verdict}"

    elif signal_id == "guide_price_promo_verified":
        verified_ok = bool(payload.get("verified_ok", False))
        score = 1.0 if verified_ok else -0.9
        label = "positive" if verified_ok else "negative"
        trigger = not verified_ok
        rationale = "pricing/promo calculation verified" if verified_ok else "pricing/promo verification failed"

    elif signal_id == "guide_conversion_no_return":
        converted = bool(payload.get("converted", False))
        returned = bool(payload.get("returned_within_7d", False))
        if converted and not returned:
            score = 1.0
            label = "positive"
            trigger = False
            rationale = "order converted with zero 7d return"
        elif converted and returned:
            score = -0.5
            label = "negative"
            trigger = False
            rationale = "order returned within 7d attribution window"
        else:
            score = 0.0
            label = "neutral"
            trigger = False
            rationale = "no conversion recorded"

    elif signal_id == "human_escalation_or_complaint":
        severity = str(payload.get("severity", "normal"))
        score = -1.0 if severity in ("high", "regulatory", "false_promise") else -0.75
        label = "negative"
        trigger = True
        rationale = f"customer escalation/complaint (severity={severity})"

    else:  # ops_rule_validation_error
        score = -0.9
        label = "negative"
        trigger = True
        rationale = str(payload.get("error_detail", "campaign rule conflict/validation error"))

    weighted = round(max(-1.0, min(1.0, score * weight)), 4)
    return MappedEcommerceReward(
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
