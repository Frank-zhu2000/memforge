import { randomUUID } from "node:crypto";
import type { DomainId } from "@memforge/contracts";
import type { CasAssetStore } from "@memforge/core";
import type { DomainPackRegistry } from "@memforge/domain-pack";
import type { ProxyRoutingTable } from "./routing.js";

interface RewardSample {
  readonly tsMs: number;
  readonly isNegative: boolean;
}

export interface CircuitBreakerTripEvent {
  readonly event_id: string;
  readonly domain_id: DomainId;
  readonly slot_id: string;
  readonly target_model: string;
  readonly previous_stage: string;
  readonly negative_rate: number;
  readonly threshold: number;
  readonly sample_count: number;
  readonly window_minutes: number;
  readonly reason: string;
  readonly vllm_unload_status: string;
  readonly refine_job_id: string | null;
  readonly tripped_at: string;
}

export interface LoraFallbackCircuitBreakerOptions {
  readonly registry: DomainPackRegistry;
  readonly routingTable: ProxyRoutingTable;
  readonly casStore: CasAssetStore;
  readonly minWindowSamples?: number;
  readonly vllmUrl?: string;
  readonly vllmApiKey?: string;
  readonly fetcher?: typeof fetch;
  readonly onTrip?: (event: CircuitBreakerTripEvent) => void;
  readonly enqueueRecoveryRefine?: (input: {
    readonly domainId: DomainId;
    readonly slotId: string;
    readonly reason: string;
    readonly correctionText: string;
  }) => string | null;
}

/**
 * Autonomous Inner -> Outer Flywheel Circuit Breaker.
 *
 * Continuously evaluates sliding-window hard-verified reward feedback against each
 * active LoRA slot's declarative `pack.yaml` `fallback_trigger` (`max_negative_rate_delta`,
 * `window_minutes`) as well as sudden operational rule mutation flags.
 *
 * On trip:
 *   1. Immediately drops Proxy LoRA traffic to 0% (`stage="off"`) & rolls back CAS route
 *   2. Best-effort unloads adapter from vLLM (`/v1/unload_lora_adapter`) if `vllmUrl` is configured
 *   3. Automatically enqueues an async Outer Flywheel `/refine` patch job
 */
export class LoraFallbackCircuitBreaker {
  private readonly samples = new Map<string, RewardSample[]>();
  private readonly trips: CircuitBreakerTripEvent[] = [];
  private readonly minWindowSamples: number;
  private readonly vllmBaseUrl: string;
  private readonly vllmApiKey: string;
  private readonly fetcher: typeof fetch;

  constructor(private readonly opts: LoraFallbackCircuitBreakerOptions) {
    this.minWindowSamples = Math.max(1, opts.minWindowSamples ?? 5);
    let v = (opts.vllmUrl ?? "").trim().replace(/\/+$/, "");
    if (v.endsWith("/v1")) v = v.slice(0, -3);
    this.vllmBaseUrl = v;
    this.vllmApiKey = (opts.vllmApiKey ?? "").trim();
    this.fetcher = opts.fetcher ?? globalThis.fetch.bind(globalThis);
  }

