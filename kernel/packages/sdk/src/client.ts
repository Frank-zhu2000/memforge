import { randomUUID } from "node:crypto";

/**
 * Zero-dependency TypeScript SDK for MemForge (`@memforge/sdk`).
 *
 * Features:
 * - Domain-scoped transparent OpenAI / Anthropic proxy calls with automatic W3C `traceparent`
 * - 1-line external hard reward attribution (`reportReward`)
 * - L0-L3 hierarchical memory put/assemble, `/v3/tools` list/call, async `/refine` + job polling
 * - Bi-temporal ontology query & memory hygiene inspection (`runHygiene`)
 * - Drop-in `createOpenAIFetchWrapper()` for 3-line OpenAI SDK / Vercel AI SDK / LangChain integration
 */

export interface MemForgeClientConfig {
  readonly proxyUrl: string;
  readonly ontologyRsiUrl?: string;
  readonly apiKey?: string;
  readonly bearerToken?: string;
  readonly adminToken?: string;
  readonly defaultDomainId?: string;
  readonly defaultRoleId?: string;
  readonly defaultScenarioId?: string;
  readonly defaultTeamId?: string;
  readonly timeoutMs?: number;
  readonly fetcher?: typeof fetch;
}

export interface RequestContextHeaders {
  readonly domainId?: string;
  readonly roleId?: string;
  readonly scenarioId?: string;
  readonly teamId?: string;
  readonly userId?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly traceId?: string;
  readonly traceparent?: string;
  readonly injectContext?: boolean;
}

export class MemForgeApiError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: unknown,
  ) {
    super(`MemForge API HTTP ${status} on ${url}: ${typeof body === "string" ? body : JSON.stringify(body)}`);
    this.name = "MemForgeApiError";
  }
}

export class MemForgeClient {
  private readonly proxyBase: string;
  private readonly ontologyBase: string;
  private readonly apiKey: string;
  private readonly bearerToken: string;
  private readonly adminToken: string;
  private readonly defaultDomainId: string;
  private readonly defaultRoleId: string;
  private readonly defaultScenarioId: string;
  private readonly defaultTeamId: string;
  private readonly timeoutMs: number;
  private readonly fetcher: typeof fetch;

  constructor(cfg: MemForgeClientConfig) {
    this.proxyBase = cfg.proxyUrl.replace(/\/+$/, "");
    this.ontologyBase = (cfg.ontologyRsiUrl ?? "http://127.0.0.1:8790").replace(/\/+$/, "");
    this.apiKey = (cfg.apiKey ?? "").trim();
    this.bearerToken = (cfg.bearerToken ?? "").trim();
    this.adminToken = (cfg.adminToken ?? "").trim();
    this.defaultDomainId = (cfg.defaultDomainId ?? "").trim();
    this.defaultRoleId = (cfg.defaultRoleId ?? "").trim();
    this.defaultScenarioId = (cfg.defaultScenarioId ?? "").trim();
    this.defaultTeamId = (cfg.defaultTeamId ?? "").trim();
    this.timeoutMs = Math.max(500, cfg.timeoutMs ?? 30_000);
    this.fetcher = cfg.fetcher ?? globalThis.fetch.bind(globalThis);
  }

  private resolveDomain(domainId?: string): string {
    const resolved = (domainId ?? this.defaultDomainId).trim();
    if (!resolved) {
      throw new Error("domainId is required (pass explicitly or configure defaultDomainId)");
    }
    return resolved;
  }

  private buildHeaders(ctx?: RequestContextHeaders, extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(extra ?? {}),
    };
    if (this.apiKey) headers["X-MemForge-Api-Key"] = this.apiKey;
    if (this.bearerToken && !headers.Authorization) headers.Authorization = `Bearer ${this.bearerToken}`;

