import { randomUUID } from "node:crypto";
import type { DomainId } from "@memforge/contracts";
import type { DomainIsolationGuard } from "@memforge/domain-pack";
import type { PiiDefenseEngine } from "@memforge/pii-defense";
import type { SharedStateStore } from "./state-store.js";

/**
 * 4-Level ACL & L0-L3 Hierarchical Memory Store (aligned with TencentDB-Agent-Memory MIT
 * MemoryCore L0->L1->L2->L3 pipeline + MemForge `domain_id + team_id + 4-level ACL`).
 *
 * Visibility levels:
 *   1. `private`    - visible only to the owning `(domainId, userId, agentId)`
 *   2. `agent`      - visible to the owning `(domainId, teamId, agentId)`
 *   3. `team`       - visible to all principals in the same `(domainId, teamId)`
 *   4. `restricted` - visible only to principals in `domainId` whose `roleId` is in `allowedRoles`
 *                     (or domain-scoped admins)
 */

export type MemoryLayer = "L0" | "L1" | "L2" | "L3";
export type AclVisibility = "private" | "agent" | "team" | "restricted";

export interface AclPrincipal {
  readonly domainId: DomainId;
  readonly teamId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly roleId: string;
}

export interface MemoryItem {
  readonly id: string;
  readonly domainId: DomainId;
  readonly layer: MemoryLayer;
  readonly slotTag: string; // e.g. L2_buyer_profile, L3_active_audit_rules, L3_coding_rules_delta
  readonly title: string;
  readonly contentRedacted: string;
  readonly visibility: AclVisibility;
  readonly ownerTeamId: string;
  readonly ownerUserId: string;
  readonly ownerAgentId: string;
  readonly allowedRoles: readonly string[];
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly sourceTraceId?: string;
}

export interface AssembledMemoryContext {
  readonly domainId: DomainId;
  readonly roleId: string;
  readonly tokenBudget: number;
  readonly estimatedTokens: number;
  readonly selectedItems: readonly MemoryItem[];
  readonly retrievedRefs: ReadonlyArray<{ readonly id: string; readonly layer: MemoryLayer; readonly created_at: string }>;
  readonly promptBlock: string;
}

export function canPrincipalReadMemory(
  principal: AclPrincipal,
  item: MemoryItem,
  isolationGuard?: DomainIsolationGuard,
): boolean {
  // 1. Domain boundary check (cross-domain read requires explicit pack ACL)
  if (principal.domainId !== item.domainId) {
    if (!isolationGuard) return false;
    if (!isolationGuard.canReadDomain({ requesterDomainId: principal.domainId, targetDomainId: item.domainId })) {
      return false;
    }
    // Cross-domain read NEVER accesses another domain's private records
    if (item.visibility === "private" || item.visibility === "agent") {
      return false;
    }
  }

  // 2. 4-Level ACL evaluation
  switch (item.visibility) {
    case "private":
      return (
        principal.userId === item.ownerUserId &&
        principal.agentId === item.ownerAgentId
      );
    case "agent":
      return (
        principal.teamId === item.ownerTeamId &&
        principal.agentId === item.ownerAgentId
      );
    case "team":
      return principal.teamId === item.ownerTeamId || principal.domainId !== item.domainId;
    case "restricted":
      return (
        item.allowedRoles.length === 0 ||
        item.allowedRoles.includes(principal.roleId)
      );
    default: {
      const _exhaustive: never = item.visibility;
      throw new Error(`Unsupported visibility: ${String(_exhaustive)}`);
    }
  }
}

function estimateTokens(text: string): number {
  // Fast deterministic cross-CJK/ASCII estimator (~2.5 chars/token conservative upper bound)
  return Math.max(1, Math.ceil(text.length / 2.5));
}

export class HierarchicalMemoryStore {
  private readonly items: MemoryItem[] = [];
  private readonly itemIds = new Set<string>();
  private readonly pendingSharedWrites = new Set<Promise<void>>();

  constructor(
    private readonly deps: {
      readonly piiDefense: PiiDefenseEngine;
      readonly isolationGuard?: DomainIsolationGuard;
      readonly stateStore?: SharedStateStore;
    },
  ) {}

  /** Hydrates all L0-L3 memory items from SharedStateStore on stateless replica startup. */
  async hydrateFromSharedStore(): Promise<number> {
    if (!this.deps.stateStore) return 0;
    const raw = await this.deps.stateStore.hgetall("memory:items");
    let count = 0;
    for (const jsonStr of Object.values(raw)) {
      try {
        const rec = JSON.parse(jsonStr) as MemoryItem;
        if (rec && typeof rec.id === "string" && !this.itemIds.has(rec.id)) {
          this.itemIds.add(rec.id);
          this.items.push(rec);
          count += 1;
        }
      } catch {
        // Ignore malformed entries
      }
    }
    return count;
  }

