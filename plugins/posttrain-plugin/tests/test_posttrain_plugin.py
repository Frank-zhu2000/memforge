"""End-to-end pytest suite for MemForge decoupled Inner Flywheel PostTrain Plugin."""

from __future__ import annotations

import json
import shutil
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
import pytest

from posttrain_plugin.cli import main as cli_main
from posttrain_plugin.eval_rollout import (
    RolloutGateError,
    VllmHotSwapError,
    evaluate_fallback_circuit_breaker,
    evaluate_promotion_gate,
    rollout_model,
    run_blind_eval,
)
from posttrain_plugin.golden_harvest import approve_golden_candidate, harvest_golden_candidates
from posttrain_plugin.ledger_reader import ClickHouseHttpLedgerReader, JsonlAtifLedgerReader
from posttrain_plugin.pack_reader import PostTrainPackCatalog
from posttrain_plugin.prepare import (
    ManifestTamperedError,
    PiiLeakAbortError,
    approve_run,
    prepare_and_freeze,
)
from posttrain_plugin.train import ApprovalRequiredError, dispatch_training

REPO_ROOT = Path(__file__).resolve().parents[3]


def _make_tmp_dir(prefix: str) -> Path:
    # Keep temporary test artifacts strictly inside project data dir (never C drive)
    base = REPO_ROOT / "data"
    base.mkdir(parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(prefix=prefix, dir=base))


def _seed_sample_ledger(ledger_dir: Path, *, inject_pii_leak: bool = False) -> None:
    ledger_dir.mkdir(parents=True, exist_ok=True)

    trajectories = [
        # Rewound negative branch for DPO pairing
        {
            "trace_id": "tr-audit-1",
            "turn_id": "turn-1-bad",
            "turn_seq": 1,
            "domain_id": "ecommerce",
            "scenario_id": "document_audit",
            "session_id": "sess-1",
            "as_of_ts": "2026-11-15 09:00:00.000",
            "model_id": "qwen3-8b",
            "user_input_redacted": "审单：生鲜商品签收36小时申请7天无理由退货",
            "assistant_output": "自动通过退款申请",
            "retrieved_refs_json": "[]",
            "is_rewound": 1,
        },
        # Positive verified turn with 1 valid historical ref + 1 leaked FUTURE ref (must be stripped!)
        {
            "trace_id": "tr-audit-1",
            "turn_id": "turn-1-ok",
            "turn_seq": 1,
            "domain_id": "ecommerce",
            "scenario_id": "document_audit",
            "session_id": "sess-1",
            "as_of_ts": "2026-11-15 09:00:00.000",
            "model_id": "qwen3-8b",
            "user_input_redacted": "审单：生鲜商品签收36小时申请7天无理由退货",
            "assistant_output": (
                "客户电话 13800138000"
                if inject_pii_leak
                else "生鲜类目不支持7天无理由退货，判定驳回或转人工核实质量凭证。"
            ),
            "retrieved_refs_json": json.dumps(
                [
                    {"id": "edge-past", "created_at": "2026-11-01T00:00:00Z"},
                    {"id": "edge-future-leak", "created_at": "2026-11-20T00:00:00Z"},
                ]
            ),
            "is_rewound": 0,
        },
        # Negative audited turn with ground-truth human correction (DPO & SFT gold!)
        {
            "trace_id": "tr-audit-2",
            "turn_id": "turn-2",
            "turn_seq": 1,
            "domain_id": "ecommerce",
            "scenario_id": "document_audit",
            "session_id": "sess-2",
            "as_of_ts": "2026-11-20 14:00:00.000",
            "model_id": "qwen3-8b",
            "user_input_redacted": "审单：专票抬头与营业执照不一致备注为子公司",
            "assistant_output": "auto_approve",
            "retrieved_refs_json": "[]",
            "is_rewound": 0,
        },
        # Turn whose only reward is unverified (must be dropped by anti-collapse gate!)
        {
            "trace_id": "tr-unverified",
            "turn_id": "turn-3",
            "turn_seq": 1,
            "domain_id": "ecommerce",
            "scenario_id": "document_audit",
            "session_id": "sess-3",
            "as_of_ts": "2026-11-21 10:00:00.000",
            "model_id": "qwen3-8b",
            "user_input_redacted": "未验证样本",
            "assistant_output": "未验证输出",
            "retrieved_refs_json": "[]",
            "is_rewound": 0,
        },
    ]

    decision_gates = [
        {
            "gate_id": "g-1",
            "trace_id": "tr-audit-1",
            "turn_id": "turn-1-ok",
            "domain_id": "ecommerce",
            "gate_type": "jev_l3_change",
            "provider_name": "local-hs-decide",
            "model_id": "hs-decide-1-flash",
            "state_redacted": "生鲜新条款替换旧条款",
            "criteria_json": json.dumps({"conflict": "contradicts", "none": "no change"}),
            "chosen_label": "conflict",
            "confidence": 0.94,
            "created_at": "2026-11-15 09:00:05.000",
        }
    ]

    rewards = [
        {
            "reward_id": "r-1",
            "trace_id": "tr-audit-1",
            "turn_id": "turn-1-ok",
            "domain_id": "ecommerce",
            "signal_id": "audit_human_review_match",
            "source": "human_audit_review",
            "hard_verified": 1,
            "reward_score": 1.0,
            "correction_text": "",
            "event_ts": "2026-11-15 10:00:00.000",
        },
        {
            "reward_id": "r-2",
            "trace_id": "tr-audit-2",
            "turn_id": "turn-2",
            "domain_id": "ecommerce",
            "signal_id": "audit_human_review_match",
            "source": "human_audit_review",
            "hard_verified": 1,
            "reward_score": -1.0,
            "correction_text": "缺少子公司授权函，必须输出 manual_review 并列出缺失凭证清单。",
            "event_ts": "2026-11-20 15:00:00.000",
        },
        {
            "reward_id": "r-unverified",
            "trace_id": "tr-unverified",
            "turn_id": "turn-3",
            "domain_id": "ecommerce",
            "signal_id": "audit_human_review_match",
            "source": "llm_self_judge",
            "hard_verified": 0,
            "reward_score": 1.0,
            "correction_text": "",
            "event_ts": "2026-11-21 11:00:00.000",
        },
    ]

    (ledger_dir / "atif_trajectories.jsonl").write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in trajectories) + "\n", encoding="utf-8"
    )
    (ledger_dir / "decision_gate_logs.jsonl").write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in decision_gates) + "\n", encoding="utf-8"
    )
    (ledger_dir / "external_reward_events.jsonl").write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in rewards) + "\n", encoding="utf-8"
    )


