import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Decoupled filesystem bridge for `plugins/posttrain-plugin` frozen runs (`data/posttrain/<run_id>/manifest.json`).
 * Allows `MemoryPanel` to display frozen Prepare manifests, blind-eval per-case Diffs,
 * and record hash-verified Native Approvals without tight runtime coupling to Python.
 */

export interface PanelPostTrainRunSummary {
  readonly run_id: string;
  readonly domain_id: string;
  readonly lora_slot_id: string;
  readonly base_model_family: string;
  readonly training_mode: string;
  readonly status: string;
  readonly dataset_sha256: string;
  readonly eval_sha256: string;
  readonly total_samples: number;
  readonly positive_samples: number;
  readonly negative_samples: number;
  readonly dropped_time_travel_leaks: number;
  readonly approval: {
    readonly decision: string;
    readonly approval_ref: string;
    readonly approver: string;
    readonly decided_at: string;
  } | null;
  readonly blind_eval: {
    readonly eval_run_id: string;
    readonly passed: boolean;
    readonly pass_rate: number;
    readonly baseline_pass_rate: number;
    readonly security_leak_rate: number;
    readonly improved_count: number;
    readonly regressed_count: number;
    readonly summary: string;
  } | null;
  readonly case_diffs: readonly Record<string, unknown>[];
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function safeRunDir(posttrainDir: string, runId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) {
    throw new Error(`Invalid run_id: ${JSON.stringify(runId)}`);
  }
  const base = path.resolve(posttrainDir);
  const resolved = path.resolve(base, runId);
  const rel = path.relative(base, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Run path escapes posttrain directory: ${runId}`);
  }
  return resolved;
}

export function listPostTrainRuns(posttrainDir: string | undefined): readonly PanelPostTrainRunSummary[] {
  if (!posttrainDir || !existsSync(posttrainDir)) return [];
  const base = path.resolve(posttrainDir);
  const entries = readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .sort((a, b) => b.name.localeCompare(a.name));

  const runs: PanelPostTrainRunSummary[] = [];
  for (const entry of entries) {
    const manifestPath = path.join(base, entry.name, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const m = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      const blindJsonPath = path.join(base, entry.name, "blind_eval_report.json");
      let caseDiffs: Record<string, unknown>[] = [];
      if (existsSync(blindJsonPath)) {
        const rep = JSON.parse(readFileSync(blindJsonPath, "utf8")) as Record<string, unknown>;
        if (Array.isArray(rep.case_diffs)) {
          caseDiffs = rep.case_diffs as Record<string, unknown>[];
        }
      }
      runs.push({
        run_id: String(m.run_id ?? entry.name),
        domain_id: String(m.domain_id ?? ""),
        lora_slot_id: String(m.lora_slot_id ?? ""),
        base_model_family: String(m.base_model_family ?? ""),
        training_mode: String(m.training_mode ?? ""),
        status: String(m.status ?? "unknown"),
        dataset_sha256: String(m.dataset_sha256 ?? ""),
        eval_sha256: String(m.eval_sha256 ?? ""),
        total_samples: Number(m.total_samples ?? 0),
        positive_samples: Number(m.positive_samples ?? 0),
        negative_samples: Number(m.negative_samples ?? 0),
        dropped_time_travel_leaks: Number(m.dropped_time_travel_leaks ?? 0),
        approval: (m.approval as PanelPostTrainRunSummary["approval"]) ?? null,
        blind_eval: (m.blind_eval as PanelPostTrainRunSummary["blind_eval"]) ?? null,
        case_diffs: caseDiffs,
      });
    } catch {
      // Skip unreadable/partial directories safely
    }
  }
  return runs;
}

export function decidePostTrainRunApproval(input: {
  readonly posttrainDir: string;
  readonly runId: string;
  readonly approver: string;
  readonly approvalRef: string;
  readonly decision: "approved" | "rejected";
  readonly reason?: string;
}): PanelPostTrainRunSummary {
  const approver = input.approver.trim();
  const approvalRef = input.approvalRef.trim();
  if (!approver) throw new Error("approver is required");
  if (input.decision === "approved" && !approvalRef) {
    throw new Error("approval_ref is required when approving a run");
  }

  const runDir = safeRunDir(input.posttrainDir, input.runId);
  const manifestPath = path.join(runDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Frozen run manifest not found for '${input.runId}'`);
  }

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  const trainFile = String(manifest.train_file ?? path.join(runDir, "train.jsonl"));
  const evalFile = String(manifest.eval_file ?? path.join(runDir, "eval.jsonl"));

  const actualDatasetSha = sha256File(trainFile);
  if (actualDatasetSha !== manifest.dataset_sha256) {
    throw new Error(
      `Frozen dataset tampered for '${input.runId}': expected ${String(manifest.dataset_sha256)}, actual ${actualDatasetSha}`,
    );
  }
  const actualEvalSha = sha256File(evalFile);
  if (actualEvalSha !== manifest.eval_sha256) {
    throw new Error(
      `Frozen eval dataset tampered for '${input.runId}': expected ${String(manifest.eval_sha256)}, actual ${actualEvalSha}`,
    );
  }

  const decidedAt = new Date().toISOString();
  manifest.approval = {
    decision: input.decision,
    approval_ref: approvalRef,
    approver,
    decided_at: decidedAt,
    reason: input.reason?.trim() ?? "",
    verified_dataset_sha256: actualDatasetSha,
    verified_eval_sha256: actualEvalSha,
  };
  manifest.status = input.decision;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const updated = listPostTrainRuns(input.posttrainDir).find((r) => r.run_id === input.runId);
  if (!updated) throw new Error(`Failed to reload approved manifest '${input.runId}'`);
  return updated;
}
