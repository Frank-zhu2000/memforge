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


class VllmHotSwapError(RuntimeError):
    """Raised when vLLM dynamic LoRA hot-loading fails before traffic shift."""


class VllmLoraClient:
    """Client for vLLM dynamic LoRA hot-loading & unloading (`VLLM_ALLOW_RUNTIME_LORA_UPDATING=True`).

    Calls official OpenAI-compatible vLLM admin endpoints:
    - `POST /v1/load_lora_adapter`   (`{"lora_name", "lora_path"}`)
    - `POST /v1/unload_lora_adapter` (`{"lora_name"}`)
    - `GET  /v1/models`
    """

    def __init__(
        self,
        *,
        base_url: str,
        api_key: str = "",
        timeout_sec: float = 30.0,
        http_client: httpx.Client | None = None,
    ) -> None:
        self._base = base_url.rstrip("/")
        if self._base.endswith("/v1"):
            self._base = self._base[:-3]
        self._api_key = api_key
        self._timeout = timeout_sec
        self._client = http_client

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if self._api_key:
            headers["Authorization"] = f"Bearer {self._api_key}"
        return headers

    def _make_client(self) -> tuple[httpx.Client, bool]:
        if self._client is not None:
            return self._client, False
        is_local = "127.0.0.1" in self._base or "localhost" in self._base
        return httpx.Client(timeout=self._timeout, trust_env=not is_local), True

    def load_lora_adapter(self, *, lora_name: str, lora_path: str) -> dict[str, Any]:
        if not lora_name.strip() or not lora_path.strip():
            raise ValueError("Both lora_name and lora_path are required for vLLM hot-loading")
        client, close_after = self._make_client()
        try:
            resp = client.post(
                f"{self._base}/v1/load_lora_adapter",
                headers=self._headers(),
                json={"lora_name": lora_name, "lora_path": lora_path},
            )
            if resp.status_code == 400 and (
                "already been loaded" in resp.text.lower() or "already exists" in resp.text.lower()
            ):
                return {"action": "load_lora_adapter", "status": "already_loaded", "lora_name": lora_name}
            if resp.status_code >= 400:
                raise VllmHotSwapError(
                    f"vLLM /v1/load_lora_adapter failed (HTTP {resp.status_code}): {resp.text[:300]}"
                )
            return {
                "action": "load_lora_adapter",
                "status": "loaded",
                "lora_name": lora_name,
                "lora_path": lora_path,
                "detail": resp.text.strip()[:240],
            }
        except VllmHotSwapError:
            raise
        except Exception as exc:
            raise VllmHotSwapError(f"vLLM /v1/load_lora_adapter unreachable: {exc}") from exc
        finally:
            if close_after:
                client.close()

    def unload_lora_adapter(self, *, lora_name: str) -> dict[str, Any]:
        if not lora_name.strip():
            raise ValueError("lora_name is required for vLLM unload")
        client, close_after = self._make_client()
        try:
            resp = client.post(
                f"{self._base}/v1/unload_lora_adapter",
                headers=self._headers(),
                json={"lora_name": lora_name},
            )
            if resp.status_code in (400, 404) and (
                "cannot be found" in resp.text.lower() or "not found" in resp.text.lower()
            ):
                return {"action": "unload_lora_adapter", "status": "already_unloaded", "lora_name": lora_name}
            if resp.status_code >= 400:
                return {
                    "action": "unload_lora_adapter",
                    "status": "warning_http_error",
                    "http_status": resp.status_code,
                    "detail": resp.text.strip()[:240],
                }
            return {
                "action": "unload_lora_adapter",
                "status": "unloaded",
                "lora_name": lora_name,
                "detail": resp.text.strip()[:240],
            }
        except Exception as exc:
            return {"action": "unload_lora_adapter", "status": "warning_unreachable", "detail": str(exc)[:240]}
        finally:
            if close_after:
                client.close()

    def list_loaded_models(self) -> list[str]:
        client, close_after = self._make_client()
        try:
            resp = client.get(f"{self._base}/v1/models", headers=self._headers())
            resp.raise_for_status()
            data = resp.json().get("data", [])
            return [str(m.get("id", "")) for m in data if isinstance(m, dict) and m.get("id")]
        finally:
            if close_after:
                client.close()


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
    vllm_url: str = "",
    vllm_api_key: str = "",
    lora_path_override: str = "",
    unload_on_rollback: bool = True,
    http_client: httpx.Client | None = None,
    vllm_http_client: httpx.Client | None = None,
) -> FrozenRunManifest:
    """Stage 5: Zero-downtime vLLM LoRA hot-load/unload + `kernel/proxy` domain routing.

    Ordering safety invariants:
    - Forward rollout (`shadow|canary|full`): Load LoRA into vLLM FIRST -> Shift Proxy traffic SECOND.
      If vLLM rejects the adapter, Proxy routing is untouched (zero 404 traffic impact).
    - Emergency rollback (`rollback`): Drop Proxy traffic to 0% FIRST -> Unload LoRA from vLLM SECOND.
    """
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

    vllm_client = (
        VllmLoraClient(base_url=vllm_url, api_key=vllm_api_key, http_client=vllm_http_client)
        if vllm_url.strip()
        else None
    )
    vllm_resp: dict[str, Any] | None = None

    # Forward rollout Step 1: Hot-load adapter into vLLM BEFORE exposing to Proxy traffic
    if stage != "rollback" and vllm_client is not None:
        assert manifest.training is not None
        resolved_lora_path = lora_path_override.strip() or manifest.training.adapter_path or str(run_dir / "adapter")
        vllm_resp = vllm_client.load_lora_adapter(
            lora_name=manifest.training.target_model,
            lora_path=resolved_lora_path,
        )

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

    # Rollback Step 2: After Proxy traffic is safely cut to 0%, unload LoRA from vLLM to free GPU VRAM
    if stage == "rollback" and vllm_client is not None and unload_on_rollback and manifest.training is not None:
        vllm_resp = vllm_client.unload_lora_adapter(lora_name=manifest.training.target_model)

    manifest.rollout_history.append(
        RolloutHistoryEntry(
            stage=stage,
            canary_percent=effective_percent,
            actor=actor,
            reason=reason,
            at=utc_now(),
            proxy_response=proxy_resp,
            vllm_response=vllm_resp,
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
