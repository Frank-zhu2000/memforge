# /// script
# requires-python = ">=3.11"
# dependencies = ["pydantic>=2.7", "pyyaml>=6.0", "jsonschema>=4.20"]
# ///
"""Deterministic validator for MemForge contracts and Domain Packs.

Validates:
1. shared/contracts/atif_ledger.sql contains all 4 required ClickHouse tables.
2. shared/contracts/bitemporal_edge.py runtime invariants (as_of visibility, reinforce, invalidate).
3. Every domain-packs/pack-*/pack.yaml against shared/contracts/domain_pack.schema.json.
4. Cross-checks: referenced ontology/PII/eval files exist, ontology classes & relation Literals
   match pack.yaml, tool<->loadout role/tool references are consistent.
5. PII extension YAML regex compilation + synthetic redaction smoke tests.
6. Golden eval JSONL formatting, ISO-8601 as_of timestamps, and 5-category coverage.

Run from memforge root:
    python scripts/validate_packs.py
"""

from __future__ import annotations

import importlib.util
import json
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, get_args

import yaml

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from shared.contracts.bitemporal_edge import BiTemporalEvidenceEdge, DomainEntity  # noqa: E402


def check_sql_ddl() -> list[str]:
    sql_path = ROOT / "shared" / "contracts" / "atif_ledger.sql"
    text = sql_path.read_text(encoding="utf-8")
    required_tables = [
        "atif_trajectories",
        "decision_gate_logs",
        "external_reward_events",
        "cas_asset_versions",
        "admin_audit_logs",
    ]
    errors: list[str] = []
    for tbl in required_tables:
        if f"CREATE TABLE IF NOT EXISTS {tbl}" not in text:
            errors.append(f"SQL DDL missing table: {tbl}")
    return errors


def check_bitemporal_invariants() -> list[str]:
    errors: list[str] = []
    t0 = datetime(2026, 11, 1, 0, 0, tzinfo=timezone.utc)
    t1 = t0 + timedelta(days=5)
    t2 = t0 + timedelta(days=11)
    t3 = t0 + timedelta(days=12)

    edge = BiTemporalEvidenceEdge(
        domain_id="ecommerce",
        relation="STACKS_WITH",
        source_uuid="c-1",
        target_uuid="c-2",
        fact="双11跨店满减与店铺88折券可叠加",
        valid_at=t0,
        created_at=t0,
        source_memory_ids=["mem-1"],
    )
    if not edge.is_visible_at(as_of=t1):
        errors.append("BiTemporal edge should be visible at t1 before invalidation")

    edge.reinforce("mem-2", trace_id="tr-100", note="confirmed by order verifier")
    if edge.proof_count != 2 or len(edge.source_memory_ids) != 2:
        errors.append("BiTemporal edge reinforce() failed to increment proof_count/source_memory_ids")

    edge.invalidate(invalid_at=t2, expired_at=t2, trace_id="tr-200", reason="promo ended")
    if not edge.is_visible_at(as_of=t1):
        errors.append("BiTemporal anti-leakage failed: edge should still be visible at historical as_of=t1")
    if edge.is_visible_at(as_of=t3):
        errors.append("BiTemporal validity failed: invalidated edge leaked into as_of=t3")

    try:
        BiTemporalEvidenceEdge(
            domain_id="ecommerce",
            relation="STACKS_WITH",
            source_uuid="c-1",
            target_uuid="c-2",
            fact="bad window",
            valid_at=t2,
            invalid_at=t1,
        )
        errors.append("BiTemporal validator failed to reject invalid_at < valid_at")
    except ValueError:
        pass

    return errors