def test_full_5_stage_posttrain_lifecycle_and_guardrails() -> None:
    tmp = _make_tmp_dir("pt-e2e-")
    try:
        ledger_dir = tmp / "ledger"
        artifacts_dir = tmp / "artifacts"
        _seed_sample_ledger(ledger_dir)

        catalog = PostTrainPackCatalog.load_from_repo(REPO_ROOT)
        reader = JsonlAtifLedgerReader(ledger_dir)

        # Stage 1: Prepare & Freeze (DPO mode) -> filters unverified rewards & strips future context refs!
        manifest = prepare_and_freeze(
            catalog=catalog,
            ledger_reader=reader,
            artifacts_root=artifacts_dir,
            domain_id="ecommerce",
            lora_slot_id="ecom_doc_audit_v1",
            since=datetime(2026, 11, 1, tzinfo=timezone.utc),
            training_mode="dpo",
            run_id="pt-ecom-test-001",
        )
        run_dir = artifacts_dir / manifest.run_id
        assert manifest.status == "pending_approval"
        assert manifest.total_samples == 2
        assert manifest.dropped_unverified >= 1
        assert manifest.dropped_time_travel_leaks == 1
        assert Path(manifest.approval_report_file).is_file()

        # Verify zero future refs survived into train.jsonl
        exported_rows = [json.loads(ln) for ln in Path(manifest.train_file).read_text(encoding="utf-8").splitlines()]
        assert all(ref["id"] != "edge-future-leak" for row in exported_rows for ref in row["context_refs"])

        # Guardrail A: Training MUST BE BLOCKED prior to Stage 2 approval
        with pytest.raises(ApprovalRequiredError):
            dispatch_training(run_dir=run_dir)

        # Guardrail B: Tampering with train.jsonl MUST BE CAUGHT at Stage 2 approval
        original_train = Path(manifest.train_file).read_text(encoding="utf-8")
        Path(manifest.train_file).write_text(original_train + '{"tampered": true}\n', encoding="utf-8")
        with pytest.raises(ManifestTamperedError):
            approve_run(run_dir=run_dir, approver="lead", approval_ref="APPR-001")
        # Restore exact frozen file
        Path(manifest.train_file).write_text(original_train, encoding="utf-8")

        # Stage 2: Native Approval
        approved = approve_run(
            run_dir=run_dir,
            approver="audit-owner",
            approval_ref="APPR-2026-1129-01",
            reason="spot-check 100% clean",
        )
        assert approved.status == "approved"
        assert approved.approval is not None
        assert approved.approval.approval_ref == "APPR-2026-1129-01"

        # Stage 3: Train Dispatch (generates K8s Kueue job YAML + TRL config + DryRun adapter artifact)
        trained = dispatch_training(run_dir=run_dir, queue="idle-gpu")
        assert trained.status == "trained"
        assert trained.training is not None
        assert Path(trained.training.job_spec_path).is_file()
        assert Path(trained.training.trainer_config_path).is_file()
        assert "kueue.x-k8s.io/queue-name: idle-gpu" in Path(trained.training.job_spec_path).read_text(encoding="utf-8")

        # Guardrail C: Forward rollout MUST BE BLOCKED prior to Stage 4 blind-eval
        with pytest.raises(RolloutGateError):
            rollout_model(run_dir=run_dir, stage="canary", canary_percent=20)

        # Stage 4: Blind-Eval against MockTransport simulating `services/ontology-rsi` /v1/eval/gate
        def eval_handler(request: httpx.Request) -> httpx.Response:
            assert request.url.path == "/v1/eval/gate"
            body = json.loads(request.content.decode("utf-8"))
            assert body["domain_id"] == "ecommerce"
            return httpx.Response(
                200,
                json={
                    "eval_run_id": "eval-blind-99",
                    "passed": True,
                    "pass_rate": 0.96,
                    "baseline_pass_rate": 0.92,
                    "min_pass_rate_required": 0.92,
                    "security_leak_rate": 0.0,
                    "improved_count": 1,
                    "regressed_count": 0,
                    "golden_dataset_sha256": manifest.eval_sha256,
                    "summary": "PASS (24/25, +1 improved, 0 regressed, 0 leaks)",
                    "case_diffs": [
                        {
                            "case_id": "ecom-004",
                            "scenario": "document_audit",
                            "category": "rule_compliance",
                            "baseline_passed": False,
                            "candidate_passed": True,
                            "diff_status": "improved",
                            "notes": "fixed missing subsidiary auth letter",
                        }
                    ],
                },
            )

        with httpx.Client(transport=httpx.MockTransport(eval_handler)) as eval_client:
            evaluated = run_blind_eval(
                run_dir=run_dir,
                ontology_rsi_url="http://127.0.0.1:8790",
                http_client=eval_client,
            )
        assert evaluated.status == "eval_passed"
        assert evaluated.blind_eval is not None
        assert Path(evaluated.blind_eval.diff_report_path).is_file()
        assert "ecom-004" in Path(evaluated.blind_eval.diff_report_path).read_text(encoding="utf-8")

        # Stage 5: Proxy Canary Rollout & 1-Second Rollback
        proxy_calls: list[dict[str, Any]] = []

        def proxy_handler(request: httpx.Request) -> httpx.Response:
            assert request.url.path == "/v1/domains/ecommerce/routes/lora"
            payload = json.loads(request.content.decode("utf-8"))
            proxy_calls.append(payload)
            return httpx.Response(200, json={"domain_id": "ecommerce", **payload})

        with httpx.Client(transport=httpx.MockTransport(proxy_handler)) as proxy_client:
            canaried = rollout_model(
                run_dir=run_dir,
                stage="canary",
                canary_percent=20,
                scenario_id="document_audit",
                role_id="document_auditor",
                http_client=proxy_client,
            )
            assert canaried.status == "canary"
            assert proxy_calls[-1]["approval_ref"] == "APPR-2026-1129-01"
            assert proxy_calls[-1]["canary_percent"] == 20

            rolled_back = rollout_model(
                run_dir=run_dir,
                stage="rollback",
                reason="campaign mutation spike",
                http_client=proxy_client,
            )
            assert rolled_back.status == "rolled_back"
            assert proxy_calls[-1]["stage"] == "off"
            assert proxy_calls[-1]["canary_percent"] == 0

        # Decision gate 0.8B slot export (GRPO)
        gate_manifest = prepare_and_freeze(
            catalog=catalog,
            ledger_reader=reader,
            artifacts_root=artifacts_dir,
            domain_id="ecommerce",
            lora_slot_id="ecom_jev_gate_v1",
            since=datetime(2026, 11, 1, tzinfo=timezone.utc),
            training_mode="grpo",
        )
        assert gate_manifest.source_table == "decision_gate_logs"
        assert gate_manifest.total_samples == 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_pii_redline_abort_and_bidirectional_flywheel_thresholds_and_cli() -> None:
    tmp = _make_tmp_dir("pt-guards-")
    try:
        ledger_dir = tmp / "ledger"
        artifacts_dir = tmp / "artifacts"
        _seed_sample_ledger(ledger_dir, inject_pii_leak=True)

        catalog = PostTrainPackCatalog.load_from_repo(REPO_ROOT)
        reader = JsonlAtifLedgerReader(ledger_dir)

        # Unredacted PII in source ledger MUST abort freeze immediately
        with pytest.raises(PiiLeakAbortError):
            prepare_and_freeze(
                catalog=catalog,
                ledger_reader=reader,
                artifacts_root=artifacts_dir,
                domain_id="ecommerce",
                lora_slot_id="ecom_doc_audit_v1",
                since=datetime(2026, 11, 1, tzinfo=timezone.utc),
                training_mode="sft_lora",
            )

        # Outer -> Inner distillation promotion thresholds (read declaratively from pack.yaml)
        not_ready = evaluate_promotion_gate(
            catalog=catalog,
            domain_id="ecommerce",
            lora_slot_id="ecom_doc_audit_v1",
            daily_calls=500,
            stable_days=10,
            hard_accuracy=0.97,
        )
        assert not_ready.eligible is False
        assert len(not_ready.reasons) == 2

        ready = evaluate_promotion_gate(
            catalog=catalog,
            domain_id="ecommerce",
            lora_slot_id="ecom_doc_audit_v1",
            daily_calls=1500,
            stable_days=15,
            hard_accuracy=0.97,
        )
        assert ready.eligible is True
        assert "memforge-pt prepare" in ready.recommended_command

        # Inner -> Outer circuit-breaker (delta >= +2% OR campaign mutation flag)
        fb = evaluate_fallback_circuit_breaker(
            catalog=catalog,
            domain_id="ecommerce",
            lora_slot_id="ecom_doc_audit_v1",
            negative_rate_delta=0.025,
            campaign_mutation_flagged=True,
        )
        assert fb.should_rollback is True
        assert fb.recommended_action == "rollback_to_zero_and_refine"

        # CLI smoke check
        rc = cli_main(
            [
                "--repo-root",
                str(REPO_ROOT),
                "--artifacts-dir",
                str(artifacts_dir),
                "check-promotion",
                "--domain",
                "ecommerce",
                "--slot",
                "ecom_doc_audit_v1",
                "--daily-calls",
                "1200",
                "--stable-days",
                "14",
                "--hard-accuracy",
                "0.965",
            ]
        )
        assert rc == 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_clickhouse_reader_sql_join_and_golden_case_harvest_append() -> None:
    tmp = _make_tmp_dir("pt-ch-harvest-")
    try:
        artifacts_dir = tmp / "artifacts"
        temp_golden = tmp / "eval_golden_seed.jsonl"
        temp_golden.write_text(
            json.dumps(
                {
                    "id": "ecom-001",
                    "scenario": "document_audit",
                    "category": "rule_compliance",
                    "as_of": "2026-11-01T00:00:00Z",
                    "query": "已存在评测问题",
                    "expected_constraints": ["已有约束"],
                    "forbidden_terms": [],
                },
                ensure_ascii=False,
            )
            + "\n",
            encoding="utf-8",
        )

        captured_sqls: list[str] = []

        def fake_ch_handler(request: httpx.Request) -> httpx.Response:
            assert request.headers.get("X-ClickHouse-User") == "default"
            sql = request.content.decode("utf-8")
            captured_sqls.append(sql)
            assert "FORMAT JSONEachRow" in sql
            if "INNER JOIN external_reward_events" in sql:
                rows = [
                    {
                        "trace_id": "tr-ch-neg-1",
                        "turn_id": "turn-ch-1",
                        "domain_id": "ecommerce",
                        "scenario_id": "document_audit",
                        "as_of_ts": "2026-11-22 10:00:00.000",
                        "user_input_redacted": "专票抬头为集团下属分公司且缺少有效盖章授权函，能否直接通过？",
                        "assistant_output": "auto_approve",
                        "signal_id": "audit_human_review_match",
                        "reward_score": -1.0,
                        "correction_text": "缺少盖章授权函必须转 manual_review 并列出缺失凭证清单。",
                        "event_ts": "2026-11-22 10:05:00.000",
                    },
                    # Duplicate existing query -> must be skipped
                    {
                        "trace_id": "tr-ch-dup",
                        "turn_id": "turn-ch-dup",
                        "domain_id": "ecommerce",
                        "scenario_id": "document_audit",
                        "as_of_ts": "2026-11-22 11:00:00.000",
                        "user_input_redacted": "已存在评测问题",
                        "assistant_output": "bad",
                        "signal_id": "audit_human_review_match",
                        "reward_score": -1.0,
                        "correction_text": "重复约束",
                        "event_ts": "2026-11-22 11:05:00.000",
                    },
                    # Contains raw phone number -> must be skipped by PII guard
                    {
                        "trace_id": "tr-ch-pii",
                        "turn_id": "turn-ch-pii",
                        "domain_id": "ecommerce",
                        "scenario_id": "document_audit",
                        "as_of_ts": "2026-11-22 12:00:00.000",
                        "user_input_redacted": "客户电话 13800138000 退货",
                        "assistant_output": "bad",
                        "signal_id": "audit_human_review_match",
                        "reward_score": -1.0,
                        "correction_text": "不应泄露手机",
                        "event_ts": "2026-11-22 12:05:00.000",
                    },
                ]
                return httpx.Response(200, text="\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n")
            if "FROM atif_trajectories" in sql:
                rows = [
                    {
                        "trace_id": "tr-ch-neg-1",
                        "turn_id": "turn-ch-1",
                        "turn_seq": 1,
                        "domain_id": "ecommerce",
                        "scenario_id": "document_audit",
                        "session_id": "sess-ch-1",
                        "as_of_ts": "2026-11-22 10:00:00.000",
                        "model_id": "qwen3-8b",
                        "user_input_redacted": "专票抬头为集团下属分公司且缺少有效盖章授权函，能否直接通过？",
                        "assistant_output": "auto_approve",
                        "retrieved_refs_json": "[]",
                        "is_rewound": 0,
                    }
                ]
                return httpx.Response(200, text="\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n")
            if "FROM external_reward_events" in sql:
                rows = [
                    {
                        "reward_id": "rew-ch-1",
                        "trace_id": "tr-ch-neg-1",
                        "turn_id": "turn-ch-1",
                        "domain_id": "ecommerce",
                        "signal_id": "audit_human_review_match",
                        "source": "human_audit_review",
                        "hard_verified": 1,
                        "reward_score": -1.0,
                        "correction_text": "缺少盖章授权函必须转 manual_review 并列出缺失凭证清单。",
                        "event_ts": "2026-11-22 10:05:00.000",
                    }
                ]
                return httpx.Response(200, text="\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n")
            return httpx.Response(200, text="")

        ch_client = httpx.Client(transport=httpx.MockTransport(fake_ch_handler))
        ch_reader = ClickHouseHttpLedgerReader(url="http://127.0.0.1:8123", database="memforge", client=ch_client)
        catalog = PostTrainPackCatalog.load_from_repo(REPO_ROOT)

        # 1. Verify direct ClickHouse JOIN query + prepare_and_freeze
        joined = ch_reader.read_joined_training_rows(domain_id="ecommerce", since=datetime(2026, 11, 1, tzinfo=timezone.utc))
        assert len(joined) == 3
        manifest = prepare_and_freeze(
            catalog=catalog,
            ledger_reader=ch_reader,
            artifacts_root=artifacts_dir,
            domain_id="ecommerce",
            lora_slot_id="ecom_doc_audit_v1",
            since=datetime(2026, 11, 1, tzinfo=timezone.utc),
            training_mode="dpo",
            run_id="pt-ch-direct-01",
        )
        assert manifest.status == "pending_approval"
        assert manifest.total_samples == 1

        # 2. Harvest Golden Eval candidates directly from ClickHouse SQL JOIN
        summary = harvest_golden_candidates(
            catalog=catalog,
            ledger_reader=ch_reader,
            artifacts_root=artifacts_dir,
            domain_id="ecommerce",
            since=datetime(2026, 11, 1, tzinfo=timezone.utc),
            golden_dataset_override=temp_golden,
        )
        assert summary.newly_harvested == 1
        assert summary.skipped_duplicates == 1
        assert summary.skipped_pii_blocked == 1
        cand = summary.candidates[0]
        assert cand.status == "pending_review"
        assert "auto_approve" in cand.forbidden_terms

        # 3. Approve candidate -> appends clean JSONL case to temp eval_golden_seed.jsonl
        approved = approve_golden_candidate(
            catalog=catalog,
            artifacts_root=artifacts_dir,
            domain_id="ecommerce",
            candidate_id=cand.candidate_id,
            approver="qa-lead",
            approval_ref="APPR-GOLD-001",
            decision="approved",
            golden_dataset_override=temp_golden,
        )
        assert approved.status == "approved_appended"
        lines = [json.loads(ln) for ln in temp_golden.read_text(encoding="utf-8").splitlines() if ln.strip()]
        assert len(lines) == 2
        assert lines[1]["id"] == cand.candidate_id
        assert lines[1]["provenance"]["approval_ref"] == "APPR-GOLD-001"
        assert any("INNER JOIN external_reward_events" in s for s in captured_sqls)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_real_gpu_trainer_backends_and_vllm_hot_swap_ordering() -> None:
    """Pure CPU offline verification (mocked ssh/subprocess + mocked vLLM HTTP — zero GPU needed)."""
    import subprocess as _sp

    tmp = _make_tmp_dir("pt-gpu-vllm-")
    try:
        ledger_dir = tmp / "ledger"
        artifacts_dir = tmp / "artifacts"
        _seed_sample_ledger(ledger_dir)
        catalog = PostTrainPackCatalog.load_from_repo(REPO_ROOT)
        reader = JsonlAtifLedgerReader(ledger_dir)

        # 1. ms_swift over ssh_gpu (Qwen3-8B DPO for ecom_doc_audit_v1)
        m_swift = prepare_and_freeze(
            catalog=catalog,
            ledger_reader=reader,
            artifacts_root=artifacts_dir,
            domain_id="ecommerce",
            lora_slot_id="ecom_doc_audit_v1",
            since=datetime(2026, 11, 1, tzinfo=timezone.utc),
            training_mode="dpo",
            run_id="pt-swift-ssh-01",
        )
        run_swift = artifacts_dir / m_swift.run_id
        approve_run(run_dir=run_swift, approver="ml-lead", approval_ref="APPR-GPU-01")

        recorded_cmds: list[list[str]] = []

        def fake_ssh_runner(cmd: list[str], cwd: Path | None) -> _sp.CompletedProcess[str]:
            recorded_cmds.append(cmd)
            # Simulate scp pulling back real PEFT adapter files on final download step
            if cmd[0] == "scp" and "-r" in cmd:
                dest_dir = Path(cmd[-1])
                dest_dir.mkdir(parents=True, exist_ok=True)
                (dest_dir / "adapter_config.json").write_text('{"peft_type":"LORA","r":16}\n', encoding="utf-8")
                (dest_dir / "adapter_model.safetensors").write_bytes(b"FAKE-SAFETENSORS-BYTES")
                (dest_dir / "train_metrics.json").write_text('{"final_loss":0.231}\n', encoding="utf-8")
            return _sp.CompletedProcess(cmd, 0, stdout="ok", stderr="")

        trained_swift = dispatch_training(
            run_dir=run_swift,
            engine="ms_swift",
            execution_mode="ssh_gpu",
            ssh_host="gpu-box-01",
            remote_work_dir="~/memforge-train",
            command_runner=fake_ssh_runner,
        )
        assert trained_swift.training is not None
        assert trained_swift.training.backend == "ms_swift"
        assert trained_swift.training.execution_mode == "ssh_gpu"
        assert trained_swift.training.remote_host == "gpu-box-01"
        assert trained_swift.training.metrics["final_loss"] == 0.231
        assert (run_swift / "train_ms_swift.jsonl").is_file()
        swift_sh = (run_swift / "run_ms_swift.sh").read_text(encoding="utf-8")
        assert "swift rlhf" in swift_sh and "--rlhf_type dpo" in swift_sh and "Qwen/Qwen3-8B" in swift_sh
        assert any(c[0] == "ssh" and "BatchMode=yes" in c and "gpu-box-01" in c for c in recorded_cmds)

        # 2. LLaMA-Factory in kueue mode (validates YAML + dataset_info.json + Kueue Job spec)
        m_lf = prepare_and_freeze(
            catalog=catalog,
            ledger_reader=reader,
            artifacts_root=artifacts_dir,
            domain_id="ecommerce",
            lora_slot_id="ecom_doc_audit_v1",
            since=datetime(2026, 11, 1, tzinfo=timezone.utc),
            training_mode="sft_lora",
            run_id="pt-lf-kueue-01",
        )
        run_lf = artifacts_dir / m_lf.run_id
        approve_run(run_dir=run_lf, approver="ml-lead", approval_ref="APPR-GPU-02")
        trained_lf = dispatch_training(
            run_dir=run_lf,
            engine="llama_factory",
            execution_mode="kueue",
            queue="night-gpu",
        )
        assert trained_lf.training is not None and trained_lf.training.execution_mode == "kueue"
        assert (run_lf / "dataset_info.json").is_file()
        lf_yaml_txt = (run_lf / "llamafactory_train.yaml").read_text(encoding="utf-8")
        assert "finetuning_type: lora" in lf_yaml_txt and "stage: sft" in lf_yaml_txt
        kueue_txt = (run_lf / "kueue_job.yaml").read_text(encoding="utf-8")
        assert "kueue.x-k8s.io/queue-name: night-gpu" in kueue_txt and "run_llamafactory.sh" in kueue_txt

        # 3. Unsloth for 0.8B decision gate GRPO (verifies generated unsloth_train.py compiles cleanly)
        m_unsloth = prepare_and_freeze(
            catalog=catalog,
            ledger_reader=reader,
            artifacts_root=artifacts_dir,
            domain_id="ecommerce",
            lora_slot_id="ecom_jev_gate_v1",
            since=datetime(2026, 11, 1, tzinfo=timezone.utc),
            training_mode="grpo",
            run_id="pt-unsloth-08b-01",
        )
        run_un = artifacts_dir / m_unsloth.run_id
        approve_run(run_dir=run_un, approver="ml-lead", approval_ref="APPR-GPU-03")

        def fake_local_unsloth(cmd: list[str], cwd: Path | None) -> _sp.CompletedProcess[str]:
            assert cwd is not None
            ad = cwd / "adapter"
            ad.mkdir(parents=True, exist_ok=True)
            (ad / "adapter_config.json").write_text('{"peft_type":"LORA"}\n', encoding="utf-8")
            (ad / "adapter_model.safetensors").write_bytes(b"UNSLOTH-08B-WEIGHTS")
            return _sp.CompletedProcess(cmd, 0, stdout="done", stderr="")

        trained_un = dispatch_training(
            run_dir=run_un,
            engine="unsloth",
            execution_mode="local_gpu",
            command_runner=fake_local_unsloth,
        )
        assert trained_un.training is not None and trained_un.training.backend == "unsloth"
        py_src = (run_un / "unsloth_train.py").read_text(encoding="utf-8")
        compile(py_src, str(run_un / "unsloth_train.py"), "exec")
        assert "GRPOTrainer" in py_src and "hs-decide/hs-decide-1-flash" in py_src

        # 4. vLLM LoRA hot-load & rollback strict call ordering verification
        def fake_eval_gate(_req: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json={
                    "eval_run_id": "eval-vllm-01",
                    "passed": True,
                    "pass_rate": 0.96,
                    "baseline_pass_rate": 0.88,
                    "min_pass_rate_required": 0.85,
                    "security_leak_rate": 0.0,
                    "improved_count": 2,
                    "regressed_count": 0,
                    "golden_dataset_sha256": m_swift.eval_sha256,
                    "case_diffs": [],
                    "summary": "PASS",
                },
            )

        run_blind_eval(
            run_dir=run_swift,
            http_client=httpx.Client(transport=httpx.MockTransport(fake_eval_gate)),
        )

        event_order: list[str] = []

        def fake_vllm_ok(req: httpx.Request) -> httpx.Response:
            body = json.loads(req.content.decode("utf-8"))
            if req.url.path.endswith("/v1/load_lora_adapter"):
                event_order.append(f"vllm_load:{body['lora_name']}")
                return httpx.Response(200, text="LoRA adapter loaded")
            if req.url.path.endswith("/v1/unload_lora_adapter"):
                event_order.append(f"vllm_unload:{body['lora_name']}")
                return httpx.Response(200, text="LoRA adapter unloaded")
            return httpx.Response(404)

        def fake_proxy_ok(req: httpx.Request) -> httpx.Response:
            body = json.loads(req.content.decode("utf-8"))
            event_order.append(f"proxy:{body['stage']}")
            return httpx.Response(200, json={"stage": body["stage"], "canary_percent": body["canary_percent"]})

        # 4a. If vLLM rejects hot-load, Proxy MUST NOT be touched!
        def fake_vllm_fail(_req: httpx.Request) -> httpx.Response:
            return httpx.Response(500, text="CUDA OOM loading adapter")

        with pytest.raises(VllmHotSwapError):
            rollout_model(
                run_dir=run_swift,
                stage="canary",
                canary_percent=20,
                vllm_url="http://127.0.0.1:8000",
                http_client=httpx.Client(transport=httpx.MockTransport(fake_proxy_ok)),
                vllm_http_client=httpx.Client(transport=httpx.MockTransport(fake_vllm_fail)),
            )
        assert event_order == []

        # 4b. Forward canary: vLLM load FIRST -> Proxy shift SECOND
        ro_canary = rollout_model(
            run_dir=run_swift,
            stage="canary",
            canary_percent=20,
            vllm_url="http://127.0.0.1:8000",
            http_client=httpx.Client(transport=httpx.MockTransport(fake_proxy_ok)),
            vllm_http_client=httpx.Client(transport=httpx.MockTransport(fake_vllm_ok)),
        )
        assert ro_canary.status == "canary"
        assert event_order[0].startswith("vllm_load:") and event_order[1] == "proxy:canary"
        assert ro_canary.rollout_history[-1].vllm_response is not None
        assert ro_canary.rollout_history[-1].vllm_response["status"] == "loaded"

        # 4c. Rollback: Proxy drop to 0% FIRST -> vLLM unload SECOND
        event_order.clear()
        ro_rb = rollout_model(
            run_dir=run_swift,
            stage="rollback",
            vllm_url="http://127.0.0.1:8000",
            reason="emergency test",
            http_client=httpx.Client(transport=httpx.MockTransport(fake_proxy_ok)),
            vllm_http_client=httpx.Client(transport=httpx.MockTransport(fake_vllm_ok)),
        )
        assert ro_rb.status == "rolled_back"
        assert event_order[0] == "proxy:off" and event_order[1].startswith("vllm_unload:")
        assert ro_rb.rollout_history[-1].vllm_response is not None
        assert ro_rb.rollout_history[-1].vllm_response["status"] == "unloaded"
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
