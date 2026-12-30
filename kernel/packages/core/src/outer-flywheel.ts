import { randomUUID } from "node:crypto";
import type { DomainId } from "@memforge/contracts";
import {
  evaluateJevGate,
  type DecisionProvider,
  type JevChangeLabel,
} from "@memforge/decision";
import type { AtifLedgerWriter } from "@memforge/ledger";
import type { PiiDefenseEngine } from "@memforge/pii-defense";
import type { CasAssetStore, CasAssetType, StoredAssetVersion } from "./cas-store.js";
import {
  MentalPageRefresher,
  type DeltaPatchOp,
  type MentalPageDocument,
  type MentalPageSection,
  type RefreshMode,
} from "./mental-page.js";

/**
 * Outer Flywheel (Harness RSI · Non-Parameter Fast Loop) debounced trigger & orchestrator.
 *
 * Strictly implements the 4 trigger conditions from `RSI-LEDGER-AND-GATE-SPEC.md`:
 *   1. Session Compaction
 *   2. Repeated same error >= 2 times within window
 *   3. High-confidence hard-verified external negative feedback
 *   4. Explicit manual `/refine` command
 */

export type OuterTriggerSignal =
  | { readonly kind: "compaction"; readonly domainId: DomainId; readonly sessionId: string; readonly nowMs?: number }
  | {
      readonly kind: "tool_or_rule_error";
      readonly domainId: DomainId;
      readonly sessionId: string;
      readonly errorSignature: string;
      readonly nowMs?: number;
    }
  | {
      readonly kind: "external_negative_feedback";
      readonly domainId: DomainId;
      readonly sessionId: string;
      readonly signalId: string;
      readonly rewardScore: number;
      readonly hardVerified: boolean;
      readonly nowMs?: number;
    }
  | { readonly kind: "manual_refine"; readonly domainId: DomainId; readonly sessionId: string; readonly nowMs?: number };

export type TriggerDecision =
  | { readonly shouldFire: true; readonly triggerReason: string; readonly count: number }
  | { readonly shouldFire: false; readonly skipReason: string; readonly count: number };

export class OuterFlywheelTriggerTracker {
  private readonly errorHistory = new Map<string, number[]>();
  private readonly lastFiredAt = new Map<string, number>();

  constructor(
    private readonly opts: {
      readonly errorThreshold?: number;
      readonly errorWindowMs?: number;
      readonly cooldownMs?: number;
      readonly negativeScoreThreshold?: number;
    } = {},
  ) {}

  evaluateSignal(signal: OuterTriggerSignal): TriggerDecision {
    const now = signal.nowMs ?? Date.now();
    const cooldownMs = this.opts.cooldownMs ?? 60_000;
    const cooldownKey = `${signal.domainId}::${signal.sessionId}`;

    // Manual `/refine` always bypasses debounce cooldown
    if (signal.kind === "manual_refine") {
      this.lastFiredAt.set(cooldownKey, now);
      return { shouldFire: true, triggerReason: "manual_refine", count: 1 };
    }

    const prevFire = this.lastFiredAt.get(cooldownKey);
    if (prevFire !== undefined && now - prevFire < cooldownMs) {
      return { shouldFire: false, skipReason: "debounced_cooldown", count: 0 };
    }

    switch (signal.kind) {
      case "compaction":
        this.lastFiredAt.set(cooldownKey, now);
        return { shouldFire: true, triggerReason: "session_compaction", count: 1 };

      case "tool_or_rule_error": {
        const threshold = this.opts.errorThreshold ?? 2;
        const windowMs = this.opts.errorWindowMs ?? 30 * 60_000;
        const errKey = `${signal.domainId}::${signal.sessionId}::${signal.errorSignature}`;
        const existing = (this.errorHistory.get(errKey) ?? []).filter((ts) => now - ts <= windowMs);
        existing.push(now);
        this.errorHistory.set(errKey, existing);

        if (existing.length >= threshold) {
          this.errorHistory.delete(errKey);
          this.lastFiredAt.set(cooldownKey, now);
          return {
            shouldFire: true,
            triggerReason: `repeated_error:${signal.errorSignature}`,
            count: existing.length,
          };
        }
        return {
          shouldFire: false,
          skipReason: "below_error_threshold",
          count: existing.length,
        };
      }

      case "external_negative_feedback": {
        const negThreshold = this.opts.negativeScoreThreshold ?? -0.5;
        if (!signal.hardVerified) {
          return { shouldFire: false, skipReason: "unverified_feedback_ignored", count: 0 };
        }
        if (signal.rewardScore > negThreshold) {
          return { shouldFire: false, skipReason: "above_negative_threshold", count: 0 };
        }
        this.lastFiredAt.set(cooldownKey, now);
        return {
          shouldFire: true,
          triggerReason: `hard_negative_feedback:${signal.signalId}`,
          count: 1,
        };
      }

      default: {
        const _exhaustive: never = signal;
        throw new Error(`Unsupported trigger signal: ${String(_exhaustive)}`);
      }
    }
  }
}

