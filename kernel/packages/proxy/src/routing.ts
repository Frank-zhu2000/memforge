import { createHash } from "node:crypto";
import type { DomainId } from "@memforge/contracts";
import type { DomainIsolationGuard } from "@memforge/domain-pack";

export type RolloutStage = "off" | "shadow" | "canary" | "full";

export interface LoraRouteEntry {
  readonly domainId: DomainId;
  readonly slotId: string;
  readonly loraVersion: string;
  readonly targetModel: string;
  readonly scenarioId?: string;
  readonly roleId?: string;
  readonly stage: RolloutStage;
  /** 0..100 used when `stage === "canary"`. */
  readonly canaryPercent: number;
}

export interface ResolvedModelRoute {
  readonly model: string;
  readonly loraSlotId: string;
  readonly loraVersion: string;
  readonly routeMode: "base" | "lora_canary" | "lora_full" | "lora_shadow";
}

function deterministicBucket(seed: string): number {
  const digest = createHash("sha256").update(seed, "utf8").digest();
  const value = digest.readUInt16BE(0);
  return value % 100;
}

/**
 * Domain-scoped LoRA canary/shadow routing table with instant O(1) rollback.
 * Every route is validated against `DomainIsolationGuard.resolveLoraSlot` so
 * cross-domain LoRA slot routing is structurally impossible.
 */
export class ProxyRoutingTable {
  private readonly routes = new Map<string, LoraRouteEntry>();

  constructor(private readonly isolationGuard: DomainIsolationGuard) {}

  private static routeKey(domainId: string, slotId: string): string {
    return `${domainId}::${slotId}`;
  }

  upsertRoute(entry: Omit<LoraRouteEntry, "canaryPercent"> & { readonly canaryPercent?: number }): LoraRouteEntry {
    // Enforce domain ownership of the LoRA slot.
    this.isolationGuard.resolveLoraSlot({
      domainId: entry.domainId,
      slotId: entry.slotId,
    });
    const canaryPercent = Math.min(100, Math.max(0, Math.round(entry.canaryPercent ?? 0)));
    const normalized: LoraRouteEntry = { ...entry, canaryPercent };
    this.routes.set(ProxyRoutingTable.routeKey(entry.domainId, entry.slotId), normalized);
    return normalized;
  }

  /** Instant rollback: drops domain LoRA slot traffic to 0% immediately. */
  rollback(domainId: string, slotId: string): boolean {
    const key = ProxyRoutingTable.routeKey(domainId, slotId);
    const existing = this.routes.get(key);
    if (!existing) return false;
    this.routes.set(key, { ...existing, stage: "off", canaryPercent: 0 });
    return true;
  }

  resolve(input: {
    domainId: DomainId;
    scenarioId: string;
    roleId: string;
    requestedModel: string;
    sessionKey: string;
  }): ResolvedModelRoute {
    for (const entry of this.routes.values()) {
      if (entry.domainId !== input.domainId) continue;
      if (entry.stage === "off") continue;
      if (entry.scenarioId && entry.scenarioId !== input.scenarioId) continue;
      if (entry.roleId && entry.roleId !== input.roleId) continue;

      if (entry.stage === "full") {
        return {
          model: entry.targetModel,
          loraSlotId: entry.slotId,
          loraVersion: entry.loraVersion,
          routeMode: "lora_full",
        };
      }

      if (entry.stage === "canary") {
        const bucket = deterministicBucket(`${entry.domainId}:${entry.slotId}:${input.sessionKey}`);
        if (bucket < entry.canaryPercent) {
          return {
            model: entry.targetModel,
            loraSlotId: entry.slotId,
            loraVersion: entry.loraVersion,
            routeMode: "lora_canary",
          };
        }
      }

      if (entry.stage === "shadow") {
        return {
          model: input.requestedModel,
          loraSlotId: entry.slotId,
          loraVersion: entry.loraVersion,
          routeMode: "lora_shadow",
        };
      }
    }

    return {
      model: input.requestedModel,
      loraSlotId: "",
      loraVersion: "",
      routeMode: "base",
    };
  }

  listRoutes(): readonly LoraRouteEntry[] {
    return [...this.routes.values()];
  }
}
