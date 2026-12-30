"""Stage 4 (Double-Blind Eval + Per-Case Diff via `services/ontology-rsi`),
Stage 5 (Proxy Canary / Shadow / Full / 1-Second Rollback),
and Bidirectional Flywheel Bridge (Outer->Inner promotion & Inner->Outer circuit-breaker).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx

from .models import (
    BlindEvalSummary,
    FallbackCircuitBreakerDecision,
    FrozenRunManifest,
    PromotionProposal,
    RolloutHistoryEntry,
    RolloutStage,
    utc_now,
)
from .pack_reader import PostTrainPackCatalog
from .prepare import load_manifest, save_manifest


class RolloutGateError(PermissionError):
    """Raised when forward rollout is attempted without passing blind eval & approval."""


def _render_blind_eval_diff_md(manifest: FrozenRunManifest, gate_payload: dict[str, Any]) -> str:
    lines = [
        f"# Double-Blind Evaluation Diff Report — `{manifest.run_id}`",
        "",
        f"- **Domain / Slot**: `{manifest.domain_id}` / `{manifest.lora_slot_id}`",
        f"- **Adapter Version**: `{manifest.training.adapter_version if manifest.training else 'unknown'}`",
        f"- **Eval Run ID**: `{gate_payload['eval_run_id']}` (mode: `{gate_payload.get('eval_mode', 'deterministic')}`)",
        f"- **Verdict**: `{'PASS' if gate_payload['passed'] else 'REJECTED'}` — {gate_payload.get('summary', '')}",
        f"- **Pass Rate**: `{gate_payload['pass_rate']:.2%}` (baseline `{gate_payload['baseline_pass_rate']:.2%}`, min required `{gate_payload['min_pass_rate_required']:.2%}`)",
        f"- **Security Leak Rate**: `{gate_payload['security_leak_rate']:.2%}`",
        f"- **Diff Totals**: improved=`{gate_payload['improved_count']}`, regressed=`{gate_payload['regressed_count']}`",
        "",
        "## Per-Case Diff Table",
        "| Case ID | Scenario | Category | Baseline | Candidate | Judge Score | Diff | Notes |",
        "| :--- | :--- | :--- | :---: | :---: | :---: | :--- | :--- |",
    ]
    for item in gate_payload.get("case_diffs", []):
        b = "PASS" if item["baseline_passed"] else "FAIL"
        c = "PASS" if item["candidate_passed"] else "FAIL"
        js = f"{float(item['judge_score']):.2f}" if item.get("judge_score") is not None else "-"
        lines.append(
            f"| `{item['case_id']}` | `{item['scenario']}` | `{item['category']}` | {b} | {c} | `{js}` | `{item['diff_status']}` | {item.get('notes', '')} |"
        )
    return "\n".join(lines) + "\n"


def run_blind_eval(
    *,
    run_dir: Path,
    ontology_rsi_url: str = "http://127.0.0.1:8790",
    candidate_prompt_patch: str = "",
    eval_mode: str = "deterministic",
    candidate_model: str | None = None,
    baseline_model: str | None = None,
    sample_limit: int | None = None,
    http_client: httpx.Client | None = None,
) -> FrozenRunManifest:
    """Stage 4: Calls `services/ontology-rsi` `POST /v1/eval/gate` and emits per-case Diff."""
    manifest = load_manifest(run_dir)
    if manifest.training is None or manifest.status not in ("trained", "eval_failed", "eval_passed"):
        raise ValueError(
            f"Run '{manifest.run_id}' must complete Stage 3 training before blind-eval (status='{manifest.status}')"
        )

    is_local = "127.0.0.1" in ontology_rsi_url or "localhost" in ontology_rsi_url
    timeout_s = 180.0 if eval_mode == "llm_judge" else 30.0
    client = http_client or httpx.Client(timeout=timeout_s, trust_env=not is_local)
    close_after = http_client is None
    try:
        req_body: dict[str, Any] = {
            "domain_id": manifest.domain_id,
            "candidate_asset_id": manifest.training.adapter_version,
            "candidate_prompt_patch": candidate_prompt_patch,
            "trigger_reason": f"inner_posttrain_blind_eval:{manifest.run_id}",
            "eval_mode": eval_mode,
        }
        if candidate_model:
            req_body["candidate_model"] = candidate_model
        if baseline_model:
            req_body["baseline_model"] = baseline_model
        if sample_limit is not None:
            req_body["sample_limit"] = sample_limit

        resp = client.post(
            f"{ontology_rsi_url.rstrip('/')}/v1/eval/gate",
            json=req_body,
        )
        resp.raise_for_status()
        gate_data: dict[str, Any] = resp.json()
    finally:
        if close_after:
            client.close()

    json_report_path = run_dir / "blind_eval_report.json"
    json_report_path.write_text(json.dumps(gate_data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    diff_md_path = run_dir / "blind_eval_diff.md"
    diff_md_path.write_text(_render_blind_eval_diff_md(manifest, gate_data), encoding="utf-8")

    manifest.blind_eval = BlindEvalSummary(
        eval_run_id=str(gate_data["eval_run_id"]),
        passed=bool(gate_data["passed"]),
        pass_rate=float(gate_data["pass_rate"]),
        baseline_pass_rate=float(gate_data["baseline_pass_rate"]),
        min_pass_rate_required=float(gate_data["min_pass_rate_required"]),
        security_leak_rate=float(gate_data["security_leak_rate"]),
        improved_count=int(gate_data["improved_count"]),
        regressed_count=int(gate_data["regressed_count"]),
        golden_dataset_sha256=str(gate_data["golden_dataset_sha256"]),
        diff_report_path=str(diff_md_path),
        evaluated_at=utc_now(),
        summary=str(gate_data.get("summary", "")),
    )
    manifest.status = "eval_passed" if manifest.blind_eval.passed else "eval_failed"
    save_manifest(run_dir, manifest)
    return manifest


def rollout_model(
    *,
    run_dir: Path,
    stage: RolloutStage,
    proxy_url: str = "http://127.0.0.1:8787",
    canary_percent: int | None = None,
    scenario_id: str | None = None,
    role_id: str | None = None,
    actor: str = "posttrain-plugin",
    reason: str = "",
    http_client: httpx.Client | None = None,
) -> FrozenRunManifest:
    """Stage 5: Updates `kernel/proxy` domain LoRA route (`shadow|canary|full|rollback`)."""
    manifest = load_manifest(run_dir)

    if stage != "rollback":
        if manifest.approval is None or manifest.approval.decision != "approved" or not manifest.approval.approval_ref:
            raise RolloutGateError(f"Run '{manifest.run_id}' missing valid approval_ref for rollout")
        if manifest.blind_eval is None or not manifest.blind_eval.passed:
            raise RolloutGateError(
                f"Run '{manifest.run_id}' did not pass Stage 4 blind-eval; forward rollout blocked"
            )
        if manifest.training is None:
            raise RolloutGateError(f"Run '{manifest.run_id}' missing training artifact receipt")

    proxy_stage = "off" if stage == "rollback" else stage
    effective_percent = (
        0
        if stage in ("rollback", "shadow")
        else (100 if stage == "full" else (canary_percent if canary_percent is not None else 20))
    )

    payload: dict[str, Any] = {
        "slot_id": manifest.lora_slot_id,
        "stage": proxy_stage,
        "canary_percent": effective_percent,
        "actor": actor,
        "reason": reason or f"rollout:{stage}",
    }
    if stage != "rollback":
        assert manifest.training is not None
        assert manifest.blind_eval is not None
        assert manifest.approval is not None
        payload.update(
            {
                "lora_version": manifest.training.adapter_version,
                "target_model": manifest.training.target_model,
                "eval_run_id": manifest.blind_eval.eval_run_id,
                "approval_ref": manifest.approval.approval_ref,
            }
        )
        if scenario_id:
            payload["scenario_id"] = scenario_id
        if role_id:
            payload["role_id"] = role_id

    is_local = "127.0.0.1" in proxy_url or "localhost" in proxy_url
    client = http_client or httpx.Client(timeout=15.0, trust_env=not is_local)
    close_after = http_client is None
    try:
        resp = client.post(
            f"{proxy_url.rstrip('/')}/v1/domains/{manifest.domain_id}/routes/lora",
            json=payload,
        )
        resp.raise_for_status()
        proxy_resp: dict[str, Any] = resp.json()
    finally:
        if close_after:
            client.close()

    manifest.rollout_history.append(
        RolloutHistoryEntry(
            stage=stage,
            canary_percent=effective_percent,
            actor=actor,
            reason=reason,
            at=utc_now(),
            proxy_response=proxy_resp,
        )
    )
    manifest.status = "rolled_back" if stage == "rollback" else stage
    save_manifest(run_dir, manifest)
    return manifest


def evaluate_promotion_gate(
    *,
    catalog: PostTrainPackCatalog,
    domain_id: str,
    lora_slot_id: str,
    daily_calls: int,
    stable_days: int,
    hard_accuracy: float,
) -> PromotionProposal:
    """Outer -> Inner Flywheel distillation promotion check using pack.yaml thresholds."""
    _, slot = catalog.require_slot(domain_id, lora_slot_id)
    reasons: list[str] = []
    if daily_calls < slot.min_daily_calls:
        reasons.append(f"daily_calls {daily_calls} < min {slot.min_daily_calls}")
    if stable_days < slot.min_stable_days:
        reasons.append(f"stable_days {stable_days} < min {slot.min_stable_days}")
    if hard_accuracy < slot.min_accuracy:
        reasons.append(f"hard_accuracy {hard_accuracy:.2%} < min {slot.min_accuracy:.2%}")

    eligible = len(reasons) == 0
    cmd = (
        f"memforge-pt prepare --domain {domain_id} --slot {lora_slot_id} --since <ISO-TS>"
        if eligible
        else ""
    )
    return PromotionProposal(
        domain_id=domain_id,
        lora_slot_id=lora_slot_id,
        eligible=eligible,
        daily_calls=daily_calls,
        min_daily_calls=slot.min_daily_calls,
        stable_days=stable_days,
        min_stable_days=slot.min_stable_days,
        hard_accuracy=hard_accuracy,
        min_accuracy=slot.min_accuracy,
        reasons=reasons,
        recommended_command=cmd,
    )


def evaluate_fallback_circuit_breaker(
    *,
    catalog: PostTrainPackCatalog,
    domain_id: str,
    lora_slot_id: str,
    negative_rate_delta: float,
    campaign_mutation_flagged: bool = False,
) -> FallbackCircuitBreakerDecision:
    """Inner -> Outer Flywheel mutation/regression circuit-breaker using pack.yaml thresholds."""
    _, slot = catalog.require_slot(domain_id, lora_slot_id)
    reasons: list[str] = []
    if negative_rate_delta >= slot.max_negative_rate_delta:
        reasons.append(
            f"negative_rate_delta +{negative_rate_delta:.2%} >= threshold +{slot.max_negative_rate_delta:.2%} "
            f"(window={slot.fallback_window_minutes}m)"
        )
    if campaign_mutation_flagged:
        reasons.append("campaign_mutation_flagged=true (sudden promo/rule mutation)")

    should_rollback = len(reasons) > 0
    return FallbackCircuitBreakerDecision(
        domain_id=domain_id,
        lora_slot_id=lora_slot_id,
        should_rollback=should_rollback,
        negative_rate_delta=negative_rate_delta,
        max_negative_rate_delta=slot.max_negative_rate_delta,
        campaign_mutation_flagged=campaign_mutation_flagged,
        reasons=reasons,
        recommended_action="rollback_to_zero_and_refine" if should_rollback else "keep_routing",
    )
