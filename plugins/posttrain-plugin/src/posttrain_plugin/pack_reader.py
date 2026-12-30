"""Declarative Domain Pack metadata reader for PostTrain Plugin.

Reads `lora_slots`, `promotion_gate`, `fallback_trigger`, `reward_signals`, and
`eval_suite` straight from `domain-packs/pack-*/pack.yaml` — zero domain hardcoding.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml


@dataclass(frozen=True)
class LoraSlotSpec:
    slot_id: str
    domain_id: str
    target_task: str
    base_model_family: str
    training_modes: tuple[str, ...]
    min_daily_calls: int
    min_stable_days: int
    min_accuracy: float
    max_negative_rate_delta: float
    fallback_window_minutes: int


@dataclass(frozen=True)
class PostTrainDomainSpec:
    domain_id: str
    name: str
    version: str
    golden_dataset_path: Path
    min_pass_rate: float
    max_security_leak_rate: float
    hard_verified_signal_ids: frozenset[str]
    lora_slots: dict[str, LoraSlotSpec]


class PostTrainPackCatalog:
    def __init__(self, domains: dict[str, PostTrainDomainSpec]) -> None:
        self._domains = domains

    @classmethod
    def load_from_repo(cls, repo_root: Path) -> PostTrainPackCatalog:
        root = repo_root.resolve()
        packs_dir = root / "domain-packs"
        if not packs_dir.is_dir():
            raise FileNotFoundError(f"domain-packs directory not found at {packs_dir}")

        domains: dict[str, PostTrainDomainSpec] = {}
        for pdir in sorted(packs_dir.glob("pack-*")):
            manifest_path = pdir / "pack.yaml"
            if not manifest_path.is_file():
                continue
            raw: dict[str, Any] = yaml.safe_load(manifest_path.read_text(encoding="utf-8"))
            domain_id = str(raw["domain_id"])

            slots: dict[str, LoraSlotSpec] = {}
            for s in raw.get("lora_slots", []):
                pg = s["promotion_gate"]
                ft = s["fallback_trigger"]
                slot = LoraSlotSpec(
                    slot_id=str(s["slot_id"]),
                    domain_id=domain_id,
                    target_task=str(s["target_task"]),
                    base_model_family=str(s["base_model_family"]),
                    training_modes=tuple(str(m) for m in s.get("training_modes", ["sft_lora"])),
                    min_daily_calls=int(pg["min_daily_calls"]),
                    min_stable_days=int(pg["min_stable_days"]),
                    min_accuracy=float(pg["min_accuracy"]),
                    max_negative_rate_delta=float(ft["max_negative_rate_delta"]),
                    fallback_window_minutes=int(ft["window_minutes"]),
                )
                slots[slot.slot_id] = slot

            hard_signals = frozenset(
                str(sig["signal_id"])
                for sig in raw.get("reward_signals", [])
                if sig.get("hard_verified", True)
            )
            eval_suite = raw["eval_suite"]
            golden_path = (root / eval_suite["golden_dataset"]).resolve()
            golden_path.relative_to(root)  # path traversal guard

            domains[domain_id] = PostTrainDomainSpec(
                domain_id=domain_id,
                name=str(raw["name"]),
                version=str(raw["version"]),
                golden_dataset_path=golden_path,
                min_pass_rate=float(eval_suite["min_pass_rate"]),
                max_security_leak_rate=float(eval_suite["max_security_leak_rate"]),
                hard_verified_signal_ids=hard_signals,
                lora_slots=slots,
            )

        if not domains:
            raise RuntimeError(f"No Domain Packs loaded from {packs_dir}")
        return cls(domains)

    def require_domain(self, domain_id: str) -> PostTrainDomainSpec:
        if domain_id not in self._domains:
            raise KeyError(f"Unknown domain_id '{domain_id}'")
        return self._domains[domain_id]

    def require_slot(self, domain_id: str, slot_id: str) -> tuple[PostTrainDomainSpec, LoraSlotSpec]:
        dom = self.require_domain(domain_id)
        if slot_id not in dom.lora_slots:
            raise KeyError(
                f"LoRA slot '{slot_id}' is not declared in domain '{domain_id}'; "
                f"available: {sorted(dom.lora_slots.keys())}"
            )
        return dom, dom.lora_slots[slot_id]
