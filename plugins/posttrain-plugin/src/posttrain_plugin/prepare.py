"""Stage 1 (Prepare & Freeze with strict `as_of(turn_ts)` anti-leakage) & Stage 2 (Native Approval).

Guarantees:
1. Only hard-verified external rewards drive sample selection (anti-collapse rule).
2. Retrieved context references with `created_at > turn.as_of_ts` are stripped & counted (zero future leakage).
3. Final PII/secret red-line scan aborts preparation if any unredacted credential survived in source rows.
4. Train/Eval artifacts are content-hashed (SHA-256); Stage 2 approval verifies hashes to detect tampering.
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal
from uuid import uuid4

from .ledger_reader import AtifLedgerReader, parse_ledger_ts
from .models import ApprovalReceipt, FrozenRunManifest, TrainingMode, utc_now
from .pack_reader import LoraSlotSpec, PostTrainDomainSpec, PostTrainPackCatalog

# Final defense-in-depth PII / secret check before freezing post-training datasets
_RAW_SECRET_OR_PII_RE = re.compile(
    r"(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{48,}|ghp_[A-Za-z0-9]{36}|"
    r"AKIA[0-9A-Z]{16}|mch_key=[A-Za-z0-9_-]{16,}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|"
    r"(?<!\d)1[3-9]\d{9}(?!\d)|"
    r"(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d))"
)


class PiiLeakAbortError(RuntimeError):
    """Raised when unredacted PII/secret material is detected during dataset freeze."""


class ManifestTamperedError(RuntimeError):
    """Raised when frozen dataset or eval files differ from their manifest SHA-256."""


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _filter_refs_as_of(raw_refs_json: str, as_of_ts: datetime) -> tuple[list[dict[str, Any]], int]:
    """Strip any context ref whose `created_at` exceeds `turn.as_of_ts` (anti-time-travel)."""
    try:
        parsed = json.loads(raw_refs_json or "[]")
    except json.JSONDecodeError:
        return [], 0
    if not isinstance(parsed, list):
        return [], 0

    safe_refs: list[dict[str, Any]] = []
    dropped = 0
    for item in parsed:
        if not isinstance(item, dict):
            continue
        created_raw = item.get("created_at")
        if isinstance(created_raw, str) and created_raw.strip():
            ref_created = parse_ledger_ts(created_raw)
            if ref_created > as_of_ts:
                dropped += 1
                continue
        safe_refs.append(item)
    return safe_refs, dropped


def _assert_no_raw_pii(sample: dict[str, Any], *, run_id: str) -> None:
    serialized = json.dumps(sample, ensure_ascii=False)
    match = _RAW_SECRET_OR_PII_RE.search(serialized)
    if match:
        raise PiiLeakAbortError(
            f"[{run_id}] Aborting freeze: unredacted secret/PII detected in training sample (length={len(match.group())})"
        )


def _render_approval_report(
    manifest: FrozenRunManifest,
    slot: LoraSlotSpec,
    samples: list[dict[str, Any]],
) -> str:
    lines = [
        f"# Post-Training Approval Report — `{manifest.run_id}`",
        "",
        "## Frozen Build Metadata",
        f"- **Domain**: `{manifest.domain_id}`",
        f"- **LoRA Slot**: `{manifest.lora_slot_id}` ({slot.target_task})",
        f"- **Base Model Family**: `{manifest.base_model_family}`",
        f"- **Training Mode**: `{manifest.training_mode}` (source: `{manifest.source_table}`)",
        f"- **Time Window**: `{manifest.since_ts.isoformat()}` → `as_of <= {manifest.as_of_max_ts.isoformat()}`",
        f"- **Dataset SHA-256**: `{manifest.dataset_sha256}`",
        f"- **Golden Eval SHA-256**: `{manifest.eval_sha256}`",
        "",
        "## Data Quality & Safety Checks",
        f"- **Total Frozen Samples**: `{manifest.total_samples}` (positive=`{manifest.positive_samples}`, negative=`{manifest.negative_samples}`)",
        f"- **Dropped Unverified Rewards (Anti-Collapse)**: `{manifest.dropped_unverified}`",
        f"- **Dropped Future Context Refs (`as_of` Anti-Leakage)**: `{manifest.dropped_time_travel_leaks}`",
        "- **Final PII Red-Line Scan**: `PASS (0 raw secrets / PII detected)`",
        "",
        "## Spot-Check Preview (First 3 Redacted Samples)",
    ]
    for idx, sample in enumerate(samples[:3], start=1):
        preview = json.dumps(sample, ensure_ascii=False)[:320]
        lines.append(f"{idx}. `{preview}`")
    lines.append("")
    lines.append("## Next Step (Native Approval Gate)")
    lines.append(
        f"```powershell\nmemforge-pt approve --run-id {manifest.run_id} --approver <reviewer> --approval-ref <ticket-id>\n```"
    )
    return "\n".join(lines) + "\n"


def prepare_and_freeze(
    *,
    catalog: PostTrainPackCatalog,
    ledger_reader: AtifLedgerReader,
    artifacts_root: Path,
    domain_id: str,
    lora_slot_id: str,
    since: datetime,
    training_mode: TrainingMode | None = None,
    source_table: Literal["atif_trajectories", "decision_gate_logs", "auto"] = "auto",
    hyperparams: dict[str, Any] | None = None,
    run_id: str | None = None,
) -> FrozenRunManifest:
    """Stage 1: Export `as_of(turn_ts)` safe redacted samples and freeze with SHA-256 hashes."""
    dom, slot = catalog.require_slot(domain_id, lora_slot_id)
    mode: TrainingMode = training_mode or (slot.training_modes[0] if slot.training_modes else "sft_lora")  # type: ignore[assignment]
    if mode not in slot.training_modes:
        raise ValueError(
            f"Training mode '{mode}' is not allowed for slot '{slot.slot_id}' (allowed: {slot.training_modes})"
        )

    effective_source: Literal["atif_trajectories", "decision_gate_logs"]
    if source_table == "auto":
        effective_source = (
            "decision_gate_logs"
            if "hs-decide" in slot.base_model_family.lower() or "jev_gate" in slot.slot_id
            else "atif_trajectories"
        )
    else:
        effective_source = source_table

    rid = run_id or f"pt-{domain_id}-{slot.slot_id}-{uuid4().hex[:8]}"
    run_dir = (artifacts_root.resolve() / rid)
    run_dir.mkdir(parents=True, exist_ok=True)

    # Read and filter hard-verified rewards (anti-collapse)
    raw_rewards = ledger_reader.read_external_rewards(domain_id=domain_id, since=since)
    rewards_by_turn: dict[tuple[str, str], list[dict[str, Any]]] = {}
    dropped_unverified = 0
    for rew in raw_rewards:
        hard_flag = rew.get("hard_verified", 0)
        sig_id = str(rew.get("signal_id", ""))
        if int(hard_flag) != 1 or sig_id not in dom.hard_verified_signal_ids:
            dropped_unverified += 1
            continue
        key = (str(rew.get("trace_id", "")), str(rew.get("turn_id", "")))
        rewards_by_turn.setdefault(key, []).append(rew)

    samples: list[dict[str, Any]] = []
    positive_count = 0
    negative_count = 0
    dropped_leaks = 0
    as_of_max = since

    if effective_source == "decision_gate_logs":
        gates = ledger_reader.read_decision_gates(domain_id=domain_id, since=since)
        for gate in gates:
            key = (str(gate.get("trace_id", "")), str(gate.get("turn_id", "")))
            turn_rewards = rewards_by_turn.get(key, [])
            if not turn_rewards:
                dropped_unverified += 1
                continue
            avg_score = sum(float(r.get("reward_score", 0.0)) for r in turn_rewards) / len(turn_rewards)
            created_ts = parse_ledger_ts(str(gate["created_at"]))
            as_of_max = max(as_of_max, created_ts)
            is_pos = avg_score >= 0.0
            if is_pos:
                positive_count += 1
            else:
                negative_count += 1
            correction = next((str(r.get("correction_text", "")).strip() for r in turn_rewards if r.get("correction_text")), "")

            if mode == "grpo":
                sample: dict[str, Any] = {
                    "format": "grpo_decision",
                    "domain_id": domain_id,
                    "lora_slot_id": lora_slot_id,
                    "as_of_ts": created_ts.isoformat(),
                    "state": str(gate.get("state_redacted", "")),
                    "criteria_json": str(gate.get("criteria_json", "{}")),
                    "chosen_label": str(gate.get("chosen_label", "")),
                    "reward": round(avg_score, 4),
                    "correction_label": correction,
                    "trace_id": key[0],
                }
            else:
                target_label = str(gate.get("chosen_label", "")) if is_pos else (correction or str(gate.get("chosen_label", "")))
                if not is_pos and not correction:
                    continue
                sample = {
                    "format": "sft_decision",
                    "domain_id": domain_id,
                    "lora_slot_id": lora_slot_id,
                    "as_of_ts": created_ts.isoformat(),
                    "instruction": f"Classify gate_type={gate.get('gate_type', 'jev_l3_change')} according to criteria.",
                    "input": {
                        "state": str(gate.get("state_redacted", "")),
                        "criteria_json": str(gate.get("criteria_json", "{}")),
                    },
                    "output": target_label,
                    "reward": round(avg_score, 4),
                    "trace_id": key[0],
                }
            _assert_no_raw_pii(sample, run_id=rid)
            samples.append(sample)
    else:
        trajectories = ledger_reader.read_trajectories(domain_id=domain_id, since=since)
        # Index rewound negative branches by (session_id, turn_seq) for DPO pairing
        rewound_by_session_turn: dict[tuple[str, int], dict[str, Any]] = {}
        for tr in trajectories:
            if int(tr.get("is_rewound", 0)) == 1:
                rewound_by_session_turn[(str(tr.get("session_id", "")), int(tr.get("turn_seq", 0)))] = tr

        for tr in trajectories:
            if int(tr.get("is_rewound", 0)) == 1:
                continue
            key = (str(tr.get("trace_id", "")), str(tr.get("turn_id", "")))
            turn_rewards = rewards_by_turn.get(key, [])
            if not turn_rewards:
                dropped_unverified += 1
                continue

            turn_as_of = parse_ledger_ts(str(tr["as_of_ts"]))
            as_of_max = max(as_of_max, turn_as_of)

            safe_refs, leaked_cnt = _filter_refs_as_of(str(tr.get("retrieved_refs_json", "[]")), turn_as_of)
            dropped_leaks += leaked_cnt

            avg_score = sum(float(r.get("reward_score", 0.0)) for r in turn_rewards) / len(turn_rewards)
            correction = next((str(r.get("correction_text", "")).strip() for r in turn_rewards if r.get("correction_text")), "")
            user_text = str(tr.get("user_input_redacted", ""))
            assistant_text = str(tr.get("assistant_output", ""))

            if mode == "sft_lora":
                if avg_score >= 0.5:
                    positive_count += 1
                    sample = {
                        "format": "sharegpt_sft",
                        "domain_id": domain_id,
                        "lora_slot_id": lora_slot_id,
                        "as_of_ts": turn_as_of.isoformat(),
                        "context_refs": safe_refs,
                        "conversations": [
                            {"from": "human", "value": user_text},
                            {"from": "gpt", "value": assistant_text},
                        ],
                        "reward": round(avg_score, 4),
                        "trace_id": key[0],
                    }
                elif correction:
                    negative_count += 1
                    sample = {
                        "format": "sharegpt_sft_corrected",
                        "domain_id": domain_id,
                        "lora_slot_id": lora_slot_id,
                        "as_of_ts": turn_as_of.isoformat(),
                        "context_refs": safe_refs,
                        "conversations": [
                            {"from": "human", "value": user_text},
                            {"from": "gpt", "value": correction},
                        ],
                        "reward": round(avg_score, 4),
                        "trace_id": key[0],
                    }
                else:
                    continue
            elif mode == "dpo":
                rewound = rewound_by_session_turn.get((str(tr.get("session_id", "")), int(tr.get("turn_seq", 0))))
                if avg_score >= 0.5 and rewound is not None:
                    positive_count += 1
                    negative_count += 1
                    sample = {
                        "format": "dpo_pair",
                        "domain_id": domain_id,
                        "lora_slot_id": lora_slot_id,
                        "as_of_ts": turn_as_of.isoformat(),
                        "context_refs": safe_refs,
                        "prompt": user_text,
                        "chosen": assistant_text,
                        "rejected": str(rewound.get("assistant_output", "")),
                        "trace_id": key[0],
                    }
                elif avg_score < 0.0 and correction:
                    negative_count += 1
                    sample = {
                        "format": "dpo_pair",
                        "domain_id": domain_id,
                        "lora_slot_id": lora_slot_id,
                        "as_of_ts": turn_as_of.isoformat(),
                        "context_refs": safe_refs,
                        "prompt": user_text,
                        "chosen": correction,
                        "rejected": assistant_text,
                        "trace_id": key[0],
                    }
                else:
                    continue
            else:  # grpo
                if avg_score >= 0.0:
                    positive_count += 1
                else:
                    negative_count += 1
                sample = {
                    "format": "grpo_rollout",
                    "domain_id": domain_id,
                    "lora_slot_id": lora_slot_id,
                    "as_of_ts": turn_as_of.isoformat(),
                    "context_refs": safe_refs,
                    "prompt": user_text,
                    "response": assistant_text,
                    "reward": round(avg_score, 4),
                    "ground_truth_correction": correction,
                    "trace_id": key[0],
                }

            _assert_no_raw_pii(sample, run_id=rid)
            samples.append(sample)

    if not samples:
        raise ValueError(
            f"No eligible hard-verified training samples exported for domain='{domain_id}', slot='{lora_slot_id}', mode='{mode}'"
        )

    train_path = run_dir / "train.jsonl"
    train_path.write_text(
        "\n".join(json.dumps(s, ensure_ascii=False) for s in samples) + "\n",
        encoding="utf-8",
    )

    eval_path = run_dir / "eval.jsonl"
    shutil.copyfile(dom.golden_dataset_path, eval_path)

    dataset_sha = sha256_file(train_path)
    eval_sha = sha256_file(eval_path)

    default_hparams = {
        "lora_r": 16,
        "lora_alpha": 32,
        "learning_rate": 2e-4 if mode == "sft_lora" else 5e-5,
        "num_epochs": 2,
        "batch_size": 16,
    }
    merged_hparams = {**default_hparams, **(hyperparams or {})}

    report_path = run_dir / "approval_report.md"
    manifest = FrozenRunManifest(
        run_id=rid,
        domain_id=domain_id,
        lora_slot_id=lora_slot_id,
        base_model_family=slot.base_model_family,
        training_mode=mode,
        source_table=effective_source,
        since_ts=since.astimezone(timezone.utc),
        as_of_max_ts=as_of_max.astimezone(timezone.utc),
        train_file=str(train_path),
        eval_file=str(eval_path),
        approval_report_file=str(report_path),
        dataset_sha256=dataset_sha,
        eval_sha256=eval_sha,
        hyperparams=merged_hparams,
        total_samples=len(samples),
        positive_samples=positive_count,
        negative_samples=negative_count,
        dropped_unverified=dropped_unverified,
        dropped_time_travel_leaks=dropped_leaks,
        status="pending_approval",
    )

    report_path.write_text(_render_approval_report(manifest, slot, samples), encoding="utf-8")
    save_manifest(run_dir, manifest)
    return manifest


def load_manifest(run_dir: Path) -> FrozenRunManifest:
    manifest_path = run_dir / "manifest.json"
    if not manifest_path.is_file():
        raise FileNotFoundError(f"Frozen run manifest not found at {manifest_path}")
    return FrozenRunManifest.model_validate_json(manifest_path.read_text(encoding="utf-8"))


def save_manifest(run_dir: Path, manifest: FrozenRunManifest) -> Path:
    manifest_path = run_dir / "manifest.json"
    manifest_path.write_text(manifest.model_dump_json(indent=2) + "\n", encoding="utf-8")
    return manifest_path


def verify_frozen_hashes(manifest: FrozenRunManifest) -> None:
    """Detect any post-freeze tampering of `train.jsonl` or `eval.jsonl`."""
    train_sha = sha256_file(Path(manifest.train_file))
    if train_sha != manifest.dataset_sha256:
        raise ManifestTamperedError(
            f"Dataset hash mismatch for run '{manifest.run_id}': expected {manifest.dataset_sha256}, actual {train_sha}"
        )
    eval_sha = sha256_file(Path(manifest.eval_file))
    if eval_sha != manifest.eval_sha256:
        raise ManifestTamperedError(
            f"Eval dataset hash mismatch for run '{manifest.run_id}': expected {manifest.eval_sha256}, actual {eval_sha}"
        )


def approve_run(
    *,
    run_dir: Path,
    approver: str,
    approval_ref: str,
    decision: Literal["approved", "rejected"] = "approved",
    reason: str = "",
) -> FrozenRunManifest:
    """Stage 2: Native approval gate verifying frozen hashes before releasing GPU compute."""
    if not approver.strip():
        raise ValueError("approver must be non-empty")
    if decision == "approved" and not approval_ref.strip():
        raise ValueError("approval_ref is mandatory to approve a post-training run")

    manifest = load_manifest(run_dir)
    verify_frozen_hashes(manifest)

    manifest.approval = ApprovalReceipt(
        decision=decision,
        approval_ref=approval_ref.strip(),
        approver=approver.strip(),
        decided_at=utc_now(),
        reason=reason,
        verified_dataset_sha256=manifest.dataset_sha256,
        verified_eval_sha256=manifest.eval_sha256,
    )
    manifest.status = "approved" if decision == "approved" else "rejected"
    save_manifest(run_dir, manifest)
    return manifest
