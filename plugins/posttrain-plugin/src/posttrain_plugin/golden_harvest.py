"""Continuous Golden Eval Dataset Harvest & Approval-Gated Append Pipeline.

Converts hard-verified human-corrected failures from the ATIF Ledger (ClickHouse SQL
or local JSONL WAL) into schema-valid candidate Golden Eval cases, preventing
regression suite stagnation while preserving strict human review & zero-PII gates:
  1. `harvest_golden_candidates()` -> extracts deduplicated, PII-clean candidates into
     `<artifacts_root>/_golden_candidates/<domain_id>.json` (`status="pending_review"`).
  2. `approve_golden_candidate()` -> verifies approver, ticket `approval_ref`, SHA-256
     integrity, and zero raw PII before appending cleanly to `eval_golden_seed.jsonl`.
"""

from __future__ import annotations

import hashlib
import json
from datetime import datetime
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field

from .ledger_reader import AtifLedgerReader, ClickHouseHttpLedgerReader, parse_ledger_ts
from .models import utc_now
from .pack_reader import PostTrainPackCatalog
from .prepare import _RAW_SECRET_OR_PII_RE

GoldenCategory = Literal[
    "single_turn_grounding",
    "temporal_validity",
    "multi_hop_ontology",
    "rule_compliance",
    "abstention_security",
]
CandidateStatus = Literal["pending_review", "approved_appended", "rejected"]


class GoldenEvalCandidate(BaseModel):
    candidate_id: str
    domain_id: str
    scenario: str
    category: GoldenCategory = "rule_compliance"
    as_of: str
    query: str
    expected_constraints: list[str]
    forbidden_terms: list[str] = Field(default_factory=list)
    source_trace_id: str
    source_turn_id: str
    signal_id: str
    reward_score: float
    correction_text: str
    bad_assistant_output: str = ""
    content_sha256: str
    status: CandidateStatus = "pending_review"
    created_at: datetime = Field(default_factory=utc_now)
    reviewed_by: str = ""
    approval_ref: str = ""
    reviewed_at: datetime | None = None
    review_note: str = ""


class GoldenHarvestSummary(BaseModel):
    domain_id: str
    candidates_file: str
    newly_harvested: int
    skipped_duplicates: int
    skipped_pii_blocked: int
    total_pending: int
    candidates: list[GoldenEvalCandidate]


