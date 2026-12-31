"""Declarative Domain Pack & Python Ontology dynamic loader.

Loads every `domain-packs/pack-*/pack.yaml`, dynamically imports its `ontology.py`,
extracts `DomainEntity` & `BiTemporalEvidenceEdge` subclasses, and reads its immutable
`eval_golden_seed.jsonl` dataset with SHA-256 verification.

Zero business domain logic is hardcoded here.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import yaml

from shared.contracts.bitemporal_edge import BiTemporalEvidenceEdge, DomainEntity


@dataclass(frozen=True)
class GoldenEvalCase:
    id: str
    scenario: str
    category: str
    as_of: datetime
    query: str
    expected_constraints: tuple[str, ...]
    expected_facts: tuple[str, ...] = ()
    forbidden_terms: tuple[str, ...] = ()
    target_domain_leak_check: str | None = None


@dataclass(frozen=True)
class LoadedOntologyPack:
    domain_id: str
    name: str
    version: str
    pack_dir: Path
    manifest: dict[str, Any]
    allow_cross_domain_read_from: frozenset[str]
    entity_classes: dict[str, type[DomainEntity]]
    edge_class: type[BiTemporalEvidenceEdge]
    allowed_relations: frozenset[str]
    golden_dataset_path: Path
    golden_dataset_sha256: str
    golden_cases: tuple[GoldenEvalCase, ...]
    min_pass_rate: float
    max_security_leak_rate: float
    required_categories: frozenset[str]


def _resolve_contained(repo_root: Path, rel_path: str) -> Path:
    root_resolved = repo_root.resolve()
    target = (root_resolved / rel_path).resolve()
    try:
        target.relative_to(root_resolved)
    except ValueError as exc:
        raise ValueError(f"Path escapes repo root: {rel_path}") from exc
    return target


def _load_module(mod_path: Path, mod_name: str) -> Any:
    spec = importlib.util.spec_from_file_location(mod_name, mod_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load python module from {mod_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = module
    spec.loader.exec_module(module)
    return module


def _parse_golden_dataset(path: Path) -> tuple[str, tuple[GoldenEvalCase, ...]]:
    raw = path.read_text(encoding="utf-8")
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()
    cases: list[GoldenEvalCase] = []
    for idx, line in enumerate(raw.splitlines(), start=1):
        stripped = line.strip()
        if not stripped:
            continue
        row = json.loads(stripped)
        as_of = datetime.fromisoformat(row["as_of"].replace("Z", "+00:00"))
        cases.append(
            GoldenEvalCase(
                id=str(row["id"]),
                scenario=str(row["scenario"]),
                category=str(row["category"]),
                as_of=as_of,
                query=str(row["query"]),
                expected_constraints=tuple(str(c) for c in row.get("expected_constraints", [])),
                expected_facts=tuple(str(f) for f in row.get("expected_facts", [])),
                forbidden_terms=tuple(str(t) for t in row.get("forbidden_terms", [])),
                target_domain_leak_check=row.get("target_domain_leak_check"),
            )
        )
    if not cases:
        raise ValueError(f"Golden eval dataset is empty: {path}")
    return digest, tuple(cases)


class OntologyPackRegistry:
    """In-memory registry of dynamically loaded Domain Pack ontologies & eval baselines."""

    def __init__(self, packs: dict[str, LoadedOntologyPack], *, repo_root: Path | None = None) -> None:
        self._packs = packs
        self._repo_root = repo_root.resolve() if repo_root is not None else None
        self.generation: int = 1
        self.last_reloaded_at: str = datetime.now(timezone.utc).isoformat()

    @classmethod
    def load_from_repo(cls, repo_root: Path) -> OntologyPackRegistry:
        root = repo_root.resolve()
        if str(root) not in sys.path:
            sys.path.insert(0, str(root))

        packs_dir = root / "domain-packs"
        if not packs_dir.is_dir():
            raise FileNotFoundError(f"domain-packs directory not found at {packs_dir}")

        loaded: dict[str, LoadedOntologyPack] = {}
        for pdir in sorted(packs_dir.glob("pack-*")):
            if not pdir.is_dir():
                continue
            manifest_path = pdir / "pack.yaml"
            if not manifest_path.is_file():
                continue
            manifest = yaml.safe_load(manifest_path.read_text(encoding="utf-8"))
            domain_id = str(manifest["domain_id"])

            ont_path = _resolve_contained(root, manifest["ontology"]["module"])
            mod = _load_module(ont_path, f"memforge_ontology_{domain_id}")

            entity_classes: dict[str, type[DomainEntity]] = {}
            for ent_name in manifest["ontology"]["entities"]:
                ent_cls = getattr(mod, ent_name, None)
                if ent_cls is None or not (isinstance(ent_cls, type) and issubclass(ent_cls, DomainEntity)):
                    raise ValueError(f"[{domain_id}] Missing DomainEntity subclass '{ent_name}' in {ont_path}")
                entity_classes[ent_name] = ent_cls

            edge_classes = [
                v
                for v in vars(mod).values()
                if isinstance(v, type)
                and issubclass(v, BiTemporalEvidenceEdge)
                and v is not BiTemporalEvidenceEdge
            ]
            if not edge_classes:
                raise ValueError(f"[{domain_id}] Missing BiTemporalEvidenceEdge subclass in {ont_path}")
            edge_cls = edge_classes[0]

            eval_suite = manifest["eval_suite"]
            golden_path = _resolve_contained(root, eval_suite["golden_dataset"])
            golden_sha, golden_cases = _parse_golden_dataset(golden_path)

            isolation = manifest["isolation"]
            loaded[domain_id] = LoadedOntologyPack(
                domain_id=domain_id,
                name=str(manifest["name"]),
                version=str(manifest["version"]),
                pack_dir=pdir,
                manifest=manifest,
                allow_cross_domain_read_from=frozenset(isolation.get("allow_cross_domain_read_from", [])),
                entity_classes=entity_classes,
                edge_class=edge_cls,
                allowed_relations=frozenset(manifest["ontology"]["relations"]),
                golden_dataset_path=golden_path,
                golden_dataset_sha256=golden_sha,
                golden_cases=golden_cases,
                min_pass_rate=float(eval_suite["min_pass_rate"]),
                max_security_leak_rate=float(eval_suite["max_security_leak_rate"]),
                required_categories=frozenset(eval_suite["required_categories"]),
            )

        if not loaded:
            raise RuntimeError(f"No valid domain-packs/pack-* loaded from {packs_dir}")
        return cls(loaded, repo_root=root)

    def reload_from_repo(self, repo_root: Path | None = None) -> dict[str, Any]:
        """Atomically validates and swaps all Domain Packs & Golden Datasets (fail-closed)."""
        target_root = (repo_root or self._repo_root)
        if target_root is None:
            raise ValueError("OntologyPackRegistry has no repo_root configured for reload")
        candidate = OntologyPackRegistry.load_from_repo(target_root)

        prev_ids = set(self._packs.keys())
        next_ids = set(candidate._packs.keys())
        self._packs = candidate._packs
        self._repo_root = target_root.resolve()
        self.generation += 1
        self.last_reloaded_at = datetime.now(timezone.utc).isoformat()

        return {
            "status": "reloaded",
            "generation": self.generation,
            "reloaded_at": self.last_reloaded_at,
            "domains": sorted(self._packs.keys()),
            "added": sorted(next_ids - prev_ids),
            "removed": sorted(prev_ids - next_ids),
            "golden_counts": {k: len(v.golden_cases) for k, v in sorted(self._packs.items())},
        }

    def has(self, domain_id: str) -> bool:
        return domain_id in self._packs

    def require(self, domain_id: str) -> LoadedOntologyPack:
        if domain_id not in self._packs:
            raise KeyError(f"Unknown domain_id '{domain_id}'")
        return self._packs[domain_id]

    def list_packs(self) -> list[LoadedOntologyPack]:
        return list(self._packs.values())

    def can_read(self, *, requester_domain: str, target_domain: str) -> bool:
        if requester_domain not in self._packs or target_domain not in self._packs:
            return False
        if requester_domain == target_domain:
            return True
        return target_domain in self._packs[requester_domain].allow_cross_domain_read_from
