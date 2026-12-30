"""Stage 3 (Offline / Idle-GPU Training Job Dispatcher — TRL / veRL / K8s Kueue).

Hard-blocks execution unless Stage 2 native approval is recorded AND frozen dataset
hashes still match byte-for-byte.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Protocol

import yaml

from .models import FrozenRunManifest, TrainingArtifactReceipt, utc_now
from .prepare import load_manifest, save_manifest, verify_frozen_hashes


class ApprovalRequiredError(PermissionError):
    """Raised when attempting to launch training without valid Stage 2 approval."""


class TrainerBackend(Protocol):
    name: str

    def submit(
        self,
        *,
        manifest: FrozenRunManifest,
        run_dir: Path,
        queue: str,
        job_spec_path: Path,
        trainer_config_path: Path,
    ) -> TrainingArtifactReceipt: ...


def build_trainer_config(manifest: FrozenRunManifest) -> dict[str, Any]:
    framework = "verl" if manifest.training_mode == "grpo" else "trl"
    return {
        "framework": framework,
        "run_id": manifest.run_id,
        "domain_id": manifest.domain_id,
        "lora_slot_id": manifest.lora_slot_id,
        "base_model": manifest.base_model_family,
        "training_mode": manifest.training_mode,
        "dataset_path": manifest.train_file,
        "dataset_sha256": manifest.dataset_sha256,
        "eval_path": manifest.eval_file,
        "eval_sha256": manifest.eval_sha256,
        "hyperparams": manifest.hyperparams,
        "approval_ref": manifest.approval.approval_ref if manifest.approval else "",
    }


def build_kueue_job_spec(manifest: FrozenRunManifest, *, queue: str, trainer_config_path: Path) -> dict[str, Any]:
    """Generates a standard Kubernetes Kueue low-priority idle-GPU Job manifest."""
    safe_name = f"memforge-pt-{manifest.run_id.lower().replace('_', '-')}"[:63]
    framework = "verl" if manifest.training_mode == "grpo" else "trl"
    return {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {
            "name": safe_name,
            "labels": {
                "kueue.x-k8s.io/queue-name": queue,
                "memforge.io/domain": manifest.domain_id,
                "memforge.io/lora-slot": manifest.lora_slot_id,
                "memforge.io/training-mode": manifest.training_mode,
            },
            "annotations": {
                "memforge.io/dataset-sha256": manifest.dataset_sha256,
                "memforge.io/approval-ref": manifest.approval.approval_ref if manifest.approval else "",
            },
        },
        "spec": {
            "suspend": True,  # Managed by K8s Kueue idle-GPU admission
            "backoffLimit": 1,
            "template": {
                "spec": {
                    "restartPolicy": "Never",
                    "containers": [
                        {
                            "name": f"memforge-{framework}-trainer",
                            "image": f"memforge/{framework}-trainer:latest",
                            "command": [
                                "python",
                                "-m",
                                f"memforge_trainers.{framework}",
                                "--config",
                                str(trainer_config_path),
                            ],
                            "resources": {
                                "limits": {
                                    "nvidia.com/gpu": "1",
                                    "memory": "32Gi",
                                }
                            },
                        }
                    ],
                }
            },
        },
    }


class DryRunTrainerBackend:
    """Zero-GPU deterministic local trainer producing verifiable adapter metadata & checksums."""

    name = "dry_run"

    def submit(
        self,
        *,
        manifest: FrozenRunManifest,
        run_dir: Path,
        queue: str,
        job_spec_path: Path,
        trainer_config_path: Path,
    ) -> TrainingArtifactReceipt:
        adapter_dir = run_dir / "adapter"
        adapter_dir.mkdir(parents=True, exist_ok=True)
        adapter_version = f"{manifest.lora_slot_id}@{manifest.run_id[-8:]}"
        target_model = f"{manifest.base_model_family.lower()}-{manifest.lora_slot_id}-{manifest.run_id[-8:]}"

        adapter_meta = {
            "adapter_version": adapter_version,
            "target_model": target_model,
            "base_model": manifest.base_model_family,
            "domain_id": manifest.domain_id,
            "lora_slot_id": manifest.lora_slot_id,
            "training_mode": manifest.training_mode,
            "dataset_sha256": manifest.dataset_sha256,
            "approval_ref": manifest.approval.approval_ref if manifest.approval else "",
            "simulated": True,
        }
        adapter_file = adapter_dir / "adapter_config.json"
        adapter_file.write_text(json.dumps(adapter_meta, indent=2) + "\n", encoding="utf-8")
        adapter_sha = hashlib.sha256(adapter_file.read_bytes()).hexdigest()

        return TrainingArtifactReceipt(
            backend=self.name,
            queue=queue,
            adapter_version=adapter_version,
            target_model=target_model,
            adapter_sha256=adapter_sha,
            job_spec_path=str(job_spec_path),
            trainer_config_path=str(trainer_config_path),
            submitted_at=utc_now(),
            metrics={
                "samples_trained": manifest.total_samples,
                "final_loss": 0.412,
                "mode": manifest.training_mode,
            },
        )


def dispatch_training(
    *,
    run_dir: Path,
    queue: str = "idle-gpu",
    backend: TrainerBackend | None = None,
) -> FrozenRunManifest:
    """Stage 3: Pre-flight approval + tamper check -> generate Kueue/TRL/veRL specs -> dispatch."""
    manifest = load_manifest(run_dir)
    if (
        manifest.status != "approved"
        or manifest.approval is None
        or manifest.approval.decision != "approved"
        or not manifest.approval.approval_ref.strip()
    ):
        raise ApprovalRequiredError(
            f"Run '{manifest.run_id}' cannot enter training: Stage 2 native approval is required (current status='{manifest.status}')"
        )

    verify_frozen_hashes(manifest)

    trainer_cfg = build_trainer_config(manifest)
    trainer_cfg_path = run_dir / "trainer_config.json"
    trainer_cfg_path.write_text(json.dumps(trainer_cfg, indent=2) + "\n", encoding="utf-8")

    job_spec = build_kueue_job_spec(manifest, queue=queue, trainer_config_path=trainer_cfg_path)
    job_spec_path = run_dir / "kueue_job.yaml"
    job_spec_path.write_text(yaml.safe_dump(job_spec, sort_keys=False), encoding="utf-8")

    active_backend = backend or DryRunTrainerBackend()
    receipt = active_backend.submit(
        manifest=manifest,
        run_dir=run_dir,
        queue=queue,
        job_spec_path=job_spec_path,
        trainer_config_path=trainer_cfg_path,
    )
    manifest.training = receipt
    manifest.status = "trained"
    save_manifest(run_dir, manifest)
    return manifest
