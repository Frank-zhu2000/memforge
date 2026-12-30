"""`memforge-pt` CLI entrypoint for the decoupled Inner Flywheel post-training plugin."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Sequence

from .eval_rollout import (
    evaluate_fallback_circuit_breaker,
    evaluate_promotion_gate,
    rollout_model,
    run_blind_eval,
)
from .golden_harvest import approve_golden_candidate, harvest_golden_candidates
from .ledger_reader import ClickHouseHttpLedgerReader, JsonlAtifLedgerReader, parse_ledger_ts
from .pack_reader import PostTrainPackCatalog
from .prepare import approve_run, load_manifest, prepare_and_freeze
from .train import dispatch_training


def _default_repo_root() -> Path:
    env = os.environ.get("MEMFORGE_REPO_ROOT")
    if env:
        return Path(env).resolve()
    for start in (Path.cwd().resolve(), Path(__file__).resolve()):
        for parent in (start, *start.parents):
            if (parent / "shared" / "contracts" / "domain_pack.schema.json").is_file():
                return parent
    return Path.cwd().resolve()


def _default_artifacts_dir(repo_root: Path) -> Path:
    env = os.environ.get("MEMFORGE_POSTTRAIN_DIR")
    if env:
        return Path(env).resolve()
    return (repo_root / "data" / "posttrain").resolve()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="memforge-pt",
        description="MemForge decoupled Inner Flywheel post-training CLI (Prepare -> Approve -> Train -> Blind-Eval -> Rollout)",
    )
    parser.add_argument("--repo-root", type=Path, default=_default_repo_root())
    parser.add_argument("--artifacts-dir", type=Path, default=None)

    sub = parser.add_subparsers(dest="command", required=True)

    # 1. prepare
    p_prep = sub.add_parser("prepare", help="Stage 1: Export as_of-safe samples & freeze SHA-256 manifest")
    p_prep.add_argument("--domain", required=True)
    p_prep.add_argument("--slot", required=True)
    p_prep.add_argument("--since", required=True, help="UTC ISO-8601 lower bound timestamp")
    p_prep.add_argument("--mode", choices=["sft_lora", "dpo", "grpo"], default=None)
    p_prep.add_argument("--source-table", choices=["auto", "atif_trajectories", "decision_gate_logs"], default="auto")
    p_prep.add_argument("--ledger-dir", type=Path, default=None)
    p_prep.add_argument("--clickhouse-url", default=os.environ.get("MEMFORGE_CLICKHOUSE_URL", ""))
    p_prep.add_argument("--clickhouse-database", default=os.environ.get("MEMFORGE_CLICKHOUSE_DATABASE", "memforge"))
    p_prep.add_argument("--clickhouse-user", default=os.environ.get("MEMFORGE_CLICKHOUSE_USER", "default"))
    p_prep.add_argument("--clickhouse-password", default=os.environ.get("MEMFORGE_CLICKHOUSE_PASSWORD", ""))
    p_prep.add_argument("--run-id", default=None)

    # 2. approve
    p_app = sub.add_parser("approve", help="Stage 2: Native approval gate verifying frozen hashes")
    p_app.add_argument("--run-id", required=True)
    p_app.add_argument("--approver", required=True)
    p_app.add_argument("--approval-ref", default="")
    p_app.add_argument("--reject", action="store_true")
    p_app.add_argument("--reason", default="")

    # 3. train
    p_tr = sub.add_parser("train", help="Stage 3: Submit approved frozen run to ms-swift / LLaMA-Factory / Unsloth / Kueue / DryRun")
    p_tr.add_argument("--run-id", required=True)
    p_tr.add_argument("--queue", default="idle-gpu")
    p_tr.add_argument(
        "--backend",
        choices=["dry_run", "ms_swift", "llama_factory", "unsloth"],
        default=os.environ.get("MEMFORGE_TRAINER_BACKEND", "dry_run"),
    )
    p_tr.add_argument(
        "--execution-mode",
        choices=["local_gpu", "ssh_gpu", "kueue"],
        default=os.environ.get("MEMFORGE_TRAINER_EXECUTION_MODE", "local_gpu"),
    )
    p_tr.add_argument("--ssh-host", default=os.environ.get("MEMFORGE_GPU_SSH_HOST", ""))
    p_tr.add_argument("--remote-work-dir", default=os.environ.get("MEMFORGE_GPU_REMOTE_DIR", "~/memforge-train"))
    p_tr.add_argument("--base-model-path", default=None)
    p_tr.add_argument("--submit-kueue", action="store_true")

    # 4. blind-eval
    p_ev = sub.add_parser("blind-eval", help="Stage 4: Run double-blind eval & per-case Diff via ontology-rsi")
    p_ev.add_argument("--run-id", required=True)
    p_ev.add_argument("--ontology-rsi-url", default=os.environ.get("MEMFORGE_ONTOLOGY_RSI_URL", "http://127.0.0.1:8790"))
    p_ev.add_argument("--candidate-prompt-patch", default="")
    p_ev.add_argument("--eval-mode", choices=["deterministic", "llm_judge"], default="deterministic")
    p_ev.add_argument("--candidate-model", default=None)
    p_ev.add_argument("--baseline-model", default=None)
    p_ev.add_argument("--sample-limit", type=int, default=None)

    # 5. rollout
    p_ro = sub.add_parser("rollout", help="Stage 5: vLLM LoRA hot-load/unload + canary/shadow/full/rollback against kernel/proxy")
    p_ro.add_argument("--run-id", required=True)
    p_ro.add_argument("--stage", required=True, choices=["shadow", "canary", "full", "rollback"])
    p_ro.add_argument("--canary-percent", type=int, default=None)
    p_ro.add_argument("--proxy-url", default=os.environ.get("MEMFORGE_PROXY_URL", "http://127.0.0.1:8787"))
    p_ro.add_argument("--vllm-url", default=os.environ.get("MEMFORGE_VLLM_URL", ""))
    p_ro.add_argument("--vllm-api-key", default=os.environ.get("MEMFORGE_VLLM_API_KEY", ""))
    p_ro.add_argument("--lora-path", default="")
    p_ro.add_argument("--keep-vllm-loaded", action="store_true")
    p_ro.add_argument("--scenario-id", default=None)
    p_ro.add_argument("--role-id", default=None)
    p_ro.add_argument("--actor", default="memforge-pt-cli")
    p_ro.add_argument("--reason", default="")

    # 6. check-promotion
    p_prom = sub.add_parser("check-promotion", help="Check Outer->Inner distillation promotion thresholds")
    p_prom.add_argument("--domain", required=True)
    p_prom.add_argument("--slot", required=True)
    p_prom.add_argument("--daily-calls", type=int, required=True)
    p_prom.add_argument("--stable-days", type=int, required=True)
    p_prom.add_argument("--hard-accuracy", type=float, required=True)

    # 7. check-fallback
    p_fb = sub.add_parser("check-fallback", help="Check Inner->Outer regression/mutation circuit-breaker")
    p_fb.add_argument("--domain", required=True)
    p_fb.add_argument("--slot", required=True)
    p_fb.add_argument("--negative-rate-delta", type=float, required=True)
    p_fb.add_argument("--campaign-mutation-flagged", action="store_true")

    # 8. status
    p_st = sub.add_parser("status", help="Inspect current manifest status of a run")
    p_st.add_argument("--run-id", required=True)

    # 9. harvest-golden
    p_hg = sub.add_parser("harvest-golden", help="Harvest human-corrected hard failures into pending Golden Eval candidates")
    p_hg.add_argument("--domain", required=True)
    p_hg.add_argument("--since", required=True, help="UTC ISO-8601 lower bound timestamp")
    p_hg.add_argument("--max-score", type=float, default=-0.1)
    p_hg.add_argument("--max-candidates", type=int, default=50)
    p_hg.add_argument("--ledger-dir", type=Path, default=None)
    p_hg.add_argument("--clickhouse-url", default=os.environ.get("MEMFORGE_CLICKHOUSE_URL", ""))
    p_hg.add_argument("--clickhouse-database", default=os.environ.get("MEMFORGE_CLICKHOUSE_DATABASE", "memforge"))
    p_hg.add_argument("--clickhouse-user", default=os.environ.get("MEMFORGE_CLICKHOUSE_USER", "default"))
    p_hg.add_argument("--clickhouse-password", default=os.environ.get("MEMFORGE_CLICKHOUSE_PASSWORD", ""))

    # 10. approve-golden
    p_ag = sub.add_parser("approve-golden", help="Approve (and append to eval_golden_seed.jsonl) or reject a Golden candidate")
    p_ag.add_argument("--domain", required=True)
    p_ag.add_argument("--candidate-id", required=True)
    p_ag.add_argument("--approver", required=True)
    p_ag.add_argument("--approval-ref", default="")
    p_ag.add_argument("--reject", action="store_true")
    p_ag.add_argument(
        "--category",
        choices=["single_turn_grounding", "temporal_validity", "multi_hop_ontology", "rule_compliance", "abstention_security"],
        default=None,
    )
    p_ag.add_argument("--note", default="")

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    repo_root: Path = args.repo_root.resolve()
    artifacts_dir: Path = (args.artifacts_dir or _default_artifacts_dir(repo_root)).resolve()
    catalog = PostTrainPackCatalog.load_from_repo(repo_root)

    if args.command == "prepare":
        if args.clickhouse_url:
            reader = ClickHouseHttpLedgerReader(
                url=args.clickhouse_url,
                database=args.clickhouse_database,
                username=args.clickhouse_user,
                password=args.clickhouse_password,
            )
        else:
            ledger_dir = args.ledger_dir or (repo_root / "data" / "ledger")
            reader = JsonlAtifLedgerReader(ledger_dir)

        manifest = prepare_and_freeze(
            catalog=catalog,
            ledger_reader=reader,
            artifacts_root=artifacts_dir,
            domain_id=args.domain,
            lora_slot_id=args.slot,
            since=parse_ledger_ts(args.since),
            training_mode=args.mode,
            source_table=args.source_table,
            run_id=args.run_id,
        )
        print(manifest.model_dump_json(indent=2))
        return 0

    if args.command == "approve":
        manifest = approve_run(
            run_dir=artifacts_dir / args.run_id,
            approver=args.approver,
            approval_ref=args.approval_ref,
            decision="rejected" if args.reject else "approved",
            reason=args.reason,
        )
        print(manifest.model_dump_json(indent=2))
        return 0

    if args.command == "train":
        manifest = dispatch_training(
            run_dir=artifacts_dir / args.run_id,
            queue=args.queue,
            engine=args.backend,
            execution_mode=args.execution_mode,
            base_model_path=args.base_model_path,
            ssh_host=args.ssh_host,
            remote_work_dir=args.remote_work_dir,
            submit_kueue=args.submit_kueue,
        )
        print(manifest.model_dump_json(indent=2))
        return 0

    if args.command == "blind-eval":
        manifest = run_blind_eval(
            run_dir=artifacts_dir / args.run_id,
            ontology_rsi_url=args.ontology_rsi_url,
            candidate_prompt_patch=args.candidate_prompt_patch,
            eval_mode=args.eval_mode,
            candidate_model=args.candidate_model,
            baseline_model=args.baseline_model,
            sample_limit=args.sample_limit,
        )
        print(manifest.model_dump_json(indent=2))
        return 0 if manifest.status == "eval_passed" else 2

    if args.command == "rollout":
        manifest = rollout_model(
            run_dir=artifacts_dir / args.run_id,
            stage=args.stage,
            proxy_url=args.proxy_url,
            canary_percent=args.canary_percent,
            scenario_id=args.scenario_id,
            role_id=args.role_id,
            actor=args.actor,
            reason=args.reason,
            vllm_url=args.vllm_url,
            vllm_api_key=args.vllm_api_key,
            lora_path_override=args.lora_path,
            unload_on_rollback=not args.keep_vllm_loaded,
        )
        print(manifest.model_dump_json(indent=2))
        return 0

    if args.command == "check-promotion":
        proposal = evaluate_promotion_gate(
            catalog=catalog,
            domain_id=args.domain,
            lora_slot_id=args.slot,
            daily_calls=args.daily_calls,
            stable_days=args.stable_days,
            hard_accuracy=args.hard_accuracy,
        )
        print(proposal.model_dump_json(indent=2))
        return 0

    if args.command == "check-fallback":
        verdict = evaluate_fallback_circuit_breaker(
            catalog=catalog,
            domain_id=args.domain,
            lora_slot_id=args.slot,
            negative_rate_delta=args.negative_rate_delta,
            campaign_mutation_flagged=args.campaign_mutation_flagged,
        )
        print(verdict.model_dump_json(indent=2))
        return 0

    if args.command == "status":
        manifest = load_manifest(artifacts_dir / args.run_id)
        print(json.dumps(manifest.model_dump(mode="json"), indent=2, ensure_ascii=False))
        return 0

    if args.command == "harvest-golden":
        if args.clickhouse_url:
            reader = ClickHouseHttpLedgerReader(
                url=args.clickhouse_url,
                database=args.clickhouse_database,
                username=args.clickhouse_user,
                password=args.clickhouse_password,
            )
        else:
            ledger_dir = args.ledger_dir or (repo_root / "data" / "ledger")
            reader = JsonlAtifLedgerReader(ledger_dir)
        summary = harvest_golden_candidates(
            catalog=catalog,
            ledger_reader=reader,
            artifacts_root=artifacts_dir,
            domain_id=args.domain,
            since=parse_ledger_ts(args.since),
            max_score=args.max_score,
            max_candidates=args.max_candidates,
        )
        print(summary.model_dump_json(indent=2))
        return 0

    if args.command == "approve-golden":
        updated = approve_golden_candidate(
            catalog=catalog,
            artifacts_root=artifacts_dir,
            domain_id=args.domain,
            candidate_id=args.candidate_id,
            approver=args.approver,
            approval_ref=args.approval_ref,
            decision="rejected" if args.reject else "approved",
            category_override=args.category,
            note=args.note,
        )
        print(updated.model_dump_json(indent=2))
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