def load_python_module(mod_path: Path, mod_name: str) -> Any:
    spec = importlib.util.spec_from_file_location(mod_name, mod_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load module spec from {mod_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = module
    spec.loader.exec_module(module)
    return module


def validate_json_schema(instance: dict[str, Any], schema: dict[str, Any]) -> list[str]:
    try:
        import jsonschema  # type: ignore
    except ImportError:
        # Lightweight structural fallback when jsonschema is not installed
        missing = [k for k in schema.get("required", []) if k not in instance]
        extra = [k for k in instance if k not in schema.get("properties", {})]
        errs: list[str] = []
        if missing:
            errs.append(f"Missing required keys: {missing}")
        if extra:
            errs.append(f"Unexpected extra keys: {extra}")
        return errs

    validator_cls = jsonschema.validators.validator_for(schema)
    validator = validator_cls(schema)
    return [f"{list(e.path)}: {e.message}" for e in validator.iter_errors(instance)]


def check_pii_rules(pii_path: Path) -> list[str]:
    errors: list[str] = []
    data = yaml.safe_load(pii_path.read_text(encoding="utf-8"))
    rules = data.get("rules", [])
    if not rules:
        return [f"{pii_path.name}: no rules defined"]

    compiled: dict[str, re.Pattern[str]] = {}
    for rule in rules:
        rid = rule.get("id", "<missing>")
        pattern = rule.get("pattern", "")
        try:
            compiled[rid] = re.compile(pattern)
        except re.error as exc:
            errors.append(f"{pii_path.name} rule '{rid}' invalid regex: {exc}")

    # Synthetic smoke tests for domain PII extension patterns
    samples = {
        "cn_mobile_phone": "联系手机号 13800138000 核对",
        "cn_id_card": "证件号 11010519900307123X",
        "bank_card_number": "银行卡 6222021234567890123",
        "cn_invoice_tax_id": "税号 91310115MA1K3AB12X",
        "payment_trade_token": "mch_key=AbCdEfGh1234567890xy",
        "shipping_detail_address": "上海市浦东新区张江路88号",
        "k8s_service_account_token": "kube_token=eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9_demo",
        "ops_bastion_session_token": "bastion_token=AbCdEfGh1234567890xy",
        "internal_cluster_host_ip": "node 10.24.88.19:6443 timeout",
    }
    for rid, sample in samples.items():
        if rid in compiled and not compiled[rid].search(sample):
            errors.append(f"{pii_path.name} rule '{rid}' did not match synthetic sample")

    return errors


def check_eval_dataset(eval_path: Path, required_categories: list[str]) -> list[str]:
    errors: list[str] = []
    seen_categories: set[str] = set()
    lines = [ln.strip() for ln in eval_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
    if not lines:
        return [f"{eval_path.name}: empty dataset"]

    for idx, line in enumerate(lines, start=1):
        try:
            row = json.loads(line)
        except json.JSONDecodeError as exc:
            errors.append(f"{eval_path.name}:{idx}: invalid JSON ({exc})")
            continue
        for field in ("id", "scenario", "category", "as_of", "query", "expected_constraints"):
            if field not in row:
                errors.append(f"{eval_path.name}:{idx}: missing field '{field}'")
        if "as_of" in row:
            try:
                datetime.fromisoformat(row["as_of"].replace("Z", "+00:00"))
            except ValueError as exc:
                errors.append(f"{eval_path.name}:{idx}: invalid as_of ISO timestamp ({exc})")
        if "category" in row:
            seen_categories.add(row["category"])

    missing_cats = set(required_categories) - seen_categories
    if missing_cats:
        errors.append(f"{eval_path.name}: missing required categories {sorted(missing_cats)}")
    return errors


def check_domain_pack(pack_dir: Path, schema: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    manifest_path = pack_dir / "pack.yaml"
    manifest = yaml.safe_load(manifest_path.read_text(encoding="utf-8"))

    # 1. JSON Schema
    for err in validate_json_schema(manifest, schema):
        errors.append(f"[{pack_dir.name}] schema: {err}")

    # 2. Tool <-> Loadout cross-reference consistency
    role_ids = {ld["role_id"] for ld in manifest.get("loadouts", [])}
    tool_ids = {tl["tool_id"] for tl in manifest.get("tools", [])}
    for tl in manifest.get("tools", []):
        unknown_roles = set(tl.get("allowed_roles", [])) - role_ids
        if unknown_roles:
            errors.append(f"[{pack_dir.name}] tool '{tl['tool_id']}' references unknown roles {sorted(unknown_roles)}")
    for ld in manifest.get("loadouts", []):
        unknown_tools = set(ld.get("allowed_tools", [])) - tool_ids
        if unknown_tools:
            errors.append(f"[{pack_dir.name}] loadout '{ld['role_id']}' references unknown tools {sorted(unknown_tools)}")

    # 3. Ontology module verification
    ont_rel = manifest["ontology"]["module"]
    ont_path = ROOT / ont_rel
    if not ont_path.exists():
        errors.append(f"[{pack_dir.name}] missing ontology module: {ont_rel}")
    else:
        mod = load_python_module(ont_path, f"memforge_{pack_dir.name.replace('-', '_')}_ontology")
        for ent_name in manifest["ontology"]["entities"]:
            cls = getattr(mod, ent_name, None)
            if cls is None or not issubclass(cls, DomainEntity):
                errors.append(f"[{pack_dir.name}] ontology entity '{ent_name}' missing or not DomainEntity subclass")
            else:
                cls.model_json_schema()

        edge_classes = [
            v
            for v in vars(mod).values()
            if isinstance(v, type) and issubclass(v, BiTemporalEvidenceEdge) and v is not BiTemporalEvidenceEdge
        ]
        if not edge_classes:
            errors.append(f"[{pack_dir.name}] ontology module defines no BiTemporalEvidenceEdge subclass")
        else:
            edge_cls = edge_classes[0]
            edge_cls.model_json_schema()
            rel_annotation = edge_cls.model_fields["relation"].annotation
            declared_rels = set(get_args(rel_annotation))
            manifest_rels = set(manifest["ontology"]["relations"])
            if declared_rels != manifest_rels:
                errors.append(
                    f"[{pack_dir.name}] relation mismatch: pack.yaml={sorted(manifest_rels)} vs ontology={sorted(declared_rels)}"
                )
            # Smoke-test edge instantiation
            sample_rel = next(iter(manifest_rels))
            edge_cls(
                relation=sample_rel,
                source_uuid="src-1",
                target_uuid="dst-1",
                fact=f"smoke check for {sample_rel}",
            )

    # 4. PII extension check
    pii_rel = manifest["pii_rules"]["extension_file"]
    if pii_rel:
        pii_path = ROOT / pii_rel
        if not pii_path.exists():
            errors.append(f"[{pack_dir.name}] missing PII extension file: {pii_rel}")
        else:
            errors.extend(f"[{pack_dir.name}] {e}" for e in check_pii_rules(pii_path))

    # 5. Eval dataset check
    eval_rel = manifest["eval_suite"]["golden_dataset"]
    eval_path = ROOT / eval_rel
    if not eval_path.exists():
        errors.append(f"[{pack_dir.name}] missing golden eval dataset: {eval_rel}")
    else:
        errors.extend(
            f"[{pack_dir.name}] {e}"
            for e in check_eval_dataset(eval_path, manifest["eval_suite"]["required_categories"])
        )

    # 6. Optional Slot 4 (reward_mapper.py) & Slot 6 (loadouts/*.yaml) consistency checks
    reward_mapper_path = pack_dir / "reward_mapper.py"
    if reward_mapper_path.is_file():
        rm_mod = load_python_module(reward_mapper_path, f"memforge_{pack_dir.name.replace('-', '_')}_reward_mapper")
        declared_weights = getattr(rm_mod, "DECLARED_SIGNAL_WEIGHTS", None)
        manifest_signals = {sig["signal_id"] for sig in manifest.get("reward_signals", [])}
        if not isinstance(declared_weights, dict) or set(declared_weights.keys()) != manifest_signals:
            errors.append(
                f"[{pack_dir.name}] reward_mapper.py DECLARED_SIGNAL_WEIGHTS does not match pack.yaml reward_signals"
            )

    loadouts_dir = pack_dir / "loadouts"
    if loadouts_dir.is_dir():
        declared_loadout_files = sorted(loadouts_dir.glob("*.yaml"))
        file_roles: set[str] = set()
        for lf in declared_loadout_files:
            ldata = yaml.safe_load(lf.read_text(encoding="utf-8"))
            if not isinstance(ldata, dict):
                errors.append(f"[{pack_dir.name}] invalid loadout YAML: {lf.name}")
                continue
            if ldata.get("domain_id") != manifest["domain_id"]:
                errors.append(f"[{pack_dir.name}] loadout {lf.name} domain_id mismatch")
            rid = ldata.get("role_id")
            if rid not in role_ids:
                errors.append(f"[{pack_dir.name}] loadout {lf.name} references unknown role_id '{rid}'")
            else:
                file_roles.add(rid)
        missing_loadout_files = role_ids - file_roles
        if missing_loadout_files:
            errors.append(
                f"[{pack_dir.name}] loadouts/ missing role template files for: {sorted(missing_loadout_files)}"
            )

    return errors


def main() -> int:
    schema_path = ROOT / "shared" / "contracts" / "domain_pack.schema.json"
    schema = json.loads(schema_path.read_text(encoding="utf-8"))

    all_errors: list[str] = []
    all_errors.extend(check_sql_ddl())
    all_errors.extend(check_bitemporal_invariants())

    pack_dirs = sorted((ROOT / "domain-packs").glob("pack-*"))
    if not pack_dirs:
        all_errors.append("No domain-packs/pack-* directories found")
    for pdir in pack_dirs:
        all_errors.extend(check_domain_pack(pdir, schema))

    if all_errors:
        print("VALIDATION FAILED:")
        for err in all_errors:
            print(f"  - {err}")
        return 1

    print(f"VALIDATION PASSED: DDL (5 tables), BiTemporal invariants, and {len(pack_dirs)} Domain Packs ({', '.join(p.name for p in pack_dirs)}) verified.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
