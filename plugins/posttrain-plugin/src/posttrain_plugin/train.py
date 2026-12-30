"""Stage 3 (Offline / Idle-GPU Training Job Dispatcher).

Supports 4 pluggable `TrainerBackend` engines behind one immutable approval + hash gate:
- `dry_run`       — zero-GPU deterministic artifact receipt for CI & local smoke tests
- `ms_swift`      — ModelScope ms-swift (`swift sft` / `swift rlhf --rlhf_type dpo|grpo`)
- `llama_factory` — LLaMA-Factory (`llamafactory-cli train llamafactory_train.yaml`)
- `unsloth`       — Unsloth (`FastLanguageModel` + PEFT LoRA + TRL SFT/DPO/GRPO)

Each real GPU backend supports 3 execution topologies:
- `local_gpu` — executes directly on the local CUDA host and hashes real `.safetensors`
- `ssh_gpu`   — dispatches over native `ssh`/`scp` using a `~/.ssh/config` host alias
                (`-o BatchMode=yes`, zero embedded credentials), runs training on the remote
                GPU box, and pulls back the trained PEFT `adapter/` artifacts
- `kueue`     — emits a Kubernetes Kueue idle-GPU `Job` YAML (optionally `kubectl apply`)

Hard-blocks execution unless Stage 2 native approval is recorded AND frozen dataset
hashes still match byte-for-byte. Strictly domain-agnostic (zero domain hardcoding).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Literal, Protocol

import yaml

from .models import FrozenRunManifest, TrainingArtifactReceipt, utc_now
from .prepare import load_manifest, save_manifest, verify_frozen_hashes

TrainerEngineName = Literal["dry_run", "ms_swift", "llama_factory", "unsloth"]
ExecutionMode = Literal["local_gpu", "ssh_gpu", "kueue"]

CommandRunner = Callable[[list[str], Path | None], subprocess.CompletedProcess[str]]

_DEFAULT_BASE_MODEL_MAP: dict[str, str] = {
    "Qwen3-8B": "Qwen/Qwen3-8B",
    "Qwen3-4B": "Qwen/Qwen3-4B",
    "Qwen3-1.7B": "Qwen/Qwen3-1.7B",
    "Qwen3-0.6B": "Qwen/Qwen3-0.6B",
    "hs-decide-1-flash-0.8B": "hs-decide/hs-decide-1-flash",
}


class ApprovalRequiredError(PermissionError):
    """Raised when attempting to launch training without valid Stage 2 approval."""


class TrainerExecutionError(RuntimeError):
    """Raised when a local GPU, SSH GPU, or Kueue training dispatch command fails."""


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


def _default_command_runner(cmd: list[str], cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        cwd=str(cwd) if cwd is not None else None,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )


def _validate_ssh_host_alias(alias: str) -> str:
    cleaned = alias.strip()
    if not cleaned or not re.fullmatch(r"[A-Za-z0-9._-]+", cleaned):
        raise ValueError(
            f"Invalid SSH host alias {alias!r}: use a clean ~/.ssh/config alias (alphanumeric, '.', '_', '-')"
        )
    return cleaned


def resolve_base_model_path(base_model_family: str, override: str | None = None) -> str:
    """Resolves a declarative `base_model_family` to a HF/ModelScope repo ID or local path."""
    if override and override.strip():
        return override.strip()
    env_override = os.environ.get("MEMFORGE_BASE_MODEL_PATH", "").strip()
    if env_override:
        return env_override
    raw_map = os.environ.get("MEMFORGE_BASE_MODEL_MAP_JSON", "").strip()
    if raw_map:
        try:
            parsed = json.loads(raw_map)
            if isinstance(parsed, dict) and base_model_family in parsed:
                return str(parsed[base_model_family])
        except json.JSONDecodeError:
            pass
    return _DEFAULT_BASE_MODEL_MAP.get(base_model_family, base_model_family)


def compute_adapter_dir_sha256(adapter_dir: Path) -> str:
    """Computes a deterministic SHA-256 over real PEFT adapter files (`.safetensors` + `adapter_config.json`)."""
    h = hashlib.sha256()
    candidate_names = ("adapter_config.json", "adapter_model.safetensors", "adapter_model.bin")
    hashed_any = False
    for name in candidate_names:
        p = adapter_dir / name
        if p.is_file():
            h.update(name.encode("utf-8"))
            with p.open("rb") as f:
                for chunk in iter(lambda: f.read(1024 * 1024), b""):
                    h.update(chunk)
            hashed_any = True
    if not hashed_any:
        raise FileNotFoundError(
            f"No PEFT adapter files found under {adapter_dir} (expected adapter_config.json / adapter_model.safetensors)"
        )
    return h.hexdigest()


def _load_frozen_samples(train_file: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for line in train_file.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if stripped:
            rows.append(json.loads(stripped))
    return rows


def _sample_to_user_assistant(sample: dict[str, Any]) -> tuple[str, str]:
    """Normalizes SFT / SFT-decision / GRPO frozen samples into `(user_text, assistant_text)`."""
    if isinstance(sample.get("messages"), list):
        msgs = sample["messages"]
        user = next((str(m.get("content", "")) for m in msgs if m.get("role") == "user"), "")
        asst = next((str(m.get("content", "")) for m in msgs if m.get("role") == "assistant"), "")
        return user, asst
    if sample.get("format") == "sft_decision":
        instr = str(sample.get("instruction", ""))
        inp = sample.get("input", {})
        user = f"{instr}\n\n{json.dumps(inp, ensure_ascii=False)}"
        return user, str(sample.get("output", ""))
    if sample.get("format") == "grpo_decision":
        state = str(sample.get("state", ""))
        criteria = str(sample.get("criteria_json", "{}"))
        user = f"State:\n{state}\n\nCriteria:\n{criteria}"
        target = str(sample.get("correction_label") or sample.get("chosen_label") or "")
        return user, target
    prompt = str(sample.get("prompt", ""))
    resp = str(sample.get("chosen") or sample.get("response") or "")
    return prompt, resp


def export_ms_swift_dataset(manifest: FrozenRunManifest, run_dir: Path) -> Path:
    """Converts frozen `train.jsonl` into ms-swift JSONL format (SFT / DPO / GRPO)."""
    samples = _load_frozen_samples(Path(manifest.train_file))
    out_path = run_dir / "train_ms_swift.jsonl"
    lines: list[str] = []
    for s in samples:
        if manifest.training_mode == "dpo":
            prompt = str(s.get("prompt", ""))
            chosen = str(s.get("chosen", ""))
            rejected = str(s.get("rejected", ""))
            lines.append(
                json.dumps(
                    {
                        "messages": [
                            {"role": "user", "content": prompt},
                            {"role": "assistant", "content": chosen},
                        ],
                        "rejected_response": rejected,
                    },
                    ensure_ascii=False,
                )
            )
        elif manifest.training_mode == "grpo":
            user, solution = _sample_to_user_assistant(s)
            lines.append(
                json.dumps(
                    {
                        "messages": [{"role": "user", "content": user}],
                        "solution": solution,
                        "reward": float(s.get("reward", 0.0)),
                    },
                    ensure_ascii=False,
                )
            )
        else:
            user, asst = _sample_to_user_assistant(s)
            lines.append(
                json.dumps(
                    {
                        "messages": [
                            {"role": "user", "content": user},
                            {"role": "assistant", "content": asst},
                        ]
                    },
                    ensure_ascii=False,
                )
            )
    out_path.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
    return out_path


def export_llama_factory_dataset(manifest: FrozenRunManifest, run_dir: Path) -> tuple[Path, Path]:
    """Converts frozen `train.jsonl` into LLaMA-Factory ShareGPT JSONL + `dataset_info.json`."""
    samples = _load_frozen_samples(Path(manifest.train_file))
    dataset_name = f"memforge_{manifest.lora_slot_id}_{manifest.training_mode}"
    data_file = run_dir / "train_llamafactory.jsonl"
    lines: list[str] = []

    if manifest.training_mode == "dpo":
        for s in samples:
            lines.append(
                json.dumps(
                    {
                        "conversations": [{"from": "human", "value": str(s.get("prompt", ""))}],
                        "chosen": {"from": "gpt", "value": str(s.get("chosen", ""))},
                        "rejected": {"from": "gpt", "value": str(s.get("rejected", ""))},
                    },
                    ensure_ascii=False,
                )
            )
        info = {
            dataset_name: {
                "file_name": data_file.name,
                "formatting": "sharegpt",
                "ranking": True,
                "columns": {"messages": "conversations", "chosen": "chosen", "rejected": "rejected"},
            }
        }
    else:
        for s in samples:
            user, asst = _sample_to_user_assistant(s)
            lines.append(
                json.dumps(
                    {
                        "conversations": [
                            {"from": "human", "value": user},
                            {"from": "gpt", "value": asst},
                        ]
                    },
                    ensure_ascii=False,
                )
            )
        info = {
            dataset_name: {
                "file_name": data_file.name,
                "formatting": "sharegpt",
                "columns": {"messages": "conversations"},
            }
        }

    data_file.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
    info_path = run_dir / "dataset_info.json"
    info_path.write_text(json.dumps(info, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return data_file, info_path


def _extract_hparams(manifest: FrozenRunManifest) -> dict[str, Any]:
    hp = manifest.hyperparams or {}
    return {
        "lora_r": int(hp.get("lora_r", 16)),
        "lora_alpha": int(hp.get("lora_alpha", 32)),
        "lora_dropout": float(hp.get("lora_dropout", 0.05)),
        "learning_rate": float(hp.get("learning_rate", 5e-5 if manifest.training_mode == "dpo" else 2e-4)),
        "num_train_epochs": int(hp.get("num_train_epochs", 3)),
        "per_device_train_batch_size": int(hp.get("per_device_train_batch_size", 2)),
        "gradient_accumulation_steps": int(hp.get("gradient_accumulation_steps", 8)),
        "max_length": int(hp.get("max_length", 2048)),
    }


def build_trainer_config(
    manifest: FrozenRunManifest,
    *,
    engine: TrainerEngineName = "dry_run",
    base_model_path: str | None = None,
) -> dict[str, Any]:
    framework = "verl" if (engine == "dry_run" and manifest.training_mode == "grpo") else (
        "trl" if engine == "dry_run" else engine
    )
    return {
        "framework": framework,
        "engine": engine,
        "run_id": manifest.run_id,
        "domain_id": manifest.domain_id,
        "lora_slot_id": manifest.lora_slot_id,
        "base_model": resolve_base_model_path(manifest.base_model_family, override=base_model_path),
        "base_model_family": manifest.base_model_family,
        "training_mode": manifest.training_mode,
        "dataset_path": manifest.train_file,
        "dataset_sha256": manifest.dataset_sha256,
        "eval_path": manifest.eval_file,
        "eval_sha256": manifest.eval_sha256,
        "hyperparams": _extract_hparams(manifest),
        "approval_ref": manifest.approval.approval_ref if manifest.approval else "",
    }


def build_kueue_job_spec(
    manifest: FrozenRunManifest,
    *,
    queue: str,
    trainer_config_path: Path,
    engine: TrainerEngineName = "dry_run",
    entry_script_name: str | None = None,
) -> dict[str, Any]:
    """Generates a standard Kubernetes Kueue low-priority idle-GPU Job manifest."""
    safe_name = f"memforge-pt-{manifest.run_id.lower().replace('_', '-')}"[:63]
    framework = "verl" if (engine == "dry_run" and manifest.training_mode == "grpo") else (
        "trl" if engine == "dry_run" else engine.replace("_", "-")
    )
    command = (
        ["bash", str(trainer_config_path.parent / entry_script_name)]
        if entry_script_name
        else ["python", "-m", f"memforge_trainers.{framework}", "--config", str(trainer_config_path)]
    )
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
                "memforge.io/trainer-engine": engine,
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
                            "command": command,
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


def _adapter_identity(manifest: FrozenRunManifest) -> tuple[str, str]:
    suffix = manifest.run_id[-8:]
    adapter_version = f"{manifest.lora_slot_id}@{suffix}"
    target_model = f"{manifest.base_model_family.lower()}-{manifest.lora_slot_id}-{suffix}"
    return adapter_version, target_model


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
        adapter_version, target_model = _adapter_identity(manifest)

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
            execution_mode="dry_run",
            adapter_version=adapter_version,
            target_model=target_model,
            adapter_path=str(adapter_dir),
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


@dataclass
class GpuDispatchOptions:
    execution_mode: ExecutionMode = "local_gpu"
    base_model_path: str | None = None
    ssh_host: str = ""
    remote_work_dir: str = "~/memforge-train"
    submit_kueue: bool = False
    command_runner: CommandRunner = _default_command_runner


class _BaseGpuTrainerBackend:
    """Shared local_gpu / ssh_gpu / kueue execution harness for real PEFT LoRA engines."""

    name: str = "base_gpu"

    def __init__(self, options: GpuDispatchOptions | None = None) -> None:
        self.opts = options or GpuDispatchOptions()

    def _prepare_engine_bundle(
        self,
        *,
        manifest: FrozenRunManifest,
        run_dir: Path,
        base_model: str,
        output_dir_expr: str,
    ) -> tuple[list[Path], Path, str]:
        """Returns `(files_to_upload, entry_script_path, entry_script_name)`."""
        raise NotImplementedError

    def _run_checked(self, cmd: list[str], *, cwd: Path | None = None, step: str) -> subprocess.CompletedProcess[str]:
        res = self.opts.command_runner(cmd, cwd)
        if res.returncode != 0:
            err_tail = (res.stderr or res.stdout or "").strip()[-500:]
            raise TrainerExecutionError(f"[{self.name}:{step}] command failed (rc={res.returncode}): {err_tail}")
        return res

    def submit(
        self,
        *,
        manifest: FrozenRunManifest,
        run_dir: Path,
        queue: str,
        job_spec_path: Path,
        trainer_config_path: Path,
    ) -> TrainingArtifactReceipt:
        adapter_version, target_model = _adapter_identity(manifest)
        base_model = resolve_base_model_path(manifest.base_model_family, override=self.opts.base_model_path)
        local_adapter_dir = run_dir / "adapter"
        local_adapter_dir.mkdir(parents=True, exist_ok=True)

        mode = self.opts.execution_mode
        if mode == "ssh_gpu":
            alias = _validate_ssh_host_alias(self.opts.ssh_host or os.environ.get("MEMFORGE_GPU_SSH_HOST", ""))
            remote_base = (self.opts.remote_work_dir or os.environ.get("MEMFORGE_GPU_REMOTE_DIR", "~/memforge-train")).rstrip("/")
            remote_run_dir = f"{remote_base}/{manifest.run_id}"
            upload_files, entry_script, script_name = self._prepare_engine_bundle(
                manifest=manifest,
                run_dir=run_dir,
                base_model=base_model,
                output_dir_expr="./adapter",
            )

            # 1. Create remote run directory & upload frozen dataset + trainer scripts via native ssh/scp
            self._run_checked(
                ["ssh", "-o", "BatchMode=yes", alias, f"mkdir -p {shlex.quote(remote_run_dir)}/adapter"],
                step="ssh_mkdir",
            )
            for fpath in upload_files:
                self._run_checked(
                    ["scp", "-o", "BatchMode=yes", str(fpath), f"{alias}:{remote_run_dir}/{fpath.name}"],
                    step=f"scp_upload:{fpath.name}",
                )

            # 2. Run real GPU training remotely inside `remote_run_dir`
            remote_cmd = f"cd {shlex.quote(remote_run_dir)} && chmod +x {shlex.quote(script_name)} && bash {shlex.quote(script_name)}"
            self._run_checked(["ssh", "-o", "BatchMode=yes", alias, remote_cmd], step="ssh_train")

            # 3. Pull back trained PEFT adapter directory (`adapter_config.json` + `adapter_model.safetensors`)
            self._run_checked(
                ["scp", "-o", "BatchMode=yes", "-r", f"{alias}:{remote_run_dir}/adapter/.", str(local_adapter_dir)],
                step="scp_download_adapter",
            )
            adapter_sha = compute_adapter_dir_sha256(local_adapter_dir)
            metrics = self._read_optional_metrics(local_adapter_dir, manifest)

            return TrainingArtifactReceipt(
                backend=self.name,
                queue=queue,
                execution_mode="ssh_gpu",
                adapter_version=adapter_version,
                target_model=target_model,
                adapter_path=str(local_adapter_dir),
                adapter_sha256=adapter_sha,
                job_spec_path=str(job_spec_path),
                trainer_config_path=str(trainer_config_path),
                remote_host=alias,
                submitted_at=utc_now(),
                metrics=metrics,
            )

        if mode == "kueue":
            _, entry_script, script_name = self._prepare_engine_bundle(
                manifest=manifest,
                run_dir=run_dir,
                base_model=base_model,
                output_dir_expr="./adapter",
            )
            # Rewrite Kueue Job spec targeting the engine's generated entrypoint script
            kueue_spec = build_kueue_job_spec(
                manifest,
                queue=queue,
                trainer_config_path=trainer_config_path,
                engine=self.name,  # type: ignore[arg-type]
                entry_script_name=script_name,
            )
            job_spec_path.write_text(yaml.safe_dump(kueue_spec, sort_keys=False), encoding="utf-8")
            submitted_k8s = False
            if self.opts.submit_kueue:
                self._run_checked(["kubectl", "apply", "-f", str(job_spec_path)], step="kubectl_apply")
                submitted_k8s = True
            spec_sha = hashlib.sha256(job_spec_path.read_bytes()).hexdigest()
            return TrainingArtifactReceipt(
                backend=self.name,
                queue=queue,
                execution_mode="kueue",
                adapter_version=adapter_version,
                target_model=target_model,
                adapter_path=str(local_adapter_dir),
                adapter_sha256=spec_sha,
                job_spec_path=str(job_spec_path),
                trainer_config_path=str(trainer_config_path),
                submitted_at=utc_now(),
                metrics={
                    "samples_trained": manifest.total_samples,
                    "mode": manifest.training_mode,
                    "kueue_submitted": submitted_k8s,
                    "entry_script": str(entry_script),
                },
            )

        # Default: `local_gpu`
        _, entry_script, _ = self._prepare_engine_bundle(
            manifest=manifest,
            run_dir=run_dir,
            base_model=base_model,
            output_dir_expr=str(local_adapter_dir),
        )
        self._run_checked(["bash", str(entry_script)], cwd=run_dir, step="local_gpu_train")
        adapter_sha = compute_adapter_dir_sha256(local_adapter_dir)
        metrics = self._read_optional_metrics(local_adapter_dir, manifest)

        return TrainingArtifactReceipt(
            backend=self.name,
            queue=queue,
            execution_mode="local_gpu",
            adapter_version=adapter_version,
            target_model=target_model,
            adapter_path=str(local_adapter_dir),
            adapter_sha256=adapter_sha,
            job_spec_path=str(job_spec_path),
            trainer_config_path=str(trainer_config_path),
            submitted_at=utc_now(),
            metrics=metrics,
        )

    @staticmethod
    def _read_optional_metrics(adapter_dir: Path, manifest: FrozenRunManifest) -> dict[str, Any]:
        for name in ("trainer_state.json", "train_results.json", "train_metrics.json"):
            p = adapter_dir / name
            if p.is_file():
                try:
                    data = json.loads(p.read_text(encoding="utf-8"))
                    if isinstance(data, dict):
                        return {"samples_trained": manifest.total_samples, "mode": manifest.training_mode, **data}
                except json.JSONDecodeError:
                    pass
        return {"samples_trained": manifest.total_samples, "mode": manifest.training_mode}


class MsSwiftTrainerBackend(_BaseGpuTrainerBackend):
    """Real ModelScope `ms-swift` LoRA backend supporting SFT, DPO, and GRPO."""

    name = "ms_swift"

    def _prepare_engine_bundle(
        self,
        *,
        manifest: FrozenRunManifest,
        run_dir: Path,
        base_model: str,
        output_dir_expr: str,
    ) -> tuple[list[Path], Path, str]:
        data_path = export_ms_swift_dataset(manifest, run_dir)
        hp = _extract_hparams(manifest)
        script_name = "run_ms_swift.sh"
        script_path = run_dir / script_name

        if manifest.training_mode == "sft_lora":
            cmd_head = "swift sft"
            mode_flags = ""
        elif manifest.training_mode == "dpo":
            cmd_head = "swift rlhf"
            mode_flags = "  --rlhf_type dpo \\\n"
        else:
            cmd_head = "swift rlhf"
            mode_flags = "  --rlhf_type grpo \\\n"

        script = (
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            f"OUT_DIR={shlex.quote(output_dir_expr)}\n"
            "RAW_OUT=\"${OUT_DIR}_raw\"\n"
            f"{cmd_head} \\\n"
            f"{mode_flags}"
            f"  --model {shlex.quote(base_model)} \\\n"
            "  --train_type lora \\\n"
            f"  --dataset {shlex.quote(data_path.name)} \\\n"
            f"  --lora_rank {hp['lora_r']} \\\n"
            f"  --lora_alpha {hp['lora_alpha']} \\\n"
            "  --target_modules all-linear \\\n"
            f"  --learning_rate {hp['learning_rate']} \\\n"
            f"  --num_train_epochs {hp['num_train_epochs']} \\\n"
            f"  --per_device_train_batch_size {hp['per_device_train_batch_size']} \\\n"
            f"  --gradient_accumulation_steps {hp['gradient_accumulation_steps']} \\\n"
            f"  --max_length {hp['max_length']} \\\n"
            "  --torch_dtype bfloat16 \\\n"
            "  --save_only_model true \\\n"
            "  --output_dir \"$RAW_OUT\"\n"
            "# Promote latest checkpoint adapter_config.json + adapter_model.safetensors into ./adapter\n"
            "LAST_CKPT=$(find \"$RAW_OUT\" -name 'adapter_config.json' -printf '%h\\n' | sort | tail -n 1)\n"
            "mkdir -p \"$OUT_DIR\"\n"
            "cp -f \"$LAST_CKPT\"/adapter_* \"$OUT_DIR\"/ 2>/dev/null || cp -rf \"$LAST_CKPT\"/* \"$OUT_DIR\"/\n"
        )
        script_path.write_text(script, encoding="utf-8", newline="\n")
        return [data_path, script_path], script_path, script_name


class LlamaFactoryTrainerBackend(_BaseGpuTrainerBackend):
    """Real `LLaMA-Factory` LoRA backend supporting SFT and DPO via `llamafactory-cli train`."""

    name = "llama_factory"

    def _prepare_engine_bundle(
        self,
        *,
        manifest: FrozenRunManifest,
        run_dir: Path,
        base_model: str,
        output_dir_expr: str,
    ) -> tuple[list[Path], Path, str]:
        if manifest.training_mode == "grpo":
            raise ValueError("LLaMA-Factory backend supports 'sft_lora' and 'dpo'; use 'ms_swift' or 'unsloth' for 'grpo'")
        data_path, info_path = export_llama_factory_dataset(manifest, run_dir)
        hp = _extract_hparams(manifest)
        dataset_name = f"memforge_{manifest.lora_slot_id}_{manifest.training_mode}"

        lf_yaml: dict[str, Any] = {
            "model_name_or_path": base_model,
            "stage": "dpo" if manifest.training_mode == "dpo" else "sft",
            "do_train": True,
            "finetuning_type": "lora",
            "lora_rank": hp["lora_r"],
            "lora_alpha": hp["lora_alpha"],
            "lora_dropout": hp["lora_dropout"],
            "lora_target": "all",
            "dataset_dir": ".",
            "dataset": dataset_name,
            "template": "qwen" if "qwen" in base_model.lower() else "default",
            "cutoff_len": hp["max_length"],
            "overwrite_output_dir": True,
            "output_dir": output_dir_expr,
            "per_device_train_batch_size": hp["per_device_train_batch_size"],
            "gradient_accumulation_steps": hp["gradient_accumulation_steps"],
            "learning_rate": hp["learning_rate"],
            "num_train_epochs": float(hp["num_train_epochs"]),
            "bf16": True,
            "save_only_model": True,
            "logging_steps": 5,
        }
        if manifest.training_mode == "dpo":
            lf_yaml["pref_beta"] = 0.1
            lf_yaml["pref_loss"] = "sigmoid"

        yaml_path = run_dir / "llamafactory_train.yaml"
        yaml_path.write_text(yaml.safe_dump(lf_yaml, sort_keys=False), encoding="utf-8", newline="\n")

        script_name = "run_llamafactory.sh"
        script_path = run_dir / script_name
        script_path.write_text(
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            "llamafactory-cli train llamafactory_train.yaml\n",
            encoding="utf-8",
            newline="\n",
        )
        return [data_path, info_path, yaml_path, script_path], script_path, script_name


class UnslothTrainerBackend(_BaseGpuTrainerBackend):
    """Real `Unsloth` + PEFT LoRA + TRL (`SFTTrainer` / `DPOTrainer` / `GRPOTrainer`) backend."""

    name = "unsloth"

    def _prepare_engine_bundle(
        self,
        *,
        manifest: FrozenRunManifest,
        run_dir: Path,
        base_model: str,
        output_dir_expr: str,
    ) -> tuple[list[Path], Path, str]:
        data_path = export_ms_swift_dataset(manifest, run_dir)
        hp = _extract_hparams(manifest)

        py_script = run_dir / "unsloth_train.py"
        py_code = f'''"""Auto-generated MemForge Unsloth LoRA Trainer ({manifest.run_id})."""
from __future__ import annotations

import json
from pathlib import Path
from datasets import load_dataset
from unsloth import FastLanguageModel

MODEL_NAME = {base_model!r}
DATA_FILE = {data_path.name!r}
OUT_DIR = {output_dir_expr!r}
MODE = {manifest.training_mode!r}

model, tokenizer = FastLanguageModel.from_pretrained(
    model_name=MODEL_NAME,
    max_seq_length={hp["max_length"]},
    dtype=None,
    load_in_4bit=True,
)
model = FastLanguageModel.get_peft_model(
    model,
    r={hp["lora_r"]},
    lora_alpha={hp["lora_alpha"]},
    lora_dropout={hp["lora_dropout"]},
    target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
    bias="none",
    use_gradient_checkpointing="unsloth",
)

ds = load_dataset("json", data_files=DATA_FILE, split="train")

if MODE == "dpo":
    from trl import DPOConfig, DPOTrainer
    def to_dpo(ex):
        msgs = ex["messages"]
        prompt = tokenizer.apply_chat_template([msgs[0]], tokenize=False, add_generation_prompt=True)
        return {{"prompt": prompt, "chosen": msgs[1]["content"], "rejected": ex["rejected_response"]}}
    dpo_ds = ds.map(to_dpo)
    trainer = DPOTrainer(
        model=model,
        ref_model=None,
        processing_class=tokenizer,
        train_dataset=dpo_ds,
        args=DPOConfig(
            output_dir=OUT_DIR,
            per_device_train_batch_size={hp["per_device_train_batch_size"]},
            gradient_accumulation_steps={hp["gradient_accumulation_steps"]},
            learning_rate={hp["learning_rate"]},
            num_train_epochs={hp["num_train_epochs"]},
            bf16=True,
            logging_steps=5,
            beta=0.1,
        ),
    )
elif MODE == "grpo":
    from trl import GRPOConfig, GRPOTrainer
    def to_grpo(ex):
        prompt = tokenizer.apply_chat_template(ex["messages"], tokenize=False, add_generation_prompt=True)
        return {{"prompt": prompt, "solution": ex.get("solution", "")}}
    def exact_match_reward(completions, solution, **kwargs):
        return [1.0 if str(s).strip() in str(c) else -0.5 for c, s in zip(completions, solution)]
    grpo_ds = ds.map(to_grpo)
    trainer = GRPOTrainer(
        model=model,
        processing_class=tokenizer,
        reward_funcs=[exact_match_reward],
        train_dataset=grpo_ds,
        args=GRPOConfig(
            output_dir=OUT_DIR,
            per_device_train_batch_size={hp["per_device_train_batch_size"]},
            gradient_accumulation_steps={hp["gradient_accumulation_steps"]},
            learning_rate={hp["learning_rate"]},
            num_train_epochs={hp["num_train_epochs"]},
            bf16=True,
            logging_steps=5,
        ),
    )
else:
    from trl import SFTConfig, SFTTrainer
    def to_text(ex):
        return {{"text": tokenizer.apply_chat_template(ex["messages"], tokenize=False)}}
    sft_ds = ds.map(to_text)
    trainer = SFTTrainer(
        model=model,
        processing_class=tokenizer,
        train_dataset=sft_ds,
        args=SFTConfig(
            output_dir=OUT_DIR,
            dataset_text_field="text",
            max_length={hp["max_length"]},
            per_device_train_batch_size={hp["per_device_train_batch_size"]},
            gradient_accumulation_steps={hp["gradient_accumulation_steps"]},
            learning_rate={hp["learning_rate"]},
            num_train_epochs={hp["num_train_epochs"]},
            bf16=True,
            logging_steps=5,
        ),
    )

result = trainer.train()
Path(OUT_DIR).mkdir(parents=True, exist_ok=True)
model.save_pretrained(OUT_DIR)
tokenizer.save_pretrained(OUT_DIR)
(Path(OUT_DIR) / "train_metrics.json").write_text(
    json.dumps({{"final_loss": float(result.training_loss)}}, indent=2) + "\\n",
    encoding="utf-8",
)
'''
        py_script.write_text(py_code, encoding="utf-8", newline="\n")

        script_name = "run_unsloth.sh"
        script_path = run_dir / script_name
        script_path.write_text(
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            "python3 unsloth_train.py\n",
            encoding="utf-8",
            newline="\n",
        )
        return [data_path, py_script, script_path], script_path, script_name


def create_trainer_backend(
    engine: TrainerEngineName = "dry_run",
    *,
    execution_mode: ExecutionMode = "local_gpu",
    base_model_path: str | None = None,
    ssh_host: str = "",
    remote_work_dir: str = "~/memforge-train",
    submit_kueue: bool = False,
    command_runner: CommandRunner = _default_command_runner,
) -> TrainerBackend:
    if engine == "dry_run":
        return DryRunTrainerBackend()
    opts = GpuDispatchOptions(
        execution_mode=execution_mode,
        base_model_path=base_model_path,
        ssh_host=ssh_host,
        remote_work_dir=remote_work_dir,
        submit_kueue=submit_kueue,
        command_runner=command_runner,
    )
    if engine == "ms_swift":
        return MsSwiftTrainerBackend(opts)
    if engine == "llama_factory":
        return LlamaFactoryTrainerBackend(opts)
    if engine == "unsloth":
        return UnslothTrainerBackend(opts)
    raise ValueError(f"Unsupported trainer engine: {engine!r}")


def dispatch_training(
    *,
    run_dir: Path,
    queue: str = "idle-gpu",
    backend: TrainerBackend | None = None,
    engine: TrainerEngineName = "dry_run",
    execution_mode: ExecutionMode = "local_gpu",
    base_model_path: str | None = None,
    ssh_host: str = "",
    remote_work_dir: str = "~/memforge-train",
    submit_kueue: bool = False,
    command_runner: CommandRunner = _default_command_runner,
) -> FrozenRunManifest:
    """Stage 3: Pre-flight approval + tamper check -> generate configs/Kueue specs -> dispatch."""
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

    active_backend = backend or create_trainer_backend(
        engine,
        execution_mode=execution_mode,
        base_model_path=base_model_path,
        ssh_host=ssh_host,
        remote_work_dir=remote_work_dir,
        submit_kueue=submit_kueue,
        command_runner=command_runner,
    )
    active_engine: TrainerEngineName = (
        active_backend.name if active_backend.name in ("dry_run", "ms_swift", "llama_factory", "unsloth") else "dry_run"
    )  # type: ignore[assignment]

    trainer_cfg = build_trainer_config(manifest, engine=active_engine, base_model_path=base_model_path)
    trainer_cfg_path = run_dir / "trainer_config.json"
    trainer_cfg_path.write_text(json.dumps(trainer_cfg, indent=2) + "\n", encoding="utf-8")

    job_spec = build_kueue_job_spec(
        manifest,
        queue=queue,
        trainer_config_path=trainer_cfg_path,
        engine=active_engine,
    )
    job_spec_path = run_dir / "kueue_job.yaml"
    job_spec_path.write_text(yaml.safe_dump(job_spec, sort_keys=False), encoding="utf-8")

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
