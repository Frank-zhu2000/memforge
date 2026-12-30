import type { DomainId } from "@memforge/contracts";
import type { PiiDefenseEngine } from "@memforge/pii-defense";
import type { CasAssetStore, StoredAssetVersion } from "./cas-store.js";

/**
 * CAS-backed Versioned Skill Registry (aligned with TencentDB-Agent-Memory MIT Skill library).
 * Every Skill mutation goes through PII screening + optimistic CAS versioning + instant rollback.
 */

export interface SkillSpec {
  readonly skillId: string;
  readonly domainId: DomainId;
  readonly name: string;
  readonly triggerBoundary: string;
  readonly instructionsMarkdown: string;
  readonly allowedRoles: readonly string[];
}

export interface ActiveSkillRecord {
  readonly spec: SkillSpec;
  readonly version: number;
  readonly contentSha256: string;
  readonly updatedAt: string;
}

export class SkillRegistry {
  private readonly index = new Map<string, { domainId: DomainId; skillId: string }>();

  constructor(
    private readonly deps: {
      readonly casStore: CasAssetStore;
      readonly piiDefense: PiiDefenseEngine;
    },
  ) {}

  private static key(domainId: string, skillId: string): string {
    return `${domainId}::${skillId}`;
  }

  publishSkill(input: {
    spec: SkillSpec;
    expectedPrevSha256: string;
    evalRunId: string;
    evalPassed: boolean;
    actor: string;
    diffSummary: string;
  }): StoredAssetVersion {
    const serialized = JSON.stringify(input.spec);
    const screened = this.deps.piiDefense.screenText(serialized, {
      domainId: input.spec.domainId,
    });
    if (screened.kind === "block") {
      throw new Error(
        `Skill '${input.spec.skillId}' blocked by PII defense: ${screened.blockedRules.join(", ")}`,
      );
    }

    const candidate = this.deps.casStore.proposeCandidate({
      domainId: input.spec.domainId,
      assetType: "skill",
      assetId: input.spec.skillId,
      content: screened.ledgerText,
      expectedPrevSha256: input.expectedPrevSha256,
      flywheelSource: "outer_harness",
      evalRunId: input.evalRunId,
      diffSummary: input.diffSummary,
      createdBy: input.actor,
    });

    const resolved = this.deps.casStore.resolveCandidate({
      domainId: input.spec.domainId,
      assetType: "skill",
      assetId: input.spec.skillId,
      version: candidate.version,
      evalPassed: input.evalPassed,
      evalRunId: input.evalRunId,
      targetStatus: "active",
      actor: input.actor,
    });

    if (resolved.status === "active") {
      this.index.set(SkillRegistry.key(input.spec.domainId, input.spec.skillId), {
        domainId: input.spec.domainId,
        skillId: input.spec.skillId,
      });
    }
    return resolved;
  }

  listActiveSkills(domainId: DomainId, roleId?: string): readonly ActiveSkillRecord[] {
    const out: ActiveSkillRecord[] = [];
    for (const entry of this.index.values()) {
      if (entry.domainId !== domainId) continue;
      const active = this.deps.casStore.getActive({
        domainId: entry.domainId,
        assetType: "skill",
        assetId: entry.skillId,
      });
      if (!active) continue;
      const spec = JSON.parse(active.content) as SkillSpec;
      if (roleId && spec.allowedRoles.length > 0 && !spec.allowedRoles.includes(roleId)) {
        continue;
      }
      out.push({
        spec,
        version: active.version,
        contentSha256: active.contentSha256,
        updatedAt: active.createdAt,
      });
    }
    return out;
  }
}
