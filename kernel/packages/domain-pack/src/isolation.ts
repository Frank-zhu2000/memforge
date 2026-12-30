import {
  isValidDomainId,
  type DomainId,
  type DomainLoadout,
  type DomainLoraSlot,
  type DomainTool,
} from "@memforge/contracts";
import type { DomainPackRegistry, LoadedDomainPack } from "./loader.js";

export type IsolationDenialCode =
  | "invalid_domain_id"
  | "unknown_domain"
  | "unknown_role"
  | "unknown_scenario"
  | "cross_domain_read_denied"
  | "cross_domain_write_forbidden"
  | "tool_not_found"
  | "tool_role_denied"
  | "lora_slot_not_found";

export class DomainIsolationError extends Error {
  constructor(
    readonly code: IsolationDenialCode,
    message: string,
    readonly httpStatus: 400 | 403 | 404 = 403,
  ) {
    super(message);
    this.name = "DomainIsolationError";
  }
}

export interface ResolvedDomainContext {
  readonly domainId: DomainId;
  readonly pack: LoadedDomainPack;
  readonly roleId: string;
  readonly loadout: DomainLoadout;
  readonly scenarioId: string;
}

export class DomainIsolationGuard {
  constructor(private readonly registry: DomainPackRegistry) {}

  /**
   * Fail-closed admission check for every request entering MemForge Kernel.
   * Rejects unregistered domains, invalid roles, and undeclared scenarios.
   */
  resolveRequestContext(input: {
    domainId: string | undefined;
    roleId?: string | undefined;
    scenarioId?: string | undefined;
  }): ResolvedDomainContext {
    const rawDomain = input.domainId?.trim() ?? "";
    if (!isValidDomainId(rawDomain)) {
      throw new DomainIsolationError(
        "invalid_domain_id",
        `Invalid or missing domain_id: ${JSON.stringify(rawDomain)}`,
        400,
      );
    }

    const pack = this.registry.get(rawDomain);
    if (!pack) {
      throw new DomainIsolationError(
        "unknown_domain",
        `Domain '${rawDomain}' is not registered`,
        403,
      );
    }

    const defaultLoadout = pack.manifest.loadouts[0];
    if (!defaultLoadout) {
      throw new DomainIsolationError(
        "unknown_role",
        `Domain '${rawDomain}' has no configured loadouts`,
        403,
      );
    }

    const requestedRole = input.roleId?.trim();
    const loadout = requestedRole
      ? pack.manifest.loadouts.find((l) => l.role_id === requestedRole)
      : defaultLoadout;
    if (!loadout) {
      throw new DomainIsolationError(
        "unknown_role",
        `Role '${requestedRole}' is not declared in domain '${rawDomain}'`,
        403,
      );
    }

    const declaredScenarios = pack.manifest.scenarios ?? [];
    const requestedScenario = input.scenarioId?.trim();
    let scenarioId: string;
    if (requestedScenario) {
      if (declaredScenarios.length > 0 && !declaredScenarios.includes(requestedScenario)) {
        throw new DomainIsolationError(
          "unknown_scenario",
          `Scenario '${requestedScenario}' is not declared in domain '${rawDomain}'`,
          403,
        );
      }
      scenarioId = requestedScenario;
    } else {
      scenarioId = declaredScenarios[0] ?? "default";
    }

    return {
      domainId: pack.domainId,
      pack,
      roleId: loadout.role_id,
      loadout,
      scenarioId,
    };
  }

  /**
   * Read isolation check: same-domain always allowed; cross-domain read allowed ONLY
   * if requester's pack explicitly lists targetDomainId in `allow_cross_domain_read_from`.
   */
  canReadDomain(input: { requesterDomainId: string; targetDomainId: string }): boolean {
    const requester = this.registry.get(input.requesterDomainId);
    const target = this.registry.get(input.targetDomainId);
    if (!requester || !target) return false;
    if (requester.domainId === target.domainId) return true;
    return requester.manifest.isolation.allow_cross_domain_read_from.includes(target.domainId);
  }

  assertReadDomain(input: { requesterDomainId: string; targetDomainId: string }): void {
    if (!this.canReadDomain(input)) {
      throw new DomainIsolationError(
        "cross_domain_read_denied",
        `Domain '${input.requesterDomainId}' is not authorized to read domain '${input.targetDomainId}'`,
        403,
      );
    }
  }

  /**
   * Write isolation check: cross-domain writes are NEVER allowed.
   */
  assertWriteDomain(input: { requesterDomainId: string; targetDomainId: string }): void {
    if (!this.registry.has(input.requesterDomainId) || !this.registry.has(input.targetDomainId)) {
      throw new DomainIsolationError(
        "unknown_domain",
        `Unregistered domain in write check (${input.requesterDomainId} -> ${input.targetDomainId})`,
        403,
      );
    }
    if (input.requesterDomainId !== input.targetDomainId) {
      throw new DomainIsolationError(
        "cross_domain_write_forbidden",
        `Cross-domain write from '${input.requesterDomainId}' to '${input.targetDomainId}' is forbidden`,
        403,
      );
    }
  }

  /**
   * Tool ACL enforcement: tool must exist in the domain AND be mutually permitted
   * by both `tool.allowed_roles` and `loadout.allowed_tools`.
   */
  assertToolAccess(input: { domainId: string; roleId: string; toolId: string }): DomainTool {
    const ctx = this.resolveRequestContext({
      domainId: input.domainId,
      roleId: input.roleId,
    });
    const tool = ctx.pack.manifest.tools.find((t) => t.tool_id === input.toolId);
    if (!tool) {
      throw new DomainIsolationError(
        "tool_not_found",
        `Tool '${input.toolId}' does not exist in domain '${ctx.domainId}'`,
        404,
      );
    }
    const allowedByTool = tool.allowed_roles.includes(ctx.roleId);
    const allowedByLoadout = ctx.loadout.allowed_tools.includes(tool.tool_id);
    if (!allowedByTool || !allowedByLoadout) {
      throw new DomainIsolationError(
        "tool_role_denied",
        `Role '${ctx.roleId}' in domain '${ctx.domainId}' cannot invoke tool '${tool.tool_id}'`,
        403,
      );
    }
    return tool;
  }

  /**
   * LoRA slot boundary check: ensures a domain can only route traffic to its own declared slots.
   */
  resolveLoraSlot(input: { domainId: string; slotId: string }): DomainLoraSlot {
    const pack = this.registry.get(input.domainId);
    if (!pack) {
      throw new DomainIsolationError(
        "unknown_domain",
        `Domain '${input.domainId}' is not registered`,
        403,
      );
    }
    const slot = pack.manifest.lora_slots.find((s) => s.slot_id === input.slotId);
    if (!slot) {
      throw new DomainIsolationError(
        "lora_slot_not_found",
        `LoRA slot '${input.slotId}' is not declared in domain '${pack.domainId}'`,
        403,
      );
    }
    return slot;
  }
}
