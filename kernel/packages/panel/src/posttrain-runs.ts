import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Decoupled filesystem bridge for `plugins/posttrain-plugin` frozen runs (`data/posttrain/<run_id>/manifest.json`)
 * and harvested Golden Eval candidates (`data/posttrain/_golden_candidates/<domain_id>.json`).
 * Allows `MemoryPanel` to display frozen Prepare manifests, rich blind-eval per-case Diffs,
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
    readonly eval_mode?: string;
    readonly clone_copy_ms?: number | null;
    readonly passed: boolean;
    readonly pass_rate: number;
    readonly baseline_pass_rate: number;
    readonly security_leak_rate: number;
    readonly improved_count: number;
    readonly regressed_count: number;
    readonly category_pass_rates?: Readonly<Record<string, number>>;
    readonly summary: string;
  } | null;
  readonly case_diffs: readonly Record<string, unknown>[];
}

export interface PanelGoldenCandidate {
  readonly candidate_id: string;
  readonly domain_id: string;
  readonly scenario: string;
  readonly category: string;
  readonly as_of: string;
  readonly query: string;
  readonly expected_constraints: readonly string[];
  readonly forbidden_terms: readonly string[];
  readonly source_trace_id: string;
  readonly signal_id: string;
  readonly reward_score: number;
  readonly correction_text: string;
  readonly content_sha256: string;
  readonly status: string;
  readonly reviewed_by?: string;
  readonly approval_ref?: string;
}

const RAW_PII_GUARD_RE =
  /(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{48,}|ghp_[A-Za-z0-9]{36}|AKIA[0-9A-Z]{16}|mch_key=[A-Za-z0-9_-]{16,}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|(?<!\d)1[3-9]\d{9}(?!\d))/;

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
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
    .filter((d) => d.isDirectory() && !d.name.startsWith("_"))
    .sort((a, b) => b.name.localeCompare(a.name));

  const runs: PanelPostTrainRunSummary[] = [];
  for (const entry of entries) {
    const manifestPath = path.join(base, entry.name, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const m = readJsonFile(manifestPath) as Record<string, unknown>;
      const blindJsonPath = path.join(base, entry.name, "blind_eval_report.json");
      let caseDiffs: Record<string, unknown>[] = [];
      let reportExtra: {
        eval_mode?: string;
        clone_copy_ms?: number | null;
        category_pass_rates?: Record<string, number>;
      } = {};
      if (existsSync(blindJsonPath)) {
        const rep = readJsonFile(blindJsonPath) as Record<string, unknown>;
        if (Array.isArray(rep.case_diffs)) {
          caseDiffs = rep.case_diffs as Record<string, unknown>[];
        }
        reportExtra = {
          ...(typeof rep.eval_mode === "string" ? { eval_mode: rep.eval_mode } : {}),
          ...(typeof rep.clone_copy_ms === "number" ? { clone_copy_ms: rep.clone_copy_ms } : {}),
          ...(rep.category_pass_rates && typeof rep.category_pass_rates === "object"
            ? { category_pass_rates: rep.category_pass_rates as Record<string, number> }
            : {}),
        };
      }
      const rawBlind = m.blind_eval as PanelPostTrainRunSummary["blind_eval"];
      const mergedBlind = rawBlind ? { ...rawBlind, ...reportExtra } : null;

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
        blind_eval: mergedBlind,
        case_diffs: caseDiffs,
      });
    } catch {
      // Skip unreadable/partial directories safely
    }
  }
  return runs;
}

export function listGoldenCandidates(posttrainDir: string | undefined): readonly PanelGoldenCandidate[] {
  if (!posttrainDir) return [];
  const candDir = path.join(path.resolve(posttrainDir), "_golden_candidates");
  if (!existsSync(candDir)) return [];
  const files = readdirSync(candDir).filter((f) => f.endsWith(".json")).sort();
  const out: PanelGoldenCandidate[] = [];
  for (const file of files) {
    try {
      const parsed = readJsonFile(path.join(candDir, file));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === "object") {
            out.push(item as PanelGoldenCandidate);
          }
        }
      }
    } catch {
      // Ignore partial files
    }
  }
  return out;
}

export function decideGoldenCandidateApproval(input: {
  readonly posttrainDir: string;
  readonly domainId: string;
  readonly candidateId: string;
  readonly goldenDatasetPath: string;
  readonly approver: string;
  readonly approvalRef: string;
  readonly decision: "approved" | "rejected";
  readonly note?: string;
}): PanelGoldenCandidate {
  const approver = input.approver.trim();
  const approvalRef = input.approvalRef.trim();
  if (!approver) throw new Error("approver is required");
  if (input.decision === "approved" && !approvalRef) {
    throw new Error("approval_ref is required when approving a golden candidate");
  }
  if (!/^[a-z0-9_-]+$/.test(input.domainId)) {
    throw new Error(`Invalid domain_id: ${input.domainId}`);
  }

  const candFile = path.join(path.resolve(input.posttrainDir), "_golden_candidates", `${input.domainId}.json`);
  if (!existsSync(candFile)) {
    throw new Error(`No golden candidates found for domain '${input.domainId}'`);
  }
  const items = readJsonFile(candFile) as Record<string, unknown>[];
  const target = items.find((it) => String(it.candidate_id) === input.candidateId);
  if (!target) {
    throw new Error(`Golden candidate '${input.candidateId}' not found`);
  }

  if (input.decision === "approved") {
    const record = {
      id: String(target.candidate_id),
      scenario: String(target.scenario ?? "general"),
      category: String(target.category ?? "rule_compliance"),
      as_of: String(target.as_of ?? new Date().toISOString()),
      query: String(target.query ?? ""),
      expected_constraints: Array.isArray(target.expected_constraints) ? target.expected_constraints : [],
      forbidden_terms: Array.isArray(target.forbidden_terms) ? target.forbidden_terms : [],
      provenance: {
        source_trace_id: String(target.source_trace_id ?? ""),
        signal_id: String(target.signal_id ?? ""),
        approver,
        approval_ref: approvalRef,
      },
    };
    const line = JSON.stringify(record);
    if (RAW_PII_GUARD_RE.test(line)) {
      throw new Error(`Candidate '${input.candidateId}' blocked by PII guard`);
    }
    const existing = existsSync(input.goldenDatasetPath) ? readFileSync(input.goldenDatasetPath, "utf8") : "";
    const prefix = !existing || existing.endsWith("\n") ? "" : "\n";
    appendFileSync(input.goldenDatasetPath, `${prefix}${line}\n`, "utf8");
    target.status = "approved_appended";
  } else {
    target.status = "rejected";
  }

  target.reviewed_by = approver;
  target.approval_ref = approvalRef;
  target.reviewed_at = new Date().toISOString();
  target.review_note = input.note?.trim() ?? "";
  writeFileSync(candFile, JSON.stringify(items, null, 2) + "\n", "utf8");
  return target as unknown as PanelGoldenCandidate;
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

  const manifest = readJsonFile(manifestPath) as Record<string, unknown>;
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
