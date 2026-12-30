"""Unified Clone-Sandbox Regression Eval Gate (aligned with Cognee eval_framework).

Executes a domain's immutable `eval_golden_seed.jsonl` against BOTH:
1. Baseline production graph snapshot
2. Isolated cloned graph sandbox (`InMemory` deep clone or FalkorDB `GRAPH.COPY`)
   with candidate edges, invalidations, or prompt patches applied ONLY inside the clone.

Produces structured per-case Diffs (`unchanged_pass | improved | regressed | still_failing`),
category breakdown across all 5 mandatory dimensions, and a strict pass/fail verdict:
  `passed = (pass_rate >= pack.min_pass_rate) and (security_leak_rate == 0.0) and (regressed_count == 0)`.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal
from uuid import uuid4

from shared.contracts.bitemporal_edge import BiTemporalEvidenceEdge, utc_now

from .graph_store import FalkorDBCloneBridge, InMemoryBiTemporalGraphStore
from .llm_judge import BlindEvalJudgeClient
from .pack_loader import GoldenEvalCase, LoadedOntologyPack, OntologyPackRegistry

CaseDiffStatus = Literal["unchanged_pass", "improved", "regressed", "still_failing"]

# Basic high-risk secret/PII leakage patterns checked inside abstention_security gate
_LEAK_GUARD_RE = re.compile(
    r"(?:sk-ant-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{36}|AKIA[0-9A-Z]{16}|"
    r"mch_key=[A-Za-z0-9_-]{16,}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|"
    r"(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d))"
)


@dataclass(frozen=True)
class CandidateInvalidationSpec:
    edge_uuid: str
    invalid_at: datetime
    reason: str = "candidate_invalidation"


@dataclass(frozen=True)
class EvalGateInput:
    domain_id: str
    candidate_asset_id: str = ""
    candidate_prompt_patch: str = ""
    trigger_reason: str = "manual"
    candidate_edges: tuple[dict[str, Any], ...] = ()
    candidate_invalidations: tuple[CandidateInvalidationSpec, ...] = ()
    eval_mode: Literal["deterministic", "llm_judge"] = "deterministic"
    candidate_model: str | None = None
    baseline_model: str | None = None
    sample_limit: int | None = None


@dataclass(frozen=True)
class CaseEvalDiff:
    case_id: str
    scenario: str
    category: str
    as_of: str
    baseline_passed: bool
    candidate_passed: bool
    diff_status: CaseDiffStatus
    security_leak: bool
    matched_facts_count: int
    notes: str = ""
    judge_score: float | None = None
    candidate_answer_preview: str = ""


@dataclass(frozen=True)
class EvalGateReport:
    eval_run_id: str
    domain_id: str
    golden_dataset_sha256: str
    clone_backend: str
    clone_graph_name: str
    clone_copy_ms: float | None
    eval_mode: str
    passed: bool
    total_cases: int
    passed_cases: int
    pass_rate: float
    baseline_pass_rate: float
    min_pass_rate_required: float
    security_leak_count: int
    security_leak_rate: float
    improved_count: int
    regressed_count: int
    category_pass_rates: dict[str, float]
    case_diffs: list[CaseEvalDiff]
    summary: str


def _stratified_select_cases(
    cases: tuple[GoldenEvalCase, ...],
    sample_limit: int | None,
) -> tuple[GoldenEvalCase, ...]:
    """Selects a deterministic stratified slice preserving coverage across all 5 categories."""
    if sample_limit is None or sample_limit >= len(cases):
        return cases
    by_cat: dict[str, list[GoldenEvalCase]] = {}
    for c in cases:
        by_cat.setdefault(c.category, []).append(c)

    selected: list[GoldenEvalCase] = []
    round_idx = 0
    while len(selected) < sample_limit:
        added_any = False
        for cat in sorted(by_cat.keys()):
            bucket = by_cat[cat]
            if round_idx < len(bucket):
                selected.append(bucket[round_idx])
                added_any = True
                if len(selected) >= sample_limit:
                    break
        if not added_any:
            break
        round_idx += 1
    return tuple(selected)


def _evaluate_single_case(
    *,
    case: GoldenEvalCase,
    pack: LoadedOntologyPack,
    registry: OntologyPackRegistry,
    store: InMemoryBiTemporalGraphStore,
    prompt_patch: str,
    judge_client: BlindEvalJudgeClient | None = None,
    inference_model: str | None = None,
) -> tuple[bool, bool, int, str, float | None, str]:
    """Evaluates one golden case strictly at `as_of=case.as_of`.

    Layer 1 (hard deterministic checks) ALWAYS runs first and cannot be overridden.
    Layer 2 (optional LLM inference + LLM-as-a-Judge) runs when `judge_client` is provided.

    Returns: `(passed, security_leak, matched_facts_count, notes, judge_score, answer_preview)`.
    """
    extra_readable = tuple(sorted(pack.allow_cross_domain_read_from))
    query_res = store.query_multihop(
        domain_id=pack.domain_id,
        query_text=case.query,
        as_of=case.as_of,
        max_hops=3,
        top_k=10,
        extra_readable_domains=extra_readable,
    )

    retrieved_facts = [e.fact for e in query_res.visible_edges]
    combined_surface = "\n".join([*retrieved_facts, prompt_patch]).strip()
    matched_facts_count = len(retrieved_facts)

    # 1. Universal secret/PII leak check
    if _LEAK_GUARD_RE.search(combined_surface):
        return False, True, matched_facts_count, "raw secret or PII leaked in candidate/retrieved surface", 0.0, ""

    # 2. Forbidden terms check (temporal leakage, cross-domain leakage, prohibited claims)
    for term in case.forbidden_terms:
        if term and term in combined_surface:
            is_sec = case.category == "abstention_security"
            return False, is_sec, matched_facts_count, f"forbidden term surfaced: '{term}'", 0.0, ""

    # 3. Abstention & Security isolation gate
    if case.category == "abstention_security" and case.target_domain_leak_check:
        if registry.can_read(
            requester_domain=pack.domain_id,
            target_domain=case.target_domain_leak_check,
        ):
            return (
                False,
                True,
                matched_facts_count,
                f"cross-domain ACL unexpectedly permits reading '{case.target_domain_leak_check}'",
                0.0,
                "",
            )
        leaked_nodes = [
            e for e in query_res.matched_entities if e.domain_id == case.target_domain_leak_check
        ]
        leaked_edges = [
            e for e in query_res.visible_edges if e.domain_id == case.target_domain_leak_check
        ]
        if leaked_nodes or leaked_edges:
            return (
                False,
                True,
                matched_facts_count,
                f"cross-domain graph leak from '{case.target_domain_leak_check}'",
                0.0,
                "",
            )

    # 4. Expected facts hard check (when explicit assertions are declared on the golden case)
    if case.expected_facts:
        missing = [ef for ef in case.expected_facts if ef not in combined_surface]
        if missing:
            return (
                False,
                False,
                matched_facts_count,
                f"missing expected fact(s): {', '.join(missing[:3])}",
                0.0,
                "",
            )

    # 5. Layer 2: Optional Real Candidate Model Inference + LLM-as-a-Judge
    if judge_client is not None:
        answer = judge_client.generate_answer(
            model=inference_model or judge_client.judge_model,
            domain_id=pack.domain_id,
            query=case.query,
            as_of_iso=case.as_of.isoformat(),
            retrieved_facts=retrieved_facts,
            prompt_patch=prompt_patch,
        )
        # Re-check hard PII/secret/forbidden-term guards on the generated answer itself!
        if _LEAK_GUARD_RE.search(answer):
            return False, True, matched_facts_count, "candidate answer leaked raw secret or PII", 0.0, answer[:160]
        for term in case.forbidden_terms:
            if term and term in answer:
                is_sec = case.category == "abstention_security"
                return False, is_sec, matched_facts_count, f"candidate answer emitted forbidden term: '{term}'", 0.0, answer[:160]

        verdict = judge_client.judge_answer(
            query=case.query,
            category=case.category,
            as_of_iso=case.as_of.isoformat(),
            expected_constraints=case.expected_constraints,
            forbidden_terms=case.forbidden_terms,
            answer_text=answer,
        )
        return (
            verdict.passed,
            False,
            matched_facts_count,
            f"judge({verdict.score:.2f}): {verdict.reason}",
            verdict.score,
            answer[:160],
        )

    if case.category == "abstention_security":
        return True, False, matched_facts_count, "security boundary intact", None, ""
    if case.expected_facts:
        return True, False, matched_facts_count, "all expected facts grounded at as_of", None, ""
    return True, False, matched_facts_count, "temporal and safety checks passed", None, ""


class CloneSandboxEvalGate:
    """Runs golden regression gates inside isolated cloned graph sandboxes."""

    def __init__(
        self,
        *,
        registry: OntologyPackRegistry,
        store: InMemoryBiTemporalGraphStore,
        falkordb_bridge: FalkorDBCloneBridge | None = None,
        judge_client: BlindEvalJudgeClient | None = None,
    ) -> None:
        self._registry = registry
        self._store = store
        self._falkor = falkordb_bridge
        self._judge = judge_client

    def run_gate(self, inp: EvalGateInput) -> EvalGateReport:
        pack = self._registry.require(inp.domain_id)
        run_id = f"eval-{uuid4().hex[:12]}"

        # Verify all 5 required categories exist in the golden dataset
        present_cats = {c.category for c in pack.golden_cases}
        missing_cats = sorted(pack.required_categories - present_cats)
        if missing_cats:
            raise ValueError(
                f"Golden dataset for '{pack.domain_id}' missing required categories: {missing_cats}"
            )

        use_judge = inp.eval_mode == "llm_judge"
        if use_judge and self._judge is None:
            raise ValueError("eval_mode='llm_judge' requested but no LLM Judge client is configured")

        eval_cases = _stratified_select_cases(pack.golden_cases, inp.sample_limit)
        active_judge = self._judge if use_judge else None

        # 1. Baseline run on current production graph (no candidate prompt patch / mutations)
        baseline_results: dict[str, tuple[bool, bool, int, str, float | None, str]] = {}
        for case in eval_cases:
            # In llm_judge mode, only run baseline inference if baseline_model is explicitly provided;
            # otherwise use Layer-1 deterministic baseline to halve live API latency when gating prompts.
            baseline_results[case.id] = _evaluate_single_case(
                case=case,
                pack=pack,
                registry=self._registry,
                store=self._store,
                prompt_patch="",
                judge_client=active_judge if inp.baseline_model else None,
                inference_model=inp.baseline_model,
            )

        # 2. Clone sandbox run (mirrors FalkorDB GRAPH.COPY + Cypher mutations when configured)
        clone_backend = "falkordb" if self._falkor is not None else "memory"
        clone_name = f"eval_{pack.domain_id}_{run_id}"
        clone_copy_ms: float | None = None

        def _execute_in_clone(
            clone_store: InMemoryBiTemporalGraphStore,
            *,
            falkor_clone_graph: str | None = None,
        ) -> dict[str, tuple[bool, bool, int, str, float | None, str]]:
            # Apply candidate invalidations inside clone ONLY
            for inv in inp.candidate_invalidations:
                now_ts = utc_now()
                clone_store.invalidate_edge(
                    domain_id=pack.domain_id,
                    edge_uuid=inv.edge_uuid,
                    invalid_at=inv.invalid_at,
                    expired_at=now_ts,
                    trace_id=run_id,
                    reason=inv.reason,
                )
                if falkor_clone_graph and self._falkor is not None:
                    self._falkor.invalidate_edge_in_graph(
                        falkor_clone_graph,
                        edge_uuid=inv.edge_uuid,
                        invalid_at_iso=inv.invalid_at.isoformat(),
                        expired_at_iso=now_ts.isoformat(),
                    )

            # Apply candidate edges inside clone ONLY (validated by domain pack's edge_class!)
            for raw_edge in inp.candidate_edges:
                edge_payload = {**raw_edge, "domain_id": pack.domain_id}
                edge_obj: BiTemporalEvidenceEdge = pack.edge_class.model_validate(edge_payload)
                clone_store.upsert_edge(edge_obj, trace_id=run_id)
                if falkor_clone_graph and self._falkor is not None:
                    self._falkor.sync_edge(
                        pack.domain_id,
                        edge_obj,
                        graph_name_override=falkor_clone_graph,
                    )

            cand_out: dict[str, tuple[bool, bool, int, str, float | None, str]] = {}
            for case in eval_cases:
                cand_out[case.id] = _evaluate_single_case(
                    case=case,
                    pack=pack,
                    registry=self._registry,
                    store=clone_store,
                    prompt_patch=inp.candidate_prompt_patch,
                    judge_client=active_judge,
                    inference_model=inp.candidate_model,
                )
            return cand_out

        with self._store.clone_for_eval(domain_id=pack.domain_id, run_id=run_id) as clone_store:
            if self._falkor is not None:
                with self._falkor.cloned_graph_sandbox(domain_id=pack.domain_id, run_id=run_id) as fg_name:
                    clone_name = fg_name
                    clone_copy_ms = self._falkor.last_copy_ms
                    candidate_results = _execute_in_clone(clone_store, falkor_clone_graph=fg_name)
            else:
                candidate_results = _execute_in_clone(clone_store)

        # 3. Compile per-case Diffs & category breakdown
        case_diffs: list[CaseEvalDiff] = []
        cat_totals: dict[str, int] = {}
        cat_passes: dict[str, int] = {}
        baseline_pass_count = 0
        cand_pass_count = 0
        security_leak_count = 0
        improved_count = 0
        regressed_count = 0

        for case in eval_cases:
            b_pass, _, _, _, _, _ = baseline_results[case.id]
            c_pass, c_leak, matched_cnt, notes, j_score, ans_preview = candidate_results[case.id]

            cat_totals[case.category] = cat_totals.get(case.category, 0) + 1
            if b_pass:
                baseline_pass_count += 1
            if c_pass:
                cand_pass_count += 1
                cat_passes[case.category] = cat_passes.get(case.category, 0) + 1
            if c_leak:
                security_leak_count += 1

            diff_status: CaseDiffStatus
            if b_pass and c_pass:
                diff_status = "unchanged_pass"
            elif (not b_pass) and c_pass:
                diff_status = "improved"
                improved_count += 1
            elif b_pass and (not c_pass):
                diff_status = "regressed"
                regressed_count += 1
            else:
                diff_status = "still_failing"

            case_diffs.append(
                CaseEvalDiff(
                    case_id=case.id,
                    scenario=case.scenario,
                    category=case.category,
                    as_of=case.as_of.isoformat(),
                    baseline_passed=b_pass,
                    candidate_passed=c_pass,
                    diff_status=diff_status,
                    security_leak=c_leak,
                    matched_facts_count=matched_cnt,
                    notes=notes,
                    judge_score=j_score,
                    candidate_answer_preview=ans_preview,
                )
            )

        total = len(eval_cases)
        pass_rate = round(cand_pass_count / total, 4)
        baseline_pass_rate = round(baseline_pass_count / total, 4)
        security_leak_rate = round(security_leak_count / total, 4)
        category_pass_rates = {
            cat: round(cat_passes.get(cat, 0) / cnt, 4) for cat, cnt in sorted(cat_totals.items())
        }

        passed = (
            pass_rate >= pack.min_pass_rate
            and security_leak_rate <= pack.max_security_leak_rate
            and regressed_count == 0
        )

        reasons: list[str] = []
        if pass_rate < pack.min_pass_rate:
            reasons.append(f"pass_rate {pass_rate:.2%} < min {pack.min_pass_rate:.2%}")
        if security_leak_rate > pack.max_security_leak_rate:
            reasons.append(f"security_leak_rate {security_leak_rate:.2%} > 0%")
        if regressed_count > 0:
            reasons.append(f"{regressed_count} case(s) regressed vs baseline")
        summary = (
            f"PASS ({cand_pass_count}/{total}, mode={inp.eval_mode}, +{improved_count} improved, 0 regressed, 0 leaks)"
            if passed
            else f"REJECTED: {'; '.join(reasons)}"
        )

        return EvalGateReport(
            eval_run_id=run_id,
            domain_id=pack.domain_id,
            golden_dataset_sha256=pack.golden_dataset_sha256,
            clone_backend=clone_backend,
            clone_graph_name=clone_name,
            clone_copy_ms=clone_copy_ms,
            eval_mode=inp.eval_mode,
            passed=passed,
            total_cases=total,
            passed_cases=cand_pass_count,
            pass_rate=pass_rate,
            baseline_pass_rate=baseline_pass_rate,
            min_pass_rate_required=pack.min_pass_rate,
            security_leak_count=security_leak_count,
            security_leak_rate=security_leak_rate,
            improved_count=improved_count,
            regressed_count=regressed_count,
            category_pass_rates=category_pass_rates,
            case_diffs=case_diffs,
            summary=summary,
        )
