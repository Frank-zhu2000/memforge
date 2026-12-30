/**
 * Domain-agnostic Model Context Protocol (MCP) JSON-RPC 2.0 server bridge for MemForge.
 *
 * Exposes MemForge's HTTP APIs (`kernel/proxy` + `services/ontology-rsi`) as standard MCP
 * tools over stdio so external Coding/Ops/Business Agents (Claude Code, Cursor, Antigravity,
 * etc.) can mount MemForge memory, bi-temporal ontology, and `/v3/tools` with zero glue code.
 */

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

export interface MemForgeMcpConfig {
  readonly proxyUrl: string;
  readonly ontologyRsiUrl?: string;
  readonly apiKey?: string;
  readonly defaultDomainId?: string;
  readonly defaultRoleId?: string;
  readonly fetcher?: typeof fetch;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export const MEMFORGE_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "memforge_list_domains",
    description: "List all declarative Domain Packs, scenarios, roles, tools, and PII rule counts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "memforge_memory_put",
    description: "Write a PII-screened L0-L3 hierarchical memory item with 4-level ACL.",
    inputSchema: {
      type: "object",
      required: ["domain_id", "content"],
      properties: {
        domain_id: { type: "string" },
        role_id: { type: "string" },
        layer: { type: "string", enum: ["L0", "L1", "L2", "L3"] },
        slot_tag: { type: "string" },
        title: { type: "string" },
        content: { type: "string" },
        visibility: { type: "string", enum: ["private", "agent", "team", "restricted"] },
      },
    },
  },
  {
    name: "memforge_memory_assemble",
    description: "Assemble token-budgeted L0-L3 memory prompt context at a strict as_of timestamp.",
    inputSchema: {
      type: "object",
      required: ["domain_id", "role_id"],
      properties: {
        domain_id: { type: "string" },
        role_id: { type: "string" },
        as_of: { type: "string" },
        team_id: { type: "string" },
      },
    },
  },
  {
    name: "memforge_ontology_query",
    description: "Query bi-temporal multi-hop ontology graph with hybrid semantic + rerank retrieval at as_of.",
    inputSchema: {
      type: "object",
      required: ["domain_id", "query"],
      properties: {
        domain_id: { type: "string" },
        query: { type: "string" },
        as_of: { type: "string" },
        max_hops: { type: "integer" },
        top_k: { type: "integer" },
        include_cross_domain_from: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "memforge_tool_list",
    description: "Discover role-scoped /v3/tools/list tools declared for a Domain Pack.",
    inputSchema: {
      type: "object",
      required: ["domain_id"],
      properties: {
        domain_id: { type: "string" },
        role_id: { type: "string" },
      },
    },
  },
  {
    name: "memforge_tool_call",
    description: "Execute a role-authorized /v3/tools/call tool (CodeGraph, Wiki, Ontology, or Business Adapter).",
    inputSchema: {
      type: "object",
      required: ["domain_id", "role_id", "tool_id"],
      properties: {
        domain_id: { type: "string" },
        role_id: { type: "string" },
        tool_id: { type: "string" },
        args: { type: "object" },
        approval_ref: { type: "string" },
      },
    },
  },
  {
    name: "memforge_refine_async",
    description: "Enqueue an asynchronous Outer Flywheel /refine job (returns 202 job_id immediately).",
    inputSchema: {
      type: "object",
      required: ["domain_id", "evidence_summary"],
      properties: {
        domain_id: { type: "string" },
        role_id: { type: "string" },
        page_id: { type: "string" },
        evidence_summary: { type: "string" },
        auto_distill: { type: "boolean" },
        delta_rule_item: { type: "string" },
      },
    },
  },
];

export class MemForgeMcpServer {
  private readonly proxyBase: string;
  private readonly ontologyBase: string;
  private readonly apiKey: string;
  private readonly defaultDomainId: string;
  private readonly defaultRoleId: string;
  private readonly fetcher: typeof fetch;

  constructor(config: MemForgeMcpConfig) {
    this.proxyBase = config.proxyUrl.replace(/\/+$/, "");
    this.ontologyBase = (config.ontologyRsiUrl ?? "http://127.0.0.1:8790").replace(/\/+$/, "");
    this.apiKey = (config.apiKey ?? "").trim();
    this.defaultDomainId = (config.defaultDomainId ?? "").trim();
    this.defaultRoleId = (config.defaultRoleId ?? "").trim();
    this.fetcher = config.fetcher ?? globalThis.fetch.bind(globalThis);
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const out: Record<string, string> = { "Content-Type": "application/json", ...extra };
    if (this.apiKey) out["X-MemForge-Api-Key"] = this.apiKey;
    return out;
  }

  private resolveDomain(args: Record<string, unknown>): string {
    const dom = typeof args.domain_id === "string" && args.domain_id.trim() ? args.domain_id.trim() : this.defaultDomainId;
    if (!dom) throw new Error("domain_id is required");
    return dom;
  }

  private async requestJson(url: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
    const resp = await this.fetcher(url, init);
    const text = await resp.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep raw text
    }
    return { status: resp.status, body: parsed };
  }

  private async executeTool(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; data: unknown }> {
    switch (name) {
      case "memforge_list_domains": {
        const res = await this.requestJson(`${this.proxyBase}/v1/domains`, {
          method: "GET",
          headers: this.headers(),
        });
        return { ok: res.status >= 200 && res.status < 300, data: res.body };
      }

      case "memforge_memory_put": {
        const dom = this.resolveDomain(args);
        const role = typeof args.role_id === "string" && args.role_id ? args.role_id : this.defaultRoleId;
        const res = await this.requestJson(`${this.proxyBase}/v1/domains/${encodeURIComponent(dom)}/memory`, {
          method: "POST",
          headers: this.headers(role ? { "X-MemForge-Role": role } : {}),
          body: JSON.stringify({
            layer: args.layer ?? "L1",
            slot_tag: args.slot_tag ?? "mcp_note",
            title: args.title ?? "MCP memory",
            content: args.content ?? "",
            visibility: args.visibility ?? "team",
          }),
        });
        return { ok: res.status >= 200 && res.status < 300, data: res.body };
      }

      case "memforge_memory_assemble": {
        const dom = this.resolveDomain(args);
        const role = typeof args.role_id === "string" && args.role_id ? args.role_id : this.defaultRoleId;
        const res = await this.requestJson(`${this.proxyBase}/v1/domains/${encodeURIComponent(dom)}/memory/assemble`, {
          method: "POST",
          headers: this.headers(role ? { "X-MemForge-Role": role } : {}),
          body: JSON.stringify({
            ...(typeof args.as_of === "string" ? { as_of: args.as_of } : {}),
            ...(typeof args.team_id === "string" ? { team_id: args.team_id } : {}),
          }),
        });
        return { ok: res.status >= 200 && res.status < 300, data: res.body };
      }

      case "memforge_ontology_query": {
        const dom = this.resolveDomain(args);
        const res = await this.requestJson(`${this.ontologyBase}/v1/domains/${encodeURIComponent(dom)}/query`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: typeof args.query === "string" ? args.query : "",
            ...(typeof args.as_of === "string" ? { as_of: args.as_of } : {}),
            ...(typeof args.max_hops === "number" ? { max_hops: args.max_hops } : {}),
            ...(typeof args.top_k === "number" ? { top_k: args.top_k } : {}),
            ...(Array.isArray(args.include_cross_domain_from)
              ? { include_cross_domain_from: args.include_cross_domain_from }
              : {}),
          }),
        });
        return { ok: res.status >= 200 && res.status < 300, data: res.body };
      }

      case "memforge_tool_list": {
        const dom = this.resolveDomain(args);
        const role = typeof args.role_id === "string" && args.role_id ? args.role_id : this.defaultRoleId;
        const res = await this.requestJson(`${this.proxyBase}/v3/tools/list`, {
          method: "POST",
          headers: this.headers({ "X-MemForge-Domain": dom, ...(role ? { "X-MemForge-Role": role } : {}) }),
          body: JSON.stringify({ domain_id: dom, ...(role ? { role_id: role } : {}) }),
        });
        return { ok: res.status >= 200 && res.status < 300, data: res.body };
      }

      case "memforge_tool_call": {
        const dom = this.resolveDomain(args);
        const role = typeof args.role_id === "string" && args.role_id ? args.role_id : this.defaultRoleId;
        const toolId = typeof args.tool_id === "string" ? args.tool_id : "";
        const res = await this.requestJson(`${this.proxyBase}/v3/tools/call`, {
          method: "POST",
          headers: this.headers({ "X-MemForge-Domain": dom, ...(role ? { "X-MemForge-Role": role } : {}) }),
          body: JSON.stringify({
            domain_id: dom,
            role_id: role,
            tool_id: toolId,
            args: args.args && typeof args.args === "object" ? args.args : {},
            ...(typeof args.approval_ref === "string" ? { approval_ref: args.approval_ref } : {}),
          }),
        });
        return { ok: res.status >= 200 && res.status < 300, data: res.body };
      }

      case "memforge_refine_async": {
        const dom = this.resolveDomain(args);
        const role = typeof args.role_id === "string" && args.role_id ? args.role_id : this.defaultRoleId;
        const deltaRule = typeof args.delta_rule_item === "string" ? args.delta_rule_item.trim() : "";
        const payload: Record<string, unknown> = {
          page_id: typeof args.page_id === "string" && args.page_id ? args.page_id : `${dom}-l3-rules`,
          trigger_reason: "manual_refine",
          is_manual_refine: true,
          hard_verified: true,
          async: true,
          auto_distill: args.auto_distill === true,
          evidence_summary: typeof args.evidence_summary === "string" ? args.evidence_summary : "",
          refresh_mode: "delta",
        };
        if (deltaRule) {
          payload.delta_ops = [{ kind: "append_item", sectionId: "rules", item: deltaRule }];
        }
        const res = await this.requestJson(`${this.proxyBase}/v1/domains/${encodeURIComponent(dom)}/refine`, {
          method: "POST",
          headers: this.headers(role ? { "X-MemForge-Role": role } : {}),
          body: JSON.stringify(payload),
        });
        return { ok: res.status >= 200 && res.status < 300, data: res.body };
      }

      default:
        throw new Error(`Unknown MCP tool: ${name}`);
    }
  }

  async handleMessage(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = req.id ?? null;
    if (req.method === "notifications/initialized") {
      return null;
    }

    if (req.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (req.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "memforge-mcp", version: "0.1.0" },
        },
      };
    }

    if (req.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: MEMFORGE_MCP_TOOLS },
      };
    }

    if (req.method === "tools/call") {
      const params = req.params ?? {};
      const toolName = typeof params.name === "string" ? params.name : "";
      const toolArgs =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      try {
        const out = await this.executeTool(toolName, toolArgs);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(out.data, null, 2) }],
            isError: !out.ok,
          },
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ error: (err as Error).message }) }],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }
}