export interface EvalGateVerdict {
  readonly evalRunId: string;
  readonly passed: boolean;
  readonly passRate: number;
  readonly securityLeakRate: number;
  readonly summary: string;
}

export interface OuterEvalGateClient {
  evaluateCandidate(input: {
    domainId: DomainId;
    assetId: string;
    candidateMarkdown: string;
    triggerReason: string;
  }): Promise<EvalGateVerdict>;
}

export interface TraceFeedbackSinkClient {
  submitFeedback(input: {
    domainId: DomainId;
    traceId: string;
    label: JevChangeLabel;
    evidenceSummaryRedacted: string;
    hardVerified: boolean;
    rewardScore: number;
  }): Promise<void>;
}

export type RefinementCycleResult =
  | {
      readonly outcome: "promoted";
      readonly label: JevChangeLabel;
      readonly version: StoredAssetVersion;
      readonly updatedPage: MentalPageDocument;
      readonly evalVerdict: EvalGateVerdict;
    }
  | {
      readonly outcome: "rejected_by_eval_gate";
      readonly label: JevChangeLabel;
      readonly rejectedVersion: StoredAssetVersion;
      readonly evalVerdict: EvalGateVerdict;
    }
  | {
      readonly outcome: "rejected_by_pii_or_validator";
      readonly label: JevChangeLabel;
      readonly reason: string;
    }
  | {
      readonly outcome: "skipped_no_change";
      readonly label: JevChangeLabel | "unavailable";
      readonly reason: string;
    }
  | {
      readonly outcome: "blocked_unverified_signal";
      readonly reason: string;
    };

export class OuterFlywheelOrchestrator {
  private readonly refresher: MentalPageRefresher;

  constructor(
    private readonly deps: {
      readonly casStore: CasAssetStore;
      readonly piiDefense: PiiDefenseEngine;
      readonly decisionProvider: DecisionProvider;
      readonly evalGate: OuterEvalGateClient;
      readonly ledger?: AtifLedgerWriter;
      readonly traceFeedbackSink?: TraceFeedbackSinkClient;
    },
  ) {
    this.refresher = new MentalPageRefresher({ piiDefense: deps.piiDefense });
  }

