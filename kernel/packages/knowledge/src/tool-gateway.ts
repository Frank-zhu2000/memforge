import type { DomainId, DomainTool } from "@memforge/contracts";
import { DomainIsolationGuard } from "@memforge/domain-pack";
import type { PiiDefenseEngine } from "@memforge/pii-defense";
import type { LocalCodeGraphEngine } from "./codegraph-engine.js";
import type { LocalWikiEngine } from "./wiki-engine.js";

/**
 * Unified `/v3/tools/list` & `/v3/tools/call` Tool Gateway (aligned with
 * TencentDB-Agent-Memory MIT MemoryKnowledge + MemForge Domain Pack Slot 2 contract).
 *
 * Strictly domain-agnostic: every exposed tool is driven by `domain-packs/pack-<domain>/pack.yaml`,
 * gated by `DomainIsolationGuard.assertToolAccess`, `requires_approval`, and `PiiDefenseEngine`.
 */

export type BusinessAdapterHandler = (input: {
  readonly domainId: DomainId;
  readonly roleId: string;
  readonly toolId: string;
  readonly args: Record<string, unknown>;
}) => Promise<Record<string, unknown>> | Record<string, unknown>;

export interface ExposedToolDescriptor {
  readonly tool_id: string;
  readonly engine: DomainTool["engine"];
  readonly description: string;
  readonly read_only: boolean;
  readonly requires_approval: boolean;
  readonly params: Record<string, { type: string; required?: boolean; description: string }>;
}

const ENGINE_PARAM_SCHEMAS: Record<
  DomainTool["engine"],
  Record<string, { type: string; required?: boolean; description: string }>
> = {
  "ontology-rsi": {
    query: { type: "string", required: true, description: "Natural language or entity query" },
    as_of: { type: "string", description: "UTC ISO-8601 point-in-time anchor" },
    max_hops: { type: "integer", description: "Max graph hops (1-5, default 3)" },
  },
  codegraph: {
    action: { type: "string", description: "explore | search | callers | impact | get_info" },
    query: { type: "string", description: "Symbol or file keyword" },
    symbol: { type: "string", description: "Exact symbol for callers/impact" },
    limit: { type: "integer", description: "Max results (default 12)" },
  },
  wiki: {
    action: { type: "string", description: "search | list_pages | read_page | get_info" },
    query: { type: "string", description: "Search keywords" },
    ref: { type: "string", description: "Page relative path for read_page" },
  },
  "business-adapter": {
    action: { type: "string", description: "Adapter action identifier" },
    params: { type: "object", description: "Structured read-only business query arguments" },
  },
};

export class ToolGatewayError extends Error {
  constructor(
    readonly code: "approval_required" | "engine_unavailable" | "output_pii_blocked" | "upstream_error",
    message: string,
    readonly httpStatus: 403 | 422 | 502 | 503,
  ) {
    super(message);
    this.name = "ToolGatewayError";
  }
}

export class KnowledgeToolGateway {
  private readonly businessAdapters = new Map<string, BusinessAdapterHandler>();
  private readonly fetcher: typeof fetch;

  constructor(
    private readonly deps: {
      readonly isolationGuard: DomainIsolationGuard;
      readonly piiDefense: PiiDefenseEngine;
      readonly ontologyRsiUrl?: string;
      readonly codeGraphEngine?: LocalCodeGraphEngine;
      readonly wikiEngine?: LocalWikiEngine;
      readonly defaultBusinessAdapter?: BusinessAdapterHandler;
      readonly fetcher?: typeof fetch;
    },
  ) {
    this.fetcher = deps.fetcher ?? globalThis.fetch.bind(globalThis);
  }

  registerBusinessAdapter(toolId: string, handler: BusinessAdapterHandler): void {
    this.businessAdapters.set(toolId, handler);
  }

  /** `POST /v3/tools/list` — progressive self-discovery scoped to `(domainId, roleId)`. */
  listTools(input: { domainId: string; roleId?: string }): {
    readonly domain_id: DomainId;
    readonly role_id: string;
    readonly tools: readonly ExposedToolDescriptor[];
  } {
    const ctx = this.deps.isolationGuard.resolveRequestContext({
      domainId: input.domainId,
      roleId: input.roleId,
    });

    const allowedSet = new Set(ctx.loadout.allowed_tools);
    const tools: ExposedToolDescriptor[] = ctx.pack.manifest.tools
      .filter((t) => allowedSet.has(t.tool_id) && t.allowed_roles.includes(ctx.roleId))
      .map((t) => ({
        tool_id: t.tool_id,
        engine: t.engine,
        description: t.description ?? "",
        read_only: t.read_only,
        requires_approval: t.requires_approval,
        params: ENGINE_PARAM_SCHEMAS[t.engine],
      }));

    return {
      domain_id: ctx.domainId,
      role_id: ctx.roleId,
      tools,
    };
  }