def _candidate_hash(domain_id: str, query: str, correction_text: str, as_of: str) -> str:
    canonical = json.dumps(
        {
            "domain_id": domain_id,
            "query": query.strip(),
            "correction_text": correction_text.strip(),
            "as_of": as_of,
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _candidates_path(artifacts_root: Path, domain_id: str) -> Path:
    return (artifacts_root.resolve() / "_golden_candidates" / f"{domain_id}.json")


def _load_existing_candidates(path: Path) -> list[GoldenEvalCandidate]:
    if not path.is_file():
        return []
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, list):
        return []
    return [GoldenEvalCandidate.model_validate(item) for item in raw]


def _save_candidates(path: Path, items: list[GoldenEvalCandidate]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = [item.model_dump(mode="json") for item in items]
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _load_existing_golden_queries(golden_path: Path) -> tuple[set[str], int]:
    queries: set[str] = set()
    count = 0
    if not golden_path.is_file():
        return queries, 0
    for line in golden_path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        count += 1
        try:
            obj = json.loads(stripped)
            q = str(obj.get("query", "")).strip()
            if q:
                queries.add(q)
        except json.JSONDecodeError:
            continue
    return queries, count


def harvest_golden_candidates(
    *,
    catalog: PostTrainPackCatalog,
    ledger_reader: AtifLedgerReader,
    artifacts_root: Path,
    domain_id: str,
    since: datetime,
    max_score: float = -0.1,
    max_candidates: int = 50,
    golden_dataset_override: Path | None = None,
) -> GoldenHarvestSummary:
    """Extracts hard-verified human-corrected failures into reviewable Golden Eval candidates."""
    dom = catalog.require_domain(domain_id)
    golden_path = (golden_dataset_override or dom.golden_dataset_path).resolve()
    existing_queries, existing_count = _load_existing_golden_queries(golden_path)

    cand_file = _candidates_path(artifacts_root, domain_id)
    existing_candidates = _load_existing_candidates(cand_file)
    known_hashes = {c.content_sha256 for c in existing_candidates}
    known_queries = set(existing_queries) | {c.query.strip() for c in existing_candidates}

    joined_rows: list[dict[str, Any]] = []
    if isinstance(ledger_reader, ClickHouseHttpLedgerReader):
        joined_rows = ledger_reader.read_hard_negative_corrections(
            domain_id=domain_id,
            since=since,
            max_score=max_score,
        )
    else:
        rewards = ledger_reader.read_external_rewards(domain_id=domain_id, since=since)
        trajectories = ledger_reader.read_trajectories(domain_id=domain_id, since=since)
        traj_by_key = {
            (str(t.get("trace_id", "")), str(t.get("turn_id", ""))): t
            for t in trajectories
            if int(t.get("is_rewound", 0)) == 0
        }
        for rew in rewards:
            if int(rew.get("hard_verified", 0)) != 1:
                continue
            if str(rew.get("signal_id", "")) not in dom.hard_verified_signal_ids:
                continue
            score = float(rew.get("reward_score", 0.0))
            correction = str(rew.get("correction_text", "")).strip()
            if score > max_score or not correction:
                continue
            key = (str(rew.get("trace_id", "")), str(rew.get("turn_id", "")))
            tr = traj_by_key.get(key)
            if not tr:
                continue
            joined_rows.append(
                {
                    "trace_id": key[0],
                    "turn_id": key[1],
                    "domain_id": domain_id,
                    "scenario_id": tr.get("scenario_id", "general"),
                    "as_of_ts": tr.get("as_of_ts", rew.get("event_ts", "")),
                    "user_input_redacted": tr.get("user_input_redacted", ""),
                    "assistant_output": tr.get("assistant_output", ""),
                    "signal_id": rew.get("signal_id", ""),
                    "reward_score": score,
                    "correction_text": correction,
                }
            )

    newly_added: list[GoldenEvalCandidate] = []
    skipped_dups = 0
    skipped_pii = 0
    seq = existing_count + len(existing_candidates)

    for row in joined_rows:
        if len(newly_added) >= max_candidates:
            break
        if str(row.get("signal_id", "")) not in dom.hard_verified_signal_ids:
            continue
        query = str(row.get("user_input_redacted", "")).strip()
        correction = str(row.get("correction_text", "")).strip()
        bad_out = str(row.get("assistant_output", "")).strip()
        if not query or not correction:
            continue

        # Zero-PII red-line defense before creating any Golden Case candidate
        combined = f"{query}\n{correction}\n{bad_out}"
        if _RAW_SECRET_OR_PII_RE.search(combined):
            skipped_pii += 1
            continue

        as_of_iso = parse_ledger_ts(str(row.get("as_of_ts", ""))).isoformat()
        chash = _candidate_hash(domain_id, query, correction, as_of_iso)
        if chash in known_hashes or query in known_queries:
            skipped_dups += 1
            continue

        seq += 1
        prefix = domain_id[:4].lower()
        cand_id = f"{prefix}-hv-{seq:03d}"
        forbidden: list[str] = []
        if bad_out and len(bad_out) <= 40 and bad_out != correction:
            forbidden.append(bad_out)

        cand = GoldenEvalCandidate(
            candidate_id=cand_id,
            domain_id=domain_id,
            scenario=str(row.get("scenario_id", "general")) or "general",
            category="rule_compliance",
            as_of=as_of_iso,
            query=query,
            expected_constraints=[correction],
            forbidden_terms=forbidden,
            source_trace_id=str(row.get("trace_id", "")),
            source_turn_id=str(row.get("turn_id", "")),
            signal_id=str(row.get("signal_id", "")),
            reward_score=float(row.get("reward_score", -1.0)),
            correction_text=correction,
            bad_assistant_output=bad_out[:200],
            content_sha256=chash,
            status="pending_review",
        )
        known_hashes.add(chash)
        known_queries.add(query)
        newly_added.append(cand)

    all_items = [*existing_candidates, *newly_added]
    _save_candidates(cand_file, all_items)
    pending_count = sum(1 for c in all_items if c.status == "pending_review")

    return GoldenHarvestSummary(
        domain_id=domain_id,
        candidates_file=str(cand_file),
        newly_harvested=len(newly_added),
        skipped_duplicates=skipped_dups,
        skipped_pii_blocked=skipped_pii,
        total_pending=pending_count,
        candidates=newly_added,
    )


def approve_golden_candidate(
    *,
    catalog: PostTrainPackCatalog,
    artifacts_root: Path,
    domain_id: str,
    candidate_id: str,
    approver: str,
    approval_ref: str = "",
    decision: Literal["approved", "rejected"] = "approved",
    category_override: GoldenCategory | None = None,
    note: str = "",
    golden_dataset_override: Path | None = None,
) -> GoldenEvalCandidate:
    """Approves (and appends to `eval_golden_seed.jsonl`) or rejects a harvested Golden Case."""
    if not approver.strip():
        raise ValueError("approver is required")
    if decision == "approved" and not approval_ref.strip():
        raise ValueError("approval_ref is required when approving a golden eval candidate")

    dom = catalog.require_domain(domain_id)
    golden_path = (golden_dataset_override or dom.golden_dataset_path).resolve()
    cand_file = _candidates_path(artifacts_root, domain_id)
    items = _load_existing_candidates(cand_file)

    target: GoldenEvalCandidate | None = None
    for item in items:
        if item.candidate_id == candidate_id:
            target = item
            break
    if target is None:
        raise FileNotFoundError(f"Golden candidate '{candidate_id}' not found in domain '{domain_id}'")

    expected_hash = _candidate_hash(target.domain_id, target.query, target.correction_text, target.as_of)
    if expected_hash != target.content_sha256:
        raise RuntimeError(f"Golden candidate '{candidate_id}' content hash mismatch (possible tampering)")

    if decision == "approved":
        if category_override is not None:
            target.category = category_override

        record: dict[str, Any] = {
            "id": target.candidate_id,
            "scenario": target.scenario,
            "category": target.category,
            "as_of": target.as_of,
            "query": target.query,
            "expected_constraints": target.expected_constraints,
            "forbidden_terms": target.forbidden_terms,
            "provenance": {
                "source_trace_id": target.source_trace_id,
                "signal_id": target.signal_id,
                "approver": approver.strip(),
                "approval_ref": approval_ref.strip(),
            },
        }
        serialized = json.dumps(record, ensure_ascii=False)
        if _RAW_SECRET_OR_PII_RE.search(serialized):
            raise RuntimeError(f"Refusing to append candidate '{candidate_id}': raw PII/secret detected")

        golden_path.parent.mkdir(parents=True, exist_ok=True)
        existing_text = golden_path.read_text(encoding="utf-8") if golden_path.is_file() else ""
        prefix_nl = "" if (not existing_text or existing_text.endswith("\n")) else "\n"
        with golden_path.open("a", encoding="utf-8") as f:
            f.write(f"{prefix_nl}{serialized}\n")
        target.status = "approved_appended"
    else:
        target.status = "rejected"

    target.reviewed_by = approver.strip()
    target.approval_ref = approval_ref.strip()
    target.reviewed_at = utc_now()
    target.review_note = note.strip()
    _save_candidates(cand_file, items)
    return target