  /**
   * Executes one full Harness RSI outer-flywheel cycle:
   *   1. Anti-collapse gate (requires hard-verified external signal or manual `/refine`)
   *   2. PII screen evidence + 0.8B JEV decision gate (`conflict | boundary_change | new_rule`)
   *   3. Optional Trace feedback push to `services/ontology-rsi`
   *   4. `full/delta` MentalPage refresh with `candidate_rejected` write guard
   *   5. Propose CAS candidate -> Run clone sandbox Eval Gate -> Atomic CAS promote OR reject
   */
  async runRefinementCycle(input: {
    domainId: DomainId;
    traceId?: string;
    turnId?: string;
    triggerReason: string;
    hardVerifiedSignal: boolean;
    isManualRefine?: boolean;
    rewardScore?: number;
    evidenceSummary: string;
    baselinePage: MentalPageDocument;
    assetType?: CasAssetType;
    refreshMode: RefreshMode;
    deltaOps?: readonly DeltaPatchOp[];
    fullSections?: readonly MentalPageSection[];
    targetStatus?: "shadow" | "canary" | "active";
    actor?: string;
  }): Promise<RefinementCycleResult> {
    if (!input.hardVerifiedSignal && !input.isManualRefine) {
      return {
        outcome: "blocked_unverified_signal",
        reason: "Anti-collapse rule: outer flywheel requires at least one hard-verified external signal or manual /refine",
      };
    }

    const traceId = input.traceId ?? randomUUID();
    const turnId = input.turnId ?? randomUUID();
    const actor = input.actor ?? "outer-harness-rsi";
    const assetType: CasAssetType = input.assetType ?? "delta_page";

    // 1. PII defense before 0.8B gate
    const screenedEvidence = this.deps.piiDefense.screenText(input.evidenceSummary, {
      domainId: input.domainId,
    });
    if (screenedEvidence.kind === "block") {
      return {
        outcome: "rejected_by_pii_or_validator",
        label: "none",
        reason: `Evidence blocked by PII rules: ${screenedEvidence.blockedRules.join(", ")}`,
      };
    }

    // 2. 0.8B JEV gate verdict
    const jev = await evaluateJevGate({
      domainId: input.domainId,
      traceId,
      turnId,
      gateType: "jev_l3_change",
      stateRedacted: screenedEvidence.ledgerText,
      provider: this.deps.decisionProvider,
      ...(this.deps.ledger ? { ledger: this.deps.ledger } : {}),
    });

    if (jev.kind === "unavailable") {
      return {
        outcome: "skipped_no_change",
        label: "unavailable",
        reason: `Decision gate unavailable: ${jev.reason}`,
      };
    }

    // Push feedback signal to ontology-rsi sidecar regardless of whether page rewrites
    if (this.deps.traceFeedbackSink) {
      await this.deps.traceFeedbackSink.submitFeedback({
        domainId: input.domainId,
        traceId,
        label: jev.label,
        evidenceSummaryRedacted: screenedEvidence.ledgerText,
        hardVerified: input.hardVerifiedSignal,
        rewardScore: input.rewardScore ?? (jev.label === "reinforcement" ? 1.0 : -0.8),
      });
    }

    if (!jev.shouldTriggerOuterFlywheel) {
      return {
        outcome: "skipped_no_change",
        label: jev.label,
        reason: `JEV gate classified as '${jev.label}' (no prompt/page mutation needed)`,
      };
    }

    // 3. Delta / Full mental page candidate generation with refusal guard
    const refreshRes = this.refresher.refresh({
      baseline: input.baselinePage,
      mode: input.refreshMode,
      newFactsCount: 1,
      ...(input.deltaOps ? { deltaOps: input.deltaOps } : {}),
      ...(input.fullSections ? { fullSections: input.fullSections } : {}),
    });

    if (
      refreshRes.outcome === "refresh_failed_empty_candidate" ||
      refreshRes.outcome === "refresh_failed_delta_not_applied" ||
      refreshRes.outcome === "refresh_failed_candidate_rejected"
    ) {
      return {
        outcome: "rejected_by_pii_or_validator",
        label: jev.label,
        reason: `${refreshRes.outcome}: ${refreshRes.message}`,
      };
    }

    if (refreshRes.outcome !== "content_written") {
      return {
        outcome: "skipped_no_change",
        label: jev.label,
        reason: refreshRes.outcome,
      };
    }

    // 4. Propose candidate with optimistic CAS guard
    const activeBefore = this.deps.casStore.getActive({
      domainId: input.domainId,
      assetType,
      assetId: input.baselinePage.pageId,
    });
    const expectedPrevSha256 = activeBefore?.contentSha256 ?? "";

    const candidate = this.deps.casStore.proposeCandidate({
      domainId: input.domainId,
      assetType,
      assetId: input.baselinePage.pageId,
      content: refreshRes.renderedMarkdown,
      expectedPrevSha256,
      flywheelSource: "outer_harness",
      evalRunId: "pending",
      diffSummary: `[${input.triggerReason}] jev=${jev.label} mode=${input.refreshMode} ops=${refreshRes.appliedOps}`,
      createdBy: actor,
    });

    // 5. Run Clone Sandbox Regression Eval Gate
    const evalVerdict = await this.deps.evalGate.evaluateCandidate({
      domainId: input.domainId,
      assetId: input.baselinePage.pageId,
      candidateMarkdown: refreshRes.renderedMarkdown,
      triggerReason: input.triggerReason,
    });

    const gatePassed = evalVerdict.passed && evalVerdict.securityLeakRate === 0;
    const finalized = this.deps.casStore.resolveCandidate({
      domainId: input.domainId,
      assetType,
      assetId: input.baselinePage.pageId,
      version: candidate.version,
      evalPassed: gatePassed,
      evalRunId: evalVerdict.evalRunId,
      targetStatus: input.targetStatus ?? "active",
      actor,
      note: evalVerdict.summary,
    });

    if (!gatePassed) {
      return {
        outcome: "rejected_by_eval_gate",
        label: jev.label,
        rejectedVersion: finalized,
        evalVerdict,
      };
    }

    return {
      outcome: "promoted",
      label: jev.label,
      version: finalized,
      updatedPage: refreshRes.document,
      evalVerdict,
    };
  }
}