  /** `POST /v3/tools/call` — ACL-enforced, PII-screened tool execution across all 4 engines. */
  async callTool(input: {
    domainId: string;
    roleId: string;
    toolId: string;
    args: Record<string, unknown>;
    approvalRef?: string;
  }): Promise<{
    readonly domain_id: DomainId;
    readonly role_id: string;
    readonly tool_id: string;
    readonly engine: DomainTool["engine"];
    readonly result: Record<string, unknown>;
  }> {
    const tool = this.deps.isolationGuard.assertToolAccess({
      domainId: input.domainId,
      roleId: input.roleId,
      toolId: input.toolId,
    });
    const ctx = this.deps.isolationGuard.resolveRequestContext({
      domainId: input.domainId,
      roleId: input.roleId,
    });

    if (tool.requires_approval && !(input.approvalRef && input.approvalRef.trim().length > 0)) {
      throw new ToolGatewayError(
        "approval_required",
        `Tool '${tool.tool_id}' requires explicit approval_ref before execution`,
        403,
      );
    }

    let rawResult: Record<string, unknown>;

    switch (tool.engine) {
      case "ontology-rsi": {
        if (!this.deps.ontologyRsiUrl) {
          throw new ToolGatewayError(
            "engine_unavailable",
            "ontology-rsi sidecar URL is not configured",
            503,
          );
        }
        const query = typeof input.args.query === "string" ? input.args.query : "";
        const resp = await this.fetcher(
          `${this.deps.ontologyRsiUrl.replace(/\/+$/, "")}/v1/domains/${ctx.domainId}/query`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              query: query || "overview",
              ...(typeof input.args.as_of === "string" ? { as_of: input.args.as_of } : {}),
              ...(typeof input.args.max_hops === "number" ? { max_hops: input.args.max_hops } : {}),
            }),
          },
        );
        if (!resp.ok) {
          throw new ToolGatewayError(
            "upstream_error",
            `ontology-rsi returned HTTP ${resp.status}`,
            502,
          );
        }
        rawResult = (await resp.json()) as Record<string, unknown>;
        break;
      }

      case "codegraph": {
        if (!this.deps.codeGraphEngine) {
          throw new ToolGatewayError("engine_unavailable", "codegraph engine is not configured", 503);
        }
        rawResult = this.deps.codeGraphEngine.execute(input.args);
        break;
      }

      case "wiki": {
        if (!this.deps.wikiEngine) {
          throw new ToolGatewayError("engine_unavailable", "wiki engine is not configured", 503);
        }
        rawResult = this.deps.wikiEngine.execute(input.args);
        break;
      }

      case "business-adapter": {
        const adapter = this.businessAdapters.get(tool.tool_id) ?? this.deps.defaultBusinessAdapter;
        if (!adapter) {
          throw new ToolGatewayError(
            "engine_unavailable",
            `No business-adapter handler registered for tool '${tool.tool_id}'`,
            503,
          );
        }
        try {
          rawResult = await adapter({
            domainId: ctx.domainId,
            roleId: ctx.roleId,
            toolId: tool.tool_id,
            args: input.args,
          });
        } catch (err) {
          throw new ToolGatewayError(
            "upstream_error",
            `Business adapter '${tool.tool_id}' error: ${(err as Error).message}`,
            502,
          );
        }
        break;
      }

      default: {
        const _exhaustive: never = tool.engine;
        throw new Error(`Unsupported tool engine: ${String(_exhaustive)}`);
      }
    }

    // Screen tool outputs through PII defense so tools can never leak raw secrets
    const screened = this.deps.piiDefense.screenJson(rawResult, { domainId: ctx.domainId });
    if (screened.kind === "block") {
      throw new ToolGatewayError(
        "output_pii_blocked",
        `Tool output blocked by PII rules: ${screened.blockedRules.join(", ")}`,
        422,
      );
    }

    return {
      domain_id: ctx.domainId,
      role_id: ctx.roleId,
      tool_id: tool.tool_id,
      engine: tool.engine,
      result: screened.ledgerValue,
    };
  }
}
