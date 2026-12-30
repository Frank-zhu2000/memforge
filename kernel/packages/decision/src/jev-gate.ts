import { randomUUID } from "node:crypto";
import type { DomainId } from "@memforge/contracts";
import { sha256Hex, type AtifLedgerWriter } from "@memforge/ledger";
import type {
  ChoiceQuestion,
  DecisionImageAsset,
  DecisionProvider,
} from "./types.js";

export const JEV_GATE_INSTRUCTIONS =
  "Compare the newly observed evidence or scene diff against active domain rules/memory, then return exactly one label using strict priority. Classify conflict only if new evidence invalidates, contradicts, or replaces an active rule or fact. Classify boundary_change only if new evidence durably narrows or expands the applicability window or scope of an existing rule. Classify new_rule only if new evidence introduces a separate durable rule not already present. Otherwise classify reinforcement if it merely restates or confirms active knowledge, and none if it adds no durable information. Priority is conflict > boundary_change > new_rule > reinforcement > none.";

export const JEV_GATE_CRITERIA = {
  conflict: "New evidence contradicts or supersedes an active rule or durable belief.",
  boundary_change: "New evidence durably restricts or expands the applicability scope/window of an existing rule.",
  new_rule: "New evidence adds a separate durable rule absent from current active memory.",
  reinforcement: "New evidence only supports or restates currently active memory.",
  none: "New evidence adds no durable memory or rule change.",
} as const;

export type JevChangeLabel = keyof typeof JEV_GATE_CRITERIA;
const IMMEDIATE_LABELS: ReadonlySet<string> = new Set<JevChangeLabel>([
  "conflict",
  "boundary_change",
  "new_rule",
]);

export type JevGateEvaluation =
  | {
      readonly kind: "immediate";
      readonly gateId: string;
      readonly shouldTriggerOuterFlywheel: true;
      readonly label: JevChangeLabel;
      readonly confidence: number;
      readonly probabilities: Readonly<Record<string, number>>;
      readonly latencyMs: number;
    }
  | {
      readonly kind: "deferred";
      readonly gateId: string;
      readonly shouldTriggerOuterFlywheel: false;
      readonly label: JevChangeLabel;
      readonly confidence: number;
      readonly probabilities: Readonly<Record<string, number>>;
      readonly latencyMs: number;
    }
  | {
      readonly kind: "unavailable";
      readonly gateId: string;
      readonly shouldTriggerOuterFlywheel: false;
      readonly reason: string;
      readonly latencyMs: number;
    };

export interface EvaluateJevGateInput {
  readonly domainId: DomainId;
  readonly traceId: string;
  readonly turnId: string;
  readonly gateType: string;
  /** MUST already be PII-redacted before passing to decision gate. */
  readonly stateRedacted: string;
  readonly provider: DecisionProvider;
  readonly ledger?: AtifLedgerWriter;
  readonly instructions?: string;
  readonly criteria?: Record<string, string | null>;
  readonly assets?: Readonly<Record<string, DecisionImageAsset>>;
  readonly timeoutMs?: number;
}

/**
 * Domain-agnostic JEV / 0.8B decision gate orchestrator.
 * - Never trusts provider output blindly (validates `choice` belongs to `criteria`)
 * - Degrades safely to `kind: "unavailable"` on provider failure
 * - Persists every completed gate decision into ClickHouse/JSONL `decision_gate_logs`
 *   to form the native post-training dataset for the Inner Flywheel 0.8B LoRA.
 */
export async function evaluateJevGate(input: EvaluateJevGateInput): Promise<JevGateEvaluation> {
  const gateId = randomUUID();
  const startedAt = Date.now();
  const criteria: Record<string, string | null> = input.criteria ?? { ...JEV_GATE_CRITERIA };
  const questionId = "memory_change";

  if (!input.provider.isUsable()) {
    return {
      kind: "unavailable",
      gateId,
      shouldTriggerOuterFlywheel: false,
      reason: "provider_not_usable",
      latencyMs: Date.now() - startedAt,
    };
  }

  const question: ChoiceQuestion = {
    type: "choice",
    id: questionId,
    instructions: input.instructions ?? JEV_GATE_INSTRUCTIONS,
    criteria,
  };

  try {
    const answers = await input.provider.askChoices(input.stateRedacted, [question], {
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.assets !== undefined ? { assets: input.assets } : {}),
    });

    const latencyMs = Date.now() - startedAt;
    const answer = answers.get(questionId);
    const chosen = answer?.choice;

    if (!chosen || !(chosen in criteria)) {
      return {
        kind: "unavailable",
        gateId,
        shouldTriggerOuterFlywheel: false,
        reason: chosen ? `invalid_choice:${chosen}` : "missing_answer",
        latencyMs,
      };
    }

    const probabilities = answer?.probabilities ?? {};
    const confidence =
      answer?.confidence ??
      (typeof probabilities[chosen] === "number" ? probabilities[chosen]! : 0);

    input.ledger?.recordDecisionGate({
      gate_id: gateId,
      trace_id: input.traceId,
      turn_id: input.turnId,
      domain_id: input.domainId,
      gate_type: input.gateType,
      provider_name: input.provider.name,
      model_id: input.provider.model,
      lora_version: input.provider.loraVersion ?? "",
      state_sha256: sha256Hex(input.stateRedacted),
      state_redacted: input.stateRedacted,
      criteria_json: JSON.stringify(criteria),
      chosen_label: chosen,
      probabilities_json: JSON.stringify(probabilities),
      confidence,
      latency_ms: latencyMs,
    });

    const label = chosen as JevChangeLabel;
    if (IMMEDIATE_LABELS.has(label)) {
      return {
        kind: "immediate",
        gateId,
        shouldTriggerOuterFlywheel: true,
        label,
        confidence,
        probabilities,
        latencyMs,
      };
    }

    return {
      kind: "deferred",
      gateId,
      shouldTriggerOuterFlywheel: false,
      label,
      confidence,
      probabilities,
      latencyMs,
    };
  } catch (err) {
    return {
      kind: "unavailable",
      gateId,
      shouldTriggerOuterFlywheel: false,
      reason: (err as Error).message,
      latencyMs: Date.now() - startedAt,
    };
  }
}