  private async unloadFromVllm(targetModel: string): Promise<string> {
    if (!this.vllmBaseUrl || !targetModel) return "skipped_unconfigured";
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.vllmApiKey) headers.Authorization = `Bearer ${this.vllmApiKey}`;
      const resp = await this.fetcher(`${this.vllmBaseUrl}/v1/unload_lora_adapter`, {
        method: "POST",
        headers,
        body: JSON.stringify({ lora_name: targetModel }),
        signal: AbortSignal.timeout(8_000),
      });
      return resp.ok ? "unloaded" : `http_${resp.status}`;
    } catch {
      return "unreachable";
    }
  }

  /**
   * Records a hard-verified reward observation for a domain and evaluates all active
   * LoRA routes in that domain (or a specific `slotId` when known).
   */
  async observeReward(input: {
    readonly domainId: DomainId;
    readonly slotId?: string;
    readonly rewardScore: number;
    readonly hardVerified: boolean;
    readonly campaignMutationFlagged?: boolean;
    readonly correctionText?: string;
    readonly nowMs?: number;
  }): Promise<readonly CircuitBreakerTripEvent[]> {
    if (!input.hardVerified && !input.campaignMutationFlagged) return [];
    const pack = this.opts.registry.get(input.domainId);
    if (!pack) return [];

    const activeRoutes = this.opts.routingTable
      .listRoutes()
      .filter(
        (r) =>
          r.domainId === input.domainId &&
          r.stage !== "off" &&
          (!input.slotId || r.slotId === input.slotId),
      );
    if (activeRoutes.length === 0) return [];

    const nowMs = input.nowMs ?? Date.now();
    const trippedNow: CircuitBreakerTripEvent[] = [];

    for (const route of activeRoutes) {
      const slotSpec = pack.manifest.lora_slots.find((s) => s.slot_id === route.slotId);
      if (!slotSpec) continue;

      const windowMin = slotSpec.fallback_trigger.window_minutes;
      const threshold = slotSpec.fallback_trigger.max_negative_rate_delta;
      const cutoffMs = nowMs - windowMin * 60_000;
      const key = `${input.domainId}::${route.slotId}`;

      const list = (this.samples.get(key) ?? []).filter((s) => s.tsMs >= cutoffMs);
      list.push({ tsMs: nowMs, isNegative: input.rewardScore < 0 });
      this.samples.set(key, list);

      const negCount = list.filter((s) => s.isNegative).length;
      const negRate = list.length > 0 ? negCount / list.length : 0;

      const mutationTripped = input.campaignMutationFlagged === true;
      const rateTripped = list.length >= this.minWindowSamples && negRate >= threshold;
      if (!mutationTripped && !rateTripped) continue;

      const reason = mutationTripped
        ? `campaign_mutation_flagged on active slot '${route.slotId}'`
        : `negative_rate ${(negRate * 100).toFixed(1)}% >= threshold ${(threshold * 100).toFixed(1)}% (${negCount}/${list.length} in ${windowMin}m)`;

      // 1. Sub-second traffic rollback to base model
      this.opts.routingTable.rollback(input.domainId, route.slotId);
      try {
        this.opts.casStore.rollback({
          domainId: input.domainId,
          assetType: "proxy_route",
          assetId: route.slotId,
          actor: "auto-circuit-breaker",
          reason,
        });
      } catch {
        // Active route may only have v1 in CAS; routingTable is already dropped to 0%.
      }

      // 2. Best-effort GPU VRAM reclaim via vLLM dynamic unload
      const vllmStatus = await this.unloadFromVllm(route.targetModel);

      // 3. Auto-enqueue async Outer Flywheel `/refine` patch job
      const refineJobId = this.opts.enqueueRecoveryRefine
        ? this.opts.enqueueRecoveryRefine({
            domainId: input.domainId,
            slotId: route.slotId,
            reason,
            correctionText: input.correctionText ?? "",
          })
        : null;

      // Reset sample window after trip so future rollouts start clean
      this.samples.delete(key);

      const event: CircuitBreakerTripEvent = {
        event_id: `cb-${randomUUID().slice(0, 10)}`,
        domain_id: input.domainId,
        slot_id: route.slotId,
        target_model: route.targetModel,
        previous_stage: route.stage,
        negative_rate: Number(negRate.toFixed(4)),
        threshold,
        sample_count: list.length,
        window_minutes: windowMin,
        reason,
        vllm_unload_status: vllmStatus,
        refine_job_id: refineJobId,
        tripped_at: new Date(nowMs).toISOString(),
      };
      this.trips.unshift(event);
      if (this.trips.length > 100) this.trips.pop();
      this.opts.onTrip?.(event);
      trippedNow.push(event);
    }

    return trippedNow;
  }

  listTrips(domainId?: string, limit = 30): readonly CircuitBreakerTripEvent[] {
    const filtered = domainId ? this.trips.filter((t) => t.domain_id === domainId) : this.trips;
    return filtered.slice(0, limit);
  }
}