    const roleId = ctx?.roleId ?? this.defaultRoleId;
    const scenarioId = ctx?.scenarioId ?? this.defaultScenarioId;
    const teamId = ctx?.teamId ?? this.defaultTeamId;
    if (ctx?.domainId) headers["X-MemForge-Domain"] = ctx.domainId;
    if (roleId) headers["X-MemForge-Role"] = roleId;
    if (scenarioId) headers["X-MemForge-Scenario"] = scenarioId;
    if (teamId) headers["X-MemForge-Team-Id"] = teamId;
    if (ctx?.userId) headers["X-MemForge-User-Id"] = ctx.userId;
    if (ctx?.agentId) headers["X-MemForge-Agent-Id"] = ctx.agentId;
    if (ctx?.sessionId) headers["X-MemForge-Session-Id"] = ctx.sessionId;
    if (ctx?.traceId) headers["X-MemForge-Trace-Id"] = ctx.traceId;
    if (ctx?.traceparent) headers.traceparent = ctx.traceparent;
    if (ctx?.injectContext !== undefined) {
      headers["X-MemForge-Inject-Context"] = ctx.injectContext ? "true" : "false";
    }
    return headers;
  }

  private async requestJson<T = Record<string, unknown>>(
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: unknown },
  ): Promise<T> {
    const resp = await this.fetcher(url, {
      method: init.method,
      headers: init.headers ?? {},
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await resp.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      // keep raw text for diagnostics
    }
    if (!resp.ok) {
      throw new MemForgeApiError(resp.status, url, parsed);
    }
    return parsed as T;
  }

  async listDomains(): Promise<Record<string, unknown>> {
    return this.requestJson(`${this.proxyBase}/v1/domains`, {
      method: "GET",
      headers: this.buildHeaders(),
    });
  }

  async chatCompletions(
    body: Record<string, unknown>,
    ctx?: RequestContextHeaders,
  ): Promise<{ readonly data: Record<string, unknown>; readonly traceId: string; readonly routeMode: string }> {
    const domain = this.resolveDomain(ctx?.domainId);
    const traceId = ctx?.traceId ?? randomUUID();
    const headers = this.buildHeaders({ ...ctx, traceId });
    const url = `${this.proxyBase}/v1/domains/${encodeURIComponent(domain)}/chat/completions`;
    const resp = await this.fetcher(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await resp.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      // keep raw text
    }
    if (!resp.ok) throw new MemForgeApiError(resp.status, url, parsed);
    return {
      data: parsed as Record<string, unknown>,
      traceId: resp.headers.get("x-memforge-trace-id") ?? traceId,
      routeMode: resp.headers.get("x-memforge-route-mode") ?? "base",
    };
  }

  async putMemory(
    input: {
      readonly domainId?: string;
      readonly layer: "L0" | "L1" | "L2" | "L3";
      readonly slotTag: string;
      readonly title: string;
      readonly content: string;
      readonly visibility?: "private" | "agent" | "team" | "restricted";
      readonly allowedRoles?: readonly string[];
      readonly sourceTraceId?: string;
    },
    ctx?: RequestContextHeaders,
  ): Promise<Record<string, unknown>> {
    const domain = this.resolveDomain(input.domainId ?? ctx?.domainId);
    return this.requestJson(`${this.proxyBase}/v1/domains/${encodeURIComponent(domain)}/memory`, {
      method: "POST",
      headers: this.buildHeaders(ctx),
      body: {
        layer: input.layer,
        slot_tag: input.slotTag,
        title: input.title,
        content: input.content,
        visibility: input.visibility ?? "team",
        ...(input.allowedRoles ? { allowed_roles: input.allowedRoles } : {}),
        ...(input.sourceTraceId ? { source_trace_id: input.sourceTraceId } : {}),
      },
    });
  }

  async assembleMemory(
    input: {
      readonly domainId?: string;
      readonly asOf?: string;
      readonly includeCrossDomains?: readonly string[];
    } = {},
    ctx?: RequestContextHeaders,
  ): Promise<Record<string, unknown>> {
    const domain = this.resolveDomain(input.domainId ?? ctx?.domainId);
    return this.requestJson(`${this.proxyBase}/v1/domains/${encodeURIComponent(domain)}/memory/assemble`, {
      method: "POST",
      headers: this.buildHeaders(ctx),
      body: {
        ...(input.asOf ? { as_of: input.asOf } : {}),
        ...(input.includeCrossDomains ? { include_cross_domains: input.includeCrossDomains } : {}),
      },
    });
  }

  /** Reports a hard-verified external business/CI/monitoring reward signal to drive Outer & Inner flywheels. */
  async reportReward(
    input: {
      readonly domainId?: string;
      readonly signalId: string;
      readonly rewardScore: number;
      readonly traceId?: string;
      readonly turnId?: string;
      readonly hardVerified?: boolean;
      readonly loraSlotId?: string;
      readonly campaignMutationFlagged?: boolean;
      readonly correctionText?: string;
    },
    ctx?: RequestContextHeaders,
  ): Promise<Record<string, unknown>> {
    const domain = this.resolveDomain(input.domainId ?? ctx?.domainId);
    return this.requestJson(`${this.proxyBase}/v1/domains/${encodeURIComponent(domain)}/rewards`, {
      method: "POST",
      headers: this.buildHeaders(ctx),
      body: {
        signal_id: input.signalId,
        reward_score: input.rewardScore,
        hard_verified: input.hardVerified ?? true,
        ...(input.traceId ? { trace_id: input.traceId } : {}),
        ...(input.turnId ? { turn_id: input.turnId } : {}),
        ...(input.loraSlotId ? { lora_slot_id: input.loraSlotId } : {}),
        ...(input.campaignMutationFlagged !== undefined
          ? { campaign_mutation_flagged: input.campaignMutationFlagged }
          : {}),
        ...(input.correctionText ? { correction_text: input.correctionText } : {}),
      },
    });
  }

  async listTools(ctx?: RequestContextHeaders): Promise<Record<string, unknown>> {
    const domain = this.resolveDomain(ctx?.domainId);
    return this.requestJson(`${this.proxyBase}/v3/tools/list`, {
      method: "POST",
      headers: this.buildHeaders({ ...ctx, domainId: domain }),
      body: { domain_id: domain, ...(ctx?.roleId ? { role_id: ctx.roleId } : {}) },
    });
  }

  async callTool(
    input: {
      readonly domainId?: string;
      readonly toolId: string;
      readonly args?: Record<string, unknown>;
    },
    ctx?: RequestContextHeaders,
  ): Promise<Record<string, unknown>> {
    const domain = this.resolveDomain(input.domainId ?? ctx?.domainId);
    return this.requestJson(`${this.proxyBase}/v3/tools/call`, {
      method: "POST",
      headers: this.buildHeaders({ ...ctx, domainId: domain }),
      body: {
        domain_id: domain,
        ...(ctx?.roleId ? { role_id: ctx.roleId } : {}),
        tool_id: input.toolId,
        args: input.args ?? {},
      },
    });
  }

  async triggerRefine(
    input: {
      readonly domainId?: string;
      readonly pageId?: string;
      readonly evidenceSummary: string;
      readonly deltaOps?: readonly Record<string, unknown>[];
      readonly asyncMode?: boolean;
      readonly isManualRefine?: boolean;
      readonly hardVerified?: boolean;
    },
    ctx?: RequestContextHeaders,
  ): Promise<Record<string, unknown>> {
    const domain = this.resolveDomain(input.domainId ?? ctx?.domainId);
    return this.requestJson(`${this.proxyBase}/v1/domains/${encodeURIComponent(domain)}/refine`, {
      method: "POST",
      headers: this.buildHeaders(ctx),
      body: {
        ...(input.pageId ? { page_id: input.pageId } : {}),
        evidence_summary: input.evidenceSummary,
        ...(input.deltaOps ? { delta_ops: input.deltaOps } : {}),
        async: input.asyncMode ?? true,
        is_manual_refine: input.isManualRefine ?? true,
        hard_verified: input.hardVerified ?? true,
      },
    });
  }

  async waitForJob(
    jobId: string,
    opts: { readonly pollIntervalMs?: number; readonly timeoutMs?: number } = {},
  ): Promise<Record<string, unknown>> {
    const pollMs = Math.max(20, opts.pollIntervalMs ?? 200);
    const deadline = Date.now() + Math.max(500, opts.timeoutMs ?? 30_000);
    while (Date.now() < deadline) {
      const job = await this.requestJson<Record<string, unknown>>(
        `${this.proxyBase}/v1/jobs/${encodeURIComponent(jobId)}`,
        { method: "GET", headers: this.buildHeaders() },
      );
      if (job.status === "succeeded" || job.status === "failed") return job;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    throw new Error(`Timed out waiting for MemForge job '${jobId}'`);
  }

  async queryOntology(input: {
    readonly domainId?: string;
    readonly query: string;
    readonly asOf?: string;
    readonly maxHops?: number;
    readonly topK?: number;
    readonly includeCrossDomainFrom?: readonly string[];
  }): Promise<Record<string, unknown>> {
    const domain = this.resolveDomain(input.domainId);
    return this.requestJson(`${this.ontologyBase}/v1/domains/${encodeURIComponent(domain)}/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: {
        query: input.query,
        ...(input.asOf ? { as_of: input.asOf } : {}),
        ...(input.maxHops !== undefined ? { max_hops: input.maxHops } : {}),
        ...(input.topK !== undefined ? { top_k: input.topK } : {}),
        ...(input.includeCrossDomainFrom ? { include_cross_domain_from: input.includeCrossDomainFrom } : {}),
      },
    });
  }

  async runHygiene(input: {
    readonly domainId?: string;
    readonly dryRun?: boolean;
    readonly staleDays?: number;
    readonly dedupThreshold?: number;
    readonly asOf?: string;
  } = {}): Promise<Record<string, unknown>> {
    const domain = this.resolveDomain(input.domainId);
    return this.requestJson(`${this.ontologyBase}/v1/domains/${encodeURIComponent(domain)}/hygiene`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: {
        dry_run: input.dryRun ?? true,
        ...(input.staleDays !== undefined ? { stale_days: input.staleDays } : {}),
        ...(input.dedupThreshold !== undefined ? { dedup_threshold: input.dedupThreshold } : {}),
        ...(input.asOf ? { as_of: input.asOf } : {}),
      },
    });
  }

  async reloadDomains(adminTokenOverride?: string): Promise<Record<string, unknown>> {
    const token = (adminTokenOverride ?? this.adminToken).trim();
    return this.requestJson(`${this.proxyBase}/api/panel/domains/reload`, {
      method: "POST",
      headers: token ? { "X-MemForge-Admin-Token": token } : {},
    });
  }

  /**
   * Drop-in `fetch` wrapper for OpenAI JS SDK / Vercel AI SDK / LangChain JS:
   * automatically routes `/chat/completions` & `/messages` to `/v1/domains/<domain>/...`
   * while injecting tenant auth, role/scenario headers, and trace correlation.
   */
  createOpenAIFetchWrapper(ctx?: RequestContextHeaders): typeof fetch {
    const domain = this.resolveDomain(ctx?.domainId);
    return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      let targetUrl = rawUrl;
      if (rawUrl.endsWith("/chat/completions") && !rawUrl.includes("/v1/domains/")) {
        targetUrl = `${this.proxyBase}/v1/domains/${encodeURIComponent(domain)}/chat/completions`;
      } else if (rawUrl.endsWith("/messages") && !rawUrl.includes("/v1/domains/")) {
        targetUrl = `${this.proxyBase}/v1/domains/${encodeURIComponent(domain)}/messages`;
      }
      const merged = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      for (const [k, v] of Object.entries(this.buildHeaders(ctx))) {
        if (!merged.has(k)) merged.set(k, v);
      }
      return this.fetcher(targetUrl, { ...init, headers: merged });
    };
  }
}