/**
 * HTTP client adapter bridging `kernel/core` directly to `services/ontology-rsi`
 * (`POST /v1/eval/gate` and `POST /v1/feedback/trace`).
 */
export class HttpOntologyRsiClient implements OuterEvalGateClient, TraceFeedbackSinkClient {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;

  constructor(opts: { baseUrl: string; fetcher?: typeof fetch }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.fetcher = opts.fetcher ?? globalThis.fetch.bind(globalThis);
  }

  async evaluateCandidate(input: {
    domainId: DomainId;
    assetId: string;
    candidateMarkdown: string;
    triggerReason: string;
  }): Promise<EvalGateVerdict> {
    const resp = await this.fetcher(`${this.baseUrl}/v1/eval/gate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        domain_id: input.domainId,
        candidate_asset_id: input.assetId,
        candidate_prompt_patch: input.candidateMarkdown,
        trigger_reason: input.triggerReason,
      }),
    });
    if (!resp.ok) {
      const txt = (await resp.text().catch(() => "")).slice(0, 200);
      return {
        evalRunId: `error-${Date.now()}`,
        passed: false,
        passRate: 0,
        securityLeakRate: 0,
        summary: `ontology-rsi eval gate HTTP ${resp.status}: ${txt}`,
      };
    }
    const data = (await resp.json()) as {
      eval_run_id: string;
      passed: boolean;
      pass_rate: number;
      security_leak_rate: number;
      summary: string;
    };
    return {
      evalRunId: data.eval_run_id,
      passed: data.passed,
      passRate: data.pass_rate,
      securityLeakRate: data.security_leak_rate,
      summary: data.summary,
    };
  }

  async submitFeedback(input: {
    domainId: DomainId;
    traceId: string;
    label: JevChangeLabel;
    evidenceSummaryRedacted: string;
    hardVerified: boolean;
    rewardScore: number;
  }): Promise<void> {
    await this.fetcher(`${this.baseUrl}/v1/feedback/trace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        domain_id: input.domainId,
        trace_id: input.traceId,
        jev_label: input.label,
        feedback_text: input.evidenceSummaryRedacted,
        hard_verified: input.hardVerified,
        reward_score: input.rewardScore,
      }),
    });
  }
}