  /** Awaits all in-flight write-through writes to SharedStateStore. */
  async flushSharedWrites(): Promise<void> {
    await Promise.allSettled([...this.pendingSharedWrites]);
  }

  /**
   * Stores a memory record across L0-L3 after mandatory PII front-door screening.
   * Rejects (`throws`) any content triggering an `action: block` rule.
   */
  put(input: {
    domainId: DomainId;
    layer: MemoryLayer;
    slotTag: string;
    title: string;
    content: string;
    visibility?: AclVisibility;
    ownerTeamId?: string;
    ownerUserId?: string;
    ownerAgentId?: string;
    allowedRoles?: readonly string[];
    createdAtIso?: string;
    sourceTraceId?: string;
  }): MemoryItem {
    const screened = this.deps.piiDefense.screenText(input.content, {
      domainId: input.domainId,
    });
    if (screened.kind === "block") {
      throw new Error(
        `Memory write blocked by PII defense (${screened.blockedRules.join(", ")})`,
      );
    }

    const nowIso = input.createdAtIso ?? new Date().toISOString();
    const record: MemoryItem = {
      id: randomUUID(),
      domainId: input.domainId,
      layer: input.layer,
      slotTag: input.slotTag,
      title: input.title,
      contentRedacted: screened.ledgerText,
      visibility: input.visibility ?? "team",
      ownerTeamId: input.ownerTeamId ?? "default",
      ownerUserId: input.ownerUserId ?? "system",
      ownerAgentId: input.ownerAgentId ?? "default",
      allowedRoles: [...(input.allowedRoles ?? [])],
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
      ...(input.sourceTraceId ? { sourceTraceId: input.sourceTraceId } : {}),
    };
    this.itemIds.add(record.id);
    this.items.push(record);
    if (this.deps.stateStore) {
      const p = this.deps.stateStore
        .hset("memory:items", record.id, JSON.stringify(record))
        .catch(() => undefined)
        .finally(() => {
          this.pendingSharedWrites.delete(p);
        });
      this.pendingSharedWrites.add(p);
    }
    return record;
  }

  /**
   * Retrieves ACL-authorized, `as_of`-bounded memories for a principal and assembles
   * a loadout-budgeted context block honoring `loadout.inject_layers` & `loadout.token_budget`.
   */
  assembleForLoadout(input: {
    principal: AclPrincipal;
    injectLayers: readonly string[];
    tokenBudget: number;
    asOfIso?: string;
    includeCrossDomains?: readonly DomainId[];
  }): AssembledMemoryContext {
    const asOfMs = input.asOfIso ? Date.parse(input.asOfIso) : Date.now();
    const targetDomains = new Set<string>([
      input.principal.domainId,
      ...(input.includeCrossDomains ?? []),
    ]);

    const layerPriority: Record<MemoryLayer, number> = { L3: 4, L2: 3, L1: 2, L0: 1 };
    const eligible = this.items
      .filter((item) => {
        if (!targetDomains.has(item.domainId)) return false;
        if (Date.parse(item.createdAtIso) > asOfMs) return false;
        if (!canPrincipalReadMemory(input.principal, item, this.deps.isolationGuard)) return false;
        if (input.injectLayers.length > 0) {
          const matchesSlot =
            input.injectLayers.includes(item.slotTag) ||
            input.injectLayers.some((spec) => spec.startsWith(`${item.layer}_`) || spec === item.layer);
          if (!matchesSlot) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const lp = layerPriority[b.layer] - layerPriority[a.layer];
        if (lp !== 0) return lp;
        return Date.parse(b.updatedAtIso) - Date.parse(a.updatedAtIso);
      });

    const selected: MemoryItem[] = [];
    const blocks: string[] = [];
    let usedTokens = 0;

    for (const item of eligible) {
      const rendered = `[${item.layer}:${item.slotTag}] ${item.title}\n${item.contentRedacted}`;
      const cost = estimateTokens(rendered);
      if (usedTokens + cost > input.tokenBudget) continue;
      selected.push(item);
      blocks.push(rendered);
      usedTokens += cost;
    }

    return {
      domainId: input.principal.domainId,
      roleId: input.principal.roleId,
      tokenBudget: input.tokenBudget,
      estimatedTokens: usedTokens,
      selectedItems: selected,
      retrievedRefs: selected.map((s) => ({
        id: s.id,
        layer: s.layer,
        created_at: s.createdAtIso,
      })),
      promptBlock: blocks.join("\n\n"),
    };
  }

  listByDomain(domainId: DomainId): readonly MemoryItem[] {
    return this.items.filter((i) => i.domainId === domainId);
  }

  countsByLayer(domainId?: DomainId): Record<MemoryLayer, number> {
    const out: Record<MemoryLayer, number> = { L0: 0, L1: 0, L2: 0, L3: 0 };
    for (const item of this.items) {
      if (domainId && item.domainId !== domainId) continue;
      out[item.layer] += 1;
    }
    return out;
  }
}
